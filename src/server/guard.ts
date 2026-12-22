import type { MiddlewareHandler } from "@openrin/contracts";
import { type DemoRouteContext, resolveDemoRouteDb } from "./media-upload.ts";
import { markDemoDirty } from "./seed.ts";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SETTINGS_WRITE_METHODS = new Set(["PATCH", "PUT", "POST"]);
const MAX_SETTINGS_BODY_BYTES = 1024 * 1024; // 1 MiB
const NON_DIRTY_MUTATION_RE =
  /^(?:\/api)?\/v1\/(?:analytics\/visit(?:\/|$)|plugins\/demo-mode\/(?:seed|rollback)(?:\/|$))/;

const BLOCKED_DEMO_WRITE_RE =
  /^(?:\/api)?\/v1\/(?:setup(?:\/|$)|auth\/profile(?:\/|$)|users(?:\/|$)|tokens(?:\/|$)|admin\/(?:plugins|modules|import|media|ai|db-migrator|notifications|oauth-oidc|users|mailbox|shortlinks|friend-circle|media-shelf|downloads|showcase|guestbook|now|polls|reactions|entry-notice)(?:\/|$))/;

const SETTINGS_WRITE_RE = /^(?:\/api)?\/v1\/admin\/settings$/;

const SENSITIVE_SETTING_KEYS = [
  "corsOrigins",
  "oauth",
  "storage",
  "ai",
  "webhook",
  "turnstile",
] as const;

const SENSITIVE_SECTION_KEYS = [
  "oauth",
  "oauthOidc",
  "oauth-oidc",
  "storage",
  "ai",
  "webhook",
  "turnstile",
] as const;

function resolveLocale(rawHeader: string | undefined): "zh" | "en" {
  const lower = (rawHeader ?? "").toLowerCase();
  return lower.startsWith("zh") ? "zh" : "en";
}

function normalizePathname(rawPathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPathname);
  } catch {
    return null;
  }

  const segments: string[] = [];
  for (const part of decoded.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      segments.pop();
      continue;
    }
    segments.push(part);
  }
  return `/${segments.join("/")}`;
}

function markNoCacheScope(c: Parameters<MiddlewareHandler>[0]): void {
  if (typeof c.header === "function") {
    c.header("X-Rin-Skip-D1-Bookmark", "1");
  }
}

function badRequestJson(c: Parameters<MiddlewareHandler>[0]): Response {
  markNoCacheScope(c);
  const lang = resolveLocale(c.req.header("X-Rin-Locale") ?? c.req.header("Accept-Language"));
  return c.json(
    {
      error: {
        code: "VALIDATION_ERROR",
        message: lang === "zh" ? "请求路径无效" : "Invalid request path",
      },
    },
    400,
  );
}

function payloadTooLargeJson(c: Parameters<MiddlewareHandler>[0]): Response {
  markNoCacheScope(c);
  const lang = resolveLocale(c.req.header("X-Rin-Locale") ?? c.req.header("Accept-Language"));
  return c.json(
    {
      error: {
        code: "PAYLOAD_TOO_LARGE",
        message:
          lang === "zh" ? "请求体超过最大允许大小" : "Request payload exceeds maximum allowed size",
      },
    },
    413,
  );
}

function forbiddenJson(
  c: Parameters<MiddlewareHandler>[0],
  key: "demo.actionDisabled" | "demo.sensitiveSettingsDisabled",
): Response {
  markNoCacheScope(c);
  const lang = resolveLocale(c.req.header("X-Rin-Locale") ?? c.req.header("Accept-Language"));
  const message =
    key === "demo.sensitiveSettingsDisabled"
      ? lang === "zh"
        ? "演示模式下不支持修改外部集成与密钥配置"
        : "External integrations and secret settings cannot be modified in Demo Mode"
      : lang === "zh"
        ? "演示模式下已禁用此操作"
        : "This action is disabled in Demo Mode";

  return c.json(
    {
      error: {
        code: "FORBIDDEN",
        message,
        messageKey: key,
      },
    },
    403,
  );
}

async function readCappedJsonBody(
  req: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; reason: "too_large" | "invalid_json" }> {
  const rawContentLength = req.headers.get("Content-Length");
  if (rawContentLength !== null) {
    const parsed = Number(rawContentLength.trim());
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  const cloned = req.clone();
  const bodyStream = cloned.body;
  if (!bodyStream) {
    return { ok: false, reason: "invalid_json" };
  }

  const reader = bodyStream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  try {
    return { ok: true, value: JSON.parse(new TextDecoder().decode(combined)) };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}

function hasSensitiveSettingsPayload(body: unknown): boolean {
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return false;
  }

  const record = body as Record<string, unknown>;
  const hasSensitiveTopLevel = SENSITIVE_SETTING_KEYS.some(
    (key) => Object.hasOwn(record, key) && record[key] !== undefined,
  );
  if (hasSensitiveTopLevel) {
    return true;
  }

  const sections =
    record.sections && typeof record.sections === "object" && !Array.isArray(record.sections)
      ? (record.sections as Record<string, unknown>)
      : null;
  if (!sections) {
    return false;
  }

  return SENSITIVE_SECTION_KEYS.some(
    (key) => Object.hasOwn(sections, key) && sections[key] !== undefined,
  );
}

export const allowedInternalDemoRequests = new WeakSet<Request>();

export function allowInternalDemoRequest(req: Request): void {
  allowedInternalDemoRequests.add(req);
}

export const demoApiMiddleware: MiddlewareHandler = async (c, next) => {
  const method = c.req.method.toUpperCase();
  if (allowedInternalDemoRequests.has(c.req.raw) || READ_METHODS.has(method)) {
    await next();
    return;
  }

  let rawPathname: string;
  try {
    rawPathname = new URL(c.req.url, "http://localhost").pathname;
  } catch {
    return badRequestJson(c);
  }

  const pathname = normalizePathname(rawPathname);
  if (pathname === null) {
    return badRequestJson(c);
  }

  if (BLOCKED_DEMO_WRITE_RE.test(pathname)) {
    return forbiddenJson(c, "demo.actionDisabled");
  }

  if (SETTINGS_WRITE_METHODS.has(method) && SETTINGS_WRITE_RE.test(pathname)) {
    const bodyResult = await readCappedJsonBody(c.req.raw, MAX_SETTINGS_BODY_BYTES);
    if (!bodyResult.ok) {
      if (bodyResult.reason === "too_large") {
        return payloadTooLargeJson(c);
      }
      // Let route schema validation handle invalid JSON payloads
      await next();
      return;
    }

    if (hasSensitiveSettingsPayload(bodyResult.value)) {
      return forbiddenJson(c, "demo.sensitiveSettingsDisabled");
    }
  }

  await next();

  if (!NON_DIRTY_MUTATION_RE.test(pathname) && (c.res?.status ?? 500) < 400) {
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = resolveDemoRouteDb(c as unknown as DemoRouteContext, env);
    if (db) {
      const coalesceKey = (env.DB as object | undefined) ?? (db as unknown as object);
      await markDemoDirty(db, coalesceKey).catch((err) => {
        console.warn("[demo-mode] Failed to mark demo dirty:", err);
      });
    }
  }
};

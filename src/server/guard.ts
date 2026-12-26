import type { MiddlewareHandler } from "@openrin/contracts";
import { skipD1Bookmark } from "@openrin/server/d1-session";
import { type DemoRouteContext, resolveDemoRouteDb } from "./media-upload.ts";
import { type DemoDirtyScope, markDemoDirty } from "./seed.ts";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const SETTINGS_WRITE_METHODS = new Set(["PATCH", "PUT", "POST"]);
const MAX_SETTINGS_BODY_BYTES = 1024 * 1024; // 1 MiB

// Principle-based write guard: block only mutations with external network/SSRF,
// paid AI, R2 binary, outbound messaging, credential/lockout, or plugin/schema
// topology side effects. Sandboxed D1 ecosystem CRUD is allowed and rolled back
// selectively by domain scope.
const BLOCKED_DEMO_WRITE_RE =
  /^(?:\/api)?\/v1\/(?:setup(?:\/|$)|auth\/profile(?:\/|$)|users(?:\/|$)|tokens(?:\/|$)|admin\/(?:plugins|modules|import|media|assets|ai|db-migrator|notifications|oauth-oidc|users|entries\/(?:translate-batch|[^/]+\/ai-summary)|friend-circle\/(?:sync-all|sources\/[^/]+\/sync)|media-shelf\/(?:sync-bangumi|config)|friends\/check-health)(?:\/|$))/;

const NON_DIRTY_MUTATION_RE =
  /^(?:\/api)?\/v1\/(?:analytics(?:\/|$)|admin\/analytics(?:\/|$)|plugins\/analytics-insights(?:\/|$)|auth\/(?:login|logout|refresh)(?:\/|$)|entries\/[^/]+\/unlock(?:\/|$)|admin\/entries\/embeds\/preview(?:\/|$)|admin\/(?:mirror|tasks|migrations)(?:\/|$)|downloads\/[^/]+\/hit(?:\/|$)|plugins\/demo-mode(?:\/|$))/;

const SCOPE_RULES: ReadonlyArray<{ pattern: RegExp; scope: DemoDirtyScope }> = [
  {
    pattern: /^(?:\/api)?\/v1\/(?:admin\/entries|admin\/categories|admin\/tags|tags)(?:\/|$)/,
    scope: "entries",
  },
  { pattern: /^(?:\/api)?\/v1\/(?:admin\/)?comments(?:\/|$)/, scope: "comments" },
  { pattern: /^(?:\/api)?\/v1\/moments(?:\/|$)/, scope: "moments" },
  { pattern: /^(?:\/api)?\/v1\/(?:admin\/)?friends(?:\/|$)/, scope: "friends" },
  {
    pattern: /^(?:\/api)?\/v1\/admin\/(?:settings|themes?|entry-notice)(?:\/|$)/,
    scope: "settings",
  },
  { pattern: /^(?:\/api)?\/v1\/admin\/mailbox(?:\/|$)/, scope: "mailbox" },
  { pattern: /^(?:\/api)?\/v1\/admin\/shortlinks(?:\/|$)/, scope: "shortlinks" },
  { pattern: /^(?:\/api)?\/v1\/admin\/friend-circle(?:\/|$)/, scope: "friend-circle" },
  { pattern: /^(?:\/api)?\/v1\/admin\/media-shelf(?:\/|$)/, scope: "media-shelf" },
  { pattern: /^(?:\/api)?\/v1\/(?:admin\/)?guestbook(?:\/|$)/, scope: "guestbook" },
  { pattern: /^(?:\/api)?\/v1\/admin\/now(?:\/|$)/, scope: "now" },
  { pattern: /^(?:\/api)?\/v1\/(?:admin\/)?polls(?:\/|$)/, scope: "polls" },
  { pattern: /^(?:\/api)?\/v1\/admin\/downloads(?:\/|$)/, scope: "downloads" },
  { pattern: /^(?:\/api)?\/v1\/(?:admin\/)?reactions(?:\/|$)/, scope: "reactions" },
  { pattern: /^(?:\/api)?\/v1\/admin\/showcase(?:\/|$)/, scope: "showcase" },
];

const ADMIN_MUTATION_FALLBACK_RE = /^(?:\/api)?\/v1\/admin(?:\/|$)/;

export function classifyMutationScope(pathname: string): DemoDirtyScope | null {
  if (NON_DIRTY_MUTATION_RE.test(pathname)) return null;
  for (const rule of SCOPE_RULES) {
    if (rule.pattern.test(pathname)) return rule.scope;
  }
  if (ADMIN_MUTATION_FALLBACK_RE.test(pathname)) return "settings";
  return null;
}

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
    skipD1Bookmark(c);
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

  if ((c.res?.status ?? 500) < 400) {
    const scope = classifyMutationScope(pathname);
    if (scope !== null) {
      const env = (c.env ?? {}) as Record<string, unknown>;
      const db = resolveDemoRouteDb(c as unknown as DemoRouteContext, env);
      if (db) {
        const coalesceKey = (env.DB as object | undefined) ?? (db as unknown as object);
        await markDemoDirty(db, scope, coalesceKey).catch((err) => {
          console.warn("[demo-mode] Failed to mark demo dirty:", err);
        });
      }
    }
  }
};

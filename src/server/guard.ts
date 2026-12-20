import type { MiddlewareHandler } from "@openrin/contracts";

const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const BLOCKED_DEMO_WRITE_RE =
  /(?:^|\/api)\/v1\/(?:setup(?:\/|$)|auth\/profile(?:\/|$)|users(?:\/|$)|tokens(?:\/|$)|admin\/(?:plugins|import|media|ai|db-migrator)(?:\/|$))/;

const SETTINGS_PATCH_RE = /(?:^|\/api)\/v1\/admin\/settings\/?$/;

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

function forbiddenJson(
  c: Parameters<MiddlewareHandler>[0],
  key: "demo.actionDisabled" | "demo.sensitiveSettingsDisabled",
): Response {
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

export const allowedInternalDemoRequests = new WeakSet<Request>();

export function allowInternalDemoRequest(req: Request): void {
  allowedInternalDemoRequests.add(req);
}

export const demoApiMiddleware: MiddlewareHandler = async (c, next) => {
  if (allowedInternalDemoRequests.has(c.req.raw) || READ_METHODS.has(c.req.method)) {
    await next();
    return;
  }

  const { pathname } = new URL(c.req.url);
  if (BLOCKED_DEMO_WRITE_RE.test(pathname)) {
    return forbiddenJson(c, "demo.actionDisabled");
  }

  if (c.req.method === "PATCH" && SETTINGS_PATCH_RE.test(pathname)) {
    try {
      const body = (await c.req.raw.clone().json()) as Record<string, unknown> | null;
      if (body && typeof body === "object") {
        const hasSensitiveTopLevel = SENSITIVE_SETTING_KEYS.some((key) => body[key] !== undefined);
        const sections =
          body.sections && typeof body.sections === "object" && !Array.isArray(body.sections)
            ? (body.sections as Record<string, unknown>)
            : null;
        const hasSensitiveSection =
          sections !== null && SENSITIVE_SECTION_KEYS.some((key) => sections[key] !== undefined);
        if (hasSensitiveTopLevel || hasSensitiveSection) {
          return forbiddenJson(c, "demo.sensitiveSettingsDisabled");
        }
      }
    } catch {
      // Let route schema validation handle invalid JSON payloads
    }
  }

  await next();
};

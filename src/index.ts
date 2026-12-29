import { Router } from "@openrin/contracts";
import type { ServerPluginDefinition } from "@openrin/plugin-kernel/server";
import { skipD1Bookmark } from "@openrin/server/d1-session";
import { isD1ReadOnlyOrQuotaError as isSdkD1ReadOnlyOrQuotaError } from "@openrin/server/errors";
import { rateLimit } from "@openrin/server/rate-limit";
import { getDemoCredentials } from "./server/config.ts";
import { getDemoSeedArchive } from "./server/data.ts";
import { demoApiMiddleware } from "./server/guard.ts";
import {
  type DemoInternalFetch,
  handleDemoMediaUpload,
  markNoCache,
  requireAdminJson,
  resolveDemoRouteDb,
} from "./server/media-upload.ts";
import {
  readMediaManifest,
  resetDemoDatabase,
  resetDemoIfDirty,
  seedDemoIfUninitialized,
} from "./server/seed.ts";

export type { DemoInternalFetch };

export function isD1ReadOnlyOrQuotaError(err: unknown): boolean {
  let current: unknown = err;
  for (let depth = 0; depth <= 5 && current != null; depth++) {
    if (isSdkD1ReadOnlyOrQuotaError(current)) return true;
    if (typeof current !== "object" || !("cause" in current)) break;
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

function d1QuotaUnavailableResponse(c: {
  header(name: string, value: string): void;
  json(data: unknown, status?: number): Response;
}): Response {
  skipD1Bookmark(c);
  c.header("X-Rin-Degraded", "d1-write-quota");
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      error: {
        code: "SERVICE_UNAVAILABLE",
        message: "Database write quota exceeded or database is temporarily read-only",
        messageKey: "common.d1QuotaExceeded",
      },
    },
    503,
  );
}

export interface CreateDemoApiRoutesOptions {
  getInternalFetch?: () => DemoInternalFetch | null;
}

export function createDemoApiRoutes(options: CreateDemoApiRoutesOptions = {}) {
  const app = new Router();

  app.get("/info", (c) => {
    markNoCache(c);
    c.header("Cache-Control", "no-store");
    const creds = getDemoCredentials((c.env ?? {}) as Record<string, unknown>);
    return c.json({
      enabled: true,
      username: creds.username,
      password: creds.password,
      resetInterval: creds.resetInterval,
    });
  });

  app.get("/media-manifest", async (c) => {
    markNoCache(c);
    c.header("Cache-Control", "no-store");
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = resolveDemoRouteDb(c, env);
    const archive = getDemoSeedArchive();
    const uploaded = db ? await readMediaManifest(db) : {};
    return c.json({
      images: archive.images,
      uploaded,
    });
  });

  app.post("/seed", rateLimit({ scope: "demo-seed", limit: 10, windowSec: 60 }), async (c) => {
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = resolveDemoRouteDb(c, env);
    if (!db) {
      markNoCache(c);
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
    }
    const coalesceKey = (env.DB as object | undefined) ?? (db as unknown as object);
    let res: Awaited<ReturnType<typeof seedDemoIfUninitialized>>;
    try {
      res = await seedDemoIfUninitialized(db, env, { coalesceKey });
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        return d1QuotaUnavailableResponse(c);
      }
      throw err;
    }
    if (!res.seeded) {
      markNoCache(c);
    }
    return c.json(res, res.seeded ? 201 : 200);
  });

  app.post("/rollback", async (c) => {
    const denied = requireAdminJson(c);
    if (denied) return denied;
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = resolveDemoRouteDb(c, env);
    if (!db) {
      markNoCache(c);
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
    }
    const mode = new URL(c.req.url, "http://localhost").searchParams.get("mode");
    const coalesceKey = (env.DB as object | undefined) ?? (db as unknown as object);
    try {
      if (mode === "dirty") {
        const res = await resetDemoIfDirty(db, env, { coalesceKey });
        return c.json(
          {
            rolledBack: res.reset,
            skipped: Boolean(res.skipped),
            ...(res.mode ? { mode: res.mode } : {}),
            ...(res.scopes ? { scopes: res.scopes } : {}),
            ...(res.cacheEpoch !== undefined ? { cacheEpoch: res.cacheEpoch } : {}),
          },
          200,
        );
      }
      const res = await resetDemoDatabase(db, env, undefined, { coalesceKey });
      return c.json({ rolledBack: true, cacheEpoch: res.cacheEpoch }, 200);
    } catch (err) {
      if (isD1ReadOnlyOrQuotaError(err)) {
        return d1QuotaUnavailableResponse(c);
      }
      throw err;
    }
  });

  app.post("/media", (c) => handleDemoMediaUpload(c, options.getInternalFetch));

  return app;
}

const plugin: ServerPluginDefinition = {
  id: "demo-mode",
  name: "Demo Mode",
  description:
    "Curated bilingual sandbox with automatic hourly Cron rollback and safety guardrails.",
  version: "1.0.0",
  defaultEnabled: true,
  inject: {
    required: ["router", "cron"],
    optional: ["internalFetch"],
  },
  apply(ctx) {
    const router = ctx.require("router");
    const cron = ctx.require("cron");
    let internalFetchFn: DemoInternalFetch | null = null;

    ctx.inject(["internalFetch"], (fetchCtx) => {
      internalFetchFn = fetchCtx.require("internalFetch") as DemoInternalFetch;
      fetchCtx.onDispose(() => {
        internalFetchFn = null;
      });
    });

    ctx.onDispose(
      router.route(
        "/v1/plugins/demo-mode",
        createDemoApiRoutes({ getInternalFetch: () => internalFetchFn }),
      ),
    );
    ctx.onDispose(router.use("*", demoApiMiddleware));
    ctx.onDispose(
      cron.register("demo-mode:reset", async ({ db, env }) => {
        const coalesceKey = (env.DB as object | undefined) ?? (db as unknown as object);
        try {
          await resetDemoIfDirty(db, env, { coalesceKey });
        } catch (err) {
          if (isD1ReadOnlyOrQuotaError(err)) {
            console.warn(
              "[demo-mode] Skipping scheduled reset due to D1 read-only or quota error:",
              err,
            );
            return;
          }
          throw err;
        }
      }),
    );
  },
};

export default plugin;

import { type RinD1Database, Router } from "@openrin/contracts";
import type { ServerPluginDefinition } from "@openrin/plugin-kernel/server";
import { getDemoCredentials } from "./server/config.ts";
import {
  type DemoMediaManifestEntry,
  type DemoMediaVariantRecord,
  getDemoSeedArchive,
} from "./server/data.ts";
import { allowInternalDemoRequest, demoApiMiddleware } from "./server/guard.ts";
import { normalizeDemoBlurHash } from "./server/seed-media.ts";
import {
  readMediaManifest,
  resetDemoDatabase,
  seedDemoIfUninitialized,
  writeMediaManifestEntry,
} from "./server/seed.ts";

export type DemoInternalFetch = (
  request: Request,
  env?: unknown,
  execCtx?: unknown,
) => Promise<Response> | Response;

export interface CreateDemoApiRoutesOptions {
  getInternalFetch?: () => DemoInternalFetch | null;
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export function createDemoApiRoutes(options: CreateDemoApiRoutesOptions = {}) {
  const app = new Router();

  app.get("/info", (c) => {
    const creds = getDemoCredentials((c.env ?? {}) as Record<string, unknown>);
    return c.json({
      enabled: true,
      username: creds.username,
      password: creds.password,
      resetInterval: creds.resetInterval,
    });
  });

  app.get("/media-manifest", async (c) => {
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = env.DB as RinD1Database | undefined;
    const archive = getDemoSeedArchive();
    const uploaded = db ? await readMediaManifest(db) : {};
    return c.json({
      images: archive.images,
      uploaded,
    });
  });

  app.post("/seed", async (c) => {
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = env.DB as RinD1Database | undefined;
    if (!db) {
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
    }
    const res = await seedDemoIfUninitialized(db, env);
    return c.json(res, res.seeded ? 201 : 200);
  });

  app.post("/rollback", async (c) => {
    const user = (c as unknown as { get?: (key: string) => unknown }).get?.("user") as
      | { role?: string }
      | null
      | undefined;
    if (!user) {
      return c.json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
    }
    if (user.role !== "admin") {
      return c.json({ error: { code: "FORBIDDEN", message: "Admin permission required" } }, 403);
    }
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = env.DB as RinD1Database | undefined;
    if (!db) {
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
    }
    const res = await resetDemoDatabase(db, env);
    return c.json({ rolledBack: true, cacheEpoch: res.cacheEpoch }, 200);
  });

  app.post("/media", async (c) => {
    const env = (c.env ?? {}) as Record<string, unknown>;
    const db = env.DB as RinD1Database | undefined;
    if (!db) {
      return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
    }
    const internalFetch = options.getInternalFetch?.() ?? null;
    if (!internalFetch) {
      return c.json(
        { error: { code: "INTERNAL_ERROR", message: "internalFetch service is unavailable" } },
        500,
      );
    }

    let rawBody: ArrayBuffer;
    let formData: FormData;
    let contentType: string | null = null;
    try {
      const reqClone = c.req.raw.clone();
      formData = await c.req.raw.formData();
      rawBody = await reqClone.arrayBuffer();
      contentType = reqClone.headers.get("Content-Type") ?? c.req.header("Content-Type") ?? null;
      if (!contentType) {
        const head = new TextDecoder().decode(rawBody.slice(0, 128));
        const boundary = head.match(/^--([^\r\n]+)/)?.[1];
        if (boundary) contentType = `multipart/form-data; boundary=${boundary}`;
      }
    } catch {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "Invalid multipart body" } }, 400);
    }

    const archivePath = String(formData.get("archivePath") ?? "").trim();
    const file = formData.get("file");
    const spec = getDemoSeedArchive().images[archivePath];
    if (!spec) {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "Unknown archivePath" } }, 400);
    }
    if (!(file instanceof File) || file.size <= 0) {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "Missing file field" } }, 400);
    }

    const actualSha = await sha256Hex(await file.arrayBuffer());
    if (actualSha !== spec.sha256) {
      return c.json({ error: { code: "VALIDATION_ERROR", message: "SHA-256 mismatch" } }, 400);
    }

    const headers = new Headers();
    const authHeader = c.req.header("Authorization");
    const cookieHeader = c.req.header("Cookie");
    if (contentType) headers.set("Content-Type", contentType);
    if (authHeader) headers.set("Authorization", authHeader);
    if (cookieHeader) headers.set("Cookie", cookieHeader);

    const targetUrl = new URL("/v1/admin/media/upload", c.req.url).toString();
    const uploadReq = new Request(targetUrl, {
      method: "POST",
      headers,
      body: rawBody,
    });
    allowInternalDemoRequest(uploadReq);

    const execCtx = (c as unknown as { executionCtx?: unknown }).executionCtx;
    const uploadRes = await internalFetch(uploadReq, c.env, execCtx);
    if (!uploadRes.ok) {
      const bodyText = await uploadRes.text();
      return new Response(bodyText, {
        status: uploadRes.status,
        headers: {
          "Content-Type": uploadRes.headers.get("Content-Type") ?? "application/json",
        },
      });
    }

    const payload = (await uploadRes.json()) as {
      item?: {
        id: number | string;
        key: string;
        url: string;
        mimeType?: string;
        sizeBytes?: number;
        width?: number | null;
        height?: number | null;
        blurhash?: string | null;
        variants?: DemoMediaVariantRecord[];
      };
    };
    const item = payload.item;
    if (!item?.key || !item?.url) {
      return c.json(
        { error: { code: "INTERNAL_ERROR", message: "Unexpected media upload response" } },
        500,
      );
    }

    const blurhash =
      normalizeDemoBlurHash(item.blurhash) ?? normalizeDemoBlurHash(formData.get("blurhash"));

    const entry: DemoMediaManifestEntry = {
      archivePath,
      sha256: spec.sha256,
      assetId: String(item.id),
      key: item.key,
      url: item.url,
      mimeType: item.mimeType ?? spec.mimeType,
      sizeBytes: item.sizeBytes ?? spec.sizeBytes,
      width: item.width ?? spec.width,
      height: item.height ?? spec.height,
      ...(blurhash ? { blurhash } : {}),
      variants: Array.isArray(item.variants) ? item.variants : [],
    };
    await writeMediaManifestEntry(db, entry);

    return c.json({ uploaded: true, entry }, 201);
  });

  return app;
}

const plugin: ServerPluginDefinition = {
  id: "demo-mode",
  name: "Demo Mode",
  description: "Curated bilingual sandbox with automatic hourly Cron rollback and safety guardrails.",
  version: "2.0.0",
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
        await resetDemoDatabase(db, env);
      }),
    );
  },
};

export default plugin;

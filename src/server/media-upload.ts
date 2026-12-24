import type { RinD1Database } from "@openrin/contracts";
import { D1_SKIP_BOOKMARK_HEADER, skipD1Bookmark } from "@openrin/server/d1-session";
import {
  type DemoMediaManifestEntry,
  type DemoMediaVariantRecord,
  getDemoSeedArchive,
} from "./data.ts";
import { allowInternalDemoRequest } from "./guard.ts";
import { writeMediaManifestEntry } from "./seed.ts";
import { normalizeDemoBlurHash } from "./seed-media.ts";

export type DemoInternalFetch = (
  request: Request,
  env?: unknown,
  execCtx?: unknown,
) => Promise<Response> | Response;

export interface DemoRouteContext {
  env: unknown;
  req: {
    raw: Request;
    url: string;
    header(name: string): string | undefined;
  };
  header(name: string, value: string): void;
  json(data: unknown, status?: number): Response;
}

const MAX_MEDIA_BODY_BYTES = 25 * 1024 * 1024; // 25 MiB

export function markNoCache(c: { header(name: string, value: string): void }): void {
  skipD1Bookmark(c);
}

export function resolveDemoRouteDb(
  c: DemoRouteContext,
  env: Record<string, unknown>,
): RinD1Database | undefined {
  const ctx = c as unknown as { get?: (key: string) => unknown };
  return (ctx.get?.("rawDb") ?? ctx.get?.("db") ?? env.DB) as RinD1Database | undefined;
}

export function requireAdminJson(c: DemoRouteContext): Response | null {
  const user = (c as unknown as { get?: (key: string) => unknown }).get?.("user") as
    | { role?: string }
    | null
    | undefined;
  if (!user) {
    markNoCache(c);
    return c.json({ error: { code: "UNAUTHORIZED", message: "Authentication required" } }, 401);
  }
  if (user.role !== "admin") {
    markNoCache(c);
    return c.json({ error: { code: "FORBIDDEN", message: "Admin permission required" } }, 403);
  }
  return null;
}

async function readCappedBodyBytes(
  req: Request,
  maxBytes: number,
): Promise<
  { ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false; reason: "too_large" | "empty" }
> {
  const rawContentLength = req.headers.get("Content-Length");
  if (rawContentLength !== null) {
    const parsed = Number(rawContentLength.trim());
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }
  const bodyStream = req.body;
  if (!bodyStream) {
    return { ok: false, reason: "empty" };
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
  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

async function sha256Hex(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function handleDemoMediaUpload(
  c: DemoRouteContext,
  getInternalFetch?: () => DemoInternalFetch | null,
): Promise<Response> {
  const denied = requireAdminJson(c);
  if (denied) return denied;
  markNoCache(c);

  const env = (c.env ?? {}) as Record<string, unknown>;
  const db = resolveDemoRouteDb(c, env);
  if (!db) {
    return c.json({ error: { code: "INTERNAL_ERROR", message: "Missing DB binding" } }, 500);
  }
  const internalFetch = getInternalFetch?.() ?? null;
  if (!internalFetch) {
    return c.json(
      { error: { code: "INTERNAL_ERROR", message: "internalFetch service is unavailable" } },
      500,
    );
  }

  const bodyResult = await readCappedBodyBytes(c.req.raw, MAX_MEDIA_BODY_BYTES);
  if (!bodyResult.ok) {
    if (bodyResult.reason === "too_large") {
      return c.json(
        { error: { code: "PAYLOAD_TOO_LARGE", message: "Media payload exceeds 25 MiB limit" } },
        413,
      );
    }
    return c.json({ error: { code: "VALIDATION_ERROR", message: "Invalid multipart body" } }, 400);
  }

  const rawBody = bodyResult.bytes;
  let contentType: string | null = c.req.header("Content-Type") ?? null;
  if (!contentType) {
    const head = new TextDecoder().decode(rawBody.subarray(0, 128));
    const boundary = head.match(/^--([^\r\n]+)/)?.[1];
    if (boundary) contentType = `multipart/form-data; boundary=${boundary}`;
  }

  let formData: FormData;
  try {
    const parseHeaders = new Headers();
    if (contentType) parseHeaders.set("Content-Type", contentType);
    formData = await new Response(rawBody, { headers: parseHeaders }).formData();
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

  const uploadReq = new Request(new URL("/v1/admin/media/upload", c.req.url).toString(), {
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
        [D1_SKIP_BOOKMARK_HEADER]: "1",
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
}

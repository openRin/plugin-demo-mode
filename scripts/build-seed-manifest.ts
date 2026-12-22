import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { deflateRawSync } from "node:zlib";
import { renderMarkdownWithHooks } from "@openrin/markdown/browser";
import { renderMarkdownEdgeFallback } from "@openrin/markdown/edge";
import { hashPassword } from "../src/server/crypto.ts";

export interface SeedImageEntry {
  archivePath: string;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface PrecompiledMarkdown {
  renderedHtml: string;
  toc: unknown[];
  features: Record<string, unknown>;
  renderVersion: number;
  renderMode: string;
  plainText: string;
}

export interface PrebuiltTranslationSeed {
  locale: string;
  title: string;
  summary: string;
  content: string;
  compiled: PrecompiledMarkdown;
  sortOrder?: number;
}

export interface PrebuiltFeedSeed {
  id: string;
  type: "post" | "page";
  slug: string;
  title: string;
  summary: string;
  status: "published" | "draft" | "archived";
  listed: boolean;
  pinned: boolean;
  cover: string | null;
  tags: string[];
  translations: PrebuiltTranslationSeed[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string;
  baseDir: string;
}

export interface PrebuiltMomentSeed {
  id: string;
  content: string;
  compiled: PrecompiledMarkdown;
  translations: Record<string, string>;
  compiledTranslations: Record<string, PrecompiledMarkdown>;
  mediaUrls: string[];
  createdAt: string;
  updatedAt: string;
  baseDir: string;
}

export interface PrebuiltArchiveManifest {
  version: "rin-export-v2";
  generatedAt: string;
  contentHash: string;
  defaultPasswordHash: string;
  footerHtml: string;
  posts: PrebuiltFeedSeed[];
  pages: PrebuiltFeedSeed[];
  moments: PrebuiltMomentSeed[];
  comments: unknown[];
  friends: unknown[];
  images: Record<string, SeedImageEntry>;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const TEXT_EXTS = new Set([".md", ".json"]);

const DEMO_FOOTER_MD =
  "Rin Demo · 演示数据每小时自动重置 · 后台账号 `demo` / `demo1234` · [文档](https://docs.openrin.org)";

interface KatexModule {
  renderToString(
    tex: string,
    opts?: { displayMode?: boolean; throwOnError?: boolean; output?: string },
  ): string;
}

async function loadOptionalKatex(rootDir: string): Promise<KatexModule | null> {
  try {
    const mod = (await import("katex")) as { default?: KatexModule } & Partial<KatexModule>;
    if (typeof mod.default?.renderToString === "function") return mod.default;
    if (typeof mod.renderToString === "function") return mod as KatexModule;
  } catch {
    // Fallback to sibling rin workspace katex if available
  }
  const siblingKatex = join(rootDir, "..", "rin", "node_modules", "katex", "dist", "katex.mjs");
  if (existsSync(siblingKatex)) {
    try {
      const mod = (await import(siblingKatex)) as { default?: KatexModule };
      if (typeof mod.default?.renderToString === "function") return mod.default;
    } catch {
      return null;
    }
  }
  return null;
}

function stripQuotes(raw: string): string {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return s;
}

function parseScalar(raw: string): unknown {
  const s = raw.trim();
  if (s === "true") return true;
  if (s === "false") return false;
  if (s === "null" || s === "~") return null;
  if (s === "[]") return [];
  if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
  return stripQuotes(s);
}

function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) {
    return { data: {}, body: normalized };
  }
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) {
    return { data: {}, body: normalized };
  }
  const yamlBlock = normalized.slice(4, endIdx);
  const body = normalized.slice(endIdx + 5).replace(/^\n+/, "");
  const data: Record<string, unknown> = {};
  let currentListKey: string | null = null;

  for (const line of yamlBlock.split("\n")) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = line.match(/^\s*-\s+(.*)$/);
    if (listMatch && currentListKey) {
      const arr = Array.isArray(data[currentListKey]) ? (data[currentListKey] as unknown[]) : [];
      arr.push(parseScalar(listMatch[1] ?? ""));
      data[currentListKey] = arr;
      continue;
    }
    const kvMatch = line.match(/^([A-Za-z0-9_]+):\s*(.*)$/);
    if (!kvMatch) {
      currentListKey = null;
      continue;
    }
    const key = kvMatch[1] ?? "";
    const rest = (kvMatch[2] ?? "").trim();
    if (rest === "") {
      data[key] = [];
      currentListKey = key;
    } else {
      data[key] = parseScalar(rest);
      currentListKey = null;
    }
  }
  return { data, body };
}

function extractLocaleFromFilename(filename: string): string | null {
  if (filename === "index.md") return "zh-CN";
  const match = filename.match(/^index\.([A-Za-z0-9-]+)\.md$/i);
  return match?.[1] ?? null;
}

function computeContentHash(
  files: Record<string, string>,
  images: Record<string, SeedImageEntry>,
): string {
  let h = 2166136261;
  const entries = [
    ...Object.entries(files).sort(([a], [b]) => a.localeCompare(b)),
    ...Object.entries(images)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => [k, v.sha256] as const),
  ];
  for (const [k, v] of entries) {
    for (let i = 0; i < k.length; i++) {
      h ^= k.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    for (let i = 0; i < v.length; i++) {
      h ^= v.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
  }
  return (h >>> 0).toString(16).padStart(8, "0");
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, out);
    } else if (entry.isFile()) {
      out.push(full);
    }
  }
  return out;
}

function readImageDimensions(filePath: string): { width: number; height: number } {
  const proc = Bun.spawnSync(["/usr/bin/magick", "identify", "-format", "%w %h", filePath]);
  if (proc.exitCode === 0) {
    const parts = proc.stdout.toString().trim().split(/\s+/);
    const width = Number(parts[0]);
    const height = Number(parts[1]);
    if (Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0) {
      return { width, height };
    }
  }
  throw new Error(`Failed to read image dimensions for ${filePath}`);
}

export async function buildSeedManifest(
  rootDir = join(import.meta.dir, ".."),
): Promise<PrebuiltArchiveManifest> {
  const contentDir = join(rootDir, "content");
  const allFiles = walkFiles(contentDir).sort();
  const katex = await loadOptionalKatex(rootDir);

  const files: Record<string, string> = {};
  const images: Record<string, SeedImageEntry> = {};
  const compiledMap: Record<string, PrecompiledMarkdown> = {};

  for (const absPath of allFiles) {
    const relPath = relative(contentDir, absPath).split("\\").join("/");
    const ext = extname(relPath).toLowerCase();
    if (TEXT_EXTS.has(ext)) {
      const raw = readFileSync(absPath, "utf8");
      files[relPath] = raw;
      if (ext === ".md") {
        const { body } = parseFrontmatter(raw);
        const res = await renderMarkdownWithHooks(body, {
          allowStyleBlocks: true,
          renderMath: katex
            ? async (expr, displayMode) =>
                katex.renderToString(expr, {
                  displayMode,
                  throwOnError: false,
                  output: "html",
                })
            : undefined,
        });
        compiledMap[relPath] = {
          renderedHtml: res.renderedHtml,
          toc: res.toc,
          features: res.features as unknown as Record<string, unknown>,
          renderVersion: res.renderVersion,
          renderMode: katex ? "browser-full" : res.renderMode,
          plainText: res.plainText,
        };
      }
      continue;
    }
    const mimeType = IMAGE_MIME_BY_EXT[ext];
    if (mimeType) {
      const bytes = readFileSync(absPath);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const { width, height } = readImageDimensions(absPath);
      images[relPath] = {
        archivePath: relPath,
        sha256,
        mimeType,
        sizeBytes: statSync(absPath).size,
        width,
        height,
      };
    }
  }

  const postGroups = new Map<string, Array<{ filename: string; raw: string }>>();
  const momentGroups = new Map<string, Array<{ filename: string; raw: string }>>();

  for (const [path, raw] of Object.entries(files)) {
    if (!path.endsWith(".md")) continue;
    const parts = path.split("/").filter(Boolean);
    if (parts.length < 3) continue;
    const root = parts[0];
    const dir = `${root}/${parts[1]}`;
    const filename = parts.slice(2).join("/");
    if (root === "posts" || root === "pages") {
      const list = postGroups.get(dir) ?? [];
      list.push({ filename, raw });
      postGroups.set(dir, list);
    } else if (root === "moments") {
      const list = momentGroups.get(dir) ?? [];
      list.push({ filename, raw });
      momentGroups.set(dir, list);
    }
  }

  const posts: PrebuiltFeedSeed[] = [];
  const pages: PrebuiltFeedSeed[] = [];

  for (const [baseDir, groupFiles] of [...postGroups.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const parsedFiles = groupFiles
      .map((f) => ({ filename: f.filename, ...parseFrontmatter(f.raw) }))
      .sort((a, b) =>
        a.filename === "index.md"
          ? -1
          : b.filename === "index.md"
            ? 1
            : a.filename.localeCompare(b.filename),
      );

    const primary = parsedFiles[0];
    if (!primary) continue;
    const d = primary.data;
    const isPage = baseDir.startsWith("pages/") || d.type === "page";
    const folderSlug = baseDir.split("/")[1] ?? "";
    const slug = typeof d.slug === "string" && d.slug ? d.slug : folderSlug;
    const id = typeof d.id === "string" && d.id ? d.id : `${isPage ? "page" : "post"}-${slug}`;
    const status =
      d.status === "draft" || d.status === "archived" || d.status === "published"
        ? d.status
        : "published";

    const translations: PrebuiltTranslationSeed[] = parsedFiles.map((pf) => {
      const locale =
        typeof pf.data.locale === "string" && pf.data.locale
          ? pf.data.locale
          : (extractLocaleFromFilename(pf.filename) ?? "zh-CN");
      return {
        locale,
        title: typeof pf.data.title === "string" ? pf.data.title : slug,
        summary: typeof pf.data.summary === "string" ? pf.data.summary : "",
        content: pf.body,
        compiled: compiledMap[`${baseDir}/${pf.filename}`]!,
        ...(typeof pf.data.sortOrder === "number" ? { sortOrder: pf.data.sortOrder } : {}),
      };
    });

    const createdAt = typeof d.createdAt === "string" ? d.createdAt : "2026-01-01T00:00:00.000Z";
    const updatedAt = typeof d.updatedAt === "string" ? d.updatedAt : createdAt;
    const publishedAt = typeof d.publishedAt === "string" ? d.publishedAt : createdAt;

    const item: PrebuiltFeedSeed = {
      id,
      type: isPage ? "page" : "post",
      slug,
      title: translations[0]?.title ?? slug,
      summary: translations[0]?.summary ?? "",
      status,
      listed: typeof d.listed === "boolean" ? d.listed : true,
      pinned: typeof d.pinned === "boolean" ? d.pinned : false,
      cover: typeof d.cover === "string" ? d.cover : null,
      tags: Array.isArray(d.tags) ? d.tags.map((t) => String(t).trim()).filter(Boolean) : [],
      translations,
      createdAt,
      updatedAt,
      publishedAt,
      baseDir,
    };
    if (isPage) pages.push(item);
    else posts.push(item);
  }

  posts.sort(
    (a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt),
  );

  const moments: PrebuiltMomentSeed[] = [];
  for (const [baseDir, groupFiles] of [...momentGroups.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    const parsedFiles = groupFiles
      .map((f) => ({ filename: f.filename, ...parseFrontmatter(f.raw) }))
      .sort((a, b) =>
        a.filename === "index.md"
          ? -1
          : b.filename === "index.md"
            ? 1
            : a.filename.localeCompare(b.filename),
      );
    const primary = parsedFiles[0];
    if (!primary) continue;
    const d = primary.data;
    const translations: Record<string, string> = {};
    const compiledTranslations: Record<string, PrecompiledMarkdown> = {};
    for (const pf of parsedFiles.slice(1)) {
      const loc =
        (typeof pf.data.locale === "string" && pf.data.locale) ||
        extractLocaleFromFilename(pf.filename);
      if (loc && pf.body.trim()) {
        translations[loc] = pf.body;
        const precompiled = compiledMap[`${baseDir}/${pf.filename}`];
        if (precompiled) {
          compiledTranslations[loc] = precompiled;
        }
      }
    }
    const createdAt = typeof d.createdAt === "string" ? d.createdAt : "2026-01-01T00:00:00.000Z";
    moments.push({
      id:
        typeof d.id === "string" && d.id
          ? d.id
          : `moment-${baseDir.split("/")[1] ?? moments.length + 1}`,
      content: primary.body,
      compiled: compiledMap[`${baseDir}/${primary.filename}`]!,
      translations,
      compiledTranslations,
      mediaUrls: Array.isArray(d.media) ? d.media.map((u) => String(u).trim()).filter(Boolean) : [],
      createdAt,
      updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : createdAt,
      baseDir,
    });
  }
  moments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  return {
    version: "rin-export-v2",
    generatedAt: new Date().toISOString(),
    contentHash: computeContentHash(files, images),
    defaultPasswordHash: await hashPassword("demo1234"),
    footerHtml: (await renderMarkdownEdgeFallback(DEMO_FOOTER_MD)).renderedHtml,
    posts,
    pages,
    moments,
    comments: JSON.parse(files["comments.json"] ?? "[]") as unknown[],
    friends: JSON.parse(files["friends.json"] ?? "[]") as unknown[],
    images,
  };
}

export function encodeSeedArchiveModule(json: string): string {
  const compressed = deflateRawSync(Buffer.from(json, "utf8"), { level: 9 }).toString("base64");
  return `// Auto-generated by scripts/build-seed-manifest.ts (deflate-raw level 9, base64)\nexport const SEED_ARCHIVE_DEFLATE_BASE64 = "${compressed}";\n`;
}

if (import.meta.main) {
  const rootDir = join(import.meta.dir, "..");
  const genDir = join(rootDir, "src", "generated");
  const outPath = join(genDir, "seed-archive.deflate.ts");
  const mediaSpecsPath = join(genDir, "seed-media-specs.json");
  mkdirSync(genDir, { recursive: true });
  const manifest = await buildSeedManifest(rootDir);
  const rawJson = JSON.stringify(manifest);
  const moduleSource = encodeSeedArchiveModule(rawJson);
  writeFileSync(outPath, moduleSource, "utf8");
  writeFileSync(
    mediaSpecsPath,
    `${JSON.stringify({ version: manifest.version, generatedAt: manifest.generatedAt, images: manifest.images })}\n`,
    "utf8",
  );
  console.log(
    `Built ${outPath} (${Buffer.byteLength(moduleSource)} B vs ${Buffer.byteLength(rawJson)} B raw) & ${mediaSpecsPath}: ${manifest.posts.length} posts, ${manifest.pages.length} pages, ${manifest.moments.length} moments, ${Object.keys(manifest.images).length} images.`,
  );
}

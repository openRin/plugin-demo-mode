import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { extname, join, relative } from "node:path";
import { renderMarkdownBrowser } from "@openrin/markdown/browser";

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

export interface SeedArchiveManifest {
  version: "rin-export-v2";
  generatedAt: string;
  files: Record<string, string>;
  images: Record<string, SeedImageEntry>;
  compiled: Record<string, PrecompiledMarkdown>;
}

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

const TEXT_EXTS = new Set([".md", ".json"]);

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

function stripFrontmatter(raw: string): string {
  const normalized = raw.replace(/\r\n/g, "\n");
  if (!normalized.startsWith("---\n")) return normalized;
  const endIdx = normalized.indexOf("\n---\n", 4);
  if (endIdx === -1) return normalized;
  return normalized.slice(endIdx + 5).replace(/^\n+/, "");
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
): Promise<SeedArchiveManifest> {
  const contentDir = join(rootDir, "content");
  const allFiles = walkFiles(contentDir).sort();
  const katex = await loadOptionalKatex(rootDir);

  const files: Record<string, string> = {};
  const images: Record<string, SeedImageEntry> = {};
  const compiled: Record<string, PrecompiledMarkdown> = {};

  for (const absPath of allFiles) {
    const relPath = relative(contentDir, absPath).split("\\").join("/");
    const ext = extname(relPath).toLowerCase();
    if (TEXT_EXTS.has(ext)) {
      const raw = readFileSync(absPath, "utf8");
      files[relPath] = raw;
      if (ext === ".md") {
        const res = await renderMarkdownBrowser(stripFrontmatter(raw), {
          renderMath: katex
            ? async (expr, displayMode) =>
                katex.renderToString(expr, {
                  displayMode,
                  throwOnError: false,
                  output: "htmlAndMathml",
                })
            : undefined,
        });
        compiled[relPath] = {
          renderedHtml: res.renderedHtml,
          toc: res.toc,
          features: res.features as unknown as Record<string, unknown>,
          renderVersion: res.renderVersion,
          renderMode: res.renderMode,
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

  return {
    version: "rin-export-v2",
    generatedAt: new Date().toISOString(),
    files,
    images,
    compiled,
  };
}

if (import.meta.main) {
  const rootDir = join(import.meta.dir, "..");
  const outPath = join(rootDir, "src", "generated", "seed-archive.json");
  mkdirSync(join(rootDir, "src", "generated"), { recursive: true });
  const manifest = await buildSeedManifest(rootDir);
  writeFileSync(outPath, `${JSON.stringify(manifest)}\n`, "utf8");
  console.log(
    `Built ${outPath}: ${Object.keys(manifest.files).length} text files, ${Object.keys(manifest.compiled).length} compiled md, ${Object.keys(manifest.images).length} images.`,
  );
}

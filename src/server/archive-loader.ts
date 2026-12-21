import { Buffer } from "node:buffer";
import seedMediaSpecsJson from "../generated/seed-media-specs.json" with { type: "json" };

export interface SeedImageSpec {
  archivePath: string;
  sha256: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
}

export interface SeedMediaSpecsData {
  version: string;
  generatedAt: string;
  images: Record<string, SeedImageSpec>;
}

export interface PrecompiledMarkdown {
  renderedHtml: string;
  toc: unknown[];
  features: Record<string, unknown>;
  renderVersion: number;
  renderMode: string;
  plainText: string;
}

export interface DemoTranslationSeed {
  locale: string;
  title: string;
  summary: string;
  content: string;
  compiled?: PrecompiledMarkdown;
  sortOrder?: number;
}

export interface DemoFeedSeed {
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
  translations: DemoTranslationSeed[];
  createdAt: string;
  updatedAt: string;
  publishedAt: string;
  baseDir: string;
}

export interface DemoMomentSeed {
  id: string;
  content: string;
  compiled?: PrecompiledMarkdown;
  translations: Record<string, string>;
  compiledTranslations: Record<string, PrecompiledMarkdown>;
  mediaUrls: string[];
  createdAt: string;
  updatedAt: string;
  baseDir: string;
}

export interface DemoCommentSeed {
  id: number;
  feedId?: number;
  entrySlug: string;
  parentId: number | null;
  authorUsername?: string | null;
  guestName?: string | null;
  guestEmail?: string | null;
  guestWebsite?: string | null;
  content: string;
  status: string;
  createdAt: string;
}

export interface DemoFriendSeed {
  name: string;
  desc: string;
  avatar: string;
  url: string;
  sortOrder: number;
  status?: string;
}

export interface DemoMediaVariantRecord {
  id?: string;
  preset: string;
  width: number;
  height: number;
  key: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
}

export interface DemoMediaManifestEntry {
  archivePath: string;
  sha256: string;
  assetId: string;
  key: string;
  url: string;
  mimeType: string;
  sizeBytes: number;
  width: number;
  height: number;
  blurhash?: string;
  variants: DemoMediaVariantRecord[];
}

export interface SeedArchiveData {
  version: string;
  generatedAt: string;
  contentHash: string;
  defaultPasswordHash?: string;
  footerHtml?: string;
  posts: DemoFeedSeed[];
  pages: DemoFeedSeed[];
  moments: DemoMomentSeed[];
  comments: DemoCommentSeed[];
  friends: DemoFriendSeed[];
  images: Record<string, SeedImageSpec>;
}

const seedMediaSpecs = seedMediaSpecsJson as SeedMediaSpecsData;
let cachedSeedArchive: SeedArchiveData | null = null;
let pendingSeedArchive: Promise<SeedArchiveData> | null = null;

async function decompressSeedArchive(base64: string): Promise<SeedArchiveData> {
  const compressed = new Uint8Array(Buffer.from(base64, "base64"));
  const source = new ReadableStream<BufferSource>({
    start(controller) {
      controller.enqueue(compressed);
      controller.close();
    },
  });
  const decompressed = source.pipeThrough(new DecompressionStream("deflate-raw"));
  const json = await new Response(decompressed).text();
  return JSON.parse(json) as SeedArchiveData;
}

export function resolveRelativeArchivePath(
  baseDir: string,
  ref: string | null | undefined,
): string | null {
  if (!ref) return null;
  const trimmed = ref.trim();
  if (!trimmed.startsWith("./")) return null;
  const rel = trimmed.slice(2);
  return baseDir ? `${baseDir}/${rel}` : rel;
}

export function rewriteMarkdownImageRefs(
  text: string,
  baseDir: string,
  mediaUrlMap: ReadonlyMap<string, string>,
): string {
  if (!text || mediaUrlMap.size === 0 || !text.includes("./")) return text;
  const prefix = baseDir ? `${baseDir}/` : "";
  if (!prefix) return text;
  let next = text;
  for (const [archivePath, blobUrl] of mediaUrlMap) {
    if (archivePath.startsWith(prefix)) {
      const rel = `./${archivePath.slice(prefix.length)}`;
      if (next.includes(rel)) {
        next = next.split(rel).join(blobUrl);
      }
    }
  }
  return next;
}

export function getDemoMediaSpecs(): SeedMediaSpecsData {
  return seedMediaSpecs;
}

export function getDemoSeedArchive(): SeedMediaSpecsData {
  return seedMediaSpecs;
}

export async function loadDemoSeedData(): Promise<SeedArchiveData> {
  if (cachedSeedArchive) return cachedSeedArchive;
  if (!pendingSeedArchive) {
    pendingSeedArchive = (async () => {
      const { SEED_ARCHIVE_DEFLATE_BASE64 } = await import("../generated/seed-archive.deflate.ts");
      const parsed = await decompressSeedArchive(SEED_ARCHIVE_DEFLATE_BASE64);
      cachedSeedArchive = parsed;
      return parsed;
    })().finally(() => {
      pendingSeedArchive = null;
    });
  }
  return pendingSeedArchive;
}

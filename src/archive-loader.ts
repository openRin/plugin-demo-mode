import seedArchiveJson from "./generated/seed-archive.json" with { type: "json" };

export interface SeedImageSpec {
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

export interface SeedArchiveData {
  version: string;
  generatedAt: string;
  files: Record<string, string>;
  images: Record<string, SeedImageSpec>;
  compiled?: Record<string, PrecompiledMarkdown>;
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
  content: string;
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
  variants: DemoMediaVariantRecord[];
}

const seedArchive = seedArchiveJson as SeedArchiveData;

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

export function parseFrontmatter(raw: string): { data: Record<string, unknown>; body: string } {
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
  const lines = yamlBlock.split("\n");
  let currentListKey: string | null = null;

  for (const line of lines) {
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

export function resolveRelativeArchivePath(baseDir: string, ref: string | null | undefined): string | null {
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
  if (!text || mediaUrlMap.size === 0) return text;
  let next = text;
  for (const [archivePath, blobUrl] of mediaUrlMap) {
    const prefix = baseDir ? `${baseDir}/` : "";
    if (prefix && archivePath.startsWith(prefix)) {
      const rel = `./${archivePath.slice(prefix.length)}`;
      if (next.includes(rel)) {
        next = next.split(rel).join(blobUrl);
      }
    }
  }
  return next;
}

function computeContentHash(archive: SeedArchiveData): string {
  let h = 2166136261;
  const entries = [
    ...Object.entries(archive.files).sort(([a], [b]) => a.localeCompare(b)),
    ...Object.entries(archive.images)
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

export function getDemoSeedArchive(): SeedArchiveData {
  return seedArchive;
}

export function getDemoSeedData() {
  const postGroups = new Map<string, Array<{ filename: string; raw: string }>>();
  const momentGroups = new Map<string, Array<{ filename: string; raw: string }>>();

  for (const [path, raw] of Object.entries(seedArchive.files)) {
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

  const posts: DemoFeedSeed[] = [];
  const pages: DemoFeedSeed[] = [];

  for (const [baseDir, files] of [...postGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const parsedFiles = files
      .map((f) => ({ filename: f.filename, ...parseFrontmatter(f.raw) }))
      .sort((a, b) => (a.filename === "index.md" ? -1 : b.filename === "index.md" ? 1 : a.filename.localeCompare(b.filename)));

    const primary = parsedFiles[0];
    if (!primary) continue;
    const d = primary.data;
    const isPage = baseDir.startsWith("pages/") || d.type === "page";
    const folderSlug = baseDir.split("/")[1] ?? "";
    const slug = typeof d.slug === "string" && d.slug ? d.slug : folderSlug;
    const id = typeof d.id === "string" && d.id ? d.id : `${isPage ? "page" : "post"}-${slug}`;
    const status =
      d.status === "draft" || d.status === "archived" || d.status === "published" ? d.status : "published";

    const translations: DemoTranslationSeed[] = parsedFiles.map((pf) => {
      const locale =
        typeof pf.data.locale === "string" && pf.data.locale
          ? pf.data.locale
          : (extractLocaleFromFilename(pf.filename) ?? "zh-CN");
      return {
        locale,
        title: typeof pf.data.title === "string" ? pf.data.title : slug,
        summary: typeof pf.data.summary === "string" ? pf.data.summary : "",
        content: pf.body,
        compiled: seedArchive.compiled?.[`${baseDir}/${pf.filename}`],
        ...(typeof pf.data.sortOrder === "number" ? { sortOrder: pf.data.sortOrder } : {}),
      };
    });

    const createdAt = typeof d.createdAt === "string" ? d.createdAt : "2026-01-01T00:00:00.000Z";
    const updatedAt = typeof d.updatedAt === "string" ? d.updatedAt : createdAt;
    const publishedAt = typeof d.publishedAt === "string" ? d.publishedAt : createdAt;

    const item: DemoFeedSeed = {
      id,
      type: isPage ? "page" : "post",
      slug,
      title: translations[0]?.title ?? slug,
      summary: translations[0]?.summary ?? "",
      content: translations[0]?.content ?? "",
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

  posts.sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.createdAt.localeCompare(a.createdAt));

  const moments: DemoMomentSeed[] = [];
  for (const [baseDir, files] of [...momentGroups.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const parsedFiles = files
      .map((f) => ({ filename: f.filename, ...parseFrontmatter(f.raw) }))
      .sort((a, b) => (a.filename === "index.md" ? -1 : b.filename === "index.md" ? 1 : a.filename.localeCompare(b.filename)));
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
        const precompiled = seedArchive.compiled?.[`${baseDir}/${pf.filename}`];
        if (precompiled) {
          compiledTranslations[loc] = precompiled;
        }
      }
    }
    const createdAt = typeof d.createdAt === "string" ? d.createdAt : "2026-01-01T00:00:00.000Z";
    moments.push({
      id: typeof d.id === "string" && d.id ? d.id : `moment-${baseDir.split("/")[1] ?? moments.length + 1}`,
      content: primary.body,
      compiled: seedArchive.compiled?.[`${baseDir}/${primary.filename}`],
      translations,
      compiledTranslations,
      mediaUrls: Array.isArray(d.media) ? d.media.map((u) => String(u).trim()).filter(Boolean) : [],
      createdAt,
      updatedAt: typeof d.updatedAt === "string" ? d.updatedAt : createdAt,
      baseDir,
    });
  }
  moments.sort((a, b) => b.createdAt.localeCompare(a.createdAt));

  const comments = JSON.parse(seedArchive.files["comments.json"] ?? "[]") as DemoCommentSeed[];
  const friends = JSON.parse(seedArchive.files["friends.json"] ?? "[]") as DemoFriendSeed[];

  return {
    posts,
    pages,
    moments,
    comments,
    friends,
    images: seedArchive.images,
    contentHash: computeContentHash(seedArchive),
  };
}

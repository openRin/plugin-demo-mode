import type { RinD1Database } from "@openrin/contracts";
import {
  buildMultiRowInsertStatements,
  executeBatchedStatements,
  type QueuedStatement,
  type StoredSettingEntry,
} from "./seed-cleanup.ts";
import {
  buildDownloadRows,
  buildFriendCircleRows,
  buildGuestbookRows,
  buildMailboxRows,
  buildMediaShelfRows,
  buildNowRows,
  buildPollRows,
  buildShortlinkRows,
  DEFAULT_GUESTBOOK_CONFIG,
  DEFAULT_MEDIA_SHELF_CONFIG,
  DEFAULT_REACTIONS_CONFIG,
} from "./seed-ecosystem-data.ts";
import {
  buildFriendCircleV2Data,
  buildShowcaseRows,
  DEFAULT_SHOWCASE_HOME_SETTINGS,
} from "./seed-showcase-data.ts";

function maybeUpsertSettingStmt(
  db: RinD1Database,
  key: string,
  value: unknown,
  nowIso: string,
  isPublic: 0 | 1,
  existingSettings?: ReadonlyMap<string, StoredSettingEntry>,
): QueuedStatement[] {
  const json = JSON.stringify(value);
  const prev = existingSettings?.get(key);
  if (prev && prev.valueJson === json && prev.isPublic === isPublic) {
    return [];
  }
  return [
    {
      stmt: db
        .prepare(
          `INSERT INTO site_settings (key, value_json, is_public, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, is_public = excluded.is_public, updated_at = excluded.updated_at`,
        )
        .bind(key, json, isPublic, nowIso),
      weightChars: key.length + json.length + 64,
    },
  ];
}

function delStmt(db: RinD1Database, table: string): QueuedStatement {
  return { stmt: db.prepare(`DELETE FROM ${table}`), weightChars: 32 };
}

function buildWelcomeEmbeds(
  existingTables: ReadonlySet<string>,
): Array<{ type: string; key: string }> {
  const embeds: Array<{ type: string; key: string }> = [];
  if (existingTables.has("download_resources")) {
    embeds.push({ type: "download", key: "rin-starter-kit" });
  }
  if (
    existingTables.has("polls") &&
    existingTables.has("poll_options") &&
    existingTables.has("poll_votes")
  ) {
    embeds.push({ type: "poll", key: "next-plugin-2026" });
  }
  return embeds;
}

export function buildWelcomeEmbedSyncStatements(
  db: RinD1Database,
  options: {
    entryIdBySlug: ReadonlyMap<string, number>;
    existingTables: ReadonlySet<string>;
  },
): QueuedStatement[] {
  const { entryIdBySlug, existingTables } = options;
  const welcomeId = entryIdBySlug.get("welcome-to-rin");
  const welcomeEmbeds = buildWelcomeEmbeds(existingTables);
  if (!welcomeId || welcomeEmbeds.length === 0) return [];

  const queue: QueuedStatement[] = [];
  if (existingTables.has("entry_embeds")) {
    queue.push(delStmt(db, "entry_embeds"));
    queue.push(
      ...buildMultiRowInsertStatements(db, {
        prefix: "INSERT INTO entry_embeds (entry_id, embed_type, embed_key)",
        rowPlaceholder: "(?, ?, ?)",
        rows: welcomeEmbeds.map((e) => [welcomeId, e.type, e.key]),
      }),
    );
  }
  for (const e of welcomeEmbeds) {
    const marker = `[[${e.type}:${e.key}]]`;
    const mdAppend = `\n\n${marker}\n`;
    const htmlAppend = `\n<div class="rin-embed" data-rin-embed="${e.type}" data-rin-embed-key="${e.key}"></div>`;
    queue.push({
      stmt: db
        .prepare(
          "UPDATE entry_translations SET content_md = content_md || ?, rendered_html = rendered_html || ? WHERE entry_id = ? AND instr(content_md, ?) = 0",
        )
        .bind(mdAppend, htmlAppend, welcomeId, marker),
      weightChars: mdAppend.length + htmlAppend.length + 128,
    });
  }
  return queue;
}

export async function syncWelcomeEntryEmbeds(
  db: RinD1Database,
  options: {
    entryIdBySlug: ReadonlyMap<string, number>;
    existingTables: ReadonlySet<string>;
  },
): Promise<void> {
  const queue = buildWelcomeEmbedSyncStatements(db, options);
  if (queue.length === 0) return;
  await executeBatchedStatements(db, queue);
}

export async function seedInstalledEcosystemPlugins(
  db: RinD1Database,
  options: {
    entryIdBySlug: ReadonlyMap<string, number>;
    nowIso: string;
    existingTables: ReadonlySet<string>;
    existingSettings?: ReadonlyMap<string, StoredSettingEntry>;
    scopes?: ReadonlySet<string>;
  },
): Promise<void> {
  const { entryIdBySlug, nowIso, existingTables, existingSettings, scopes } = options;
  if (existingTables.size === 0) return;

  const shouldSeed = (scope: string) => !scopes || scopes.has("full") || scopes.has(scope);

  const parsedNow = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const queue: QueuedStatement[] = [];

  if (
    shouldSeed("reactions") &&
    existingTables.has("entry_reactions") &&
    existingTables.has("entry_reaction_votes")
  ) {
    queue.push(
      delStmt(db, "entry_reaction_votes"),
      delStmt(db, "entry_reactions"),
      ...maybeUpsertSettingStmt(
        db,
        "reactions.config",
        DEFAULT_REACTIONS_CONFIG,
        nowIso,
        1,
        existingSettings,
      ),
    );
    const reactionRows: Array<[number, string, number, string]> = [];
    const welcomeId = entryIdBySlug.get("welcome-to-rin");
    if (welcomeId) {
      reactionRows.push(
        [welcomeId, "like", 42, nowIso],
        [welcomeId, "fire", 27, nowIso],
        [welcomeId, "insight", 35, nowIso],
        [welcomeId, "celebrate", 19, nowIso],
        [welcomeId, "love", 31, nowIso],
      );
    }
    const others = [...entryIdBySlug.entries()]
      .filter(([slug]) => slug !== "welcome-to-rin" && slug !== "about")
      .slice(0, 3);
    for (const [, id] of others) {
      reactionRows.push(
        [id, "like", 18, nowIso],
        [id, "insight", 14, nowIso],
        [id, "fire", 9, nowIso],
      );
    }
    queue.push(
      ...buildMultiRowInsertStatements(db, {
        prefix: "INSERT INTO entry_reactions (entry_id, reaction_key, count, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?)",
        rows: reactionRows,
      }),
    );
  }

  if (
    shouldSeed("mailbox") &&
    existingTables.has("plugin_mailbox_mailboxes") &&
    existingTables.has("plugin_mailbox_messages") &&
    existingTables.has("plugin_mailbox_attachments")
  ) {
    const { mailboxes, messages } = buildMailboxRows(nowMs);
    queue.push(
      delStmt(db, "plugin_mailbox_attachments"),
      delStmt(db, "plugin_mailbox_messages"),
      delStmt(db, "plugin_mailbox_mailboxes"),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO plugin_mailbox_mailboxes (id, address, label, icon, color, enabled, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?)",
        rows: mailboxes,
      }),
      ...buildMultiRowInsertStatements(db, {
        prefix: `INSERT INTO plugin_mailbox_messages
          (mailbox_id, message_id, from_address, from_name, to_address, cc_json, reply_to, subject, snippet, text_body, html_body, headers_json, attachments_json, raw_size, is_read, received_at)`,
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows: messages,
        defaultRowWeight: 600,
      }),
    );
  }

  if (shouldSeed("shortlinks") && existingTables.has("shortlinks")) {
    const shortlinkRows = buildShortlinkRows(nowMs, nowIso);
    const shortlinkCodes = shortlinkRows.map((r) => r[0] as string);
    if (shortlinkCodes.length > 0) {
      const placeholders = shortlinkCodes.map(() => "?").join(", ");
      queue.push({
        stmt: db
          .prepare(`DELETE FROM shortlinks WHERE code NOT IN (${placeholders})`)
          .bind(...shortlinkCodes),
        weightChars: 64 + shortlinkCodes.length * 16,
      });
    } else {
      queue.push(delStmt(db, "shortlinks"));
    }
    queue.push(
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO shortlinks (code, target_url, title, description, status_code, enabled, clicks, expires_at, last_clicked_at, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        suffix: `ON CONFLICT(code) DO UPDATE SET
          target_url = excluded.target_url,
          title = excluded.title,
          description = excluded.description,
          status_code = excluded.status_code,
          enabled = excluded.enabled,
          clicks = MAX(shortlinks.clicks, excluded.clicks),
          expires_at = excluded.expires_at,
          updated_at = excluded.updated_at`,
        rows: shortlinkRows,
      }),
    );
  }

  if (
    shouldSeed("friend-circle") &&
    existingTables.has("friend_circle_sources") &&
    existingTables.has("friend_circle_items")
  ) {
    if (existingTables.has("friend_circle_channels")) {
      const v2 = buildFriendCircleV2Data(nowMs, nowIso);
      queue.push(
        delStmt(db, "friend_circle_items"),
        delStmt(db, "friend_circle_sources"),
        delStmt(db, "friend_circle_channels"),
        ...maybeUpsertSettingStmt(
          db,
          "friend_circle.routes",
          v2.routesSetting,
          nowIso,
          1,
          existingSettings,
        ),
        ...maybeUpsertSettingStmt(
          db,
          "friend_circle.showcase_channels",
          v2.showcaseSetting,
          nowIso,
          1,
          existingSettings,
        ),
        ...buildMultiRowInsertStatements(db, {
          prefix:
            "INSERT INTO friend_circle_channels (id, slug, route_path, title, layout, columns, card_template, mount_showcase_slot, show_in_nav, enabled, sort_order, created_at, updated_at)",
          rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rows: v2.channels,
        }),
        ...buildMultiRowInsertStatements(db, {
          prefix:
            "INSERT INTO friend_circle_sources (id, channel_id, name, site_url, feed_url, avatar_url, enabled, moderation_mode, pinned, last_status, last_error, last_fetched_at, item_count, created_at, updated_at)",
          rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rows: v2.sources,
        }),
        ...buildMultiRowInsertStatements(db, {
          prefix:
            "INSERT INTO friend_circle_items (source_id, guid, title, link, summary, author, status, meta_json, published_at, fetched_at)",
          rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rows: v2.items,
          defaultRowWeight: 420,
        }),
      );
    } else {
      const { sources, items } = buildFriendCircleRows(nowMs, nowIso);
      queue.push(
        delStmt(db, "friend_circle_items"),
        delStmt(db, "friend_circle_sources"),
        ...buildMultiRowInsertStatements(db, {
          prefix:
            "INSERT INTO friend_circle_sources (id, name, site_url, feed_url, avatar_url, enabled, last_status, last_error, last_fetched_at, item_count, created_at, updated_at)",
          rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
          rows: sources,
        }),
        ...buildMultiRowInsertStatements(db, {
          prefix:
            "INSERT INTO friend_circle_items (source_id, guid, title, link, summary, author, published_at, fetched_at)",
          rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?)",
          rows: items,
        }),
      );
    }
  }

  if (shouldSeed("media-shelf") && existingTables.has("media_shelf_items")) {
    queue.push(
      delStmt(db, "media_shelf_items"),
      ...maybeUpsertSettingStmt(
        db,
        "mediaShelf.config",
        DEFAULT_MEDIA_SHELF_CONFIG,
        nowIso,
        0,
        existingSettings,
      ),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO media_shelf_items (category, status, title, original_title, cover_url, external_url, source, source_id, progress, total_progress, rating, note, updated_at, created_at)",
        rowPlaceholder: "(?, ?, ?, ?, '', ?, 'manual', NULL, ?, ?, ?, ?, ?, ?)",
        rows: buildMediaShelfRows(nowMs),
      }),
    );
  }

  if (
    shouldSeed("guestbook") &&
    existingTables.has("guestbook_messages") &&
    existingTables.has("guestbook_settings")
  ) {
    queue.push(
      delStmt(db, "guestbook_messages"),
      delStmt(db, "guestbook_settings"),
      {
        stmt: db
          .prepare("INSERT INTO guestbook_settings (key, value_json, updated_at) VALUES (?, ?, ?)")
          .bind("config", JSON.stringify(DEFAULT_GUESTBOOK_CONFIG), nowIso),
        weightChars: 128,
      },
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO guestbook_messages (author_name, author_email, author_url, mood, content, status, is_pinned, owner_reply, replied_at, ip_hash, created_at)",
        rowPlaceholder: "(?, '', ?, ?, ?, 'approved', ?, ?, ?, 'demo-hash', ?)",
        rows: buildGuestbookRows(nowMs),
      }),
    );
  }

  if (
    shouldSeed("now") &&
    existingTables.has("now_profile") &&
    existingTables.has("now_snapshots") &&
    existingTables.has("uses_items")
  ) {
    const { profile, snapshots, usesItems } = buildNowRows(nowMs, nowIso);
    queue.push(
      delStmt(db, "now_profile"),
      delStmt(db, "now_snapshots"),
      delStmt(db, "uses_items"),
      {
        stmt: db
          .prepare(
            "INSERT INTO now_profile (id, emoji, status_text, location, note_markdown, sections_json, updated_at) VALUES (1, ?, ?, ?, ?, ?, ?)",
          )
          .bind(
            profile.emoji,
            profile.statusText,
            profile.location,
            profile.noteMd,
            profile.sectionsJson,
            profile.updatedAt,
          ),
        weightChars: 600,
      },
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO now_snapshots (emoji, status_text, location, note_markdown, sections_json, created_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?)",
        rows: snapshots,
      }),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO uses_items (category, name, subtitle, url, tags_json, sort_order, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?)",
        rows: usesItems,
      }),
    );
  }

  if (
    shouldSeed("polls") &&
    existingTables.has("polls") &&
    existingTables.has("poll_options") &&
    existingTables.has("poll_votes")
  ) {
    const { polls, options } = buildPollRows(nowMs, nowIso);
    queue.push(
      delStmt(db, "poll_votes"),
      delStmt(db, "poll_options"),
      delStmt(db, "polls"),
      ...maybeUpsertSettingStmt(
        db,
        "polls.settings",
        { showPublicPage: true },
        nowIso,
        1,
        existingSettings,
      ),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO polls (id, slug, question, entry_slug, allow_multiple, status, expires_at, total_votes, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)",
        rows: polls,
      }),
      ...buildMultiRowInsertStatements(db, {
        prefix: "INSERT INTO poll_options (poll_id, label, sort_order, vote_count)",
        rowPlaceholder: "(?, ?, ?, ?)",
        rows: options,
      }),
    );
  }

  if (shouldSeed("downloads") && existingTables.has("download_resources")) {
    const downloadRows = buildDownloadRows(nowMs, nowIso);
    const downloadSlugs = downloadRows.map((r) => r[0] as string);
    if (downloadSlugs.length > 0) {
      const placeholders = downloadSlugs.map(() => "?").join(", ");
      queue.push({
        stmt: db
          .prepare(`DELETE FROM download_resources WHERE slug NOT IN (${placeholders})`)
          .bind(...downloadSlugs),
        weightChars: 64 + downloadSlugs.length * 24,
      });
    } else {
      queue.push(delStmt(db, "download_resources"));
    }
    queue.push(
      ...maybeUpsertSettingStmt(
        db,
        "downloads.settings",
        { showPublicPage: true },
        nowIso,
        1,
        existingSettings,
      ),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO download_resources (slug, entry_slug, title, version, file_size, license, extract_code, note, mirrors_json, download_count, status, sort_order, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
        suffix: `ON CONFLICT(slug) DO UPDATE SET
          entry_slug = excluded.entry_slug,
          title = excluded.title,
          version = excluded.version,
          file_size = excluded.file_size,
          license = excluded.license,
          extract_code = excluded.extract_code,
          note = excluded.note,
          mirrors_json = excluded.mirrors_json,
          download_count = MAX(download_resources.download_count, excluded.download_count),
          status = excluded.status,
          sort_order = excluded.sort_order,
          updated_at = excluded.updated_at`,
        rows: downloadRows,
      }),
    );
  }

  if (shouldSeed("polls") || shouldSeed("downloads")) {
    queue.push(...buildWelcomeEmbedSyncStatements(db, { entryIdBySlug, existingTables }));
  }

  if (shouldSeed("showcase") && existingTables.has("showcase_products")) {
    queue.push(
      delStmt(db, "showcase_products"),
      ...maybeUpsertSettingStmt(
        db,
        "showcase.home",
        DEFAULT_SHOWCASE_HOME_SETTINGS,
        nowIso,
        1,
        existingSettings,
      ),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO showcase_products (slug, name, tagline, icon_url, version, category, tags_json, platforms_json, screenshots_json, features_json, body_md, body_html, status, include_in_feed, sort_order, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows: buildShowcaseRows(nowMs, nowIso),
        defaultRowWeight: 900,
      }),
    );
  }

  if (queue.length === 0) return;
  await executeBatchedStatements(db, queue);
}

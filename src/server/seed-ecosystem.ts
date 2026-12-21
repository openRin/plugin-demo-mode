import type { RinD1Database } from "@openrin/contracts";
import {
  buildMultiRowInsertStatements,
  executeBatchedStatements,
  type QueuedStatement,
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

function upsertSettingStmt(
  db: RinD1Database,
  key: string,
  value: unknown,
  nowIso: string,
  isPublic: 0 | 1 = 1,
): QueuedStatement {
  const json = JSON.stringify(value);
  return {
    stmt: db
      .prepare(
        `INSERT INTO site_settings (key, value_json, is_public, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, is_public = excluded.is_public, updated_at = excluded.updated_at`,
      )
      .bind(key, json, isPublic, nowIso),
    weightChars: key.length + json.length + 64,
  };
}

function delStmt(db: RinD1Database, table: string): QueuedStatement {
  return { stmt: db.prepare(`DELETE FROM ${table}`), weightChars: 32 };
}

export async function seedInstalledEcosystemPlugins(
  db: RinD1Database,
  options: {
    entryIdBySlug: ReadonlyMap<string, number>;
    nowIso: string;
    existingTables: ReadonlySet<string>;
  },
): Promise<void> {
  const { entryIdBySlug, nowIso, existingTables } = options;
  if (existingTables.size === 0) return;

  const parsedNow = Date.parse(nowIso);
  const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now();
  const queue: QueuedStatement[] = [];

  if (existingTables.has("entry_reactions") && existingTables.has("entry_reaction_votes")) {
    queue.push(
      delStmt(db, "entry_reaction_votes"),
      delStmt(db, "entry_reactions"),
      upsertSettingStmt(db, "reactions.config", DEFAULT_REACTIONS_CONFIG, nowIso),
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

  if (existingTables.has("shortlinks")) {
    queue.push(
      delStmt(db, "shortlinks"),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO shortlinks (code, target_url, title, description, status_code, enabled, clicks, expires_at, last_clicked_at, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        rows: buildShortlinkRows(nowMs, nowIso),
      }),
    );
  }

  if (existingTables.has("friend_circle_sources") && existingTables.has("friend_circle_items")) {
    if (existingTables.has("friend_circle_channels")) {
      const v2 = buildFriendCircleV2Data(nowMs, nowIso);
      queue.push(
        delStmt(db, "friend_circle_items"),
        delStmt(db, "friend_circle_sources"),
        delStmt(db, "friend_circle_channels"),
        upsertSettingStmt(db, "friend_circle.routes", v2.routesSetting, nowIso),
        upsertSettingStmt(db, "friend_circle.showcase_channels", v2.showcaseSetting, nowIso),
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

  if (existingTables.has("media_shelf_items")) {
    queue.push(
      delStmt(db, "media_shelf_items"),
      upsertSettingStmt(db, "mediaShelf.config", DEFAULT_MEDIA_SHELF_CONFIG, nowIso, 0),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO media_shelf_items (category, status, title, original_title, cover_url, external_url, source, source_id, progress, total_progress, rating, note, updated_at, created_at)",
        rowPlaceholder: "(?, ?, ?, ?, '', ?, 'manual', NULL, ?, ?, ?, ?, ?, ?)",
        rows: buildMediaShelfRows(nowMs),
      }),
    );
  }

  if (existingTables.has("guestbook_messages") && existingTables.has("guestbook_settings")) {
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

  const welcomeEmbeds: Array<{ type: string; key: string }> = [];

  if (
    existingTables.has("polls") &&
    existingTables.has("poll_options") &&
    existingTables.has("poll_votes")
  ) {
    const { polls, options } = buildPollRows(nowMs, nowIso);
    queue.push(
      delStmt(db, "poll_votes"),
      delStmt(db, "poll_options"),
      delStmt(db, "polls"),
      upsertSettingStmt(db, "polls.settings", { showPublicPage: true }, nowIso),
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
    welcomeEmbeds.push({ type: "poll", key: "next-plugin-2026" });
  }

  if (existingTables.has("download_resources")) {
    queue.push(
      delStmt(db, "download_resources"),
      upsertSettingStmt(db, "downloads.settings", { showPublicPage: true }, nowIso),
      ...buildMultiRowInsertStatements(db, {
        prefix:
          "INSERT INTO download_resources (slug, entry_slug, title, version, file_size, license, extract_code, note, mirrors_json, download_count, status, sort_order, created_at, updated_at)",
        rowPlaceholder: "(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)",
        rows: buildDownloadRows(nowMs, nowIso),
      }),
    );
    welcomeEmbeds.unshift({ type: "download", key: "rin-starter-kit" });
  }

  const welcomeId = entryIdBySlug.get("welcome-to-rin");
  if (welcomeEmbeds.length > 0 && welcomeId) {
    const hasEntryEmbedsTable = existingTables.has("entry_embeds");
    if (hasEntryEmbedsTable) {
      queue.push(delStmt(db, "entry_embeds"));
      queue.push(
        ...buildMultiRowInsertStatements(db, {
          prefix: "INSERT INTO entry_embeds (entry_id, embed_type, embed_key)",
          rowPlaceholder: "(?, ?, ?)",
          rows: welcomeEmbeds.map((e) => [welcomeId, e.type, e.key]),
        }),
      );
    }
    const mdAppend = welcomeEmbeds.map((e) => `\n\n[[${e.type}:${e.key}]]\n`).join("");
    const htmlAppend = welcomeEmbeds
      .map(
        (e) =>
          `\n<div class="rin-embed" data-rin-embed="${e.type}" data-rin-embed-key="${e.key}"></div>`,
      )
      .join("");
    queue.push({
      stmt: db
        .prepare(
          "UPDATE entry_translations SET content_md = content_md || ?, rendered_html = rendered_html || ? WHERE entry_id = ?",
        )
        .bind(mdAppend, htmlAppend, welcomeId),
      weightChars: mdAppend.length + htmlAppend.length + 128,
    });
  }

  if (existingTables.has("showcase_products")) {
    queue.push(
      delStmt(db, "showcase_products"),
      upsertSettingStmt(db, "showcase.home", DEFAULT_SHOWCASE_HOME_SETTINGS, nowIso),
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

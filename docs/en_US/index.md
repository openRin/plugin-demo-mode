# Demo Mode Plugin

`demo-mode` (`@openrin/plugin-demo-mode`) is the official sandbox plugin powering Rin's public live demo (such as `demo.openrin.org`). It bundles a precompiled bilingual seed archive, scheduled Cron rollback, a global API safety guardrail, and a one-click demo login card.

> [!WARNING]
> **Security Note: Always Lock the Plugin & Review Blocked Actions**
>
> Set **`RIN_FORCE_PLUGINS="demo-mode"`** in production so visitors cannot disable the guardrails from Admin. When enabled, the global middleware filters all non-read requests (allowing `GET` / `HEAD` / `OPTIONS`):
>
> - **Blocked write prefixes** (`403 FORBIDDEN`, `messageKey: "demo.actionDisabled"`):
>   - `/v1/setup/*`
>   - `/v1/auth/profile/*`
>   - `/v1/users/*`
>   - `/v1/tokens/*`
>   - `/v1/admin/plugins/*`, `/v1/admin/modules/*`
>   - `/v1/admin/import/*`, `/v1/admin/media/*`, `/v1/admin/ai/*`
>   - `/v1/admin/db-migrator/*`, `/v1/admin/notifications/*`, `/v1/admin/oauth-oidc/*`, `/v1/admin/users/*`
>   - External plugin admin writes (read-only views preserved): `/v1/admin/mailbox/*`, `/v1/admin/shortlinks/*`, `/v1/admin/friend-circle/*`, `/v1/admin/media-shelf/*`, `/v1/admin/downloads/*`, `/v1/admin/showcase/*`, `/v1/admin/guestbook/*`, `/v1/admin/now/*`, `/v1/admin/polls/*`, `/v1/admin/reactions/*`, `/v1/admin/entry-notice/*`
> - **Restricted settings keys** (`PATCH /v1/admin/settings`, `403 FORBIDDEN`): Blocks `corsOrigins`, `oauth`, `oauthOidc`, `storage`, `ai`, `webhook`, and `turnstile`. General site metadata, themes, posts, moments, tags, comments, and friends remain open for visitors.

## Preview

![Demo Mode admin extension settings panel and hourly auto-reset corner badge](/screenshots/plugin-demo-mode-admin.webp)

## Installation & Environment Variables

### 1. Install & Force-Lock

- **Via environment variables (recommended)**: Set both `RIN_PLUGINS` and `RIN_FORCE_PLUGINS`;
- You can also install `openRin/plugin-demo-mode` in **Admin → Modules**, while still setting `RIN_FORCE_PLUGINS="demo-mode"` to lock it.

```bash
RIN_PLUGINS="openRin/plugin-demo-mode#main"
RIN_FORCE_PLUGINS="demo-mode"
```

### 2. Environment Variables (4 Optional)

| Variable | Default | Description |
| --- | --- | --- |
| `RIN_DEMO_USERNAME` | `demo` | Demo admin username |
| `RIN_DEMO_PASSWORD` | `demo1234` | Demo admin password (the default reuses the precomputed password hash with zero extra CPU cost) |
| `RIN_DEMO_RESET_INTERVAL` | `hourly` | Reset interval label exposed via `/info` |
| `RIN_DEMO_THEME` | Archive default | Overrides the default active theme ID after rollback (e.g., `shiue`) |

### 3. Visitor Experience

- **One-click sign-in**: Displays the demo credentials card and quick sign-in button on `/login`, plus a floating demo-mode badge inside Admin.
- **Automatic & manual rollback**: Cloudflare Cron triggers `demo-mode:reset` to restore the sandbox; admins can also trigger **Reset now** under **Settings → Demo Mode**, which silently re-authenticates the demo session and reloads.

<details>
<summary>Developer Reference: Manifest, HTTP API, deflate-raw Archive & 17-Table Reset</summary>

### Manifest & Dependencies (`rin.plugin.json`)

| Field | Value |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `demo-mode` |
| `kind` | `plugin` |
| `defaultEnabled` | `true` |
| `server` | `src/index.ts` |
| `admin` | `src/admin.ts` |

Server dependencies: `inject: { required: ["router", "cron"], optional: ["internalFetch"] }`.

### Plugin HTTP Routes (`/api/v1/plugins/demo-mode`)

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /api/v1/plugins/demo-mode/info` | Public | Returns `{ enabled: true, username, password, resetInterval }` for the login overlay. |
| `GET /api/v1/plugins/demo-mode/media-manifest` | Public | Returns expected `images` specs (`seed-media-specs.json`) and currently `uploaded` entries from `plugin_kv`. |
| `POST /api/v1/plugins/demo-mode/seed` | Public (idempotent) | Initializes or refreshes the database if uninitialized or fingerprint changed (`201 { seeded: true, cacheEpoch }`); otherwise returns `200 { seeded: false }`. |
| `POST /api/v1/plugins/demo-mode/rollback` | Admin (`user.role === "admin"`) | Immediately executes `resetDemoDatabase` and returns `{ rolledBack: true, cacheEpoch }`. |
| `POST /api/v1/plugins/demo-mode/media` | SHA-256 allowlist validated | Accepts `multipart/form-data` (`archivePath` + `file`), verifies SHA-256 against `seed-media-specs.json`, tags an internal request with `allowInternalDemoRequest`, forwards to `/v1/admin/media/upload` via `internalFetch`, and persists the resulting asset into `plugin_kv`. |

### `deflate-raw` Seed Archive & 17-Table Reset Internals

- **Build-time precompilation & compression**: `bun run build:content` compiles all Markdown under `content/` into `src/generated/seed-archive.deflate.ts` using `deflate-raw` + Base64; at runtime `archive-loader.ts` lazily inflates it via Workers-native `DecompressionStream("deflate-raw")` and caches the result.
- **Idempotent fingerprinting**: Computes `demo.seed_fingerprint` from `contentHash` plus uploaded media metadata stored in `plugin_kv` (`plugin_id = 'demo-mode'`, `key = 'media_manifest'`), reseeding only on change or empty DB.
- **Ordered wipe across 17 core tables (`resetDemoDatabase`)**: Clears `entries_fts`, `comments`, `entry_tags`, `entry_translations`, `entry_stats`, `entries`, `tags`, `moments`, `friends`, `media_variants`, `media_assets`, `analytics_buckets`, `sessions`, `api_tokens`, `oauth_accounts`, `users`, and `site_settings` in foreign-key-safe order while keeping `plugin_kv` intact; merges writes via `db.batch()` and monotonically bumps `cache.epoch`.

### Database & Storage

No dedicated migrations. Reuses `plugin_kv` (`plugin_id = "demo-mode"`, `key = "media_manifest"`) and `site_settings` (`demo.seed_fingerprint`).

### Rebuilding Seed Content & Testing

```bash
bun install
bun run build:content
bun run check
bun run test
```

</details>

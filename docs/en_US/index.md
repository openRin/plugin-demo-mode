# Demo Mode Plugin

`demo-mode` (`@openrin/plugin-demo-mode`, repo `openRin/plugin-demo-mode`) is the official sandbox plugin powering Rin's public live demo (such as `demo.openrin.org`). It ships a precompiled bilingual (`zh-CN` / `en`) seed archive, automatic Cron rollback, a global API safety-guardrail middleware, SHA-256-verified demo media seeding, and Admin UI helpers for one-click sign-in and manual rollback.

## Architecture & Directory Layout

```text
plugin-demo-mode/
├── rin.plugin.json
├── package.json
├── README.md
├── docs/
│   ├── zh_CN/index.md
│   └── en_US/index.md
├── content/                         # Source bilingual posts, pages, moments, comments & friends
├── scripts/
│   └── build-seed-manifest.ts       # Build-time compiler producing seed-archive.deflate.ts & seed-media-specs.json
└── src/
    ├── index.ts                     # Server entry: /v1/plugins/demo-mode routes, guard middleware & Cron job
    ├── admin.ts                     # Admin entry: login quick-signin card, badge overlay & rollback section
    ├── generated/
    │   ├── seed-archive.deflate.ts  # Deflate-raw compressed base64 precompiled seed bundle
    │   └── seed-media-specs.json    # Expected sample image paths, SHA-256 digests & dimensions
    ├── server/
    │   ├── config.ts                # Environment variable reader (credentials & reset interval)
    │   ├── guard.ts                 # Global mutation guardrail & WeakSet internal-request bypass
    │   ├── seed.ts                  # Batched DB wipe & reseed engine (resetDemoDatabase / seedDemoIfUninitialized)
    │   ├── archive-loader.ts        # Lazy archive loader & relative image path rewriter
    │   ├── data.ts                  # Default demo site metadata & theme settings
    │   └── crypto.ts                # Password hashing & opaque signing secret generation
    └── admin/
        ├── DemoSettingsSection.ts   # Settings card with confirmation modal, rollback & auto re-login
        └── admin-i18n.ts            # Bilingual Admin UI copy
```

### Seed Fingerprinting & Batched Rollback (`server/seed.ts`)

- **Build-time precompilation & compression**: Running `bun run build:content` compiles all Markdown under `content/` and writes a `deflate-raw`-compressed base64 module to `src/generated/seed-archive.deflate.ts`; at runtime `archive-loader.ts` lazily inflates it via Workers-native `DecompressionStream("deflate-raw")` and caches the parsed archive, reducing Worker bundle size and avoiding Markdown parsing at runtime.
- **Idempotent seeding (`seedDemoIfUninitialized`)**: Computes `demo.seed_fingerprint` from `contentHash` plus uploaded media entries stored in `plugin_kv` (`plugin_id = 'demo-mode'`, `key = 'media_manifest'`), reseeding only when uninitialized or when the fingerprint changes.
- **Ordered wipe & batched writes (`resetDemoDatabase`)**:
  - Clears 17 core tables in foreign-key-safe order (`entries_fts`, `comments`, `entry_tags`, `entry_translations`, `entry_stats`, `entries`, `tags`, `moments`, `friends`, `media_variants`, `media_assets`, `analytics_buckets`, `sessions`, `api_tokens`, `oauth_accounts`, `users`, `site_settings`) while leaving `plugin_kv` intact so uploaded demo media URLs persist across rollbacks.
  - Flushes writes in bounded `db.batch()` chunks (`<= 40` statements and `<= 250,000` estimated chars) and monotonically bumps `cache.epoch`.
  - Honors `RIN_DEMO_THEME` if set to override the default active theme after reset.

## Manifest & Capabilities

| Field | Value |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `demo-mode` |
| `kind` | `plugin` |
| `defaultEnabled` | `true` |
| `server` | `src/index.ts` |
| `admin` | `src/admin.ts` |

Server dependencies: `inject: { required: ["router", "cron"], optional: ["internalFetch"] }`.

## HTTP API, Safety Guardrails & Cron Contracts

### Plugin HTTP Routes (`/api/v1/plugins/demo-mode`)

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /api/v1/plugins/demo-mode/info` | Public | Returns `{ enabled: true, username, password, resetInterval }` for the login overlay. |
| `GET /api/v1/plugins/demo-mode/media-manifest` | Public | Returns expected `images` specs (`seed-media-specs.json`) and currently `uploaded` entries from `plugin_kv`. |
| `POST /api/v1/plugins/demo-mode/seed` | Public (idempotent) | Initializes or refreshes the database if uninitialized or fingerprint changed (`201 { seeded: true, cacheEpoch }`); otherwise returns `200 { seeded: false }`. |
| `POST /api/v1/plugins/demo-mode/rollback` | Admin (`user.role === "admin"`) | Immediately executes `resetDemoDatabase` and returns `{ rolledBack: true, cacheEpoch }`. |
| `POST /api/v1/plugins/demo-mode/media` | SHA-256 allowlist validated | Accepts `multipart/form-data` (`archivePath` + `file`), verifies SHA-256 against `seed-media-specs.json`, tags an internal request with `allowInternalDemoRequest`, forwards to `/v1/admin/media/upload` via `internalFetch`, and persists the resulting asset & variants into `plugin_kv`. |

### Global API Guardrail Middleware (`server/guard.ts`)

`src/index.ts` mounts `router.use("*", demoApiMiddleware)` globally. All `GET`, `HEAD`, `OPTIONS`, and `WeakSet`-whitelisted internal requests pass through; mutations are filtered as follows:

- **Blocked write prefixes** (`403 FORBIDDEN`, `messageKey: "demo.actionDisabled"`):
  - `/v1/setup/*`, `/v1/auth/profile/*`, `/v1/users/*`, `/v1/tokens/*`
  - `/v1/admin/plugins/*`, `/v1/admin/import/*`, `/v1/admin/media/*`, `/v1/admin/ai/*`
- **Restricted settings keys** (`PATCH /v1/admin/settings`, `403 FORBIDDEN`, `messageKey: "demo.sensitiveSettingsDisabled"`):
  - Blocks `corsOrigins`, `oauth`, `storage`, `ai`, `webhook`, and `turnstile`. Content creation/editing, comments, moments, friends, and theme customization remain open for visitors.

### Cron Rollback

`src/index.ts` registers `cron.register("demo-mode:reset", ...)` so every Cloudflare Cron Trigger resets the database cleanly via `resetDemoDatabase(db, env)`.

### Admin UI Slots (`src/admin.ts`)

- `root:overlay` (`demo-mode:overlay`): Renders the demo credentials & one-click sign-in card on `/login`, and a floating demo-mode badge on authenticated Admin pages.
- `settings:sections` (`demo-mode:settings`, `order: 15`): Adds a **Demo Mode** settings card with a confirmation-guarded **Reset now** button that calls `/api/v1/plugins/demo-mode/rollback`, silently re-authenticates the demo user, and reloads.

## Database Tables & Migrations

No dedicated migrations. Uploaded demo media metadata is persisted in `plugin_kv` (`plugin_id = "demo-mode"`, `key = "media_manifest"`), and the seed fingerprint is stored in `site_settings` (`demo.seed_fingerprint`).

## Installation, Environment Variables & Development

Install via `RIN_PLUGINS` and lock the plugin ID via `RIN_FORCE_PLUGINS` so visitors cannot disable the guardrails at runtime:

```bash
RIN_PLUGINS="openRin/plugin-demo-mode#main"
RIN_FORCE_PLUGINS="demo-mode"
```

### Optional Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `RIN_DEMO_USERNAME` | `demo` | Demo admin username. |
| `RIN_DEMO_PASSWORD` | `demo1234` | Demo admin password (the default reuses the precomputed password hash with zero extra CPU cost). |
| `RIN_DEMO_RESET_INTERVAL` | `hourly` | Reset interval label exposed via `/info`. |
| `RIN_DEMO_THEME` | Archive default | Overrides the default active theme ID after rollback (e.g., `shiue`). |

### Rebuilding Seed Content & Testing

After editing files under `content/`, regenerate the precompiled seed bundle before checking or testing:

```bash
bun install
bun run build:content
bun run check
bun run test
```

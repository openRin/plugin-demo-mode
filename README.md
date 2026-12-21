# @openrin/plugin-demo-mode

Official Demo Mode sandbox plugin for [Rin](https://github.com/openRin/Rin).

## Features

- **Precompiled Bilingual Auto-Seed**: Initializes empty D1 databases with precompiled bilingual (`zh-CN` / `en`) posts, pages, moments, friends, comments, and FTS5 search index, with fingerprint-based idempotency (`POST /api/v1/plugins/demo-mode/seed`) and SHA-256-verified demo media seeding (`POST /api/v1/plugins/demo-mode/media`).
- **Hourly Cron & Manual Rollback**: Resets all visitor changes via Cloudflare Cron Triggers (`demo-mode:reset`) or on demand from **Admin -> Settings** (`POST /api/v1/plugins/demo-mode/rollback`), monotonically bumping `cache.epoch` while preserving uploaded demo media metadata in `plugin_kv`.
- **Safety Guardrails**: Globally blocks setup, password/profile edits, user/API token mutations, plugin/module toggles, imports, media uploads, AI/notification/OAuth endpoints, external plugin admin writes (preserving read-only views), and sensitive settings (`corsOrigins`, `oauth`, `oauthOidc`, `storage`, `ai`, `webhook`, `turnstile`) while leaving content and theme customization open.
- **Admin UX**: Displays a one-click demo login card on `/admin/login`, a dismissible desktop-only demo pill inside Admin (auto-hidden on Settings and when save/batch bars are open), and a confirmation-guarded rollback card in Settings.

## Preview

<a href="https://docs.openrin.org/screenshots/plugin-demo-mode-admin.webp"><img src="https://docs.openrin.org/screenshots/plugin-demo-mode-admin-1440w.webp" alt="Demo Mode admin extension settings panel and hourly auto-reset corner badge" /></a>

## Installation

Install via `RIN_PLUGINS` and lock the module via `RIN_FORCE_PLUGINS` so it cannot be disabled at runtime:

```bash
RIN_PLUGINS="openRin/plugin-demo-mode#main"
RIN_FORCE_PLUGINS="demo-mode"
```

Optional environment variables:

- `RIN_DEMO_USERNAME` (default: `demo`)
- `RIN_DEMO_PASSWORD` (default: `demo1234`)
- `RIN_DEMO_RESET_INTERVAL` (default: `hourly`)
- `RIN_DEMO_THEME` (optional theme ID override after reset, e.g. `shiue`)

## Documentation

- [中文开发文档](./docs/zh_CN/index.md)
- [English Developer Docs](./docs/en_US/index.md)

## Development

```bash
bun install
bun run build:content
bun run check
bun run test
```

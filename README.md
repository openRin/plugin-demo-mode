# @openrin/plugin-demo-mode

Standalone Demo Mode plugin for [Rin](https://github.com/openRin/Rin).

## Features

- **Auto-Seed**: Automatically initializes an empty D1 database with bilingual (`zh-CN` / `en`) sample posts, moments, friends, comments, and FTS5 search index.
- **Cron Rollback**: Resets all visitor changes on Cloudflare Cron Triggers (`onScheduled`) and bumps `cache.epoch` monotonically.
- **Safety Guardrails**: Blocks password/profile edits, user/API token mutations, plugin deploys, imports, media uploads, AI endpoints, and sensitive integration settings while keeping content editing and theme customization open.
- **Admin UX**: Pre-fills demo credentials on `/admin/login` and displays a reset badge in the Admin topbar.

## Installation

Add to `RIN_FORCE_PLUGINS` (recommended, locks the module so it cannot be disabled at runtime):

```bash
RIN_FORCE_PLUGINS="openRin/plugin-demo-mode"
```

Optional environment variables:

- `RIN_DEMO_USERNAME` (default: `demo`)
- `RIN_DEMO_PASSWORD` (default: `demo1234`)
- `RIN_DEMO_RESET_INTERVAL` (default: `hourly`)

# Demo Mode 演示沙箱

`demo-mode`（`@openrin/plugin-demo-mode`）是 OpenRin 官方公开在线演示站点（如 `demo.openrin.org`）使用的演示沙箱插件。它内置预编译的双语示例内容包、定时 Cron 自动回滚、全局 API 安全护栏以及登录页一键演示登录卡片。

> [!WARNING]
> **安全必读：务必锁定插件并了解拦截范围**
>
> 建议在部署环境中同时设置 **`RIN_FORCE_PLUGINS="demo-mode"`**，防止访客在管理后台手动禁用演示护栏。启用后，所有非只读请求（`GET` / `HEAD` / `OPTIONS` 除外）会经过全局护栏中间件：
>
> - **完全禁止的写接口路径**（返回 `403 FORBIDDEN`，`messageKey: "demo.actionDisabled"`）：
>   - `/v1/setup/*`
>   - `/v1/auth/profile/*`
>   - `/v1/users/*`
>   - `/v1/tokens/*`
>   - `/v1/admin/plugins/*`、`/v1/admin/modules/*`
>   - `/v1/admin/import/*`、`/v1/admin/media/*`、`/v1/admin/ai/*`
>   - `/v1/admin/db-migrator/*`、`/v1/admin/notifications/*`、`/v1/admin/oauth-oidc/*`、`/v1/admin/users/*`
>   - 外部生态插件后台写操作（保留只读预览）：`/v1/admin/mailbox/*`、`/v1/admin/shortlinks/*`、`/v1/admin/friend-circle/*`、`/v1/admin/media-shelf/*`、`/v1/admin/downloads/*`、`/v1/admin/showcase/*`、`/v1/admin/guestbook/*`、`/v1/admin/now/*`、`/v1/admin/polls/*`、`/v1/admin/reactions/*`、`/v1/admin/entry-notice/*`
> - **受限的设置更新字段**（`PATCH /v1/admin/settings`，返回 `403 FORBIDDEN`）：禁止修改 `corsOrigins`、`oauth`、`oauthOidc`、`storage`、`ai`、`webhook`、`turnstile`；站点基本信息、主题外观、文章、随笔、标签、评论与友链等日常编辑保持开放。

## 界面预览

![Demo Mode 管理后台扩展设置与右下角每小时自动重置标识](/screenshots/plugin-demo-mode-admin.webp)

## 安装与环境变量

### 1. 安装并强制锁定

- **通过环境变量部署（推荐）**：同时添加 `RIN_PLUGINS` 与 `RIN_FORCE_PLUGINS`；
- 也可在 **管理后台 → 模块** 中安装 `openRin/plugin-demo-mode`，但仍需配置 `RIN_FORCE_PLUGINS="demo-mode"` 锁定。

```bash
RIN_PLUGINS="openRin/plugin-demo-mode#main"
RIN_FORCE_PLUGINS="demo-mode"
```

### 2. 环境变量（4 项可选）

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `RIN_DEMO_USERNAME` | `demo` | 演示管理员登录用户名 |
| `RIN_DEMO_PASSWORD` | `demo1234` | 演示管理员登录密码（使用默认值时直接复用预计算密码哈希，零额外 CPU 开销） |
| `RIN_DEMO_RESET_INTERVAL` | `hourly` | 展示在管理端提示文案中的重置频率标识 |
| `RIN_DEMO_THEME` | 归档默认主题 | 覆盖演示站点重置后的默认激活主题 ID（如 `shiue`） |

### 3. 运行体验

- **登录页一键登录**：在 `/login` 底部自动展示演示账号密码卡片与「一键登录」按钮，进入后台后右下角常驻演示模式徽章。
- **自动与手动回滚**：Cloudflare Cron 触发 `demo-mode:reset` 自动还原演示数据；管理员也可在站点设置页的 **演示模式** 卡片点击「立即回滚」，清空会话后自动以演示账号静默重登并刷新。

<details>
<summary>开发者参考：清单、HTTP API、deflate-raw 种子归档与 17 表回滚机制</summary>

### 清单与依赖（`rin.plugin.json`）

| 字段 | 值 |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `demo-mode` |
| `kind` | `plugin` |
| `defaultEnabled` | `true` |
| `server` | `src/index.ts` |
| `admin` | `src/admin.ts` |

服务端依赖声明：`inject: { required: ["router", "cron"], optional: ["internalFetch"] }`。

### 插件 HTTP 路由（`/api/v1/plugins/demo-mode`）

| 方法与路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /api/v1/plugins/demo-mode/info` | 公开 | 返回 `{ enabled: true, username, password, resetInterval }` 供登录页渲染演示账号与一键登录按钮。 |
| `GET /api/v1/plugins/demo-mode/media-manifest` | 公开 | 返回示例媒体规格 `images`（来自 `seed-media-specs.json`）及已上传记录 `uploaded`（来自 `plugin_kv`）。 |
| `POST /api/v1/plugins/demo-mode/seed` | 公开（幂等） | 若数据库未初始化或种子指纹发生变化，重建演示数据并返回 `201 { seeded: true, cacheEpoch }`；否则返回 `200 { seeded: false }`。 |
| `POST /api/v1/plugins/demo-mode/rollback` | 管理员（`user.role === "admin"`） | 立即执行 `resetDemoDatabase` 重置所有演示数据并返回 `{ rolledBack: true, cacheEpoch }`。 |
| `POST /api/v1/plugins/demo-mode/media` | 经 SHA-256 严格白名单校验 | 接收 `multipart/form-data`（`archivePath` + `file`），校验 SHA-256 精确匹配 `seed-media-specs.json` 后，经 `allowInternalDemoRequest` 与 `internalFetch` 转发至 `/v1/admin/media/upload`，并记录到 `plugin_kv`。 |

### `deflate-raw` 预编译种子与 17 表重置机制

- **构建期预编译与压缩**：执行 `bun run build:content` 将 `content/` 下全部 Markdown 预编译并以 `deflate-raw` 压缩写入 `src/generated/seed-archive.deflate.ts`；运行时按需通过 Workers 原生 `DecompressionStream("deflate-raw")` 解压并缓存。
- **幂等指纹判定**：结合 `contentHash` 与已上传媒体清单（`plugin_kv` 中 `plugin_id = 'demo-mode', key = 'media_manifest'`）计算 `demo.seed_fingerprint`，仅在未初始化或指纹变更时重建。
- **有序清空 17 张核心表（`resetDemoDatabase`）**：按外键安全顺序清空 `entries_fts` → `comments` → `entry_tags` → `entry_translations` → `entry_stats` → `entries` → `tags` → `moments` → `friends` → `media_variants` → `media_assets` → `analytics_buckets` → `sessions` → `api_tokens` → `oauth_accounts` → `users` → `site_settings`，保留 `plugin_kv` 中的示例媒体元数据；合并 `db.batch()` 写入并单调递增 `cache.epoch`。

### 数据库与存储

无独立建表迁移。复用平台 `plugin_kv`（`plugin_id = "demo-mode"`, `key = "media_manifest"`）与 `site_settings`（`demo.seed_fingerprint`）。

### 本地内容重建与测试

```bash
bun install
bun run build:content
bun run check
bun run test
```

</details>

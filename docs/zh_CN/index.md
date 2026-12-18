# Demo Mode 演示沙箱

`demo-mode`（包名 `@openrin/plugin-demo-mode`，仓库 `openRin/plugin-demo-mode`）是 OpenRin 官方公开在线演示站点（如 `demo.openrin.org`）使用的演示沙箱插件。它内置预编译的双语（`zh-CN` / `en`）示例内容归档、按小时自动 Cron 回滚机制、全局 API 安全护栏中间件、预上传媒体清单校验以及管理端一键登录与手动强制回滚界面。

## 架构与目录结构

```text
plugin-demo-mode/
├── rin.plugin.json
├── package.json
├── README.md
├── docs/
│   ├── zh_CN/index.md
│   └── en_US/index.md
├── content/                         # 原始双语示例文章、独立页面、随笔、评论与友链素材
├── scripts/
│   └── build-seed-manifest.ts       # 构建期预编译脚本：生成 seed-archive.deflate.ts 与 seed-media-specs.json
└── src/
    ├── index.ts                     # 服务端入口：挂载 /v1/plugins/demo-mode、全局 guard 中间件与 Cron 任务
    ├── admin.ts                     # 管理端入口：登录页一键演示卡片、角标徽章与设置页强制回滚区
    ├── generated/
    │   ├── seed-archive.deflate.ts  # deflate-raw 压缩并 Base64 编码的预编译完整种子包
    │   └── seed-media-specs.json    # 示例图片路径、SHA-256 哈希与尺寸规格清单
    ├── server/
    │   ├── config.ts                # 环境变量读取（账号、密码、重置周期）
    │   ├── guard.ts                 # 全局写操作拦截中间件与内部请求白名单（WeakSet）
    │   ├── seed.ts                  # 分批数据库清空与重建（resetDemoDatabase / seedDemoIfUninitialized）
    │   ├── archive-loader.ts        # 种子归档按需加载与 Markdown 相对图片路径重写
    │   ├── data.ts                  # 演示站点默认配置导出
    │   └── crypto.ts                # 密码哈希与随机签名密钥生成
    └── admin/
        ├── DemoSettingsSection.ts   # 设置页「强制立即回滚」卡片（回滚后自动静默重新登录）
        └── admin-i18n.ts            # 管理端中英文文案
```

### 种子指纹与高性能分批回滚（`server/seed.ts`）

- **构建期预编译与压缩**：执行 `bun run build:content` 将 `content/` 下全部 Markdown 预编译为 HTML/TOC/纯文本并以 `deflate-raw` 压缩写入 `src/generated/seed-archive.deflate.ts`；运行时按需通过 Workers 原生 `DecompressionStream("deflate-raw")` 解压并缓存，大幅降低 Worker 包体积与回滚时的 CPU 消耗。
- **幂等指纹判定（`seedDemoIfUninitialized`）**：结合 `contentHash` 与已上传媒体清单（存储于 `plugin_kv` 的 `plugin_id = 'demo-mode', key = 'media_manifest'`）计算 `demo.seed_fingerprint`；仅当站点未初始化或指纹变更时才执行重建。
- **有序清空与分片批处理（`resetDemoDatabase`）**：
  - 按外键安全顺序清空 17 张核心表（`entries_fts` → `comments` → `entry_tags` → `entry_translations` → `entry_stats` → `entries` → `tags` → `moments` → `friends` → `media_variants` → `media_assets` → `analytics_buckets` → `sessions` → `api_tokens` → `oauth_accounts` → `users` → `site_settings`），不触碰 `plugin_kv`，从而保留已上传的示例媒体元数据。
  - 按每批最多 40 条语句且估算载荷不超过 250,000 字符分批提交 `db.batch()`，单调递增 `cache.epoch` 以触发全站缓存失效。
  - 若配置了 `RIN_DEMO_THEME` 环境变量，则使用指定主题作为演示站点默认主题。

## 清单与能力声明

| 字段 | 值 |
| --- | --- |
| `manifestVersion` | `2` |
| `id` | `demo-mode` |
| `kind` | `plugin` |
| `defaultEnabled` | `true` |
| `server` | `src/index.ts` |
| `admin` | `src/admin.ts` |

服务端依赖声明：`inject: { required: ["router", "cron"], optional: ["internalFetch"] }`。

## HTTP API、安全护栏与 Cron 契约

### 插件 HTTP 路由（`/api/v1/plugins/demo-mode`）

| 方法与路径 | 权限 | 说明 |
| --- | --- | --- |
| `GET /api/v1/plugins/demo-mode/info` | 公开 | 返回 `{ enabled: true, username, password, resetInterval }` 供登录页渲染演示账号与一键登录按钮。 |
| `GET /api/v1/plugins/demo-mode/media-manifest` | 公开 | 返回示例媒体规格 `images`（来自 `seed-media-specs.json`）及已上传记录 `uploaded`（来自 `plugin_kv`）。 |
| `POST /api/v1/plugins/demo-mode/seed` | 公开（幂等） | 若数据库未初始化或种子指纹发生变化，自动重建演示数据并返回 `201 { seeded: true, cacheEpoch }`；否则返回 `200 { seeded: false }`。 |
| `POST /api/v1/plugins/demo-mode/rollback` | 管理员（`user.role === "admin"`） | 立即执行 `resetDemoDatabase` 重置所有演示数据并返回 `{ rolledBack: true, cacheEpoch }`。 |
| `POST /api/v1/plugins/demo-mode/media` | 经 SHA-256 严格白名单校验 | 接收 `multipart/form-data`（`archivePath` + `file`），校验文件 SHA-256 精确匹配 `seed-media-specs.json` 后，通过 `allowInternalDemoRequest` 绕过护栏并经由 `internalFetch` 转发至 `/v1/admin/media/upload`，最后将结果写入 `plugin_kv`。 |

### 全局安全护栏中间件（`server/guard.ts`）

`src/index.ts` 通过 `router.use("*", demoApiMiddleware)` 拦截所有非只读请求（放行 `GET` / `HEAD` / `OPTIONS` 及 `WeakSet` 标记的受信任内部请求）：

- **完全禁止的写接口路径**（返回 `403 FORBIDDEN`，`messageKey: "demo.actionDisabled"`）：
  - `/v1/setup/*`
  - `/v1/auth/profile/*`
  - `/v1/users/*`
  - `/v1/tokens/*`
  - `/v1/admin/plugins/*`
  - `/v1/admin/import/*`
  - `/v1/admin/media/*`
  - `/v1/admin/ai/*`
- **受限的设置更新字段**（`PATCH /v1/admin/settings`，返回 `403 FORBIDDEN`，`messageKey: "demo.sensitiveSettingsDisabled"`）：
  - 禁止修改 `corsOrigins`、`oauth`、`storage`、`ai`、`webhook`、`turnstile`；站点基本信息、主题外观、文章、随笔、标签、评论与友链等日常编辑均保持开放。

### Cron 定时回滚

`src/index.ts` 注册 `cron.register("demo-mode:reset", ...)`，在 Cloudflare Cron Trigger 触发时自动调用 `resetDemoDatabase(db, env)` 还原整个演示环境。

### 管理端插槽扩展（`src/admin.ts`）

- `root:overlay`（`demo-mode:overlay`）：在 `/login` 页面底部展示演示凭据卡片与「一键登录」按钮；进入后台其他页面后在右下角常驻演示模式徽章。
- `settings:sections`（`demo-mode:settings`，`order: 15`）：在站点设置页插入「演示模式」卡片，提供带二次确认弹窗的「立即回滚」按钮，并在回滚清空会话后自动用演示账号静默重登并刷新页面。

## 数据库表与迁移

无独立建表迁移。插件复用平台 `plugin_kv` 表（`plugin_id = "demo-mode"`, `key = "media_manifest"`）持久化示例媒体映射，并在 `site_settings` 中记录 `demo.seed_fingerprint`。

## 安装、环境变量与开发

建议同时通过 `RIN_PLUGINS` 安装并通过 `RIN_FORCE_PLUGINS` 锁定，防止访客在后台关闭演示护栏：

```bash
RIN_PLUGINS="openRin/plugin-demo-mode#main"
RIN_FORCE_PLUGINS="demo-mode"
```

### 可选环境变量

| 变量名 | 默认值 | 说明 |
| --- | --- | --- |
| `RIN_DEMO_USERNAME` | `demo` | 演示管理员登录用户名。 |
| `RIN_DEMO_PASSWORD` | `demo1234` | 演示管理员登录密码（使用默认值时直接复用预计算密码哈希，零额外 CPU 开销）。 |
| `RIN_DEMO_RESET_INTERVAL` | `hourly` | 展示在管理端提示文案中的重置频率标识。 |
| `RIN_DEMO_THEME` | 归档默认主题 | 覆盖演示站点重置后的默认激活主题 ID（如 `shiue`）。 |

### 本地内容重建与测试

修改 `content/` 下的示例文章、图片或评论后，先重新生成预编译种子包再运行检查：

```bash
bun install
bun run build:content
bun run check
bun run test
```

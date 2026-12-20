import { isoOffset } from "./seed-ecosystem-data.ts";

export const DEFAULT_SHOWCASE_HOME_SETTINGS = {
  mode: "off" as const,
  productSlug: "",
  feedTitle: "Rin Demo Apps",
  feedDescription: "OpenRin 演示站发布的独立应用与开源工具目录（支持 JSON Feed 1.1）。",
};

export function buildFriendCircleV2Data(nowMs: number, nowIso: string) {
  const icon = "https://docs.openrin.org/rin-icon.png";
  return {
    channels: [
      [1, "circle", "/circle", "友链朋友圈", "article", 1, "", 0, 1, 1, 0, isoOffset(nowMs, -30), nowIso],
      [2, "radar", "/radar", "朋友的产品墙", "product", 2, "", 1, 1, 1, 10, isoOffset(nowMs, -14), nowIso],
    ],
    routesSetting: {
      "/circle": "circle",
      "/radar": "radar",
    },
    showcaseSetting: [
      {
        slug: "radar",
        routePath: "/radar",
        title: "朋友的产品墙",
        layout: "product",
        columns: 2,
      },
    ],
    sources: [
      [1, 1, "林语的笔记", "https://lin.example.com", "https://lin.example.com/rss.xml", icon, 1, "auto", 0, "ok", "", isoOffset(nowMs, 0, -1), 2, isoOffset(nowMs, -20), nowIso],
      [2, 1, "猫屿手记", "https://miao.example.com", "https://miao.example.com/feed.xml", "", 1, "auto", 0, "ok", "", isoOffset(nowMs, 0, -2), 2, isoOffset(nowMs, -18), nowIso],
      [3, 1, "周航实验室", "https://zhou.example.com", "https://zhou.example.com/atom.xml", "", 1, "review", 0, "ok", "", isoOffset(nowMs, 0, -3), 1, isoOffset(nowMs, -15), nowIso],
      [4, 1, "凯的周末咖啡", "https://kai.example.com", "https://kai.example.com/rss.xml", "", 1, "auto", 0, "ok", "", isoOffset(nowMs, -4), 1, isoOffset(nowMs, -12), nowIso],
      [5, 2, "Indie Makers Hub", "https://makers.example.com", "https://makers.example.com/apps/feed.json", icon, 1, "auto", 1, "ok", "", isoOffset(nowMs, 0, -1), 2, isoOffset(nowMs, -10), nowIso],
      [6, 2, "Studio North", "https://north.example.com", "https://north.example.com/feed.json", "", 1, "review", 0, "ok", "", isoOffset(nowMs, 0, -2), 1, isoOffset(nowMs, -8), nowIso],
    ],
    items: [
      [1, "demo-lin-1", "用 CSS Subgrid 重构博客卡片对齐细节", "https://lin.example.com/posts/subgrid", "对比 Flex 与 Subgrid 在可变标题行数下的垂直基线对齐表现，附带最小可运行示例。", "林语", "approved", "", isoOffset(nowMs, 0, -5), nowIso],
      [2, "demo-miao-1", "冬季京都散步：从鸭川到哲学之道", "https://miao.example.com/kyoto-winter", "清晨七点的鸭川几乎没有游人，沿途拍下了一些银杏与木质咖啡馆的胶片照片。", "猫屿", "approved", "", isoOffset(nowMs, -1, -3), nowIso],
      [3, "demo-zhou-1", "Cloudflare D1 读副本与复合索引实测", "https://zhou.example.com/d1-indexes", "记录了在 50 万行文章记录上将查询延迟优化到 9ms 的索引设计过程。", "周航", "approved", "", isoOffset(nowMs, -2, -2), nowIso],
      [4, "demo-kai-1", "在家手冲耶加雪菲的三个小变量", "https://kai.example.com/pour-over", "水温、研磨度与闷蒸时间对风味酸质的影响记录，适合周末慢下来试试。", "凯", "approved", "", isoOffset(nowMs, -2, -11), nowIso],
      [1, "demo-lin-2", "为什么我把个人站迁移到了边缘渲染", "https://lin.example.com/edge-ssr", "去掉了繁重的构建管线后，文章修改到上线只需要几秒钟。", "林语", "approved", "", isoOffset(nowMs, -4, -1), nowIso],
      [2, "demo-miao-2", "重新阅读《设计心理学》的五条笔记", "https://miao.example.com/norman-notes", "关于可供性、意图映射与容错设计在现代 Web 后台界面中的克制应用。", "猫屿", "approved", "", isoOffset(nowMs, -6, -9), nowIso],
      [
        5,
        "demo-prod-1",
        "Haze Player",
        "https://makers.example.com/apps/haze-player",
        "极简无广告的本地与 WebDAV 无损音乐播放器。",
        "Indie Makers",
        "approved",
        JSON.stringify({
          tagline: "安静耐听的桌面与移动无损音乐播放器",
          version: "v2.1.0",
          icon,
          platforms: [
            { os: "macos", label: "macOS", url: "https://makers.example.com/haze/macos" },
            { os: "ios", label: "iOS", url: "https://makers.example.com/haze/ios" },
            { os: "github", label: "GitHub", url: "https://github.com/openRin" },
          ],
        }),
        isoOffset(nowMs, 0, -2),
        nowIso,
      ],
      [
        5,
        "demo-prod-2",
        "SnapMark",
        "https://makers.example.com/apps/snapmark",
        "毫秒级启动的跨平台 Markdown 便签与剪藏助手。",
        "Indie Makers",
        "approved",
        JSON.stringify({
          tagline: "轻量本地优先的灵感捕捉与剪藏工具",
          version: "v1.4.2",
          icon: "",
          platforms: [
            { os: "windows", label: "Windows", url: "https://makers.example.com/snapmark/win" },
            { os: "android", label: "Android", url: "https://makers.example.com/snapmark/apk" },
            { os: "web", label: "Web", url: "https://makers.example.com/snapmark" },
          ],
        }),
        isoOffset(nowMs, -1, -6),
        nowIso,
      ],
      [
        6,
        "demo-prod-3",
        "North Weather",
        "https://north.example.com/apps/north-weather",
        "高对比度天气雷达与空气质量桌面小组件。",
        "Studio North",
        "pending",
        JSON.stringify({
          tagline: "极简雷达天气与桌面小组件（待审核示例）",
          version: "v0.9.5",
          icon: "",
          platforms: [
            { os: "ios", label: "TestFlight", url: "https://north.example.com/weather/ios" },
            { os: "linux", label: "AppImage", url: "https://north.example.com/weather/linux" },
          ],
        }),
        isoOffset(nowMs, -2, -1),
        nowIso,
      ],
    ],
  };
}

export function buildShowcaseRows(nowMs: number, nowIso: string) {
  const icon = "https://docs.openrin.org/rin-icon.png";
  return [
    [
      "rin-reader",
      "Rin Reader",
      "专为边缘博客与独立订阅源打造的轻量阅读器，零追踪、离线可读。",
      icon,
      "v1.4.0",
      "阅读",
      JSON.stringify(["RSS", "JSON Feed", "Edge"]),
      JSON.stringify([
        { os: "macos", label: "macOS (Apple Silicon)", url: "https://github.com/openRin/Rin/releases" },
        { os: "ios", label: "App Store", url: "https://github.com/openRin/Rin" },
        { os: "android", label: "Android APK", url: "https://github.com/openRin/Rin/releases" },
        { os: "web", label: "在线体验", url: "https://demo.openrin.org" },
      ]),
      JSON.stringify([
        "https://docs.openrin.org/screenshots/classic-home-960w.webp",
        "https://docs.openrin.org/screenshots/article-reading-960w.webp",
        "https://docs.openrin.org/screenshots/theme-shiue-960w.webp",
      ]),
      JSON.stringify([
        { title: "极速边缘同步", description: "直连 JSON Feed 1.1 与 RSS 2.0，毫秒级增量更新。" },
        { title: "沉浸式排版", description: "精心打磨的衬线与无衬线阅读节奏，自动适配深浅色。" },
        { title: "隐私优先", description: "无广告、无第三方追踪器，所有订阅列表本地可导出。" },
      ]),
      "## 更新亮点\n\n- 新增对 `_openrin_product` 扩展字段的原生卡片支持\n- 优化离线缓存与暗黑模式对比度\n- 降低移动端首屏内存占用",
      "<h2>更新亮点</h2><ul><li>新增对 <code>_openrin_product</code> 扩展字段的原生卡片支持</li><li>优化离线缓存与暗黑模式对比度</li><li>降低移动端首屏内存占用</li></ul>",
      "published",
      1,
      10,
      isoOffset(nowMs, -12),
      nowIso,
    ],
    [
      "edge-notes",
      "Edge Notes",
      "写给开发者的本地优先 Markdown 笔记与代码片段管理工具。",
      icon,
      "v2.0.3",
      "效率",
      JSON.stringify(["Markdown", "Local-first", "Sync"]),
      JSON.stringify([
        { os: "windows", label: "Windows", url: "https://github.com/openRin/Rin/releases" },
        { os: "linux", label: "Linux AppImage", url: "https://github.com/openRin/Rin/releases" },
        { os: "github", label: "源码仓库", url: "https://github.com/openRin/Rin" },
      ]),
      JSON.stringify([
        "https://docs.openrin.org/screenshots/admin-editor-960w.webp",
        "https://docs.openrin.org/screenshots/admin-dashboard-960w.webp",
      ]),
      JSON.stringify([
        { title: "纯文本存储", description: "所有文档以标准 Markdown 保存，随时用任何编辑器打开。" },
        { title: "一键发布到博客", description: "通过 MCP 工具直接将草稿推送至 OpenRin 站点。" },
        { title: "全文秒级检索", description: "基于 FTS 索引的离线搜索，万篇笔记毫秒响应。" },
      ]),
      "## 快速上手\n\n下载安装包后即可本地写作；如需多端同步，配置你的 OpenRin API Token 即可通过 MCP 推送文章。",
      "<h2>快速上手</h2><p>下载安装包后即可本地写作；如需多端同步，配置你的 OpenRin API Token 即可通过 MCP 推送文章。</p>",
      "published",
      1,
      20,
      isoOffset(nowMs, -8),
      nowIso,
    ],
    [
      "openrin-cli",
      "OpenRin CLI",
      "一行命令完成站点同步、插件构建与 Cloudflare Workers 零配置部署。",
      icon,
      "v1.0.1",
      "开发者工具",
      JSON.stringify(["CLI", "Workers", "Bun"]),
      JSON.stringify([
        { os: "direct", label: "npm / bun 安装指南", url: "https://docs.openrin.org/guide/quick-start" },
        { os: "github", label: "GitHub 仓库", url: "https://github.com/openRin/sdk" },
      ]),
      JSON.stringify([
        "https://docs.openrin.org/screenshots/admin-modules-960w.webp",
        "https://docs.openrin.org/screenshots/admin-appearance-960w.webp",
      ]),
      JSON.stringify([
        { title: "自动建库与镜像", description: "自动创建 D1 / Queue / R2 Mirror 绑定并执行幂等迁移。" },
        { title: "严格样式与国际化检查", description: "内置 check-styles 与 check-i18n，保障插件品质。" },
        { title: "支持自托管模式", description: "通过 openrin start 在 Bun + SQLite 环境一键运行。" },
      ]),
      "## 安装\n\n```bash\nbunx @openrin/cli init my-blog\n```",
      "<h2>安装</h2><pre><code>bunx @openrin/cli init my-blog</code></pre>",
      "published",
      1,
      30,
      isoOffset(nowMs, -4),
      nowIso,
    ],
  ];
}

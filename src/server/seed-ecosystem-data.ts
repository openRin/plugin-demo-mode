export const ENTRY_NOTICE_TEMPLATE = `<div class="rin-entry-notice-card">
  <span class="rin-entry-notice-badge">转载声明</span>
  <div class="rin-entry-notice-rows">
    <p><strong>文章标题：</strong>{post.title}</p>
    <p><strong>文章作者：</strong>{post.author}</p>
    <p><strong>发布时间：</strong>{post.publishedAt}</p>
    <p><strong>原文链接：</strong><a href="{post.url}">{post.url}</a></p>
    <p><strong>版权说明：</strong>本文首发于 <a href="{site.url}">{site.name}</a>，采用 <a href="https://creativecommons.org/licenses/by-nc-sa/4.0/" target="_blank" rel="license noopener noreferrer">CC BY-NC-SA 4.0</a> 许可协议。转载请注明出处并保留原文链接。</p>
  </div>
</div>`;

export const DEFAULT_ENTRY_NOTICE_CONFIG = {
  enabledOnPosts: true,
  enabledOnPages: false,
  template: ENTRY_NOTICE_TEMPLATE,
};

export const DEFAULT_REACTIONS_CONFIG = {
  enabledOnPosts: true,
  enabledOnPages: false,
  preset: "geek",
  promptText: "觉得这篇文章有帮助？留个表情或请我喝杯咖啡吧",
  tipUrl: "https://github.com/sponsors/openRin",
  tipLabel: "请喝咖啡",
};

export const DEFAULT_MEDIA_SHELF_CONFIG = {
  bangumiUserId: "",
  enablePublicPage: true,
};

export const DEFAULT_GUESTBOOK_CONFIG = {
  danmakuEnabled: true,
  moderationMode: "auto",
  allowAnonymous: true,
};

const OFFSET_MS = { hour: 3_600_000, day: 86_400_000 };

export function isoOffset(nowMs: number, daysDelta: number, hoursDelta = 0): string {
  return new Date(nowMs + daysDelta * OFFSET_MS.day + hoursDelta * OFFSET_MS.hour).toISOString();
}

export function buildMailboxRows(nowMs: number) {
  return {
    mailboxes: [
      [1, "contact@demo.openrin.org", "合作联系", "mail", "#0ea5e9", 1, isoOffset(nowMs, -30), isoOffset(nowMs, -1)],
      [2, "hi@demo.openrin.org", "日常收件", "inbox", "#8b5cf6", 1, isoOffset(nowMs, -28), isoOffset(nowMs, -2)],
    ],
    messages: [
      [
        1, "<msg-demo-1@openrin.example>", "sponsorship@cloudflare-dev.example", "Cloudflare 开发者社区",
        "contact@demo.openrin.org", "[]", "sponsorship@cloudflare-dev.example",
        "邀请参与 2026 边缘计算开源展示周",
        "你好！我们在社区看到你的 Rin 博客架构，想邀请你在本周五的线上分享中介绍 D1 + Workers 实践……",
        "你好！我们在社区看到你的 Rin 博客架构，想邀请你在本周五的线上分享中介绍 D1 + Workers 实践。",
        `<div style="font-family:system-ui,sans-serif;line-height:1.7;color:#1f2937;"><p>你好，</p><p>我们在开发者社区看到 <strong>OpenRin</strong> 基于 Cloudflare Workers + D1 构建的轻量边缘博客与插件生态，期待邀请你参与线上分享。</p><ul><li>时间：2026 年 12 月 26 日 20:00 (UTC+8)</li><li>形式：20 分钟分享 + 10 分钟 Q&amp;A</li></ul></div>`,
        JSON.stringify({ "MIME-Version": "1.0" }), "[]", 4280, 0, isoOffset(nowMs, 0, -2),
      ],
      [
        1, "<msg-demo-2@openrin.example>", "lin@frontend.studio", "林语",
        "contact@demo.openrin.org", "[]", "lin@frontend.studio",
        "关于交换友链与 RSS 聚合的申请",
        "Hi！我是一个关注排版与前端工程的独立博客作者，已经把 Rin Demo 加入友链了。",
        "Hi！我是一个关注排版与前端工程的独立博客作者，已经把 Rin Demo 加入友链了。",
        "<p>Hi！我是一个关注排版与前端工程的独立博客作者，已经把 Rin Demo 加入友链了，期待互访。</p>",
        "{}", "[]", 1820, 0, isoOffset(nowMs, 0, -9),
      ],
      [
        1, "<msg-demo-3@openrin.example>", "noreply@github.com", "GitHub",
        "contact@demo.openrin.org", "[]", "noreply@github.com",
        "[openRin/plugin-downloads] Release v1.2.0 published",
        "A new release v1.2.0 of openRin/plugin-downloads was published.",
        "A new release v1.2.0 of openRin/plugin-downloads was published.",
        "<p>A new release <strong>v1.2.0</strong> of <code>openRin/plugin-downloads</code> was published.</p>",
        "{}", "[]", 3420, 1, isoOffset(nowMs, -1, -4),
      ],
      [
        2, "<msg-demo-4@openrin.example>", "miao@design.ink", "猫屿设计",
        "hi@demo.openrin.org", "[]", "miao@design.ink",
        "theme-shiue 暗黑模式细节反馈",
        "特别喜欢这次瀑布流卡片的排版节奏，在深色模式下阅读长文也非常舒服！",
        "特别喜欢这次瀑布流卡片的排版节奏，在深色模式下阅读长文也非常舒服！",
        "<p>特别喜欢这次瀑布流卡片的排版节奏，在深色模式下阅读长文也非常舒服！</p>",
        "{}", "[]", 1490, 1, isoOffset(nowMs, -2, -6),
      ],
    ],
  };
}

export function buildShortlinkRows(nowMs: number, nowIso: string) {
  return [
    ["docs", "https://docs.openrin.org", "OpenRin 官方文档", "架构设计、插件开发与部署指南", 302, 1, 1284, null, isoOffset(nowMs, 0, -1), isoOffset(nowMs, -14), nowIso],
    ["rin", "https://github.com/openRin/Rin", "Rin 主仓库", "基于 Cloudflare Workers + D1 的边缘博客", 301, 1, 962, null, isoOffset(nowMs, 0, -3), isoOffset(nowMs, -14), nowIso],
    ["shiue", "https://github.com/openRin/theme-shiue", "Theme Shiue", "瀑布流多栏杂志风格官方主题", 302, 1, 548, null, isoOffset(nowMs, -1, -2), isoOffset(nowMs, -14), nowIso],
    ["sdk", "https://github.com/openRin/sdk", "OpenRin SDK", "类型安全的插件开发工具与脚手架", 302, 1, 319, null, isoOffset(nowMs, -1, -8), isoOffset(nowMs, -14), nowIso],
    ["demo", "https://demo.openrin.org", "在线演示站点", "包含全部官方插件的每小时重置体验环境", 302, 1, 2106, null, isoOffset(nowMs, 0, -1), isoOffset(nowMs, -14), nowIso],
  ];
}

export function buildFriendCircleRows(nowMs: number, nowIso: string) {
  const icon = "https://docs.openrin.org/rin-icon.png";
  return {
    sources: [
      [1, "林语的笔记", "https://lin.example.com", "https://lin.example.com/rss.xml", icon, 1, "ok", "", isoOffset(nowMs, 0, -1), 2, isoOffset(nowMs, -20), nowIso],
      [2, "猫屿手记", "https://miao.example.com", "https://miao.example.com/feed.xml", "", 1, "ok", "", isoOffset(nowMs, 0, -2), 2, isoOffset(nowMs, -18), nowIso],
      [3, "周航实验室", "https://zhou.example.com", "https://zhou.example.com/atom.xml", "", 1, "ok", "", isoOffset(nowMs, 0, -3), 1, isoOffset(nowMs, -15), nowIso],
      [4, "凯的周末咖啡", "https://kai.example.com", "https://kai.example.com/rss.xml", "", 1, "ok", "", isoOffset(nowMs, 0, -4), 1, isoOffset(nowMs, -12), nowIso],
    ],
    items: [
      [1, "demo-lin-1", "用 CSS Subgrid 重构博客卡片对齐细节", "https://lin.example.com/posts/subgrid", "对比 Flex 与 Subgrid 在可变标题行数下的垂直基线对齐表现，附带最小可运行示例。", "林语", isoOffset(nowMs, 0, -5), nowIso],
      [2, "demo-miao-1", "冬季京都散步：从鸭川到哲学之道", "https://miao.example.com/kyoto-winter", "清晨七点的鸭川几乎没有游人，沿途拍下了一些银杏与木质咖啡馆的胶片照片。", "猫屿", isoOffset(nowMs, -1, -3), nowIso],
      [3, "demo-zhou-1", "Cloudflare D1 读副本与复合索引实测", "https://zhou.example.com/d1-indexes", "记录了在 50 万行文章记录上将查询延迟优化到 9ms 的索引设计过程。", "周航", isoOffset(nowMs, -2, -2), nowIso],
      [4, "demo-kai-1", "在家手冲耶加雪菲的三个小变量", "https://kai.example.com/pour-over", "水温、研磨度与闷蒸时间对风味酸质的影响记录，适合周末慢下来试试。", "凯", isoOffset(nowMs, -2, -11), nowIso],
      [1, "demo-lin-2", "为什么我把个人站迁移到了边缘渲染", "https://lin.example.com/edge-ssr", "去掉了繁重的构建管线后，文章修改到上线只需要几秒钟。", "林语", isoOffset(nowMs, -4, -1), nowIso],
      [2, "demo-miao-2", "重新阅读《设计心理学》的五条笔记", "https://miao.example.com/norman-notes", "关于可供性、意图映射与容错设计在现代 Web 后台界面中的克制应用。", "猫屿", isoOffset(nowMs, -6, -9), nowIso],
    ],
  };
}

export function buildMediaShelfRows(nowMs: number) {
  return [
    ["anime", "watching", "葬送的芙莉莲", "Sousou no Frieren", "https://bgm.tv/subject/400602", 22, 28, 5, "慢节奏却极具后劲的旅途叙事，配乐与光影非常治愈。", isoOffset(nowMs, 0), isoOffset(nowMs, -5)],
    ["anime", "completed", "迷宫饭", "Delicious in Dungeon", "https://bgm.tv/subject/395378", 24, 24, 5, "世界观设定严密得离谱，每道魔物料理都让人想尝一口。", isoOffset(nowMs, -1), isoOffset(nowMs, -6)],
    ["book", "watching", "数据密集型应用系统设计", "Designing Data-Intensive Applications", "https://book.douban.com/subject/30329536/", 7, 12, 5, "分布式系统常读常新的案头书，重读复制与事务章节很有收获。", isoOffset(nowMs, -2), isoOffset(nowMs, -7)],
    ["book", "completed", "设计心理学", "The Design of Everyday Things", "https://book.douban.com/subject/26425731/", 1, 1, 4, "对界面反馈、约束与容错设计的启发历久弥新。", isoOffset(nowMs, -3), isoOffset(nowMs, -8)],
    ["movie", "completed", "星际穿越", "Interstellar", "https://movie.douban.com/subject/1889243/", 1, 1, 5, "重映时再次走进影院，管风琴配乐依然震撼。", isoOffset(nowMs, -4), isoOffset(nowMs, -9)],
    ["movie", "completed", "过往人生", "Past Lives", "https://movie.douban.com/subject/34941536/", 1, 1, 4, "克制温柔的情感表达，留白恰到好处。", isoOffset(nowMs, -5), isoOffset(nowMs, -10)],
    ["game", "watching", "哈迪斯 II", "Hades II", "https://store.steampowered.com/app/1145350", 18, 40, 5, "美术与打击感继续在线，法阵与魔力循环玩法非常耐玩。", isoOffset(nowMs, -6), isoOffset(nowMs, -11)],
    ["game", "wishlist", "小丑牌", "Balatro", "https://store.steampowered.com/app/2379780", 0, 1, 0, "朋友强烈推荐的构筑肉鸽，留到周末一口气体验。", isoOffset(nowMs, -7), isoOffset(nowMs, -12)],
  ];
}

export function buildGuestbookRows(nowMs: number) {
  return [
    ["Rin 站长", "https://docs.openrin.org", "sparkle", "欢迎来到留言板！留下你最近读到的好文章、想交流的问题，或者只是打个招呼吧 ✨", 1, "", null, isoOffset(nowMs, -12)],
    ["林语", "https://lin.example.com", "coffee", "非常喜欢这个明信片排版，顶部弹幕的速度也刚刚好！", 0, "谢谢喜欢！排版细节打磨了好几轮，欢迎常来坐坐。", isoOffset(nowMs, -1, -2), isoOffset(nowMs, -1)],
    ["猫屿", "https://miao.example.com", "leaf", "冬天的京都真的太适合慢悠悠散步了，下次来写一篇咖啡馆巡礼。", 0, "", null, isoOffset(nowMs, -2)],
    ["阿哲", "", "idea", "刚部署完自己的 Rin 博客，装上 reactions 和 guestbook 后整个小站活起来了！", 0, "恭喜上线！有什么插件建议也欢迎提 Issue。", isoOffset(nowMs, -2, -5), isoOffset(nowMs, -3)],
    ["小满", "https://xiaoman.dev", "balloon", "路过打卡～期待更多关于 Workers 与 D1 的实战文章！", 0, "", null, isoOffset(nowMs, -4)],
    ["周航", "https://zhou.example.com", "coffee", "借宝地留个脚印，顺便问下书影音的封面缓存策略是怎么做的？", 0, "", null, isoOffset(nowMs, -5)],
  ];
}

export function buildNowRows(nowMs: number, nowIso: string) {
  const sections = [
    { title: "正在专注", items: ["打磨 OpenRin 1.x 官方插件生态与演示站", "优化 theme-shiue 在移动端与深色模式下的排版节奏"] },
    { title: "近期阅读", items: ["《数据密集型应用系统设计》— 重读复制与分布式事务", "《设计心理学》— 后台界面的反馈与克制原则"] },
    { title: "生活碎片", items: ["周末去家附近的手冲咖啡店试新豆子", "坚持每周三次 5 公里夜跑"] },
  ];
  return {
    profile: {
      emoji: "☕",
      statusText: "打磨 OpenRin 插件生态与演示站中",
      location: "上海 · UTC+8",
      noteMd: "欢迎在[留言板](/guestbook)打招呼，或去[书影音](/shelf)看看我最近在追什么。",
      sectionsJson: JSON.stringify(sections),
      updatedAt: isoOffset(nowMs, 0, -3),
    },
    snapshots: [
      ["🚀", "发布 Rin v1.0 与 plugin-downloads", "上海 · UTC+8", "完成了下载中心插件与文档站多仓库同步管线。", JSON.stringify(sections.slice(0, 2)), isoOffset(nowMs, -14)],
      ["🍂", "重读 DDIA 与整理年度书单", "杭州 · UTC+8", "秋天的西湖边非常适合边散步边思考架构取舍。", JSON.stringify(sections.slice(1)), isoOffset(nowMs, -45)],
    ],
    usesItems: [
      ["hardware", "MacBook Pro 14″ (M3 Pro)", "主力开发机，静音且续航扎实", "https://www.apple.com/macbook-pro/", JSON.stringify(["主力机", "36GB"]), 1, isoOffset(nowMs, -10), nowIso],
      ["hardware", "HHKB Studio", "蓝牙静音机械轴，键位已形成肌肉记忆", "https://happyhackingkb.com/", JSON.stringify(["键盘", "静电容"]), 2, isoOffset(nowMs, -10), nowIso],
      ["software", "Ghostty", "极速原生终端，配合 Starship 提示符", "https://ghostty.org/", JSON.stringify(["终端", "macOS"]), 1, isoOffset(nowMs, -10), nowIso],
      ["software", "Obsidian", "双链笔记与博客草稿库", "https://obsidian.md/", JSON.stringify(["写作", "Markdown"]), 2, isoOffset(nowMs, -10), nowIso],
      ["desk", "Dell U2723QE", "27 寸 4K IPS Black，文字锐利度极佳", "https://www.dell.com/", JSON.stringify(["显示器", "4K"]), 1, isoOffset(nowMs, -10), nowIso],
      ["desk", "明基 ScreenBar Halo", "减少夜间屏幕眩光，不占桌面空间", "https://www.benq.com/", JSON.stringify(["照明"]), 2, isoOffset(nowMs, -10), nowIso],
      ["dev-tools", "Cloudflare Workers + D1", "全球边缘部署与 SQLite 无服务器数据库", "https://developers.cloudflare.com/", JSON.stringify(["边缘计算", "SQLite"]), 1, isoOffset(nowMs, -10), nowIso],
      ["dev-tools", "Bun + TypeScript", "一体化运行时、打包器与测试工具链", "https://bun.sh/", JSON.stringify(["运行时", "TS"]), 2, isoOffset(nowMs, -10), nowIso],
    ],
  };
}

export function buildPollRows(nowMs: number, nowIso: string) {
  return {
    polls: [
      [1, "next-plugin-2026", "你最期待 OpenRin 下一个官方插件是什么？", "welcome-to-rin", 0, isoOffset(nowMs, 30), 148, isoOffset(nowMs, -5), nowIso],
      [2, "reading-device", "平时阅读技术博客主要使用什么设备？", null, 1, null, 118, isoOffset(nowMs, -10), nowIso],
    ],
    options: [
      [1, "邮件订阅与 Newsletter 推送", 1, 56],
      [1, "双链知识图谱与反向链接", 2, 41],
      [1, "文章合集 / 专栏系列目录", 3, 34],
      [1, "Webmention 跨站互动", 4, 17],
      [2, "桌面端宽屏浏览器", 1, 52],
      [2, "手机端碎片阅读", 2, 31],
      [2, "RSS 阅读器（Follow / NetNewsWire）", 3, 24],
      [2, "平板横屏阅读", 4, 11],
    ],
  };
}

export function buildDownloadRows(nowMs: number, nowIso: string) {
  return [
    [
      "rin-starter-kit", "welcome-to-rin", "OpenRin 快速上手模板包", "v1.4.2", "4.8 MB", "MIT", "rin2",
      "内置 Wrangler 配置、D1 迁移示例与常用环境变量清单，解压后按 README 三步完成部署。",
      JSON.stringify([
        { label: "GitHub 源码包", url: "https://github.com/openRin/rin-template/archive/refs/heads/main.zip" },
        { label: "快速开始文档", url: "https://docs.openrin.org/guide/getting-started" },
      ]),
      1428, 1, isoOffset(nowMs, -3), nowIso,
    ],
    [
      "theme-shiue-pack", null, "Theme Shiue 杂志主题离线包", "v1.2.0", "1.6 MB", "MIT", "",
      "适用于本地开发调试或私有环境离线安装，支持多栏瀑布流与深色模式。",
      JSON.stringify([
        { label: "GitHub 仓库", url: "https://github.com/openRin/theme-shiue" },
        { label: "主题配置指南", url: "https://docs.openrin.org/ecosystem/theme-shiue" },
      ]),
      683, 2, isoOffset(nowMs, -7), nowIso,
    ],
    [
      "edge-perf-checklist", null, "边缘博客性能优化速查手册 (PDF)", "2026.12", "3.2 MB", "CC BY-NC-SA 4.0", "perf",
      "涵盖 Workers 冷启动、D1 复合索引、WebP 响应式图片管道与 Core Web Vitals 实测技巧。",
      JSON.stringify([
        { label: "官方文档站", url: "https://docs.openrin.org" },
        { label: "架构说明", url: "https://docs.openrin.org/guide/architecture" },
      ]),
      512, 3, isoOffset(nowMs, -12), nowIso,
    ],
  ];
}

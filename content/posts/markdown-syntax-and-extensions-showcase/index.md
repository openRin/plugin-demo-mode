---
id: "post-markdown-showcase"
type: "post"
slug: "markdown-syntax-and-extensions-showcase"
locale: "zh-CN"
title: "Markdown 与扩展语法全量排版测试"
summary: "一篇穷举所有标准 CommonMark / GFM 语法与 Rin 扩展能力的完整排版基准文：涵盖标题去重目录、行内排版、任务与定义列表、五种 Callout、宽表查看器、多语言高亮、KaTeX 公式防误判、Mermaid 图表、多引用脚注、灯箱图片与尺寸片段、内联 SVG、短代码嵌入、Blog Card 以及 ```html live 交互组件。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Rin"
  - "Markdown"
  - "排版"
createdAt: "2026-06-20T09:00:00.000Z"
updatedAt: "2026-06-20T09:00:00.000Z"
publishedAt: "2026-06-20T09:00:00.000Z"
---

这是一篇面向主题作者、插件开发者与读者的**全量排版测试基准文**。从标准 CommonMark、GitHub Flavored Markdown（GFM）到 Rin 内置的安全扩展与 ` ```html live ` 交互组件，所有受支持的语法都在本页依次呈现，便于直观回归明暗模式、桌面与窄屏排版表现。

## 1. 标题层级与重复锚点

下面的标题用来验证目录（TOC）抽取、字号节奏与重复标题的自动消歧（例如两次出现的 `重复小节` 应当生成不同的 `id`）：

### 三级标题示例

#### 四级标题示例

##### 五级标题示例

###### 六级标题示例

### 重复小节

第一处同名小节。

### 重复小节

第二处同名小节（锚点应自动追加 `-2` 后缀，避免跳转冲突）。

---

## 2. 行内排版、段落与链接

常见行内强调：**粗体**、*斜体*、***粗斜体***、~~删除线~~、行内代码 `` `const ok = true` ``，以及安全 HTML 语义标签：<kbd>⌘</kbd> + <kbd>K</kbd>、<mark>高亮文本</mark>、H<sub>2</sub>O、2<sup>16</sup> = 65536、<abbr title="GitHub Flavored Markdown">GFM</abbr> 与 <ins>新增修订文本</ins>。

普通硬换行测试：第一行结尾带两个空格  
紧接着的第二行（以及段落间的 `breaks: true` 软换行）。
第二行紧跟在第一行下方。

链接样式验证：外部链接 [OpenRin 官网](https://openrin.org)、站内链接 [欢迎来到 Demo](/posts/welcome-to-rin)、页内锚点 [跳转到公式章节](#6-数学公式katex与货币防误判)，以及自动链接 <https://docs.openrin.org>。

---

## 3. 列表、任务清单与定义列表

无序与嵌套混合列表：

- 一级条目 A
  - 二级有序子项
    1. 三级编号 1
    2. 三级编号 2
  - 二级无序子项
- 一级条目 B

<ol start="10">
  <li>指定起始编号 <code>start="10"</code></li>
  <li>顺延编号 11</li>
</ol>

GFM 任务清单（只读复选框）：

- [x] CommonMark 与 GFM 基础语法
- [x] Shiki 代码高亮、KaTeX 公式、Mermaid 图表与脚注
- [x] <code>```html live</code> 交互组件沙盒桥接
- [ ] 待探索的下一个主题排版细节

HTML 定义列表：

<dl>
  <dt>Opaque Origin</dt>
  <dd>仅启用 <code>sandbox="allow-scripts"</code>（剥离 <code>allow-same-origin</code>）的 iframe 安全隔离模型。</dd>
  <dt>BlurHash</dt>
  <dd>位图上传时在浏览器端生成的紧凑模糊占位串，用于首屏零抖动渐进加载。</dd>
</dl>

---

## 4. 引用与五种语义 Callouts

普通引用与嵌套引用：

> 好的排版应当退居文字之后，让人忽略容器本身的存在。
>
> > 嵌套引用：用于摘录对话中的再引用或批注。

全部五种 GitHub 风格语义提示框：

> [!NOTE]
> 这是默认的 `NOTE` 提示框，适合补充背景信息或阅读线索。

> [!TIP] 自定义标题的实用技巧
> 可以在 `[!TIP]` 同一行后面写自定义标题，例如这里的「自定义标题的实用技巧」。

> [!IMPORTANT]
> 这是 `IMPORTANT` 提示框，用于标明影响核心流程的关键前提。

> [!WARNING]
> 这是 `WARNING` 提示框，提醒潜在的兼容性或边界条件风险。

> [!CAUTION]
> 这是 `CAUTION` 提示框，用于不可逆操作前的最后确认提示。

---

## 5. 表格对齐与宽表全屏查看器

带对齐方式的常规三列表格：

| 语法特性 | 渲染阶段 | 默认开销 |
| :--- | :---: | ---: |
| 基础 GFM / 表格 | 编译期 SSR | 0 B JS |
| Shiki 代码高亮 | 视口懒加载 | 按语言分包 |
| `html live` 组件 | 视口懒挂载 | 仅含组件页加载 |

下面是一个 **8 列宽表**，用于触发 Rin 内置的宽表横向滚动与弹窗全屏查看器：

| 引擎 / 能力 | 触发条件 | 隔离级别 | 网络策略 | 明暗同步 | SSR 降级 | 编辑器预览 | 适用场景 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| 静态 HTML/CSS | `allowStyleBlocks` | 词法白名单清洗 | 受限 | CSS 变量 | 原样输出 | 实时 | 轻量排版块 |
| Mermaid | ```` ```mermaid ```` | `securityLevel: strict` | 无 | 自动重绘 | 代码源码 | 实时 | 流程图 / 时序图 |
| KaTeX | `$...$` / `$$...$$` | 无脚本纯 Math/HTML | 无 | `currentColor` | 原文公式 | 实时 | 数学与算法推导 |
| Shiki | ```` ```lang ```` | 纯高亮 `<span>` | 无 | 双主题变量 | Edge 简易高亮 | 实时 | 源码阅读 |
| `html live` | ```` ```html live ```` | `sandbox="allow-scripts"` | 沙盒内自由 | `window.rin` + 变量 | 标题占位行 | 原位保护不重载 | 交互式图解与模拟 |
| Poll 嵌入 | `[[poll:slug]]` | 插件 SSR + Island | 同源 API | 原生主题 | 静态结果卡 | 预览占位 | 读者互动投票 |
| Download 嵌入 | `[[download:slug]]` | 插件 SSR + Island | 同源 API | 原生主题 | 静态下载卡 | 预览占位 | 附件资源分发 |
| Blog Card | `/cards/*.svg` | 服务端安全 SVG | 无 | 查询参数 | 静态 SVG | 原生图片 | 站内名片与引用 |

---

## 6. 数学公式（KaTeX）与货币防误判

行内公式验证：爱因斯坦质能方程 $E = mc^2$，以及中文语境中带对称空格的表达式 $ f(x) = \sum_{i=1}^{n} w_i x_i $。

货币防误判验证：咖啡价格是 $10/$20 区间，年度预算大约 $50 左右，不应被误识别为 LaTeX 公式。

块级公式与矩阵：

$$
\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
A &= \begin{bmatrix} 1 & 0 & x \\ 0 & 1 & y \\ 0 & 0 & 1 \end{bmatrix}
\end{aligned}
$$

---

## 7. 多语言代码高亮（含普通 `html` 块）

TypeScript：

```ts
export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}
```

Rust：

```rust
pub fn popcnt_u32(v: u32) -> u32 {
    v.count_ones()
}
```

SQL：

```sql
SELECT id, slug, published_at
FROM entries
WHERE status = 'published' AND listed = 1
ORDER BY published_at DESC
LIMIT 10;
```

Bash：

```bash
bun run lint && bun run check && bun run test
```

JSON：

```json
{
  "renderer": "openrin-markdown",
  "renderVersion": 6,
  "features": { "hasLive": true }
}
```

下面是一段**普通** ```` ```html ```` 代码块（没有 `live` 修饰符），它应当保持为静态语法高亮代码，而不会被渲染为 iframe：

```html
<section class="demo">
  <h3>Plain HTML code stays static</h3>
  <button type="button">Not executed</button>
</section>
```

---

## 8. Mermaid 图表

流程图（随站点明暗主题自动切换）：

```mermaid
flowchart LR
  MD["Markdown 源码"] --> Parse["@openrin/markdown 编译"]
  Parse --> Sanitize["HTMLRewriter 清洗"]
  Sanitize --> SSR["SSR 静态直出"]
  SSR --> Hydrate["视口懒加载增强 (Shiki / KaTeX / Mermaid / Live)"]
```

时序图：

```mermaid
sequenceDiagram
  participant R as Reader Browser
  participant H as Host (prose-live.ts)
  participant I as Sandboxed iframe
  R->>H: 滚动进入视口 (IntersectionObserver)
  H->>I: 注入 srcdoc + CSS 变量 + window.rin
  I-->>H: postMessage (rin:live:resize)
  H-->>I: 主题切换时广播 (rin:live:theme)
```

---

## 9. 脚注与多处引用回链

这是一条单处引用脚注[^1]，这是一条被多处复用的共享脚注[^shared]，还有一条包含多段内容的说明脚注[^multi]。在段落末尾我们再次引用刚才的共享脚注[^shared]，验证回链图标是否正确渲染为 `↩` 与 `↩²`。

[^1]: 基础脚注：点击末尾箭头可精确滚动回正文引用位置。
[^shared]: 共享脚注：同一定义被引用两次时，会自动生成两个独立的回链锚点。
[^multi]: 这是多段脚注的第一段，支持 **加粗**、`行内代码` 与 [链接](https://openrin.org)。

    这是第二段内容，同样保持在同一个脚注编号下。

---

## 10. 图片、尺寸片段、安全 SVG 与折叠块

本地封面图（支持点击放大进入共享 Lightbox）：

![Markdown 扩展排版测试封面](./cover.jpg)

带 `#width=320&height=180` URL 片段尺寸的图片：

![固定尺寸片段示例](./cover.jpg#width=320&height=180)

语义 `<figure>` 与 `<figcaption>`：

<figure>
  <svg viewBox="0 0 360 96" width="100%" role="img" aria-label="Inline safe SVG sample" style="max-width: 360px; display: block; margin: 0 auto;">
    <rect x="8" y="16" width="96" height="64" rx="8" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.5"/>
    <text x="56" y="52" text-anchor="middle" fill="currentColor" font-size="12">Source</text>
    <line x1="104" y1="48" x2="132" y2="48" stroke="currentColor" stroke-opacity="0.5" stroke-width="1.5"/>
    <rect x="132" y="16" width="96" height="64" rx="8" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.5"/>
    <text x="180" y="52" text-anchor="middle" fill="currentColor" font-size="12">Sanitize</text>
    <line x1="228" y1="48" x2="256" y2="48" stroke="currentColor" stroke-opacity="0.5" stroke-width="1.5"/>
    <rect x="256" y="16" width="96" height="64" rx="8" fill="none" stroke="currentColor" stroke-opacity="0.35" stroke-width="1.5"/>
    <text x="304" y="52" text-anchor="middle" fill="currentColor" font-size="12">Render</text>
  </svg>
  <figcaption>内联安全 SVG 图形：保留几何与文字节点，自动剥离脚本与危险属性。</figcaption>
</figure>

原生 `<details>` 渐进披露：

<details>
  <summary>点击展开一段隐藏的技术注记</summary>
  <p><code>&lt;details&gt;</code> 与 <code>&lt;summary&gt;</code> 无需任何客户端 JavaScript 即可工作，适合收起冗长的推导步骤或配置示例。</p>
</details>

---

## 11. 短代码嵌入与 Blog Card

投票短代码 `[[poll:next-plugin-2026]]`：

[[poll:next-plugin-2026]]

下载卡片短代码 `[[download:rin-starter-kit]]`：

[[download:rin-starter-kit]]

动态 SVG 名片（`plugin-blog-cards`）：

![Rin Profile Card](/cards/profile.svg)

---

## 12. 交互式组件（` ```html live `）

下面这个组件通过 ```` ```html live title="..." height="220" ```` 声明，无缝融入正文、自动跟随站点明暗主题与 `--rin-*` 变量，并在展开说明区时通过 `ResizeObserver` 自动撑高：

```html live title="交互组件桥接探针：主题变量同步与自适应高度验证" height="220"
<style>
  .probe {
    border: 1px solid var(--rin-border, #e4e4e7);
    border-radius: 10px;
    background: var(--rin-surface, #fff);
    padding: 16px;
    display: flex;
    flex-direction: column;
    gap: 14px;
  }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .title { font-size: 14px; font-weight: 600; margin: 0; }
  .muted { font-size: 12px; color: var(--rin-text-muted, #65656e); margin: 0; }
  .pill {
    font-family: var(--rin-font-mono);
    font-size: 12px;
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--rin-border, #e4e4e7);
    color: var(--rin-text, #18181b);
  }
  .controls {
    display: flex;
    align-items: center;
    gap: 12px;
    flex-wrap: wrap;
  }
  input[type="range"] {
    flex: 1;
    min-width: 140px;
    accent-color: var(--rin-accent, #18181b);
  }
  .swatches {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(110px, 1fr));
    gap: 8px;
  }
  .swatch {
    display: flex;
    align-items: center;
    gap: 8px;
    font-family: var(--rin-font-mono);
    font-size: 11px;
    padding: 6px 8px;
    border: 1px solid var(--rin-border, #e4e4e7);
    border-radius: 6px;
  }
  .dot {
    width: 14px;
    height: 14px;
    border-radius: 4px;
    border: 1px solid rgba(128, 128, 128, 0.35);
    flex-shrink: 0;
  }
  button {
    font: inherit;
    font-size: 12px;
    padding: 6px 12px;
    border-radius: 6px;
    border: 1px solid var(--rin-border, #e4e4e7);
    background: transparent;
    color: var(--rin-text, #18181b);
    cursor: pointer;
  }
  button:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .extra {
    display: none;
    padding-top: 12px;
    border-top: 1px solid var(--rin-border, #e4e4e7);
    font-size: 13px;
    line-height: 1.6;
    color: var(--rin-text-muted, #65656e);
  }
  .extra.open { display: block; }
  .bar-track {
    height: 8px;
    border-radius: 4px;
    background: var(--rin-surface-muted, #f4f4f5);
    overflow: hidden;
  }
  .bar-fill {
    height: 100%;
    background: var(--rin-accent, #18181b);
    transition: width 120ms ease;
  }
</style>
<div class="probe">
  <div class="row">
    <div>
      <p class="title">宿主 ↔ 沙盒桥接状态</p>
      <p class="muted">切换右上角明暗主题或展开下方区域，观察变量与高度实时变化。</p>
    </div>
    <span class="pill" id="theme-pill">theme: light</span>
  </div>
  <div class="controls">
    <input id="slider" type="range" min="10" max="100" value="62" aria-label="progress">
    <span class="pill" id="slider-val">62%</span>
    <button type="button" id="toggle-btn">展开高度测试区</button>
  </div>
  <div class="bar-track"><div class="bar-fill" id="bar-fill" style="width: 62%"></div></div>
  <div class="swatches" id="swatches"></div>
  <div class="extra" id="extra">
    当前区域已展开。宿主页面通过 <code>ResizeObserver</code> + <code>postMessage</code> 接收精确高度，无内部滚动条、无 16:9 裁剪，也无需在文章外层堆叠工具栏。
  </div>
</div>
<script>
  const TOKENS = ["--rin-bg", "--rin-surface", "--rin-border", "--rin-text", "--rin-accent"];
  const themePill = document.getElementById("theme-pill");
  const swatches = document.getElementById("swatches");
  const slider = document.getElementById("slider");
  const sliderVal = document.getElementById("slider-val");
  const barFill = document.getElementById("bar-fill");
  const toggleBtn = document.getElementById("toggle-btn");
  const extra = document.getElementById("extra");

  function renderTokens(theme) {
    themePill.textContent = "theme: " + theme;
    const cs = getComputedStyle(document.documentElement);
    swatches.innerHTML = "";
    for (const name of TOKENS) {
      const val = cs.getPropertyValue(name).trim() || "-";
      const item = document.createElement("div");
      item.className = "swatch";
      const dot = document.createElement("span");
      dot.className = "dot";
      dot.style.background = val;
      const label = document.createElement("span");
      label.textContent = name.replace("--rin-", "");
      item.append(dot, label);
      swatches.appendChild(item);
    }
  }

  slider.addEventListener("input", () => {
    sliderVal.textContent = slider.value + "%";
    barFill.style.width = slider.value + "%";
  });

  toggleBtn.addEventListener("click", () => {
    const open = extra.classList.toggle("open");
    toggleBtn.textContent = open ? "收起高度测试区" : "展开高度测试区";
    window.rin?.resize();
  });

  renderTokens(window.rin?.theme || "light");
  window.rin?.onThemeChange((next) => renderTokens(next));
</script>
```

---
id: "post-markdown-showcase"
type: "post"
slug: "markdown-syntax-and-extensions-showcase"
locale: "en"
title: "Markdown & Extensions Format Showcase"
summary: "An exhaustive visual regression post covering every CommonMark, GFM, and Rin extension: deduplicated TOC headings, inline typography, task and definition lists, all 5 callouts, wide table viewer, multi-language highlighting, KaTeX with currency guard, Mermaid diagrams, multi-ref footnotes, lightbox images with fragment dimensions, inline SVG, prose embeds, blog cards, and ```html live interactive widgets."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Rin"
  - "Markdown"
  - "Typography"
createdAt: "2026-06-20T09:00:00.000Z"
updatedAt: "2026-06-20T09:00:00.000Z"
publishedAt: "2026-06-20T09:00:00.000Z"
---

This post serves as an **exhaustive formatting and regression showcase** for theme authors, plugin developers, and readers. It exercises every standard CommonMark and GitHub Flavored Markdown (GFM) construct alongside every Rin extension—including ` ```html live ` interactive embeds—so you can inspect light/dark modes, desktop, and narrow mobile layouts in one place.

## 1. Headings & Duplicate TOC Anchors

The headings below verify TOC extraction, typographic hierarchy, and automatic slug disambiguation (the duplicate `Repeated Section` headings below receive distinct IDs):

### Level 3 Heading

#### Level 4 Heading

##### Level 5 Heading

###### Level 6 Heading

### Repeated Section

First occurrence of the repeated heading.

### Repeated Section

Second occurrence (slug automatically gets a `-2` suffix to prevent anchor collisions).

---

## 2. Inline Typography, Line Breaks & Links

Inline emphasis: **bold**, *italic*, ***bold italic***, ~~strikethrough~~, inline code `` `const ok = true` ``, and safe semantic HTML: <kbd>⌘</kbd> + <kbd>K</kbd>, <mark>highlighted text</mark>, H<sub>2</sub>O, 2<sup>16</sup> = 65536, <abbr title="GitHub Flavored Markdown">GFM</abbr>, and <ins>inserted revision text</ins>.

Hard line break (two trailing spaces):  
Second line right underneath.
And a soft line break preserved by `breaks: true`.

Link variants: external [OpenRin](https://openrin.org), internal [Welcome to Demo](/en/posts/welcome-to-rin), in-page anchor [Jump to Math](#6-math-katex--currency-safety), and autolink <https://docs.openrin.org>.

---

## 3. Lists, Task Lists & Definition Lists

Nested mixed list:

- Item A
  - Nested ordered item
    1. Third-level 1
    2. Third-level 2
  - Nested bullet item
- Item B

<ol start="10">
  <li>Custom start index <code>start="10"</code></li>
  <li>Sequential item 11</li>
</ol>

GFM task list (read-only checkboxes):

- [x] CommonMark and GFM baseline
- [x] Shiki syntax highlighting, KaTeX math, Mermaid diagrams, and footnotes
- [x] Sandboxed <code>```html live</code> interactive embeds
- [ ] Whatever interactive explainer you publish next

Definition list:

<dl>
  <dt>Opaque Origin</dt>
  <dd>Iframe isolation using <code>sandbox="allow-scripts"</code> without <code>allow-same-origin</code>.</dd>
  <dt>BlurHash</dt>
  <dd>Compact blur placeholder computed client-side during upload for smooth progressive image loading.</dd>
</dl>

---

## 4. Blockquotes & All Five Callouts

Standard and nested blockquotes:

> Good typography steps back so the reader forgets the container exists.
>
> > Nested quote: useful for quoting a reply within a quote.

All five GitHub-style semantic callouts:

> [!NOTE]
> Default `NOTE` callout for helpful context or reading cues.

> [!TIP] Custom Callout Title
> Text placed on the same line after `[!TIP]` overrides the default heading.

> [!IMPORTANT]
> `IMPORTANT` callout for key prerequisites that affect the outcome.

> [!WARNING]
> `WARNING` callout for edge cases, caveats, or compatibility risks.

> [!CAUTION]
> `CAUTION` callout for irreversible or high-impact actions.

---

## 5. Tables & Wide Table Viewer

Aligned 3-column table:

| Feature | Stage | Default Cost |
| :--- | :---: | ---: |
| Core GFM / Tables | Build / SSR | 0 B JS |
| Shiki Highlighting | Viewport-lazy | Split by language |
| `html live` Widget | Viewport-lazy | Only on pages with live blocks |

An **8-column wide table** that triggers horizontal scroll and the expandable Table Viewer modal:

| Capability | Trigger | Isolation | Network | Theme Sync | SSR Fallback | Editor Preview | Best For |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| Static HTML/CSS | `allowStyleBlocks` | Allowlist sanitizer | Restricted | CSS vars | Verbatim | Live | Lightweight mockups |
| Mermaid | ```` ```mermaid ```` | `securityLevel: strict` | None | Auto re-render | Raw code | Live | Flow / sequence diagrams |
| KaTeX | `$...$` / `$$...$$` | Pure Math/HTML | None | `currentColor` | Raw LaTeX | Live | Proofs and formulas |
| Shiki | ```` ```lang ```` | Static `<span>` | None | Dual-theme vars | Edge fallback | Live | Code listings |
| `html live` | ```` ```html live ```` | `sandbox="allow-scripts"` | Open inside sandbox | `window.rin` + vars | Title fallback | In-place protected | Interactive visualizers |
| Poll Embed | `[[poll:slug]]` | Plugin SSR + Island | Same-origin API | Native theme | Static card | Placeholder | Reader polls |
| Download Embed | `[[download:slug]]` | Plugin SSR + Island | Same-origin API | Native theme | Static card | Placeholder | Release downloads |
| Blog Card | `/cards/*.svg` | Server-rendered SVG | None | Query param | Static SVG | Image | Embeddable badges |

---

## 6. Math (KaTeX) & Currency Safety

Inline math: Einstein's relation $E = mc^2$, plus symmetric space-padded math in prose: $ f(x) = \sum_{i=1}^{n} w_i x_i $.

Currency safety check: coffee costs $10/$20 and a typical budget is $50—none of these should parse as math.

Display math with aligned equations and a matrix:

$$
\begin{aligned}
\nabla \cdot \mathbf{E} &= \frac{\rho}{\varepsilon_0} \\
A &= \begin{bmatrix} 1 & 0 & x \\ 0 & 1 & y \\ 0 & 0 & 1 \end{bmatrix}
\end{aligned}
$$

---

## 7. Multi-Language Code Highlighting

TypeScript:

```ts
export function clamp(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, n));
}
```

Rust:

```rust
pub fn popcnt_u32(v: u32) -> u32 {
    v.count_ones()
}
```

SQL:

```sql
SELECT id, slug, published_at
FROM entries
WHERE status = 'published' AND listed = 1
ORDER BY published_at DESC
LIMIT 10;
```

Bash:

```bash
bun run lint && bun run check && bun run test
```

JSON:

```json
{
  "renderer": "openrin-markdown",
  "renderVersion": 6,
  "features": { "hasLive": true }
}
```

A **plain** ```` ```html ```` fence (without `live`) stays a static highlighted code block:

```html
<section class="demo">
  <h3>Plain HTML code stays static</h3>
  <button type="button">Not executed</button>
</section>
```

---

## 8. Mermaid Diagrams

Flowchart (switches automatically with light/dark theme):

```mermaid
flowchart LR
  MD["Markdown Source"] --> Parse["@openrin/markdown"]
  Parse --> Sanitize["HTMLRewriter Sanitizer"]
  Sanitize --> SSR["SSR Output"]
  SSR --> Hydrate["Viewport-Lazy Enhancer (Shiki / KaTeX / Mermaid / Live)"]
```

Sequence diagram:

```mermaid
sequenceDiagram
  participant R as Reader Browser
  participant H as Host (prose-live.ts)
  participant I as Sandboxed iframe
  R->>H: Enters viewport (IntersectionObserver)
  H->>I: Inject srcdoc + CSS vars + window.rin
  I-->>H: postMessage (rin:live:resize)
  H-->>I: Broadcast theme change (rin:live:theme)
```

---

## 9. Footnotes & Multi-Reference Backlinks

Here is a single footnote[^1], a shared footnote referenced twice[^shared], and a multi-paragraph footnote[^multi]. Referencing the shared footnote again[^shared] produces paired backlinks (`↩` and `↩²`).

[^1]: Basic footnote: clicking the back-arrow scrolls cleanly to the reference.
[^shared]: Shared footnote: referencing one definition twice creates two distinct backlinks.
[^multi]: First paragraph inside a multi-paragraph footnote with **bold**, `code`, and a [link](https://openrin.org).

    Second paragraph belonging to the same footnote entry.

---

## 10. Images, Fragment Dimensions, Inline SVG & Details

Local cover image (click to open the shared Lightbox):

![Markdown extensions showcase cover](./cover.jpg)

Image with explicit `#width=320&height=180` URL fragment dimensions:

![Fixed fragment dimensions sample](./cover.jpg#width=320&height=180)

Semantic `<figure>` with inline safe `<svg>`:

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
  <figcaption>Inline safe SVG: preserves geometry and labels while stripping scripts and unsafe attributes.</figcaption>
</figure>

Native `<details>` disclosure:

<details>
  <summary>Click to expand a collapsible technical note</summary>
  <p><code>&lt;details&gt;</code> and <code>&lt;summary&gt;</code> work with zero client JavaScript—handy for long derivations or optional configuration snippets.</p>
</details>

---

## 11. Prose Embeds & Blog Card

Poll shortcode `[[poll:next-plugin-2026]]`:

[[poll:next-plugin-2026]]

Download shortcode `[[download:rin-starter-kit]]`:

[[download:rin-starter-kit]]

Dynamic SVG profile card (`plugin-blog-cards`):

![Rin Profile Card](/cards/profile.svg)

---

## 12. Interactive Live Component (` ```html live `)

Authored with ```` ```html live title="..." height="220" ````, this canvas renders seamlessly inside the article with live `--rin-*` theme forwarding, `window.rin.onThemeChange`, and `ResizeObserver` auto-height:

```html live title="Live bridge probe: theme token sync and dynamic auto-height" height="220"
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
      <p class="title">Host ↔ Sandbox Bridge State</p>
      <p class="muted">Toggle light/dark mode or expand below to verify live token sync and auto-height.</p>
    </div>
    <span class="pill" id="theme-pill">theme: light</span>
  </div>
  <div class="controls">
    <input id="slider" type="range" min="10" max="100" value="62" aria-label="progress">
    <span class="pill" id="slider-val">62%</span>
    <button type="button" id="toggle-btn">Expand height test</button>
  </div>
  <div class="bar-track"><div class="bar-fill" id="bar-fill" style="width: 62%"></div></div>
  <div class="swatches" id="swatches"></div>
  <div class="extra" id="extra">
    Expanded! The host receives the exact height via <code>ResizeObserver</code> + <code>postMessage</code>—zero inner scrollbars, zero hardcoded 16:9 crop, and zero toolbar chrome.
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
    toggleBtn.textContent = open ? "Collapse height test" : "Expand height test";
    window.rin?.resize();
  });

  renderTokens(window.rin?.theme || "light");
  window.rin?.onThemeChange((next) => renderTokens(next));
</script>
```

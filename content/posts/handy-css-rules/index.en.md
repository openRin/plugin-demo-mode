---
id: "post-handy-css-rules"
type: "post"
slug: "handy-css-rules"
locale: "en"
title: "A Few CSS Rules I Keep in My Scratchpad"
summary: "Six small CSS snippets I copy into almost every new frontend project: layout stability, cleaner text wrapping, and zero-JS accordions."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "CSS"
  - "Frontend"
  - "Notes"
createdAt: "2026-01-10T10:00:00.000Z"
updatedAt: "2026-01-10T10:00:00.000Z"
publishedAt: "2026-01-10T10:00:00.000Z"
---

I keep a pinned note in my scratchpad for the tiny bits of code I end up pasting into every new project. Utility frameworks and component libraries handle most of the heavy lifting, but browser defaults still have a few rough edges that are best smoothed over with plain CSS. Here are six rules I reach for constantly, along with the exact annoyances they fix.

## 1. Stop layout shifts from scrollbars: `scrollbar-gutter: stable`

Nothing makes a dashboard feel jittery like the whole page hopping 15 pixels to the left the moment a short list loads enough items to trigger a vertical scrollbar. People used to slap `overflow-y: scroll` on `body`, which leaves an ugly empty scrollbar track sitting on Windows screens.

```css
html {
  scrollbar-gutter: stable;
}
```

This reserves space for the scrollbar only when the platform uses classic non-overlay scrollbars, without painting a fake empty track. If you develop on macOS with overlay scrollbars enabled, you might never notice the bug yourself, but your Windows and Linux users will thank you.

## 2. Better line breaks without manual `<br>` tags: `text-wrap`

Headings often wrap in an awkward 90/10 split, leaving a single lonely word hanging on the second line. Instead of guessing widths or inserting manual breaks, let the browser distribute the lines.

```css
h1, h2, h3 {
  text-wrap: balance;
}

p {
  text-wrap: pretty;
}
```

`balance` tries to keep line lengths even, which looks great on short headings and card titles. Keep it off long paragraphs, though: browsers cap it to around six lines anyway for performance. For body copy, `pretty` is safer and specifically avoids leaving an orphan word on the final line.

## 3. Keep ticking numbers from dancing: `tabular-nums`

Most modern sans-serif fonts use proportional numbers, meaning `1` is noticeably narrower than `8`. Put a countdown timer or a live metric counter on screen and the whole string will twitch left and right every second.

```css
.metric-number,
.countdown {
  font-variant-numeric: tabular-nums;
}
```

This forces every digit into a uniform-width box. It relies on the font actually shipping tabular figures, which Inter, SF Pro, and most system UI fonts do out of the box.

## 4. Animate `height: auto` without the `max-height: 9999px` hack

Animating a collapsible panel used to mean faking it with `max-height: 1000px`. When the actual content was only 80px tall, the closing animation spent most of its duration animating invisible empty space, ruining the easing curve.

If you only need to target modern Chromium (129+), keyword interpolation is finally native:

```css
:root {
  interpolate-size: allow-keywords;
}

.accordion-panel {
  height: 0;
  overflow: hidden;
  transition: height 240ms ease;
}

.accordion-panel[data-open="true"] {
  height: auto;
}
```

If you need broader support across Safari and Firefox right now, transitioning `grid-template-rows` from `0fr` to `1fr` still works reliably, as long as the inner wrapper hides overflow:

```css
.accordion {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 240ms ease;
}

.accordion[data-open="true"] {
  grid-template-rows: 1fr;
}

.accordion > .inner {
  overflow: hidden;
}
```

## 5. Trap scroll momentum inside modals: `overscroll-behavior: contain`

When a user scrolls to the bottom of a sidebar drawer or dropdown menu, one extra flick of the scroll wheel normally bubbles up and drags the entire background page along with it.

```css
.drawer-body,
.modal-scroll-area {
  overscroll-behavior: contain;
}
```

This stops scroll chaining dead at the container boundary. It also prevents accidental pull-to-refresh triggers when scrolling inside mobile overlays.

## 6. Fix overflowing flex and grid children: `min-width: 0`

Every frontend developer has written `overflow: hidden; text-overflow: ellipsis; white-space: nowrap;` inside a flex item, only to watch a long URL blow past the container edge anyway.

By default, flex and grid items have `min-width: auto`, meaning the browser refuses to shrink them below their intrinsic content width.

```css
.flex-truncate-item {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```

For CSS Grid layouts, either add `min-width: 0` to the child or switch your track sizing from `1fr` to `minmax(0, 1fr)`.

None of these rules require JavaScript or extra dependencies, and they eliminate half a dozen minor layout papercuts that show up in almost every project.

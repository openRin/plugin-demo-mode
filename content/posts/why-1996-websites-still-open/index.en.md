---
id: "post-1996-websites"
type: "post"
slug: "why-1996-websites-still-open"
locale: "en"
title: "Why a Personal Homepage From 1996 Still Opens Today"
summary: "No bundlers, no third-party CDNs, and no SaaS accounts waiting to expire. Why plain HTML pages from thirty years ago still load in 40ms while modern blogs rot in three."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Web"
  - "Internet History"
  - "Essay"
createdAt: "2026-01-28T13:15:00.000Z"
updatedAt: "2026-01-28T13:15:00.000Z"
publishedAt: "2026-01-28T13:15:00.000Z"
---

Last week, while looking up an erratum for an old algorithms paper, a search result dropped me onto a university math professor's personal homepage. The URL still had a tilde (`~`) directory path. The page opened to a white background, default serif type, blue underlined links, and a handful of small GIF diagrams.

Chrome's Network tab reported a 40ms total load time and less than 12 KB transferred.

A footer note said the page was last updated in 1998. It reminded me of the 1996 *Space Jam* promotional site, which Warner Bros. still hosts in its original frame-and-table glory. Meanwhile, a blog I spun up on a hosted SaaS platform back in 2021 went dark last year: first the custom domain integration broke, then the export endpoint started returning 500s, and finally the login page turned into a 404.

![Comparison between 1996 static HTML source and modern build pipelines](./0001.jpg)

Why does a thirty-year-old webpage still work on the first click, while a three-year-old modern blog rots away?

### 1. Stubborn Backward Compatibility in Browsers

Most 1996 pages were written in HTML 3.2, built out of `<p>`, `<ul>`, `<table>`, and `<a href>`. Those tags look barebones today, yet they come with a remarkable guarantee: browser vendors never broke them.

Drop a `.html` file from 1996 into Chrome or Safari in 2026, and it renders immediately with zero polyfills and zero transpilation.

Compare that to modern frontend tooling. Clone a popular 2019 Gatsby or Webpack blog starter today, run `npm install` on Node 22, and there is a good chance the build dies immediately on a native C++ compilation error in `node-sass`. When a website's readability depends on a frozen dependency tree, its practical shelf life shrinks to three or five years.

### 2. Relative URLs and Self-Contained Folders

Old personal homepages also relied heavily on relative paths:

```html
<p>Lecture notes are available in <a href="notes/week02.html">Week 2</a>.</p>
<img src="images/diagram.gif" alt="State machine diagram">
```

There are no hardcoded domains here, no external image hosts, and no database primary keys baked into URLs. You can archive the entire directory into a `.tar.gz` file, move it from a 1997 department Apache box to a 2026 Nginx container or a Cloudflare R2 bucket, and every internal link still resolves.

Modern publishing stacks often scatter a single post across half a dozen external services: images pinned to a third-party CDN domain, text stored in a proprietary database, and comments injected by an external script. If any single link in that chain changes pricing, shuts down, or breaks CORS, the page falls apart.

### 3. No Build-Step Lock-In

In 1996, the file you wrote was the exact file the server sent over the wire. There was no React hydration step, no GraphQL data layer, and no vendor-specific serverless middleware sitting between your words and the reader.

Nobody wants to go back to hand-coding `<table>` layouts in Notepad. Writing in Markdown and compiling with a static generator or a lightweight edge renderer gives us a much better workflow. The real lesson is keeping your content assets decoupled from the tools that render them.

As long as your posts live in plain folders as standard Markdown files, with local images sitting right beside them (`./cover.jpg` and `./0001.jpg`), your site stays portable. Even if your current framework disappears ten years from now, a fifty-line script can still turn those plain files back into clean HTML.

Plain files, relative links, and open standards keep a webpage readable thirty years later, long after any framework or animation stack has disappeared.

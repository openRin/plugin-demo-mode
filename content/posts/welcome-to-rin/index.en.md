---
id: "post-welcome-to-rin"
type: "post"
slug: "welcome-to-rin"
locale: "en"
title: "Welcome to the Rin Demo Sandbox"
summary: "A live Rin sandbox running on Cloudflare Workers, D1, and R2. Resets every hour on the hour, so feel free to switch locales, leave comments, or explore the admin panel."
status: "published"
listed: true
pinned: true
cover: "./cover.jpg"
tags:
  - "Rin"
  - "Sandbox"
  - "About"
createdAt: "2026-06-15T08:00:00.000Z"
updatedAt: "2026-06-15T08:00:00.000Z"
publishedAt: "2026-06-15T08:00:00.000Z"
---

You are looking at the live demo sandbox for **Rin**.

The whole site runs directly on Cloudflare's edge stack: Workers handle incoming requests, D1 (SQLite) stores posts, tags, and comments, and R2 serves cover images and uploaded media. There is no origin server humming in the background and no managed database cluster to babysit. The latency you feel browsing these pages is what a self-hosted Rin instance feels like in production.

Because this is a sandbox, you do not need to worry about breaking anything. A scheduled job runs on the `0 * * * *` cron expression, **resetting the entire site every hour on the hour**. Any test comments you leave, draft posts you create, or settings you tweak in the admin panel will be wiped and restored to this baseline when the clock strikes the hour. Go ahead and experiment: even if you delete half the posts or scramble the site title, everything snaps back cleanly on the next reset.

## Things worth trying

If this is your first look at Rin, here are a few quick things to poke around:

- **Switch between locales**: Every demo post here has both an English (`en`) and a Simplified Chinese (`zh-CN`) version. Use the language switcher in the header to see how bilingual routing, localized dates, and tag filtering behave.
- **Read both long and short posts**: The feed mixes detailed technical write-ups (complete with code blocks, diagrams, and concrete numbers) with short, casual notes. It is a good way to check how typography, code block scrolling, and table-of-contents navigation hold up across different lengths.
- **Leave a test comment**: Pick any post and drop a note at the bottom to try out the comment submission flow and thread rendering.
- **Open the admin panel**: Head to the login screen, where the demo credentials are displayed right on the form. Once inside, you can draft a new post in the Markdown editor, swap cover images, manage tags, or toggle built-in plugins.

## Why real posts instead of "Lorem ipsum"

When building a demo site, the easiest shortcut is to seed the database with fifty paragraphs of "Lorem ipsum" or scrambled placeholder text. We chose to write these posts like an actual personal blog instead.

Screenshots with placeholder text rarely show how a layout actually holds up. A theme only shows its quirks when you feed it real prose: mixed-width punctuation, inline code snippets inside dense paragraphs, multi-line config blocks, and titles that do not all happen to be five words long. More importantly, a blogging platform is meant to be read. Using genuine technical notes and essays makes it much easier to judge whether Rin feels right for your own writing.

Have fun exploring, and if you like how it feels, grab the source from the repository and spin up your own instance.

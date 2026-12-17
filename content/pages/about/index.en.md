---
id: "page-about"
type: "page"
slug: "about"
locale: "en"
title: "About This Sandbox"
summary: "How the Rin live demo works, what resets on the hour, and what you can try out."
status: "published"
listed: true
pinned: false
sortOrder: 0
createdAt: "2025-03-01T10:00:00.000Z"
updatedAt: "2026-06-15T08:00:00.000Z"
publishedAt: "2025-03-01T10:00:00.000Z"
---

This is the live public sandbox for [Rin](https://github.com/openRin/Rin), running on Cloudflare Workers, D1, and R2. Every post, moment, comment, and photo here exists to give you something real to read and click around on rather than a wall of Lorem ipsum.

## What You Can Try

- Switch between Chinese and English to see bilingual posts and UI localization in action.
- Open `/admin` (the login form displays the demo username and password right on the page). Feel free to draft posts, upload images, reorder tags, or tweak site settings.
- Leave a comment under any post or browse the Moments stream.

## Hourly Reset

Every hour on the hour (`0 * * * *`), a scheduled Worker Cron job wipes demo edits and restores this baseline dataset along with the media library entries. Sensitive actions such as changing the admin password or deleting core accounts are blocked in demo mode.

If you want to run your own instance on a Cloudflare free tier, check out the [openRin/Rin](https://github.com/openRin/Rin) repository.

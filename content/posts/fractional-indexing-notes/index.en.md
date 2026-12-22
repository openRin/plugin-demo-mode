---
id: "post-fractional-indexing"
type: "post"
slug: "fractional-indexing-notes"
locale: "en"
title: "Fractional Indexing: Reordering Lists Without Rewriting Every Row"
summary: "From integer gaps hitting a wall and float64 running out of 53-bit precision, to Base-62 lexicographical keys, TypeScript implementation, and multiplayer jitter."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Algorithms"
  - "Frontend"
  - "Collaboration"
createdAt: "2026-05-12T11:00:00.000Z"
updatedAt: "2026-05-12T11:00:00.000Z"
publishedAt: "2026-05-12T11:00:00.000Z"
---

If you have ever built a Kanban board, a playlist editor, or a document outliner, you have almost certainly seen this ticket: "Support drag-and-drop reordering."

When a list has fifteen items, any approach works. You add an integer `sort_order` column (`0, 1, 2, 3...`) to your database table. Whenever a user drags item 10 before item 2, the frontend sends an array of IDs, and the backend opens a transaction to increment `sort_order` for rows 2 through 10.

That pattern survives for years in single-user admin panels. The moment a list grows to a few thousand rows, or when you add optimistic UI updates and WebSocket real-time sync, the cracks show up fast. Moving a single card triggers hundreds of `UPDATE` statements and floods connected clients with change events. And if two users reorder the same list while offline, their renumbered `sort_order` arrays collide on reconnect with no clean way to merge.

What you actually want is simple: **no matter how long the list is, dragging one item between two others should update only that item's sort key, leaving every other row untouched.**

That is the exact problem fractional indexing solves.

## First Instinct: Integer Gaps

The obvious next step is leaving room between integers. Instead of `0, 1, 2`, you initialize rows at `1000, 2000, 3000`. When a card drops between two neighbors, you assign it the midpoint: `Math.floor((a + b) / 2)`.

It buys you some breathing room, until you do the math.

Suppose your initial gap is `1024` ($2^{10}$). Each time you bisect the same gap, the remaining space halves:

```text
1024 -> 512 -> 256 -> 128 -> 64 -> 32 -> 16 -> 8 -> 4 -> 2 -> 1
```

After just **10 consecutive insertions** into the same slot, adjacent cards sit at `1000` and `1001`. There is no integer left between them.

Even if you start with a huge gap like $2^{30}$ inside a 32-bit signed integer, worst-case repeated bisection still runs out of room after roughly **30 drags**. Once you hit that wall, you have to run a rebalance: lock the list and rewrite `sort_order` across every row. In a single-writer backend, a transaction can mask the pain. In a local-first or collaborative app, rebalancing under another offline client's feet invalidates every pending coordinate they are about to sync.

## What About Float64?

If integers run out of space, why not switch the column to `DOUBLE` (JavaScript's `number`, IEEE 754 double-precision float)? Mathematically, real numbers are dense: `0.5`, `0.25`, `0.125`, and so on forever.

Hardware disagrees. IEEE 754 `float64` only gives you **53 bits of significand precision** (52 explicit mantissa bits plus 1 implicit leading `1`).

Every time you compute `(a + b) / 2`, you shift the difference right by one bit. Starting from `1` and `2`, bisecting toward one side exhausts those bits in about **52 to 53 steps**, at which point `(a + b) / 2` collapses to `a` or `b`:

```ts
let a = 1;
let b = 2;
for (let i = 1; i <= 55; i++) {
  const mid = (a + b) / 2;
  if (mid === a || mid === b) {
    console.log(`Precision exhausted at step ${i}:`, { a, b, mid });
    break;
  }
  b = mid;
}
// Output: Precision exhausted at step 53: { a: 1, b: 1.0000000000000002, mid: 1 }
```

Fifty-three drags in the exact same spot sounds unlikely until an automated test suite runs a drag loop, or a meticulous user bounces two cards back and forth. Once two rows share the exact same `float64` value, ordering breaks.

Floats also carry another subtle trap: non-uniform precision. Values near `0` have absurdly fine resolution (down to $2^{-1022}$ for normal numbers), while anything above `1` is stuck with steps no smaller than $2^{-52}$. Combine that with rounding differences across databases and JSON serializers, and `float64` becomes a fragile foundation for collaborative ordering.

## The Real Fix: Variable-Length Lexicographical Strings

When 53 fixed bits are not enough, the direct answer is to **drop fixed-width numbers and use variable-length strings**.

Because a string can grow by one character whenever a gap gets tight, it represents arbitrary-precision fractions without ever running out of room. Better yet, both JavaScript and every SQL database know how to sort strings lexicographically out of the box.

Think of each key as a base-$N$ fraction inside `(0, 1)`, with the leading `"0."` omitted. In base-10 strings, `"5"` comes before `"6"`. Need something between them? Append another digit:

```text
"5" < "55" < "6"
```

Production implementations (including the ones popularized by Figma and Linear) typically pick **Base-62**:

```text
0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz
```

Base-62 has two practical advantages:
1. **Strictly increasing ASCII code points**: Digits `0–9` (48–57), uppercase `A–Z` (65–90), and lowercase `a–z` (97–122) are already ordered in ASCII. You can compare keys directly without a custom lookup table.
2. **Compact and transport-safe**: Alphanumeric strings need no escaping in JSON, URLs, or SQL. Each additional character multiplies your address space by 62 (roughly 5.95 bits). Ten characters cover $62^{10} \approx 8.39 \times 10^{17}$ positions, comfortably beating `float64`.

### Two Invariants You Must Enforce

Fractional indexing is small in code, but breaking either of these two rules will silently corrupt your ordering.

**First, sort by raw byte order, never locale collation.**
Default database collations such as `en_US.UTF-8` in PostgreSQL fold case or group `'a'` and `'A'` together, which breaks ASCII ordering (`'B' < 'a'` in ASCII, often reversed in locale collations). Always specify `COLLATE "C"` in Postgres or `BINARY` / `utf8mb4_bin` in MySQL (SQLite defaults to `BINARY`). On the frontend, compare with `a < b ? -1 : a > b ? 1 : 0`, never `localeCompare`.

**Second, a valid key must never end with `'0'`.**
This edge case trips up almost everyone on their first implementation. Suppose `'0'` is the smallest digit in your alphabet, and you allow `"a0"` to be generated. Now try to insert a key between `"a"` and `"a0"`.

You cannot. Any string strictly greater than `"a"` and strictly less than `"a0"` would have to start with `"a"` followed by a character smaller than `'0'`, which does not exist. Just as `0.5` and `0.50` represent the same decimal value while `"5" < "50"` in string order, a trailing `'0'` permanently seals the gap right before it.

So the algorithm must guarantee: **no generated key ever ends with `'0'`.**

## Writing `generateKeyBetween` in TypeScript

With those two invariants in place, the core `generateKeyBetween(a, b)` function fits in about 50 lines of TypeScript.

Treat `a` and `b` as Base-62 fractions (`null` represents the open lower or upper bound). Scan left to right to find the first index `i` where their digits differ:
- If `a[i]` and `b[i]` have a gap of at least 2 (`da + 1 < db`), pick the midpoint digit and append it to the shared prefix. Because `db - da >= 2`, the midpoint digit is at least `1`, so it can never be `'0'`.
- If `a[i]` and `b[i]` are adjacent (`da + 1 === db`, such as `'a'` and `'b'`, or when `a` has ended and `b[i]` is `'1'`), keep `a`'s digit at position `i` (padding with `'0'` if `a` ended) and recursively compute the midpoint between the remainder of `a` and the upper bound `null`.

Here is a self-contained implementation:

```ts
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length; // 62
const ZERO = DIGITS[0];     // '0'

function validateOrderKey(key: string | null): void {
  if (key === null) return;
  if (key.length === 0) {
    throw new Error("Order key cannot be empty");
  }
  if (key[key.length - 1] === ZERO) {
    throw new Error(`Order key cannot end with '${ZERO}': ${key}`);
  }
  for (let i = 0; i < key.length; i++) {
    if (DIGITS.indexOf(key[i]) === -1) {
      throw new Error(`Invalid character in order key: ${key[i]}`);
    }
  }
}

function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) {
    throw new Error(`Expected a < b, got "${a}" >= "${b}"`);
  }

  let i = 0;
  while (true) {
    const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
    const db = b !== null && i < b.length ? DIGITS.indexOf(b[i]) : BASE;

    if (da + 1 < db) {
      // Gap >= 2: midpoint digit is guaranteed to be >= 1 (never '0')
      const mid = Math.round((da + db) / 2);
      return a.slice(0, i).padEnd(i, ZERO) + DIGITS[mid];
    }

    if (da + 1 === db) {
      // Adjacent digits: keep a's digit and push the remainder rightward
      const prefix = a.slice(0, i).padEnd(i, ZERO) + DIGITS[da];
      const restA = i + 1 < a.length ? a.slice(i + 1) : "";
      return prefix + midpoint(restA, null);
    }

    i++;
  }
}

export function generateKeyBetween(a: string | null, b: string | null): string {
  validateOrderKey(a);
  validateOrderKey(b);
  return midpoint(a ?? "", b);
}
```

A quick sanity check on the edge cases:
- `generateKeyBetween(null, null)` -> `"V"` (dead center of the alphabet)
- `generateKeyBetween("V", null)` -> `"l"` (midpoint between `31` and `62`)
- `generateKeyBetween("a", "b")` -> `"aV"`
- `generateKeyBetween("a", "a1")` -> `"a0V"`
- `generateKeyBetween("a0V", "a1")` -> `"a0l"`

Every output preserves strict lexicographical order and never terminates in `'0'`.

Click `+ Insert` between any two cards—or stress-insert 5 times in the first gap—and watch **only the new row receive a key while every sibling's `sort_key` stays untouched**:

```html live title="Interactive Fractional Indexing: Base-62 midpoint keys with zero sibling rewrites" height="320"
<style>
  .fi { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
  .fi-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .fi-stats { font-family: var(--rin-font-mono); font-size: 11.5px; color: var(--rin-text-muted, #65656e); }
  .fi-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .fi-btn { font: inherit; font-size: 11.5px; padding: 5px 9px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .fi-btn:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .fi-list { display: flex; flex-direction: column; }
  .fi-slot { display: flex; justify-content: center; padding: 2px 0; }
  .fi-ins { font: inherit; font-size: 11px; color: var(--rin-text-muted, #65656e); background: transparent; border: 1px dashed var(--rin-border, #e4e4e7); border-radius: 999px; padding: 1px 10px; cursor: pointer; opacity: 0.72; transition: opacity 100ms, border-color 100ms, color 100ms; }
  .fi-ins:hover { opacity: 1; color: var(--rin-text, #18181b); border-color: var(--rin-accent, #18181b); }
  .fi-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 10px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; }
  .fi-item.fresh { border-color: var(--rin-accent, #18181b); }
  .fi-title { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fi-key { font-family: var(--rin-font-mono); font-size: 12px; padding: 2px 7px; border-radius: 5px; border: 1px solid var(--rin-border, #e4e4e7); flex-shrink: 0; }
  .fi-note { font-size: 11.5px; color: var(--rin-text-muted, #65656e); border-top: 1px solid var(--rin-border, #e4e4e7); padding-top: 8px; }
</style>
<div class="fi">
  <div class="fi-head">
    <span class="fi-stats" id="fi-stats">3 items · siblings mutated: 0</span>
    <div class="fi-actions">
      <button type="button" class="fi-btn" id="fi-stress">Insert 5× in first gap</button>
      <button type="button" class="fi-btn" id="fi-reset">Reset</button>
    </div>
  </div>
  <div class="fi-list" id="fi-list"></div>
  <div class="fi-note" id="fi-note">Tip: click any dashed button between cards to insert a new row.</div>
</div>
<script>
  const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const BASE = DIGITS.length;
  const ZERO = DIGITS[0];

  function midpoint(a, b) {
    let i = 0;
    while (true) {
      const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
      const db = b !== null && i < b.length ? DIGITS.indexOf(b[i]) : BASE;
      if (da + 1 < db) {
        const mid = Math.round((da + db) / 2);
        return a.slice(0, i).padEnd(i, ZERO) + DIGITS[mid];
      }
      if (da + 1 === db) {
        const prefix = a.slice(0, i).padEnd(i, ZERO) + DIGITS[da];
        const restA = i + 1 < a.length ? a.slice(i + 1) : "";
        return prefix + midpoint(restA, null);
      }
      i++;
    }
  }

  let seq = 4;
  let lastId = null;
  let items = [
    { id: 1, title: "Design review", key: "V" },
    { id: 2, title: "Data structure spec", key: "l" },
    { id: 3, title: "Launch checklist", key: "t" },
  ];

  const elList = document.getElementById("fi-list");
  const elStats = document.getElementById("fi-stats");
  const elNote = document.getElementById("fi-note");

  function insertBetween(idx) {
    const prev = idx > 0 ? items[idx - 1].key : null;
    const next = idx < items.length ? items[idx].key : null;
    const key = midpoint(prev ?? "", next);
    const id = seq++;
    items.splice(idx, 0, { id, title: `Task #${id}`, key });
    lastId = id;
    elNote.textContent = `generateKeyBetween(${prev === null ? "null" : '"' + prev + '"'}, ${next === null ? "null" : '"' + next + '"'}) → "${key}" (length ${key.length}, ${items.length - 1} siblings untouched)`;
    render();
  }

  function render() {
    elList.innerHTML = "";
    const addSlot = (idx) => {
      const s = document.createElement("div");
      s.className = "fi-slot";
      const b = document.createElement("button");
      b.type = "button";
      b.className = "fi-ins";
      b.textContent = "+ Insert";
      b.addEventListener("click", () => insertBetween(idx));
      s.appendChild(b);
      elList.appendChild(s);
    };

    addSlot(0);
    items.forEach((it, idx) => {
      const row = document.createElement("div");
      row.className = "fi-item" + (it.id === lastId ? " fresh" : "");
      const t = document.createElement("span");
      t.className = "fi-title";
      t.textContent = it.title;
      const k = document.createElement("code");
      k.className = "fi-key";
      k.textContent = it.key;
      row.append(t, k);
      elList.appendChild(row);
      addSlot(idx + 1);
    });

    const maxLen = Math.max(...items.map((x) => x.key.length));
    elStats.textContent = `${items.length} items · max key length: ${maxLen} · siblings mutated: 0`;
    window.rin?.resize();
  }

  document.getElementById("fi-stress").addEventListener("click", () => {
    for (let i = 0; i < 5; i++) insertBetween(1);
  });
  document.getElementById("fi-reset").addEventListener("click", () => {
    seq = 4;
    lastId = null;
    items = [
      { id: 1, title: "Design review", key: "V" },
      { id: 2, title: "Data structure spec", key: "l" },
      { id: 3, title: "Launch checklist", key: "t" },
    ];
    elNote.textContent = "Tip: click any dashed button between cards to insert a new row.";
    render();
  });

  render();
</script>
```

### Why Production Libraries Add an Integer Prefix

The pure-fraction implementation above handles arbitrary mid-list insertions cleanly, but it has one quirk when you repeatedly append to the **end** of a list (`generateKeyBetween(lastKey, null)`):

```text
"V" -> "l" -> "t" -> "x" -> "z" -> "zV" -> "zl" -> "zt" -> ...
```

Roughly every 6 consecutive appends, the key grows by another character. If an API ingests thousands of items per day at the bottom of a list, keys will steadily lengthen.

Mature libraries like `rocicorp/fractional-indexing` solve this by prepending a **variable-length integer part** (`'a0'`, `'a1'`, `'a2'` for positive integers; `'Z9'`, `'Z8'` for negative integers, where the leading letter encodes how many digits follow). Appending to the head or tail just increments or decrements that integer prefix, keeping keys at 3 to 4 characters across tens of thousands of appends, and only touching the fractional suffix when you drop an item *between* two existing rows.

## The Multiplayer Trap: Concurrent Collisions

In a single-user app, `generateKeyBetween` is already rock solid. Introduce real-time collaboration or offline sync, and a new failure mode appears.

Suppose a list has `A` (`"V"`) and `B` (`"l"`). Alice and Bob go offline, or drag within the same millisecond, and each inserts a different card between `A` and `B`. Both clients call `generateKeyBetween("V", "l")` and compute the exact same key: `"d"`.

When both mutations reach the server, two distinct cards now share `sort_key = "d"`:
1. If you put a `UNIQUE` index on `sort_key`, one of those sync requests crashes with a constraint violation.
2. Without a unique index, `ORDER BY sort_key` returns an undefined order for tied rows, meaning Alice and Bob can still see different lists.

Two practical safeguards handle this cleanly:

**1. Append a random jitter suffix**
After computing the midpoint, append 2 to 4 random Base-62 characters (making sure the final character is picked from `1..61` so it is never `'0'`). Three random characters give $62 \times 62 \times 61 \approx 234,000$ combinations per midpoint, making concurrent collisions astronomically rare at the cost of a few extra bytes per key.

**2. Always use a deterministic tie-breaker**
Never assume `sort_key` is globally unique. Write both your SQL queries and frontend comparators as a composite sort:

```sql
SELECT * FROM cards
WHERE list_id = ?
ORDER BY sort_key COLLATE "C" ASC, id ASC;
```

Assuming `id` (a UUID or Snowflake ID) is unique, even an unlikely key collision resolves to the exact same deterministic order on every client. The next time anyone drags either card, its new `sort_key` separates them naturally.

## Do You Need Periodic Rebalancing?

People often worry about keys growing unbounded over time. In practice, human drag-and-drop produces surprisingly short keys: even without an integer prefix, tens of thousands of random drags rarely push keys past 10 to 20 characters. Key bloat only happens under adversarial scripts bisecting the exact same gap hundreds of times, or high-frequency appends without an integer prefix.

Skip building an online rebalancer on day one. Online rebalancing requires coordinating locks, invalidating client caches, and handling concurrent writes, which introduces far more bugs than it prevents. Instead, log a warning if `sort_key.length` ever crosses 64 or 128 characters. If a list ever hits that threshold, a simple background cleanup during off-peak hours is more than enough.

Turning "drag one item, rewrite $N$ rows" into "drag one item, update 1 row" with fifty lines of string math is a trade-off that pays for itself almost immediately.

---
id: "post-myers-diff"
type: "post"
slug: "myers-diff-notes"
locale: "en"
title: "Implementing Myers Diff: How Git Finds the Shortest Edit Script"
summary: "From the edit graph and diagonal snakes to V[k] contour tracking, a complete TypeScript implementation of Myers diff, plus why curly braces trip up minimal diffs and how Patience/Histogram diff fix it."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Algorithms"
  - "Git"
  - "Diff"
createdAt: "2026-05-02T15:00:00.000Z"
updatedAt: "2026-05-02T15:00:00.000Z"
publishedAt: "2026-05-02T15:00:00.000Z"
---

Anyone who has grinded algorithm problems knows the textbook Longest Common Subsequence (LCS) solution: allocate a 2D `dp[i][j]` table, run a nested loop, and finish in `O(NM)` time and `O(NM)` space. For two 30-character strings, that works fine.

On a real codebase, it falls apart immediately. Two 10,000-line files require a `10000 x 10000` grid of 32-bit integers, which eats roughly 400 MB of memory just to diff one pair of files. Yet when you run `git diff` across a dozen large files, the output lands in milliseconds.

Git's default diff engine traces back to Eugene Myers' 1986 paper, *An O(ND) Difference Algorithm and Its Variations*. I recently wrote a full TypeScript implementation with backtracking from scratch. The core trick is a coordinate shift that turns "fill out an entire 2D grid" into "expand outward by edit count, one contour at a time."

## Framing Diff as an Edit Graph

Suppose the old file `A` has `N` lines and the new file `B` has `M` lines. We can model the diff as a directed grid from `(0, 0)` to `(N, M)`, called an edit graph:

- **Move right** `(x, y) -> (x + 1, y)`: delete `A[x]` (cost: 1).
- **Move down** `(x, y) -> (x, y + 1)`: insert `B[y]` (cost: 1).
- **Move diagonally** `(x, y) -> (x + 1, y + 1)`: allowed only when `A[x] === B[y]`, meaning the lines match (**cost: 0**).

Myers calls a run of consecutive diagonal moves a **snake**. In real-world commits, most lines stay untouched, so the edit graph is crisscrossed with long diagonal snakes. Finding the Shortest Edit Script (SES) is identical to finding a path from `(0, 0)` to `(N, M)` with the **minimum total number of horizontal and vertical steps `D`**.

```text
      0   1   2   3   (x: delete from A)
    +---+---+---+
  0 | \ |   |   |
    +---+---+---+
  1 |   | \ |   |
    +---+---+---+
  2 |   |   | \ |
    +---+---+---+
  (y: insert from B)
```

With edge weights of 0 and 1, you could solve this with a 0-1 BFS, but maintaining a queue and a `visited` set is still heavy. Myers noticed that the geometry of the grid lets you collapse the 2D search frontier into a single 1D array.

## Diagonal Index `k = x - y` and the `d`-Contour

Label every diagonal by `k = x - y`:

- The main diagonal through `(0, 0)` and `(1, 1)` has `k = 0`.
- Stepping right increments `x` while leaving `y` unchanged, so `k` becomes `k + 1`.
- Stepping down increments `y` while leaving `x` unchanged, so `k` becomes `k - 1`.
- **Sliding down a snake increments both `x` and `y`, so `k` stays constant.**

On any given diagonal `k`, a larger `x` automatically means a larger `y = x - k`, putting you strictly closer to `(N, M)`. **On the same diagonal, a further point strictly dominates any earlier point.**

Because of that dominance property, you only need a single 1D array `V`, where `V[k]` stores **the furthest `x` coordinate reachable on diagonal `k` using `d` edits**.

Starting at `(0, 0)` (`k = 0`), every edit step shifts `k` by `+1` or `-1`. After `d` edits, the only reachable diagonals are:

`k ∈ {-d, -d + 2, ..., d - 2, d}`

Even and odd rounds alternate cleanly. To compute `V[k]` at step `d`, you only check two predecessors from step `d - 1`: coming from `k - 1` by stepping right (`x = V[k - 1] + 1`), or coming from `k + 1` by stepping down (`x = V[k + 1]`). Pick whichever yields the larger `x` (respecting the edges `k = -d` and `k = d`), slide down the snake while `a[x] === b[y]`, and store the final `x` in `V[k]`. The moment any diagonal reaches `x >= N && y >= M`, stop: the current `d` is the minimum edit distance.

## Why It Runs in `O((N + M)D)` Instead of `O(NM)`

The outer loop `d` stops as soon as it hits the true edit distance `D`. The inner loop steps `k` by 2, running `d + 1` times per round (about `D² / 2` checks total). Combined with the bounded total snake length per round, worst-case time complexity is `O((N + M)D)`.

In our 10,000-line example, if a commit changes 20 lines (`D = 20`), textbook DP touches 100 million cells. Myers allocates a `V` array of length `2 * (N + M) + 1` and performs at most a few hundred thousand simple array reads and writes, finishing in 1 to 2 milliseconds in V8 or C. It only degrades to `O(NM)` when two files share nothing (`D = N + M`).

Drag the slider below to step through `d = 0..D` and watch the `V[k]` contour expand across diagonal snakes to find the shortest edit path:

```html live title="Interactive Myers Diff edit graph: step through d-contours and shortest path" height="410"
<style>
  .md { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
  .md-top { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .md-field { display: flex; align-items: center; gap: 6px; font-size: 12px; color: var(--rin-text-muted, #65656e); flex: 1 1 120px; }
  .md-field input { flex: 1; min-width: 72px; font-family: var(--rin-font-mono); font-size: 12px; padding: 5px 8px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); }
  .md-presets { display: flex; flex-wrap: wrap; gap: 6px; }
  .md-btn { font: inherit; font-size: 11.5px; padding: 4px 8px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .md-btn:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .md-slider-row { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .md-slider-row input[type="range"] { flex: 1; min-width: 140px; accent-color: var(--rin-accent, #18181b); }
  .md-badge { font-family: var(--rin-font-mono); font-size: 11.5px; padding: 3px 8px; border-radius: 6px; border: 1px solid var(--rin-border, #e4e4e7); white-space: nowrap; }
  .md-canvas { display: flex; justify-content: center; overflow-x: auto; padding: 4px 0; }
  .md-canvas svg { max-width: 100%; height: auto; display: block; }
  .md-diff { display: flex; flex-wrap: wrap; gap: 4px; font-family: var(--rin-font-mono); font-size: 12px; padding-top: 8px; border-top: 1px solid var(--rin-border, #e4e4e7); align-items: center; }
  .md-op { padding: 2px 6px; border-radius: 4px; border: 1px solid var(--rin-border, #e4e4e7); }
  .md-op-del { background: rgba(220, 38, 38, 0.12); text-decoration: line-through; }
  .md-op-ins { background: rgba(22, 163, 74, 0.14); }
  .md-meta { font-size: 11.5px; color: var(--rin-text-muted, #65656e); font-family: var(--rin-font-mono); }
</style>
<div class="md">
  <div class="md-top">
    <label class="md-field">A <input id="md-a" value="ABCABBA" maxlength="10"></label>
    <label class="md-field">B <input id="md-b" value="CBABAC" maxlength="10"></label>
    <div class="md-presets">
      <button type="button" class="md-btn" data-a="ABCABBA" data-b="CBABAC">Paper</button>
      <button type="button" class="md-btn" data-a="KITTEN" data-b="SITTING">kitten</button>
      <button type="button" class="md-btn" data-a="ABCDEF" data-b="ABXEFY">Small edit</button>
    </div>
  </div>
  <div class="md-slider-row">
    <span class="md-meta">Step d</span>
    <input id="md-step" type="range" min="0" max="5" value="5">
    <span class="md-badge" id="md-info">d = 5 / 5</span>
  </div>
  <div class="md-canvas" id="md-svg-wrap"></div>
  <div class="md-diff" id="md-diff"></div>
</div>
<script>
  const elA = document.getElementById("md-a");
  const elB = document.getElementById("md-b");
  const elStep = document.getElementById("md-step");
  const elInfo = document.getElementById("md-info");
  const elWrap = document.getElementById("md-svg-wrap");
  const elDiff = document.getElementById("md-diff");

  function computeMyers(a, b) {
    const n = a.length, m = b.length, max = n + m;
    const off = max, v = new Int32Array(2 * max + 1);
    const traces = [];
    const steps = [];
    let foundD = 0;

    for (let d = 0; d <= max; d++) {
      traces.push(v.slice());
      const segs = [];
      for (let k = -d; k <= d; k += 2) {
        let sx, sy;
        if (d === 0) {
          sx = 0; sy = 0;
        } else if (k === -d || (k !== d && v[k - 1 + off] < v[k + 1 + off])) {
          sx = v[k + 1 + off]; sy = sx - k - 1;
          segs.push({ x1: sx, y1: sy, x2: sx, y2: sy + 1, kind: "edit" });
          sy += 1;
        } else {
          sx = v[k - 1 + off]; sy = sx - (k - 1);
          segs.push({ x1: sx, y1: sy, x2: sx + 1, y2: sy, kind: "edit" });
          sx += 1;
        }
        let ex = sx, ey = sy;
        while (ex < n && ey < m && a[ex] === b[ey]) { ex++; ey++; }
        if (ex > sx) segs.push({ x1: sx, y1: sy, x2: ex, y2: ey, kind: "snake" });
        v[k + off] = ex;
        if (ex >= n && ey >= m) {
          steps.push({ d, segs, endpoint: [ex, ey] });
          foundD = d;
          return { n, m, maxD: foundD, steps, path: backtrack(a, b, traces, off) };
        }
      }
      steps.push({ d, segs, endpoint: null });
    }
    return { n, m, maxD: 0, steps, path: [] };
  }

  function backtrack(a, b, traces, off) {
    const ops = [], pts = [[a.length, b.length]];
    let x = a.length, y = b.length;
    for (let d = traces.length - 1; d >= 0; d--) {
      const vp = traces[d], k = x - y;
      if (d === 0) {
        while (x > 0 && y > 0) { ops.push({ type: "eq", ch: a[--x] }); y--; pts.push([x, y]); }
        break;
      }
      const pk = k === -d || (k !== d && vp[k - 1 + off] < vp[k + 1 + off]) ? k + 1 : k - 1;
      const px = vp[pk + off], py = px - pk;
      while (x > px && y > py) { ops.push({ type: "eq", ch: a[--x] }); y--; pts.push([x, y]); }
      if (x === px) { ops.push({ type: "ins", ch: b[--y] }); }
      else { ops.push({ type: "del", ch: a[--x] }); }
      pts.push([x, y]);
    }
    return { ops: ops.reverse(), pts: pts.reverse() };
  }

  let cache = null;
  function getColors() {
    const cs = getComputedStyle(document.documentElement);
    const dark = document.documentElement.classList.contains("dark");
    return {
      grid: cs.getPropertyValue("--rin-border").trim() || (dark ? "#27272a" : "#e4e4e7"),
      text: cs.getPropertyValue("--rin-text").trim() || (dark ? "#f4f4f5" : "#18181b"),
      muted: cs.getPropertyValue("--rin-text-muted").trim() || (dark ? "#a1a1aa" : "#65656e"),
      accent: dark ? "#60a5fa" : "#2563eb",
      frontier: dark ? "#34d399" : "#059669",
    };
  }

  function draw() {
    const a = elA.value, b = elB.value;
    cache = computeMyers(a, b);
    elStep.max = String(cache.maxD);
    if (Number(elStep.value) > cache.maxD) elStep.value = String(cache.maxD);
    renderGraph();
  }

  function renderGraph() {
    const curD = Number(elStep.value);
    const { n, m, maxD, steps, path } = cache;
    elInfo.textContent = `d = ${curD} / ${maxD}` + (curD === maxD ? " (goal)" : "");
    const c = getColors();
    const cell = 38, pad = 34;
    const W = Math.max(1, n) * cell + pad * 2;
    const H = Math.max(1, m) * cell + pad * 2;
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    svg.setAttribute("viewBox", `0 0 ${W} ${H}`);
    svg.setAttribute("width", String(W));

    const mk = (tag, attrs) => {
      const el = document.createElementNS(ns, tag);
      for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
      return el;
    };

    for (let x = 0; x <= n; x++) {
      svg.appendChild(mk("line", { x1: pad + x * cell, y1: pad, x2: pad + x * cell, y2: pad + m * cell, stroke: c.grid, "stroke-width": 1 }));
      if (x < n) {
        const t = mk("text", { x: pad + x * cell + cell / 2, y: pad - 12, "text-anchor": "middle", fill: c.muted, "font-size": 12, "font-family": "monospace" });
        t.textContent = elA.value[x];
        svg.appendChild(t);
      }
    }
    for (let y = 0; y <= m; y++) {
      svg.appendChild(mk("line", { x1: pad, y1: pad + y * cell, x2: pad + n * cell, y2: pad + y * cell, stroke: c.grid, "stroke-width": 1 }));
      if (y < m) {
        const t = mk("text", { x: pad - 14, y: pad + y * cell + cell / 2 + 4, "text-anchor": "middle", fill: c.muted, "font-size": 12, "font-family": "monospace" });
        t.textContent = elB.value[y];
        svg.appendChild(t);
      }
    }
    for (let x = 0; x < n; x++) {
      for (let y = 0; y < m; y++) {
        if (elA.value[x] === elB.value[y]) {
          svg.appendChild(mk("line", { x1: pad + x * cell, y1: pad + y * cell, x2: pad + (x + 1) * cell, y2: pad + (y + 1) * cell, stroke: c.grid, "stroke-dasharray": "3 3", "stroke-width": 1.2 }));
        }
      }
    }
    for (let i = 0; i <= curD && i < steps.length; i++) {
      const active = i === curD;
      for (const s of steps[i].segs) {
        svg.appendChild(mk("line", {
          x1: pad + s.x1 * cell, y1: pad + s.y1 * cell,
          x2: pad + s.x2 * cell, y2: pad + s.y2 * cell,
          stroke: active ? c.frontier : c.muted,
          "stroke-opacity": active ? 0.95 : 0.35,
          "stroke-width": active ? 2.6 : 1.5,
          "stroke-linecap": "round",
        }));
      }
    }
    if (curD === maxD && path.pts.length > 1) {
      const dAttr = path.pts.map(([x, y], idx) => `${idx ? "L" : "M"}${pad + x * cell},${pad + y * cell}`).join(" ");
      svg.appendChild(mk("path", { d: dAttr, fill: "none", stroke: c.accent, "stroke-width": 3, "stroke-linejoin": "round", "stroke-linecap": "round" }));
    }
    svg.appendChild(mk("circle", { cx: pad, cy: pad, r: 4, fill: c.text }));
    svg.appendChild(mk("circle", { cx: pad + n * cell, cy: pad + m * cell, r: 4.5, fill: curD === maxD ? c.accent : c.muted }));

    elWrap.innerHTML = "";
    elWrap.appendChild(svg);

    elDiff.innerHTML = "";
    const lbl = document.createElement("span");
    lbl.className = "md-meta";
    lbl.textContent = "Shortest edit script: ";
    elDiff.appendChild(lbl);
    for (const op of path.ops) {
      const sp = document.createElement("span");
      sp.className = "md-op " + (op.type === "del" ? "md-op-del" : op.type === "ins" ? "md-op-ins" : "");
      sp.textContent = (op.type === "del" ? "-" : op.type === "ins" ? "+" : "=") + op.ch;
      elDiff.appendChild(sp);
    }
    window.rin?.resize();
  }

  elA.addEventListener("input", () => { draw(); elStep.value = elStep.max; renderGraph(); });
  elB.addEventListener("input", () => { draw(); elStep.value = elStep.max; renderGraph(); });
  elStep.addEventListener("input", renderGraph);
  document.querySelectorAll("[data-a]").forEach((btn) => {
    btn.addEventListener("click", () => {
      elA.value = btn.dataset.a;
      elB.value = btn.dataset.b;
      draw();
      elStep.value = elStep.max;
      renderGraph();
    });
  });

  draw();
  elStep.value = elStep.max;
  renderGraph();
  window.rin?.onThemeChange(renderGraph);
</script>
```

## Writing It From Scratch: Forward Trace and Backtracking

If you only need `D`, updating `V` in place takes `O(N + M)` space. To reconstruct the actual diff hunks, snapshot `V` into a `trace` list before each round `d`, then walk backward from `(N, M)`:

```ts
type EditOp =
  | { type: "equal"; line: string }
  | { type: "insert"; line: string }
  | { type: "delete"; line: string };

export function myersDiff(a: string[], b: string[]): EditOp[] {
  const n = a.length, m = b.length, max = n + m;
  if (max === 0) return [];

  const offset = max;
  const v = new Int32Array(2 * max + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice()); // Save contour from round d - 1
    for (let k = -d; k <= d; k += 2) {
      let x =
        k === -d || (k !== d && v[k - 1 + offset] < v[k + 1 + offset])
          ? v[k + 1 + offset]
          : v[k - 1 + offset] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace, offset);
    }
  }
  return [];
}

function backtrack(a: string[], b: string[], trace: Int32Array[], offset: number): EditOp[] {
  const edits: EditOp[] = [];
  let x = a.length, y = b.length;

  for (let d = trace.length - 1; d >= 0; d--) {
    const vPrev = trace[d];
    const k = x - y;
    if (d === 0) {
      while (x > 0 && y > 0) edits.push({ type: "equal", line: a[--x] }), y--;
      break;
    }
    const prevK =
      k === -d || (k !== d && vPrev[k - 1 + offset] < vPrev[k + 1 + offset]) ? k + 1 : k - 1;
    const prevX = vPrev[prevK + offset];
    const prevY = prevX - prevK;

    while (x > prevX && y > prevY) {
      edits.push({ type: "equal", line: a[--x] });
      y--;
    }
    edits.push(
      x === prevX ? { type: "insert", line: b[--y] } : { type: "delete", line: a[--x] },
    );
  }
  return edits.reverse();
}
```

Two details tend to trip people up here:

1. **Snapshot timing and `d === 0`**: Pushing `v.slice()` at the top of the loop stores round `d - 1` in `trace[d]`. At `d === 0`, there is no prior edit step, only the common prefix snake from `(0, 0)`. Without `if (d === 0)`, the general formula computes `prevY = -1` and emits a phantom operation.
2. **Tie-breaking**: Using strict `<` in `v[k - 1 + offset] < v[k + 1 + offset]` chooses `k - 1` (deletion) whenever a deletion and an insertion reach the same `x`. That keeps `-` lines grouped before `+` lines inside each hunk.

Full snapshots use `O((N + M)D)` space. Production implementations (including the second half of Myers' paper) use bidirectional search and divide-and-conquer to keep space at `O(N + M)`, though snapshots are much clearer when learning the mechanics.

## When Minimal Diff Backfires: Curly Braces, Patience, and Histogram

Once the code above passed basic tests, I ran it on a small C snippet and immediately hit the classic flaw of minimal edit scripts. Suppose the old file is:

```c
void func1() {
  a();
}
```

Now change `a();` to `b();` in `func1`, and append `func2` below it:

```c
void func1() {
  b();
}

void func2() {
  a();
}
```

The actual output from `myersDiff` is:

```diff
  void func1() {
+   b();
+ }
+ 
+ void func2() {
    a();
  }
```

It split `func1` open and matched the old `a();` and `}` to the end of `func2`. The algorithm isn't broken: the intuitive diff takes 1 deletion and 5 insertions (6 edits), while this split-function diff only takes 4 insertions (`D = 4`).

The issue is that **lines of code carry uneven structural weight**. High-frequency lines like `}`, `{`, and `return;` carry no structural identity, so Myers happily uses a stray `}` as a bridge between two unrelated functions.

To fix diffs that are mathematically minimal yet unreadable, Bram Cohen designed **Patience Diff**, and Git later evolved it into **Histogram Diff**:

1. Patience Diff finds lines that appear **exactly once** in both files (like `void func1() {`, ignoring common `}` braces), computes their Longest Increasing Subsequence as structural anchors, and runs Myers inside each gap.
2. Histogram Diff relaxes the uniqueness rule by counting line frequencies and picking the **lowest-frequency common lines** as anchors, so it doesn't fall back to plain Myers when no unique lines exist.

Both algorithms still rely on Myers Diff under the hood: they add an anchor-splitting pass up front to break the file into smaller chunks, then run `V[k]` contours and diagonal snakes inside each gap.

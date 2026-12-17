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

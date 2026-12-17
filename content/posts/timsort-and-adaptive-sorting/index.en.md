---
id: "post-timsort"
type: "post"
slug: "timsort-and-adaptive-sorting"
locale: "en"
title: "Timsort and Adaptive Sorting: Real-World Data Is Rarely Random"
summary: "Why sorting benchmarks built on Math.random() lie, and how Timsort exploits natural runs, minrun bit-twiddling, binary insertion sort, galloping mode, and merge stack invariants (including the infamous 2015 stack overflow bug) to dominate real-world workloads."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Algorithms"
  - "Sorting"
  - "Engineering"
createdAt: "2026-05-30T09:15:00.000Z"
updatedAt: "2026-05-30T09:15:00.000Z"
publishedAt: "2026-05-30T09:15:00.000Z"
---

A few years ago, while tracking down a UI lag issue in an admin dashboard, I ran into a puzzle. A 20,000-row order table took nearly 80 milliseconds to sort whenever someone clicked the "Created At" column header. Yet when I generated 20,000 random rows locally to reproduce it, the exact same sort finished in just over 10 milliseconds. When I finally dumped the production array, the reason jumped right off the screen: 95% of the rows were already sorted by timestamp, with a few hundred backfilled records appended at the tail. The legacy codebase had a hand-rolled Lomuto Quicksort that picked the last element as its pivot, turning a nearly sorted array into a textbook $O(n^2)$ meltdown.

That incident forced me to unlearn a lot of textbook benchmarking habits. Most developers test sorting algorithms by writing `Array.from({ length: 1_000_000 }, () => Math.random())`, watching Quicksort beat Mergesort by 30%, and calling it a day.

The problem is that `Math.random()` produces maximum-entropy white noise. Real production data almost never looks like that. Look at the arrays your code actually sorts every day:

- **Merged time-series logs**: You pull monitoring events from 8 Kafka partitions. Each partition is already sorted by timestamp, so concatenating them yields 8 monotonic runs back-to-back.
- **UI table re-sorts**: A user sorts a product grid by price, then clicks "Sort by Rating" or toggles ascending to descending. The array is packed with tied keys, partially preserved order, and reversed segments.
- **Append-heavy buffers**: A local cache holds 10,000 records sorted by ID, and 200 newly synced records get `push`ed onto the end right before a re-sort.

If an algorithm still grinds through all $n \log_2 n$ comparisons on data that is already mostly ordered, it is leaving performance on the table. Worse, hardware branch predictors behave completely differently on random vs. structured data. On `Math.random()`, `cmp(a, b) < 0` flips unpredictably roughly 50% of the time, flushing the CPU pipeline constantly and hiding algorithmic differences behind branch-misprediction noise. On real data with long monotonic runs, branch prediction accuracy climbs above 95%, and algorithms that exploit existing order pull ahead dramatically in wall-clock time.

Algorithms that detect existing order (presortedness) in the input and scale down their work accordingly are called **adaptive sorting** algorithms. In 2002, Tim Peters designed Timsort for Python 2.3, setting the gold standard for practical adaptive sorting. Over the next two decades, it took over Java (`Arrays.sort` for objects since JDK 7), V8 (`Array.prototype.sort` since Chrome 70 and Node.js 12), Swift, and Android.

V8's 2018 migration is a great example of why this matters. Before Chrome 70, V8 used a C++ Quicksort/InsertionSort hybrid for `Array.prototype.sort`. It was unstable on arrays longer than 10 elements and completely oblivious to pre-existing runs. Rewriting it in Torque as Timsort fixed a decade of cross-browser stability headaches and slashed latency on the exact kind of partially sorted arrays frontend apps manipulate constantly.

Let's skip the Big-O cheat sheets and walk through Timsort's core engineering decisions, see how it extracts speed from real-world structure, and examine a subtle bug that hid in plain sight for thirteen years.

---

## 1. Natural Runs and the Stability Trap

Scan any array from left to right and you can partition it into contiguous, monotonic slices. Timsort calls these **natural runs**.

Take the array `[12, 18, 25, 9, 6, 3, 14, 20]`. At a glance, it breaks into three runs:

```text
[12, 18, 25]    [9, 6, 3]    [14, 20]
  ascending     descending   ascending
```

The middle slice `[9, 6, 3]` is descending, but a simple in-place two-pointer swap (`reverseRange`) flips it into `[3, 6, 9]` in $O(k)$ swaps with zero extra comparisons.

Sounds straightforward, right? Here is Timsort's first subtle trap: **the conditions for ascending and descending runs cannot be symmetric.**

Specifically, Timsort defines:
- An ascending run allows equal elements: `a[hi] >= a[lo]` (non-strictly increasing).
- A descending run must be **strictly decreasing**: `a[hi] < a[lo]` (no equality allowed).

Why kick equal elements out of descending runs? **Stability.**

Suppose we are sorting objects by `score`, and the array starts with:

```text
[ { score: 5, id: "A" }, { score: 5, id: "B" }, { score: 3, id: "C" } ]
```

If descending runs allowed `<=`, the scanner would see `5 <= 5` and `3 <= 5`, group all three items into one descending run `[5(A), 5(B), 3(C)]`, and reverse it in place into:

```text
[ { score: 3, id: "C" }, { score: 5, id: "B" }, { score: 5, id: "A" } ]
```

`5(B)` just jumped ahead of `5(A)`. For multi-column database sorts or UI table re-sorts, breaking stability is a silent data corruption bug.

By requiring strict `<` for descending runs, the scanner sees `5(B) >= 5(A)` on the very first pair, classifies it as an ascending run `[5(A), 5(B)]`, and stops before `3(C)`. No equal elements ever get reversed.

In dynamic languages or generic comparators, invoking `cmp(a, b)` is often far more expensive than swapping two pointers. CPython even goes a step further in `listobject.c`: it sniffs homogeneous lists of `int`, `float`, or Latin-1 strings and swaps in specialized comparators like `unsafe_long_compare` to bypass Python frame overhead. V8 faces a different runtime quirk: JavaScript allows user comparators to mutate the array mid-sort, so V8 snapshots the array into a temporary `FixedArray` before running Timsort and writes the result back afterward.

With `countRunAndMakeAscending`, a single linear pass disposes of both already-sorted and completely-reversed inputs in $O(n)$ time with zero merges. Information-theoretically, if an array of length $n$ consists of $m$ natural runs of lengths $r_1, \dots, r_m$, the comparison lower bound drops from $\Omega(n \log n)$ to the run-entropy bound:

$$\Omega\left(n + \sum_{i=1}^{m} r_i \log \frac{n}{r_i}\right)$$

Plug in our 8 Kafka partitions of 125,000 events each ($n = 1{,}000{,}000$, $m = 8$). The theoretical lower bound is roughly $10^6 + 10^6 \log_2 8 = 4 \times 10^6$ comparisons. Plain Quicksort, oblivious to those 8 runs, still grinds through roughly $1.39 \, n \ln n \approx 1.9 \times 10^7$ comparisons, doing nearly five times the work.

---

## 2. The `minrun` Bit-Twiddling Trick and Binary Insertion Sort

Natural runs are great until you hit genuinely random data, where the average run length drops to about 2. Merging 50,000 runs of length 2 on a 100,000-element array would drown you in stack management, function calls, and buffer copies.

To prevent tiny runs, Timsort enforces a minimum run length **`minrun`**. Whenever `countRunAndMakeAscending` finds a run shorter than `minrun`, it extends the run up to `min(minrun, remaining)` by folding in the elements immediately following it using insertion sort.

This raises two design questions: how should `minrun` be chosen, and why binary insertion sort?

### Why `minrun` Lands in `[32, 64]`

People often memorize "`minrun` is between 32 and 64" without asking why it isn't just hardcoded to 32 or 64.

Imagine $N = 1000$. If you hardcode `minrun = 64`, worst-case random data yields $\lceil 1000 / 64 \rceil = 16$ runs. Now bump $N$ to $1025$: with `minrun = 64`, you suddenly get $\lceil 1025 / 64 \rceil = 17$ runs.

The difference between 16 and 17 runs matters. Sixteen equal-sized runs form a perfectly balanced 4-level binary merge tree where every merge pairs two equal halves. Seventeen runs leave one tiny orphan run of length 1 at the end; after the first 16 runs merge into 1,024 elements, you have to run one more nearly full-array merge just to fold in that last 1 element.

Tim Peters' goal was simple: **pick `minrun` in `[32, 64]` so that $N / \text{minrun}$ is an exact power of 2, or just slightly less than a power of 2 (never slightly more).**

Here is the classic bit-shifting loop (using CPython's `MIN_MERGE = 64`; Java's `Arrays.sort` uses `32`):

```ts
function minRunLength(n: number): number {
  let r = 0; // becomes 1 if any 1-bit is shifted off
  while (n >= 64) {
    r |= n & 1;
    n >>= 1;
  }
  return n + r;
}
```

Let's test a few values by hand:
- $N = 64$: skips the loop, returns `64`. $64 / 64 = 1 = 2^0$.
- $N = 1000$ (`1111101000` in binary): shifts right 4 times down to `62` (`111110`). The shifted-off bits (`1000`) are non-zero, so `r = 1`. Returns `62 + 1 = 63`. Check: $\lceil 1000 / 63 \rceil = 16 = 2^4$, neatly dodging `1000 / 62 = 16.12 -> 17`.
- $N = 1024$: shifts right 5 times to `32`, all shifted bits are `0`, returns `32`. $1024 / 32 = 32 = 2^5$.
- $N = 1025$: shifts right 5 times to `32`, lowest bit was `1`, so `r = 1`, returns `33`. Check: $\lceil 1025 / 33 \rceil = 32 = 2^5$.

Landing in `[32, 64]` hits the sweet spot between merge-tree depth and insertion-sort shift cost.

### Binary Insertion Sort and L1 Cache Math

To extend short runs up to `minrun`, Timsort uses **binary insertion sort**.

Standard insertion sort takes $i/2$ comparisons on average to place element $i$. Binary insertion sort uses binary search to find the insertion slot in $\lceil \log_2(i+1) \rceil$ comparisons (at most 6 comparisons when `minrun = 64`), while still shifting elements right in $O(k^2)$ moves.

Why trade $O(k \log k)$ comparisons for $O(k^2)$ array shifts? Do the hardware math. On a 64-bit machine, 64 object references take $64 \times 8 = 512$ bytes. A modern x86/ARM CPU has a 32 KB or 48 KB L1 data cache with 64-byte cache lines, meaning the entire run sits inside just **8 contiguous cache lines**. Shifting 32 pointers inside L1 takes a few nanoseconds with hardware prefetching and SIMD. Meanwhile, a single comparator call (`__lt__` in Python, a JS callback crossing V8's boundary, or a virtual method in Java) can easily cost 20 to 50 nanoseconds, and far more if it compares strings or nested properties.

Trading cheap L1 memory moves for expensive comparator invocations is a clear win. Also note a nice shortcut: the first `runLen` elements are already sorted, so `binaryInsertionSort` starts its outer loop at `start = lo + runLen` and never touches the already-ordered prefix.

---

## 3. Merge Stack Invariants and the 2015 Bug

Timsort does not wait until the entire array is chopped into runs before merging. Merging on the fly keeps recently touched runs hot in L1/L2 cache and lets the algorithm balance merge sizes.

It maintains a stack `runs` of pending runs. Every time a new run is pushed, Timsort tries to merge adjacent runs near the top of the stack. To keep pending runs roughly balanced and bound the stack height, Tim Peters defined two invariants for the top three runs $A, B, C$ (from bottom to top, where $C$ is the newly pushed top):

1. $|A| > |B| + |C|$
2. $|B| > |C|$

Whenever either invariant fails, Timsort merges $B$ with whichever of $A$ or $C$ is smaller (you can only merge adjacent runs, never $A$ and $C$ directly).

Why these two inequalities? Because if every layer on the stack satisfies them, the minimum possible run lengths from top to bottom grow as:

$$1, \; 2, \; 4, \; 7, \; 12, \; 20, \; 33, \; 54, \dots$$

Each term is $F_{k+2} - 1$, growing exponentially with base $\varphi \approx 1.618$. Since $F_{87} - 1 \approx 6.79 \times 10^{17} < 2^{64} < F_{88} - 1$, even sorting $2^{64}$ elements can never push the stack past 85 entries. Timsort therefore pre-allocates a tiny fixed stack (40 slots for 32-bit sizes in OpenJDK, 49 in Android, 85 for 64-bit) with zero dynamic resizing.

This worked smoothly in production for thirteen years, until **2015**.

### The Stack Overflow Bug Found by Formal Verification

In 2015, Stijn de Gouw, Jurriaan Rot, Frank S. de Boer, and colleagues were formally verifying OpenJDK's `TimSort.java` with the KeY theorem prover. They hit a wall: KeY refused to prove that `mergeCollapse` restored the stack invariant across the entire stack, warning of a potential out-of-bounds array write.

At first, people wondered if the prover was just being overly conservative. Then the researchers constructed an adversarial array of tens of millions of integers with carefully crafted run lengths and triggered `ArrayIndexOutOfBoundsException` in Java 7/8 and segfaults in Python 2.7.

Here is the pre-2015 `mergeCollapse` logic:

```ts
// Pre-2015 buggy logic
while (stackSize > 1) {
  let n = stackSize - 2; // points to B
  if (n > 0 && runLen[n - 1] <= runLen[n] + runLen[n + 1]) {
    // Violates A > B + C
    if (runLen[n - 1] < runLen[n + 1]) n--; // If A < C, merge A and B
    mergeAt(n);
  } else if (runLen[n] <= runLen[n + 1]) {
    // Violates B > C: merge B and C
    mergeAt(n);
  } else {
    break;
  }
}
```

The loop only inspects the top **three** runs (`n-1`, `n`, `n+1`). Tim Peters assumed that if the stack was valid before the push, fixing the top three runs would preserve the invariant all the way down.

**The culprit was `if (runLen[n - 1] < runLen[n + 1]) n--`.**

Let's trace a concrete 6-run counterexample by hand. Suppose the stack (bottom to top) holds 5 runs:

```text
[ 185,  135,  45,  30,  10 ]
```

Check every invariant:
- `185 > 135 + 45` (`185 > 180`, valid)
- `135 > 45 + 30` (`135 > 75`, valid)
- `45 > 30 + 10` (`45 > 40`, valid)
- `30 > 10` (valid)

Now push a new run of length `46`:

```text
[ 185,  135,  45,  30,  10,  46 ]
```

Step through the `while` loop:
1. Top 3 are `30, 10, 46`. `30 <= 10 + 46` and `30 < 46`, so `30` and `10` merge into `40`. Stack: `[ 185, 135, 45, 40, 46 ]`.
2. Next iteration, top 3 are `45, 40, 46`. `45 <= 40 + 46`, and notice `A = 45 < C = 46`! That triggers `n--`, merging `45` and `40` into `85`. Stack: `[ 185, 135, 85, 46 ]`.
3. Next iteration, top 3 are `135, 85, 46`:
   - `135 > 85 + 46` (`135 > 131`, **passes!**)
   - `85 > 46` (**passes!**)
   - The `while` loop hits `break` and exits!

Now look one slot deeper at `[ 185, 135, 85 ]`:

$$185 \le 135 + 85 = 220$$

**The invariant broke right under the loop's nose.**

Because `85` replaced `45` in the `n` slot, `135` was barely large enough to absorb `85 + 46` and halt the loop, shielding `185` from ever being re-checked against `135 + 85`. Repeating this pattern breaks the Fibonacci lower bound and overflows the fixed-size stack.

### The Fix

Since merging `A` and `B` can inflate the third-from-top element, we simply include the fourth-from-top element (`n - 2`) in the check:

```ts
while (stackSize > 1) {
  let n = stackSize - 2;
  if (
    (n > 0 && runLen[n - 1] <= runLen[n] + runLen[n + 1]) ||
    (n > 1 && runLen[n - 2] <= runLen[n - 1] + runLen[n])
  ) {
    if (runLen[n - 1] < runLen[n + 1]) n--;
    mergeAt(n);
  } else if (runLen[n] <= runLen[n + 1]) {
    mergeAt(n);
  } else {
    break;
  }
}
```

OpenJDK, CPython, and V8 all patched this check shortly after the 2015 disclosure. It remains one of the best war stories for formal methods in everyday systems code: a subtle 4-element loop invariant bug that survived 13 years of billions of daily executions.

---

## 4. Galloping Mode and Adaptive Thresholds

Now we need to merge two adjacent sorted runs, `run1` and `run2`.

First, Timsort trims both ends and halves the temporary memory footprint:
1. Run `gallopRight` on `run1` to find where `run2[0]` belongs. Every element at the start of `run1` smaller than or equal to `run2[0]` is already in its final spot, so skip them completely.
2. Run `gallopLeft` on `run2` to find where `run1[len1 - 1]` belongs. Every element at the tail of `run2` strictly greater than `run1`'s maximum is also already in place, so skip them too.
3. Compare the remaining lengths `len1` and `len2`. Copy whichever run is **shorter** into a temporary buffer `tmp`: if `len1 <= len2`, merge left-to-right (`mergeLo`); if `len1 > len2`, copy `run2` and merge right-to-left (`mergeHi`).

This caps auxiliary memory at $\lfloor N / 2 \rfloor$. Even better, if `run1` and `run2` don't overlap at all, `gallopRight` returns `len1`, `len1` drops to `0`, and `mergeAt` returns immediately with **zero heap allocation and zero copies**. Merging two 10,000-element non-overlapping runs takes roughly $2 \log_2(10000) \approx 27$ comparisons instead of 10,000 comparisons and 20,000 writes.

Next comes **Galloping Mode**. Suppose `run1` contains blocks of 500 elements that are all smaller than the next element in `run2`. Standard two-way merging compares one element at a time, wasting 500 comparator calls. Instead, Timsort counts consecutive wins (`count1` or `count2`). Once either side wins `minGallop` times in a row (initially `MIN_GALLOP = 7`), Timsort switches to galloping:

```text
Standard two-way merge:
run1: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ..., 500, 999]
run2: [600, ...]
      ^ 7 consecutive wins (MIN_GALLOP = 7) trigger Gallop!

Exponential search:
Offsets 1 -> 3 -> 7 -> 15 -> 31 -> 63 -> 127 -> 255 -> 511 (stops: a[511]=999 > 600)
Binary search in [255, 511] -> ~15 comparisons total to locate 500 and bulk-copy!
```

Galloping works in two phases:
1. **Exponential search**: Jump forward by offsets `1, 3, 7, 15, ...` ($2^k - 1$) until overshooting the target key, bracketing the target in `(lastOfs, ofs]`. This takes $O(\log p)$ comparisons where $p$ is the actual distance to the target, rather than $\log N$ over the entire run.
2. **Binary search**: Narrow `(lastOfs, ofs]` down to the exact insertion index, then bulk-copy the entire winning slice in one tight loop (or `memcpy` / `System.arraycopy`).

### Why `minGallop` Adapts Dynamically

On interleaved random data, exponential + binary search costs more comparisons per step than a plain linear merge. To avoid hurting random inputs, `minGallop` adjusts itself at runtime:
- Every iteration that stays in galloping mode (meaning at least one side bulk-copied $\ge 7$ elements) decrements `minGallop--` (down to a floor of `1`), making subsequent merges enter galloping mode almost immediately.
- As soon as both sides copy fewer than `MIN_GALLOP` elements, Timsort exits galloping mode and penalizes `minGallop` (`minGallop += 2`), raising the bar on random data until galloping is effectively turned off.

Two small details in the code are worth calling out:
- **The `hint` parameter**: In `mergeAt`, `gallopRight` starts at `hint = 0` and `gallopLeft` starts at `hint = len2 - 1`. Real-world adjacent runs often overlap only near their boundary; starting from the boundary means exponential search brackets a 10-element overlap in 3 steps instead of $\log_2 N$.
- **`mergeLo` vs. `mergeHi` direction**: Copying `run1` to `tmp` and writing left-to-right from `base1` is safe because the write cursor `dest` never overtakes the read cursor `cursor2` in `run2`. When `run2` is shorter, copying `run2` to `tmp` requires writing **right-to-left** (`mergeHi`) so `dest` never overwrites unread elements in `run1`.
- **`gallopLeft` vs. `gallopRight` for stability**: `gallopLeft` stops *before* equal elements; `gallopRight` skips *past* equal elements. In `mergeLo`, `tmp` holds the earlier run and `a` holds the later run, so ties must favor `tmp`. Searching `tmp` for `a[cursor2]` uses `gallopRight` (draining all ties from `tmp` first), while searching `a` for `tmp[cursor1]` uses `gallopLeft` (stopping before any ties in `a`).

---

## 5. Working TypeScript Implementation

Here is a complete, runnable TypeScript implementation covering `minRunLength`, `countRunAndMakeAscending`, `binaryInsertionSort`, the 2015-fixed `mergeCollapse`, `gallopLeft` / `gallopRight`, and both `mergeLo` and `mergeHi` with adaptive galloping.

```ts
export type Comparator<T> = (a: T, b: T) => number;

const MIN_MERGE = 64;
const MIN_GALLOP = 7;

interface Run {
  base: number;
  len: number;
}

function minRunLength(n: number): number {
  let r = 0;
  while (n >= MIN_MERGE) {
    r |= n & 1;
    n >>= 1;
  }
  return n + r;
}

function reverseRange<T>(a: T[], lo: number, hi: number): void {
  hi--;
  while (lo < hi) {
    const t = a[lo];
    a[lo++] = a[hi];
    a[hi--] = t;
  }
}

/**
 * Finds the natural run starting at lo, reversing it if strictly descending.
 */
function countRunAndMakeAscending<T>(
  a: T[],
  lo: number,
  hi: number,
  cmp: Comparator<T>
): number {
  let runHi = lo + 1;
  if (runHi === hi) return 1;

  if (cmp(a[runHi++], a[lo]) < 0) {
    // Strictly descending: never use <= or equal elements will be reordered
    while (runHi < hi && cmp(a[runHi], a[runHi - 1]) < 0) {
      runHi++;
    }
    reverseRange(a, lo, runHi);
  } else {
    // Non-strictly ascending
    while (runHi < hi && cmp(a[runHi], a[runHi - 1]) >= 0) {
      runHi++;
    }
  }
  return runHi - lo;
}

/**
 * Binary insertion sort: assumes [lo, start) is already sorted.
 */
function binaryInsertionSort<T>(
  a: T[],
  lo: number,
  hi: number,
  start: number,
  cmp: Comparator<T>
): void {
  if (start === lo) start++;
  for (; start < hi; start++) {
    const pivot = a[start];
    let left = lo;
    let right = start;

    while (left < right) {
      const mid = (left + right) >>> 1;
      if (cmp(pivot, a[mid]) < 0) {
        right = mid;
      } else {
        left = mid + 1;
      }
    }

    const n = start - left;
    if (n === 2) {
      a[left + 2] = a[left + 1];
      a[left + 1] = a[left];
    } else if (n === 1) {
      a[left + 1] = a[left];
    } else {
      for (let i = start; i > left; i--) {
        a[i] = a[i - 1];
      }
    }
    a[left] = pivot;
  }
}

/**
 * Finds the first index where key <= a[base + idx] (stops to the left of ties).
 */
function gallopLeft<T>(
  key: T,
  a: T[],
  base: number,
  len: number,
  hint: number,
  cmp: Comparator<T>
): number {
  let lastOfs = 0;
  let ofs = 1;
  if (cmp(key, a[base + hint]) > 0) {
    const maxOfs = len - hint;
    while (ofs < maxOfs && cmp(key, a[base + hint + ofs]) > 0) {
      lastOfs = ofs;
      ofs = (ofs << 1) + 1;
      if (ofs <= 0) ofs = maxOfs;
    }
    if (ofs > maxOfs) ofs = maxOfs;
    lastOfs += hint;
    ofs += hint;
  } else {
    const maxOfs = hint + 1;
    while (ofs < maxOfs && cmp(key, a[base + hint - ofs]) <= 0) {
      lastOfs = ofs;
      ofs = (ofs << 1) + 1;
      if (ofs <= 0) ofs = maxOfs;
    }
    if (ofs > maxOfs) ofs = maxOfs;
    const tmp = lastOfs;
    lastOfs = hint - ofs;
    ofs = hint - tmp;
  }

  lastOfs++;
  while (lastOfs < ofs) {
    const m = lastOfs + ((ofs - lastOfs) >>> 1);
    if (cmp(key, a[base + m]) > 0) {
      lastOfs = m + 1;
    } else {
      ofs = m;
    }
  }
  return ofs;
}

/**
 * Finds the first index where key < a[base + idx] (skips past ties).
 */
function gallopRight<T>(
  key: T,
  a: T[],
  base: number,
  len: number,
  hint: number,
  cmp: Comparator<T>
): number {
  let ofs = 1;
  let lastOfs = 0;
  if (cmp(key, a[base + hint]) < 0) {
    const maxOfs = hint + 1;
    while (ofs < maxOfs && cmp(key, a[base + hint - ofs]) < 0) {
      lastOfs = ofs;
      ofs = (ofs << 1) + 1;
      if (ofs <= 0) ofs = maxOfs;
    }
    if (ofs > maxOfs) ofs = maxOfs;
    const tmp = lastOfs;
    lastOfs = hint - ofs;
    ofs = hint - tmp;
  } else {
    const maxOfs = len - hint;
    while (ofs < maxOfs && cmp(key, a[base + hint + ofs]) >= 0) {
      lastOfs = ofs;
      ofs = (ofs << 1) + 1;
      if (ofs <= 0) ofs = maxOfs;
    }
    if (ofs > maxOfs) ofs = maxOfs;
    lastOfs += hint;
    ofs += hint;
  }

  lastOfs++;
  while (lastOfs < ofs) {
    const m = lastOfs + ((ofs - lastOfs) >>> 1);
    if (cmp(key, a[base + m]) < 0) {
      ofs = m;
    } else {
      lastOfs = m + 1;
    }
  }
  return ofs;
}

class TimSorter<T> {
  private readonly a: T[];
  private readonly cmp: Comparator<T>;
  private readonly runs: Run[] = [];
  private tmp: T[] = [];
  private minGallop = MIN_GALLOP;

  constructor(a: T[], cmp: Comparator<T>) {
    this.a = a;
    this.cmp = cmp;
  }

  sort(): T[] {
    const a = this.a;
    let nRemaining = a.length;
    if (nRemaining < 2) return a;

    if (nRemaining < MIN_MERGE) {
      const initRunLen = countRunAndMakeAscending(a, 0, nRemaining, this.cmp);
      binaryInsertionSort(a, 0, nRemaining, initRunLen, this.cmp);
      return a;
    }

    const minRun = minRunLength(nRemaining);
    let lo = 0;

    do {
      let runLen = countRunAndMakeAscending(a, lo, a.length, this.cmp);
      if (runLen < minRun) {
        const force = nRemaining <= minRun ? nRemaining : minRun;
        binaryInsertionSort(a, lo, lo + force, lo + runLen, this.cmp);
        runLen = force;
      }
      this.runs.push({ base: lo, len: runLen });
      this.mergeCollapse();
      lo += runLen;
      nRemaining -= runLen;
    } while (nRemaining !== 0);

    this.mergeForceCollapse();
    return a;
  }

  /**
   * Maintains stack invariants, including the 2015 n-2 fix.
   */
  private mergeCollapse(): void {
    const runs = this.runs;
    while (runs.length > 1) {
      let n = runs.length - 2;
      if (
        (n > 0 && runs[n - 1].len <= runs[n].len + runs[n + 1].len) ||
        (n > 1 && runs[n - 2].len <= runs[n - 1].len + runs[n].len)
      ) {
        if (runs[n - 1].len < runs[n + 1].len) n--;
      } else if (runs[n].len > runs[n + 1].len) {
        break;
      }
      this.mergeAt(n);
    }
  }

  private mergeForceCollapse(): void {
    while (this.runs.length > 1) {
      let n = this.runs.length - 2;
      if (n > 0 && this.runs[n - 1].len < this.runs[n + 1].len) {
        n--;
      }
      this.mergeAt(n);
    }
  }

  private mergeAt(i: number): void {
    const runs = this.runs;
    let base1 = runs[i].base;
    let len1 = runs[i].len;
    const base2 = runs[i + 1].base;
    let len2 = runs[i + 1].len;

    runs[i] = { base: base1, len: len1 + len2 };
    if (i === runs.length - 3) {
      runs[i + 1] = runs[i + 2];
    }
    runs.pop();

    // Trim prefix of run1 already <= run2[0]
    const k = gallopRight(this.a[base2], this.a, base1, len1, 0, this.cmp);
    base1 += k;
    len1 -= k;
    if (len1 === 0) return;

    // Trim suffix of run2 already >= run1[len1 - 1]
    len2 = gallopLeft(
      this.a[base1 + len1 - 1],
      this.a,
      base2,
      len2,
      len2 - 1,
      this.cmp
    );
    if (len2 === 0) return;

    if (len1 <= len2) {
      this.mergeLo(base1, len1, base2, len2);
    } else {
      this.mergeHi(base1, len1, base2, len2);
    }
  }

  private copyRange(src: T[], srcPos: number, dst: T[], dstPos: number, len: number): void {
    for (let i = 0; i < len; i++) {
      dst[dstPos + i] = src[srcPos + i];
    }
  }

  private mergeLo(base1: number, len1: number, base2: number, len2: number): void {
    const a = this.a;
    const cmp = this.cmp;
    const tmp = this.tmp;
    this.copyRange(a, base1, tmp, 0, len1);

    let cursor1 = 0;
    let cursor2 = base2;
    let dest = base1;

    a[dest++] = a[cursor2++];
    if (--len2 === 0) {
      this.copyRange(tmp, cursor1, a, dest, len1);
      return;
    }
    if (len1 === 1) {
      this.copyRange(a, cursor2, a, dest, len2);
      a[dest + len2] = tmp[cursor1];
      return;
    }

    let minGallop = this.minGallop;

    outer: while (true) {
      let count1 = 0;
      let count2 = 0;

      do {
        if (cmp(a[cursor2], tmp[cursor1]) < 0) {
          a[dest++] = a[cursor2++];
          count2++;
          count1 = 0;
          if (--len2 === 0) break outer;
        } else {
          a[dest++] = tmp[cursor1++];
          count1++;
          count2 = 0;
          if (--len1 === 1) break outer;
        }
      } while ((count1 | count2) < minGallop);

      do {
        count1 = gallopRight(a[cursor2], tmp, cursor1, len1, 0, cmp);
        if (count1 !== 0) {
          this.copyRange(tmp, cursor1, a, dest, count1);
          dest += count1;
          cursor1 += count1;
          len1 -= count1;
          if (len1 <= 1) break outer;
        }
        a[dest++] = a[cursor2++];
        if (--len2 === 0) break outer;

        count2 = gallopLeft(tmp[cursor1], a, cursor2, len2, 0, cmp);
        if (count2 !== 0) {
          this.copyRange(a, cursor2, a, dest, count2);
          dest += count2;
          cursor2 += count2;
          len2 -= count2;
          if (len2 === 0) break outer;
        }
        a[dest++] = tmp[cursor1++];
        if (--len1 === 1) break outer;

        minGallop--;
      } while (count1 >= MIN_GALLOP || count2 >= MIN_GALLOP);

      if (minGallop < 0) minGallop = 0;
      minGallop += 2;
    }

    this.minGallop = minGallop < 1 ? 1 : minGallop;

    if (len1 === 1) {
      this.copyRange(a, cursor2, a, dest, len2);
      a[dest + len2] = tmp[cursor1];
    } else if (len1 === 0) {
      throw new Error("Comparison method violates its general contract!");
    } else {
      this.copyRange(tmp, cursor1, a, dest, len1);
    }
  }

  private mergeHi(base1: number, len1: number, base2: number, len2: number): void {
    const a = this.a;
    const cmp = this.cmp;
    const tmp = this.tmp;
    this.copyRange(a, base2, tmp, 0, len2);

    let cursor1 = base1 + len1 - 1;
    let cursor2 = len2 - 1;
    let dest = base2 + len2 - 1;

    a[dest--] = a[cursor1--];
    if (--len1 === 0) {
      this.copyRange(tmp, 0, a, dest - (len2 - 1), len2);
      return;
    }
    if (len2 === 1) {
      dest -= len1;
      cursor1 -= len1;
      for (let i = len1; i > 0; i--) {
        a[dest + i] = a[cursor1 + i];
      }
      a[dest] = tmp[cursor2];
      return;
    }

    let minGallop = this.minGallop;

    outer: while (true) {
      let count1 = 0;
      let count2 = 0;

      do {
        if (cmp(tmp[cursor2], a[cursor1]) < 0) {
          a[dest--] = a[cursor1--];
          count1++;
          count2 = 0;
          if (--len1 === 0) break outer;
        } else {
          a[dest--] = tmp[cursor2--];
          count2++;
          count1 = 0;
          if (--len2 === 1) break outer;
        }
      } while ((count1 | count2) < minGallop);

      do {
        count1 = len1 - gallopRight(tmp[cursor2], a, base1, len1, len1 - 1, cmp);
        if (count1 !== 0) {
          dest -= count1;
          cursor1 -= count1;
          len1 -= count1;
          for (let i = count1; i > 0; i--) {
            a[dest + i] = a[cursor1 + i];
          }
          if (len1 === 0) break outer;
        }
        a[dest--] = tmp[cursor2--];
        if (--len2 === 1) break outer;

        count2 = len2 - gallopLeft(a[cursor1], tmp, 0, len2, len2 - 1, cmp);
        if (count2 !== 0) {
          dest -= count2;
          cursor2 -= count2;
          len2 -= count2;
          this.copyRange(tmp, cursor2 + 1, a, dest + 1, count2);
          if (len2 <= 1) break outer;
        }
        a[dest--] = a[cursor1--];
        if (--len1 === 0) break outer;

        minGallop--;
      } while (count1 >= MIN_GALLOP || count2 >= MIN_GALLOP);

      if (minGallop < 0) minGallop = 0;
      minGallop += 2;
    }

    this.minGallop = minGallop < 1 ? 1 : minGallop;

    if (len2 === 1) {
      dest -= len1;
      cursor1 -= len1;
      for (let i = len1; i > 0; i--) {
        a[dest + i] = a[cursor1 + i];
      }
      a[dest] = tmp[cursor2];
    } else if (len2 === 0) {
      throw new Error("Comparison method violates its general contract!");
    } else {
      this.copyRange(tmp, 0, a, dest - (len2 - 1), len2);
    }
  }
}

export function timsort<T>(arr: T[], cmp: Comparator<T>): T[] {
  return new TimSorter(arr, cmp).sort();
}
```

### Three Subtle Production Details

Before shipping code like this, three practical details are worth keeping in mind:

1. **Strict Weak Ordering is non-negotiable.** Broken comparators like `(a, b) => a.score > b.score ? 1 : -1` (missing `0` on equality), floats containing `NaN`, or `arr.sort(() => Math.random() - 0.5)` break transitivity and irreflexivity. A naive mergesort might silently return garbage; Timsort relies on monotonicity invariants inside `gallop` and `mergeLo`, so a broken comparator trips `Comparison method violates its general contract!`.
2. **Lazy allocation and reuse of `tmp`.** Initializing `tmp` lazily means already-sorted or strictly-reversed inputs (1 run total) allocate **0 bytes** of scratch space. In C/Java/Rust implementations, `tmp` grows only as needed up to $\lfloor N/2 \rfloor$ and is reused across merges to avoid GC churn.
3. **Benchmark with real snapshots.** If you ever evaluate sorting performance, measure both comparator call counts and wall-clock time on real production snapshots rather than random arrays alone.

---

## 6. Beyond Timsort: Powersort and pdqsort

Timsort dominated for two decades, but standard libraries haven't stood still. Modern runtimes have branched in two directions: **Powersort** for stable sorting and **pdqsort** for unstable sorting.

### Powersort: Replacing Heuristic Stack Invariants with Optimal Merge Trees

In 2018, J. Ian Munro and Sebastian Wild introduced **Powersort**. In 2022, CPython 3.11 replaced Timsort's merge policy with Powersort (PyPy followed, and Rust's newer `driftsort` builds on similar ideas).

Why replace Tim Peters' stack invariants? Because $A > B + C$ and $B > C$ are still local heuristics. They bound the stack height to $O(\log N)$, but they don't guarantee an optimal global merge tree, and they carry the 2015-style 4-element invariant headache.

Powersort borrows a classic result from nearly-optimal binary search trees. Given total array length $N$ and two adjacent runs covering $[s_1, e_1)$ and $[s_2, e_2)$ (where $e_1 = s_2$), compute their normalized midpoints:

$$m_1 = \frac{s_1 + e_1}{2N}, \qquad m_2 = \frac{s_2 + e_2}{2N}$$

Written as binary fractions, the **first bit position after the binary point where $m_1$ and $m_2$ differ** gives the exact depth of their lowest common ancestor in an ideal balanced merge tree, called the `node_power`. Using integer arithmetic and a CPU `clz` (count leading zeros) instruction, `node_power` is computed in $O(1)$ time without touching floating-point math.

Take a quick example with $N = 100$ and three runs of lengths `40, 20, 40`:
- Run 1's midpoint is $20/100 = 0.20_{10} = 0.0011\dots_2$; Run 2's midpoint is $50/100 = 0.50_{10} = 0.1000\dots_2$. They differ at bit 1, so boundary `power = 1`.
- Run 2's midpoint is $0.50$; Run 3's midpoint is $80/100 = 0.80_{10} = 0.1100\dots_2$. They share bit 1 (`1`) and differ at bit 2, so boundary `power = 2`.

Powersort's only stack rule is: **keep boundary powers strictly increasing on the stack.** Before pushing a new run, pop and merge whenever the top boundary's `power` is $\ge$ the new boundary's `power`. Here `1 < 2`, so nothing merges yet; at the end, the stack unwinds from the top, merging `(20, 40)` into `60` before merging `(40, 60)` into `100` (160 element moves total). This caps stack depth at $\lfloor \log_2 N \rfloor + 1$, eliminates the 2015 bug class entirely, and trims merge work by ~10% on structured Python benchmarks.

### pdqsort: When You Don't Need Stability

When stability isn't required, allocating up to $N/2$ scratch space is pure overhead. That's where Orson Peters' **pdqsort (Pattern-Defeating Quicksort)** shines, powering Rust's `slice::sort_unstable` and Go 1.19+'s `slices.Sort`.

pdqsort keeps adaptive sensitivity to presortedness while staying $O(\log N)$ in-place:
1. **Introsort backbone**: Quicksort at the core, falling back to Heapsort if unbalanced partitions exceed $\lfloor \log_2 n \rfloor$ (guaranteeing worst-case $O(n \log n)$), and switching to Insertion Sort below ~24 elements.
2. **Optimistic `partial_insertion_sort`**: If a partition step performs zero swaps (hinting the slice may already be nearly sorted), pdqsort runs a budgeted partial insertion sort (up to 8 moves). If it finishes, it returns early in $O(n)$; if it hits the budget, it aborts and resumes Quicksort.
3. **Equal-key grouping and pattern breaking**: If a chosen pivot equals the parent's pivot, pdqsort switches to a partition that groups equal keys to the left and skips them. If a partition is severely skewed (< 1/8 of the slice), it shuffles elements at `len/4`, `len/2`, and `3*len/4` to defeat adversarial inputs.

| Algorithm | Stable | Extra Space | Adaptivity | Real-World Adoption |
| :--- | :--- | :--- | :--- | :--- |
| **Timsort** | Yes | $O(n)$ (up to $n/2$) | Strong (runs + galloping) | Java objects, V8 JS, Python < 3.11 |
| **Powersort** | Yes | $O(n)$ (up to $n/2$) | Optimal merge tree + galloping | CPython 3.11+, PyPy |
| **pdqsort** | No | $O(\log n)$ in-place | Strong (pattern detection + partial insertion) | Rust `sort_unstable`, Go `slices.Sort` |

When benchmarking your own code, test five distributions instead of one: already sorted/reversed, $k$ concatenated sorted runs, 95% sorted + 5% unsorted tail, high-duplicate enums, and pure random white noise.

---

## Wrapping Up

Timsort has anchored mainstream language runtimes for twenty years through a stack of disciplined engineering trade-offs: harvesting natural runs, picking `minrun` to balance binary merge trees, trading cheap L1 cache shifts for expensive comparator calls, galloping past skewed blocks, and adapting thresholds on the fly. Even with the 2015 stack-invariant scare, it remains the gold-standard baseline whenever you need fast, stable sorting on real-world data.

When benchmarking a list or debugging a sorting bottleneck, dumping a real production snapshot tells you far more than `Math.random()` ever will.

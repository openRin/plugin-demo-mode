---
id: "post-roaring-bitmap"
type: "post"
slug: "roaring-bitmap-compressed-sets"
locale: "en"
title: "Roaring Bitmaps: Compressing 100-Million-Integer Sets into Megabytes"
summary: "Why naive 512MB bitmaps and WAH run-length encoding break down on skewed data, how Roaring's 16-bit chunking and 4,096-element threshold fit inside L1 cache, and a working TypeScript implementation."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Data Structures"
  - "Compression"
  - "Databases"
createdAt: "2026-06-07T14:20:00.000Z"
updatedAt: "2026-06-07T14:20:00.000Z"
publishedAt: "2026-06-07T14:20:00.000Z"
---

A few years ago, I helped debug a latency and memory spike in an ad-targeting segmentation service. The core query was straightforward: compute the intersection of user IDs matching "opened the app in the last 7 days," "lives in a tier-1 city," and "purchased baby products." User IDs were auto-incrementing `uint32` integers peaking around 120 million, and the product team maintained over 400 distinct audience tags.

The first version in production used a fixed-length `BitSet` per tag. Even if you cap the bitset at 120 million rather than the full `2^32` range, a single tag consumes `120,000,000 / 8 ≈ 14.3 MB`. If you pre-allocate for the full `uint32` address space, each bitmap eats `512 MB`. Loading 400 tags into RAM burned nearly 6 GB for just one dimension of user attributes. Worse, long-tail tags (like "viewed a niche infant formula SKU in the last 3 days") contained maybe 3,000 users, yet still occupied the same 14.3 MB slab of memory, 99.97% of which was zeros.

The team tried WAH (Word-Aligned Hybrid) compressed bitmaps next. Memory dropped, but point lookups (`contains(x)`) and sparse-dense intersections slowed to a crawl. After switching the storage engine to Roaring Bitmaps, total memory across all 400 tags dropped from 6 GB to under 200 MB, and P99 intersection latency settled into single-digit milliseconds.

This post breaks down how Roaring Bitmaps achieve that balance: why the 16-bit split (`65536` chunks) lines up with CPU cache geometry, why `4,096` is the exact mathematical crossover point, how container-to-container set operations work under the hood, when you should *never* use Roaring, and a minimal working TypeScript implementation you can run right away.

---

## 1. Where Plain Bitmaps and Classic RLE Bitmaps Break Down

Before looking at Roaring's design, it helps to see why its predecessors ran into walls.

### 1.1 The Two Traps of Plain Bitmaps

An uncompressed bitmap is as simple as data structures get: bit `i` is `1` if integer `i` is in the set, `0` otherwise. Its strengths are undeniable:
- Point membership `contains(x)` is a single bit shift and bitwise `AND` ($O(1)$).
- Set intersections (`AND`) and unions (`OR`) saturate memory bandwidth using 64-bit registers or 256-bit AVX2 vector instructions.

The fatal flaw is that memory usage is tied to $\max(S)$, the largest integer in the set, rather than $|S|$, the number of elements. If your set holds just two integers, `{1, 4000000000}`, a plain bitmap still demands `4,000,000,000 / 8 ≈ 476.8 MB` from the allocator. Even with dense, auto-incrementing IDs, any workload with hundreds of sparse segments wastes memory by orders of magnitude.

### 1.2 Why WAH and Concise Choke on Skewed Data

In the 2000s, databases and search engines leaned heavily on Run-Length Encoded (RLE) bitmaps, most notably **WAH** (Word-Aligned Hybrid) and **Concise** (Compressed 'n' Composable Integer Set).

WAH groups bits into 31-bit chunks inside 32-bit words, reserving the most significant bit as a type flag:
- MSB = `0`: a **Literal Word**, storing 31 raw bits verbatim.
- MSB = `1`: a **Fill Word**, where the second bit indicates all-zeros or all-ones, and the remaining 30 bits encode how many consecutive 31-bit blocks repeat.

On tightly clustered runs, WAH compresses aggressively. In real-world analytics workloads, however, it suffers from two painful bottlenecks:

1. **Random `contains(x)` degrades to an $O(N)$ linear scan.** You cannot jump straight to bit `50,000,000` because every preceding word has a variable bit span. You have to decode words sequentially from index zero and accumulate bit counts until you pass the target offset, or bolt on an auxiliary skip index that bloats memory and slows down writes.
2. **Sparse or periodic distributions destroy compression.** Suppose your set contains `{1, 50, 100, 150, ...}`, one million elements spaced 50 apart up to 50 million. A raw `uint32` array takes `4 MB`. In WAH, those 50 million bits split into `1,612,903` 31-bit words. Because there is a `1` bit every 50 positions, almost no all-zero fill words can form. Every word degrades to a 32-bit literal word, expanding the bitmap past `6 MB` (larger than the uncompressed integer list), while branch mispredictions in the RLE decoder tank intersection throughput.

Daniel Lemire and his co-authors proposed Roaring Bitmaps in 2014 with a completely different premise: stop compressing a flat 1D bit stream. Partition the 32-bit space by its high bits first, then pick the right representation for each local bucket.

---

## 2. The Two-Level Split: High 16 Bits + Low 16 Bits

Given any unsigned 32-bit integer `x` (`0` to `4,294,967,295`), Roaring splits it down the middle:
- **High 16 bits (`key = x >>> 16`)**: `0..65535`, serving as the chunk key in a sorted top-level index.
- **Low 16 bits (`low = x & 0xFFFF`)**: `0..65535`, stored inside the container mapped to `key`.

```text
32-bit unsigned integer x:
+-----------------------+-----------------------+
|   High 16 bits (key)  |   Low 16 bits (val)   |
|     x >>> 16          |     x & 0xFFFF        |
+-----------------------+-----------------------+
           |                         |
           v                         v
  Sorted key array          Container (0..65535)
  [k0, k1, k2, ...]         - ArrayContainer   (<= 4096 items)
                            - BitmapContainer  (> 4096 items)
                            - RunContainer     (contiguous runs)
```

The top-level index is just a sorted `uint16` array of active keys paired with a parallel array of container pointers. Because there are at most 65,536 possible high keys, even if your data spans the entire 4.29-billion `uint32` range, the top-level `keys` array never exceeds `65536 * 2B = 128 KB`.

To check `has(x)`, you binary-search `keys` (at most 16 comparisons, and often fewer; `CRoaring` even uses a branchless linear scan when a bitmap has fewer than ~8 containers), then query the matching container for `low`.

### Why 16 Bits (65,536)?

Why not an 8/24 split or a 20/12 split? The answer is pure CPU cache arithmetic.

With 16 low bits, each container covers $2^{16} = 65,536$ possible integers. An uncompressed bitmap for 65,536 states takes:

$$\frac{65536\text{ bits}}{8} = 8192\text{ bytes} = 8\text{ KB}$$

Keep that number (**8 KB**) in mind.

Modern server CPUs (Intel Xeon, AMD EPYC, AWS Graviton) give each core **32 KB to 48 KB of L1 data cache** and **256 KB to 1 MB of L2 cache**.

![CPU L1 cache and Roaring 8KB container density](./0001.jpg)

When two Roaring containers execute an `AND` or `OR`, two 8 KB inputs plus one 8 KB output total **24 KB**. The entire working set fits comfortably inside a single core's L1d cache, leaving room to spare for stack variables. Every 8 KB container spans exactly 128 contiguous 64-byte cache lines, which hardware prefetchers stream through with near-zero cache misses.

Compare the alternatives:
- A **24-bit** low split makes each bitmap container `2^24 / 8 = 2 MB`, blowing past both L1 and L2 caches and thrashing L3 (10–20 ns per miss vs ~1 ns for L1).
- A **12-bit** low split shrinks each container to `512 B`, but explodes the top-level index to over a million possible chunks, turning metadata overhead and container-dispatch branching into the bottleneck.

16 bits sits squarely on the sweet spot between index overhead and L1 cache capacity.

---

## 3. The Three Container Types and the 4,096 Crossover Point

Once every container is bounded to `0..65535`, Roaring applies a simple rule: match the container representation to local data density.

### 3.1 `ArrayContainer` (Sparse)

When a chunk holds **4,096 or fewer** elements, Roaring stores them in an `ArrayContainer`, a sorted array of `uint16` integers. Each element costs 2 bytes. A chunk with 10 elements takes 20 bytes; a chunk at the maximum 4,096 elements takes:

$$4096 \times 2\text{ bytes} = 8192\text{ bytes} = 8\text{ KB}$$

Lookups use binary search (at most 12 comparisons), and the final probes stay inside a single 64-byte cache line.

### 3.2 `BitmapContainer` (Dense)

Once a chunk exceeds **4,096 elements** (`>= 4097`), a `uint16` array would cross 8,192 bytes. At that point, a fixed bitset wins.

`BitmapContainer` allocates **1,024 `uint64` words** (`1024 * 64 = 65,536 bits`), fixed at:

$$1024 \times 8\text{ bytes} = 8192\text{ bytes} = 8\text{ KB}$$

It also caches a `cardinality` integer. Maintaining `cardinality` incrementally during writes avoids scanning 1,024 words on every `.cardinality()` call, keeping size queries $O(1)$.

This makes **4,096** the exact break-even threshold:

| Elements in Chunk $n$ | `ArrayContainer` Size | `BitmapContainer` Size | Winner |
| :--- | :--- | :--- | :--- |
| $10$ | $20\text{ B}$ | $8192\text{ B}$ | Array (99.7% smaller) |
| $500$ | $1000\text{ B}$ | $8192\text{ B}$ | Array (87.8% smaller) |
| $4096$ | $8192\text{ B}$ | $8192\text{ B}$ | Tie (stay Array) |
| $4097$ | $8194\text{ B}$ | $8192\text{ B}$ | Bitmap (and shrinks per-bit cost as $n$ grows) |
| $65536$ | $131072\text{ B}$ | $8192\text{ B}$ | Bitmap (1 bit per integer) |

Containers promote and demote dynamically:
- Inserting the 4,097th unique value into an `ArrayContainer` promotes it to a `BitmapContainer`.
- Intersecting two `BitmapContainer`s whose output cardinality drops to `<= 4096` demotes the result back to an `ArrayContainer`.

Returning to our 400-tag ad-targeting system with 120 million users (`~1,832` chunks):
- A head tag covering 50 million users averages ~27,000 elements per chunk, using `BitmapContainer`s: `1832 * 8 KB ≈ 14.3 MB`.
- The 350 long-tail tags average ~8,000 users each, scattered across `ArrayContainer`s: `8000 * 2 B = 16 KB` plus ~2 KB of index overhead, or ~18 KB per tag. All 350 long-tail tags combined take under **7 MB**.

Total memory across all 400 tags drops from 6 GB to ~180 MB, and because the sparse tags fit in L2/L3 cache, intersection queries speed up by an order of magnitude.

### 3.3 `RunContainer` (Contiguous Runs)

Two years after the original paper, the authors added a third container type (`RunContainer`) to handle long contiguous ranges, which are common in batch-ingested user IDs or sequential document IDs in log engines. Even if a chunk is completely full (`0..65535`), a `BitmapContainer` still spends 8 KB.

`RunContainer` stores a flat `uint16` array of `[start, lengthMinusOne]` pairs:
- `start`: the first `uint16` value of the run (`0..65535`).
- `lengthMinusOne`: the run length minus 1 (`0..65535`). Storing `length - 1` is critical because a run of all 65,536 integers has length `65536`, which would overflow a `uint16`, whereas `65535` fits cleanly.

Each run takes `4 bytes`, plus a 2-byte `nbrRuns` header, totaling $2 + 4r$ bytes for $r$ runs:
- Against `BitmapContainer` (8,192 bytes): `RunContainer` wins whenever $2 + 4r < 8192$, i.e., **$r < 2048$ runs** ($r \le 2047$). A full chunk `[0..65535]` collapses from 8,192 bytes to **6 bytes** (`nbrRuns=1, start=0, lenMinusOne=65535`).
- Against `ArrayContainer` ($2n$ bytes): `RunContainer` wins whenever $2 + 4r < 2n$.

In practice, libraries do not convert to `RunContainer` on every `add(x)`, because random mutations constantly split and merge runs. Instead, they expose `runOptimize()`, which you call after bulk-loading or before serializing a read-only segment. Counting runs $r$ takes a single linear pass:
- On an `ArrayContainer`, count indices where `arr[i] - arr[i - 1] > 1`.
- On a `BitmapContainer`, use branchless bit tricks like `popcnt(w & ~(w << 1))` across the 1,024 words (carrying the previous word's MSB) to count run starts in nanoseconds, converting in-place whenever `r < 2048`.

Toggle cells or switch presets below to compare exact byte sizes across `Array`, `Bitmap`, and `Run` containers (64 interactive slots that can scale up to a full 65,536-value chunk to reveal the 4,096 / 8 KB crossover):

```html live title="Interactive Roaring container inspector: Array vs Bitmap vs Run bytes" height="330"
<style>
  .rb { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
  .rb-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .rb-btn { font: inherit; font-size: 11.5px; padding: 5px 9px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .rb-btn:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .rb-grid { display: grid; grid-template-columns: repeat(16, 1fr); gap: 3px; }
  .rb-cell { aspect-ratio: 1; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 3px; background: transparent; padding: 0; cursor: pointer; transition: background 80ms ease; }
  .rb-cell.on { background: var(--rin-accent, #18181b); border-color: var(--rin-accent, #18181b); }
  .rb-stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(140px, 1fr)); gap: 8px; }
  .rb-stat { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; padding: 8px 10px; display: flex; flex-direction: column; gap: 4px; }
  .rb-stat.win { border-color: var(--rin-accent, #18181b); }
  .rb-stat-top { display: flex; justify-content: space-between; font-size: 12px; font-weight: 600; align-items: center; }
  .rb-tag { font-size: 10px; font-weight: 500; padding: 1px 6px; border-radius: 4px; border: 1px solid var(--rin-border, #e4e4e7); color: var(--rin-text-muted, #65656e); }
  .rb-stat.win .rb-tag { background: var(--rin-accent, #18181b); color: var(--rin-accent-foreground, #fff); border-color: var(--rin-accent, #18181b); }
  .rb-bytes { font-family: var(--rin-font-mono); font-size: 15px; }
  .rb-meter { height: 5px; border-radius: 3px; background: var(--rin-surface-muted, #f4f4f5); overflow: hidden; }
  .rb-meter > div { height: 100%; background: var(--rin-accent, #18181b); transition: width 140ms ease; }
  .rb-meta { font-family: var(--rin-font-mono); font-size: 11.5px; color: var(--rin-text-muted, #65656e); display: flex; flex-wrap: wrap; gap: 10px; justify-content: space-between; }
  .rb-scale { display: flex; align-items: center; gap: 8px; font-size: 11.5px; color: var(--rin-text-muted, #65656e); flex-wrap: wrap; }
  .rb-scale input { flex: 1; min-width: 120px; accent-color: var(--rin-accent, #18181b); }
  @media (max-width: 420px) { .rb-grid { grid-template-columns: repeat(8, 1fr); } }
</style>
<div class="rb">
  <div class="rb-bar">
    <button type="button" class="rb-btn" data-preset="sparse">Sparse</button>
    <button type="button" class="rb-btn" data-preset="runs">Contiguous runs</button>
    <button type="button" class="rb-btn" data-preset="dense">Dense scattered</button>
    <button type="button" class="rb-btn" data-preset="full">Full chunk</button>
    <button type="button" class="rb-btn" data-preset="clear">Clear</button>
  </div>
  <div class="rb-grid" id="rb-grid" aria-label="64-bit interactive container preview"></div>
  <div class="rb-scale">
    <span>Scale factor (toward 65,536-value chunk)</span>
    <input id="rb-scale" type="range" min="1" max="1024" value="1">
    <span id="rb-scale-val" style="font-family:var(--rin-font-mono)">×1</span>
  </div>
  <div class="rb-meta">
    <span id="rb-card">Cardinality n = 0</span>
    <span id="rb-runs">Runs r = 0</span>
    <span>Bitmap fixed 8,192 B (threshold n = 4,096)</span>
  </div>
  <div class="rb-stats" id="rb-stats"></div>
</div>
<script>
  const N = 64;
  const bits = new Uint8Array(N);
  const elGrid = document.getElementById("rb-grid");
  const elScale = document.getElementById("rb-scale");
  const elScaleVal = document.getElementById("rb-scale-val");
  const elCard = document.getElementById("rb-card");
  const elRuns = document.getElementById("rb-runs");
  const elStats = document.getElementById("rb-stats");

  for (let i = 0; i < N; i++) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "rb-cell";
    b.title = "bit " + i;
    b.addEventListener("click", () => {
      bits[i] = bits[i] ? 0 : 1;
      b.classList.toggle("on", !!bits[i]);
      update();
    });
    elGrid.appendChild(b);
  }

  function applyPreset(name) {
    bits.fill(0);
    if (name === "sparse") {
      [2, 13, 29, 44, 58].forEach((i) => (bits[i] = 1));
      elScale.value = "1";
    } else if (name === "runs") {
      for (let i = 4; i <= 26; i++) bits[i] = 1;
      for (let i = 36; i <= 54; i++) bits[i] = 1;
      elScale.value = "1024";
    } else if (name === "dense") {
      for (let i = 0; i < N; i++) if ((i * 7 + 3) % 11 < 6) bits[i] = 1;
      elScale.value = "1024";
    } else if (name === "full") {
      bits.fill(1);
      elScale.value = "1024";
    }
    Array.from(elGrid.children).forEach((el, i) => el.classList.toggle("on", !!bits[i]));
    update();
  }

  function update() {
    const scale = Number(elScale.value);
    elScaleVal.textContent = "×" + scale;
    let ones = 0, rawRuns = 0;
    for (let i = 0; i < N; i++) {
      if (bits[i]) {
        ones++;
        if (i === 0 || !bits[i - 1]) rawRuns++;
      }
    }
    const card = ones * scale;
    const runs = scale === 1 ? rawRuns : Math.min(2048, rawRuns * (ones > 0 && rawRuns > 6 ? Math.min(scale, 90) : 1));
    const arrBytes = card * 2;
    const bmBytes = 8192;
    const runBytes = rawRuns === 0 ? 0 : 2 + runs * 4;
    const winner =
      card === 0 ? "array" :
      runBytes < Math.min(arrBytes, bmBytes) ? "run" :
      card <= 4096 ? "array" : "bitmap";

    elCard.textContent = `Cardinality n = ${card.toLocaleString()}`;
    elRuns.textContent = `Runs r = ${rawRuns === 0 ? 0 : runs.toLocaleString()}`;

    const rows = [
      { id: "array", name: "ArrayContainer", bytes: arrBytes, desc: "2 × n" },
      { id: "bitmap", name: "BitmapContainer", bytes: bmBytes, desc: "Fixed 8 KB" },
      { id: "run", name: "RunContainer", bytes: runBytes, desc: "2 + 4 × r" },
    ];
    const maxB = Math.max(8192, arrBytes, runBytes, 1);
    elStats.innerHTML = "";
    for (const r of rows) {
      const box = document.createElement("div");
      box.className = "rb-stat" + (winner === r.id ? " win" : "");
      const pct = Math.min(100, Math.round((r.bytes / maxB) * 100));
      box.innerHTML =
        `<div class="rb-stat-top"><span>${r.name}</span><span class="rb-tag">${winner === r.id ? "Winner" : r.desc}</span></div>` +
        `<div class="rb-bytes">${r.bytes.toLocaleString()} B</div>` +
        `<div class="rb-meter"><div style="width:${pct}%"></div></div>`;
      elStats.appendChild(box);
    }
    window.rin?.resize();
  }

  document.querySelectorAll("[data-preset]").forEach((btn) =>
    btn.addEventListener("click", () => applyPreset(btn.dataset.preset)),
  );
  elScale.addEventListener("input", update);
  applyPreset("runs");
</script>
```

---

## 4. Container-to-Container Set Operations

At first glance, dispatching across three container types sounds branch-heavy compared to a flat bitset loop. In practice, Roaring beats flat bitsets for three reasons:
1. **Empty chunks are skipped at the top level.** If `A` has `key=3` and `B` does not, `A & B` never touches container 3.
2. **Asymmetric densities trigger faster algorithms.** Intersecting a 5-element array with a 60,000-element bitmap only needs 5 bit checks instead of scanning 1,024 words.
3. **Multi-way intersections (`andMany`)** sort inputs by cardinality/bucket count first, using the sparsest bitmap to drive and prune the rest.

### 4.1 `Array ∩ Array`: Two-Pointer Merge vs. Galloping Search

For two `ArrayContainer`s of sizes $n \le m \le 4096$:
- **Similar sizes ($m < 64n$):** A classic two-pointer merge scans both arrays linearly in $O(n + m)$ time inside L1 cache.
- **Skewed sizes ($64n \le m$):** If $n = 5$ and $m = 3,000$, scanning all 3,000 elements is wasteful. Roaring switches to **galloping search** (exponential search + binary search): for each element in the smaller array, probe forward in the larger array by powers of two (`1, 2, 4, 8, ...`) to bracket the target, then binary-search that narrow window. Complexity drops to $O(n \log(m/n))$.

### 4.2 `Array ∩ Bitmap`: Always Produces an `ArrayContainer`

To intersect an `ArrayContainer` ($n \le 4096$) with a `BitmapContainer` (8 KB), you never convert either side. Just loop over the $n$ values in the array and test the corresponding bit in the 8 KB bitmap ($O(n)$). Since the output can never have more than $n \le 4096$ elements, the result is **always** an `ArrayContainer`, with no promotion check required, and in-place variants can overwrite the array buffer directly with zero allocations.

### 4.3 `Bitmap ∩ Bitmap`: 1,024 Words + Hardware `popcnt`

Intersecting two `BitmapContainer`s loops over the 1,024 `uint64` words (`w = a[i] & b[i]`). In C++ (`CRoaring`) and Java (`RoaringBitmap`), compilers and hand-tuned intrinsics vectorize this with AVX2 (`vpand`) or AVX-512 (`VPOPCNTDQ`), computing both the bitwise `AND` and the exact Hamming weight (`newCard`) in a single pass, often under 200 nanoseconds for an entire 8 KB container on modern x86_64 CPUs.

With `newCard` in hand:
- `newCard === 0`: drop the chunk from the result entirely.
- `newCard <= 4096`: extract set bits using `trailing_zeros` (`tzcnt` / `ctz`) into a fresh `ArrayContainer`.
- `newCard > 4096`: keep the `BitmapContainer` with `cardinality = newCard`.

The other set operations mirror this logic:
- **`OR` (Union):** `Bitmap | Bitmap` always yields a `BitmapContainer` (`cardinality > 4096`). `Array | Array` uses a two-pointer merge; if `a.cardinality + b.cardinality > 4096`, it writes into a temporary `BitmapContainer` and demotes back to `ArrayContainer` if deduplication brings the final count to `<= 4096`.
- **`ANDNOT` (Difference `A \ B`):** Any chunk present only in `A` is cloned directly. For shared chunks, `Array \ Bitmap` always stays an `ArrayContainer`, while `Bitmap \ Bitmap` computes `a[i] & ~b[i]` with `popcnt` to check for demotion.
- **`XOR` (Symmetric Difference):** `Bitmap ^ Bitmap` can collapse a dense chunk all the way down to `0` (if `A` and `B` are nearly identical), so it must track `popcnt` and handle dropping (`0`), demoting (`<= 4096`), or keeping (`> 4096`).

For **`RunContainer`**, `Run ∩ Run` is a linear interval merge, `Run ∩ Array` tests array elements against sorted intervals, and `Run ∩ Bitmap` applies whole-word masks (`0xFFFFFFFFFFFFFFFF` across interior words) instead of setting bits one by one.

---

## 5. 64-Bit Roaring and the Official Serialization Format

### 5.1 Scaling to 64-Bit Integers

Real systems often need 64-bit IDs, such as Snowflake IDs, database row IDs, or graph edge IDs. You cannot use a flat sorted `uint48` array for the high 48 bits because $2^{48} \approx 2.8 \times 10^{14}$ keys would make insertions prohibitively expensive once the chunk count hits millions.

Production 64-bit implementations (`CRoaring`'s `roaring64_bitmap_t` and Java's `Roaring64NavigableMap`) solve this in two ways:
1. **Adaptive Radix Tree (ART) over the high 48 bits:** `CRoaring` indexes the 6-byte high prefix in an ART tree whose nodes adaptively shrink or grow (`Node4`, `Node16`, `Node48`, `Node256`) and use path compression to collapse shared prefixes. Leaves still point to standard 16-bit containers (`Array`, `Bitmap`, `Run`). A lookup traverses at most 6 bytes, which is fast and cache-friendly for clustered 64-bit IDs.
2. **High-32-bit map of 32-bit Roaring Bitmaps:** An outer sorted map or B-tree keyed by the upper 32 bits, where each value is a standard 32-bit `RoaringBitmap`. Simpler to implement and reuses 32-bit serialization, though slightly heavier if upper-32-bit keys are extremely sparse.

### 5.2 Binary Serialization and Zero-Copy `mmap`

Roaring's cross-language serialization spec lets Spark, ClickHouse, Go, and C++ share serialized bitmaps without conversion:

```text
+-----------------------------------+
| Cookie (4 bytes)                  |  12346 (no runs) or 12347 (has runs)
+-----------------------------------+
| [If 12347]: RunContainer Bitset   |  ceil(numContainers / 8) bytes
+-----------------------------------+
| Descriptive Header                |  numContainers * 4 bytes:
|  [(key0, card0-1), (key1, card1-1)|  each (uint16 key, uint16 card-1)
+-----------------------------------+
| [If >= 4 containers or cookie=12346]
| Offset Header                     |  numContainers * 4 bytes (uint32 offsets)
+-----------------------------------+
| Container Payloads                |  Raw bytes per container:
|  - Array:  card * 2 bytes         |  (sorted uint16)
|  - Bitmap: 8192 bytes             |  (1024 * uint64)
|  - Run:    2 + nbrRuns * 4 bytes  |  (uint16 nbrRuns + [start, len-1]...)
+-----------------------------------+
```

Three design details make this format shine:
- **Magic Cookies (`12346` / `12347`):** `12346` (`0x303a`) signals no `RunContainer`s exist (and packs `numContainers` in the upper 16 bits), skipping the run-bitset altogether on the fast path. `12347` (`0x303b`) enables the run-bitset header.
- **`card - 1` encoding:** A full container has 65,536 items, which overflows `uint16`. Storing `cardinality - 1` (`0..65535`) avoids a 32-bit field. And if a container isn't flagged as a `RunContainer`, checking `card <= 4096` tells the decoder whether it's an `Array` (`card * 2` bytes) or a `Bitmap` (`8192` bytes) with zero extra type bits.
- **Offset Header:** Whenever `numContainers >= 4`, a `uint32` offset table sits right before the payloads. You can `mmap` a 50 MB Roaring index file and answer `contains(x)` without deserializing the whole bitmap: binary-search the Descriptive Header, jump straight to the container's byte offset, and probe it in-place.

Also worth noting for concurrent workloads: `CRoaring` and `RoaringBitmap` support **Copy-On-Write (CoW)**. Cloning a bitmap only duplicates the top-level pointer array and marks containers as shared; an 8 KB container is only copied if a writer mutates that specific bucket, cutting snapshot creation from milliseconds to microseconds.

---

## 6. A Minimal 32-Bit Roaring Bitmap in TypeScript

Here is a self-contained `RoaringBitmap32` supporting `ArrayContainer` and `BitmapContainer`, `add`, `has`, `and`, `or`, `cardinality`, galloping intersection, and automatic promotion/demotion at `4096`.

One JS/TS runtime detail: JavaScript bitwise operators (`&`, `|`, `>>>`) operate on 32-bit integers, whereas `BigUint64Array` allocates `BigInt` objects on every word operation. Using `Uint32Array(2048)` gives us the exact same 8,192-byte container footprint with native 32-bit V8/Bun speed and a branchless SWAR `popcnt32`.

```ts
const MAX_ARRAY_SIZE = 4096;
const BITMAP_WORDS = 2048; // 2048 * 32 bits = 65536 bits = 8192 bytes

function popcnt32(v: number): number {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function binarySearchU16(arr: Uint16Array, len: number, target: number, lo = 0): number {
  let hi = len - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = arr[mid];
    if (val < target) lo = mid + 1;
    else if (val > target) hi = mid - 1;
    else return mid;
  }
  return -(lo + 1);
}

function advanceUntil(arr: Uint16Array, len: number, pos: number, target: number): number {
  let span = 1;
  let hi = pos + span;
  while (hi < len && arr[hi] < target) {
    pos = hi;
    span <<= 1;
    hi = pos + span;
  }
  if (hi >= len) hi = len - 1;
  const idx = binarySearchU16(arr, hi + 1, target, pos);
  return idx >= 0 ? idx : -idx - 1;
}

interface Container {
  readonly kind: "array" | "bitmap";
  readonly cardinality: number;
  has(low: number): boolean;
  add(low: number): Container;
  clone(): Container;
}

class ArrayContainer implements Container {
  readonly kind = "array" as const;
  data: Uint16Array;
  cardinality: number;

  constructor(capacity = 4, data?: Uint16Array, cardinality = 0) {
    this.data = data ?? new Uint16Array(capacity);
    this.cardinality = cardinality;
  }

  has(low: number): boolean {
    return binarySearchU16(this.data, this.cardinality, low) >= 0;
  }

  add(low: number): Container {
    const idx = binarySearchU16(this.data, this.cardinality, low);
    if (idx >= 0) return this;

    // Promote to BitmapContainer once we cross 4096 elements
    if (this.cardinality >= MAX_ARRAY_SIZE) {
      const bm = this.toBitmapContainer();
      bm.add(low);
      return bm;
    }

    const insertPos = -idx - 1;
    if (this.cardinality === this.data.length) {
      const nextCap = Math.min(MAX_ARRAY_SIZE, Math.max(4, this.data.length * 2));
      const next = new Uint16Array(nextCap);
      next.set(this.data.subarray(0, insertPos), 0);
      next[insertPos] = low;
      next.set(this.data.subarray(insertPos, this.cardinality), insertPos + 1);
      this.data = next;
    } else {
      this.data.copyWithin(insertPos + 1, insertPos, this.cardinality);
      this.data[insertPos] = low;
    }
    this.cardinality++;
    return this;
  }

  toBitmapContainer(): BitmapContainer {
    const words = new Uint32Array(BITMAP_WORDS);
    for (let i = 0; i < this.cardinality; i++) {
      const v = this.data[i];
      words[v >>> 5] |= 1 << (v & 31);
    }
    return new BitmapContainer(words, this.cardinality);
  }

  clone(): ArrayContainer {
    const copy = new Uint16Array(this.cardinality);
    copy.set(this.data.subarray(0, this.cardinality));
    return new ArrayContainer(this.cardinality, copy, this.cardinality);
  }
}

class BitmapContainer implements Container {
  readonly kind = "bitmap" as const;
  words: Uint32Array;
  cardinality: number;

  constructor(words?: Uint32Array, cardinality = 0) {
    this.words = words ?? new Uint32Array(BITMAP_WORDS);
    this.cardinality = cardinality;
  }

  has(low: number): boolean {
    return (this.words[low >>> 5] & (1 << (low & 31))) !== 0;
  }

  add(low: number): Container {
    const wordIdx = low >>> 5;
    const mask = 1 << (low & 31);
    const old = this.words[wordIdx];
    if ((old & mask) === 0) {
      this.words[wordIdx] = old | mask;
      this.cardinality++;
    }
    return this;
  }

  toArrayContainer(): ArrayContainer {
    const out = new Uint16Array(this.cardinality);
    let pos = 0;
    for (let i = 0; i < BITMAP_WORDS; i++) {
      let w = this.words[i];
      const base = i << 5;
      while (w !== 0) {
        const lsb = w & -w;
        const bit = 31 - Math.clz32(lsb);
        out[pos++] = base + bit;
        w ^= lsb;
      }
    }
    return new ArrayContainer(pos, out, pos);
  }

  clone(): BitmapContainer {
    return new BitmapContainer(new Uint32Array(this.words), this.cardinality);
  }
}

function intersectArrayArray(a: ArrayContainer, b: ArrayContainer): ArrayContainer | null {
  if (a.cardinality > b.cardinality) return intersectArrayArray(b, a);
  const out = new Uint16Array(a.cardinality);
  let k = 0;

  if (a.cardinality * 64 < b.cardinality) {
    let posB = 0;
    for (let i = 0; i < a.cardinality; i++) {
      const target = a.data[i];
      posB = advanceUntil(b.data, b.cardinality, posB, target);
      if (posB >= b.cardinality) break;
      if (b.data[posB] === target) {
        out[k++] = target;
        posB++;
      }
    }
  } else {
    let i = 0;
    let j = 0;
    while (i < a.cardinality && j < b.cardinality) {
      const va = a.data[i];
      const vb = b.data[j];
      if (va < vb) i++;
      else if (va > vb) j++;
      else {
        out[k++] = va;
        i++;
        j++;
      }
    }
  }
  return k === 0 ? null : new ArrayContainer(k, out.subarray(0, k), k);
}

function intersectArrayBitmap(a: ArrayContainer, b: BitmapContainer): ArrayContainer | null {
  const out = new Uint16Array(a.cardinality);
  let k = 0;
  for (let i = 0; i < a.cardinality; i++) {
    const v = a.data[i];
    if (b.has(v)) out[k++] = v;
  }
  return k === 0 ? null : new ArrayContainer(k, out.subarray(0, k), k);
}

function intersectContainers(a: Container, b: Container): Container | null {
  if (a.kind === "array" && b.kind === "array") {
    return intersectArrayArray(a as ArrayContainer, b as ArrayContainer);
  }
  if (a.kind === "array" && b.kind === "bitmap") {
    return intersectArrayBitmap(a as ArrayContainer, b as BitmapContainer);
  }
  if (a.kind === "bitmap" && b.kind === "array") {
    return intersectArrayBitmap(b as ArrayContainer, a as BitmapContainer);
  }
  const ba = a as BitmapContainer;
  const bb = b as BitmapContainer;
  const words = new Uint32Array(BITMAP_WORDS);
  let card = 0;
  for (let i = 0; i < BITMAP_WORDS; i++) {
    const w = ba.words[i] & bb.words[i];
    words[i] = w;
    if (w !== 0) card += popcnt32(w);
  }
  if (card === 0) return null;
  const res = new BitmapContainer(words, card);
  return card <= MAX_ARRAY_SIZE ? res.toArrayContainer() : res;
}

function unionContainers(a: Container, b: Container): Container {
  if (a.kind === "bitmap" && b.kind === "bitmap") {
    const ba = a as BitmapContainer;
    const bb = b as BitmapContainer;
    const words = new Uint32Array(BITMAP_WORDS);
    let card = 0;
    for (let i = 0; i < BITMAP_WORDS; i++) {
      const w = ba.words[i] | bb.words[i];
      words[i] = w;
      if (w !== 0) card += popcnt32(w);
    }
    return new BitmapContainer(words, card);
  }
  if (a.kind === "bitmap" || b.kind === "bitmap") {
    const bm = (a.kind === "bitmap" ? a : b) as BitmapContainer;
    const arr = (a.kind === "array" ? a : b) as ArrayContainer;
    const out = bm.clone();
    for (let i = 0; i < arr.cardinality; i++) out.add(arr.data[i]);
    return out;
  }
  const aa = a as ArrayContainer;
  const ab = b as ArrayContainer;
  const maxCard = aa.cardinality + ab.cardinality;
  if (maxCard <= MAX_ARRAY_SIZE) {
    const out = new Uint16Array(maxCard);
    let i = 0, j = 0, k = 0;
    while (i < aa.cardinality && j < ab.cardinality) {
      const va = aa.data[i], vb = ab.data[j];
      if (va < vb) { out[k++] = va; i++; }
      else if (va > vb) { out[k++] = vb; j++; }
      else { out[k++] = va; i++; j++; }
    }
    while (i < aa.cardinality) out[k++] = aa.data[i++];
    while (j < ab.cardinality) out[k++] = ab.data[j++];
    return new ArrayContainer(k, out.subarray(0, k), k);
  }
  const bm = aa.toBitmapContainer();
  for (let i = 0; i < ab.cardinality; i++) bm.add(ab.data[i]);
  return bm.cardinality <= MAX_ARRAY_SIZE ? bm.toArrayContainer() : bm;
}

export class RoaringBitmap32 {
  private keys: Uint16Array = new Uint16Array(4);
  private containers: Container[] = [];
  private size = 0;

  add(x: number): void {
    const u = x >>> 0;
    const high = u >>> 16;
    const low = u & 0xffff;
    const idx = binarySearchU16(this.keys, this.size, high);
    if (idx >= 0) {
      this.containers[idx] = this.containers[idx].add(low);
      return;
    }
    const insertPos = -idx - 1;
    if (this.size === this.keys.length) {
      const next = new Uint16Array(Math.min(65536, this.keys.length * 2));
      next.set(this.keys);
      this.keys = next;
    }
    this.keys.copyWithin(insertPos + 1, insertPos, this.size);
    this.keys[insertPos] = high;
    const c = new ArrayContainer();
    c.add(low);
    this.containers.splice(insertPos, 0, c);
    this.size++;
  }

  has(x: number): boolean {
    const u = x >>> 0;
    const idx = binarySearchU16(this.keys, this.size, u >>> 16);
    if (idx < 0) return false;
    return this.containers[idx].has(u & 0xffff);
  }

  get cardinality(): number {
    let total = 0;
    for (let i = 0; i < this.size; i++) {
      total += this.containers[i].cardinality;
    }
    return total;
  }

  and(other: RoaringBitmap32): RoaringBitmap32 {
    const res = new RoaringBitmap32();
    let i = 0, j = 0;
    while (i < this.size && j < other.size) {
      const ka = this.keys[i], kb = other.keys[j];
      if (ka < kb) i++;
      else if (ka > kb) j++;
      else {
        const c = intersectContainers(this.containers[i], other.containers[j]);
        if (c !== null) res.appendBucket(ka, c);
        i++;
        j++;
      }
    }
    return res;
  }

  or(other: RoaringBitmap32): RoaringBitmap32 {
    const res = new RoaringBitmap32();
    let i = 0, j = 0;
    while (i < this.size && j < other.size) {
      const ka = this.keys[i], kb = other.keys[j];
      if (ka < kb) {
        res.appendBucket(ka, this.containers[i++].clone());
      } else if (ka > kb) {
        res.appendBucket(kb, other.containers[j++].clone());
      } else {
        res.appendBucket(ka, unionContainers(this.containers[i++], other.containers[j++]));
      }
    }
    while (i < this.size) res.appendBucket(this.keys[i], this.containers[i++].clone());
    while (j < other.size) res.appendBucket(other.keys[j], other.containers[j++].clone());
    return res;
  }

  private appendBucket(key: number, container: Container): void {
    if (this.size === this.keys.length) {
      const next = new Uint16Array(Math.min(65536, this.keys.length * 2));
      next.set(this.keys);
      this.keys = next;
    }
    this.keys[this.size] = key;
    this.containers.push(container);
    this.size++;
  }
}
```

A quick sanity check shows promotion and intersection working together:

```ts
const active7d = new RoaringBitmap32();
const buyers = new RoaringBitmap32();

for (let id = 100_000; id < 105_000; id++) active7d.add(id); // promotes to BitmapContainer
for (let id = 100_000; id < 100_200; id += 2) buyers.add(id); // stays ArrayContainer

const target = active7d.and(buyers);
console.log(target.cardinality);    // 100
console.log(target.has(100_002));   // true
console.log(target.has(100_003));   // false
```

Even in pure TypeScript without AVX2, typed arrays and `popcnt32` keep million-element intersections in the tens-of-milliseconds range while avoiding the ~400 MB heap overhead a native `Set<number>` would burn on 10 million integers.

---

## 7. Real-World Adoption and When NOT to Use Roaring

If you run modern search or analytics infrastructure, you are already using Roaring Bitmaps:

- **Apache Lucene / Elasticsearch:** Lucene 5 introduced `RoaringDocIdSet` for filter caching and posting-list skip structures. Dense terms use `BitmapContainer`, rare terms use `ArrayContainer`, and contiguous log-ingestion doc IDs use `RunContainer`.
- **ClickHouse:** Ships `AggregateFunctionGroupBitmap` (`groupBitmap`, `bitmapAnd`, `bitmapOr`, `bitmapHasAll`) backed by `CRoaring`. Teams store daily `UInt32` user bitmaps per event and compute 7-day retention or multi-step funnels with a single `bitmapAndCardinality` instead of scanning raw `COUNT(DISTINCT user_id)` rows.
- **Apache Druid:** Replaced Concise bitmaps with Roaring as its default inverted-index format, multi-folding boolean filter throughput in benchmarks.
- **Redis:** While native `SETBIT` remains an uncompressed 512 MB max bitmap, the `RedisRoaring` module brings `CRoaring` into Redis for real-time audience segmentation.

That said, Roaring is not a silver bullet. Avoid it in three cases:

### 1. Unencoded Random 128-Bit UUIDs or 64-Bit Hashes

This is the most common mistake. If you feed 100 million MurmurHash64 outputs or truncated UUIDv4 values into a 64-bit Roaring Bitmap, the upper 48 bits are uniformly random and almost never collide. You end up with ~100 million separate containers holding **1 element each**. Paying for ART tree nodes, container headers, and 2-byte payloads inflates memory **5x to 10x** over a plain `uint64[]` array and slows down lookups. Always apply **dictionary encoding** first to map arbitrary strings or UUIDs onto dense sequential integers before indexing with Roaring.

### 2. Tiny Sets (Under ~20 Elements)

If 95% of your sets hold 3 to 15 integers (like post tag IDs or user follow lists), a `RoaringBitmap` wrapper (`keys` array + `containers` array + container objects) burns 64–128 bytes before storing a single number. A plain sorted `uint32[]` is smaller and faster.

### 3. Weighted Range Sums and Prefix Aggregations

Roaring excels at set algebra (`AND`, `OR`, `XOR`, `ANDNOT`), exact cardinality, and `rank(x)` queries. If your workload attaches numeric weights to IDs and needs frequent range-sum updates or prefix sums, use a Fenwick Tree or B+ tree instead.

Roaring Bitmaps became the industry standard over the past decade by aligning with hardware reality: slicing the universe into 8 KB L1-cache-sized arenas, and letting `4,096` route sparse, dense, and contiguous regions down their fastest paths.

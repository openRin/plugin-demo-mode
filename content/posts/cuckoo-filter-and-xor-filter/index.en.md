---
id: "post-cuckoo-xor-filter"
type: "post"
slug: "cuckoo-filter-and-xor-filter"
locale: "en"
title: "Beyond Bloom Filters: Inside Cuckoo Filters and Xor Filters"
summary: "Why standard Bloom filters hit a wall on deletions, 1.44x space overhead, and cache misses, and how Cuckoo filters, Xor filters, Ribbon filters, and Binary Fuse filters solve them, complete with working TypeScript implementations."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Data Structures"
  - "Probabilistic Filters"
  - "Hashing"
createdAt: "2026-05-21T16:40:00.000Z"
updatedAt: "2026-05-21T16:40:00.000Z"
publishedAt: "2026-05-21T16:40:00.000Z"
---

When you need to answer "is this key in a massive set?" while tolerating a small false-positive rate, the standard reflex in backend and storage engineering is to reach for a Bloom filter. It is simple, battle-tested, and takes barely fifty lines of code to build from scratch.

Yet the moment you deploy a Bloom filter into a memory-constrained, high-concurrency production service, three structural pain points tend to surface fast.

First, **you cannot safely delete keys**. A standard Bloom filter is a flat bit array: inserting an item flips $k$ bits to `1`. Clearing any of those bits on deletion would silently break membership for other keys that happen to hash to the same positions. The textbook workaround is a Counting Bloom Filter, which replaces every bit with a 4-bit counter. That buys you deletions, at the cost of inflating memory **4x** and forcing you to guard against counter overflow.

Second, **you pay a permanent 44% space tax**. Information theory sets a hard lower bound of $\log_2(1/\varepsilon)$ bits per key to represent a set with false-positive rate $\varepsilon$. A standard Bloom filter cannot reach that bound, no matter how carefully you tune the number of hash functions $k$. After inserting $n$ keys into an $m$-bit array with $k$ probes each, the probability that any given bit remains `0` is:

$$
p = \left(1 - \frac{1}{m}\right)^{kn} \approx e^{-kn/m}
$$

To maximize entropy, half the bits should be `0` and half `1` ($p = 0.5$), which fixes the optimal probe count at $k = \ln 2 \cdot (m/n)$. An absent key triggers a false positive when all $k$ probed bits happen to be `1`, giving $\varepsilon = (1 - p)^k = 0.5^k$. Solving for $m/n$ yields the Bloom filter space floor:

$$
\frac{m}{n} = \frac{k}{\ln 2} = \frac{\log_2(1/\varepsilon)}{\ln 2} \approx 1.4427 \cdot \log_2(1/\varepsilon)
$$

At $\varepsilon = 0.1\%$ (roughly $1/1024$), the information-theoretic minimum is 10 bits per key, whereas a Bloom filter consumes **14.4 bits per key**. Across a billion keys, that extra 4.4 bits adds up to 550 MB of pure overhead.

Third, **Bloom filters thrash CPU caches**. Every lookup computes $k$ independent hashes and performs $k$ scattered bit reads across the array. At $\varepsilon = 0.1\%$, $k = 10$. Modern CPUs fetch memory in 64-byte cache lines, so reading a single bit still pulls an entire 64-byte line into L1/L2. Once your filter outgrows the L3 cache (say, a few hundred megabytes), a single `has(key)` call typically triggers up to 10 L3 cache misses. Computing 10 hashes takes a dozen nanoseconds; waiting on 10 random DRAM fetches can burn hundreds of nanoseconds.

Over the past decade, systems researchers have produced far sharper alternatives. Two of the most practical are the **Cuckoo Filter** (2014) and the **Xor Filter** (2020), followed closely by **Ribbon Filters** in RocksDB and **Binary Fuse Filters** (2022). Some bring fast deletions; others cut space overhead down to 1.12x the theoretical minimum while needing only 1 to 3 memory reads per lookup.

Let's unpack how each one works from first principles, then write working TypeScript implementations of both a Cuckoo Filter and an Xor8 Filter.

---

## Cuckoo Filters: 4-Slot Buckets and Partial-Key Relocation

In 2014, Fan, Andersen, Kaminsky, and Mitzenmacher published *Cuckoo Filter: Practically Better Than Bloom* at CoNEXT. Their core insight was to store compact **fingerprints** inside a bucketed hash table rather than scattering single bits across a giant bitset.

A Cuckoo Filter is an array of buckets, where each bucket holds a fixed number of slots (almost always $b = 4$ in practice), and each slot stores an $f$-bit non-zero fingerprint (for example, 8 bits / 1 byte).

```text
Bucket 0: [ fp=0x4A | fp=0x91 |   0x00  |   0x00  ]
Bucket 1: [ fp=0xF3 |   0x00  |   0x00  |   0x00  ]
...
Bucket N: [ fp=0x12 | fp=0x8C | fp=0x7E | fp=0x05 ]
```

In classical cuckoo hashing, every key has two candidate buckets, $i_1$ and $i_2$. On insertion, if either bucket has an empty slot, the item lands there. If both are full, you pick one of the existing items, evict it to make room for the newcomer, and move the evicted item to *its* alternate bucket.

That immediately hits a wall in a probabilistic filter: **we do not store the original keys, only their 8-bit fingerprints!**

When you evict `fp = 0x91` from Bucket 3, all you have in hand is the current bucket index `3` and the 8-bit byte `0x91`. You have no idea whether `0x91` came from `"user:9527"` or `"session:abc"`. How can you possibly compute its alternate bucket `i2`?

### The Partial-Key Cuckoo Hashing Trick

The paper solves this with **partial-key cuckoo hashing**. The second bucket index is derived by XORing the first bucket index with the hash of the fingerprint itself:

$$
i_1 = \text{hash}(x) \bmod N
$$

$$
i_2 = i_1 \oplus (\text{hash}(\text{fp}) \bmod N)
$$

Because XOR is its own inverse ($A \oplus B \oplus B = A$), relocation becomes completely symmetric:

- If an item currently lives in $i_1$, computing $i_1 \oplus \text{hash}(\text{fp})$ gives $i_2$.
- If it currently lives in $i_2$, computing $i_2 \oplus \text{hash}(\text{fp})$ gives $i_1$.

No matter how many times a fingerprint gets bounced around the table, knowing its current bucket index and its fingerprint byte is enough to compute its alternate home in place.

Two implementation details are mandatory here:

1. **The number of buckets $N$ must be a power of 2.** That ensures `hash(fp) & (N - 1)` always stays within `[0, N - 1]`, so XORing with `index` never produces an out-of-bounds bucket. If $N$ were not a power of 2 and you reduced the XOR result modulo $N$, you would break the involution and lose the ability to jump back to $i_1$.
2. **Fingerprints cannot be `0`**, and `hash(fp) & (N - 1)` should not be `0`. Since `0` marks an empty slot, any key whose raw fingerprint hashes to `0` is nudged to `1` (trading a negligible sliver of entropy: 255 values instead of 256 for 8-bit fingerprints). Likewise, if `hash(fp) & (N - 1)` evaluates to `0`, then $i_2 = i_1 \oplus 0 = i_1$, collapsing two candidate buckets into one. Using `(mix32(fp) & (N - 1)) || 1` guarantees a non-zero offset.

### The Eviction Loop and Load Factor Ceiling

When both $i_1$ and $i_2$ are full, insertion enters an eviction loop: pick one of the two buckets, evict a random slot's fingerprint, place the new fingerprint there, and relocate the evicted fingerprint to its alternate bucket. Repeat until an empty slot turns up or you hit a kick limit (the paper recommends `maxKicks = 500`).

Let's trace a concrete step. Suppose $N = 8$, a new key has `fp = 0x4A`, its candidate buckets are `3` and `5`, and both buckets are already full:

```text
1. Insert fp=0x4A into Bucket 3, evicting slot 1 (fp=0x91):
   Bucket 3: [ 0x12 | 0x4A (new) | 0x7E | 0x05 ]   ──evict 0x91──▶
2. Compute alternate bucket for 0x91 without the original key:
   Suppose hash(0x91) & 7 = 4, so altIndex = 3 ^ 4 = 7
3. Bucket 7 has an empty slot, so 0x91 settles there:
   Bucket 7: [ 0xC3 | 0x91 (placed) | 0x00 | 0x00 ]
```

Even if `0x91` had to kick `0xC3` out of Bucket 7, the next step would simply compute `7 ^ (hash(0xC3) & 7)` and keep walking.

Why 4 slots per bucket and 500 kicks? Both theory and benchmarks show that with $b = 4$ slots per bucket and 2 candidate buckets, a Cuckoo Filter sustains up to **95.5% load factor** before insertions start failing. With 2-slot buckets, the ceiling drops to ~85%; with 8-slot buckets, load rises to 98% but lookups must scan twice as many slots and false positives double. Four slots hit the sweet spot: a 4-byte or 8-byte bucket fits comfortably inside a single cache line, keeping lookups to at most **2 cache-line reads**.

If 500 kicks still fail to find an empty slot, the filter is near saturation (or hit a tight cycle), and `insert` returns `false` so the caller can resize or rebuild.

### Deletions and the Duplicate-Insertion Caveat

Deleting from a Cuckoo Filter is straightforward: check buckets $i_1$ and $i_2$ for `fp`, zero out the first matching slot, and return `true`.

However, there is a subtle trap that trips up many production deployments: **the duplicate-insertion caveat**.

In a Bloom filter, inserting `"order:1001"` once or a hundred times is idempotent: the exact same $k$ bits get set to `1`. In a Cuckoo Filter, `insert` does not deduplicate; inserting `"order:1001"` twice occupies two slots. Insert the same key 9 times, and because a single key can only ever live in $i_1$ or $i_2$ ($2 \times 4 = 8$ slots total), the 9th insertion will fail after 500 kicks even if the rest of the filter is 99% empty!

There is a second catch: **blind deletions cause false negatives**. If you call `delete("never-inserted")` and another legitimate key happens to share the same `(i1/i2, fp)`, you will delete the innocent key's fingerprint and break the zero-false-negative guarantee. You should only call `delete` for keys you know were previously inserted, and avoid inserting duplicates if you intend to delete later.

### Space Math: When Does Cuckoo Beat Bloom?

Cuckoo Filters are not always smaller than Bloom Filters across the board. Let's check the numbers.

A lookup compares the target fingerprint against $2b = 8$ slots across two buckets. At high load, the false-positive probability is roughly:

$$
\varepsilon \approx 1 - \left(1 - \frac{1}{2^f}\right)^{2b} \approx \frac{2b}{2^f} = \frac{8}{2^f}
$$

Solving for the required fingerprint width $f$ gives:

$$
f \approx \log_2(1/\varepsilon) + \log_2(2b) = \log_2(1/\varepsilon) + 3
$$

Factoring in the 95.5% maximum load factor (about 4.7% empty-slot overhead), the amortized space per item is:

$$
\text{bits/item} \approx \frac{\log_2(1/\varepsilon) + 3}{0.955}
$$

Compare that against a Bloom filter's $1.4427 \cdot \log_2(1/\varepsilon)$:

- At $\varepsilon = 5\%$: Bloom takes ~6.2 bits/item; Cuckoo takes $(4.32 + 3)/0.955 \approx 7.7$ bits/item. **Bloom wins**.
- Around $\varepsilon = 3\%$: the two curves cross.
- At $\varepsilon = 0.1\%$: Bloom takes **14.4 bits/item**; Cuckoo takes $(10 + 3)/0.955 \approx \mathbf{13.6\text{ bits/item}}$.
- At $\varepsilon = 0.01\%$: Bloom takes **19.2 bits/item**; Cuckoo takes $(13.3 + 3)/0.955 \approx \mathbf{17.1\text{ bits/item}}$.

Once your target false-positive rate drops **below 3%**, Cuckoo Filters pull ahead of Bloom Filters on raw memory, while giving you deletions and 2-cache-line lookups for free.

---

## Xor Filters: 1.23x Overhead and Branchless Lookups for Static Sets

Cuckoo Filters pay two taxes for mutability: ~4.5% unused slots and the extra `+3` bits of fingerprint width needed to survive 8-slot comparisons.

What if your dataset is **immutable**? In real systems, that covers a huge share of workloads: SSTable key indexes in LSM-trees (RocksDB, Pebble), static blocklists at the CDN edge, or read-only dictionaries. These sets are built once and queried millions of times.

In 2020, Thomas Mueller Graf and Daniel Lemire introduced **Xor Filters** in the *ACM Journal of Experimental Algorithmics*, slashing space overhead from Bloom's 1.44x down to **1.23x**:

$$
\text{bits/item} \approx 1.23 \cdot \log_2(1/\varepsilon)
$$

For an 8-bit fingerprint (`Xor8`, $\varepsilon = 1/256 \approx 0.39\%$), an Xor Filter uses just **9.84 bits per key**, compared to **11.77 bits** for a Bloom filter and **~11.5 bits** for a Cuckoo filter at the same error rate. That is roughly 16.4% less memory than Bloom, with dramatically faster lookups.

### The Linear System and 3-Uniform Hypergraphs

An Xor Filter allocates a flat fingerprint array $B$ of length $m \approx 1.23n + 32$ (for Xor8, $B$ is just a `Uint8Array(m)`).

Each key $x$ in the set hashes to three array indices $h_0(x), h_1(x), h_2(x)$ and an $f$-bit fingerprint $\text{fp}(x)$. During construction, we solve for the entries of $B$ such that every key $x$ in the set satisfies:

$$
B[h_0(x)] \oplus B[h_1(x)] \oplus B[h_2(x)] = \text{fp}(x)
$$

Look at what querying looks like once $B$ is built:

```ts
return (B[h0] ^ B[h1] ^ B[h2]) === fp;
```

That is **3 memory reads, 2 XORs, and 1 equality check**. Zero loops, zero conditional branches, and no reserved "empty" fingerprint value (`fp === 0` is completely valid). For any key *not* in the set, $B[h_0] \oplus B[h_1] \oplus B[h_2]$ behaves like a uniform random $f$-bit integer, colliding with $\text{fp}(y)$ with probability $1/2^f$.

To prevent two hashes of the same key from colliding and canceling each other out ($B[i] \oplus B[i] = 0$), the array $B$ is partitioned into three disjoint segments of equal length `blockLen = Math.ceil((1.23 * n + 32) / 3)`:
- $h_0(x) \in [0, \text{blockLen})$
- $h_1(x) \in [\text{blockLen}, 2 \cdot \text{blockLen})$
- $h_2(x) \in [2 \cdot \text{blockLen}, 3 \cdot \text{blockLen})$

### The Peeling Algorithm: Solving in $O(n)$ Time

Solving $n$ linear equations over $\text{GF}(2)$ via Gaussian elimination would take $O(n^3)$ time, which is unusable for millions of keys. Xor Filters sidestep this with **peeling on a 3-uniform hypergraph**.

Treat the $m$ slots of $B$ as vertices, and each key as a hyperedge connecting $(h_0, h_1, h_2)$. Whenever a vertex has **degree 1** (only one key in the remaining graph touches it), that vertex is a free variable: we can defer its value until last, peel that key off the graph, and decrement the degrees of its other two vertices, which may in turn drop *their* degrees to 1.

```text
Peeling order:
  Find degree-1 vertex v1 ──▶ peel edge k1 ──▶ v2 drops to degree 1 ──▶ peel edge k2 ──▶ ...
  Push onto stack: [(k1, v1), (k2, v2), ...]

Reverse assignment:
  Pop (k_last, v_last): set B[v_last] = fp(k_last) ^ (other two slots)
  ...
  Pop (k1, v1): k1's other two vertices are already finalized, and v1 is never touched again
                set B[v1] = fp(k1) ^ B[other1] ^ B[other2]
```

Why does reverse assignment always work? Because when `(k, v)` was peeled, vertex `v` had degree 1 among all remaining edges. That guarantees **no key popped after `(k, v)` ever touches `v`**. Its other two slots are already settled (or unconstrained and left as `0`), so setting `B[v] = fp(k) ^ B[h0] ^ B[h1] ^ B[h2]` (with `B[v]` initially `0`) locks the equation in permanently.

Let's trace a 3-key toy example on a 6-slot array $B$ (all `0` initially):
- `k0`: positions `[0, 2, 4]`, `fp = 0x11`
- `k1`: positions `[0, 3, 4]`, `fp = 0x22`
- `k2`: positions `[1, 2, 5]`, `fp = 0x33`

Initial degrees: vertex `0` has degree 2 (`k0, k1`); vertex `1` has degree 1 (`k2`); vertex `3` has degree 1 (`k1`); vertex `5` has degree 1 (`k2`).
1. Pick degree-1 vertex `3`, peel `k1`, push `(k1, 3)`. Degrees of `0` and `4` drop by 1, so vertex `0` now has degree 1.
2. Pick vertex `0`, peel `k0`, push `(k0, 0)`. Vertex `2` drops from degree 2 to 1.
3. Pick vertex `1`, peel `k2`, push `(k2, 1)`. All 3 edges peeled!

Now pop in reverse order (`k2`, then `k0`, then `k1`):
1. `(k2, 1)`: `B[1] = 0x33 ^ B[2] ^ B[5] = 0x33 ^ 0 ^ 0 = 0x33`.
2. `(k0, 0)`: `B[0] = 0x11 ^ B[2] ^ B[4] = 0x11 ^ 0 ^ 0 = 0x11`.
3. `(k1, 3)`: `B[3] = 0x22 ^ B[0] ^ B[4] = 0x22 ^ 0x11 ^ 0 = 0x33`.

Verify every key: `k0` gives `B[0]^B[2]^B[4] = 0x11`, `k1` gives `B[0]^B[3]^B[4] = 0x11^0x33^0 = 0x22`, `k2` gives `B[1]^B[2]^B[5] = 0x33`. Every equation holds.

Why the `1.23` multiplier? In random 3-uniform hypergraphs, the 2-core phase transition sits around `1.222`. Below that ratio, a tangled subgraph where every vertex has degree $\ge 2$ almost always survives and blocks peeling. At `1.23n + 32`, peeling succeeds on the first hash seed over 99% of the time; on the rare seed that hits a 2-core cycle, incrementing `seed` and retrying clears it.

Graf and Lemire also used a memory-compression trick during peeling: rather than building an adjacency list per vertex, they keep two `Uint32Array(m)` buffers: `t2count` (vertex degree) and `t2hash` (the **XOR sum of all key indices** incident to that vertex). Removing key `idx` simply decrements `t2count[u]` and executes `t2hash[u] ^= idx`. Whenever `t2count[v]` hits `1`, `t2hash[v]` holds the exact index of the single remaining key!

---

## Pushing Even Closer to 1.0x: Ribbon and Binary Fuse Filters

Xor Filters cut the space tax from 1.44x to 1.23x, but two newer designs squeeze that remaining 23% even further while fixing Xor Filter's relatively high temporary memory footprint during construction.

### Ribbon Filters (RocksDB)

In 2021, Peter Dillinger and the RocksDB team at Meta introduced **Ribbon Filters** (Rapid Incremental Boolean Banding). Ribbon maps each key to a narrow **contiguous band** (typically 64 or 128 bits wide) in a banded linear system, avoiding probes scattered across wide thirds of an array.

Solving a banded system only requires incremental Gaussian elimination inside a sliding window, avoiding Xor Filter's retry loops and pushing space overhead down to **1.05x–1.10x** (around 7.3 bits/key at $\varepsilon = 1\%$, ~24% smaller than Bloom). Lookups read a contiguous 64/128-bit word and run a few bitwise operations. That adds a bit more CPU work than an Xor Filter, a worthwhile trade-off when you are saving DRAM in front of SSDs.

### Binary Fuse Filters (Graf & Lemire, 2022)

In 2022, Graf and Lemire followed up with *Binary Fuse Filters: Fast and Smaller Than Xor Filters*.

The reason Xor Filters stall at 1.23x is that their three hash positions span across giant thirds of the array. Binary Fuse Filters partition the array into many small power-of-2 segments and constrain each key's 3 (or 4) probes to **adjacent segments**.

That simple locality constraint shifts the 2-core threshold dramatically:
- **3-wise Binary Fuse Filter**: drops the multiplier from `1.23` to **`1.125`** (~**9.0 bits/key** at 8-bit fingerprints).
- **4-wise Binary Fuse Filter**: drops it further to **`1.075`** (~**8.6 bits/key** at 8-bit fingerprints, within 0.6 bits of the information-theoretic floor!).

Because probes stay local during peeling, cache locality during construction improves so much that Binary Fuse Filters build *faster* than Xor Filters while using a fraction of the temporary RAM. For static sets today, Binary Fuse is usually the state of the art.

---

## Working TypeScript Implementations: CuckooFilter and Xor8

Below is a self-contained, zero-dependency TypeScript implementation of both structures. It runs directly in Bun, Deno, or Node.js.

### 1. Shared 32-Bit Hash Helpers

JavaScript numbers are 64-bit floats, so bitwise hashing requires `Math.imul` for exact 32-bit multiplication and `>>> 0` to keep results unsigned.

```ts
// Murmur3 32-bit finalizer for strong bit avalanche
function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// Seeded FNV-1a + mix32
function hashStr(str: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return mix32(h);
}
```

### 2. Minimal Cuckoo Filter (`insert`, `has`, `delete`)

```ts
export class CuckooFilter {
  readonly numBuckets: number;
  readonly bucketSize = 4;
  readonly maxKicks = 500;
  readonly table: Uint8Array;
  count = 0;

  constructor(capacity: number) {
    // 4-slot buckets max out around 95.5% load; size for 90% and round up to power of 2
    const minBuckets = Math.ceil(capacity / (this.bucketSize * 0.9));
    let n = 1;
    while (n < minBuckets) n <<= 1;
    this.numBuckets = Math.max(n, 2);
    this.table = new Uint8Array(this.numBuckets * this.bucketSize);
  }

  private fingerprint(key: string): number {
    const fp = hashStr(key, 0x12345678) & 0xff;
    // 0 marks an empty slot, so fingerprints must be non-zero
    return fp === 0 ? 1 : fp;
  }

  private indexHash(key: string): number {
    return hashStr(key, 0x9e3779b9) & (this.numBuckets - 1);
  }

  private altIndex(index: number, fp: number): number {
    // Keep offset non-zero so the alternate bucket never collapses to index itself
    const offset = (mix32(fp) & (this.numBuckets - 1)) || 1;
    return index ^ offset;
  }

  private insertToBucket(bucket: number, fp: number): boolean {
    const base = bucket * this.bucketSize;
    for (let i = 0; i < this.bucketSize; i++) {
      if (this.table[base + i] === 0) {
        this.table[base + i] = fp;
        return true;
      }
    }
    return false;
  }

  private bucketHas(bucket: number, fp: number): boolean {
    const base = bucket * this.bucketSize;
    for (let i = 0; i < this.bucketSize; i++) {
      if (this.table[base + i] === fp) return true;
    }
    return false;
  }

  private removeFromBucket(bucket: number, fp: number): boolean {
    const base = bucket * this.bucketSize;
    for (let i = 0; i < this.bucketSize; i++) {
      if (this.table[base + i] === fp) {
        this.table[base + i] = 0;
        return true;
      }
    }
    return false;
  }

  insert(key: string): boolean {
    const fp = this.fingerprint(key);
    const i1 = this.indexHash(key);
    const i2 = this.altIndex(i1, fp);

    if (this.insertToBucket(i1, fp) || this.insertToBucket(i2, fp)) {
      this.count++;
      return true;
    }

    // Both candidate buckets are full; start the eviction loop
    let idx = Math.random() < 0.5 ? i1 : i2;
    let curFp = fp;
    for (let n = 0; n < this.maxKicks; n++) {
      const slot = Math.floor(Math.random() * this.bucketSize);
      const pos = idx * this.bucketSize + slot;
      const evicted = this.table[pos];
      this.table[pos] = curFp;
      curFp = evicted;

      // Relocate without the original key using only idx and curFp
      idx = this.altIndex(idx, curFp);
      if (this.insertToBucket(idx, curFp)) {
        this.count++;
        return true;
      }
    }
    return false;
  }

  has(key: string): boolean {
    const fp = this.fingerprint(key);
    const i1 = this.indexHash(key);
    const i2 = this.altIndex(i1, fp);
    return this.bucketHas(i1, fp) || this.bucketHas(i2, fp);
  }

  delete(key: string): boolean {
    const fp = this.fingerprint(key);
    const i1 = this.indexHash(key);
    const i2 = this.altIndex(i1, fp);
    if (this.removeFromBucket(i1, fp) || this.removeFromBucket(i2, fp)) {
      this.count--;
      return true;
    }
    return false;
  }
}
```

### 3. Minimal Xor8 Filter (`buildXor8`, `containsXor8`)

Always deduplicate `keys` before peeling. Duplicate keys produce identical hyperedges whose vertices can never drop below degree 2, which would trap the builder in an infinite seed retry loop.

```ts
export interface Xor8Filter {
  readonly B: Uint8Array;
  readonly blockLen: number;
  readonly seed: number;
}

function getXorPositions(key: string, blockLen: number, seed: number): [number, number, number] {
  const h = hashStr(key, seed);
  const h0 = h % blockLen;
  const h1 = blockLen + (mix32(h ^ 0x9e3779b9) % blockLen);
  const h2 = 2 * blockLen + (mix32(h ^ 0x85ebca6b) % blockLen);
  return [h0, h1, h2];
}

export function buildXor8(keys: string[]): Xor8Filter {
  const unique = Array.from(new Set(keys));
  const n = unique.length;
  const blockLen = Math.ceil((1.23 * n + 32) / 3);
  const m = blockLen * 3;

  let seed = 0;
  while (true) {
    const t2count = new Uint32Array(m);
    const t2hash = new Uint32Array(m);

    // 1. Build hypergraph: track degree and XOR sum of incident key indices
    for (let i = 0; i < n; i++) {
      const [h0, h1, h2] = getXorPositions(unique[i], blockLen, seed);
      t2count[h0]++;
      t2hash[h0] ^= i;
      t2count[h1]++;
      t2hash[h1] ^= i;
      t2count[h2]++;
      t2hash[h2] ^= i;
    }

    // 2. Collect all degree-1 vertices
    const alone: number[] = [];
    for (let v = 0; v < m; v++) {
      if (t2count[v] === 1) alone.push(v);
    }

    // 3. Peel edges off the hypergraph
    const stack: Array<[number, number]> = [];
    while (alone.length > 0) {
      const v = alone.pop()!;
      if (t2count[v] !== 1) continue; // May have dropped to 0 in an earlier step

      const keyIdx = t2hash[v]; // When degree === 1, the XOR sum IS the single key index
      stack.push([keyIdx, v]);

      const [h0, h1, h2] = getXorPositions(unique[keyIdx], blockLen, seed);
      for (const u of [h0, h1, h2]) {
        t2count[u]--;
        t2hash[u] ^= keyIdx;
        if (t2count[u] === 1) alone.push(u);
      }
    }

    // 4. If all n edges peeled cleanly, assign values in reverse order
    if (stack.length === n) {
      const B = new Uint8Array(m);
      for (let i = stack.length - 1; i >= 0; i--) {
        const [keyIdx, targetV] = stack[i];
        const [h0, h1, h2] = getXorPositions(unique[keyIdx], blockLen, seed);
        const fp = hashStr(unique[keyIdx], seed + 1) & 0xff;
        // B[targetV] is currently 0, so XORing all three positions equals XORing the other two
        B[targetV] = fp ^ B[h0] ^ B[h1] ^ B[h2];
      }
      return { B, blockLen, seed };
    }

    // Hit a 2-core cycle; retry with the next seed
    seed++;
  }
}

export function containsXor8(filter: Xor8Filter, key: string): boolean {
  const [h0, h1, h2] = getXorPositions(key, filter.blockLen, filter.seed);
  const fp = hashStr(key, filter.seed + 1) & 0xff;
  return (filter.B[h0] ^ filter.B[h1] ^ filter.B[h2]) === fp;
}
```

Running both implementations in Bun against 10,000 inserted keys and 10,000 negative probes:
- **Xor8**: allocated 12,333 slots (**9.87 bits/key**), peeled on `seed = 0`, 0 false negatives, **0.410%** false-positive rate (theoretical $1/256 \approx 0.391\%$).
- **CuckooFilter**: allocated 4,096 4-slot buckets (61% load factor), 0 false negatives, **1.920%** false-positive rate, and cleanly deleted the first 5,000 keys.

---

## Head-to-Head Comparison and Engineering Rules of Thumb

Here is how the five filters stack up at a comparable ~0.39% false-positive rate (8-bit fingerprints):

| Filter | Space (@ $\varepsilon \approx 0.39\%$) | Mutable? | Safe Delete? | Cache Misses / Query | Build Time & Characteristics |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Bloom Filter** | ~11.54 bits/key ($1.44\times$) | Yes (set bits) | No | $k \approx 8$ random bit reads | $O(n)$, streaming-friendly, supports bitwise OR union |
| **Counting Bloom** | ~46.16 bits/key ($4\times$) | Yes (inc/dec) | Yes | $k \approx 8$ random reads | $O(n)$, 4x memory bloat, counter overflow risk |
| **Cuckoo Filter** | ~11.52 bits/key (8-bit fp) | Yes (up to 95.5% load) | Yes (watch duplicates) | At most 2 cache lines (2 buckets) | Amortized $O(1)$ insert, kick-loop tail latency near full |
| **Xor8 Filter** | ~9.84 bits/key ($1.23\times$) | No (static) | No | 3 random reads + 2 XORs, branchless | $O(n)$ peeling, higher peak temp RAM during build |
| **Binary Fuse (3-wise)** | ~9.00 bits/key ($1.125\times$) | No (static) | No | 3 local reads + 2 XORs, branchless | $O(n)$ segmented peeling, low temp RAM, fastest build |

A few practical rules of thumb when choosing between them in production:

1. **Static, read-only sets: default to Binary Fuse or Xor Filter.** For SSTable block indexes, edge-cached blocklists, or offline deduplication sets that never mutate after creation, Binary Fuse and Xor8 cut memory by 15%–22% over Bloom while capping cache misses at 3 branchless reads.
2. **Dynamic sets that require deletions: choose Cuckoo Filter.** Active session blocklists, sliding-window rate limiters, and mutable caches are natural fits. Keep target load factor under 85%–90% to avoid `maxKicks = 500` tail spikes, deduplicate keys before `insert`, and never call `delete` on keys you are not sure were inserted.
3. **When is a plain Bloom Filter still the right tool?** Two cases: when you need **lossless union via bitwise OR** across shards (neither Cuckoo nor Xor supports bitwise merging), or when you have no idea how large the stream will grow and want single-pass streaming inserts without rebuilding.

When picking between them, check three constraints first: whether the set mutates after creation, your target false-positive rate, and how much temporary RAM you can spare during builds.

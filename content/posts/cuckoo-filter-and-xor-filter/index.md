---
id: "post-cuckoo-xor-filter"
type: "post"
slug: "cuckoo-filter-and-xor-filter"
locale: "zh-CN"
title: "比布隆过滤器更省内存：Cuckoo Filter 与 Xor Filter 原理拆解"
summary: "从布隆过滤器的删除困境、1.44 倍空间税与缓存不友好谈起，深入拆解 Cuckoo Filter 的部分键布谷鸟哈希、Xor Filter 的 3-均匀超图剥皮算法，以及 Binary Fuse Filter 如何把空间压到 1.12 倍下界，并附带完整可运行的 TypeScript 实现。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "数据结构"
  - "布隆过滤器"
  - "哈希"
createdAt: "2026-05-21T16:40:00.000Z"
updatedAt: "2026-05-21T16:40:00.000Z"
publishedAt: "2026-05-21T16:40:00.000Z"
---

做后端和存储系统时，只要碰到“判断一个 Key 在不在大集合里”且能容忍一点点误判，绝大多数人的条件反射都是上布隆过滤器（Bloom Filter）。它足够简单，几十行代码就能搓出来，面试里也常被当成标准答案。

但真把布隆过滤器放到内存吃紧、并发又高的线上服务里，用久了就会发现三个绕不开的痛点。

第一是**没法安全删除**。标准布隆过滤器底层是一条位数组（bit array），插入一个元素就把 $k$ 个哈希位置置为 `1`。你想删掉一个元素时，绝不能直接把那几个 bit 清零，因为别的 Key 很可能也映射到了同一个位置。工程上常见的妥协是换成计数布隆过滤器（Counting Bloom Filter），把每个 bit 扩成 4 bit 的小计数器，代价是内存直接膨胀 **4 倍**，还得提防计数器溢出。

第二是**44% 的空间税**。信息论告诉我们，要在允许 $\varepsilon$ 误判率的前提下表示一个集合，每个元素至少需要 $\log_2(1/\varepsilon)$ bit 的信息量。但标准布隆过滤器无论你把哈希函数个数 $k$ 调得多么完美，它实际消耗的空间下界永远卡在信息论下界的 1.44 倍以上。

为什么会有这 44% 的固定损耗？简单推一下就清楚了。往长度为 $m$ 的位数组里插入 $n$ 个元素、每个元素映射 $k$ 个位置后，某一位依然为 `0` 的概率是：

$$
p = \left(1 - \frac{1}{m}\right)^{kn} \approx e^{-kn/m}
$$

最优设计下，位数组里 `0` 和 `1` 各占一半（即 $p = 0.5$，此时信息熵最大），由此反推出最优哈希次数 $k = \ln 2 \cdot (m/n)$。此时一个不存在的 Key 恰好撞上 $k$ 个位置全为 `1` 的误判率是 $\varepsilon = (1 - p)^k = (0.5)^k$。两边取对数，就能得到布隆过滤器的空间下界：

$$
\frac{m}{n} = \frac{k}{\ln 2} = \frac{\log_2(1/\varepsilon)}{\ln 2} \approx 1.4427 \cdot \log_2(1/\varepsilon)
$$

算一笔账：如果要求误判率 $\varepsilon = 0.1\%$（大约 $1/1024$），信息论下界是 10 bit/key，布隆过滤器却要吃掉 **14.4 bit/key**。如果集合里有 10 亿个 Key，这多出来的 4.4 bit 就是整整 550 MB 的纯开销。

第三是**对 CPU 缓存极不友好**。每次查询都要算 $k$ 个独立的哈希位置，然后在几十兆甚至几百兆的内存里随机跳着读 $k$ 次。当 $\varepsilon = 0.1\%$ 时，$k = 10$。现代 CPU 的缓存行（Cache Line）通常是 64 字节，哪怕你只需要读取其中的 1 个 bit，内存控制器也得把一整条 64 字节的缓存行拉进 L1/L2 缓存。只要过滤器体积超过 CPU 的 L3 缓存（比如几百 MB），一次 `has(key)` 操作大概率会触发 10 次 L3 Cache Miss。算 10 次哈希可能只要十几纳秒，但等 10 次主存随机访问往往要耗掉几百纳秒，甚至超过一次简单的业务逻辑。

过去十年里，学术界和工业界拿出了几套非常漂亮的替代方案，其中最值得掌握的是 **Cuckoo Filter（布谷鸟过滤器）**、**Xor Filter（异或过滤器）**，以及它们最新的继任者 **Ribbon Filter** 和 **Binary Fuse Filter**。它们有的解决了动态删改问题，有的把内存压到了接近信息论极限的 1.12 倍，而且查询几乎只需要 1 到 3 次缓存访问。

下面我们把这几个结构一层层拆开看，最后再用 TypeScript 手写一套能直接跑的 Cuckoo Filter 和 Xor8 Filter。

---

## Cuckoo Filter：把指纹塞进 4 槽位桶，用异或解决“无原 Key 踢人”

2014 年，CMU 和 Intel 的研究者在 CoNEXT 上发了那篇著名的论文《Cuckoo Filter: Practically Better Than Bloom》。它换了个思路：与其把单个 bit 撒到整张位图里，不如在哈希表里**直接存元素的短指纹（fingerprint）**。

Cuckoo Filter 的底层是一个桶数组（Bucket Array）。每个桶里有固定数量的槽位（工程上几乎统一取 $b = 4$ 个槽位），每个槽位存一个长度固定为 $f$ bit 的指纹（比如 8 bit，占 1 字节）。

```text
Bucket 0: [ fp=0x4A | fp=0x91 |   0x00  |   0x00  ]
Bucket 1: [ fp=0xF3 |   0x00  |   0x00  |   0x00  ]
...
Bucket N: [ fp=0x12 | fp=0x8C | fp=0x7E | fp=0x05 ]
```

在标准布谷鸟哈希（Cuckoo Hashing）里，每个 Key 有两个候选桶 $i_1$ 和 $i_2$。插入时只要其中一个桶有空位就放进去；如果两个桶都满了，就随机踢出一个现有的元素，把新元素塞进去，再把被踢出来的那个倒霉蛋放到它自己的另一个候选桶里。

流程看着简单，但立刻会卡在一个问题上：**过滤器里根本不存原始 Key，只存了 8 bit 的指纹！**

当你从桶 `i1` 里踢出一个指纹 `fp` 时，你手里只有当前桶的下标 `i1` 和指纹 `fp`，你不知道这个指纹当初是由哪个 `"user:9527"` 算出来的。那你怎么知道它的另一个候选桶 `i2` 在哪？

### Partial-Key Cuckoo Hashing 的巧思

论文用**部分键布谷鸟哈希（Partial-Key Cuckoo Hashing）**解开了这个问题。两个候选桶的下标通过指纹的哈希值做异或（XOR）关联起来：

$$
i_1 = \text{hash}(x) \pmod{N}
$$

$$
i_2 = i_1 \oplus (\text{hash}(\text{fp}) \pmod{N})
$$

因为异或满足自反性（$A \oplus B \oplus B = A$），神奇的事情发生了：

- 如果一个元素当前住在 $i_1$，用 $i_1 \oplus \text{hash}(\text{fp})$ 算出来的就是 $i_2$；
- 如果它当前住在 $i_2$，用 $i_2 \oplus \text{hash}(\text{fp})$ 算出来的恰好就是 $i_1$！

也就是说，不管这个指纹是刚来的还是已经被踢了十几次，**只要知道它现在待的桶编号和它自己的指纹值，就能原地算出它的备用桶编号**，完全不需要原始 Key 参与。

写这段代码时有两个必须注意的工程细节：

1. **桶数量 $N$ 必须是 2 的幂**。只有这样，`hash(fp) & (N - 1)` 的结果才一定落在 `[0, N - 1]` 之间，异或之后才不会越界。如果不是 2 的幂，异或出来的下标可能大于等于 $N$，一旦再对 $N$ 取模，异或的可逆性就彻底破坏了。
2. **指纹不能等于 0**，且 `hash(fp) & (N - 1)` 也不能等于 0。我们通常用 `0` 表示“空槽位”，如果某个 Key 算出来的指纹刚好是 `0`，就得强制把它改成 `1`（损失极微小的一点熵，8 bit 下从 256 个值变成 255 个）。另外，如果 `hash(fp) & (N - 1)` 刚好算出来是 `0`，那 $i_2 = i_1 \oplus 0 = i_1$，两个候选桶退化成同一个桶，所以工程上通常写成 `(mix32(fp) & (N - 1)) || 1`，确保偏移量至少为 1。

### 踢出循环与负载极限

当 $i_1$ 和 $i_2$ 的 4 个槽位全满时，Cuckoo Filter 会进入踢出循环（Eviction Loop）：随机挑一个桶，随机踢出一个槽位里的指纹，放到它的备用桶里。如果备用桶也满了，就继续踢，直到找到空位，或者达到最大踢出次数上限（论文推荐 `maxKicks = 500`）。

举个具体的例子感受一下这个过程。假设桶数 $N = 8$，新 Key 算出的指纹是 `0x4A`，候选桶是 `3` 和 `5`，但这两个桶都已经塞满了 4 个指纹：

```text
1. 插入 fp=0x4A，选中 Bucket 3，随机踢出槽位 1 的 fp=0x91：
   Bucket 3: [ 0x12 | 0x4A (新) | 0x7E | 0x05 ]   ──踢出 0x91──▶
2. 不需要原 Key，用当前桶号 3 和 0x91 算备用桶：
   假设 hash(0x91) & 7 = 4，那么备用桶 = 3 ^ 4 = 7
3. 检查 Bucket 7，发现还有空位，直接安顿：
   Bucket 7: [ 0xC3 | 0x91 (落户) | 0x00 | 0x00 ]
```

哪怕 `0x91` 后面又把 Bucket 7 里的 `0xC3` 踢出去，下一次也只需要拿 `7 ^ (hash(0xC3) & 7)` 继续找下一个桶，整条链条完全自洽。

为什么是 4 个槽位配 500 次踢出？因为理论和实验都证明，当每个桶有 4 个槽位、每个元素有 2 个候选桶时，整张表的最大安全负载因子（load factor）高达 **95.5%**。如果是 2 槽位桶，负载极限只有 85% 左右；改成 8 槽位虽然能到 98%，但每次查询要多扫一倍槽位，还会拉高误判率。4 槽位正好是缓存行对齐（4 字节或 8 字节一次读完）、高负载率和低误判率之间的甜点。

如果真的踢满 500 次还没找到空位，说明表已经逼近 95.5% 的极限，或者局部形成了死循环，此时 `insert` 必须返回 `false`，由上层决定扩容或重建。

### 删除能力与一个容易踩的坑

在 Cuckoo Filter 里删除一个元素非常简单：去 $i_1$ 和 $i_2$ 里找一遍有没有相同的 `fp`，找到就把它清成 `0`（注意只删一个匹配项就立刻返回）。

但这里藏着一个很多人文档里不写、线上却很容易踩的坑：**重复插入陷阱（Duplicate Insertion Caveat）**。

在布隆过滤器里，同一个 Key 插 1 次和插 100 次没有任何区别，置为 1 的还是那几个 bit。但在 Cuckoo Filter 里，`insert` 不会检查是否已经存在，你插两次 `"order:1001"`，它就会在桶里占掉两个槽位。如果你不小心对同一个 Key 连续插了 9 次，由于一个 Key 最多只有 $i_1$ 和 $i_2$ 两个桶（一共 $2 \times 4 = 8$ 个槽位），第 9 次插入时它自己就把自己彻底堵死了，即便整张表总负载才 1%，也会触发 500 次踢出后失败！

另一个副作用是**误删风险**：如果你试图删除一个**根本没插入过**的 Key，而恰好表里另一个不相干的 Key 跟它撞了同样的指纹和候选桶，你的 `delete` 操作就会把那个无辜的 Key 删掉，直接破坏“零漏报（Zero False Negatives）”的承诺。因此，Cuckoo Filter 的删除前提是：**业务层必须保证只删除确实插入过的元素，且尽量避免重复插入同一个 Key。**

### 空间对比：什么时候比布隆过滤器更省？

很多人以为 Cuckoo Filter 永远比 Bloom Filter 省内存，其实不是。我们来算一下账。

查询 Cuckoo Filter 时，我们要在 2 个桶共 $2b = 8$ 个槽位里比对指纹。只要这 8 个槽位里有一个跟目标指纹撞车，就会产生误判。当表接近满载时，总误判率大约是：

$$
\varepsilon \approx 1 - \left(1 - \frac{1}{2^f}\right)^{2b} \approx \frac{2b}{2^f} = \frac{8}{2^f}
$$

反过来解出需要的指纹位数 $f$：

$$
f \approx \log_2(1/\varepsilon) + \log_2(2b) = \log_2(1/\varepsilon) + 3
$$

再算上 95.5% 的负载因子（也就是大约 4.7% 的空槽位浪费），Cuckoo Filter 实际每个元素占用的 bit 数是：

$$
\text{bits/item} \approx \frac{\log_2(1/\varepsilon) + 3}{0.955}
$$

对比一下布隆过滤器的 $1.4427 \cdot \log_2(1/\varepsilon)$：

- 当 $\varepsilon = 5\%$（要求很宽松）时：Bloom 需要 $1.44 \times 4.32 \approx 6.2$ bit，Cuckoo 需要 $(4.32 + 3)/0.955 \approx 7.7$ bit。**此时 Bloom 更省**。
- 当 $\varepsilon = 3\%$ 左右时，两条线交叉。
- 当 $\varepsilon = 0.1\%$ 时：Bloom 需要 **14.4 bit**，Cuckoo 需要 $(10 + 3)/0.955 \approx \mathbf{13.6\text{ bit}}$。
- 当 $\varepsilon = 0.01\%$ 时：Bloom 需要 **19.2 bit**，Cuckoo 需要 $(13.3 + 3)/0.955 \approx \mathbf{17.1\text{ bit}}$。

也就是说，**只要目标误判率低于 3%，Cuckoo Filter 在空间上就开始反超布隆过滤器**；而且别忘了，它还白送了删除能力和最多 2 次缓存行访问的查询速度。

---

## Xor Filter：静态集合的极致，1.23 倍下界与零分支查询

Cuckoo Filter 解决了很多问题，但它为了支持动态插入和删除，付出了两笔隐性成本：一是 4.5% 左右的空槽位浪费，二是那额外的 `+3` bit 指纹开销（因为要和 8 个槽位比对）。

如果我们的业务场景**根本不需要动态增删**呢？比如 LSM-Tree（RocksDB / Pebble）里落盘不可变的 SSTable 索引、静态的恶意 URL 黑名单、只读的离线词库。这类数据集一旦生成就不会再改，查询次数远远大于构建次数。

2020 年，Thomas Mueller Graf 和 Daniel Lemire 在《ACM Journal of Experimental Algorithmics》发表了 **Xor Filter**，直接把静态过滤器的空间税从 1.44 倍砍到了 **1.23 倍**：

$$
\text{bits/item} \approx 1.23 \cdot \log_2(1/\varepsilon)
$$

对于最常用的 8-bit 指纹版本（Xor8，误判率 $\varepsilon = 1/256 \approx 0.39\%$），Xor8 只需要 **9.84 bit/key**；同等误判率下，布隆过滤器需要 **11.77 bit/key**，Cuckoo Filter 需要约 **11.5 bit/key**。Xor8 直接省下了接近 17% 的内存，而且查询速度更快。

### 核心方程组与 3-均匀超图

Xor Filter 走了一条完全不同的路：它开一个长度为 $m \approx 1.23n + 32$ 的指纹数组 $B$（对于 Xor8，$B$ 就是个 `Uint8Array(m)`），但不把指纹直接放进去。

对集合里的每个元素 $x$，用三个独立的哈希函数算出三个位置 $h_0(x), h_1(x), h_2(x)$。我们要求在构建阶段填好数组 $B$，使得集合里的**每一个**元素 $x$ 都满足：

$$
B[h_0(x)] \oplus B[h_1(x)] \oplus B[h_2(x)] = \text{fp}(x)
$$

先看查询阶段怎么跑：要判断 $y$ 在不在集合里，只需算出 $h_0(y), h_1(y), h_2(y)$ 和 $\text{fp}(y)$，然后执行一次：

```ts
return (B[h0] ^ B[h1] ^ B[h2]) === fp;
```

只有 **3 次内存读取、2 次异或、1 次相等判断**。没有循环，没有 `if-else` 分支，甚至因为没有“空槽位”的概念，指纹 $\text{fp}$ 等于 `0` 也完全合法，连判断是否为 0 的分支都省了。对于不在集合里的元素，$(B[h_0] \oplus B[h_1] \oplus B[h_2])$ 表现得像一个均匀分布的随机 $f$-bit 整数，撞上 $\text{fp}(y)$ 的概率正好是 $1 / 2^f$。

工程上还有一个小技巧：为了防止某个倒霉的 Key 算出来 $h_0(x) = h_1(x)$（如果相等，两个数异或就直接抵消成 0 了），通常会把数组 $B$ 均分成 3 个互不重叠的分段（block），每个分段长度 `blockLen = Math.ceil((1.23 * n + 32) / 3)`：
- $h_0(x) \in [0, \text{blockLen})$
- $h_1(x) \in [\text{blockLen}, 2 \cdot \text{blockLen})$
- $h_2(x) \in [2 \cdot \text{blockLen}, 3 \cdot \text{blockLen})$

这样三个下标在物理上绝对不可能碰撞。

### 剥皮算法（Peeling）：如何 $O(n)$ 解开方程组

问题来了：有 $n$ 个方程，每个方程牵扯到 3 个未知数，怎么快速把数组 $B$ 解出来？用 $\text{GF}(2)$ 上的高斯消元当然能解，但时间复杂度是 $O(n^3)$，100 万个 Key 能算到地老天荒。

Xor Filter 用的是**3-均匀超图上的剥皮算法（Peeling on a 3-Uniform Hypergraph）**。

把数组 $B$ 的 $m$ 个槽位看成图上的 $m$ 个顶点，每个 Key 看成一条同时连着 $h_0, h_1, h_2$ 三个顶点的“超边”。如果某个顶点当前只连着 **1 条边**（度数为 1），那它就是解方程时的绝佳突破口，因为整张表里只有这一个 Key 用到了这个顶点，我们完全可以把这个顶点的值留到最后再定！

于是剥皮过程就像剥洋葱一样展开：

1. 统计每个顶点的度数（被多少个 Key 引用）。
2. 把所有度数为 1 的顶点放进队列 `alone`。
3. 每次从队列里取出一个度数为 1 的顶点 `v`，找到连着它的那个唯一 Key `x`：
   - 把 `(x, v)` 压入栈 `stack`；
   - 把边 `x` 从图里“剥掉”，也就是把 `x` 连着的另外两个顶点的度数各减 1；
   - 如果那两个顶点里谁的度数也降到了 1，就顺手塞进 `alone` 队列继续剥。

```text
剥皮顺序 (Peeling):
  找到度数=1的顶点 v1 ──▶ 剥掉边 k1 ──▶ 顶点 v2 度数降为1 ──▶ 剥掉边 k2 ──▶ ...
  入栈: [(k1, v1), (k2, v2), ...]

逆序赋值 (Reverse Assignment):
  先弹出 (k_last, v_last): B[v_last] 设为 fp(k_last) ^ 另外两个位置
  ...
  最后弹出 (k1, v1): 此时 k1 的另外两个顶点早已定死，v1 以后再也不会被碰到
                     直接令 B[v1] = fp(k1) ^ B[另外两个位置]
```

**逆序赋值**的正确性一眼就能看穿：当栈顶元素 `(k, v)` 被弹出时，顶点 `v` 在当初剥皮的那一刻就已经只剩 `k` 这一条边了，这意味着**栈里排在它后面的所有 Key，绝对不可能再引用到顶点 `v`**！所以此时我们放心地把 `B[v]` 赋值成 `fp(k) ^ B[other1] ^ B[other2]`（因为 `B[v]` 初始为 0，在代码里直接写 `fp(k) ^ B[h0] ^ B[h1] ^ B[h2]` 就等价于异或另外两个位置），这个等式就永远成立，再也不会被后续步骤破坏。

用个只有 3 个 Key 的玩具例子手算一遍，整个过程会彻底透明。假设数组 $B$ 有 6 个槽位（初始全 `0`），3 个 Key 的哈希位置和指纹分别是：
- `k0`：位置 `[0, 2, 4]`，指纹 `0x11`
- `k1`：位置 `[0, 3, 4]`，指纹 `0x22`
- `k2`：位置 `[1, 2, 5]`，指纹 `0x33`

第一步统计度数：顶点 `0`（被 `k0, k1` 共用）度数为 2；顶点 `1`（只被 `k2` 用）度数为 1；顶点 `3`（只被 `k1` 用）度数为 1；顶点 `5`（只被 `k2` 用）度数为 1。
- 先挑度数为 1 的顶点 `3`，剥掉 `k1`，入栈 `(k1, 3)`。此时顶点 `0` 和 `4` 的度数各减 1，顶点 `0` 度数变成 1！
- 接着挑顶点 `0`，剥掉 `k0`，入栈 `(k0, 0)`。顶点 `2` 的度数从 2 降为 1。
- 最后挑顶点 `1`（或 `2`/`5`），剥掉 `k2`，入栈 `(k2, 1)`。全部 3 条边剥光！

现在按栈的逆序（先 `k2`，再 `k0`，最后 `k1`）回填数组 $B$：
1. 弹出 `(k2, 1)`：`B[1] = 0x33 ^ B[2] ^ B[5] = 0x33 ^ 0 ^ 0 = 0x33`。
2. 弹出 `(k0, 0)`：`B[0] = 0x11 ^ B[2] ^ B[4] = 0x11 ^ 0 ^ 0 = 0x11`。注意刚才 `B[1]` 的改动跟 `k0` 毫无关系。
3. 弹出 `(k1, 3)`：`B[3] = 0x22 ^ B[0] ^ B[4] = 0x22 ^ 0x11 ^ 0 = 0x33`。

回过头验算一下：`k0` 异或 `B[0]^B[2]^B[4] = 0x11`，`k1` 异或 `B[0]^B[3]^B[4] = 0x11^0x33^0 = 0x22`，`k2` 异或 `B[1]^B[2]^B[5] = 0x33`。三个方程严丝合缝，一次解完。

至于为什么系数必须是 `1.23`？这是随机超图理论里的一个经典相变点（2-core threshold）。当槽位数 $m$ 与边数 $n$ 的比值小于约 `1.222` 时，图里大概率会剩下一团每个顶点度数都 $\ge 2$ 的死结（称为 2-core），剥皮算法会卡住；而一旦比值达到 `1.23`（再加上 32 个冗余槽位兜底小数据集），剥皮成功的概率超过 99%。万一哪次运气差真的卡住了，只需把哈希 `seed` 加 1 重试一次，几乎总能在下一轮顺利剥干净。

另外，Graf 和 Lemire 在实现剥皮时用了一个极省内存的技巧：在统计顶点度数时，并不需要真的建一个“顶点 -> Key 列表”的邻接表（那样内存会爆炸）。他们只开两个长度为 $m$ 的 `Uint32Array`：`t2count` 存度数，`t2hash` 存连在这个顶点上的**所有 Key 下标的异或和**。每剥掉一条边 `idx`，就把 `t2hash[u] ^= idx`、`t2count[u]--`。当某个顶点的 `t2count[v]` 降到 `1` 时，`t2hash[v]` 里剩下的数字**恰好就是唯一那条边的 `idx`**！这个小技巧在下面的 TypeScript 代码里也会完整体现。

---

## 继续压榨：Ribbon Filter 与 Binary Fuse Filter

Xor Filter 把静态集合的系数压到了 1.23，但故事并没有结束。距离信息论的 1.0 下界还有 23% 的空间，而且 Xor Filter 构建时需要维护两个长度为 $1.23n$ 的 `Uint32Array`（外加输入数组），峰值临时内存能达到每个 Key 二十多字节，构建百万级以上的大表时开销不小。

过去几年，工业界和学术界又往前推进了两步，诞生了两个更狠的后继者。

### Ribbon Filter（RocksDB 生产主力）

2021 年，Meta 的 RocksDB 团队和 Peter Dillinger 等人提出了 **Ribbon Filter**（Rapid Incremental Boolean Banding）。它把每个 Key 映射到线性方程组里的一条**连续窄带（band）**，宽度通常只有 64 或 128 bit。

因为方程组变成了带状稀疏矩阵，解方程只需要在局部小窗口里做类似高斯消元的增量行化简，不仅不需要像 Xor Filter 那样面对失败重试的风险，还能把空间开销压到 **1.05x 到 1.1x** 左右（比如在 1% 误判率下只要 7.3 bit/key，比 Bloom 省了近 24%）。代价是查询时要读一个连续的 64/128 bit 块并做几条位运算，CPU 指令数比 Xor Filter 略多一点，但在 SSD I/O 面前这点 CPU 开销完全可以忽略。

### Binary Fuse Filter（Graf & Lemire, 2022）

2022 年，Xor Filter 的原作者 Graf 和 Lemire 又发了一篇《Binary Fuse Filters: Fast and Smaller Than Xor Filters》，直接对自己的前作动了刀子。

Xor Filter 之所以卡在 1.23，是因为它的 3 个哈希位置跨越了整个大数组的三分之一，超图过于“松散”。Binary Fuse Filter 改成了**分段局部化**：把数组切成许多长度为 $2^k$ 的小段（segment），让每个 Key 的 3 个（或 4 个）哈希位置只落在相邻的 3 个（或 4 个）段里。

别小看这个改动，它直接改变了随机超图的 2-core 相变阈值：
- **3-wise Binary Fuse Filter**：空间系数从 `1.23` 暴降到 **`1.125`**（8-bit 指纹只要 **9.0 bit/key**）。
- **4-wise Binary Fuse Filter**：空间系数进一步压到 **`1.075`**（8-bit 指纹只要 **8.6 bit/key**，距离理论极限 8.0 bit 只差 0.6 bit）。

实际跑起来还有个意外收获：因为位置被限制在局部窗口里，构建时的缓存局部性大幅提升，峰值临时内存降到了 Xor Filter 的几分之一，构建速度反而比 Xor Filter 还要快，查询依然是零分支的 3 次（或 4 次）读内存加异或。目前如果你要给静态大集合做过滤器，Binary Fuse Filter 基本上就是当前的最优解。

---

## 动手写一遍：TypeScript 实现 Cuckoo Filter 与 Xor8 Filter

纸上谈兵不如直接看代码。下面是一份零外部依赖、可以直接在 Node.js / Bun / Deno 里跑起来的 TypeScript 实现，包含两个核心数据结构：

1. `CuckooFilter`：4 槽位桶、8-bit 非零指纹、`i1 ^ hash(fp)` 原地重定位、`maxKicks = 500`，支持 `insert`、`has`、`delete`。
2. `buildXor8` / `containsXor8`：基于 `t2count` + `t2hash` 异或压缩的 3-均匀超图剥皮构建器，以及零分支的 3 读 2 异或查询。

### 1. 公共 32-bit 哈希工具

JavaScript/TypeScript 里的数字默认是 64 位双精度浮点，做位运算时必须小心翼翼地用 `Math.imul` 做 32 位整数乘法，并在结尾用 `>>> 0` 转成无符号 32 位整数，否则高位溢出或者符号位翻转会把哈希分布全搞乱。

```ts
// Murmur3 32-bit finalizer：让低位和高位充分混合（雪崩效应）
function mix32(h: number): number {
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

// 带种子的 FNV-1a + mix32
function hashStr(str: string, seed: number): number {
  let h = (0x811c9dc5 ^ seed) >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return mix32(h);
}
```

### 2. Cuckoo Filter 完整实现

```ts
export class CuckooFilter {
  readonly numBuckets: number;
  readonly bucketSize = 4;
  readonly maxKicks = 500;
  readonly table: Uint8Array;
  count = 0;

  constructor(capacity: number) {
    // 4 槽位桶理论负载上限约 95.5%，按 90% 预留并向上取整到 2 的幂
    const minBuckets = Math.ceil(capacity / (this.bucketSize * 0.9));
    let n = 1;
    while (n < minBuckets) n <<= 1;
    this.numBuckets = Math.max(n, 2);
    this.table = new Uint8Array(this.numBuckets * this.bucketSize);
  }

  private fingerprint(key: string): number {
    const fp = hashStr(key, 0x12345678) & 0xff;
    // 0 代表空槽位，指纹必须非零
    return fp === 0 ? 1 : fp;
  }

  private indexHash(key: string): number {
    return hashStr(key, 0x9e3779b9) & (this.numBuckets - 1);
  }

  private altIndex(index: number, fp: number): number {
    // 确保偏移量不为 0，防止备用桶退化成自身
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

    // 两个候选桶都满，开始随机踢出循环
    let idx = Math.random() < 0.5 ? i1 : i2;
    let curFp = fp;
    for (let n = 0; n < this.maxKicks; n++) {
      const slot = Math.floor(Math.random() * this.bucketSize);
      const pos = idx * this.bucketSize + slot;
      const evicted = this.table[pos];
      this.table[pos] = curFp;
      curFp = evicted;

      // 无需原 Key，直接用当前桶下标和被踢出的指纹算备用桶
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

### 3. Xor8 Filter 构建与查询实现

注意构建阶段一定要先对输入 Key 去重（`Array.from(new Set(keys))`）。如果在超图里把完全相同的两条边插两次，这两个 Key 对应的三个顶点完全重合，度数永远大于等于 2，剥皮算法就会卡死在无限重试里。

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

    // 1. 建图：记录每个顶点的度数与关联 Key 下标的异或和
    for (let i = 0; i < n; i++) {
      const [h0, h1, h2] = getXorPositions(unique[i], blockLen, seed);
      t2count[h0]++;
      t2hash[h0] ^= i;
      t2count[h1]++;
      t2hash[h1] ^= i;
      t2count[h2]++;
      t2hash[h2] ^= i;
    }

    // 2. 收集所有度数为 1 的自由顶点
    const alone: number[] = [];
    for (let v = 0; v < m; v++) {
      if (t2count[v] === 1) alone.push(v);
    }

    // 3. 剥皮（Peeling）
    const stack: Array<[number, number]> = [];
    while (alone.length > 0) {
      const v = alone.pop()!;
      if (t2count[v] !== 1) continue; // 可能在之前的步骤里已被降为 0

      const keyIdx = t2hash[v]; // 度数为 1 时，异或和就是唯一的那个 Key 下标
      stack.push([keyIdx, v]);

      const [h0, h1, h2] = getXorPositions(unique[keyIdx], blockLen, seed);
      for (const u of [h0, h1, h2]) {
        t2count[u]--;
        t2hash[u] ^= keyIdx;
        if (t2count[u] === 1) alone.push(u);
      }
    }

    // 4. 如果全部 n 条边都剥干净了，开始逆序赋值
    if (stack.length === n) {
      const B = new Uint8Array(m);
      for (let i = stack.length - 1; i >= 0; i--) {
        const [keyIdx, targetV] = stack[i];
        const [h0, h1, h2] = getXorPositions(unique[keyIdx], blockLen, seed);
        const fp = hashStr(unique[keyIdx], seed + 1) & 0xff;
        // B[targetV] 此时为 0，异或三个位置等价于异或另外两个位置
        B[targetV] = fp ^ B[h0] ^ B[h1] ^ B[h2];
      }
      return { B, blockLen, seed };
    }

    // 遇到 2-core 环，换个种子重试
    seed++;
  }
}

export function containsXor8(filter: Xor8Filter, key: string): boolean {
  const [h0, h1, h2] = getXorPositions(key, filter.blockLen, filter.seed);
  const fp = hashStr(key, filter.seed + 1) & 0xff;
  return (filter.B[h0] ^ filter.B[h1] ^ filter.B[h2]) === fp;
}
```

我用 Bun 跑了一组 10,000 个 Key 的实测（再用另外 10,000 个不存在的 Key 测误报率）：

- **Xor8**：总槽位数 `12333`，平均每个 Key 占用 **9.87 bit**，`seed = 0` 一次剥皮成功，漏报 `0`，误报率 **0.410%**（理论值 $1/256 \approx 0.391\%$）。
- **CuckooFilter**：容量 10,000 分配了 `4096` 个 4 槽位桶（实际负载 61%），漏报 `0`，误报率 **1.920%**，连续删除前 5,000 个 Key 全部成功且无误伤。

---

## 横评对照与工程选型指南

把几种主流过滤器拉到同一张表里对比一下（以误判率 $\varepsilon \approx 0.39\%$ 即 8-bit 指纹为基准，Bloom 系列按公式换算）：

| 数据结构 | 空间占用 (@ $\varepsilon \approx 0.39\%$) | 是否支持动态插入 | 是否支持安全删除 | 单次查询内存/缓存访问 | 构建复杂度 / 特点 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Bloom Filter** | ~11.54 bits/key ($1.44\times$) | 支持（位置 1） | 不支持 | $k \approx 8$ 次随机 bit 读 | $O(n)$，可流式构建，支持按位 OR 合并 |
| **Counting Bloom** | ~46.16 bits/key ($4\times$) | 支持（计数器 +1） | 支持 | $k \approx 8$ 次随机读 | $O(n)$，内存开销极大，需防溢出 |
| **Cuckoo Filter** | ~11.52 bits/key (8-bit fp) | 支持（高达 95.5% 负载） | 支持（注意重复插入） | 最多 2 个连续桶（2 Cache Lines） | 均摊 $O(1)$ 插入，逼近满载时有踢出长尾 |
| **Xor8 Filter** | ~9.84 bits/key ($1.23\times$) | 不支持（静态） | 不支持 | 3 次随机读 + 2 次异或，零分支 | $O(n)$ 剥皮构建，峰值临时内存较高 |
| **Binary Fuse (3-wise)** | ~9.00 bits/key ($1.125\times$) | 不支持（静态） | 不支持 | 3 次局部读 + 2 次异或，零分支 | $O(n)$ 分段剥皮，临时内存极低且构建极快 |

最后留几条真正在线上做架构选型时用得上的经验法则：

1. **静态只读集合，无脑优先上 Binary Fuse 或 Xor Filter**。像 RocksDB 的 SSTable 索引、CDN 边缘节点的静态封禁列表、只读的推荐系统已读过滤，集合一旦生成就不会变。Binary Fuse 和 Xor8 比布隆过滤器省 15%~22% 的内存，同时把每次查询的缓存未命中压死在 3 次以内，性价比最高。
2. **需要高频增删的动态集合，选 Cuckoo Filter**。比如在线用户会话检查、动态限流黑名单、实时去重窗口。记得把目标负载率控在 85%~90% 以内，避免触发 `maxKicks = 500` 的长尾抖动；同时在业务代码里做好幂等保护，千万别对着同一个 Key 连着 `insert` 好几次，也别盲目 `delete` 一个没插入过的 Key。
3. **什么时候还得老老实实用回布隆过滤器？**有两个场景不可替代：一是你需要**对多个过滤器做无损合并**（比如两个分片的 Bloom Filter 直接按位 `OR` 就能合二为一，Cuckoo 和 Xor 都做不到）；二是你完全不知道数据总量，也不想预分配或重建，只能流式地往里塞，或者需要极其简单的极低误判率外部存储位图。

选型时把“是否需要动态删改”“可接受的误判率”和“构建期临时内存预算”这三个条件列出来，通常就能直接拍板用哪一个。

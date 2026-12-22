---
id: "post-roaring-bitmap"
type: "post"
slug: "roaring-bitmap-compressed-sets"
locale: "zh-CN"
title: "Roaring Bitmap：用 65536 分桶把亿级整数集合压进几兆内存"
summary: "从 512MB 非压缩位图和 WAH 游程编码的痛点出发，拆解 Roaring Bitmap 的高 16 位分桶、三种容器的 4096 临界点数学、SIMD 集合运算、序列化格式，并附带一份可直接运行的 TypeScript 实现。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "数据结构"
  - "压缩"
  - "数据库"
createdAt: "2026-06-07T14:20:00.000Z"
updatedAt: "2026-06-07T14:20:00.000Z"
publishedAt: "2026-06-07T14:20:00.000Z"
---

几年前在一家做用户行为分析的团队里，我们接过一个广告投放圈人系统的性能排查。需求就一句话：把满足"近 7 天打开过 App"且"居住在一线城市"且"买过母婴品类"的用户 ID 交集算出来。用户 ID 是自增的 `uint32`，总量大概在 1.2 亿左右，业务方手里维护着 400 多个标签。

当时最先上线的一版实现直接套了个定长 `BitSet`。在 32 位无符号整数空间里，哪怕只为了覆盖到 1.2 亿这个上界，一个位图也要吃掉 `120,000,000 / 8 ≈ 14.3 MB` 内存；如果按 `uint32` 的理论上限 `2^32` 来预分配，单个位图就是整整 `512 MB`。400 个标签全加载进内存，哪怕按 1.2 亿上界算也要将近 6 GB，而且这还只是"活跃用户"一个维度。更要命的是很多长尾标签只有几千个用户，比如"近三天浏览过某款冷门奶粉"，结果这个只装了 3000 个整数的标签，照样在内存里占着 14.3 MB 的坑位，99.97% 的比特全是 0。

后来团队尝试换过当时还算流行的 WAH（Word-Aligned Hybrid）压缩位图，内存确实降下来了，但随机查询和稀疏标签的合并延迟直接飙升。折腾一圈之后，最终把底层全部切到了 Roaring Bitmap，内存直接从 6 GB 压到不到 200 MB，圈人交集的 P99 延迟稳定在几毫秒以内。

这篇文章把 Roaring Bitmap 的核心设计彻底拆开讲一遍：为什么是 `65536` 分桶，为什么 `4096` 是不可动摇的临界点，三种容器之间怎么做集合运算，以及什么时候千万别用它。最后我也会给出一份不依赖任何外部库、可以直接跑起来的 TypeScript 核心实现。

---

## 一、定长位图与经典 RLE 压缩到底卡在哪里

在看 Roaring 之前，得先搞清楚它到底在解决前人的什么问题。

### 1.1 定长位图的两个死穴

非压缩位图（Uncompressed Bitmap）的原理简单到不需要解释：第 $i$ 个比特为 1 表示整数 $i$ 存在，为 0 表示不存在。它的优点摆在明面上：

- 随机判断 `contains(x)` 只需一次位移和一次按位与，$O(1)$ 复杂度。
- 两个集合求交集（AND）或并集（OR），直接拿 CPU 的 64 位寄存器或者 AVX2 的 256 位寄存器做按位运算，吞吐量能跑满内存带宽。

但它的空间复杂度完全绑定在**值域最大值 $\max(S)$** 上，跟**实际元素个数 $|S|$** 半毛钱关系都没有。如果你的集合里只有 `{1, 4000000000}` 两个数，定长位图依然会老老实实向操作系统要 `4,000,000,000 / 8 ≈ 476.8 MB` 内存。哪怕在连续自增的业务 ID 场景下，只要业务里存在大量稀疏标签（比如几千个标签各自覆盖几百到几万用户），内存浪费是指数级的。

### 1.2 经典 RLE 位图（WAH / Concise）的尴尬

为了解决稀疏位图全是 0 的问题，2000 年代数据库和搜索引擎圈子里流行过一批基于游程编码（Run-Length Encoding, RLE）的压缩位图，代表作是 **WAH**（Word-Aligned Hybrid）和后来改进它的 **Concise**（Compressed 'n' Composable Integer Set）。

WAH 的做法是把位图按 31 个比特切成一个字（Word），用最高位（第 32 位）做标志位：

- 最高位为 `0`：这是一个**字面字（Literal Word）**，剩下的 31 位原封不动存原始比特。
- 最高位为 `1`：这是一个**填充字（Fill Word）**，第 31 位表示填充的是全 0 还是全 1，剩下的 30 位记录连续重复了多少个这样的 31-bit 块。

这套设计在极度聚集的连续区间上压缩率很高，但在工程实践里有两个非常难受的毛病：

1. **随机访问 `contains(x)` 退化成 $O(N)$ 顺序扫描**。你想知道整数 `50000000` 在不在集合里，不能直接算偏移量跳过去，因为前面全是变长的填充字和字面字。你必须从头开始一个字一个字地累加比特跨度，直到跨过第 5000 万位，或者额外维护一套跳表索引（这又会吃掉不少内存并拖慢写操作）。
2. **对抗离散随机分布时完全失效**。假设你的数据里每隔 35 个整数出现一个元素（比如按哈希取模、或者某类周期性抽样）。每 31 位里总有 1 个比特是 1，导致系统根本凑不出全 0 的填充块，全部退化成字面字。压缩率不仅归零，每个字还因为被征用了 1 个标志位，空间膨胀成了原来的 `32/31 ≈ 103.2%`。Concise 虽然把部分孤立 1 比特编码进了填充字里缓解了一点点，但随机查询必须解码的根本瓶颈没有变。

举个更直观的例子：如果我们在一个 64 位或 32 位 WAH 位图里存入 `{1, 50, 100, 150, ...}` 这样每隔 50 个数出现一次的等差稀疏序列，序列总长 100 万个元素，最大值 5000 万。理想状态下，这 100 万个 `uint32` 原始数组只要 `4 MB`。但在 WAH 里，5000 万个比特被切成了 `1,612,903` 个 31-bit 字，由于每两个字之间都隔着不到 50 个 0，几乎凑不出连续的"全 0 字"，大量字被迫退化成 32-bit 的字面字，最终体积反而超过 `6 MB`。更致命的是，每次做 `WAH_A & WAH_B` 时，哪怕两个集合的稀疏度完全不同，解码游程的状态机分支预测失败率也会让吞吐量断崖式下跌。

Roaring Bitmap（由 Daniel Lemire 等人在 2014 年的论文中提出）换了一个完全不同的思路：别再在扁平的比特流上做一维游程编码了，先按高位把空间切碎，再对每个小块因地制宜。

---

## 二、高 16 位分桶与低 16 位容器：两级结构

对于任意一个 32 位无符号整数 `x`（范围 `0` 到 `4,294,967,295`），Roaring 把它硬生生劈成两半：

- **高 16 位（High 16 bits）**：`key = x >>> 16`，范围 `0..65535`。它作为一级索引的桶编号（Chunk Key）。
- **低 16 位（Low 16 bits）**：`low = x & 0xFFFF`，范围 `0..65535`。它被放进 `key` 对应的二级容器（Container）里。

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

一级索引只包含一个按 `key` 升序排列的 `uint16` 数组，以及一个与之平行的容器指针数组。因为高 16 位最多只有 65536 个不同的值，哪怕你的数据横跨了整整 42.9 亿的 `uint32` 空间，一级索引的 `keys` 数组最大也不过 `65536 * 2B = 128 KB`。

查找一个元素 `x` 时，先在有序 `keys` 数组里做一次二分查找（最多 16 次比较，通常只有几步）定位到对应容器，然后再去容器内部查 `low`。

### 为什么偏偏是 16 位（65536）？

你可能会问：为什么不切高 8 位 + 低 24 位，或者高 20 位 + 低 12 位？这背后其实是一道精准的硬件缓存算术题。

如果低位是 16 位，那么单个容器能覆盖的值域大小就是 $2^{16} = 65536$。如果用位图来表示这 65536 个状态，需要多少字节？

$$\frac{65536\text{ bits}}{8} = 8192\text{ bytes} = 8\text{ KB}$$

记住这个数字：**8 KB**。

现代主流服务端 CPU（不管是 Intel Xeon、AMD EPYC 还是 AWS Graviton）的 L1 数据缓存（L1d Cache）通常是每核 **32 KB 到 48 KB**，L2 缓存则是 **256 KB 到 1 MB**。

![CPU L1 缓存与 Roaring 8KB 容器内存密度示意图](./0001.jpg)

当两个 Roaring 容器在做交集或并集运算时，两个 8 KB 的容器加起来只有 16 KB，加上少量的栈变量和输出缓冲区，**整套工作集可以完整地塞进单个核心的 L1 数据缓存里**。CPU 做循环运算时几乎不会触发 L1 Cache Miss，更不会去碰慢上百倍的主存。

反过来算一下其他切分方案：
- 如果低位选 24 位，单个位图容器就是 `2^24 / 8 = 2 MB`，直接撑爆 L1 和绝大多数 L2 缓存，每次容器运算都在疯狂抖动 L3 缓存（L3 延迟大约 10 到 20 纳秒，而 L1 只要 1 纳秒左右）。
- 如果低位选 12 位，单个位图容器只有 `512 B`，虽然缓存友好，但高 20 位会有最多 104 万个桶，一级索引的元数据开销和二分查找次数会急剧膨胀，容器切换的分支预测开销也会盖过计算本身。
- 如果低位选 16 位，L1 缓存里同时放两个 8 KB 输入容器和一个 8 KB 输出容器总共才 24 KB，甚至还能给线程栈和循环变量留出余量。而且 8 KB 恰好覆盖 128 条标准的 64 字节 Cache Line，硬件预取器（Hardware Prefetcher）在顺序扫描这 128 条 Cache Line 时几乎是零失误。

16 位切分刚好踩在元数据开销与 L1 缓存容量的甜蜜点上。不仅如此，一级索引的高 16 位数组也有一个小优化：在现代 `CRoaring` 实现里，当总桶数非常少时直接顺序线性扫描 `keys` 数组（因为 8 个 `uint16` 才 16 字节，半条 Cache Line 就能装下，比二分查找的分支跳转更快）；桶数多起来之后再切回二分查找。

---

## 三、三种容器与 4096 的精确临界点

确定了每个容器固定管辖 `0..65535` 这 65536 个数字之后，接下来就是 Roaring 最核心的设计思路：**不同的数据密度，必须用不同的数据结构来装。**

Roaring 一共定义了三种容器：`ArrayContainer`、`BitmapContainer` 和 `RunContainer`。

### 3.1 ArrayContainer（稀疏容器）

当某个桶里的元素个数不超过 **4096** 时，Roaring 使用 `ArrayContainer`。

它的内部结构极其简单：一个按升序排列的 `uint16` 数组。每存一个元素只花 2 个字节。如果这个桶里只有 1 个元素，它只占 2 字节（加上容器对象的少量固定头开销）；如果装了 100 个元素，它占 200 字节；装满到 4096 个元素时，它占用：

$$4096 \times 2\text{ bytes} = 8192\text{ bytes} = 8\text{ KB}$$

查询 `contains(low)` 用二分查找，最多 12 次比较；由于整个数组连续紧凑且顶多 8 KB，二分查找的后半段几乎全部命中同一个 64 字节的 Cache Line。

### 3.2 BitmapContainer（稠密容器）

当某个桶里的元素个数**超过 4096**（即 `>= 4097`）时，继续用 `uint16` 数组存就会突破 8192 字节。这时候再按元素个数算账就不划算了，还不如直接摊平。

`BitmapContainer` 的内部是一个固定长度的位图：**1024 个 `uint64`（`1024 * 64 = 65536 bits`）**，总大小恒定为：

$$1024 \times 8\text{ bytes} = 8192\text{ bytes} = 8\text{ KB}$$

外加一个记录当前基数（`cardinality`）的整型字段。维护 `cardinality` 非常关键：如果不记录它，每次调用 `bitmap.cardinality()` 都要把 1024 个 `uint64` 扫一遍做 `popcnt`，而有了这个缓存字段，查询集合大小就是 $O(1)$。

你看，**4096 就是那个分毫不差的数学临界点**：

| 容器内元素数 $n$ | `ArrayContainer` 占用 | `BitmapContainer` 占用 | 胜出者 |
| :--- | :--- | :--- | :--- |
| $10$ | $20\text{ B}$ | $8192\text{ B}$ | Array (省 99.7%) |
| $500$ | $1000\text{ B}$ | $8192\text{ B}$ | Array (省 87.8%) |
| $4096$ | $8192\text{ B}$ | $8192\text{ B}$ | 打平（默认保留 Array，节省遍历开销） |
| $4097$ | $8194\text{ B}$ | $8192\text{ B}$ | Bitmap（并且元素越多单比特成本越低） |
| $65536$ | $131072\text{ B}$ | $8192\text{ B}$ | Bitmap (每个整数仅占 1 bit) |

在实际运行中，容器会随着数据的增删动态变形（Promotion & Demotion）：
- 往 `ArrayContainer` 里插入第 4097 个新元素时，它立刻晋升（Promote）为 `BitmapContainer`。
- 两个 `BitmapContainer` 做交集后，如果结果的基数掉到了 `<= 4096`，它会自动降级（Demote）回 `ArrayContainer`。

回到文章开头那 400 个广告标签的真实案例，我们现在可以精确算一笔账：
- 假设 1.2 亿用户的 `uint32` ID 分布在 `0..120,000,000` 之间，一共会占用大约 `120,000,000 / 65536 ≈ 1832` 个桶。
- 对于覆盖了 5000 万用户的头部标签（比如"近 7 天活跃用户"），平均每个桶里有 `27,000` 个元素，全部走 `BitmapContainer`，总内存是 `1832 * 8 KB ≈ 14.3 MB`（和定长位图打平）。
- 但对于那 350 个长尾标签（平均每个标签只有 8000 个用户，分散在几百个桶里，每桶几十个元素），它们全部走 `ArrayContainer`，单个标签只占 `8000 * 2 B = 16 KB` 左右，加上一级索引不到 `25 KB`。350 个长尾标签加起来一共不到 `9 MB`！
- 两者相加，400 个标签的总内存从原来的 `6 GB` 直接跌到了 `180 MB` 左右。而且因为长尾标签体积小到可以直接常驻 L2/L3 缓存，圈人交集的响应速度反而快了一个数量级。

### 3.3 RunContainer（连续游程容器）

前两种容器已经解决了"极稀疏"和"中等及高稠密"的问题，但还有一种在业务里极其常见的分布：**大段大段的连续整数**。

比如某批批量导入的用户 ID `{100000..150000}`，或者时序数据库里按批写入的文档号。哪怕一个桶里塞满了全部 65536 个数字，`BitmapContainer` 依然要占 8192 字节。

2016 年，Roaring 作者团队在后续论文（*Consistently faster and smaller compressed bitmaps with Roaring*）里引入了第三种容器：`RunContainer`。

它的底层是一个扁平的 `uint16` 数组，按 `[start, lengthMinusOne]` 成对存储每一段连续区间（Run）：
- `start`：这段连续区间的起始低 16 位值（`0..65535`）。
- `lengthMinusOne`：区间长度减 1（`0..65535`）。**为什么减 1？** 因为一个合法的连续区间长度至少是 1（存 `0`），最长可以是整个容器的 65536（存 `65535`）。如果不减 1，`65536` 就装不进 `uint16` 了。

算一下空间账：每条 Run 占 `4 bytes`（2 个 `uint16`），头部通常需要 2 字节存 `nbrRuns`（Run 的数量），总字节数是 $2 + 4r$。

- 和 `BitmapContainer`（8192 B）比：只要连续段数 $r < 2048$（严格来说 $2 + 4r < 8192 \Rightarrow r \le 2047$），`RunContainer` 就更省内存。如果桶里是全集 `[0..65535]`，只需 **1 条 Run = 6 字节**（含头部），比 `BitmapContainer` 省了 99.9%！
- 和 `ArrayContainer`（$2n$ 字节）比：当 $2 + 4r < 2n$ 时，`RunContainer` 更省内存。比如 `{10, 11, 12, 13, 14}` 这 5 个数，`ArrayContainer` 要 10 字节，`RunContainer` 存 `[10, 4]` 只占 `2 + 4 = 6` 字节。

不过需要注意，**`RunContainer` 通常不是在每次 `add(x)` 时实时转换的**。因为连续段在频繁随机插入时会不断合并分裂，实时维护成本不划算。主流库（如 CRoaring、RoaringBitmap）都提供了一个显式的 `runOptimize()` 方法：在批量构建完索引、准备持久化或只读查询前调用一次，它会线性扫描一遍现有的 `ArrayContainer` 和 `BitmapContainer`，统计出连续段数量 $r$，只要发现转成 `RunContainer` 能省字节，就原地替换。

`runOptimize()` 判断是否转换的算法写出来很短，不需要先把数据真的转成 Run 再比大小，只要数一遍 `r` 就够了：
1. 对于 `ArrayContainer`：从头扫一遍有序数组，只要相邻两个元素差值 `arr[i] - arr[i - 1] > 1`，就说明开启了一段新的 Run。扫完得到总数 `r`，如果 `2 + 4 * r < 2 * cardinality`，立刻原地转成 `RunContainer`。
2. 对于 `BitmapContainer`：用位运算可以做到无分支统计 Run 数量！对每个 64 位字 `w`，计算 `(w & ~(w << 1))`（再处理好上一个字的最高位进位），就能直接用 `popcnt` 数出这个字里有多少段连续 1 的起点。1024 个字扫完就能拿到精确的 `r`，只要 `r < 2048` 就立刻转换成 `RunContainer`，释放掉原本的 8 KB 位图内存。

点选下面的格子或切换预设分布，实时比较单个 16-bit 桶在 `Array` / `Bitmap` / `Run` 三种容器下的精确字节占用（为了直观展示，这里用 64 个槽位模拟低位密度，同时支持「模拟 4096+ 临界」观察真实的 8 KB 晋升拐点）：

```html live title="交互式 Roaring 容器选型器：三种容器的实时字节账本" height="330"
<style>
  .rb { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
  .rb-bar { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
  .rb-btn { font: inherit; font-size: 11.5px; padding: 5px 9px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .rb-btn:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .rb-btn.active { background: var(--rin-accent, #18181b); color: var(--rin-accent-foreground, #fff); border-color: var(--rin-accent, #18181b); }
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
    <button type="button" class="rb-btn" data-preset="sparse">稀疏点集</button>
    <button type="button" class="rb-btn" data-preset="runs">连续区间</button>
    <button type="button" class="rb-btn" data-preset="dense">稠密随机</button>
    <button type="button" class="rb-btn" data-preset="full">全满 1 段</button>
    <button type="button" class="rb-btn" data-preset="clear">清空</button>
  </div>
  <div class="rb-grid" id="rb-grid" aria-label="64-bit interactive container preview"></div>
  <div class="rb-scale">
    <span>缩放系数 (放大到 65536 真实桶)</span>
    <input id="rb-scale" type="range" min="1" max="1024" value="1">
    <span id="rb-scale-val" style="font-family:var(--rin-font-mono)">×1</span>
  </div>
  <div class="rb-meta">
    <span id="rb-card">基数 n = 0</span>
    <span id="rb-runs">连续段 r = 0</span>
    <span id="rb-formula">Bitmap 固定 8192 B (临界 n = 4096)</span>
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

    elCard.textContent = `基数 n = ${card.toLocaleString()}`;
    elRuns.textContent = `连续段 r = ${rawRuns === 0 ? 0 : runs.toLocaleString()}`;

    const rows = [
      { id: "array", name: "ArrayContainer", bytes: arrBytes, desc: "2 × n" },
      { id: "bitmap", name: "BitmapContainer", bytes: bmBytes, desc: "固定 8 KB" },
      { id: "run", name: "RunContainer", bytes: runBytes, desc: "2 + 4 × r" },
    ];
    const maxB = Math.max(8192, arrBytes, runBytes, 1);
    elStats.innerHTML = "";
    for (const r of rows) {
      const box = document.createElement("div");
      box.className = "rb-stat" + (winner === r.id ? " win" : "");
      const pct = Math.min(100, Math.round((r.bytes / maxB) * 100));
      box.innerHTML =
        `<div class="rb-stat-top"><span>${r.name}</span><span class="rb-tag">${winner === r.id ? "胜出" : r.desc}</span></div>` +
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

如果一个原本有几百万连续用户的标签，在执行完 `runOptimize()` 之后，整张表的内存占用经常能从几百 KB 直接掉到几百字节。这种"写入时保持简单，落盘前统一压榨"的节奏，非常契合 OLAP 数据库先写 MemTable 再 Compact 成只读 Segment 的工作流。

---

## 四、容器间的集合运算：为什么它比纯位图还快

很多人第一反应会觉得：多了一层分桶和三种容器的判断，做交集（AND）、并集（OR）的时候分支这么多，难道不会比直接扫一遍大位图慢吗？

正好相反，工业界实测里 Roaring 的集合运算往往比纯位图更快，核心原因有三点：
1. **一级索引可以直接跳过空桶**。如果集合 A 有 `key=3`，集合 B 根本没有 `key=3`，做交集时连容器都不用打开，直接跳过。
2. **数据密度不对称时，算法复杂度从 $O(N)$ 降到 $O(\min(A, B))$ 甚至更低**。
3. **同型高密度容器运算完全吃透 L1 Cache 和硬件 `popcnt` 指令**。

下面把最常用的交集（AND）按容器组合拆开看。两个 32 位 RoaringBitmap 做交集，首先是在两个有序 `keys` 数组上找共同的 `key`（长度相差不大用双指针归并，长度悬殊用 Galloping 二分），然后针对命中的每一对 `(ContainerA, ContainerB)` 做容器级运算。

顺带一提，真实业务里很少只做两个集合的 `A & B`，更多时候是五六个甚至十几个标签一起做多路交集（`andMany(b1, b2, ..., bk)`）。如果傻傻地按从左到右的顺序两两相交，一旦前面两个都是几千万用户的超大稠密标签，中间结果照样会很大。成熟引擎的做法是先比较所有位图的桶数量或总基数，把**基数最小的那个稀疏位图排在最前面**作为驱动表，后面依次拿大位图去过滤它。很多时候跑完前两个标签，活跃桶就已经只剩十几个了，后面的大位图只需要挑出这十几个桶做检查，甚至完全不需要触碰另外上千个桶。

并发查询里还有一个常用的工程技巧：**写时复制（Copy-On-Write，CoW）**。很多标签引擎允许后台线程一边增量更新位图，前台线程一边拿快照做交集。开启 CoW 之后，容器指针附带一个引用计数或共享标志：克隆一个 RoaringBitmap 时不需要深拷贝那几千个 8 KB 容器，只需要把一级索引的指针数组复制一份并把所有容器标记为共享；只有当某一方真的要修改某个具体容器时，才把那一个 8 KB 容器拷贝一份再改写。这样一次全量快照的成本从几十毫秒降到了几微秒。

### 4.1 Array ∩ Array：双指针 vs Galloping 跳跃搜索

假设容器 A 有 $n$ 个元素，容器 B 有 $m$ 个元素（$n, m \le 4096$）。

- **规模接近时（例如 $n \le m < 64n$）**：用最经典的双指针归并（Two-Pointer Merge）。两个指针 `i, j` 从头往后扫，谁小谁前进，相等就写入输出数组。分支预测虽然有一定开销，但数据全在 L1 缓存里，线性扫描极其稳定，复杂度 $O(n + m)$。
- **规模悬殊时（例如 $64n \le m$）**：假设 A 只有 5 个元素，B 有 3000 个元素。如果傻傻地把 B 的 3000 个元素扫一遍太亏了。这时候 Roaring 会切换成 **Galloping Search（倍增跳跃搜索，也叫 Galloping Binary Search）**：遍历较小的数组 A，针对 A 里的每个元素 `x`，在 B 的剩余区间里先按指数步长 `1, 2, 4, 8, 16...` 往前试探，找到上界后再做一次二分查找。这样复杂度降到 $O(n \log(m/n))$。5 个元素去 3000 个元素里找交集，只需要几十次比较就能结束。

### 4.2 Array ∩ Bitmap：永远产出 Array

这种组合处理起来最省事。假设 A 是 `ArrayContainer`（$n \le 4096$），B 是 `BitmapContainer`（8 KB）。

怎么做交集？根本不需要把 B 转成数组，也不用把 A 转成位图。直接遍历 A 里的每一个 16 位整数 `val`：

```ts
// 伪代码：测试 val 在 BitmapContainer B 中是否存在
const wordIdx = val >>> 6; // val / 64
const bitMask = 1n << BigInt(val & 63);
if ((B.words[wordIdx] & bitMask) !== 0n) {
  outArray.push(val);
}
```

每次测试只是在 8 KB 的 `B.words` 里做一次随机位检测，复杂度 $O(n)$。而且因为输出元素不可能比 A 还多，结果的基数必然 $\le 4096$，所以**结果容器一定是 `ArrayContainer`**，连晋升判断都省了。如果是就地修改（`andInPlace`），甚至可以直接复用 A 自己的底层数组，做到零额外内存分配。

### 4.3 Bitmap ∩ Bitmap：1024 次循环与硬件 `popcnt`

两个 8 KB 的 `BitmapContainer` 做交集，就是把 `1024` 个 `uint64` 一对一按位与。

在 C/C++（CRoaring）或 Java（RoaringBitmap）里，这段代码会被编译器或手写 Intrinsics 优化成 AVX2 / AVX-512 指令：一条 `vpand` 指令同时处理 4 个或 8 个 `uint64`，1024 个字只需要 128 到 256 条矢量指令。尤其在支持 `AVX-512 VPOPCNTDQ` 的现代服务器 CPU（例如 Intel Ice Lake 及以上、AMD Zen 4）上，硬件可以在单条矢量指令里同时对 8 个 `uint64` 并发统计 1 比特数量，整个 8 KB 容器的交集外加精确基数计算，往往只需要几百个时钟周期（不到 200 纳秒）就能跑完。即便是没有 `VPOPCNTDQ` 的老架构，CRoaring 也会用经典的 Harley-Seal 算法把多个 256-bit 向量在寄存器里并行压缩相加，吞吐量依然远超标量 `popcnt` 指令。

更关键的一步是**怎么知道结果容器该留成 `BitmapContainer` 还是降级成 `ArrayContainer`？**

如果在算按位与的同时顺便调用硬件指令 `popcnt`（统计一个整数里有多少个 1 比特），1024 个字算完，新位图的精确基数 `newCard` 也同步算出来了：

```text
for i in 0..1023:
    w = A[i] & B[i]
    out[i] = w
    newCard += popcnt64(w)
```

拿到 `newCard` 后做一次判断：
- 如果 `newCard === 0`：直接丢弃，连桶都从一级索引里删掉。
- 如果 `newCard <= 4096`：把 `out` 提取成 `ArrayContainer`（利用 `ctz` / `trailing_zeros` 指令逐个取出为 1 的比特位置，速度飞快）。
- 如果 `newCard > 4096`：保留 `out` 作为 `BitmapContainer`，`cardinality` 直接设为 `newCard`。

至于 **OR（并集）**、**XOR（异或）** 和 **ANDNOT（差集）**，逻辑几乎是镜像的，但在工程细节上有几个容易忽略的边界情况：
- **OR（并集）**：`Bitmap ∪ Bitmap` 时，结果基数肯定大于 4096，所以一定产出 `BitmapContainer`，不需要检查降级。`Array ∪ Array` 用双指针归并去重；如果两个数组长度加起来都不超过 4096，直接分配新数组归并即可；如果上界超过了 4096，先分配一个 8 KB 的 `BitmapContainer` 把两边元素全置位进去，写完后再看去重后的实际 `cardinality` 有没有超过 4096（比如两个几乎完全重合的 3000 元素数组并集后可能只有 3100 个元素，这时需要降级回 `ArrayContainer`）。
- **ANDNOT（差集 `A \ B`）**：在权限过滤和黑名单剔除场景里用得极多（比如"近 7 天活跃用户"减去"已退订用户"）。它的重要特性是如果桶 `key` 只在 `A` 里存在、不在 `B` 里，可以直接把 `A` 的容器浅拷贝或克隆过来；如果两边都有这个桶，运算结果的基数永远不会超过 `A`，所以 `Array \ Bitmap` 必然产出 `Array`（甚至可以原地过滤），而 `Bitmap \ Bitmap` 算完 `a[i] & ~b[i]` 后同样用 `popcnt` 决定是否降级。
- **XOR（对称差）**：`Bitmap ^ Bitmap` 最棘手的地方在于结果基数可能从 13 万掉到 0（两个几乎一样的稠密容器异或），所以必须边算边做 `popcnt`，算完看 `newCard` 是 0、`<= 4096` 还是 `> 4096` 再决定丢弃、降级还是保留。

### 4.4 RunContainer 的集合运算

`RunContainer` 加入后，组合从 3 种变成了 6 种（`Run∩Run`、`Run∩Array`、`Run∩Bitmap`）：
- `Run ∩ Run`：经典的区间求交集，双指针扫描两个有序区间列表，取 `max(start1, start2)` 和 `min(end1, end2)`，线性时间完成。如果两个大区间完全重合，一次比较就搞定了，比 1024 次位图循环还快几十倍。
- `Run ∩ Array`：遍历 `ArrayContainer` 的元素（或对小的 `Array` 在 `Run` 列表上做二分），判断元素是否落在某个 `[start, end]` 区间内。
- `Run ∩ Bitmap`：不需要逐个比特循环置位！针对每条 `[start, end]`，直接对跨越的整数个 `uint64` 做整字掩码（首尾字用位掩码，中间的全 `0xFFFF...` 直接整字保留并 `popcnt`）。

---

## 五、64 位扩展与官方序列化格式

业务里除了自增的 `uint32` 用户 ID，还有很多场景是 64 位整数（比如 Twitter Snowflake ID、分布式数据库的行号、图数据库里的边 ID）。Roaring 怎么扩展到 64 位？

### 5.1 为什么不能直接套用一层 flat 数组？

在 32 位 Roaring 里，高 16 位最多 65536 个桶，直接用有序 `uint16[]` 毫无压力。但到了 64 位，如果你切高 48 位 + 低 16 位，高 48 位的值域是 $2^{48} \approx 2.8 \times 10^{14}$。显然不可能预分配数组，哪怕用扁平的有序 `uint48[]` 数组，一旦桶数量达到几百万个，每次插入新桶都要移动几兆字节的内存。

工业界主流的 64 位实现（如 Java 版的 `Roaring64NavigableMap` 和 C 版的 `roaring64_bitmap_t`）有两种做法：
1. **高 48 位用 ART 树（Adaptive Radix Tree）索引**：`CRoaring` 现代版本和 `Roaring64` 内部使用 ART 树来索引高 48 位前缀（6 个字节），叶子节点依然指向我们熟悉的、最大 8 KB 的 16 位容器（`Array` / `Bitmap` / `Run`）。ART 树按字节分支（每个节点根据子节点数量动态选用 Node4、Node16、Node48、Node256 四种紧凑布局），并且支持路径压缩（Path Compression）。如果高 48 位里只有前 4 个字节完全一样、只有最后 2 个字节在变化，ART 树会把那 4 个公共字节折叠进一个节点前缀里，查找单个 64 位整数最多 6 次指针跳转，对局部聚集的 Snowflake ID 或自增 64 位主键极其友好。
2. **高 32 位分块 + 32 位 RoaringBitmap**：`Roaring64NavigableMap` 早期默认把高 32 位放进一个有序表或红黑树里，每个节点下面挂一个标准的 32 位 `RoaringBitmap`。这种做法代码最简单，而且每个叶子子树可以直接复用成熟的 32 位序列化格式和 SIMD 运算路径；缺点是如果高 32 位本身非常稀疏（比如每个高 32 位下面只挂了几个低 32 位数字），多出来的这层 32 位壳子会稍微浪费一点内存。

### 5.2 官方序列化格式与零拷贝（Zero-Copy）设计

Roaring 之所以能在 Java、C++、Go、Rust、ClickHouse 之间无缝传递索引文件（比如把 Spark 算好的 RoaringBitmap 写进文件，直接喂给 C++ 引擎做 mmap 查询），靠的是一套跨语言统一的二进制序列化规范。

它的二进制布局结构非常讲究：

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
| Container Payloads                |  Raw bytes for each container:
|  - Array:  card * 2 bytes         |  (sorted uint16)
|  - Bitmap: 8192 bytes             |  (1024 * uint64)
|  - Run:    2 + nbrRuns * 4 bytes  |  (uint16 nbrRuns + [start, len-1]...)
+-----------------------------------+
```

这套格式里有几个偏工程实践的小细节：
- **Magic Cookie**：`12346`（`0x303a`）表示整个位图里没有任何 `RunContainer`，这时候高 16 位存储的是容器个数；`12347`（`0x303b`）表示可能包含 `RunContainer`，紧接着跟一个位图标志位，用来区分每个容器是不是 Run。为什么需要两个 Cookie？因为绝大多数在线实时更新的业务位图里根本没有 `RunContainer`，用 `12346` 可以省掉后面的 Run 位图标志区，解析代码也能走最简单的快路径。
- **`card - 1` 编码**：每个容器最多装 65536 个元素，存成 `uint16` 会溢出，所以文件头里存 `cardinality - 1`（`0..65535`）。至于容器到底是 `Array` 还是 `Bitmap`？只要不是 `Run`，看一眼 `card <= 4096` 就知道了，连额外的类型标志位都省了！而且因为 `Array` 的长度是 `card * 2` 字节、`Bitmap` 固定 `8192` 字节、`Run` 的头两字节就写了 `nbrRuns`，解析器顺着 Descriptive Header 就能算出每一个容器占多少字节。
- **Offset Header**：当容器数量 $\ge 4$ 时，头部后面会附带一张 `uint32` 偏移量表。这意味着如果磁盘上躺着一个 50 MB 的 Roaring 索引文件，你通过 `mmap` 映射进内存后，想查某个 ID 在不在里面，根本不需要反序列化整个文件：直接二分查找 Descriptive Header 里的 `key`，读出对应的 Offset，直接跳到那个 8 KB 容器的字节位置就能就地查找。把容器数量小于 4 时的 Offset Header 省掉，则是为了照顾只有一两个桶的小位图，避免 16 字节的偏移表反而比数据本身还大。

---

## 六、动手写一个极简 32 位 Roaring Bitmap（TypeScript）

纸上谈兵不如写一遍。下面用 TypeScript 实现一个完整可用的 32 位 `RoaringBitmap32`，包含 `ArrayContainer`、`BitmapContainer`，支持 `add`、`has`、`and`、`or`、`cardinality` 以及在 `4096` 处自动晋升与降级。

先说明一个 JS/TS 运行时的细节：JavaScript 的按位运算符（`&`、`|`、`>>>`）原生只针对 32 位整数，用 `BigUint64Array` 每次操作都要创建 `BigInt` 对象开销很大。因此我们在 JS 里用 `Uint32Array(2048)` 来表示 65536 比特（同样是 8192 字节），配合经典的 SWAR `popcnt32` 算法，在 V8 里跑得非常快。

```ts
const MAX_ARRAY_SIZE = 4096;
const BITMAP_WORDS = 2048; // 2048 * 32 bits = 65536 bits = 8192 bytes

/**
 * SWAR 算法计算单个 32 位无符号整数的 1 比特数量（Hamming Weight）
 */
function popcnt32(v: number): number {
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * 有序 uint16 数组二分查找：找到返回下标，否则返回 -(插入点 + 1)
 */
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

/**
 * Galloping 二分查找：先指数跳跃缩小上界，再二分
 */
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
    if (idx >= 0) return this; // 已存在

    // 超过 4096 阈值，立刻晋升为 BitmapContainer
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
        // 取出最低位的 1：Math.clz32(w & -w) 对应 31 - trailingZeros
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
```

有了两种容器之后，容器之间的交集（`intersectContainers`）和并集（`unionContainers`）就能直接按上面拆解的策略写出来：

```ts
function intersectArrayArray(a: ArrayContainer, b: ArrayContainer): ArrayContainer | null {
  if (a.cardinality > b.cardinality) return intersectArrayArray(b, a);
  const out = new Uint16Array(a.cardinality);
  let k = 0;

  if (a.cardinality * 64 < b.cardinality) {
    // 规模悬殊：对小数组逐个做 Galloping 搜索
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
    // 规模接近：双指针归并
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
  // Bitmap ∩ Bitmap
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
  // 结果基数 <= 4096，自动降级回 ArrayContainer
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
  // Array ∪ Array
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
  // 合并上界超过 4096 时，先按 Bitmap 写入，最终若去重后 <= 4096 再降级
  const bm = aa.toBitmapContainer();
  for (let i = 0; i < ab.cardinality; i++) bm.add(ab.data[i]);
  return bm.cardinality <= MAX_ARRAY_SIZE ? bm.toArrayContainer() : bm;
}
```

最后把一级分桶索引（`keys` + `containers`）封装成 `RoaringBitmap32`：

```ts
export class RoaringBitmap32 {
  private keys: Uint16Array = new Uint16Array(4);
  private containers: Container[] = [];
  private size = 0; // 活跃桶数量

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

这套不到 230 行的代码已经完整覆盖了 Roaring 的核心骨架：按高 16 位二分定位桶，低 16 位在 `ArrayContainer` 与 `BitmapContainer` 之间根据 `4096` 自动切换，交集支持 Galloping 搜索与 `popcnt32` 计数降级。

我们可以用一小段测试代码验证它的自动晋升、降级以及交并集行为：

```ts
const active7d = new RoaringBitmap32();
const buyers = new RoaringBitmap32();

// 往同一个高 16 位桶里写入 5000 个连续用户，触发 Array -> Bitmap 晋升
for (let id = 100_000; id < 105_000; id++) {
  active7d.add(id);
}
// 写入少量购买用户，落在 ArrayContainer 里
for (let id = 100_000; id < 100_200; id += 2) {
  buyers.add(id);
}

const target = active7d.and(buyers);
console.log(target.cardinality); // 100
console.log(target.has(100_002)); // true
console.log(target.has(100_003)); // false
```

如果把这段代码放到 Bun 或 Node.js 里跑基准测试，你会发现即便没有 C++ 的 AVX2 指令，仅靠 `Uint16Array`、`Uint32Array` 和 `popcnt32`，一千万次随机写入和百万级集合交集的耗时也完全在几十毫秒级别；相比 JS 原生的 `Set<number>`（每个数字在 V8 里都要占掉哈希槽和指针开销，存一千万个整数能吃掉 400 MB 以上堆内存），内存差距更是直接拉开几十倍。

---

## 七、真实工程里的 Roaring，以及什么时候千万别用它

今天如果你在用主流的数据引擎或搜索引擎，几乎天天都在间接享受 Roaring Bitmap 带来的红利：

- **Apache Lucene / Elasticsearch**：Lucene 5 之后引入了 `RoaringDocIdSet`，用来缓存倒排索引的 Filter 结果和跳过列表。在一个包含几千万文档的分段（Segment）里，常见词（比如电商里的"手机"）的倒排链用 Bitmap 容器，生僻词直接用 Array 容器，大段连续导入的日志文档用 Run 容器。相比早年的固定位图缓存，Elasticsearch 的 Filter Cache 内存命中率直接上了一个台阶。
- **ClickHouse**：内置了 `AggregateFunctionGroupBitmap`（`groupBitmap`、`bitmapAnd`、`bitmapOr`、`bitmapHasAll` 等函数），底层直接链接了 `CRoaring`。很多公司用 ClickHouse 做千万级用户的留存分析（Retention）和漏斗计算（Funnel）：不再按每条事件去跑高成本的 `COUNT(DISTINCT user_id)`，而是提前按天、按事件把用户 `uint32` ID 聚合成一个 `AggregateFunction(groupBitmap, UInt32)` 列存下来。算 7 日留存时，数据库只需要把第 1 天和第 7 天的两个 RoaringBitmap 拉出来做一次 `bitmapAndCardinality`，几十毫秒就能出结果。
- **Apache Druid**：早期版本的 Druid 索引默认用 Concise 位图，后来全面切换到了 Roaring Bitmap，官方基准测试里布尔组合查询吞吐量直接翻了好几倍，尤其在多维过滤交集上甩开了 Concise 一大截。
- **Redis**：虽然原生 `SETBIT` 还是非压缩位图（单 Key 最大 512 MB），但社区的 `RedisRoaring` 模块把 `CRoaring` 搬进了 Redis，用来扛高并发实时人群圈选和去重计数。

但这并不代表 Roaring 是银弹。在工程选型里，有三种情况**千万不要直接上 Roaring Bitmap**：

### 1. 没有经过字典编码的随机 UUID 或哈希值

这是新手最容易踩的坑。有人想用 Roaring64 来存一亿个经过 MurmurHash64 或 SipHash 计算出来的用户指纹，或者直接截取 UUIDv4 的前 64 位。

你想一下会发生什么：均匀分布的 64 位哈希值，高 48 位几乎**全都不重复**！这意味着一亿个数字会散落到将近一亿个不同的容器里，**平均每个容器只有 1 个元素**。这时候 Roaring 不仅没有任何压缩效果，反而因为每个容器都要维护 ART 树节点指针、容器对象头和 2 字节的 `ArrayContainer` 负载，内存膨胀成原始 64 位整数数组的 **5 到 10 倍**，查询速度也比单纯的有序数组或哈希表慢得多。哪怕退一步用 32 位哈希（比如 CRC32）往 `RoaringBitmap32` 里塞 100 万个随机整数，平均每个桶也才分到 `1,000,000 / 65536 ≈ 15` 个元素，虽然还能工作，但完全失去了稠密位图和连续游程的优势。

正确的做法是先做**字典编码（Dictionary Encoding）**，把离散的 UUID、手机号或设备指纹映射成连续自增的 `0, 1, 2...` 整数 ID，再喂给 Roaring。只要业务 ID 本身是连续自增的，或者经过了排序重编码，Roaring 就能发挥出十倍以上的压缩威力。

### 2. 极小集合（元素常年不超过几十个）

如果你的业务里 95% 的集合只有 3 到 15 个整数（比如文章的标签 ID 集合、用户的关注分组），别上 Roaring。一个 `RoaringBitmap` 对象本身的空壳开销（`keys` 数组 + `containers` 数组 + 容器包装对象）在 JVM 或 V8 里轻松超过 64 到 128 字节，远不如直接存一个紧凑的 `uint32[]` 排序数组。只有当集合规模跨度很大（从几百到几千万都有），或者需要频繁和超大集合做交并集时，Roaring 的统一抽象才值回票价。

### 3. 需要频繁做带权区间求和或前缀统计

Roaring 擅长集合运算（交、并、差、异或）和基数统计（Cardinality），以及通过累加各容器的基数来实现还算不错的 `rank(x)`（计算小于等于 `x` 的元素个数）。但如果你的核心诉求是给每个 ID 挂一个权重、做频繁的区间数值聚合或前缀和更新，位图天生不带数值载荷，这时该用 Fenwick Tree（树状数组）或 B+ 树，而不是硬往位图上套。

过去十年，Roaring Bitmap 能成为数据库和搜索引擎里的事实标准，主要得益于它顺着硬件特性做设计：高 16 位把单个容器锁在 8 KB 以内，让工作集稳稳留在 L1 缓存；`4096` 这条分割线把稀疏、稠密、连续三种分布分别引向各自的快路径。下次再遇到亿级 ID 集合的内存爆炸问题，可以先看看自己的数据分布，只要它满足整型和一定的局部聚集性，Roaring 基本都能把内存和延迟同时压下来。

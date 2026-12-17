---
id: "post-timsort"
type: "post"
slug: "timsort-and-adaptive-sorting"
locale: "zh-CN"
title: "Timsort 与自适应排序：真实世界的数据从来不是随机的"
summary: "为什么用 Math.random() 跑出来的排序基准测试往往会误导人？从自然顺串、稳定性陷阱、minrun 位运算、2015 年归并栈溢出 Bug，到 Galloping 模式与 Powersort 的演进，拆解 Timsort 统治主流语言标准库二十年的底层逻辑。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "算法"
  - "排序"
  - "工程实践"
createdAt: "2026-05-30T09:15:00.000Z"
updatedAt: "2026-05-30T09:15:00.000Z"
publishedAt: "2026-05-30T09:15:00.000Z"
---

前几年做后台表格组件性能排查时，我踩过一个有意思的坑。业务方反馈，一张两万行的订单表，点一次"按创建时间排序"要卡顿将近 80 毫秒，但把同样的两万条数据换成随机生成的测试集，本地跑出的排序耗时却只有 10 毫秒出头。后来把线上数组 dump 下来一看才发现，里面绝大部分数据本来就是按时间排好序的，只是末尾混了几百条刚补录的历史单；而当时业务代码里手写了一个未经优化的 Lomuto 分区快排，每次选最后一个元素当 pivot，直接把算法退化成了 $O(n^2)$。

这件事让我重新审视了教科书里的排序结论。很多工程师写排序基准测试时，习惯随手敲一行 `Array.from({ length: 1_000_000 }, () => Math.random())`，跑完发现快排比归并排序快 30%，于是得出结论：快排就是通用排序之王。

但 `Math.random()` 生成的是信息熵拉满的纯随机白噪声，真实生产环境里几乎不存在这种数据。你平时在业务里见到的数组，绝大多数都带着某种结构：

- **多路时序日志拼接**：从 8 个 Kafka 分区拉出来的监控事件，每个分区内部基本按时间戳递增，拼到一个数组里准备统一展示时，实际上是 8 段有序序列首尾相连。
- **前端表格二次排序**：用户先按"成交额"排好序，接着又点了"按状态分组"，或者点了一下表头把升序切成了降序。数组里充斥着大量相等键值（ties）和局部逆序片段。
- **增量追加缓冲区**：本地缓存里原本是按 ID 排好序的一万条记录，新同步下来两百条脏数据直接 `push` 到末尾，触发重排。

如果一个排序算法面对已经排好序、或者由十几段有序序列拼起来的数组，依然老老实实地做满 $n \log_2 n$ 次比较，那它就是在浪费 CPU 周期。更隐蔽的一点在于硬件分支预测器（Branch Predictor）：在 `Math.random()` 生成的白噪声里，大小比较的结果接近 50% 随机翻转，CPU 分支预测器几乎一半时间都在猜错并冲刷流水线，各家算法在微基准测试里的差距往往被"分支预测失败"这层噪声掩盖了；可一旦换成真实世界里大段连续单调的数据，分支预测命中率能飙到 95% 以上，能不能利用好局部有序性，墙钟时间（wall-clock time）的差距会被瞬间拉开。

能够利用输入数据中已有的局部有序性（presortedness）、在有序度高时自动降低时间复杂度的算法，叫作**自适应排序（Adaptive Sorting）**。2002 年，Tim Peters 为 Python 2.3 设计了 Timsort，把自适应排序的工程实践推到了一个新高度。此后二十年里，Java（JDK 7 起的 `Arrays.sort` 对象排序）、V8 引擎（Chrome 70 / Node.js 12 起的 `Array.prototype.sort`）、Swift、Android 陆续把它请进了标准库。

V8 在 2018 年的那次大迁移就是个典型例子。在 Chrome 70 之前，V8 的 `Array.prototype.sort` 底层用 C++ 写了一套混合快排：数组长度小于等于 10 时用插入排序，大于 10 时切到三数取中快排。这套实现不仅在大数组上不保证稳定性，更糟糕的是它在面对前端最常见的"列表局部更新后重排"场景时，依然要走完整的快排递归。后来 V8 团队用自研的 Torque 语言重写了 `Array.prototype.sort`，直接换成了 Timsort，既一举解决了困扰前端工程师十多年的跨浏览器稳定性差异问题，也让局部有序数组的排序耗时直接掉了一个量级。

这篇文章跳过教科书式的复杂度表，直接顺着 Timsort 的几个核心设计决策，看看它是怎么从真实数据的结构里榨出性能的，又在工程上踩过哪些意想不到的坑。

---

## 一、自然顺串与稳定性陷阱

如果把一段任意数组从左到右扫描一遍，你总能把它切分成若干个单调递增或单调递减的连续子序列。Timsort 把这种天然存在的有序片段叫作 **Natural Run（自然顺串）**。

比如数组 `[12, 18, 25, 9, 6, 3, 14, 20]`，肉眼扫一眼就能拆成三个顺串：

```text
[12, 18, 25]   [9, 6, 3]   [14, 20]
  递增 run      递减 run     递增 run
```

中间那个 `[9, 6, 3]` 虽然是递减的，但只要原地做一次首尾双指针翻转（`reverseRange`），它就立刻变成了一个合法的递增顺串 `[3, 6, 9]`，代价仅仅是 $O(k)$ 次内存交换，零次额外比较。

做法看起来直接明了，但这里藏着 Timsort 的第一个细节陷阱：**递增顺串和递减顺串的边界判定条件，绝对不能对称。**

具体来说，Timsort 扫描顺串的规则是：
- 递增顺串允许相等元素，条件是 `a[hi] >= a[lo]`（非严格递增）；
- 递减顺串必须**严格递减**，条件是 `a[hi] < a[lo]`（不能带等号）。

为什么要把相等元素强行踢出递减顺串？答案是为了**稳定性（Stability）**。

假设我们正在对对象数组按 `score` 排序，数组开头长这样：

```text
[ { score: 5, id: "A" }, { score: 5, id: "B" }, { score: 3, id: "C" } ]
```

如果递减顺串允许 `<=`，算法从头扫描时，看到 `5 <= 5`、`3 <= 5`，就会把整个 `[5(A), 5(B), 3(C)]` 判定为一个递减顺串。接下来原地翻转，结果就变成了：

```text
[ { score: 3, id: "C" }, { score: 5, id: "B" }, { score: 5, id: "A" } ]
```

注意看，`5(B)` 跑到了 `5(A)` 前面，相等元素的原始相对顺序被破坏了。对于数据库多列排序、或者前端表格的二次排序来说，这属于致命 Bug。

而一旦把递减判定收紧为严格小于 `<`，扫描函数看到前两个元素 `5(B) >= 5(A)`，就会立刻决定按**递增顺串**处理，把 `[5(A), 5(B)]` 划成一个顺串，在 `3(C)` 前面停下来。哪怕后面紧跟着一串严格递减的 `[5(A), 4(X), 3(C)]`，因为开头没有相等元素，翻转后也不会打乱任何相等键的相对位置。

在动态语言或泛型比较器里，比较函数的开销往往远高于数组元素交换。顺便提一个有意思的运行时细节：CPython 在 `list.sort()` 里专门做了类型嗅探优化，如果发现列表里全是同质 `int`、`float` 或 Latin-1 字符串，就会直接绕过通用的 `PyObject_RichCompareBool` 派发，走底层的 `unsafe_long_compare` 之类的专用比较函数；而 V8 引擎则面临另一个麻烦，JavaScript 允许用户在 `cmp(a, b)` 回调里偷偷修改原数组（比如在比较函数里调 `arr.push()` 或改写元素），所以 V8 的 Timsort 在开排前必须先对数组长度和元素做一次隔离快照，排完再写回原数组，防止内存越界。

回到算法本身，`countRunAndMakeAscending` 只用一次线性扫描就把"原本就有序"和"原本完全逆序"这两种极端情况全部消化掉了：

- 完全升序的数组：1 个 run，扫描一遍 $O(n)$ 结束，零归并。
- 完全降序的数组：1 个 run，扫描一遍加原地翻转 $O(n)$ 结束，依然零归并。

从信息论来看，如果一个长度为 $n$ 的数组由 $m$ 个自然顺串组成，第 $i$ 个顺串长度为 $r_i$，那么把这个数组排好序的比较次数下界会从 $\Omega(n \log n)$ 降到由顺串熵决定的下界：

$$\Omega\left(n + \sum_{i=1}^{m} r_i \log \frac{n}{r_i}\right)$$

当 $m$ 远小于 $n$ 时，这个下界比 $n \log n$ 小得多。拿前面提到的 8 个 Kafka 分区举例：假设每个分区拉出来 125,000 条有序事件，总计 $n = 1{,}000{,}000$ 条。代入顺串熵公式，理论上界大约只需要 $10^6 + 10^6 \times \log_2 8 = 4 \times 10^6$ 次比较；而普通快排不管三七二十一，都要做大约 $1.39 \times n \ln n \approx 1.9 \times 10^7$ 次比较，足足多出将近五倍的工作量。Timsort 做的第一件事，就是尽可能贴近这个理论下界。

---

## 二、`minrun` 的位运算魔法与二分插入排序

自然顺串在有序数据上省事，但一旦遇到真正接近随机的数据，平均每两个元素就会断成一个 run。如果数组长度是 $100{,}000$，直接拿 50,000 个长度为 2 的小顺串去跑归并，函数调用、栈维护、临时数组拷贝的开销会把性能拖垮。

所以 Timsort 规定了一个最小顺串长度阈值 **`minrun`**。如果当前扫出来的自然顺串长度 `runLen < minrun`，就强行用插入排序把后面紧挨着的元素并进来，把顺串撑大到 `min(minrun, 剩余长度)`。

这里有两个工程问题：第一，`minrun` 到底取多少合适？第二，用什么排序去撑大短顺串？

### 为什么是 32 到 64，而且还带位运算？

很多人背八股文只记得"`minrun` 在 32 到 64 之间"，但很少想过为什么不是固定写死 `32` 或 `64`。

假设你的数组长度 $N = 1000$。如果写死 `minrun = 64`，在最坏情况下（完全随机数据），你会切出 $\lceil 1000 / 64 \rceil = 16$ 个顺串；如果 $N = 1025$，同样用 `64`，就会切出 $\lceil 1025 / 64 \rceil = 17$ 个顺串。

`16` 和 `17` 看起来只差 1，对二叉树归并的影响却截然不同。16 个等长顺串刚好组成一棵完美的 4 层满二叉树，每一轮归并都是势均力敌的 1:1 对决；而 17 个顺串在最后会多出一个长度只有 1 的"孤儿顺串"，前面 16 个顺串归并成 1024 长度后，还要跟这个长度为 1 的顺串再做一次几乎全量拷贝的归并。

Tim Peters 的目标是：**让 $N / \text{minrun}$ 恰好等于 2 的幂，或者比 2 的幂稍微小一点点，绝对不要比 2 的幂多出一点零头。**

于是就有了 Timsort 里最著名的几行位运算（以 CPython 的 `MIN_MERGE = 64` 为例，Java 的 `Arrays.sort` 则取 `32`）：

```ts
function minRunLength(n: number): number {
  let r = 0; // 如果低位有任何 1 被移出，r 变为 1
  while (n >= 64) {
    r |= n & 1;
    n >>= 1;
  }
  return n + r;
}
```

我们来代几个具体数字验证一下它的效果：
- $N = 64$：不进入循环，返回 `64`。$64 / 64 = 1 = 2^0$。
- $N = 1000$（二进制 `1111101000`）：右移 4 次后变成 `62`（`111110`），期间移出的低 4 位是 `1000`，不全为 0，所以 `r = 1`。最终返回 `62 + 1 = 63`。算一下 $\lceil 1000 / 63 \rceil = 16 = 2^4$，完美避开了 `1000 / 62 = 16.12 -> 17` 的陷阱。
- $N = 1024$：低位全是 0，右移 5 次变成 `32`，`r = 0`，返回 `32`。$1024 / 32 = 32 = 2^5$。
- $N = 1025$：右移 5 次变成 `32`，因为最低位是 1，所以 `r = 1`，返回 `33`。算一下 $\lceil 1025 / 33 \rceil = 32 = 2^5$，再次精准卡在 2 的幂上！

`minrun` 落在 `[32, 64]` 之间，是权衡缓存局部性与归并层数后的经验甜区：太小会导致归并树太深，太大则会让后面要讲的插入排序搬移成本急剧上升。

### 二分插入排序（Binary Insertion Sort）

撑大短顺串时，Timsort 用的是**二分插入排序**，而不是普通插入排序。

普通插入排序对第 $i$ 个元素往前找插入位置时，平均要比较 $i/2$ 次；二分插入排序先用二分查找定位插入点，把比较次数压到了 $\lceil \log_2(i+1) \rceil$ 次。当 `minrun = 64` 时，插一个元素最多只需要 6 次比较。

你可能会问：比较次数是降到 $O(k \log k)$ 了，数组元素往后挪动不还是 $O(k^2)$ 次吗？

这正是 CPU 硬件特性起作用的地方。算一笔具体的硬件账：在 64 位机器上，一个 JS 对象引用或 Java 对象指针占 8 字节，`minrun = 64` 意味着整个顺串的指针数组总共只有 $64 \times 8 = 512$ 字节。现代 x86/ARM 处理器的 L1 数据缓存通常有 32 KB 或 48 KB，缓存行（Cache Line）大小是 64 字节。也就是说，这 512 字节刚好躺在连续的 8 个 L1 Cache Line 里。

把其中 32 个指针往后整体挪一位，CPU 的硬件预取器和向量化指令几纳秒就能跑完；反倒是比较函数 `cmp(a, b)`，在 Python 里可能是一次 `__lt__` 魔术方法分派，在 JavaScript 里可能是一次跨引擎边界的回调函数调用，在 Java 里可能是一次虚方法多态调用，单次调用的开销动辄二三十纳秒，如果比较的是字符串或者复杂对象属性，代价还要再翻几倍。

**用廉价的 L1 缓存内存拷贝，去换昂贵的比较器调用次数**，这笔买卖在高级语言运行时里稳赚不赔。

还有一个容易被忽略的优化：进入 `binaryInsertionSort` 时，前 `runLen` 个元素本来就是有序的，所以外层循环直接从 `start = lo + runLen` 开始，前面的元素一次也不用动。哪怕整个数组只有 20 个元素（小于 `MIN_MERGE`），Timsort 也会先调一次 `countRunAndMakeAscending` 把开头的自然顺串找出来，再交给二分插入排序收尾，绝不多做一次无谓的比较。

---

## 三、归并栈的不变量，以及 2015 年的世纪 Bug

拿到一个个长度至少为 `minrun` 的顺串后，Timsort 并不急着把所有顺串攒齐再统一归并。如果等到全部切分完再归并，一方面失去了缓存热度（刚切出来的顺串还在 L1/L2 Cache 里），另一方面也没法控制归并顺序。

Timsort 维护了一个待归并顺串的栈 `pending`，每生成一个新顺串就压入栈顶，然后尝试把栈顶附近长度相近的顺串合并掉。

问题来了：**什么时候该合并，合并哪两个？**

如果栈顶从下往上依次是 $A, B, C$（$C$ 是刚入栈的栈顶元素，$B$ 是次顶，$A$ 是倒数第三个），Tim Peters 在 2002 年定下了两条著名的栈不变量（Stack Invariants）：

1. $|A| > |B| + |C|$
2. $|B| > |C|$

只要栈顶三个顺串不满足这两条规则，就触发一次归并。为了保证栈上相邻顺串依然有序，不能跨过中间元素去合并 $A$ 和 $C$，只能选 $(A, B)$ 或者 $(B, C)$。Timsort 的策略是：把 $B$ 和 $A, C$ 中较小的那个合并。这样既保持了顺串的相邻关系，又尽量让两个长度接近的顺串碰在一起。

为什么是 $|A| > |B| + |C|$ 和 $|B| > |C|$？

因为如果从栈顶往下，顺串长度严格满足这两条不等式，那么从顶到底的最小可能长度序列是：

$$1, \; 2, \; 4, \; 7, \; 12, \; 20, \; 33, \; 54, \dots$$

每一项都等于前两项之和再加 1（其实就是斐波那契数列 $F_{k+2} - 1$），呈指数级增长（底数约为黄金分割比 $\varphi \approx 1.618$）。因为 $F_{87} - 1 \approx 6.79 \times 10^{17} < 2^{64} < F_{88} - 1$，哪怕你要排序一个包含 $2^{64}$ 个元素的数组，这个栈的深度也绝对不会超过 85！因此 Timsort 在初始化时，只需要固定分配一个长度不超过 85（对于 32 位索引甚至只要 40，比如 OpenJDK 当时根据数组长度分了 5、10、19、40 四个档位，Android 里则是 49）的栈数组就够用了，完全不需要动态扩容。

这个设计稳稳运行了十三年，直到 **2015 年**，事情翻车了。

### Stijn de Gouw 等人发现的栈溢出漏洞

2015 年，荷兰和德国的一组研究人员（Stijn de Gouw、Jurriaan Rot、Frank S. de Boer 等）在用形式化验证工具 KeY 证明 OpenJDK `TimSort.java` 的内存安全性时，死活证不过去：证明器反复提示，`mergeCollapse` 循环结束后，栈不变量并不一定在整条栈上成立，栈数组存在越界写入风险。

起初连研究者自己都怀疑是不是验证规则太保守，直到他们顺着反例真的构造出了一组长度在几千万级别的整数数组（在 64 位 JVM 上用特定顺串长度序列拼出来），直接在 Java 7/8 和 Python 2.7 上跑出了 `ArrayIndexOutOfBoundsException` 和段错误。

问题出在哪里？来看当时 `mergeCollapse` 的伪代码逻辑：

```ts
// 2015 年修复前的逻辑
while (stackSize > 1) {
  let n = stackSize - 2; // 指向 B
  if (n > 0 && runLen[n - 1] <= runLen[n] + runLen[n + 1]) {
    // 违反了 A > B + C
    if (runLen[n - 1] < runLen[n + 1]) n--; // 如果 A < C，合并 A 和 B
    mergeAt(n);
  } else if (runLen[n] <= runLen[n + 1]) {
    // 违反了 B > C，合并 B 和 C
    mergeAt(n);
  } else {
    break;
  }
}
```

这段代码只盯着栈顶的 **3 个** 元素（`n-1`, `n`, `n+1`，即 $A, B, C$）。Tim Peters 当年下意识认为：入栈前整条栈都满足不变量，每次合并只改了栈顶这 3 个元素，只要把这 3 个元素修好，整条栈就依然合法。

**错就错在 `if (runLen[n - 1] < runLen[n + 1]) n--` 这一行。**

我们来亲手推演一个 6 元素的反例，看看不变量是怎么在眼皮底下被击穿的。假设当前栈里从底到顶有 5 个顺串：

```text
[ 185,  135,  45,  30,  10 ]
```

检查一下，每一层都严格满足两条不变量：
- `185 > 135 + 45`（`185 > 180`，成立）
- `135 > 45 + 30`（`135 > 75`，成立）
- `45 > 30 + 10`（`45 > 40`，成立）
- `30 > 10`（成立）

现在，一个新的顺串 `46` 入栈了，栈变成：

```text
[ 185,  135,  45,  30,  10,  46 ]
```

跟着 `while` 循环走一遍：
1. 看栈顶三个：`30, 10, 46`。`30 <= 10 + 46`（且 `30 < 46`），合并 `30` 和 `10` 得到 `40`。栈变成：
   `[ 185,  135,  45,  40,  46 ]`
2. 下一轮，看栈顶三个：`45, 40, 46`。满足 `45 <= 40 + 46`，而且注意看，`A = 45 < C = 46`！触发 `n--`，于是算法合并了 `45` 和 `40`，得到 `85`。栈变成：
   `[ 185,  135,  85,  46 ]`
3. 下一轮，看栈顶三个：`135, 85, 46`：
   - 检查 `135 > 85 + 46`（`135 > 131`，**成立！**）
   - 检查 `85 > 46`（**成立！**）
   - 于是 `while` 循环执行 `break`，认为整条栈已经安全了！

但你把目光往左多挪一位，看看栈底的 `[ 185, 135, 85 ]`：

$$185 \le 135 + 85 = 220$$

**最上面那条不变量被破坏了，但循环已经退出了。**

因为 `A` 和 `B` 合并后，新生成的 `85` 替代了原本的 `45`，放在了倒数第二的位置（`n`）。它上面那个元素 `135` 足够大，抗住了 `135 > 85 + 46`，挡住了循环继续往下检查的路；但再往下一层的 `185`，原本只要求大于 `135 + 45 = 180`，根本扛不住膨胀后的 `135 + 85 = 220`！

如果按这个模式不断构造恶意输入，就能让栈里的元素违背斐波那契增长律，栈深度突破预设上限（比如 Java 当时为 $2^{31}$ 规模分配的 40 个槽位，或者 Android 里的 49 个槽位），直接引发越界写入或崩溃。

### 修复方案

修复方法也简单：`mergeAt` 最多会影响到倒数第四个元素 `n - 2`，直接在条件里把 `n - 2`（即 $W > X + Y$）拉进来一起检查就行：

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

当然，也有另一种更彻底的修复方式：直接增大栈的预分配上限（比如按最坏情况多留几十个槽位），或者像 CPython 3.11 那样干脆换掉整个归并策略（后文会讲到的 Powersort）。JDK、CPython 和 V8 当年在收到报告后都火速加上了 `n - 2` 的检查。

这件事在算法工程史上颇有代表性：一段被全球数亿台设备每天执行无数次的代码，凭经验写出来的循环不变量藏了一个四层嵌套的边界漏洞，十三年后才被形式化验证揪出来。

---

## 四、Galloping Mode（疾驰模式）与动态阈值

顺串切好了，栈平衡也保住了，最后落到最核心的操作：**把两个相邻的有序顺串 `run1` 和 `run2` 合并起来。**

最直观的写法是二路归并（two-way merge）：左指针 `p1` 指着 `run1`，右指针 `p2` 指着 `run2`，每次比较 `a[p1]` 和 `a[p2]`，把小的那个写进结果区，指针后移一步。

先看内存优化。普通归并排序通常需要一个大小为 $N$ 的辅助数组，但 Timsort 在这里省掉了一半以上：
1. 归并开始前，先用 `gallopRight` 在 `run1` 里找 `run2[0]` 应该插入的位置。`run1` 开头那些比 `run2[0]` 还小的元素本来就在最终位置上，直接跳过，一次都不用搬。
2. 同理，用 `gallopLeft` 在 `run2` 里找 `run1[len1 - 1]` 应该插入的位置。`run2` 末尾那些比 `run1` 最大值还大的元素也直接跳过。
3. 掐头去尾之后，比较剩下的 `len1` 和 `len2` 谁更短。如果 `len1 <= len2`，就把 `run1` 拷贝到临时缓冲区 `tmp`，从左往右原地归并（`mergeLo`）；如果 `len1 > len2`，就把 `run2` 拷贝到 `tmp`，从右往左倒着原地归并（`mergeHi`）。

这样一来，临时内存的开销上限从 $N$ 直接砍半到了 $\lfloor N/2 \rfloor$。更妙的是，如果 `run1` 的全部元素本来就都小于 `run2[0]`，第一步 `gallopRight` 就会直接返回 `len1`，`len1` 归零后函数直接 `return`，连 `tmp` 数组的拷贝和分配都省了。算一笔账：合并两个各长 10,000 的无重叠区间时，普通归并要走完 10,000 次比较和 20,000 次写入，而 Timsort 只需要 $\approx 2 \log_2(10000) \approx 27$ 次比较就原地收工，零拷贝。

对于百万级对象的排序，这种"先掐头去尾再决定要不要分配内存"的策略，能省下极其可观的 GC 压力和内存带宽。

但光有内存优化还不够。想象一个常见场景：你要合并两个各长 10,000 的数组，其中 `run1` 里的元素全在 `[1, 5000]`，`run2` 里的元素全在 `[5001, 10000]`，或者 `run1` 里每连续出现 500 个元素才轮到 `run2` 里的 1 个元素。

如果老老实实做普通二路归并，每拷贝一个元素就要调一次比较器 `cmp`，一万个元素就要比较一万次。可事实上，`run1` 已经连续赢了 `run2` 很多次，后面大概率还有一整批元素都比 `run2[p2]` 小。与其一个一个比较，不如直接定位：**`run1` 后面到底还有多少个元素比 `run2[p2]` 小，能不能整块 `slice` 搬过去？**

这就是 Timsort 另一大杀器：**Galloping Mode（疾驰模式）**。

```text
普通二路归并：
run1: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, ..., 500, 999]
run2: [600, ...]
      ^ 连续赢 7 次（MIN_GALLOP = 7）后触发 Gallop！

Gallop 指数搜索：
步长 1 -> 3 -> 7 -> 15 -> 31 -> 63 -> 127 -> 255 -> 511 (停！a[511]=999 > 600)
然后在 [255, 511] 区间内二分查找精确边界 -> 10 几次比较直接定位到 500，整块搬走！
```

Gallop 的查找分两步：
1. **指数搜索（Exponential Search / Gallop）**：从偏移量 `1` 开始，按 `1, 3, 7, 15, ...`（即 $2^k - 1$）成倍往前跳，直到找到第一个大于（或大于等于）目标值的位置 `ofs`，锁定区间 `(lastOfs, ofs]`。如果目标元素就在前方不远处，几步就能撞到上界，比直接全局二分查找快得多（只需 $O(\log p)$ 次比较，其中 $p$ 是实际跨越的偏移量，而不是整个数组长度 $n$）。
2. **二分查找（Binary Search）**：在锁定好的小区间 `(lastOfs, ofs]` 里做标准二分查找，确定精确的批量拷贝长度 `count`。

拿到 `count` 之后，直接用一段连续循环（或者底层 `System.arraycopy` / `memcpy`）把 `count` 个元素一口气搬过去，省掉了中间几百次无意义的逐个比较。

这里还有两个容易被忽略但极其精妙的细节。第一是 `gallopLeft` 和 `gallopRight` 里的 **`hint` 参数**。在 `mergeAt` 掐头去尾时，我们传给 `gallopRight` 的 `hint` 是 `0`（从头开始跳），传给 `gallopLeft` 的 `hint` 是 `len2 - 1`（从末尾往前跳）。为什么不统一从中间二分？因为真实业务里两个相邻顺串往往只在交界处有少量重叠。从边界 `hint` 出发做指数探测，如果重叠区只有 10 个元素，探测 3 步就锁定区间了，根本不需要 $\log_2 N$ 次比较。

第二是 **`mergeLo` 与 `mergeHi` 的对称方向**。当左边 `run1` 更短时，把 `run1` 拷进 `tmp`，从左往右往 `a[base1]` 写回；写指针 `dest` 永远落后于或追平右边的读指针 `cursor2`，绝不会把 `run2` 还没读到的元素覆盖掉。反过来，如果右边 `run2` 更短，把 `run2` 拷进 `tmp` 后，写指针就必须从 `base2 + len2 - 1` 开始**从右往左倒着写**（即 `mergeHi`），这样写指针才不会踩进左边 `run1` 还没读到的区域。这也是为什么 `mergeHi` 看起来几乎是 `mergeLo` 的镜像翻版，却一个也不能少。

### 动态调整的 `minGallop`

但 Gallop 也不是白吃的午餐。如果数据是高度随机交叉的（比如 `run1` 和 `run2` 你一个我一个交替胜出），每次进入 Gallop 都要做指数探测加二分查找，单步比较次数反而比普通二路归并的 1 次比较更贵。

为了避免在随机数据上自损性能，Timsort 把进入疾驰模式的门槛 `minGallop` 做成了**自适应动态阈值**（初始值 `MIN_GALLOP = 7`）：

- 在普通归并循环里，如果 `run1` 连续赢了 `minGallop` 次（或 `run2` 连续赢了 `minGallop` 次），就切入 Gallop 模式。
- 在 Gallop 模式里，每当双方各自通过 `gallop` 一次性搬走的元素数量都小于 `MIN_GALLOP`（说明数据其实没那么偏斜，疾驰占不到便宜了），就退出 Gallop 模式，同时执行 **`minGallop++`**，提高下次进入的门槛。
- 反过来，只要 Gallop 模式还在继续（说明至少有一边单次搬走了 $\ge 7$ 个元素，疾驰大赚特赚），每轮结束后就执行 **`minGallop--`**（最低减到 `1`），鼓励后续归并更快进入疾驰状态。

在高度偏斜的数据上，`minGallop` 很快会降到 `1`，算法几乎全程都在用指数跳搜整块搬运；在纯随机数据上，`minGallop` 会迅速飙升到几十上百，彻底退化回基础但单步开销极低的二路归并。

顺便一提，`gallopLeft` 和 `gallopRight` 的区别同样是为了**稳定性**：
- `gallopLeft(key, a, base, len, hint, cmp)` 寻找的是**第一个大于等于 `key` 的位置**（遇到相等元素会停在相等块的左边）。
- `gallopRight(key, a, base, len, hint, cmp)` 寻找的是**第一个严格大于 `key` 的位置**（遇到相等元素会越过相等块，停在右边）。

在 `mergeLo` 里，左边序列 `tmp` 来自原数组的较前位置，右边序列 `a` 来自原数组的较后位置。当元素相等时，必须优先取左边 `tmp` 的元素。所以：
- 拿右边 `a[cursor2]` 去左边 `tmp` 里找插入点时，要用 **`gallopRight`**（确保把 `tmp` 里所有与 `a[cursor2]` 相等的元素都先搬走）；
- 拿左边 `tmp[cursor1]` 去右边 `a` 里找插入点时，要用 **`gallopLeft`**（确保遇到相等元素时停在 `a` 相等块的最左边，把位置让给 `tmp[cursor1]`）。

少写错一个 `Left`/`Right`，稳定性就保住了；写反了，相等元素的顺序就会当场翻转。

---

## 五、核心逻辑的 TypeScript 完整实现

纸上谈兵不如看代码。下面是一份可以直接运行的 TypeScript 核心实现，涵盖了前面拆解的所有关键部件：`minRunLength`、`countRunAndMakeAscending`、`binaryInsertionSort`、带 2015 年修复的 `mergeCollapse`、`gallopLeft` / `gallopRight`，以及带动态阈值的 `mergeLo`（为控制篇幅，这里补充了等价对称的 `mergeHi` 骨架与完整 `mergeLo` 逻辑，整体可直接跑通任意数组排序）。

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
 * 扫描从 lo 开始的自然顺串，若严格递减则原地翻转为递增，返回顺串长度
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
    // 严格递减：绝不能用 <=，否则会破坏相等元素的稳定性
    while (runHi < hi && cmp(a[runHi], a[runHi - 1]) < 0) {
      runHi++;
    }
    reverseRange(a, lo, runHi);
  } else {
    // 非严格递增
    while (runHi < hi && cmp(a[runHi], a[runHi - 1]) >= 0) {
      runHi++;
    }
  }
  return runHi - lo;
}

/**
 * 二分插入排序：假设 [lo, start) 已经有序，将 [start, hi) 插入其中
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

    // 将 [left, start) 整体右移一位
    let n = start - left;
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
 * 寻找第一个 >= key 的位置（停在相等元素左侧）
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
 * 寻找第一个 > key 的位置（越过相等元素，停在右侧）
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
   * 维护归并栈不变量（包含 2015 年修复的 n-2 第四层检查）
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

    // 掐头：run1 开头小于 run2[0] 的元素无需移动
    const k = gallopRight(this.a[base2], this.a, base1, len1, 0, this.cmp);
    base1 += k;
    len1 -= k;
    if (len1 === 0) return;

    // 去尾：run2 末尾大于 run1[len1-1] 的元素无需移动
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

  /**
   * len1 <= len2 时，将 run1 拷入 tmp，从左往右原地归并（含 Gallop 模式）
   */
  private mergeLo(base1: number, len1: number, base2: number, len2: number): void {
    const a = this.a;
    const cmp = this.cmp;
    const tmp = this.tmp;
    this.copyRange(a, base1, tmp, 0, len1);

    let cursor1 = 0;
    let cursor2 = base2;
    let dest = base1;

    // 因为前面已经掐头去尾，run2[0] 必然严格小于 run1[0]，先落位一个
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

      // 普通二路归并阶段，直到某一方连续胜出 minGallop 次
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

      // 切入 Gallop 疾驰模式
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
      minGallop += 2; // 退出疾驰时提高门槛，防止在随机数据上震荡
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

  /**
   * len1 > len2 时，将 run2 拷入 tmp，从右往左倒序原地归并
   */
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

注意 `mergeLo` 和 `mergeHi` 最后那个 `throw new Error("Comparison method violates its general contract!")`：你在写 Java 时可能见过一模一样的报错信息 `IllegalArgumentException: Comparison method violates its general contract`。

### 工程落地时的三个隐蔽细节

把上面这段代码真正放到生产环境里，还有三个容易踩坑的工程细节值得单独拎出来说：

**第一，比较器必须满足严格弱序（Strict Weak Ordering）。** 很多业务代码排序之所以崩溃，就是因为自定义 `cmp(a, b)` 偷懒写了 `(a, b) => a.score > b.score ? 1 : -1`，忘了相等时返回 `0`（不满足反对称性 `cmp(a, a) === 0`）；或者字段里混进了 `NaN`，导致 `a < b` 和 `b < a` 全是 `false`（破坏传递性）。甚至有人图省事写 `arr.sort(() => Math.random() - 0.5)` 来做数组洗牌。在基础版归并或快排里，这种坏比较器顶多让你得到一个"看起来乱七八糟但没报错"的数组；但在 Timsort 里，因为 `gallop` 假设序列严格单调、且 `mergeLo` 假设 `run2[0]` 在掐头去尾后严格小于 `run1[0]`，坏比较器会直接击穿边界假设，要么把索引减到负数，要么当场抛出 `general contract` 异常。

**第二，临时缓冲区 `tmp` 的懒分配与复用。** 上面的 `TimSorter` 把 `tmp` 初始化为空数组，直到真正触发 `mergeLo` 或 `mergeHi` 时才按需写入。这样做的收益立竿见影：如果输入数组本来就是完全升序或完全降序的，整个排序过程只会产生 1 个顺串，一次 `mergeAt` 都不会触发，额外堆内存分配直接是 **0 字节**。即便发生了归并，在 Java 或 C++ 等静态语言实现里，也会把 `tmp` 的容量按当前需要归并的 `min(len1, len2)` 动态扩容（封顶 $N/2$），并在后续更大规模的归并里直接复用同一块缓冲区，避免在循环里反复 `malloc/free` 或制造大量短命的 GC 对象。

**第三，基准测试必须用真实快照。** 如果你的业务代码确实需要自己写排序（或者在评估不同语言/库的性能），千万别只拿随机数组跑完就下结论。比较靠谱的做法是从线上抓几份典型输入快照（比如刚拉下来的日志切片、用户连续点过两次排序后的表格状态），同时统计**比较器调用次数**和**总耗时**。你会发现很多时候，换一个能吃掉自然顺串的算法，比抠微优化省出来的收益大得多。

---

## 六、Timsort 之后：Powersort 与 pdqsort

Timsort 统治了将近二十年，后来主流语言标准库在排序算法上又往前迈了两步，主要沿着两条路线演进：**Powersort** 和 **pdqsort**。

### Powersort：用理论最优的归并树干掉启发式栈不变量

2018 年，J. Ian Munro 和 Sebastian Wild 提出了 **Powersort**。2022 年，CPython 3.11 正式用 Powersort 替换掉了原本 Timsort 的归并策略（PyPy 随后跟进，Rust 标准库在设计新一代稳定排序 `driftsort` 时也吸收了类似的思想）。

为什么 CPython 要换掉自家老祖宗 Tim Peters 的归并策略？

因为 Timsort 的那两条栈不变量（$A > B + C$ 和 $B > C$）只是局部贪心启发式规则。虽然它能把栈深度压在 $O(\log N)$，但并不保证整棵归并树的总代价是最优的。在某些特定的顺串长度分布下，Timsort 依然会做出明显吃亏的合并决策，而且还带着 2015 年那种必须小心翼翼维护四层边界的心智负担。

Powersort 的思路干脆得多：它利用**近乎最优二叉搜索树（Nearly-Optimal Binary Search Tree）**的经典结论，把每两个相邻顺串之间的边界映射成一个整数 **Power（节点权值/树深度）**。

具体怎么算？假设数组总长度为 $N$，第 $i$ 个顺串覆盖区间 $[s_1, e_1)$，第 $i+1$ 个顺串覆盖 $[s_2, e_2)$（这里 $e_1 = s_2$）。分别算出两个顺串的中点在全长 $N$ 下的归一化小数位置：

$$m_1 = \frac{s_1 + e_1}{2N}, \qquad m_2 = \frac{s_2 + e_2}{2N}$$

把 $m_1$ 和 $m_2$ 写成二进制小数，从小数点后第一位开始往右比对，它们**第一个不相同的比特位所在的位置**，就是这两个顺串在理想最优归并树里的公共祖先深度（即 `node_power`）。借助现代 CPU 的前导零计数指令（`clz`）或者定点数整数除法/移位循环，这个 `node_power` 可以在 $O(1)$ 时间内用纯整数位运算算出来，连浮点数都不用碰。

举个直观的小例子。假设数组总长 $N = 100$，依次扫描出三个顺串，长度分别是 `40, 20, 40`：
- 第一个顺串中点在 $20 / 100 = 0.20$，第二个中点在 $50 / 100 = 0.50$。写成二进制小数，$0.20_{10} = 0.0011\dots_2$，$0.50_{10} = 0.1000\dots_2$，它们在小数点后第 1 位就分道扬镳了，所以边界 `power = 1`。
- 第二个顺串中点在 $0.50$，第三个中点在 $80 / 100 = 0.80_{10} = 0.1100\dots_2$。它们小数点后第 1 位都是 `1`，到第 2 位才分开（`0` vs `1`），所以边界 `power = 2`。

按照"**栈上边界的 `power` 必须严格单调递增**"的规则，当第三个顺串（长度 40）准备入栈时，看到前一个边界的 `power = 1` 小于新边界的 `power = 2`，不合并；等扫描结束统一收尾弹出时，先合并 `power` 更大的右边那对 `(20, 40)` 得到 `60`，再合并 `(40, 60)` 得到 `100`。整个过程总共需要搬移 $60 + 100 = 160$ 个元素；如果先错误地合并了 `(40, 20)` 再合并 `(60, 40)`，虽然结果也一样，但在顺串分布更不对称时，这种按比特位对齐的合并顺序就能实打实地省下大量不必要的二次拷贝。

一旦有了 `node_power`，归并栈的规则就简单到只剩一句话：**保证栈上顺串边界的 `power` 严格单调递增**。新顺串入栈前，只要栈顶的 `power` 大于等于新边界的 `power`，就弹出合并。循环结束、所有顺串扫描完之后，把栈里剩下的顺串从顶到底依次合并即可。

这样一来，既彻底告别了 2015 年那种隐蔽的栈溢出风险（栈深度严格被限制在 $\lfloor \log_2 N \rfloor + 1$ 以内，64 位系统下连 64 都不到），又在理论上证明了总归并代价可以贴近顺串熵极限 $O(n + H \cdot n)$。在 CPython 3.11 的真实基准测试里，面对特定结构的数据，Powersort 的归并开销比 Timsort 再降 10% 左右，代码反而更短、更容易做形式化证明。

### pdqsort：不需要稳定性时的极致选择

另一条路线针对的是**不需要稳定性**的场景，代表作是 Orson Peters 设计的 **pdqsort（Pattern-Defeating Quicksort）**。目前 Rust 的 `slice::sort_unstable` 和 Go 1.19+ 的 `slices.Sort` 底层用的都是它。

Timsort 和 Powersort 再怎么优化，因为必须保证稳定性，最坏情况下还是得分配最多 $N/2$ 的辅助数组。如果你要排的是几百万个纯数字、`struct` 坐标点或者不需要保留相等键顺序的中间数据，这 $N/2$ 的堆内存分配和拷贝开销就是纯浪费。

pdqsort 保留了自适应排序对"有序度"的敏感，同时把空间复杂度压回了 $O(\log N)$（纯原地）：

1. **三路/对称混合底盘**：核心是快排（Quicksort），用 `bad_allowed` 计数器监控不平衡分区的次数，一旦超出 $\lfloor \log_2 n \rfloor$ 就果断切回堆排序（Heapsort）兜底最坏 $O(n \log n)$；子数组长度小于阈值（如 24）时切回插入排序。
2. **乐观局部插排（`partial_insertion_sort`）**：如果一趟分区后发现左右元素一次交换都没有发生（说明数据极有可能本来就是有序的，或者只差几个元素），pdqsort 会乐观地尝试一次受限预算的局部插入排序（最多允许移动 8 个元素）。只要能修好，直接返回，把近乎有序的数组压到接近 $O(n)$；一旦发现逆序对太多超出预算，立刻中止并继续走快排，绝不在乱序数据上浪费时间。
3. **重复元素聚拢与模式打乱**：遇到大量重复键值时，如果新选的枢轴（pivot）恰好等于上一轮父节点的枢轴，说明该值在数组里密度极高，算法会换用把相等元素全放到左边的分区策略，直接跳过整段相等区域；而如果某次分区极度失衡（小于总长度的 $1/8$），它会刻意把 `len/4`、`len/2`、`3*len/4` 这几个位置的元素做一次小范围换位，直接摧毁外部恶意构造的对抗性输入模式。

把三者放在一起对比，选型边界一目了然：

| 算法 | 稳定性 | 额外空间 | 自适应能力 | 典型落地场景 |
| :--- | :--- | :--- | :--- | :--- |
| **Timsort** | 稳定 | $O(n)$（最多 $n/2$） | 强（顺串 + 疾驰模式） | Java 对象数组、V8 JS 引擎、Python < 3.11 |
| **Powersort** | 稳定 | $O(n)$（最多 $n/2$） | 极强（理论最优归并树 + 疾驰模式） | CPython 3.11+、PyPy |
| **pdqsort** | 不稳定 | $O(\log n)$ 原地 | 强（模式检测 + 局部插排） | Rust `sort_unstable`、Go `slices.Sort` |

如果你平时在前端或后端需要评估排序性能，除了看上面这张表，动手压测时也建议至少构造五类数据集，而不是只测一轮纯随机：

1. **全有序与全逆序**：用来验证排序器在 $O(n)$ 最优路径上有没有多余的堆内存分配或无效比较。
2. **分段有序拼接（$k$ 个递增块）**：模拟多分区日志聚合或分页拉取后合并的场景，重点观察比较次数和 `gallop` 命中率。
3. **尾部少量乱序（95% 有序 + 5% 追加脏数据）**：模拟本地缓存增量同步后的重排，这是业务后台最常遇到、也最容易暴露手写快排退化的场景。
4. **高重复键值（10 万条数据只有 20 个枚举值）**：模拟按订单状态、国家码、标签分组排序，观察算法在大量 `cmp === 0` 时会不会陷入无意义搬移或破坏稳定性。
5. **纯随机白噪声**：作为最坏情况基线，确认算法的兜底上界没有明显短板。

---

## 小结

排序算法在工程里从来不只是两行 Big-O 复杂度表。Timsort 能用二十年，靠的是一连串针对真实数据和硬件特性的权衡：用 `countRun` 吃掉输入里本来就有的有序片段，用位运算 `minrun` 凑出均衡的归并树，用 L1 缓存友好的二分插排换取昂贵的比较器调用，再用带动态门槛的 `gallop` 避免在随机数据上自损性能。哪怕中间出过 2015 年那种四层栈边界漏洞，在需要稳定排序的场景下，它依然是最可靠的基准底座。

以后做排序基准测试或排查列表卡顿时，直接 dump 一份线上数组来跑往往比用 `Math.random()` 造数据更有用。

---
id: "post-myers-diff"
type: "post"
slug: "myers-diff-notes"
locale: "zh-CN"
title: "手写一遍 Myers Diff：Git 怎么在几毫秒里算出最小编辑路径"
summary: "从编辑图、对角线蛇行到 V[k] 轮廓推进，手写 TypeScript 版 Myers Diff，以及大括号错位时 Patience/Histogram Diff 是怎么救场的。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "算法"
  - "Git"
  - "Diff"
createdAt: "2026-05-02T15:00:00.000Z"
updatedAt: "2026-05-02T15:00:00.000Z"
publishedAt: "2026-05-02T15:00:00.000Z"
---

写过算法题的人都熟悉 LCS：开二维数组 `dp[i][j]`，时间空间都是 `O(NM)`。比对几十个字符够用，放到代码仓库里马上瘫痪：两个 10,000 行的文件，`10000 * 10000` 个 `Int32` 要吃掉 400 MB 内存；而终端里敲 `git diff`，哪怕改了十几个大文件，结果照样几毫秒吐出来。

Git 默认的 diff 引擎来自 Eugene Myers 1986 年的论文《An O(ND) Difference Algorithm and Its Variations》。前几天我手写了一遍带回溯的 TypeScript 实现，写完最大的感受是：Myers 换了个坐标系，把“填满二维表”改成了“按编辑步数往外一圈圈试探”。

## 把 Diff 画成一张编辑图

设旧文件 `A` 有 `N` 行，新文件 `B` 有 `M` 行，把比对画成 `(0, 0)` 到 `(N, M)` 的网格图：

- **向右** `(x, y) -> (x + 1, y)`：删 `A[x]`，代价 +1。
- **向下** `(x, y) -> (x, y + 1)`：插 `B[y]`，代价 +1。
- **斜走** `(x, y) -> (x + 1, y + 1)`：仅 `A[x] === B[y]` 时允许，**代价 0**。

Myers 把连续斜走叫 **Snake（蛇行）**。真实改动里大部分行不变，图上布满长斜线。找最小编辑脚本（SES），等价于从 `(0, 0)` 到 `(N, M)` 找**横竖步数总和 `D` 最小**的路径。

```text
    0   1   2   (x: 删除 A)
  +---+---+
0 | \ |   |
  +---+---+
1 |   | \ |
  +---+---+
(y: 插入 B)
```

这其实就是 0-1 BFS 最短路，但队列和 `visited` 集合太重，Myers 把二维搜索前沿压缩成了一维数组。

## 对角线 `k = x - y` 与 `d`-轮廓

给每条对角线编号 `k = x - y`：主对角线 `k = 0`；向右 `k` 变 `k + 1`；向下 `k` 变 `k - 1`；**沿 Snake 斜走 `k` 不变。**

同一条 `k` 上，`x` 越大 `y = x - k` 也越大，**靠右下的点严格碾压靠左上的点**。只需维护一维数组 `V`：`V[k]` 记录**花费 `d` 步时，对角线 `k` 上能到达的最大 `x`**。

从 `(0, 0)` 出发，`d` 步后只可能落在 `k ∈ {-d, -d + 2, ..., d - 2, d}`。求第 `d` 轮 `V[k]` 时，前驱只可能来自第 `d - 1` 轮的 `k - 1`（向右删，`x = V[k - 1] + 1`）或 `k + 1`（向下插，`x = V[k + 1]`）。取较大者（边界 `k = -d` 只能从 `k + 1` 来，`k = d` 只能从 `k - 1` 来），顺着 `a[x] === b[y]` 滑到底写回 `V[k]`。滑到 `x >= N && y >= M` 时终止，当前 `d` 就是最小编辑距离。

## 为什么复杂度能降到 `O((N + M)D)`

外层 `d` 跑到真实距离 `D` 就停；内层 `k` 步长为 2，每轮跑 `d + 1` 次，总计约 `D² / 2` 次。加上 Snake 滑行受网格投影限制，最坏复杂度是 `O((N + M)D)`。

10,000 行只改 20 行（`D = 20`）时，`O(NM)` 要扫 1 亿格；Myers 的 `V` 数组长 `2(N + M) + 1`，几十万次读写一两毫秒跑完，只有两文件完全无关时才退化到 `O(NM)`。

## 手写实现：前向搜索 + 快照回溯

只求距离 `D` 时 `V` 原地覆盖即可（`O(N + M)` 空间）；要输出增删行，每轮更新前把 `V` 存进 `trace`，抵达终点后倒推：

```ts
type Op = { type: "equal" | "insert" | "delete"; line: string };

export function myersDiff(a: string[], b: string[]): Op[] {
  const n = a.length, m = b.length, max = n + m;
  if (max === 0) return [];
  const off = max, v = new Int32Array(2 * max + 1), trace: Int32Array[] = [];

  for (let d = 0; d <= max; d++) {
    trace.push(v.slice()); // 保存 d - 1 轮轮廓
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[k - 1 + off] < v[k + 1 + off])
        ? v[k + 1 + off] : v[k - 1 + off] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) x++, y++;
      v[k + off] = x;
      if (x >= n && y >= m) return backtrack(a, b, trace, off);
    }
  }
  return [];
}

function backtrack(a: string[], b: string[], trace: Int32Array[], off: number): Op[] {
  const edits: Op[] = [];
  let x = a.length, y = b.length;
  for (let d = trace.length - 1; d >= 0; d--) {
    const vp = trace[d], k = x - y;
    if (d === 0) {
      while (x > 0 && y > 0) edits.push({ type: "equal", line: a[--x] }), y--;
      break;
    }
    const pk = k === -d || (k !== d && vp[k - 1 + off] < vp[k + 1 + off]) ? k + 1 : k - 1;
    const px = vp[pk + off], py = px - pk;
    while (x > px && y > py) edits.push({ type: "equal", line: a[--x] }), y--;
    edits.push(x === px ? { type: "insert", line: b[--y] } : { type: "delete", line: a[--x] });
  }
  return edits.reverse();
}
```

有两个坑要注意：一是 `trace.push(v.slice())` 放每轮开头，`d === 0` 时没有前驱编辑步，必须单独截断，否则会算出 `py = -1` 吐出假操作；二是平局用 `<`，保证同块 `-` 行总排在 `+` 行前面。生产环境会用双向搜索分治把空间压回 `O(N + M)`，但理解原理时快照回溯清晰得多。

## 大括号引发的“错位”：Patience 与 Histogram Diff

拿函数代码测试时，我撞上了最小编辑路径的经典尴尬。旧文件：

```c
void func1() {
  a();
}
```

把 `func1` 的 `a();` 改成 `b();` 并新增 `func2`：

```c
void func1() {
  b();
}

void func2() {
  a();
}
```

`myersDiff` 的实际输出是：

```diff
  void func1() {
+   b();
+ }
+ 
+ void func2() {
    a();
  }
```

它把旧 `func1` 的 `a();` 和 `}` 匹配到了新 `func2` 上。算法没错：直观改法要 6 步，把 `func1` 劈开只需 4 次插入（`D = 4`）。

问题出在**代码行并不等价**。`}`、空行、`return;` 等高频行没有锚点价值，Myers 只管步数最少，容易拿 `}` 把无关函数缝在一起。为此 Bram Cohen 提出 **Patience Diff**，Git 后来演化出 **Histogram Diff**：

1. Patience Diff 找两文件各自**只出现一次**的公共行（如函数签名，忽略 `}`），求最长递增子序列当锚点分段，块内跑 Myers。
2. Histogram Diff 放宽了条件，按频次挑**出现最少**的公共行当锚点，没有唯一行时也不会直接退化成纯 Myers。

这两个变种都是在 Myers 外面多包了一层锚点切分：先用唯一行或低频行把大文件切段，每段内部还是交给 `V[k]` 轮廓和 Snake 去跑。

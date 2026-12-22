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

拖动下面滑块步进 `d = 0..D`，可以直接看到每一轮 `V[k]` 轮廓如何在编辑图里推进、沿着对角线 Snake 免费滑行，并最终找出最短编辑路径：

```html live title="交互式 Myers Diff 编辑图：按步数 d 展开搜索前沿与最短路径" height="410"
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
      <button type="button" class="md-btn" data-a="ABCABBA" data-b="CBABAC">论文示例</button>
      <button type="button" class="md-btn" data-a="KITTEN" data-b="SITTING">kitten</button>
      <button type="button" class="md-btn" data-a="ABCDEF" data-b="ABXEFY">小改动</button>
    </div>
  </div>
  <div class="md-slider-row">
    <span class="md-meta">步数 d</span>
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
    elInfo.textContent = `d = ${curD} / ${maxD}` + (curD === maxD ? " (到达终点)" : "");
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
    lbl.textContent = "最小编辑脚本 (SES): ";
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

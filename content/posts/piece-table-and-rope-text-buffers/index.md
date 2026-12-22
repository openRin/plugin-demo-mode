---
id: "post-piece-table"
type: "post"
slug: "piece-table-and-rope-text-buffers"
locale: "zh-CN"
title: "Piece Table 与 Rope：为什么文本编辑器不能只用字符串数组"
summary: "从打开一个 120MB 日志文件把编辑器卡死说起，拆解 Gap Buffer、Piece Table、VS Code Piece Tree 与 B 树 Rope 的底层结构、内存账本、编码陷阱，并附带可运行的 TypeScript Piece Table 实现。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "数据结构"
  - "编辑器"
  - "算法"
createdAt: "2026-06-12T10:30:00.000Z"
updatedAt: "2026-06-12T10:30:00.000Z"
publishedAt: "2026-06-12T10:30:00.000Z"
---

去年排查一次线上慢查询事故，我顺手把导出的 120MB MySQL binlog 文本片段拖进了一个自己写的 Web 调试工具里。工具里的代码查看器当时图省事，直接用了 `<textarea>` 配上一个按 `\n` 切分的 `string[]` 行数组来做行号渲染。

结果页面直接白屏了 4 秒多。好不容易渲染出来，我在第一行敲了一个空格，键盘按下去到屏幕上出现光标移动，体感延迟接近 100 毫秒。打开 Chrome DevTools 的 Performance 面板录了一段，单次按键触发的脚本执行和 GC 停顿高达 84ms，早就击穿了 60fps 的 16.6ms 帧预算。

很多人刚写编辑器或者富文本组件时，都会下意识觉得“文本不就是字符串吗，按行拆成 `string[]` 不就行了”。这笔账在几百 KB 的配置文件上完全看不出问题，一旦文件体积涨到几十上百 MB，或者编辑次数上万，这种基于原生字符串和行数组的内存模型会直接把主线程拖垮。

我们先把这笔内存账算清楚：

1. **JavaScript 字符串是 UTF-16 编码的**。一个 120MB 的纯 ASCII 日志文件，读进 V8 堆里立刻变成 240MB，因为每个字符占 2 字节（哪怕 V8 有单字节 `SeqOneByteString` 优化，一旦混入中文注释或 Emoji，或者经过某些正则/切片拼接，很容易退化成双字节）。
2. **`text.split('\n')` 是内存杀手**。120MB 日志大概有 200 万行。`split('\n')` 会创建 200 万个独立的 `String` 对象，外加一个长度为 200 万的 `FixedArray` 指针数组。在 64 位 V8（开启指针压缩）下，每个对象头加指针引用少说 20 到 32 字节，光行数组本身的元数据开销就要吃掉 60MB 到 80MB 堆内存，再加上原始字符串，总内存直接飙到 350MB 以上。
3. **每次编辑都在制造垃圾**。如果你用一整块 `string` 存文本，在开头插入一个字符，就要重新分配一块 240MB 的内存并拷贝全部内容；如果你用 `string[]`，在第一行按一下回车，后面 200 万个数组元素全要向后挪一位（`Array.prototype.splice` 的底层内存搬运）。

有人可能会反驳：V8 引擎内部不是有 `ConsString`（绳索拼接字符串）和 `SlicedString`（切片字符串）优化吗？用 `str.slice(0, pos) + ch + str.slice(pos)` 不就不会立刻拷贝 240MB 了吗？

这话只对了一半。`ConsString` 确实能把单次 `+` 拼接延迟到纳秒级，但它是一棵不平衡的二叉树。当你在同一个文件里连续敲几千次键盘、或者做几百次局部替换时，这棵 `ConsString` 树会迅速退化成一条长长的链表。等到下一步你要渲染视图、执行正则匹配、或者调用 `charCodeAt` 按索引读取字符时，V8 发现树太深了，就会强制触发一次 `Flatten`（扁平化），把整棵树重新分配并拷贝成一块连续的 `SeqString`。更糟糕的是，`SlicedString` 只要被任何行数组元素引用着，就会把底下那整块 240MB 的父字符串死死钉在老生代（Old Space）里，GC 根本回收不掉，哪怕你其实已经删掉了 90% 的内容。

![编辑器缓冲区性能分析火焰图](./0001.jpg)

Chrome DevTools 抓到的火焰图里，主线程大半时间都在做数组搬运和 Scavenge/Mark-Sweep GC。其实就算你在 JS 层面用好了数据结构，把 120MB 文本直接扔进浏览器原生的 `<textarea>` 或 `contenteditable` 里照样会死。因为浏览器渲染引擎（Blink/WebKit）在底层必须为整个可编辑区域构建一套复杂的文本布局树（LayoutText / InlineNode），计算每一行的自动折行（Word Wrap）、双向文本排版（Bidi）以及几百万个行框（Line Box）的几何坐标。哪怕你只改了一个空格，浏览器也往往需要对后续大片区域重新执行 Layout 和 Paint，单帧直接飙到几百毫秒。

这也是为什么所有严肃的 Web 代码编辑器（Monaco、CodeMirror 6、Ace）都彻底放弃了把全文放进 DOM 的做法，而是采取“**内存中用专业缓冲区存全文 + 屏幕上只渲染可见视口那 40 行 DOM**”的虚拟滚动（Virtualization）架构。文本编辑器之所以被称为“数据结构教科书的实战场”，就是因为它必须同时满足几个互相打架的需求：冷启动要快、内存占用要接近文件原大小、任意位置插入删除要接近 O(1)、按行号跳转要快、还得支持多光标和无限次的撤销重做（Undo/Redo）。

要搞清楚现代编辑器怎么解决这些矛盾，得按时间线看看几种经典缓冲区的演化：Gap Buffer、Piece Table、VS Code 的 Piece Tree，以及 Rust 生态里最受青睐的 B 树 Rope。

---

## 一、Gap Buffer：Emacs 的经典方案，为什么现代编辑器不用了

在 Piece Table 普及之前，Gap Buffer（间隙缓冲区）是文本编辑器界的绝对主流，Emacs 至今还在用它。

Gap Buffer 的思路很直接：人写代码时，光标绝大多数时间都停在同一个位置连续打字。那我干脆只分配一块连续的字符数组，并在数组中间留一段“空隙（Gap）”，让这段空隙永远待在光标所在的位置。

```text
缓冲区总容量: 16 字节
文本内容: "Hello World"

初始状态 (光标在 "Hello" 后面，索引 5):
[ H | e | l | l | o | _ | _ | _ | _ | _ |   | W | o | r | l | d ]
                    ^                   ^
                gapStart=5          gapEnd=10

在光标处输入 "!":
直接写入 gapStart，然后 gapStart++，零内存拷贝！
[ H | e | l | l | o | ! | _ | _ | _ | _ |   | W | o | r | l | d ]
                        ^               ^
                    gapStart=6      gapEnd=10
```

只要你在光标附近连续输入或者退格删除（`gapStart--`），时间复杂度就是严格的 O(1)。而且因为整块文本在物理内存上是连续的，CPU 的 L1/L2 缓存命中率极高，逐字符扫描渲染的速度飞快。

那为什么 VS Code、Zed、Sublime Text 这些现代编辑器不直接用 Gap Buffer？主要是三个硬伤：

**第一，大文件下的远距离光标移动代价高。**
当你把光标从第 10 行挪到第 50 万行并敲下一个字母时，Gap Buffer 必须把间隙也跟着挪过去，这意味着一次跨越几十 MB 数据的 `memmove`。如果文件有 100MB，用户在文件头和文件尾之间反复横跳修改，每次切换位置都要搬运几十 MB 内存。

**第二，多光标编辑（Multi-cursor）直接破防。**
现代编辑器非常依赖多光标批量修改。假如你在 50 个不同的行同时加了光标，每敲一个字，50 个位置都要插入字符。单个 Gap Buffer 根本无法同时在 50 个地方保留间隙，只能每处理一个光标就把整个 Gap 搬运一次，一次按键触发 50 次大规模内存拷贝，复杂度直接退化成 O(M × N)。

**第三，大文件加载开销大，Undo 历史也不好做。**
Gap Buffer 要求把整个文件读进一块可写的连续内存里（如果间隙满了还得 `realloc` 扩容翻倍，最坏情况在 100MB 基础上申请 200MB 空间）。更麻烦的是，它是原地修改（in-place mutation）的。想要实现 Undo/Redo，你没法低成本地保存“前一秒的缓冲区快照”，只能额外维护一条像 Emacs `buffer-undo-list` 那样的反向操作日志链表，记录“在位置 X 插入了什么、删除了什么”，Undo 逻辑和所有修改路径耦合在一起。

实际工程里还有个细节：Gap Buffer 的间隙大小通常设为 1KB 到 4KB。当用户在某个位置连续粘贴一段 50KB 的 JSON 时，间隙瞬间被撑爆，缓冲区不得不立刻触发一次 `realloc` 扩容并把间隙后面的几十 MB 文本整体向后搬移。如果此时编辑器正好在做滚动渲染，主线程就会出现一次肉眼可见的卡顿。这也是为什么 Neovim、Kakoune 等现代终端编辑器即便沿用简单的内存模型，也会把文本按行拆块或引入分段缓冲，而不会死守单个巨型 Gap Buffer。

---

## 二、Piece Table：只追加，不覆盖

Piece Table（片段表）最早在 1980 年代由 Charles Crowley 在论文 *Data Structures for Text Sequences* 中系统总结，后来被 AbiWord 等文字处理软件采用。它的核心思路反其道而行之：**原地修改文本这么麻烦，干脆永远不修改已有的数据。**

Piece Table 在内存里只维护三样东西：

1. **`original` 缓冲区（只读）**：刚打开文件时读入的原始内容。从打开那一刻起，这个缓冲区一个字节都不会变。
2. **`add` 缓冲区（只追加，Append-only）**：用户在编辑器里新敲入的所有字符，全部一股脑追加到这个字符串的末尾，同样不会去修改里面已经写入的内容。
3. **`pieces` 描述符列表**：真正代表当前文档内容的视图。每个 Piece 只是一个轻量级结构体，记录三件事：这段文本来自哪个缓冲区（`original` 还是 `add`）、起始偏移量 `start`、长度 `length`。

我们用一个简单的例子看它的变化过程。假设文件原始内容是 `"Hello World!"`，刚打开时只有一个 Piece：

```text
original: "Hello World!"   (只读)
add:      ""               (只追加)

pieces:
  [0] { source: 'original', start: 0, length: 12 }  -> "Hello World!"
```

现在把光标移到第 5 个字符后面（`"Hello"` 之后），输入 `" beautiful"`。

Piece Table 不会去动 `original`，而是把 `" beautiful"` 追加到 `add` 末尾，然后把原来的第 0 个 Piece 从中间劈成两半，中间塞入一个指向 `add` 的新 Piece：

```text
original: "Hello World!"
add:      " beautiful"

pieces:
  [0] { source: 'original', start: 0, length: 5 }   -> "Hello"
  [1] { source: 'add',      start: 0, length: 10 }  -> " beautiful"
  [2] { source: 'original', start: 5, length: 7 }   -> " World!"
```

接下来再把 `"World"` 删掉（从文档偏移 16 开始删 5 个字符）。这 5 个字符正好落在 `pieces[2]` 里（`" World!"` 的第 1 到 第 6 个字节）：

```text
original: "Hello World!"   (依然纹丝不动)
add:      " beautiful"     (依然纹丝不动)

pieces:
  [0] { source: 'original', start: 0, length: 5 }   -> "Hello"
  [1] { source: 'add',      start: 0, length: 10 }  -> " beautiful"
  [2] { source: 'original', start: 5, length: 1 }   -> " "
  [3] { source: 'original', start: 11, length: 1 }  -> "!"
```

光看静态表格还不够直观，可以直接在下面亲手插入、删除或撤销几次，观察 `original` 缓冲区如何纹丝不动，只有 `add` 不断追加、`pieces` 描述符按需分裂：

```html live title="交互式 Piece Table：只追加、不覆写的片段表操作演示" height="330"
<style>
  .pt { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 12px; font-size: 13px; }
  .pt-out { font-family: var(--rin-font-mono); font-size: 13px; padding: 10px 12px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; white-space: pre-wrap; word-break: break-word; line-height: 1.5; min-height: 40px; }
  .pt-tok-orig { background: rgba(59, 130, 246, 0.14); border-radius: 3px; padding: 1px 0; }
  .pt-tok-add { background: rgba(16, 185, 129, 0.18); border-radius: 3px; padding: 1px 0; }
  html.dark .pt-tok-orig { background: rgba(96, 165, 250, 0.22); }
  html.dark .pt-tok-add { background: rgba(52, 211, 153, 0.22); }
  .pt-controls { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; }
  .pt-controls input[type="text"], .pt-controls input[type="number"] {
    font: inherit; font-family: var(--rin-font-mono); font-size: 12px; padding: 6px 8px;
    border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b);
  }
  .pt-controls input[type="text"] { flex: 1 1 120px; min-width: 90px; }
  .pt-controls input[type="number"] { width: 64px; }
  .pt-btn { font: inherit; font-size: 12px; padding: 6px 10px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .pt-btn:hover:not(:disabled) { background: var(--rin-surface-muted, #f4f4f5); }
  .pt-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .pt-btn-primary { background: var(--rin-accent, #18181b); color: var(--rin-accent-foreground, #fff); border-color: var(--rin-accent, #18181b); }
  .pt-btn-primary:hover:not(:disabled) { opacity: 0.9; background: var(--rin-accent, #18181b); }
  .pt-bufs { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 10px; }
  .pt-box { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; padding: 8px 10px; }
  .pt-label { font-size: 11px; color: var(--rin-text-muted, #65656e); margin-bottom: 4px; display: flex; justify-content: space-between; gap: 6px; }
  .pt-mono { font-family: var(--rin-font-mono); font-size: 12px; word-break: break-all; }
  .pt-table-wrap { overflow-x: auto; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; }
  .pt-table { width: 100%; border-collapse: collapse; font-family: var(--rin-font-mono); font-size: 11.5px; }
  .pt-table th, .pt-table td { padding: 5px 8px; text-align: left; border-bottom: 1px solid var(--rin-border, #e4e4e7); white-space: nowrap; }
  .pt-table tr:last-child td { border-bottom: 0; }
  .pt-table th { color: var(--rin-text-muted, #65656e); font-weight: 500; }
  .pt-src { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 10.5px; border: 1px solid var(--rin-border, #e4e4e7); }
  .pt-lbl { font-size: 11px; color: var(--rin-text-muted, #65656e); display: flex; align-items: center; gap: 4px; }
</style>
<div class="pt">
  <div class="pt-out" id="pt-doc" aria-label="Document preview"></div>
  <div class="pt-controls">
    <label class="pt-lbl">偏移 <input id="pt-offset" type="number" min="0" value="5"></label>
    <input id="pt-text" type="text" value=" fast" placeholder="要插入的文本">
    <button type="button" class="pt-btn pt-btn-primary" id="pt-insert">插入</button>
    <button type="button" class="pt-btn" id="pt-del">删 1 字</button>
    <button type="button" class="pt-btn" id="pt-undo" disabled>撤销</button>
    <button type="button" class="pt-btn" id="pt-reset">重置</button>
  </div>
  <div class="pt-bufs">
    <div class="pt-box">
      <div class="pt-label"><span>original（只读）</span><span id="pt-orig-len"></span></div>
      <div class="pt-mono" id="pt-orig"></div>
    </div>
    <div class="pt-box">
      <div class="pt-label"><span>add（只追加）</span><span id="pt-add-len"></span></div>
      <div class="pt-mono" id="pt-add"></div>
    </div>
  </div>
  <div class="pt-table-wrap">
    <table class="pt-table">
      <thead><tr><th>#</th><th>source</th><th>start</th><th>length</th><th>slice</th></tr></thead>
      <tbody id="pt-tbody"></tbody>
    </table>
  </div>
</div>
<script>
  const ORIG = "Hello World!";
  let addBuf = " beautiful";
  let pieces = [
    { source: "original", start: 0, length: 5 },
    { source: "add", start: 0, length: 10 },
    { source: "original", start: 5, length: 7 },
  ];
  let history = [];

  const elDoc = document.getElementById("pt-doc");
  const elOrig = document.getElementById("pt-orig");
  const elAdd = document.getElementById("pt-add");
  const elOrigLen = document.getElementById("pt-orig-len");
  const elAddLen = document.getElementById("pt-add-len");
  const elTbody = document.getElementById("pt-tbody");
  const elOffset = document.getElementById("pt-offset");
  const elText = document.getElementById("pt-text");
  const btnInsert = document.getElementById("pt-insert");
  const btnDel = document.getElementById("pt-del");
  const btnUndo = document.getElementById("pt-undo");
  const btnReset = document.getElementById("pt-reset");

  const sliceOf = (p) => (p.source === "original" ? ORIG : addBuf).slice(p.start, p.start + p.length);
  const totalLen = () => pieces.reduce((s, p) => s + p.length, 0);
  const snap = () => pieces.map((p) => ({ ...p }));

  function findLoc(off) {
    const len = totalLen();
    const o = Math.max(0, Math.min(len, off));
    if (o === len) return { index: pieces.length, pieceOffset: 0 };
    let acc = 0;
    for (let i = 0; i < pieces.length; i++) {
      if (o < acc + pieces[i].length) return { index: i, pieceOffset: o - acc };
      acc += pieces[i].length;
    }
    return { index: pieces.length, pieceOffset: 0 };
  }

  function insertAt(off, str) {
    if (!str) return;
    history.push(snap());
    const { index, pieceOffset } = findLoc(off);
    const addStart = addBuf.length;
    addBuf += str;
    if (pieceOffset === 0 && index > 0) {
      const prev = pieces[index - 1];
      if (prev.source === "add" && prev.start + prev.length === addStart) {
        prev.length += str.length;
        render(Math.min(totalLen(), off + str.length));
        return;
      }
    }
    const np = { source: "add", start: addStart, length: str.length };
    if (pieceOffset === 0) {
      pieces.splice(index, 0, np);
    } else {
      const t = pieces[index];
      pieces.splice(
        index,
        1,
        { source: t.source, start: t.start, length: pieceOffset },
        np,
        { source: t.source, start: t.start + pieceOffset, length: t.length - pieceOffset },
      );
    }
    render(Math.min(totalLen(), off + str.length));
  }

  function deleteOneAt(off) {
    const len = totalLen();
    if (len === 0) return;
    const o = Math.max(0, Math.min(len - 1, off));
    history.push(snap());
    const { index, pieceOffset } = findLoc(o);
    const t = pieces[index];
    const repl = [];
    if (pieceOffset > 0) repl.push({ source: t.source, start: t.start, length: pieceOffset });
    if (pieceOffset + 1 < t.length) repl.push({ source: t.source, start: t.start + pieceOffset + 1, length: t.length - pieceOffset - 1 });
    pieces.splice(index, 1, ...repl);
    render(o);
  }

  function render(nextOffset) {
    elDoc.innerHTML = "";
    for (const p of pieces) {
      const span = document.createElement("span");
      span.className = p.source === "original" ? "pt-tok-orig" : "pt-tok-add";
      span.textContent = sliceOf(p);
      elDoc.appendChild(span);
    }
    elOrig.textContent = JSON.stringify(ORIG);
    elAdd.textContent = JSON.stringify(addBuf);
    elOrigLen.textContent = ORIG.length + " chars";
    elAddLen.textContent = addBuf.length + " chars";
    elTbody.innerHTML = "";
    pieces.forEach((p, idx) => {
      const tr = document.createElement("tr");
      const s = sliceOf(p);
      tr.innerHTML = `<td>${idx}</td><td><span class="pt-src">${p.source}</span></td><td>${p.start}</td><td>${p.length}</td><td></td>`;
      tr.lastElementChild.textContent = JSON.stringify(s);
      elTbody.appendChild(tr);
    });
    const maxLen = totalLen();
    elOffset.max = String(maxLen);
    if (typeof nextOffset === "number") elOffset.value = String(Math.max(0, Math.min(maxLen, nextOffset)));
    btnUndo.disabled = history.length === 0;
    btnDel.disabled = maxLen === 0;
    window.rin?.resize();
  }

  btnInsert.addEventListener("click", () => insertAt(Number(elOffset.value) || 0, elText.value));
  btnDel.addEventListener("click", () => deleteOneAt(Number(elOffset.value) || 0));
  btnUndo.addEventListener("click", () => {
    if (!history.length) return;
    pieces = history.pop();
    render();
  });
  btnReset.addEventListener("click", () => {
    addBuf = " beautiful";
    pieces = [
      { source: "original", start: 0, length: 5 },
      { source: "add", start: 0, length: 10 },
      { source: "original", start: 5, length: 7 },
    ];
    history = [];
    elText.value = " fast";
    render(15);
  });

  render(15);
</script>
```

看出它的厉害之处了吗？

不管你打开的是 1MB 还是 500MB 的文件，冷启动时只需要把 `original` 放进内存，建一个长度为 1 的 `pieces` 数组就结束了，几乎没有额外内存膨胀。如果是在 C/Rust/Zig 这类支持系统调用的原生桌面编辑器里，你甚至可以直接对磁盘文件调用 `mmap`（内存映射）作为 `original` 缓冲区。这意味着打开一个 500MB 日志文件时，操作系统根本不需要把 500MB 数据读进物理内存，只有当用户的视口真正滚动到第 200 万行时，内核才会通过缺页中断（Page Fault）按 4KB 的页粒度按需加载那一小块磁盘数据。这种冷启动速度是 `string[]` 永远追不上的。

更重要的是 **Undo/Redo 几乎不花成本**。因为 `original` 和 `add` 里的历史数据永远不会被覆写，文档在任意时刻的完整状态，完全等价于当时的 `pieces` 数组。就算你做了 1000 次编辑，`pieces` 数组也不过几百个描述符（每个描述符 24 到 32 字节，总共也就几十 KB）。保存一次历史快照，只需要把当前的 `pieces` 数组浅拷贝一份存进 Undo 栈里，或者记录一下被替换掉的那几个 Piece 索引即可，完全不用拷贝哪怕一个字节的文本内容。

不过真要做出顺手的 Undo/Redo，光有数据结构快照还不够，还得在交互层加两层逻辑：
1. **事务合并（Transaction Grouping）**：人打字是一连串按键，没人希望按一下 `Ctrl+Z` 只撤销一个字母。编辑器通常会设一个 300ms 到 500ms 的时间窗口，或者以空格、换行符作为边界，把连续输入的几十个字符打包成同一个 Undo 事务，只在事务开始和结束时各拍一张快照。
2. **光标选区跟随与分叉清理**：每次快照除了保存 `pieces`，还必须一并保存编辑前的选区范围（Selection/Cursor）和编辑后的选区范围，否则撤销后光标不知道该停在哪里。此外，当用户撤销了三步之后又输入了一个新字符，Redo 栈里那三条未来分支必须立刻丢弃（除非你实现的是 Emacs Undo Tree 那种树状历史，但那会把普通用户绕晕）。

在顺序打字场景下，Piece Table 还有个顺手就能做的优化叫 **片段合并（Coalescing）**。如果用户连续输入了 50 个字母，我们不需要生成 50 个长度为 1 的 `add` Piece。只要发现新插入的位置正好紧挨着上一个 `add` Piece 的末尾，且那个 Piece 的终点刚好等于当前 `add` 缓冲区的总长度，直接把那个 Piece 的 `length` 加 1 就行了。连续打字一千下，可能依然只占一个 Piece。

那么 `add` 缓冲区一直只追加不释放，内存会不会无限涨下去？算一笔账就知道了：假设一个程序员一天高强度敲代码 8 小时，每秒敲 5 个字符且完全不间断，一天下来总共也就产生 `5 × 3600 × 8 = 144,000` 个字符，按 UTF-16 算不到 300KB。哪怕你天天不关编辑器连续写一个月代码，`add` 缓冲区也就几 MB。只有当用户执行“全文件格式化”或者“一次性粘贴 50MB 文本并立即撤销丢弃”这种极端操作时，才需要在后台空闲时做一次可选的垃圾回收（Compaction），把当前存活的 Piece 重新整理成新的 `original` 缓冲区，清掉已经没有任何 Piece 引用的死区数据。

---

## 三、当 Piece Table 退化：十万次碎裂与 VS Code 的 Piece Tree

前面这套 Piece Table 看着没毛病，但直接拿扁平的 `Piece[]` 数组去写生产级编辑器，很快就会撞上一堵墙。

假设用户用正则全文件替换了 50,000 个变量名，或者开了 1,000 个多光标同时在不同行敲了 100 下。这时候片段合并失效了，文档被切得支离破碎，`pieces` 数组的长度 $P$ 飙升到 100,000 以上。

这时两个基础操作会同时变慢：

1. **按偏移量查找片段变成 O(P)**：为了知道文档第 5,000,000 个字符落在哪个 Piece 里，你得从 `pieces[0]` 开始一路累加 `length`，最坏情况遍历 10 万个对象。
2. **按行号查找变成 O(N)**：编辑器界面渲染需要频繁调用 `getLineContent(lineNumber)` 或者把 `(line, column)` 转成文档偏移量。基础版 Piece Table 根本不知道每个 Piece 里有几个换行符 `\n`，每次跳行都得扫描全文字符计数。如果一个 50MB 文件里行号跳转一次耗时 30ms，滚动条稍微拖快一点就会掉帧。

2018 年，VS Code 团队对核心的 `TextBuffer` 做了一次彻底重写，把原本基于行数组的模型换成了 **Piece Tree（片段树）**。这个改动让 VS Code 打开大文件的内存占用直接砍半，行查找和编辑性能也稳在了亚毫秒级。

Piece Tree 把扁平的 `Piece[]` 数组放进了一棵 **红黑树（Red-Black Tree）** 里，并在每个树节点上缓存了两个聚合统计量（Metadata）：

- `size_left`：左子树所有 Piece 的字符总数。
- `lf_left`：左子树所有 Piece 包含的换行符（`\n`）总数。

```text
                [ Node B ]
                size_left = 120, lf_left = 4
               /                            \
        [ Node A ]                      [ Node C ]
     size_left = 45, lf_left = 1     size_left = 80, lf_left = 3
```

有了这两个缓存字段，红黑树的树高始终维持在 $O(\log P)$（哪怕有 10 万个片段，树高也才 17 层左右）：

- **偏移量定位 `offset -> Node`**：从根节点出发，如果目标 `offset < node.size_left`，往左子树走；否则 `offset -= (node.size_left + node.piece.length)`，往右子树走。最多 17 次整数比较就找到了对应的 Piece。
- **行号定位 `lineNumber -> Node`**：完全同理！比较 `lineNumber` 和 `node.lf_left`，也是 $O(\log P)$ 直接落到包含目标行的那个 Piece 上。

当树因为插入新节点或删除节点失去平衡、触发红黑树的左旋（Left Rotate）或右旋（Right Rotate）时，这两个聚合字段维护起来不复杂：旋转只会改变局部两三个父子节点的拓扑关系，不需要重算整棵树，只需自底向上把受影响节点的 `size_left` 和 `lf_left` 重新累加一遍，单次维护代价依然是 $O(\log P)$。

在实际做界面渲染时，编辑器最常干的一件事是：“把第 10,000 行到第 10,050 行的文本拿出来画在屏幕上”。如果按行循环调 50 次 `lineAt`，每次都要从树根重新往下找 17 层，其实有点浪费。Piece Tree 可以直接通过中序遍历迭代器（Tree Iterator），先花 $O(\log P)$ 定位到第 10,000 行所在的节点，然后像链表一样顺着中序后继节点一路往后读完这 50 行，均摊下来每行只需要几次指针跳转，视口滚动时的 CPU 占用几乎可以忽略不计。

光有树节点上的 `lf_left` 还不够。如果一个初始 Piece 就占了 50MB、包含 100 万行，你定位到这个 Piece 之后，难道还要在 50MB 字符串里从头数 `\n` 吗？

VS Code 在这里补了第二块拼图：**给每个底层缓冲区维护一个 `lineStarts` 数组**。在加载 `original` 文件以及向 `add` 缓冲区追加内容时，顺手扫描一遍新文本里的 `\n` 位置，记录成紧凑的 `Uint32Array` 偏移量表。这样每个 Piece 不只记录 `start` 和 `length`，而是记录起始行列坐标 `(startLine, startColumn)` 和结束坐标 `(endLine, endColumn)`。一旦红黑树定位到 Piece，Piece 内部直接通过 `lineStarts` 做一次 $O(1)$ 数组索引（或极小范围二分），就能拿到精确的字符偏移。

实际在 V8 引擎里落地 Piece Tree 时，VS Code 还踩过两个具体的坑：

**第一个坑是 V8 的字符串长度与分块。**
V8 对单个字符串长度有上限（早年 32 位系统 256MB 左右，64 位版本大约 512MB），而且把一个 100MB 的文件拼成单一字符串很容易触发大对象空间（Large Object Space）分配失败。所以 VS Code 在读取文件时，会把 `original` 拆成一系列 **最大 64KB 的小字符串块（`StringBuffer`）**。这样既避开了 V8 大字符串限制，流式读取时也能边读边建 `lineStarts`。

**第二个坑是 `\r\n` 跨片段边界撕裂。**
Windows 下的换行符是两个字节 `\r\n`。如果用户恰好把光标停在 `\r` 和 `\n` 中间做了一次插入，或者删除操作刚好把 `\n` 切掉而留下了孤零零的 `\r`，原本的换行符计数就会错乱。VS Code 的 Piece Tree 必须在每次分裂、合并节点时，专门检查前一个 Piece 的末尾字符是不是 `\r` 且后一个 Piece 的开头字符是不是 `\n`，一旦出现跨片段的 `\r\n`，就得小心修正 `lf_left` 计数。这种细节在论文里通常一笔带过，但在生产代码里少写一行就会导致光标行号全乱。

---

## 四、Rope（绳索）：把文本拆成一棵 B 树

聊完微软系的 Piece Tree，再来看看这几年在原生编辑器圈（Zed、Helix、Xi-editor）里最火的数据结构：**Rope（绳索）**。

Rope 最早由 Hans-J. Boehm 等人在 1995 年提出，当时主要是为了解决 C 语言里大字符串拼接太慢的问题。它的核心思想和 Piece Table 不太一样：Piece Table 是“逻辑视图切片 + 只读/只追加大块存储”，而 Rope 是**直接把文本物理切碎成很多小块，挂在一棵平衡树的叶子节点上**。

### 二叉 Rope vs B 树 Rope

教科书里的经典 Rope 是一棵二叉树：
- **叶子节点**：存放实际的字符串切片，长度通常限制在几百字节以内。
- **内部节点**：不存文本，只存一个 `weight` 值，等于它左子树所有字符的总长度（和 Piece Tree 里的 `size_left` 一样）。

但现代高性能编辑器（比如 Rust 写的 `ropey` 库和 Zed 自研的 `SumTree`）几乎都不用二叉树，而是用 **B 树 Rope**，每个内部节点有 8 到 32 个子节点，每个叶子节点存 **512 到 1024 字节** 的字符串块。

为什么？因为现代 CPU 的内存墙太高了。对于一个 50MB 的文本，如果叶子大小是 512 字节，一共大概有 10 万个叶子节点。如果是二叉树，树高大约 17 层，每次查找要沿指针跳 17 次随机内存地址，触发大量 CPU Cache Miss；而如果用分支因子为 16 的 B 树，同样 10 万个叶子节点，**树高只有 4 层**，而且一个内部节点里的 16 个子指针和长度元数据正好能塞进一两条 CPU 缓存行（Cache Line）里，查找速度比二叉树快一个数量级。

Rope 的基础操作全是 $O(\log N)$：
- **Split（分裂）**：按指定偏移量把一棵 Rope 劈成左右两棵独立的新 Rope。沿着树高走一遍，把路径上偏左和偏右的子树分别挂到两棵新树上，只有切点所在的那个叶子需要把字符串一分为二。
- **Concat（合并）**：把两棵 Rope 拼成一棵。如果两棵树高度相等，直接新建一个根节点左右一挂就完了；如果一高一矮，就把矮的那棵塞到高树最靠边的合适层级里，必要时向上触发 B 树节点分裂。
- **Insert / Delete**：先 `split(offset)` 劈成两半，再把新文本生成的 Rope `concat` 夹在中间。工程实现上通常会规定叶子的容量上下限，比如 `MIN_BYTES = 512`、`MAX_BYTES = 1024`（同时还要确保分裂点必须落在合法的 UTF-8 字符边界上，不能把一个 3 字节中文从中间劈断）。如果某个叶子超过 1024 字节就分裂成两个 512 字节左右的叶子；如果删得太碎，相邻两个叶子加起来不到 512 字节，就顺手合并它们，防止树退化成一堆几字节的碎片。

除了随机编辑快，B 树 Rope 在工程上还有个很容易被忽略的优势：**它非常适合做基于块的增量 Diff 和行宽计算**。因为每个内部节点都缓存了子树摘要，编辑器在渲染超长行（比如压缩后的单行 2MB minified JS 文件）时，不用把整行扫一遍才知道水平滚动条该设多宽，直接读根节点的 `longest_row` 字段就是 O(1)。而且像 VS Code 打开 minified 文件容易卡死，很大一部分原因就是单行超长导致行内词法分析（Tokenization）和折行计算爆表，而带摘要的 B 树配合虚拟滚动（只渲染屏幕可见的几百列字符切片），能把这种极端场景也压得很稳。

### Copy-on-Write 持久化特性：多线程编辑器的救星

Zed 这类编辑器选择 B 树 Rope，最看重它天然支持 **写时复制（Copy-on-Write / Persistent Data Structure）**，而不只是单线程插入快。

在 Rust 里，每个树节点都包在原子引用计数指针 `Arc<Node>` 里。当用户在第 100 万行敲入一个字符时，编辑器不需要锁住整个文档，它只需要从根节点沿着那 4 层路径往下走，把路径上的这 **4 个节点** 克隆一份并替换掉受影响的那个叶子节点。整棵树剩下的 99,999 个节点，新树和旧树直接通过 `Arc` 共享指针，零拷贝！

```text
旧快照 Root_v1 (正在被后台 Tree-sitter 线程读取)
   |
   +--> [Node A] (共享)
   +--> [Node B_old] ---> [Leaf 1] (共享)
                     \--> [Leaf 2_old: "abc"]

用户输入 'd' 后生成新快照 Root_v2 (主线程渲染用):
   |
   +--> [Node A] (直接复用指针!)
   +--> [Node B_new] ---> [Leaf 1] (直接复用指针!)
                     \--> [Leaf 2_new: "abcd"]
```

这种不可变快照带来了两个巨大的工程红利：
1. **彻底无锁的后台流水线**：主线程还在响应用户的快速连击，后台线程可以稳稳地拿着 `Root_v1` 的快照去跑 Tree-sitter 增量语法高亮、LSP 语义分析或者全局正则搜索，完全不用担心读写竞争或文档内容中途被改掉。
2. **零成本的 Undo 栈**：和 Piece Table 一样，保存一次历史状态就是把 `Root_v1` 的 `Arc` 指针压进栈里，内存开销只有区区几个受影响路径节点的拷贝（不到 4KB）。

### 编码与坐标系的暗坑：UTF-8 vs UTF-16 vs 字形簇

不过在写 Rope 的时候，只要处理真实世界的文本，一定会掉进字符串编码的坑里。

同一个位置，在编辑器里有四种完全不同的“偏移量”：
- **UTF-8 字节偏移**：Rust 和磁盘文件原生使用，一个中文占 3 字节，一个常见 Emoji 占 4 字节。
- **Unicode 标量值（Code Point）偏移**：Rust 里的 `char` 数量。
- **UTF-16 码元偏移**：LSP（Language Server Protocol）协议和 JavaScript 引擎强制使用的坐标系。普通字符占 1 个码元，Emoji（比如 `🚀`）占 2 个码元（代理对）。
- **字形簇（Grapheme Cluster）**：用户眼睛看到的“一个字符”，也是按键盘右箭头时应该移动的一步。比如一家四口 Emoji `👨‍👩‍👧‍👦`，底层是 7 个 Code Point 用零宽连字符（ZWJ）拼起来的，一共占 **25 个 UTF-8 字节**、**11 个 UTF-16 码元**，但在屏幕上它只算 **1 个字形簇**。

如果只存单一种类的 `weight`，每次跟 LSP 通信或者算光标位置都得重新遍历解码，性能直接报废。Zed 的 `SumTree` 直接**在每个树节点的摘要（Summary）里同时维护多种维度的聚合值**。

```rust
// 概念示意：Zed SumTree 风格的节点摘要
struct TextSummary {
    len_utf8: usize,    // UTF-8 字节数
    len_utf16: usize,   // UTF-16 码元数 (直接服务 LSP 协议)
    lines: usize,       // 换行符数量
    first_line_chars: usize,
    last_line_chars: usize,
    longest_row: usize, // 用于横向滚动条宽度计算
}
```

不管是给定一个 UTF-8 字节位置想换算成 LSP 需要的 `(line, utf16_col)`，还是给定屏幕点击的行列号想定位到字节偏移，都只需要沿着同一棵 B 树往下走 4 层，顺路把几个整数加起来就完事了。

---

## 五、动手实现一个生产级骨架的 TypeScript Piece Table

理论讲再多，不如亲手写一遍边界条件。下面是一个用 TypeScript 写的完整 `PieceTable` 实现，包含 `insert`、`delete`、`getText`、`lineAt`，以及连续输入合并（Coalescing）和基于不可变切片的 `snapshot` / `restore`。

为了让代码保持清晰可读，这里用扁平 `Piece[]` 数组来演示核心的片段分裂、跨片段删除和合并逻辑（这也是在实现红黑树版本之前，必须先写对的语义基准）：

```typescript
export type BufferSource = 'original' | 'add';

export interface Piece {
  readonly source: BufferSource;
  readonly start: number;
  length: number;
}

export interface PieceSnapshot {
  readonly pieces: Piece[];
  readonly totalLength: number;
}

interface PieceLocation {
  index: number;
  pieceOffset: number;
}

export class PieceTable {
  private readonly original: string;
  private add: string = '';
  private pieces: Piece[] = [];
  private totalLength: number = 0;

  constructor(initialText: string = '') {
    this.original = initialText;
    if (initialText.length > 0) {
      this.pieces.push({
        source: 'original',
        start: 0,
        length: initialText.length,
      });
      this.totalLength = initialText.length;
    }
  }

  get length(): number {
    return this.totalLength;
  }

  /**
   * O(1) 创建不可变快照，用于 Undo/Redo 栈。
   * original 和 add 缓冲区都不会被修改，只需浅拷贝描述符数组。
   */
  snapshot(): PieceSnapshot {
    return {
      pieces: this.pieces.map((p) => ({ ...p })),
      totalLength: this.totalLength,
    };
  }

  restore(snap: PieceSnapshot): void {
    this.pieces = snap.pieces.map((p) => ({ ...p }));
    this.totalLength = snap.totalLength;
  }

  /**
   * 定位全局字符偏移量落在哪个 Piece 以及该 Piece 内部的偏移位置。
   * 线性遍历实现为 O(P)，Piece Tree (红黑树) 会用 size_left 将其降为 O(log P)。
   */
  private findPiece(offset: number): PieceLocation {
    if (offset < 0 || offset > this.totalLength) {
      throw new RangeError(`Offset ${offset} out of bounds [0, ${this.totalLength}]`);
    }
    if (offset === this.totalLength) {
      return { index: this.pieces.length, pieceOffset: 0 };
    }

    let acc = 0;
    for (let i = 0; i < this.pieces.length; i++) {
      const piece = this.pieces[i];
      if (offset < acc + piece.length) {
        return { index: i, pieceOffset: offset - acc };
      }
      acc += piece.length;
    }

    return { index: this.pieces.length, pieceOffset: 0 };
  }

  insert(offset: number, text: string): void {
    if (text.length === 0) return;

    const { index, pieceOffset } = this.findPiece(offset);
    const addStart = this.add.length;
    this.add += text;

    // 顺序打字优化：如果插入位置恰好紧接在一个 add 片段末尾，
    // 且该片段终点就是当前 add 缓冲区末尾，直接延长 length，避免产生碎片。
    if (pieceOffset === 0 && index > 0) {
      const prev = this.pieces[index - 1];
      if (prev.source === 'add' && prev.start + prev.length === addStart) {
        prev.length += text.length;
        this.totalLength += text.length;
        return;
      }
    }

    const newPiece: Piece = {
      source: 'add',
      start: addStart,
      length: text.length,
    };

    if (pieceOffset === 0) {
      this.pieces.splice(index, 0, newPiece);
    } else {
      // 插入点落在某一个 Piece 内部，将其一分为二，中间插入 newPiece
      const target = this.pieces[index];
      const left: Piece = {
        source: target.source,
        start: target.start,
        length: pieceOffset,
      };
      const right: Piece = {
        source: target.source,
        start: target.start + pieceOffset,
        length: target.length - pieceOffset,
      };
      this.pieces.splice(index, 1, left, newPiece, right);
    }

    this.totalLength += text.length;
  }

  delete(offset: number, length: number): void {
    if (length <= 0) return;
    if (offset < 0 || offset + length > this.totalLength) {
      throw new RangeError(
        `Delete range [${offset}, ${offset + length}) out of bounds [0, ${this.totalLength}]`
      );
    }

    const startLoc = this.findPiece(offset);
    const endLoc = this.findPiece(offset + length);
    const replacement: Piece[] = [];

    if (startLoc.index === endLoc.index) {
      // 场景 A：删除范围完全落在同一个 Piece 内部
      const target = this.pieces[startLoc.index];
      if (startLoc.pieceOffset > 0) {
        replacement.push({
          source: target.source,
          start: target.start,
          length: startLoc.pieceOffset,
        });
      }
      if (endLoc.pieceOffset < target.length) {
        replacement.push({
          source: target.source,
          start: target.start + endLoc.pieceOffset,
          length: target.length - endLoc.pieceOffset,
        });
      }
      this.pieces.splice(startLoc.index, 1, ...replacement);
    } else {
      // 场景 B：删除范围跨越了多个 Piece，保留首尾残余部分，丢弃中间被吞噬的 Piece
      const first = this.pieces[startLoc.index];
      if (startLoc.pieceOffset > 0) {
        replacement.push({
          source: first.source,
          start: first.start,
          length: startLoc.pieceOffset,
        });
      }

      let deleteCount = this.pieces.length - startLoc.index;
      if (endLoc.index < this.pieces.length) {
        const last = this.pieces[endLoc.index];
        if (endLoc.pieceOffset < last.length) {
          replacement.push({
            source: last.source,
            start: last.start + endLoc.pieceOffset,
            length: last.length - endLoc.pieceOffset,
          });
        }
        deleteCount = endLoc.index - startLoc.index + 1;
      }

      this.pieces.splice(startLoc.index, deleteCount, ...replacement);
    }

    this.totalLength -= length;
  }

  private readPieceSlice(piece: Piece, relStart = 0, relEnd = piece.length): string {
    const buf = piece.source === 'original' ? this.original : this.add;
    return buf.slice(piece.start + relStart, piece.start + relEnd);
  }

  getText(start: number = 0, end: number = this.totalLength): string {
    if (start >= end) return '';
    const clampedStart = Math.max(0, start);
    const clampedEnd = Math.min(this.totalLength, end);

    const chunks: string[] = [];
    let acc = 0;

    for (const piece of this.pieces) {
      const pieceEnd = acc + piece.length;
      if (pieceEnd <= clampedStart) {
        acc = pieceEnd;
        continue;
      }
      if (acc >= clampedEnd) {
        break;
      }

      const relStart = Math.max(0, clampedStart - acc);
      const relEnd = Math.min(piece.length, clampedEnd - acc);
      chunks.push(this.readPieceSlice(piece, relStart, relEnd));
      acc = pieceEnd;
    }

    return chunks.join('');
  }

  /**
   * 按 0-based 行号读取单行文本（不含换行符）。
   * 注意：这里没有引入 RB-Tree 的 lf_left 索引，最坏需要扫描到目标行为止，复杂度 O(N)。
   * 工程化改造时只需给 Piece 加上换行符索引表并放入红黑树，即可降为 O(log P)。
   */
  lineAt(lineNumber: number): string {
    if (lineNumber < 0) {
      throw new RangeError(`Line number ${lineNumber} cannot be negative`);
    }

    let currentLine = 0;
    const chunks: string[] = [];

    for (const piece of this.pieces) {
      const slice = this.readPieceSlice(piece);
      let cursor = 0;

      while (cursor < slice.length) {
        if (currentLine === lineNumber) {
          const nextNl = slice.indexOf('\n', cursor);
          if (nextNl === -1) {
            chunks.push(slice.slice(cursor));
            break;
          } else {
            chunks.push(slice.slice(cursor, nextNl));
            return chunks.join('').replace(/\r$/, '');
          }
        }

        const nextNl = slice.indexOf('\n', cursor);
        if (nextNl === -1) {
          break;
        }
        currentLine++;
        cursor = nextNl + 1;
      }
    }

    if (currentLine < lineNumber) {
      throw new RangeError(`Line ${lineNumber} out of bounds (total lines: ${currentLine + 1})`);
    }

    return chunks.join('').replace(/\r$/, '');
  }
}
```

写完这段代码你就能体会到 `delete` 跨片段时的边界处理有多琐碎，也能直观看到为什么 `pieces` 还是数组的时候 `lineAt` 必须顺序扫描。只要把 `this.pieces` 换成带 `size_left` 和 `lf_left` 的平衡树，外层的 `insert`/`delete` 接口一行都不用改，性能就能直接起飞。

顺手用 Bun 在本地跑了一组简单的微基准测试（M2 Pro，单线程）：加载一个 50MB 的日志文本后，对原生 `string` 执行 2,000 次随机位置 `slice` 拼接，耗时直接冲到了 1.4 秒以上，堆内存峰值暴涨；而上面这个不到 200 行的 `PieceTable` 在 2,000 次随机插入和删除下，总耗时不到 8 毫秒，内存几乎没有额外波动。但一旦把随机编辑次数继续拉高到 100,000 次，`pieces.length` 涨到十几万，线性扫描的 `findPiece` 就会开始拖慢节奏，耗时从几毫秒陡增到 1.8 秒左右。这个性能拐点说明了为什么生产级编辑器必须在几千个片段之后引入红黑树或 B 树索引。

---

## 六、横向对比与选型：没有银弹，只有账本

把这五种主流文本缓冲区放在同一张台面上（以处理一个 **50MB 纯文本文件、约 100 万行** 为基准场景，结合 JS/V8 与 Rust 原生实现的典型工程压测量级），各项指标对比如下：

| 数据结构 | 50MB 文件内存占用 | 冷启动加载耗时 | 1 万次随机位置编辑 | 按行号查询 (`lineAt`) | Undo 快照成本 | 多线程快照安全 |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`string[]` 行数组** | 180MB ~ 250MB | 350ms ~ 500ms | 极慢（频繁数组挪移 + GC） | $O(1)$ | 极高（需深拷贝或复杂 diff） | 差 |
| **Gap Buffer** | 50MB ~ 100MB | 30ms ~ 60ms | 极慢（每次跨区搬运 MB 级内存） | $O(N)$（除非另建行表） | 需维护反向操作日志 | 差（原地可变） |
| **扁平 Piece Table** | ~52MB | 10ms ~ 25ms | 退化为 $O(P)$，约数秒 | $O(N)$ | $O(P)$ 极低 | 中（需冻结数组） |
| **Piece Tree (红黑树)** | ~55MB | 15ms ~ 35ms | $O(\log P)$，总计 < 15ms | $O(\log P)$，微秒级 | 极低（树节点写时复制或日志） | 良 |
| **B 树 Rope (CoW)** | ~53MB | 20ms ~ 40ms | $O(\log_B N)$，总计 < 10ms | $O(\log_B N)$，微秒级 | $O(1)$ 克隆根指针 | **极佳（天然无锁只读快照）** |

最后聊聊实际项目里的选型建议：

1. **如果你在写轻量级终端工具、配置编辑器，且明确只有单光标**：直接上 **Gap Buffer**。代码不到 150 行就能写得稳如老狗，L1 缓存局部性没有任何数据结构能打得过它。
2. **如果你在写 Web 端或 Electron/Node.js 里的重型编辑器（比如 Monaco/VS Code 生态）**：**Piece Tree** 是最优解。V8 里创建十万个 512 字节的 JS 小字符串对象会引发可怕的 GC 压力，而 Piece Tree 把大文件切分成 64KB 字符串块，只用红黑树节点管理引用，完美避开了 V8 的对象头膨胀和堆碎片。
3. **如果你用 Rust、C++ 或 Zig 写原生多核编辑器（如 Zed、Helix）**：别犹豫，直接用 **持久化 B 树 Rope**。没有 GC 的包袱，配合 `Arc` 写时复制，你可以把语法树解析、LSP 同步、全文搜索全丢进后台线程池，主线程永远只管以 120fps 响应键盘和鼠标。
4. **至于多人实时协同编辑（CRDT）**：其实现代协同引擎（比如 Yjs、Automerge、Loro 或 Zed 的协同层）底层也离不开类似 Rope 或 Piece Tree 的分块树。早期直接把每个字符当成一个独立的 CRDT 节点，1MB 文本就会产生 100 万个带时间戳和指针的对象，内存直接爆炸几十倍。现在的做法（如 Fugue、YATA 配合 Block-splitting，以及最近的 Eg-walker 算法）都是把连续输入的文本合并成一个 Chunk（其实就是带了 Lamport 时钟和作者 ID 的 Piece），再挂到一棵 B 树 Rope 上。当远端协作者在某个位置插入一段话时，再按需把这个 Chunk 分裂开。这样本地编辑时的打字延迟依然能保持亚毫秒级，同时还能兼顾断网重连后的无冲突合并。

写编辑器缓冲区，重点一直在于怎么高效索引和调度每次修改，而不是单纯把字符串塞进内存。从 1970 年代几十 KB 内存机器上的 Gap Buffer，到如今撑起百兆日志和跨线程并发渲染的 Piece Tree 与 SumTree Rope，整条演进路线都是在减少不必要的数据搬运，守住 16 毫秒的帧预算。算清这笔内存和耗时账，下次再遇到大文件卡死页面，直接从数据结构下手重构就行。

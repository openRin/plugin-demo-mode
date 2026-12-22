---
id: "post-piece-table"
type: "post"
slug: "piece-table-and-rope-text-buffers"
locale: "en"
title: "Piece Table and Rope: Why Text Editors Outgrow Plain Strings"
summary: "What happens when a 120MB log dump brings a naive string-array editor to its knees, and how Gap Buffers, Piece Tables, VS Code's Piece Tree, and B-Tree Ropes solve the memory, latency, and concurrency trade-offs."
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "Data Structures"
  - "Editors"
  - "Algorithms"
createdAt: "2026-06-12T10:30:00.000Z"
updatedAt: "2026-06-12T10:30:00.000Z"
publishedAt: "2026-06-12T10:30:00.000Z"
---

Last year, while chasing down a slow-query incident in production, I dragged a 120MB MySQL binlog text dump into a quick internal web tool I had built. The viewer inside that tool took the lazy route: a plain `<textarea>` backed by a `string[]` array split on `\n` so I could render line numbers alongside it.

The tab froze white for over four seconds. When it finally painted, I clicked onto line one and tapped the spacebar. Roughly 100 milliseconds passed before the cursor moved on screen. Recording a trace in Chrome DevTools confirmed what my fingers already felt: a single keystroke triggered 84ms of JavaScript execution and garbage collection, blowing straight past the 16.6ms budget for a 60fps frame.

When you first build an editor or a rich-text widget, it is tempting to treat text as just a string, or an array of lines. On a 200KB config file, that mental model works fine. Once files cross tens of megabytes, or once an editing session accumulates tens of thousands of mutations, plain strings and line arrays fall apart fast.

Let's do the memory math on that 120MB file in V8:

1. **JavaScript strings are UTF-16.** Even if a 120MB log is pure ASCII, loading it into V8 can easily balloon to 240MB in memory (2 bytes per code unit). V8 does have a `SeqOneByteString` optimization for Latin-1 text, but the moment a single non-ASCII character, comment, or emoji shows up, or a regex or concatenation forces widening, you are paying two bytes per character.
2. **`text.split('\n')` is a heap multiplier.** A 120MB log file easily contains around 2 million lines. Calling `split('\n')` allocates 2 million individual `String` objects plus a `FixedArray` of 2 million pointers. On 64-bit V8 with pointer compression, object headers and pointers add roughly 20 to 32 bytes per line. That is 60MB to 80MB of pure metadata overhead on top of the character data, pushing total heap usage past 350MB.
3. **Every edit manufactures garbage.** If you store the document as one giant `string`, inserting one character at offset 0 requires allocating and copying up to 240MB. If you store it as `string[]`, pressing Enter on line 1 forces `Array.prototype.splice` to shift 2 million pointers down by one slot.

Some people push back here: doesn't V8 optimize string concatenation with `ConsString` (rope-like concatenation nodes) and `SlicedString`? Doing `str.slice(0, pos) + ch + str.slice(pos)` shouldn't copy 240MB right away, right?

Only partially. A `ConsString` makes the `+` itself take nanoseconds, but it builds an unbalanced binary tree. After a few thousand keystrokes or local replacements, that tree degrades into a deep linked list. The next time your renderer, search regex, or `charCodeAt` loop touches the string, V8 hits the depth limit and triggers a `Flatten` pass, allocating a contiguous `SeqString` and copying the entire buffer anyway. Worse, as long as a single `SlicedString` in your line array points into the original 240MB string, the garbage collector is forced to keep the entire 240MB parent pinned in Old Space, even if you deleted 90% of the file.

![Flamegraph profiling editor buffer allocations and GC pauses](./0001.jpg)

And even if your JavaScript data structure is spotless, dumping 120MB of text into a native `<textarea>` or `contenteditable` element will still hang the browser. Blink and WebKit have to build a full layout tree (`LayoutText` / `InlineNode`), compute word wrapping, bidirectional text runs, and millions of line-box coordinates. Changing a single space can invalidate layout for huge regions of the document. That is why every serious web code editor (Monaco, CodeMirror 6, Ace) abandoned putting the full document in the DOM. Instead, they keep the text in a specialized in-memory buffer and only mount DOM nodes for the 40 or so lines currently inside the viewport.

Text editors are famous as a proving ground for data structures because they force conflicting constraints into the same room: cold loads must be near-instant, memory overhead must stay close to the raw file size, random inserts and deletes need to approach $O(1)$, line-number lookups must be fast, and the buffer must support multi-cursor edits and infinite undo/redo.

To see how modern editors untangle those constraints, it helps to walk through the four major designs: Gap Buffer, Piece Table, VS Code's Piece Tree, and B-Tree Ropes.

---

## 1. Gap Buffer: Why Emacs Loves It and Modern Editors Outgrew It

Before Piece Tables became popular, the Gap Buffer was the undisputed king of text editor buffers. GNU Emacs still uses it today.

The intuition behind a Gap Buffer is dead simple: when humans write code, they spend most of their time typing sequentially around a single cursor. So you allocate one contiguous character array and leave an empty "gap" right where the cursor sits.

```text
Buffer capacity: 16 bytes
Document text:   "Hello World"

Initial state (cursor at index 5, after "Hello"):
[ H | e | l | l | o | _ | _ | _ | _ | _ |   | W | o | r | l | d ]
                    ^                   ^
                gapStart=5          gapEnd=10

Typing '!' at the cursor:
Write to gapStart, increment gapStart. Zero memory movement!
[ H | e | l | l | o | ! | _ | _ | _ | _ |   | W | o | r | l | d ]
                        ^               ^
                    gapStart=6      gapEnd=10
```

As long as you keep typing or hitting Backspace (`gapStart--`) in the same neighborhood, every edit is strictly $O(1)$. Because all characters live in one contiguous array, CPU L1/L2 cache locality is unbeatable during forward scans.

So why don't VS Code, Zed, or Sublime Text use a plain Gap Buffer? Three structural problems get in the way:

**First, long-distance cursor jumps are expensive on large files.**
When you jump from line 10 to line 500,000 and type a character, the Gap Buffer has to slide the gap across the entire distance between those two offsets, a `memmove` spanning tens of megabytes. If you are editing both the top and bottom of a 100MB file, every jump drags megabytes of bytes across RAM.

**Second, multi-cursor editing breaks the single-gap assumption.**
Modern editors lean heavily on multi-cursor workflows. Suppose you place 50 cursors on 50 different lines and type a word. A single Gap Buffer cannot hold 50 gaps at once. On every keystroke, it has to shift the gap sequentially from cursor 1 to cursor 2, all the way to cursor 50, turning one keystroke into $O(M \times N)$ memory movement.

**Third, loading, resizing, and undo history are awkward.**
A Gap Buffer requires loading the entire file into one mutable, contiguous allocation. Typically the gap is sized around 1KB to 4KB; if you paste a 50KB JSON blob, the gap overflows immediately, forcing a `realloc` and shifting everything after the cursor. And because Gap Buffers mutate memory in place, you cannot cheaply snapshot previous states for undo/redo. You have to maintain a separate reverse-delta log (like Emacs's `buffer-undo-list`) recording every insertion and deletion in reverse, which couples undo logic tightly to every mutation path.

---

## 2. Piece Table: Append-Only Buffers, Zero Mutation

The Piece Table was popularized in the 1980s by Charles Crowley's paper *Data Structures for Text Sequences* and later used in word processors like AbiWord. Its core insight flips the Gap Buffer on its head: **if mutating existing text in place is painful, never mutate existing text at all.**

A Piece Table maintains three things in memory:

1. **`original` buffer (read-only):** The exact bytes loaded when the file opened. Not a single byte is ever modified.
2. **`add` buffer (append-only):** Every new character typed or pasted is appended strictly to the end of this buffer. Existing bytes in `add` are never overwritten.
3. **`pieces` descriptor list:** The logical view of the document. Each Piece is a tiny descriptor storing three fields: which buffer it points to (`original` or `add`), its `start` offset inside that buffer, and its `length`.

Let's trace an example. Suppose the file opens with `"Hello World!"`:

```text
original: "Hello World!"   (read-only)
add:      ""               (append-only)

pieces:
  [0] { source: 'original', start: 0, length: 12 }  -> "Hello World!"
```

Now move the cursor to offset 5 (right after `"Hello"`) and insert `" beautiful"`.

The Piece Table leaves `original` untouched, appends `" beautiful"` to `add`, splits Piece 0 into two halves, and inserts a new Piece pointing into `add` between them:

```text
original: "Hello World!"
add:      " beautiful"

pieces:
  [0] { source: 'original', start: 0, length: 5 }   -> "Hello"
  [1] { source: 'add',      start: 0, length: 10 }  -> " beautiful"
  [2] { source: 'original', start: 5, length: 7 }   -> " World!"
```

Next, delete `"World"` (5 characters starting at document offset 16). That range falls inside `pieces[2]` (`" World!"` from relative index 1 to 6):

```text
original: "Hello World!"   (still untouched)
add:      " beautiful"     (still untouched)

pieces:
  [0] { source: 'original', start: 0, length: 5 }   -> "Hello"
  [1] { source: 'add',      start: 0, length: 10 }  -> " beautiful"
  [2] { source: 'original', start: 5, length: 1 }   -> " "
  [3] { source: 'original', start: 11, length: 1 }  -> "!"
```

Rather than just reading static tables, insert, delete, or undo below and watch `original` stay untouched while `add` only appends and `pieces` splits on demand:

```html live title="Interactive Piece Table: append-only buffers with descriptor splits" height="330"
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
    <label class="pt-lbl">Offset <input id="pt-offset" type="number" min="0" value="5"></label>
    <input id="pt-text" type="text" value=" fast" placeholder="Text to insert">
    <button type="button" class="pt-btn pt-btn-primary" id="pt-insert">Insert</button>
    <button type="button" class="pt-btn" id="pt-del">Del 1</button>
    <button type="button" class="pt-btn" id="pt-undo" disabled>Undo</button>
    <button type="button" class="pt-btn" id="pt-reset">Reset</button>
  </div>
  <div class="pt-bufs">
    <div class="pt-box">
      <div class="pt-label"><span>original (read-only)</span><span id="pt-orig-len"></span></div>
      <div class="pt-mono" id="pt-orig"></div>
    </div>
    <div class="pt-box">
      <div class="pt-label"><span>add (append-only)</span><span id="pt-add-len"></span></div>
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

The payoffs are immediate.

First, cold-start loading is trivial whether the file is 1MB or 500MB: put `original` in memory and create a `pieces` array of length 1. In native C, Rust, or Zig editors, you can even `mmap` the file on disk directly as `original`. Opening a 500MB log file takes milliseconds because the OS kernel only faults in 4KB pages as your viewport scrolls down to them.

Second, **undo and redo become remarkably cheap.** Because bytes inside `original` and `add` are never overwritten, the entire document state at any point in time is completely defined by the `pieces` array. Even after 1,000 edits, `pieces` typically holds only a few hundred descriptors (at 24 to 32 bytes each, that is a few kilobytes). Taking a snapshot for the undo stack means shallow-copying the descriptor list, with zero text copying.

To make undo feel natural to humans, production editors layer two extra rules on top:
- **Transaction grouping:** Nobody wants `Ctrl+Z` to undo one letter at a time. Editors batch consecutive keystrokes within a 300–500ms window (or until whitespace/newline) into a single undo transaction.
- **Cursor restoration and redo pruning:** Each snapshot records both the before-edit and after-edit cursor selections so undo puts the caret back where you expect. Typing a new character after undoing three steps discards the forward redo branch.

Piece Tables also get a free optimization for normal typing called **coalescing**. When you type 50 letters in a row, you don't want 50 pieces of length 1. If an insertion lands right at the end of the previous `add` piece, and that piece's end (`start + length`) matches the current end of the `add` buffer, you simply increment `piece.length++`. Typing a thousand characters straight still occupies just one Piece.

What about `add` growing forever? Do the math: if a developer types 5 characters per second nonstop for an 8-hour workday, that is `5 × 3,600 × 8 = 144,000` characters, or under 300KB in UTF-16. Unless someone pastes and discards 50MB blobs repeatedly (in which case an idle background compaction pass can rebuild a clean `original` buffer), append-only growth is negligible.

---

## 3. When Piece Tables Degrade: Fragmentation and VS Code's Piece Tree

A flat `Piece[]` array works great until you stress-test it with automated edits.

Suppose a user runs a regex find-and-replace across 50,000 variable names, or places 1,000 cursors and types 100 characters. Coalescing can't save you there. The document shatters into $P = 100,000+$ tiny fragments, and two core operations fall off a cliff:

1. **Offset lookup degrades to $O(P)$.** Finding which Piece holds character offset 5,000,000 requires walking from `pieces[0]` and summing `length` across up to 100,000 objects on every keystroke.
2. **Line lookup degrades to $O(N)$.** Rendering the viewport requires `getLineContent(lineNumber)` and converting `(line, column)` pairs to offsets. A naive Piece Table has no idea how many `\n` characters live inside each Piece, so jumping to line 400,000 forces scanning the text from the top.

In 2018, the VS Code team rewrote their core `TextBuffer` around a **Piece Tree**, cutting memory usage on large files roughly in half while keeping edits and line lookups sub-millisecond.

Instead of a flat array, VS Code stores pieces inside a **Red-Black Tree** and augments every tree node with two cached subtree aggregates:

- `size_left`: total character length of all pieces in the left subtree.
- `lf_left`: total number of line feeds (`\n`) in the left subtree.

```text
                [ Node B ]
                size_left = 120, lf_left = 4
               /                            \
        [ Node A ]                      [ Node C ]
     size_left = 45, lf_left = 1     size_left = 80, lf_left = 3
```

Because a Red-Black Tree stays balanced at height $O(\log P)$ (even 100,000 pieces means a height of roughly 17), both critical lookups become logarithmic:

- **`offset -> Node`:** Start at the root. If `offset < node.size_left`, go left; otherwise subtract `node.size_left + node.piece.length` and go right.
- **`lineNumber -> Node`:** Compare `lineNumber` against `node.lf_left` using the exact same descent.

When insertions or deletions trigger Red-Black Tree rotations, only the nodes along the rotation path (at most $O(\log P)$) need their `size_left` and `lf_left` recomputed bottom-up. And when painting the viewport (say, lines 10,000 to 10,050), you don't even run 50 separate tree searches: you descend once to line 10,000 and walk forward via an in-order iterator.

There is still one missing piece: what if a single Piece covers 50MB and 1,000,000 lines? Finding the node in $O(\log P)$ wouldn't help if you still had to scan 50MB to find line 400,000 inside it.

VS Code solves this by maintaining a **`lineStarts` table** (a compact `Uint32Array` of newline offsets) for every underlying buffer chunk. Each Piece stores `(startLine, startColumn)` and `(endLine, endColumn)` coordinates rather than raw byte offsets. Once the Red-Black Tree lands on the right Piece, looking up a line inside that Piece is an $O(1)$ array index into `lineStarts`.

Building this in V8 also surfaced two gnarly real-world edge cases:

1. **64KB buffer chunking:** V8 has a hard maximum string length (around 256MB–512MB depending on architecture) and struggles with huge allocations in Large Object Space. VS Code chunks `original` into `StringBuffer` slices capped at **64KB** each while streaming files from disk, building `lineStarts` on the fly.
2. **Split `\r\n` boundaries:** On Windows, a line ending is two bytes: `\r\n`. If a user inserts text between `\r` and `\n`, or deletes the `\n` while leaving a dangling `\r`, the line-feed count across adjacent pieces shifts. VS Code's Piece Tree has to explicitly inspect piece boundaries whenever nodes split or merge to keep `lf_left` accurate.

---

## 4. Rope: Splitting Text into a B-Tree

While TypeScript/JS editors gravitated toward Piece Trees, modern native editors written in Rust (Zed, Helix, Xi-editor) almost universally bet on **Ropes**.

Introduced by Hans-J. Boehm et al. in 1995 to fix slow C string concatenation, a Rope takes a different approach from a Piece Table: instead of keeping one giant read-only buffer and indexing slices into it, a Rope **physically splits the text into small chunks stored at the leaves of a balanced tree**.

### Binary Ropes vs. B-Tree Ropes

In algorithms textbooks, a Rope is a binary tree where leaves hold short strings and internal nodes hold a `weight` equal to the length of their left subtree.

In practice, modern editors like Zed (`SumTree`) and the Rust `ropey` crate avoid binary trees and use **B-Tree Ropes** with a branching factor of 8 to 32 and leaf chunks sized between **512 and 1,024 bytes**.

The reason comes down to CPU cache lines. A 50MB file split into 512-byte leaves produces roughly 100,000 leaves. In a binary tree, descending 17 levels means 17 pointer-chasing cache misses. In a B-Tree with branching factor 16, 100,000 leaves sit at a depth of **just 4 levels**, and an internal node's child pointers and metadata pack neatly into one or two cache lines.

Every core Rope operation runs in $O(\log_B N)$:
- **Split:** Walk down to the target offset, split that single leaf string in half (respecting UTF-8 character boundaries), and partition the left and right subtrees into two independent Ropes.
- **Concat:** Join two Ropes of equal height under a new root, or merge the shorter tree into the appropriate level of the taller one.
- **Insert / Delete:** `split(offset)`, then `concat` the new text in between. Implementations enforce chunk invariants like `MIN_BYTES = 512` and `MAX_BYTES = 1024`: oversized leaves split, and undersized adjacent leaves merge so the tree never degenerates into single-byte fragments.

### Copy-on-Write Persistence: The Multi-Threaded Superpower

In Rust, the standout feature of a B-Tree Rope is **Copy-on-Write (CoW) persistence** via `Arc<Node>`, even more than single-threaded insert speed.

When a user types a character on line 1,000,000, the editor doesn't lock the document. It clones only the **4 nodes** along the path from the root to the modified leaf. The other 99,999 nodes in the tree are shared verbatim between the old root and the new root via atomic reference counts:

```text
Snapshot Root_v1 (held by background Tree-sitter thread)
   |
   +--> [Node A] (shared)
   +--> [Node B_old] ---> [Leaf 1] (shared)
                     \--> [Leaf 2_old: "abc"]

User types 'd' -> New Snapshot Root_v2 (held by UI thread)
   |
   +--> [Node A] (reused pointer!)
   +--> [Node B_new] ---> [Leaf 1] (reused pointer!)
                     \--> [Leaf 2_new: "abcd"]
```

This buys you two massive architectural wins:
1. **Lock-free background pipelines:** While the UI thread handles rapid keystrokes at 120fps, background threads can hold `Root_v1` to run Tree-sitter incremental parsing, LSP diagnostics, or regex search without mutex contention or tearing.
2. **Instant undo snapshots:** Pushing `Root_v1` onto the undo stack costs one pointer increment and the few kilobytes of path-copied nodes.

### Encoding & Coordinate Traps: UTF-8 vs. UTF-16 vs. Graphemes

Real-world text buffers also have to survive Unicode. A single cursor position can be measured in four incompatible coordinate systems:
- **UTF-8 bytes:** Native to Rust and disk files (3 bytes for a CJK character, 4 bytes for most emojis).
- **Unicode scalar values:** Rust `char` count.
- **UTF-16 code units:** Mandated by the Language Server Protocol (LSP) and JavaScript. A rocket emoji `🚀` is 2 UTF-16 code units (a surrogate pair).
- **Grapheme clusters:** What a human sees as one character and what the Right Arrow key steps over. A family emoji `👨‍👩‍👧‍👦` is 7 code points joined by zero-width joiners: **25 UTF-8 bytes**, **11 UTF-16 code units**, and **1 visual grapheme cluster**.

If your tree only stores UTF-8 byte lengths, every LSP request forces a linear scan to convert offsets. Zed's `SumTree` solves this cleanly by storing a multi-dimensional `TextSummary` at every node:

```rust
// Conceptual sketch of Zed's SumTree node summary
struct TextSummary {
    len_utf8: usize,
    len_utf16: usize,   // Direct O(log N) conversion for LSP
    lines: usize,
    first_line_chars: usize,
    last_line_chars: usize,
    longest_row: usize, // O(1) horizontal scrollbar width
}
```

Translating between a UTF-8 byte offset, an LSP `(line, utf16_col)`, and a screen coordinate becomes a single 4-level descent down the same tree. Caching `longest_row` also keeps editors responsive on pathological 2MB single-line minified JS files, since the layout engine knows the horizontal scroll width in $O(1)$ without scanning the line.

---

## 5. A Working TypeScript Piece Table

Theory is helpful, but the edge cases (especially deleting across multiple pieces and coalescing sequential keystrokes) only really click when you write them out. Below is a clean, self-contained TypeScript `PieceTable` implementing `insert`, `delete`, `getText`, `lineAt`, and $O(1)$ `snapshot`/`restore`.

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
   * O(1) text-copy snapshot for Undo/Redo stacks.
   * Since `original` and `add` are never mutated in place,
   * shallow-copying the piece descriptors captures the full document state.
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
   * Maps a global character offset to the containing Piece and relative offset.
   * O(P) linear scan here; a Piece Tree upgrades this to O(log P) via `size_left`.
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

    // Sequential typing optimization (coalescing):
    // If inserting right at the end of an `add` piece that sits at the
    // current tail of the `add` buffer, extend its length instead of splitting.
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
      // Split the target piece in two and insert `newPiece` in the middle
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
      // Case A: Deletion is contained within a single piece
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
      // Case B: Deletion spans multiple pieces; trim the outer two and drop the middle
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
   * Returns a single 0-based line without its trailing newline.
   * Note: Without a Red-Black Tree `lf_left` index, this scans from the start
   * in O(N). Adding `lineStarts` + RB-Tree indexing brings this down to O(log P).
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

Running a quick local microbenchmark in Bun (M2 Pro, single-threaded) on a 50MB log file makes the crossover point obvious: 2,000 random `slice` edits on a naive `string` took over 1.4 seconds with heavy GC spikes, whereas the 200-line `PieceTable` above finished 2,000 random inserts and deletes in under 8ms with flat memory. Push the random edit count to 100,000, though, and `pieces.length` grows large enough that the linear `findPiece` scan slows the batch down to ~1.8 seconds, which is the exact inflection point where a Red-Black Tree or B-Tree index pays for itself.

---

## 6. Benchmark Comparison & When to Pick What

Putting all five designs side by side on a **50MB plain-text file (~1 million lines)** across typical JS/V8 and Rust benchmarks highlights the trade-offs clearly:

| Data Structure | Memory (50MB File) | Cold Load Time | 10k Random Edits | Line Lookup (`lineAt`) | Undo Snapshot Cost | Multi-Thread Snapshot Safety |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **`string[]` lines** | 180MB – 250MB | 350ms – 500ms | Very slow (array shifts + GC) | $O(1)$ | High (deep copy or diff) | Poor |
| **Gap Buffer** | 50MB – 100MB | 30ms – 60ms | Very slow (MB-scale `memmove`) | $O(N)$ without line index | Reverse edit log | Poor (in-place mutation) |
| **Flat Piece Table** | ~52MB | 10ms – 25ms | Degrades to $O(P)$ (seconds) | $O(N)$ | $O(P)$ (cheap) | Fair (freeze array) |
| **Piece Tree (RB-Tree)** | ~55MB | 15ms – 35ms | $O(\log P)$, < 15ms total | $O(\log P)$ (microseconds) | Very low | Good |
| **B-Tree Rope (CoW)** | ~53MB | 20ms – 40ms | $O(\log_B N)$, < 10ms total | $O(\log_B N)$ (microseconds) | $O(1)$ root clone | **Excellent (lock-free)** |

Here is how I would choose between them today:

1. **Small terminal utilities, config editors, or single-cursor tools:** Pick a **Gap Buffer**. You can write a rock-solid implementation in under 150 lines, and nothing beats its L1 cache locality for sequential typing.
2. **Web or Electron/Node.js editors (VS Code / Monaco style):** Pick a **Piece Tree**. Allocating 100,000 tiny 512-byte JS strings for a Rope punishes V8's heap and garbage collector. Chunking files into 64KB `StringBuffer` slices behind a Red-Black Tree plays directly to V8's strengths.
3. **Native multi-threaded editors in Rust, C++, or Zig (Zed / Helix style):** Pick a **Persistent B-Tree Rope**. Without a GC, `Arc`-based copy-on-write lets you offload Tree-sitter parsing, LSP sync, and search to background threads while keeping the main render loop locked at 120fps.
4. **Real-time collaborative editing (CRDTs):** Modern CRDT engines (Yjs, Automerge, Loro, Zed's collaboration layer) also sit on top of Rope- or Piece-Tree-like chunked trees. Early CRDTs assigned a metadata object to every single character, blowing up memory by 30x. Modern designs like Fugue, YATA with block splitting, and Eg-walker store contiguous runs of characters as immutable CRDT chunks inside a balanced tree, splitting them only when a remote peer edits the middle of a run.

A text editor buffer has to maintain a spatial and temporal index over human edits, not just hold raw strings. Once you account for the memory and frame-budget math behind that index, opening a 120MB log file becomes a routine engineering problem.

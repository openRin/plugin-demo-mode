---
id: "post-fractional-indexing"
type: "post"
slug: "fractional-indexing-notes"
locale: "zh-CN"
title: "Fractional Indexing 笔记：拖拽排序不重写整张表的小技巧"
summary: "从整数步长撞墙、float64 53 位尾数耗尽，到 Base-62 字典序字符串与并发抖动，聊透前端拖拽排序背后的 Fractional Indexing 实现。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "算法"
  - "前端工程"
  - "协作"
createdAt: "2026-05-12T11:00:00.000Z"
updatedAt: "2026-05-12T11:00:00.000Z"
publishedAt: "2026-05-12T11:00:00.000Z"
---

做过看板、歌单或者文档大纲的前端同学，大概率都接过一个看似简单的需求："列表支持拖拽排序。"

如果列表只有十几条数据，怎么写都能跑。给数据库表加一列 `sort_order`，存 `0, 1, 2, 3...`。每次用户把第 10 项拖到第 2 项前面，前端发一个数组给后端，后端开个事务，把第 2 项到第 10 项的 `sort_order` 全部加 1 再写回数据库。

这套写法在单机后台管理系统里能活很久。但一旦列表长到几千行，或者产品加上了"乐观更新 + WebSocket 多人实时同步"，问题就会立刻暴露出来：拖一下卡片，数据库里几百行记录一起触发 `UPDATE`，WebSocket 广播几百条变更事件；更麻烦的是，如果两个用户离线改了同一个列表的顺序，重连后各自带着一整套重新编号的 `sort_order` 往服务端合并，冲突根本没法自动解。

理想的状态应该是：**不管列表有多长，把某一行拖到任意两行之间，永远只修改这一行自己的排序字段，其他所有行纹丝不动。**

这就是 Fractional Indexing（分数索引）要解决的问题。

## 第一反应：留空隙的整数

最容易想到的办法，是给整数序号留空隙（Gap-based Integer）。初始化列表时，不再按 `0, 1, 2` 递增，而是按 `1000, 2000, 3000` 间隔排开。每次把新卡片插到两张卡片中间，就取它们的平均值：`Math.floor((a + b) / 2)`。

这个方案能撑过几轮拖拽，但我们可以顺手算一笔账。

假设初始步长是 `1024`（也就是 $2^{10}$）。每次在同一个缝隙里折半插入，区间长度就减半一次：

```text
1024 -> 512 -> 256 -> 128 -> 64 -> 32 -> 16 -> 8 -> 4 -> 2 -> 1
```

只需要连续往同一个位置插 **10 次**，相邻两张卡片的 `sort_order` 就会变成 `1000` 和 `1001`，中间再也挤不进任何整数。

就算把步长放大到 32 位有符号整数的上限级别（比如初始间隔 $2^{20}$，或者从 $2^{30}$ 开始往下拆），在最坏情况下，连续在同一处折半也只能撑 **30 次左右**。一旦撞上整数边界，系统就必须触发一次重排（Rebalance）：锁住整个列表，把所有行的 `sort_order` 重新按固定步长洗一遍。

在纯单人、强一致的后台应用里，重排还能靠数据库事务硬扛。可一旦进入多端离线同步或者协作场景，A 客户端正在离线插入数据，B 客户端突然把整张表重排了，两端合并时旧的整数坐标就会彻底失效。

## 改用浮点数（Float64）行不行？

整数不够分，那把数据库字段改成 `DOUBLE`（JavaScript 里的 `number`，也就是 IEEE 754 双精度浮点数）行不行？`0.5`、`0.25`、`0.125`……实数在数学上是稠密的，听起来可以无限切分下去。

但计算机里的 `float64` 并没有无限精度，它只有 **53 位有效尾数**（52 位显式尾数加上 1 位隐式前导 `1`）。

每次我们计算 `(a + b) / 2`，在二进制里相当于把差值右移一位。从 `0` 和 `1` 开始，连续往同一侧折半大约 **52 到 53 次**，尾数就会彻底耗尽，出现 `(a + b) / 2 === a` 或 `=== b` 的精度塌缩。

打开浏览器控制台就能直接验证这个现象：

```ts
let a = 1;
let b = 2;
for (let i = 1; i <= 55; i++) {
  const mid = (a + b) / 2;
  if (mid === a || mid === b) {
    console.log(`第 ${i} 次折半时精度耗尽:`, { a, b, mid });
    break;
  }
  b = mid;
}
// 输出: 第 53 次折半时精度耗尽: { a: 1, b: 1.0000000000000002, mid: 1 }
```

在真实业务里，53 次听起来似乎不少，但只要遇到一个喜欢反复把两张卡片来回拖动的强迫症用户，或者前端做了一套自动化拖拽测试脚本，几十次操作之后，数据库里就会出现两条 `sort_order` 完全相等的记录，列表顺序直接乱掉。

此外，`float64` 还有一个隐蔽的坑：精度分布极其不均匀。越靠近 `0` 的地方精度越高（最小正规数能到 $2^{-1022}$），而一旦数值涨到 `1` 以上，相邻两个可表示浮点数之间的间隔就已经固定在 $2^{-52}$ 了；加上不同语言、不同数据库在序列化浮点数时可能存在的舍入差异，拿浮点数当协作系统的排序键并不是个好主意。

## 正解：可变长度的字典序字符串

53 位不够用，最直接的工程解法就是：**放弃定长数字，改用可变长度的字符串。**

只要字符串的长度可以按需增长，它就能表示任意精度的分数，永远不会耗尽精度。而在排序时，无论前端 JavaScript 还是后端 SQLite / PostgreSQL，原生都支持字符串的字典序比较（Lexicographical Order）。

可以把每个排序键想象成 `(0, 1)` 区间里的一个小数，只不过我们省略了前面的 `"0."`，直接把小数点后的字符存下来。比如在十进制字符串里，`"5"` 排在 `"6"` 前面，如果要在 `"5"` 和 `"6"` 之间插一个值，就往后多加一位，变成 `"55"`：

```text
"5" < "55" < "6"
```

在工程实践里（例如 Figma 和 Linear 采用的方案），通常会选择 **Base-62** 字符集：

```text
0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz
```

选 Base-62 主要有两个实际原因：
1. **ASCII 码点严格递增**：数字 `0-9`（ASCII 48-57）、大写字母 `A-Z`（65-90）、小写字母 `a-z`（97-122）在 ASCII 表里正好从小到大排好队，不需要自定义字符映射表就能直接比较。
2. **紧凑且安全**：全是字母和数字，放进 JSON、URL 参数、SQL 语句里都不用转义，存储空间效率也很高。每增加 1 个字符，细分空间就放大 62 倍（约 5.95 bit）。10 个字符能表达 $62^{10} \approx 8.39 \times 10^{17}$ 个位置，轻松碾压 `float64`。

### 两个必须守住的不变量

写 Fractional Indexing 时，有两个细节一旦忽略就会埋雷。

**第一，数据库排序规则必须是纯字节序。**
在 PostgreSQL 或 MySQL 里建表时，默认的本地化排序规则（比如 `en_US.UTF-8`）会把 `'a'` 和 `'A'` 当成相近字符，甚至忽略大小写顺序，导致 `'B' < 'a'` 在字节序里成立、在数据库 `ORDER BY` 里却反过来。建表时一定要显式指定 `COLLATE "C"`（Postgres）或 `BINARY` / `utf8mb4_bin`（MySQL），SQLite 默认的 `BINARY` 则刚好符合要求。前端比较时也不能用 `localeCompare`，必须用码点比较 `a < b ? -1 : a > b ? 1 : 0`。

**第二，合法键的末尾绝对不能是最小字符 `'0'`。**
这是一个初看容易忽略、细想非常关键的边界条件。假设字符集里最小的字符是 `'0'`，如果你允许生成 `"a0"`，那么请问：在 `"a"` 和 `"a0"` 之间，还能插进什么字符串？

答案是**插不进任何字符串**。因为任何比 `"a"` 大、又比 `"a0"` 小的字符串，前缀必须是 `"a"`，且第 2 位必须小于 `'0'`，但字符集里没有比 `'0'` 更小的字符了。就像十进制小数 `0.5` 和 `0.50` 在数值上相等，但在字典序里 `"5" < "50"`，末尾的 `'0'` 会把区间彻底堵死。

因此，算法必须保证：**任何合法生成的键，最后一个字符永远不能是 `'0'`。**

## 核心实现：TypeScript 版 `generateKeyBetween`

搞清楚上面两条不变量，核心的 `generateKeyBetween(a, b)` 写起来也就五十行左右。

我们可以先把 `a` 和 `b` 看成两个用 Base-62 表示的小数（`null` 表示负无穷下界或正无穷上界）。从左到右逐位扫描，找到第一个不相等的位置 `i`：
- 如果 `a[i]` 和 `b[i]` 之间至少空出一个字符（差值 $\ge 2$），直接取中间字符拼在公共前缀后面即可。由于差值 $\ge 2$，中间值至少为 `1`，末尾绝不会出现 `'0'`。
- 如果 `a[i]` 和 `b[i]` 紧挨着（差值为 `1`，比如 `'a'` 和 `'b'`，或者 `a` 已经结束而 `b[i]` 是 `'1'`），就先把 `a` 在这一位的值保留下来（`a` 结束时补 `'0'`），然后递归地去求 `a` 的剩余后缀与上界之间的中点。

下面是一份可直接运行的 TypeScript 实现：

```ts
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const BASE = DIGITS.length; // 62
const ZERO = DIGITS[0];     // '0'

function validateOrderKey(key: string | null): void {
  if (key === null) return;
  if (key.length === 0) {
    throw new Error("Order key cannot be empty");
  }
  if (key[key.length - 1] === ZERO) {
    throw new Error(`Order key cannot end with '${ZERO}': ${key}`);
  }
  for (let i = 0; i < key.length; i++) {
    if (DIGITS.indexOf(key[i]) === -1) {
      throw new Error(`Invalid character in order key: ${key[i]}`);
    }
  }
}

function midpoint(a: string, b: string | null): string {
  if (b !== null && a >= b) {
    throw new Error(`Expected a < b, got "${a}" >= "${b}"`);
  }

  let i = 0;
  // 跳过公共前缀；如果 a 已经到头，按 '0' 对齐
  while (true) {
    const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
    const db = b !== null && i < b.length ? DIGITS.indexOf(b[i]) : BASE;

    if (da + 1 < db) {
      // 差值 >= 2，直接取中间字符，且保证不会落到 '0'
      const mid = Math.round((da + db) / 2);
      return a.slice(0, i).padEnd(i, ZERO) + DIGITS[mid];
    }

    if (da + 1 === db) {
      // 相邻字符：保留 a 的这一位，把剩余后缀往右推
      const prefix = a.slice(0, i).padEnd(i, ZERO) + DIGITS[da];
      const restA = i + 1 < a.length ? a.slice(i + 1) : "";
      return prefix + midpoint(restA, null);
    }

    // da === db，继续比较下一位
    i++;
  }
}

export function generateKeyBetween(a: string | null, b: string | null): string {
  validateOrderKey(a);
  validateOrderKey(b);
  return midpoint(a ?? "", b);
}
```

可以试着走几组边界用例：
- `generateKeyBetween(null, null)` -> `"V"`（字符表正中间）
- `generateKeyBetween("V", null)` -> `"l"`（`31` 到 `62` 的中点）
- `generateKeyBetween("a", "b")` -> `"aV"`
- `generateKeyBetween("a", "a1")` -> `"a0V"`
- `generateKeyBetween("a0V", "a1")` -> `"a0l"`

每一组生成的键都严格满足字典序，且结尾绝对不会出现 `'0'`。

点任意两张卡片之间的 `+ 插入` 按钮，或者连点「压力插入 10 次」，亲眼确认**只有新插入的那一行获得了新键，前后所有兄弟行的 `sort_key` 纹丝不动**：

```html live title="交互式 Fractional Indexing：零兄弟改写的 Base-62 字典序插队实验" height="320"
<style>
  .fi { border: 1px solid var(--rin-border, #e4e4e7); border-radius: 10px; background: var(--rin-surface, #fff); padding: 14px; display: flex; flex-direction: column; gap: 10px; font-size: 13px; }
  .fi-head { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .fi-stats { font-family: var(--rin-font-mono); font-size: 11.5px; color: var(--rin-text-muted, #65656e); }
  .fi-actions { display: flex; gap: 6px; flex-wrap: wrap; }
  .fi-btn { font: inherit; font-size: 11.5px; padding: 5px 9px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 6px; background: transparent; color: var(--rin-text, #18181b); cursor: pointer; }
  .fi-btn:hover { background: var(--rin-surface-muted, #f4f4f5); }
  .fi-list { display: flex; flex-direction: column; }
  .fi-slot { display: flex; justify-content: center; padding: 2px 0; }
  .fi-ins { font: inherit; font-size: 11px; color: var(--rin-text-muted, #65656e); background: transparent; border: 1px dashed var(--rin-border, #e4e4e7); border-radius: 999px; padding: 1px 10px; cursor: pointer; opacity: 0.72; transition: opacity 100ms, border-color 100ms, color 100ms; }
  .fi-ins:hover { opacity: 1; color: var(--rin-text, #18181b); border-color: var(--rin-accent, #18181b); }
  .fi-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 7px 10px; border: 1px solid var(--rin-border, #e4e4e7); border-radius: 7px; }
  .fi-item.fresh { border-color: var(--rin-accent, #18181b); }
  .fi-title { font-size: 13px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .fi-key { font-family: var(--rin-font-mono); font-size: 12px; padding: 2px 7px; border-radius: 5px; border: 1px solid var(--rin-border, #e4e4e7); flex-shrink: 0; }
  .fi-note { font-size: 11.5px; color: var(--rin-text-muted, #65656e); border-top: 1px solid var(--rin-border, #e4e4e7); padding-top: 8px; }
</style>
<div class="fi">
  <div class="fi-head">
    <span class="fi-stats" id="fi-stats">共 3 项 · 已改写兄弟行: 0</span>
    <div class="fi-actions">
      <button type="button" class="fi-btn" id="fi-stress">在首缝连插 5 次</button>
      <button type="button" class="fi-btn" id="fi-reset">重置</button>
    </div>
  </div>
  <div class="fi-list" id="fi-list"></div>
  <div class="fi-note" id="fi-note">提示：点击任意两条卡片之间的虚线按钮插入新项。</div>
</div>
<script>
  const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
  const BASE = DIGITS.length;
  const ZERO = DIGITS[0];

  function midpoint(a, b) {
    let i = 0;
    while (true) {
      const da = i < a.length ? DIGITS.indexOf(a[i]) : 0;
      const db = b !== null && i < b.length ? DIGITS.indexOf(b[i]) : BASE;
      if (da + 1 < db) {
        const mid = Math.round((da + db) / 2);
        return a.slice(0, i).padEnd(i, ZERO) + DIGITS[mid];
      }
      if (da + 1 === db) {
        const prefix = a.slice(0, i).padEnd(i, ZERO) + DIGITS[da];
        const restA = i + 1 < a.length ? a.slice(i + 1) : "";
        return prefix + midpoint(restA, null);
      }
      i++;
    }
  }

  let seq = 4;
  let lastId = null;
  let items = [
    { id: 1, title: "需求评审", key: "V" },
    { id: 2, title: "数据结构设计", key: "l" },
    { id: 3, title: "上线验收", key: "t" },
  ];

  const elList = document.getElementById("fi-list");
  const elStats = document.getElementById("fi-stats");
  const elNote = document.getElementById("fi-note");

  function insertBetween(idx) {
    const prev = idx > 0 ? items[idx - 1].key : null;
    const next = idx < items.length ? items[idx].key : null;
    const key = midpoint(prev ?? "", next);
    const id = seq++;
    items.splice(idx, 0, { id, title: `新任务 #${id}`, key });
    lastId = id;
    elNote.textContent = `generateKeyBetween(${prev === null ? "null" : '"' + prev + '"'}, ${next === null ? "null" : '"' + next + '"'}) → "${key}"（长度 ${key.length}，其余 ${items.length - 1} 行键未变更）`;
    render();
  }

  function render() {
    elList.innerHTML = "";
    const addSlot = (idx) => {
      const s = document.createElement("div");
      s.className = "fi-slot";
      const b = document.createElement("button");
      b.type = "button";
      b.className = "fi-ins";
      b.textContent = "+ 插入";
      b.addEventListener("click", () => insertBetween(idx));
      s.appendChild(b);
      elList.appendChild(s);
    };

    addSlot(0);
    items.forEach((it, idx) => {
      const row = document.createElement("div");
      row.className = "fi-item" + (it.id === lastId ? " fresh" : "");
      const t = document.createElement("span");
      t.className = "fi-title";
      t.textContent = it.title;
      const k = document.createElement("code");
      k.className = "fi-key";
      k.textContent = it.key;
      row.append(t, k);
      elList.appendChild(row);
      addSlot(idx + 1);
    });

    const maxLen = Math.max(...items.map((x) => x.key.length));
    elStats.textContent = `共 ${items.length} 项 · 最长键 ${maxLen} 字符 · 已改写兄弟行: 0`;
    window.rin?.resize();
  }

  document.getElementById("fi-stress").addEventListener("click", () => {
    for (let i = 0; i < 5; i++) insertBetween(1);
  });
  document.getElementById("fi-reset").addEventListener("click", () => {
    seq = 4;
    lastId = null;
    items = [
      { id: 1, title: "需求评审", key: "V" },
      { id: 2, title: "数据结构设计", key: "l" },
      { id: 3, title: "上线验收", key: "t" },
    ];
    elNote.textContent = "提示：点击任意两条卡片之间的虚线按钮插入新项。";
    render();
  });

  render();
</script>
```

### 工程进阶：为什么真实库里还会加“整数前缀”？

上面的纯小数实现已经能解决 90% 的排序问题，但它有一个小缺陷：如果你不断往列表**最末尾**追加新卡片（`generateKeyBetween(lastKey, null)`），每次都往右折半逼近 `'z'`，键长会随着追加次数慢慢变长：

```text
"V" -> "l" -> "t" -> "x" -> "z" -> "zV" -> "zl" -> "zt" -> ...
```

每连续向尾部（或头部）追加大约 6 次，字符串就会多出 1 个字符。如果一个看板每天通过接口自动往末尾推 1000 条日志，几万条之后键长就会明显膨胀。

像 `rocicorp/fractional-indexing` 这类成熟库，会在小数部分前面加一个**变长整数前缀**。它的编码思路是：用首字母表示后面跟着几位 Base-62 数字，比如 `'a'` 代表 1 位正整数（`'a0'` 到 `'az'` 共 62 个值），`'b'` 代表 2 位正整数（`'b00'` 到 `'bzz'` 共 $62^2 = 3844$ 个值），依此类推；负整数则用大写字母 `'Z'`、`'Y'`、`'X'` 倒序编码，并且把数字位按补码反转，这样不仅 `'Z9' < 'a0'`，位数更多的负数（比如 `'Y00'`）也会排在 `'Z0'` 前面。加上这层整数前缀后，在头部或尾部追加元素时，只需要给整数部分 `+1` 或 `-1`，上万次追加也只需要 3 到 4 个字符，只有真正往两个相邻元素**中间**插入时，才动用后面的小数部分。

当然，自己写业务代码时如果列表规模不大、也很少做高频自动追加，上面那个 50 行的纯小数版就已经够用了；等哪天真的遇到尾部追加过长的问题，再直接换成带整数前缀的标准库也不迟。

## 多人协作的隐藏坑：并发撞键

在单机应用里，这套算法已经无懈可击了。但只要加上"多人实时协作"或者"离线同步"，就会遇到一个新的问题：

假设列表里有 `A`（键 `"V"`）和 `B`（键 `"l"`）。Alice 和 Bob 同时离线（或者在毫秒级并发下同时拖动），各自把一张新卡片拖到了 `A` 和 `B` 之间。由于两边调用 `generateKeyBetween("V", "l")` 的输入完全一样，算出来的结果也会一模一样，都是 `"d"`。

等数据同步到服务端之后，这两张不同的卡片拥有了完全相同的 `sort_key = "d"`。接下来会发生什么？
1. 如果你在数据库 `sort_key` 上建了 `UNIQUE` 索引，其中一人的同步请求会直接报错失败。
2. 即使没有唯一索引，数据库在 `ORDER BY sort_key` 时，两条相同键的记录顺序是不确定的，可能 Alice 看到自己的卡片在前，Bob 看到的却在后。

工程上通常用两种方式联合兜底：

**1. 加随机抖动（Jitter / Random Suffix）**
在计算完中点后，可以在末尾追加 2 到 4 个随机 Base-62 字符（注意最后一位依然不能取 `'0'`，可以从 `1..61` 里随机选）。3 位随机字符能提供 $62 \times 62 \times 61 \approx 23.4$ 万种组合，即使十个人同时往同一个缝隙里插卡片，撞键的概率也微乎其微。不过代价是每条记录的键长会固定多出 3 个字节。

有人会担心：在 `key` 后面直接拼随机后缀，会不会不小心超过右边界 `b`？答案是不会。只要 `generateKeyBetween(a, b)` 返回的键在第一个分歧位上严格小于 `b`（我们的 `midpoint` 实现满足 `key[i] < b[i]`），后面不管拼多长的后缀，字典序都一定严格小于 `b`，同时又比原始 `key` 更大，依然稳稳落在 `(a, b)` 区间里。工程上唯一要守住的底线，就是后缀的最后一个字符同样不能是 `'0'`，否则又会把后面的间隙堵死。

**2. 确定性 Tie-breaker（复合排序键）**
永远不要假设 `sort_key` 在全表绝对唯一。数据库查询和前端排序一律写成两段式：

```sql
SELECT * FROM cards
WHERE list_id = ?
ORDER BY sort_key COLLATE "C" ASC, id ASC;
```

只要 `id`（比如 UUID 或雪花 ID）是全局唯一的，就算真的发生了万分之一概率的撞键，所有客户端看到的最终顺序也一定是**完全确定、且彼此一致**的。等下一次任意用户拖动其中一张卡片时，新生成的 `sort_key` 自然就把它们分开了。

## 存量表迁移与键膨胀的取舍

如果你手里已经有一张用整数 `sort_order` 排好序的老表，准备切到 Fractional Indexing，千万不要在迁移脚本里按顺序循环调用 `generateKeyBetween(prevKey, null)`。那样做会把几千条存量数据全都折半往 `'z'` 那一端推，跑完迁移最后一条记录的键长可能直接飙到几十上百个字符。

正确的迁移方式是**按已知总数做均匀切分**（也就是标准库里的 `generateNKeysBetween`）：先算出总行数 $N$，如果是纯小数版本，直接按 Base-62 的等分步长把区间均匀划给这 $N$ 条记录，或者在迁移时就给每条记录分配 2 到 3 位的等宽初始键（例如从 `"1"` 到 `"z"` 之间均匀取点），保证每条存量数据都只有 2 到 3 个字符，把充足的间隙留给以后的线上拖拽。

最后顺便提一个经常被问到的问题：字符串越来越长怎么办，需要定期 Rebalance 吗？

在正常人类操作下，键长增长其实非常缓慢。哪怕只用纯小数版本，随机插几万次，键长通常也就在 10 到 20 个字符以内。真正会让键长失控的，通常只有两种情况：要么是写了个死循环脚本，对着同一个位置连续折半几百次；要么是业务里存在高频自动追加，却没有加整数前缀。

我的建议是**先不要急着写复杂的在线 Rebalance**。在线重排意味着要处理全表锁、客户端缓存失效和并发冲突，引入的复杂度往往比问题本身更大。更务实的做法是在写入接口里监控 `sort_key.length`，如果发现某条记录的长度超过了 64 或 128 个字符，打一条监控告警；真到了需要整理的某天，趁着低峰期跑一个离线脚本或者在列表空闲时温和重置即可。

把“每次拖动改 N 行”变成“每次拖动只改 1 行”，用几十行代码换掉整套列表重排和同步冲突的麻烦，这大概就是 Fractional Indexing 最划算的地方。

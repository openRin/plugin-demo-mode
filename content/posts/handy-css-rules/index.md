---
id: "post-handy-css-rules"
type: "post"
slug: "handy-css-rules"
locale: "zh-CN"
title: "我抄在备忘录里的几条 CSS"
summary: "每次新开前端项目都会翻出来复制粘贴的六条 CSS 片段：防抖动、防撑破、零 JS 折叠面板，省心又好用。"
status: "published"
listed: true
pinned: false
cover: "./cover.jpg"
tags:
  - "CSS"
  - "前端"
  - "笔记"
createdAt: "2026-01-10T10:00:00.000Z"
updatedAt: "2026-01-10T10:00:00.000Z"
publishedAt: "2026-01-10T10:00:00.000Z"
---

我的系统备忘录里有个置顶笔记，专门存每次开新项目都要复制粘贴的零碎代码。Tailwind 或组件库能解决大部分样式问题，但有些浏览器默认行为的小毛病，还是得靠几行原生 CSS 来兜底。下面这六条我几乎每个项目都会用到，记在这里方便自己翻，也顺便聊聊它们各自解决了什么烦人的现场问题。

## 1. 别让滚动条把页面推着走：`scrollbar-gutter: stable`

写后台管理系统或者带筛选器的列表页时，最常见的视觉跳动就是数据加载前后页面突然横向晃一下。短列表本来没有滚动条，点开详情或者加载更多后内容超出视口，系统滚出一条 15px 左右的滚动条，把居中容器往左挤了半个身位。

以前很多人会写 `overflow-y: scroll` 硬占位，但在 Windows 上会留下一条灰白色的空轨道，平白多出一块占位，相当碍眼。现在直接给 `html` 加一行：

```css
html {
  scrollbar-gutter: stable;
}
```

浏览器会在需要时提前预留滚动条的槽位，但不会画出一个假轨道。macOS 用户用悬浮滚动条可能感受不明显，Windows 和 Linux 桌面端用户会发现页面切换时不再左右晃动。

## 2. 标题与正文的排版微调：`text-wrap: balance` 和 `pretty`

中文混排或者英文标题折行时，经常出现第一行塞得满满当当、第二行孤零零挂着两个字（或者一个单词）的尴尬场面。以前为了修这种"孤字"，要么手动加 `<br>`，要么拿 JS 算宽度，怎么看都别扭。

```css
h1, h2, h3 {
  text-wrap: balance;
}

p {
  text-wrap: pretty;
}
```

`balance` 会尽量让多行文本的每一行宽度接近，非常适合 3 行以内的标题和卡片副标题。注意它有性能开销，浏览器规格里通常限制只对 6 行以内的块生效，别往长文章正文的容器上套。长段正文交给 `pretty`，它会重点避免最后一行只剩一个孤立的词，虽然算法保守一些，但开销小，可以直接套在全局 `p` 上。

## 3. 数字别在倒计时里左右跳舞：`tabular-nums`

做仪表盘、价格标签、或者验证码倒计时按钮时，如果你用的是比例字体（绝大多数无衬线字体都是），数字 `1` 的宽度往往比 `8` 窄一截。结果就是每秒钟跳一次数，整个数字串就在那左右高频抽搐，连带着后面的"秒后重试"一起晃。

```css
.metric-number,
.countdown {
  font-variant-numeric: tabular-nums;
}
```

加上之后，字体里的每个数字都会被强制塞进等宽的字形盒子里。如果遇到连等宽特性都没做全的劣质字体，这行可能无效，但 Inter、SF Pro、PingFang SC 这些主流字体都已经内置了这个特性。

## 4. 终于不用靠 `max-height: 9999px` 骗自己了

手风琴折叠面板是个经典难题：`height: 0` 到 `height: auto` 一直没法做 CSS 过渡动画。以前偷懒就写 `max-height: 0` 到 `max-height: 1000px`，结果内容只有 80px 高时，收起动画前 90% 的时间都在空等，缓动曲线完全变形。

现在有两个干净的方案。如果目标浏览器够新（Chrome 129+），直接开启关键词插值：

```css
:root {
  interpolate-size: allow-keywords;
}

.accordion-panel {
  height: 0;
  overflow: hidden;
  transition: height 240ms ease;
}

.accordion-panel[data-open="true"] {
  height: auto;
}
```

如果需要照顾老版本 Safari 或 Firefox，用 Grid 的 `0fr` 到 `1fr` 依然是最稳的跨浏览器写法，只要记得给内层容器加上 `overflow: hidden`：

```css
.accordion {
  display: grid;
  grid-template-rows: 0fr;
  transition: grid-template-rows 240ms ease;
}

.accordion[data-open="true"] {
  grid-template-rows: 1fr;
}

.accordion > .inner {
  overflow: hidden;
}
```

## 5. 关掉弹窗里的滚动穿透：`overscroll-behavior: contain`

侧边抽屉、悬浮聊天框或者下拉菜单里经常有独立滚动条。用户鼠标滚轮滑到底之后，再多滚一下，外面的整个页面就开始跟着往下跑。体验非常割裂，尤其是移动端上拉刷新的时候更容易误触。

```css
.drawer-body,
.modal-scroll-area {
  overscroll-behavior: contain;
}
```

一行搞定，滚动到容器边界时直接刹住，不再把滚动事件冒泡传递给父级视口。

## 6. Flex/Grid 里的超长文本突然把布局撑破：`min-width: 0`

这条大概是前端新手踩坑最多、老手也偶尔忘写的规则。你在 Flex 子元素里放了一段超长 URL 或者代码文件名，明明写了 `overflow: hidden; text-overflow: ellipsis; white-space: nowrap;`，结果文本还是把整个右侧栏撑出了屏幕。

原因在于 Flex 和 Grid 子元素的默认 `min-width` 是 `auto`，浏览器会优先保证内容不被压缩到小于它的最小内在宽度。

```css
.flex-truncate-item {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
```

在 Grid 布局里如果遇到同样的问题，把列定义从 `1fr` 换成 `minmax(0, 1fr)`，或者同样给子项补上 `min-width: 0`，布局立刻就会老实下来。

这些规则加起来不到三十行，没有额外运行时开销，省掉不少微调像素和写补丁 JS 的时间，可以直接丢进项目的 reset 或基础样式表里备用。

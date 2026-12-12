// ============================================================
// bracket.js —— 所见即所得：光标贴着代码块里的括号时，标出配对的那一颗
//
// 为什么不复用 CM6 的 bracketMatching：md 走的是 contenteditable 内核，
// 代码块只是普通 DOM，没有 EditorState 可查。非 md 文件（.json / .py …）
// 走 plain-editor 的 CM6，那边由 bracketMatching + theme.js 的
// `.cm-matchingBracket` 负责，两条路各管各的、样式取同一对令牌。
//
// 为什么用 CSS Custom Highlight API：往 contenteditable 里插真实节点会毁掉
// 行内结构与光标位置（selmatch.js 开头写的就是这条），所以这里一个字节的
// 文档都不改，纯视图。
//
// 为什么可以设 color（早先只敢设 background-color）：代码块本身有 token 着色
// （codehilite.js 的 `sn-tok-*` 也是 `::highlight`）。两个 Highlight 命中同一
// 段文字时**后注册的赢**，而 refreshCode 会反复重注册 —— 直接抢色必然出现
// 「有时上色、有时不上色」。现在的解法是把顺序钉住：refreshCode 结尾会再调
// 一次 updateBracketMatch，bracket 永远是最后一个注册的（codehilite.js 里
// 那段注释写了原因）。⛔ 所以「实底 + 深字色」不是自由发挥，它依赖那条收尾
// 调用；把那行删掉，字色就会退回 token 色。
//
// 范围只有 `.w-code`（围栏代码块与缩进代码块的正文宿主）：正文里的链接、
// 图片、行内代码括号太多，光标一停就亮一颗，属于噪音。行内代码 `.w-code`
// 除外 —— 它也是 `.w-code`，但长度通常很短，配对同样是「这一层在哪」的提示。
// ============================================================

const HL = 'sn-bracket';

const OPEN = '([{';
const CLOSE = ')]}';
const MATE = { '(': ')', '[': ']', '{': '}' };
/* 反查：闭括号 → 它的开括号 */
const BACK = { ')': '(', ']': '[', '}': '{' };

const MAX_TEXT = 200000;   // 再长就不标：每次光标移动都拼全文，得不偿失

const live = () => typeof CSS !== 'undefined' && !!CSS.highlights && typeof Highlight !== 'undefined';

export function clearBracketMatch() {
  if (live()) CSS.highlights.delete(HL);
}

/** 代码块宿主：从节点往上找 `.w-code`。返回 null 表示「不在代码块里」 */
function codeHost(node) {
  if (!node) return null;
  const el = node.nodeType === 1 ? node : node.parentElement;
  return el && el.closest ? el.closest('.w-code') : null;
}

/** 把宿主里的文本节点拼成一条串，并记下每段在串里的起点 */
function textIndex(host) {
  const out = [];
  const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
  let total = 0;
  let n;
  while ((n = walker.nextNode())) {
    const v = n.nodeValue || '';
    if (!v) continue;
    out.push({ node: n, start: total, len: v.length });
    total += v.length;
    if (total > MAX_TEXT) return null;
  }
  return out.length ? out : null;
}

/** 某个文本节点里的偏移 → 在拼接全文里的下标 */
function caretOffset(nodes, node, offset) {
  for (const x of nodes) if (x.node === node) return x.start + offset;
  return -1;
}

/** 单个字符的 Range */
function rangeAt(nodes, i) {
  for (const x of nodes) {
    if (i >= x.start && i < x.start + x.len) {
      const r = document.createRange();
      r.setStart(x.node, i - x.start);
      r.setEnd(x.node, i - x.start + 1);
      return r;
    }
  }
  return null;
}

/**
 * 在全文里找配对的另一颗，找不到回 -1。
 *
 * 朴素计数：只数同种括号的嵌套深度。**不跳过字符串与注释**——要做准就得
 * 真解析语言，而这里只是「光标停在这一层」的视图提示，误配的代价是多亮
 * 一颗，不是改坏数据。CM6 那侧有语法树，所以更准；两条路的差在这一处，
 * 是明知取舍，别为了对齐去写半吊子分词器。
 */
function findPair(text, i) {
  const ch = text[i];
  if (OPEN.includes(ch)) {
    const close = MATE[ch];
    let depth = 0;
    for (let k = i; k < text.length; k++) {
      const c = text[k];
      if (c === ch) depth++;
      else if (c === close) { if (--depth === 0) return k; }
    }
    return -1;
  }
  if (CLOSE.includes(ch)) {
    const open = BACK[ch];
    let depth = 0;
    for (let k = i; k >= 0; k--) {
      const c = text[k];
      if (c === ch) depth++;
      else if (c === open) { if (--depth === 0) return k; }
    }
  }
  return -1;
}

/**
 * 按当前选区刷新高亮。root 是既可编辑根（用来排除「别的窗口/别的标签」），
 * 传 window.getSelection() 是为了能在同一帧里复用。
 */
export function updateBracketMatch(root, sel) {
  if (!live() || !root) return;
  const s = sel || window.getSelection();
  /* 只有塌陷光标才配：拖选一段时用户看的是「选了哪些字」，
     这时再亮两颗括号会跟选区抢注意力 */
  if (!s || !s.isCollapsed || !s.rangeCount) { clearBracketMatch(); return; }

  const node = s.anchorNode;
  const host = codeHost(node);
  if (!host || !root.contains(host)) { clearBracketMatch(); return; }

  const nodes = textIndex(host);
  if (!nodes) { clearBracketMatch(); return; }
  const text = nodes.map((x) => x.node.nodeValue).join('');

  const off = caretOffset(nodes, node, s.anchorOffset);
  if (off < 0) { clearBracketMatch(); return; }

  /* 光标左右各看一眼：点在一颗括号的后沿还是前沿、以及中文输入法落点的
     那一像素差，都会让 anchorOffset 停在两侧之一，只看一边会漏。 */
  let at = -1;
  if (off < text.length && (OPEN.includes(text[off]) || CLOSE.includes(text[off]))) at = off;
  else if (off > 0 && (OPEN.includes(text[off - 1]) || CLOSE.includes(text[off - 1]))) at = off - 1;
  if (at < 0) { clearBracketMatch(); return; }

  const j = findPair(text, at);
  if (j < 0 || j === at) { clearBracketMatch(); return; }

  const a = rangeAt(nodes, at);
  const b = rangeAt(nodes, j);
  if (!a || !b) { clearBracketMatch(); return; }

  CSS.highlights.set(HL, new Highlight(a, b));
}

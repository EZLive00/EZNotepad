// ============================================================
// wysiwyg.js —— Markdown 所见即所得编辑视图
//
// 模型：一行 = 一个 .w-block（段落 / 标题 / 列表项 / 引用 / 代码块 / 表格 / 分割线）。
// 块内即时渲染行内样式（粗体、斜体、行内码、链接、图片），DOM 改动立刻序列化回 Markdown。
//
// 两条铁律：
//   1) 结构操作（回车拆分、退格合并、Tab 缩进、列表编号、表格行列）全部自己接管，
//      不依赖浏览器默认行为 —— 默认行为在 contenteditable 里不可预测，而且会和
//      Markdown 数据结构对不上。
//   2) 序列化必须走 DOM 树，不能用 textContent —— 否则 <strong> 之类的行内样式
//      在下次编辑时会被抹平成纯文本（** 丢了）。
// ============================================================

import { resolveDocImg, headingSlugs, CALLOUT_TYPES, RE_CALLOUT, normalizeCallout, splitImgAlt, splitCodeSpans, codeSpanMd, splitBlockAlign, sanitizeSpanStyle, wrapInlineSpans, withDarkVariant } from './markdown.js';
import { splitFrontmatter } from './frontmatter.js';
import { tt } from './i18n.js';
import { codeText, refreshCode } from './codehilite.js';
import { updateSelMatch, clearSelMatch } from './selmatch.js';
import { updateBracketMatch, clearBracketMatch } from './bracket.js';
import { writeClipboard } from './clipboard.js';

const MAX_INDENT = 6;
const ZWSP = '\u200b';

/** 撤销历史的总字节上限。条数上限（200）对小文档够用，长文档得靠这个兜底 */
const HISTORY_BYTES = 8 * 1024 * 1024;
/* 超过这个块数的文档按「大文档」对待：分块插入 + 跳过载入期全量扫描。
   阈值取 5000 块（约几千行），常规文档完全走不到这条路径。 */
const BIG_DOC_BLOCKS = 5000;
/* 超过这个字符数走渐进载入：首段先上屏、其余 bulk 插入。
   parse 是载入期最大的单笔阻塞（~0.4ms/千字符），1MB 起感知明显。 */
const BIG_DOC_CHARS = 1000 * 1000;
/* .wysiwyg 的 CSS padding-top（绝对偏移的零点） */
const PAD_TOP = 32;
/* 拖选期间窗口只增不减的上限（块）。4 屏约百来块，2000 块够拖十几屏；
   再往上 DOM 成本就压过收益了，此时退回正常搬家（选区会断，和以前一样） */
const MAX_DRAG_WIN = 2000;

/** 字符串占的字节数（V8 里 1 个 UTF-16 码元 = 2 字节，这里只用于比较量级） */
const bytesOf = (s) => (s ? s.length * 2 : 0);
/* 视口模式的撤销快照是「记录数组的浅拷贝」：块对象由 _syncWindow 写时复制
   （内容没变就保持同一个对象），所以一份 8 万块的快照只占 620 KB 指针。
   条数按同样的字节预算折算，10MB 文档能留十几步，而不是原先的一步。 */
const snapSize = (e) => (e.recs ? e.recs.length * 8 + 64 : bytesOf(e.md));
const sameRecs = (a, b) => {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
};

/** 当前文档所在目录：图片的相对路径要按它展开成可加载的绝对地址 */
let docDir = '';

const escapeHtml = (s) => String(s)
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const escapeAttr = (s) => escapeHtml(s).replace(/"/g, '&quot;').replace(/'/g, '&#39;');
/* escapeHtml 的逆运算，**必须按转义的逆序**（先 > < 再 &）：
   escapeHtml 是 & → < → > 依次跑的，若先解 &amp; 会把 `&amp;lt;` 拆成 `&lt;`
   再被当成转义序列解成 `<` —— 源文件里手写的实体就被吃掉了。
   inlineHtml 先把整段（含语法）转义，之后从这段已转义文本里抽 href / src，
   所以抽出来的必须先反解一层，否则属性会被重复转义（`&amp;` → `&amp;amp;`，
   存回 md 就多一层，打开再保存即污染文件）。 */
const unescapeHtml = (s) => String(s)
  .replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');

/* ============================================================
 * 行内：Markdown <-> HTML
 * ============================================================ */

/** 行内 Markdown -> HTML（编辑视图里的即时样式） */
export function inlineHtml(src) {
  /* 行内码的切分规则与预览 / 导出共用一份（markdown.js），两边不会各认一套：
     只认单反引号的老写法会把「码里带反引号」的段落从中间切开。 */
  const codes = [];
  let t = '';
  for (const seg of splitCodeSpans(String(src))) {
    if (!seg.code) { t += seg.text; continue; }
    codes.push(seg.text);
    t += `\u0001${codes.length - 1}\u0001`;
  }

  /* 公式：只染色，不渲染。
     真把 KaTeX 的 DOM 塞进 contenteditable，退格删不掉、光标会卡住，
     序列化还得为它单开一套。这里包一层 span，但**存的是含 $ 的完整原文** ——
     inlineToMd 走默认分支把里面的文字原样吐出来，所以存回去一字不差。
     存内层 tex 而丢掉定界符就糟了：切回编辑模式时公式会退化成普通文字。 */
  const maths = [];
  t = t.replace(/\$\$[\s\S]+?\$\$/g, (m) => { maths.push(m); return `\u0002${maths.length - 1}\u0002`; });
  t = t.replace(/\$(?=[^\s$])[^$\n]*?[^\s$]\$/g, (m) => { maths.push(m); return `\u0002${maths.length - 1}\u0002`; });

  t = escapeHtml(t);
  /* 行内颜色 / 字号：白名单在 markdown.js 里，和预览共用同一份清洗逻辑，
     两条路径不会一个认一个不认（那会变成「预览看得到、编辑区看不到」） */
  t = wrapInlineSpans(t);
  t = t.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g,
    (_, alt, s) => {
      /* t 已经过 escapeHtml，这里抽出的是转义态：拆 alt、算路径、写属性都得用原文 */
      const shown = resolveDocImg(unescapeHtml(s), docDir);
      /* 尺寸与对齐都写在 alt 里（`![说明|300|center](a.png)`），渲染成 width /
         height / 样式，所见即所得里立刻就能看到缩过、挪过的样子 */
      const { text, width, height, align } = splitImgAlt(unescapeHtml(alt));
      const dim = (width ? ` width="${width}"` : '') + (height ? ` height="${height}"` : '');
      /* data-align 是「文件里写了 |center」这件事的**唯一**载体：显示靠 style，
         存盘读 data-align。⛔ 别改成从 style 反推 —— 那是渲染细节，
         样式改一次（比如换成正负外边距）往返就全丢。 */
      const al = align
        ? ` data-align="${align}" style="${align === 'center'
          ? 'display:block;margin-left:auto;margin-right:auto'
          : 'display:block;margin-left:auto;margin-right:0'}"`
        : '';
      /* draggable=否：浏览器默认的图片拖拽会和右下角改宽抢同一串指针事件 */
      return `<img class="w-img" draggable="false" src="${escapeAttr(shown)}" data-src="${escapeAttr(unescapeHtml(s))}" alt="${escapeAttr(text)}"${dim}${al}>`;
    });
  t = t.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_, txt, href) => `<a href="${escapeAttr(unescapeHtml(href))}">${txt}</a>`);
  t = t.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  t = t.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  t = t.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  t = t.replace(/(^|\W)__([^_]+)__(?!_)/g, '$1<strong>$2</strong>');
  t = t.replace(/(^|\W)_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  t = t.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  t = t.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');
  t = t.replace(/\u0001(\d+)\u0001/g, (_, i) => `<code>${escapeHtml(codes[+i])}</code>`);
  t = t.replace(/\u0002(\d+)\u0002/g, (_, i) => `<span class="w-math">${escapeHtml(maths[+i])}</span>`);
  return t;
}

/** DOM -> 行内 Markdown。这是「不丢样式」的关键：逐个节点还原标记 */
/** 这个节点会写成行内码吗（只剩垫片的空码整个不输出） */
function emitsCode(n) {
  return !!n && n.nodeType === 1 && n.tagName === 'CODE'
    && n.textContent.replace(/\u200b/g, '') !== '';
}

/** 后面那个**真正有内容**的兄弟是不是行内码（中间可能夹着只剩垫片的文本节点） */
function codeFollows(kids, i) {
  for (let j = i + 1; j < kids.length; j++) {
    const n = kids[j];
    if (n.nodeType === 3) {
      if ((n.nodeValue || '').replace(/[\s\u200b\u00a0]/g, '') === '') continue;
      return false;
    }
    return emitsCode(n);
  }
  return false;
}

/**
 * 字面反引号紧贴行内码时转义成 `\``。
 *
 * 不转义的话，``` `a` ``` 后面那个字面反引号会和闭合串粘成两连串：开串是 1、
 * 后来这串是 2，CommonMark 认不成一对，**整段就不是码了** —— 重开一次样式静默消失
 * （反方向同理：` ``a` ```）。解析端 splitCodeSpans 把 `\`` 读回字面反引号。
 */
function escTicks(v, lead, tail) {
  let a = 0;
  while (a < v.length && v.charCodeAt(a) === 96) a++;
  if (a === v.length) return (lead || tail) ? v.replace(/`/g, '\\`') : v;
  let b = v.length;
  while (b > 0 && v.charCodeAt(b - 1) === 96) b--;
  const head = lead ? v.slice(0, a).replace(/`/g, '\\`') : v.slice(0, a);
  const end = tail ? v.slice(b).replace(/`/g, '\\`') : v.slice(b);
  return head + v.slice(a, b) + end;
}

export function inlineToMd(node, brText = '') {
  let s = '';
  const kids = node.childNodes;
  /* 上一个输出的是不是行内码：字面反引号贴着它就得转义 */
  let afterCode = false;
  /* 用下标循环而不是 forEach：这个函数在每次击键时都要把整篇文档跑一遍，
     闭包分配和迭代器开销在大文档里是实打实的。字符串拼接前先判断再替换，
     因为绝大多数文本节点既没有 nbsp 也没有零宽空格。 */
  for (let i = 0; i < kids.length; i++) {
    const n = kids[i];
    if (n.nodeType === 3) {
      const v = n.nodeValue;
      const t = (v.indexOf('\u00a0') < 0 && v.indexOf('\u200b') < 0)
        ? v
        : v.replace(/\u00a0/g, ' ').replace(/\u200b/g, '');
      if (!t) continue;              // 只有垫片：不算内容，别把 afterCode 清掉
      /* 快路径：既不挨着码、首尾也不是反引号（绝大多数文本节点）→ 原样出去，
         连邻居都不用看。inlineToMd 每次击键都要跑全文，这一下省得值。 */
      if (!afterCode && t.charCodeAt(0) !== 96 && t.charCodeAt(t.length - 1) !== 96) {
        s += t;
        continue;
      }
      const nextCode = codeFollows(kids, i);
      s += (afterCode || nextCode) ? escTicks(t, afterCode, nextCode) : t;
      afterCode = false;
      continue;
    }
    if (n.nodeType !== 1) continue;
    const tag = n.tagName;             // 直接比大写，省掉每次 toLowerCase
    afterCode = false;
    if (tag === 'BR') { s += brText; continue; }   // brText: 表格单元格里换行写 <br>，正文里丢弃
    // 图片：写回 Markdown 时用 data-src 里的原始地址（相对路径），
    // 不能用 src —— 那是展开成 asset:// 之后的显示用地址，存进去就搬不动了
    if (tag === 'IMG') {
      /* 尺寸存回 alt 后缀，和 mdToHtml 里的拆解规则对称：
         width 有值就写 `|宽`，宽高都有就写 `|宽x高`，对齐再跟在最后 `|center` */
      const w = parseInt(n.getAttribute('width') || '', 10) || 0;
      const h = parseInt(n.getAttribute('height') || '', 10) || 0;
      const alt = n.getAttribute('alt') || '';
      const dim = w && h ? `${w}x${h}` : (w ? String(w) : (h ? `x${h}` : ''));
      const al = n.getAttribute('data-align') || '';
      const suffix = (dim ? `|${dim}` : '') + (al ? `|${al}` : '');
      s += `![${alt}${suffix}](${n.getAttribute('data-src') || n.getAttribute('src') || ''})`;
      continue;
    }
    const inner = inlineToMd(n);
    switch (tag) {
      case 'STRONG': case 'B': s += inner.trim() ? `**${inner}**` : inner; break;
      case 'EM': case 'I': s += inner.trim() ? `_${inner}_` : inner; break;
      case 'DEL': case 'S': case 'STRIKE': s += inner.trim() ? `~~${inner}~~` : inner; break;
      case 'MARK': s += inner.trim() ? `==${inner}==` : inner; break;
      case 'CODE': {
        /* 零宽空格是光标垫片，不进文件；只剩垫片的空码整个不输出，
           否则存回去是空的 ``，再打开就成了一个字面反引号 */
        const t = n.textContent.replace(/\u200b/g, '');
        if (t) { s += codeSpanMd(t); afterCode = true; }
        break;
      }
      case 'A': s += inner ? `[${inner}](${n.getAttribute('href') || ''})` : ''; break;
      /* 行内颜色 / 字号：清洗一遍再写回，理由与渲染端相同 —— 编辑器里
         可能停留着粘贴进来的、带别样样式的 span，存盘时只留白名单内的东西 */
      case 'SPAN': {
        const st = sanitizeSpanStyle(n.getAttribute('style') || '');
        s += st ? `<span style="${st}">${inner}</span>` : inner;
        break;
      }
      default: s += inner;
    }
  }
  return s;
}

/* ============================================================
 * 块构造
 * ============================================================ */

function blockEl(type, cls) {
  const b = document.createElement('div');
  b.className = 'w-block' + (cls ? ' ' + cls : '');
  b.dataset.type = type;
  return b;
}

function mkText(text, cls) {
  const s = document.createElement('span');
  s.className = 'w-text' + (cls ? ' ' + cls : '');
  if (text) s.innerHTML = inlineHtml(text);
  else s.innerHTML = '<br>';
  return s;
}

export function mkPara(text = '', align = '') {
  const b = blockEl('p', 'w-p');
  /* align 存 data-align 而不是内联 style：样式由 CSS 按主题给，
     DOM 上的数据与文件里的 `{.center}` 一一对应，序列化只读这一个来源 */
  if (align) b.dataset.align = align;
  b.appendChild(mkText(text));
  return b;
}

export function mkHeading(level, text = '', align = '') {
  const b = blockEl('h' + level, 'w-h');
  if (align) b.dataset.align = align;
  b.appendChild(mkText(text));
  return b;
}

/**
 * 哪些块有「对齐」这个概念。
 * 只有段落和标题有 —— 列表 / 引用 / 表格的对齐另有归属（列表是标记列、
 * 表格是每列），在这里硬塞一个 align 会让序列化的前缀和标记打架。
 * 菜单用它决定「对齐」那一行摆不摆，rawBlock 用它决定写不写 `{.center}`。
 */
export function canAlignBlock(el) {
  const t = (el && el.dataset && el.dataset.type) || 'p';
  return t === 'p' || /^h[1-6]$/.test(t);
}

/**
 * 列表项。缩进用 data-indent 表示层级（0 起），渲染时靠 CSS 变量缩进；
 * 有序列表的序号在 renumber() 里统一重排，DOM 里存 data-num 供序列化用。
 */
export function mkLi(kind, text = '', indent = 0, checked = false, start = 1) {
  const b = blockEl('li', 'w-li');
  b.dataset.list = kind;
  b.dataset.indent = String(indent);
  b.style.setProperty('--li-indent', String(indent));
  if (kind === 'task') {
    b.classList.add('w-task');
    if (checked) b.dataset.checked = '1';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.className = 'w-check';
    cb.checked = !!checked;
    cb.tabIndex = -1;
    cb.contentEditable = 'false';
    b.appendChild(cb);
  } else {
    const m = document.createElement('span');
    m.className = 'w-li-marker';
    m.contentEditable = 'false';
    m.textContent = kind === 'ol' ? `${start}.` : '•';
    b.appendChild(m);
  }
  b.appendChild(mkText(text));
  /* data-start 只表示「这个有序序列的显式起点」，且**只有序列首项**能持有。
     每项都写自己的号会让 renumber 把「这一项原来排第几」当成「序列从几开始」：
     第一项下移之后新首项读到 2，整组就变成 2. 3. 4.（删掉首项时同理）。
     起点是 1（Markdown 的默认）就不必落属性，省掉万行文档里每项一次写。 */
  if (kind === 'ol' && start !== 1) b.dataset.start = String(start);
  return b;
}

/**
 * 列表项的子内容块（Typora 式）：挂在某个列表项下面、不带标记的正文段落。
 * `indent` = 所属列表项的层级（0 起，与那个 li 的 data-indent 相同）；
 * 序列化时缩进到那个 li 的正文列（见 blocksToMarkdown），预览里渲染成
 * 该 <li> 里的 <p>。它不打断有序列表的计数（见 renumber）。
 */
export function mkLc(text = '', indent = 0) {
  const b = blockEl('lc', 'w-lc');
  b.dataset.indent = String(indent);
  b.style.setProperty('--li-indent', String(indent));
  b.appendChild(mkText(text));
  return b;
}

/** 提示块标题行：非可编辑，和 .w-codebar / .w-hash 同一套路 —— 视觉层不进 .w-text */
function mkCalloutHead(callout, title = '') {
  const def = CALLOUT_TYPES[callout];
  const head = document.createElement('div');
  head.className = 'w-co-head';
  head.contentEditable = 'false';
  head.innerHTML = `<svg class="co-ico"><use href="#i-${def.icon}"/></svg><span>${escapeHtml(title || def.label)}</span>`;
  return head;
}

/** 切换界面语言后，把**已经画在屏幕上**的提示块默认标题一起翻掉。
 *  预览会在 applyLang() 里重渲染，所见即所得却不能整篇重画 —— 那会丢光标
 *  和撤销栈，所以只改这一处文本节点。用户自己写的标题存在
 *  data-callout-title 里，是正文不是界面文案，不能碰。 */
export function relabelCallouts(root) {
  if (!root) return;
  for (const b of root.querySelectorAll('.w-block[data-callout]')) {
    if (b.dataset.calloutTitle) continue;
    const span = b.querySelector('.w-co-head > span');
    const def = CALLOUT_TYPES[b.dataset.callout];
    if (span && def) span.textContent = def.label;
  }
}

export function mkQuote(text = '', level = 0, callout = '', title = '') {
  const b = blockEl('bq', 'w-bq');
  b.dataset.indent = String(level);
  b.style.setProperty('--bq-indent', String(level));
  if (callout) {
    b.dataset.callout = callout;
    if (title) b.dataset.calloutTitle = title;
    b.appendChild(mkCalloutHead(callout, title));
  }
  b.appendChild(mkText(text));
  return b;
}

export function mkCode(text = '', lang = '') {
  const b = blockEl('code', 'w-codeblock');
  b.dataset.lang = lang || '';
  /* 语言条：左边是语言名（没标语言时由高亮模块填识别结果），右边是「复制」
     图标按钮。整条不可编辑、也不进 .w-text —— 序列化只认 .w-code 里的字，
     这条栏里加多少东西都不影响存盘。 */
  const bar = document.createElement('div');
  bar.className = 'w-codebar';
  bar.contentEditable = 'false';
  const name = document.createElement('span');
  name.className = 'cc-lang';
  name.textContent = lang || 'code';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'cc-copy';
  copy.contentEditable = 'false';
  copy.tabIndex = -1;                       // Tab 在编辑器里有自己的含义，别让它落进按钮
  copy.title = tt('复制代码');
  copy.setAttribute('aria-label', tt('复制代码'));
  /* 图标统一挂 .ico：绘制属性（fill:none / stroke:currentColor）在样式表里
     一处给，symbol 里只留路径。不挂的话 svg 会用默认的黑色实心 —— 深色主题
     下就是一团黑块，而且完全看不出是复制。 */
  copy.innerHTML = '<svg class="ico cc-ico-copy"><use href="#i-copy"/></svg>'
    + '<svg class="ico cc-ico-done"><use href="#i-check"/></svg>';
  bar.append(name, copy);
  const s = document.createElement('span');
  s.className = 'w-text w-code';
  s.textContent = text;
  if (!text) s.innerHTML = '<br>';
  b.append(bar, s);
  return b;
}

/**
 * 块级公式：一个整体块，内容是裸 TeX（不带 $$）。
 * 不这么做的话 `$$` / 公式 / `$$` 会被当成三个普通段落，在富文本里走一趟
 * 就会在它们之间塞满空行 —— 内容没丢，但存盘时全文格式已经变了。
 * `$$` 用 CSS 伪元素画出来，不进 DOM，序列化只取 .w-text，天然不会多也不会少。
 */
export function mkMath(tex = '', inline = false) {
  const b = blockEl('math', 'w-mathblock');
  // 记下原文是 `$$x$$` 一行写完还是三行块。不记的话单行公式一过手就变三行，
  // 打开文档立刻被标脏，按一次保存就把用户的文件改了。
  if (inline) b.dataset.mathInline = '1';
  const s = document.createElement('span');
  s.className = 'w-text w-tex';
  s.textContent = tex;
  if (!tex) s.innerHTML = '<br>';
  b.append(s);
  return b;
}

export function mkHr() {
  const b = blockEl('hr', 'w-hr');
  b.contentEditable = 'false';
  b.innerHTML = '<hr>';
  return b;
}

function mkCell(tag, text, align) {
  const c = document.createElement(tag);
  if (align) { c.dataset.align = align; c.style.textAlign = align; }
  if (text) {
    /* 单元格里的换行约定存成 <br>（Markdown 表格格不了多行，GitHub/Typora 同款）。
       先换成占位符躲过 inlineHtml 的转义，再还原成真 <br> 元素 */
    let k = 0;
    c.innerHTML = inlineHtml(String(text).replace(/<br\s*\/?>/gi, () => `\u0001B${k++}\u0001`))
      .replace(/\u0001B(\d+)\u0001/g, '<br>');
  } else c.innerHTML = '<br>';
  return c;
}

/** 从数据建表格：head 为表头单元格文本，rows 为二维数组 */
export function mkTableFromData(head, aligns = [], rows = []) {
  const b = blockEl('table', 'w-table');
  const t = document.createElement('table');
  const colCount = Math.max(head.length, 1);
  t.dataset.aligns = Array.from({ length: colCount }, (_, i) => aligns[i] || '').join(',');

  const thead = document.createElement('thead');
  const htr = document.createElement('tr');
  for (let i = 0; i < colCount; i++) htr.appendChild(mkCell('th', head[i] || '', aligns[i] || ''));
  thead.appendChild(htr);

  const tbody = document.createElement('tbody');
  for (const r of rows) {
    const tr = document.createElement('tr');
    for (let i = 0; i < colCount; i++) tr.appendChild(mkCell('td', r[i] || '', aligns[i] || ''));
    tbody.appendChild(tr);
  }
  t.append(thead, tbody);
  b.appendChild(t);
  return b;
}

function mkTable(rows = 3, cols = 3) {
  const head = Array.from({ length: cols }, () => '');
  const body = Array.from({ length: Math.max(1, rows - 1) }, () => Array.from({ length: cols }, () => ''));
  return mkTableFromData(head, [], body);
}

/* ============================================================
 * Markdown -> 块
 * ============================================================ */

const RE_FENCE = /^\s*(`{3,}|~{3,})\s*([^\s`]*)\s*$/;
const RE_HR = /^\s*([-*_])\s*(?:\1\s*){2,}$/;
const RE_HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const RE_QUOTE = /^\s*((?:>\s?)+)(.*)$/;
const RE_UL = /^(\s*)[-*+]\s+(.*)$/;
const RE_OL = /^(\s*)(\d{1,9})[.)]\s+(.*)$/;
const RE_TASK = /^(\s*)[-*+]\s+\[([ xX])\]\s+(.*)$/;
const RE_TABLE_SEP = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

/**
 * 缩进层级：按「列」而不是「固定空格数」判断。
 * 这样无论原文用 2 空格、3 空格还是 4 空格缩进，嵌套结构都读得对
 * （序列化时会统一成规范列宽，见 blocksToMarkdown）。
 */
function makeLevelTracker() {
  const cols = [];
  const fn = (col) => {
    while (cols.length && col < cols[cols.length - 1]) cols.pop();
    if (!cols.length) cols.push(col);
    else if (col > cols[cols.length - 1]) cols.push(col);
    return Math.min(MAX_INDENT, cols.length - 1);
  };
  fn.reset = () => { cols.length = 0; };
  return fn;
}

const leadingCols = (ws) => {
  let n = 0;
  for (const ch of ws) n += ch === '\t' ? 4 : 1;
  return n;
};

/** 拆表格行：支持 \| 转义 */
export function splitRow(line) {
  let t = String(line).trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|') && !t.endsWith('\\|')) t = t.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (c === '\\' && t[i + 1] === '|') { cur += '|'; i++; continue; }
    if (c === '|') { cells.push(cur.trim()); cur = ''; continue; }
    cur += c;
  }
  cells.push(cur.trim());
  return cells;
}

function parseAlign(cell) {
  const c = String(cell).trim();
  const l = c.startsWith(':');
  const r = c.endsWith(':');
  if (l && r) return 'center';
  if (r) return 'right';
  if (l) return 'left';
  return '';
}

/** 等一帧真正画完。rAF 在窗口被遮挡时不会触发，挂个 setTimeout 兜底。 */
function nextFrame() {
  return new Promise((resolve) => {
    const done = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(done, 64);
    requestAnimationFrame(() => requestAnimationFrame(done));
  });
}

/** 把长文档按空行切成可独立 parse 的段（渐进载入用，每段约 target 字符）。
 *  正确性只依赖三条切割禁令 —— 跨段就会改变语义的构造一律不切：
 *  1. 围栏代码块（``` / ~~~）内不切：正文会被当成代码或反之；
 *  2. $$ 块级公式内不切：公式体会被拆碎；
 *  3. 空行后紧跟列表项不切（松散列表被拆成两段）、空行前是引用行不切
 *     （callout 的 coFollow 染色跨组生效）。连续多个空行也不切
 *     （「连着的第二个空行」在 parse 里会合成空段落块，切开后会丢）。 */
export function splitParseChunks(md, target = 512 * 1024) {
  if (md.length <= target + (target >> 1)) return [md];
  const lines = md.split('\n');
  const chunks = [];
  let segStart = 0;
  let segChars = 0;
  let fence = null;        // { ch, n } 当前开启的围栏
  let inMath = false;      // $$ 块级公式是否开启
  let lastBlank = -1;      // 段内最近一个空行的下标
  let blankRun = 0;
  let prevQuote = false;   // 上一非空行是否引用行
  const isListLine = (l) => RE_TASK.test(l) || RE_UL.test(l) || RE_OL.test(l)
    /* 缩进的续行（列表项子内容段落）也算列表的一部分，别在它前面切开 */
    || /^\s+\S/.test(l);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence) {
      const m = line.match(/^\s*(`{3,}|~{3,})\s*$/);
      if (m && m[1][0] === fence.ch && m[1].length >= fence.n) fence = null;
      continue;
    }
    if (inMath) {
      if (/\$\$\s*$/.test(line)) inMath = false;
      continue;
    }
    const fo = line.match(RE_FENCE);
    if (fo) { fence = { ch: fo[1][0], n: fo[1].length }; lastBlank = -1; continue; }
    if (/^\s*\$\$/.test(line)) {
      if (!/\$\$\s*$/.test(line.replace(/^\s*\$\$/, '')) || line.replace(/^\s*\$\$/, '').trim() === '') inMath = true;
      lastBlank = -1; continue;
    }
    if (/^\s*$/.test(line)) { blankRun++; lastBlank = i; segChars++; continue; }
    /* 站上空行后的第一个非空行：这里是唯一合法的切点 */
    if (segChars >= target && blankRun === 1 && lastBlank > segStart && !isListLine(line) && !prevQuote) {
      chunks.push(lines.slice(segStart, lastBlank).join('\n'));
      segStart = lastBlank;
      segChars = 0;
    }
    blankRun = 0;
    prevQuote = RE_QUOTE.test(line);
    segChars += line.length + 1;
  }
  chunks.push(lines.slice(segStart).join('\n'));
  return chunks;
}

/** 解析整篇 Markdown 为块节点，返回 DocumentFragment */
export function parseMarkdown(md) {
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const frag = document.createDocumentFragment();
  const levelOf = makeLevelTracker();
  /* 进行中的列表项正文列：contentCols[lvl] = 那一层列表项正文开始的列。
     子内容段落（lc）靠它认归属；遇到任何非 li/lc 的块就整组清掉。
     空行不清 —— 空行隔开的缩进段落仍属于同一个列表项（松散列表）。 */
  const contentCols = [];
  const resetList = () => { levelOf.reset(); contentCols.length = 0; };
  const setLiCol = (lvl, col) => { contentCols[lvl] = col; contentCols.length = lvl + 1; };
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = line.match(RE_FENCE);
    if (fence) {
      const marker = fence[1][0];
      const lang = fence[2] || '';
      const body = [];
      i++;
      while (i < lines.length && !(new RegExp(`^\\s*${marker}{3,}\\s*$`)).test(lines[i])) body.push(lines[i++]);
      i++;
      resetList();
      frag.appendChild(mkCode(body.join('\n'), lang));
      continue;
    }

    // 块级公式 $$ … $$：吃成**一个块**。拆成三个普通段落的话，
    // 在富文本里过一遍再存盘，$$ 和公式之间就会多出空行。
    if (/^\s*\$\$/.test(line)) {
      resetList();
      const rest = line.replace(/^\s*\$\$/, '');
      const same = rest.match(/^([\s\S]*?)\$\$\s*$/);
      if (same) {
        frag.appendChild(mkMath(same[1], true));
        i++;
        continue;
      }
      const buf = [rest];
      i++;
      while (i < lines.length) {
        const m = lines[i].match(/^([\s\S]*?)\$\$\s*$/);
        if (m) { buf.push(m[1]); i++; break; }
        buf.push(lines[i]);
        i++;
      }
      frag.appendChild(mkMath(buf.join('\n').trim()));
      continue;
    }

    // 空行：只作块间分隔，不生成空段落。
    // 原来每个空行都造一个空段落块，于是标题和分割线之间凭空多一行，
    // 在那一行按退格又会并进上面的标题（光标留在标题里，越删越乱）。
    // 现在只有「连着的第二个及以后」的空行才合成一个空段落——那是用户真按了两次回车。
    if (/^\s*$/.test(line)) {
      /* 空行只跳过，不立刻清列表上下文：下一行如果是缩进的续段或子项，
         仍属于这个列表（松散列表）；真遇到别的块时那个分支自己 resetList() */
      let n = 0;
      while (i < lines.length && /^\s*$/.test(lines[i])) { n++; i++; }
      for (let k = 1; k < n && frag.childNodes.length; k++) frag.appendChild(mkPara(''));
      continue;
    }

    // 分割线
    if (RE_HR.test(line)) {
      resetList();
      frag.appendChild(mkHr());
      i++;
      continue;
    }

    // 标题
    const h = line.match(RE_HEADING);
    if (h) {
      resetList();
      /* 块尾 `{.center}` 先摘掉再建块：它是块的属性，不是标题文字的一部分
         （留着的话大纲、锚点、目录里都会带着这串东西） */
      const ba = splitBlockAlign(h[2]);
      /* 空标题（`## ` 后面什么都没有）在**解析**阶段就造段落。这是空标题唯一的
         降级入口 —— 击键路径不许降（删光标题文字类型要保住，见 normalize 与
         handleBackspace）。原先是载入后全量 normalize 统一扫一遍，跳过全量扫描
         后这职责挪到 parse：构造出的 DOM 必须是规范的，才敢跳过扫描。 */
      frag.appendChild(ba.text.trim() === '' ? mkPara('', ba.align) : mkHeading(h[1].length, ba.text, ba.align));
      i++;
      continue;
    }

    // 表格：本行含 |，下一行是分隔行
    if (line.includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && RE_TABLE_SEP.test(lines[i + 1])) {
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map(parseAlign);
      const rows = [];
      let j = i + 2;
      while (j < lines.length && lines[j].includes('|') && !/^\s*$/.test(lines[j])) {
        rows.push(splitRow(lines[j]));
        j++;
      }
      resetList();
      frag.appendChild(mkTableFromData(head, aligns, rows));
      i = j;
      continue;
    }

    // 引用（支持 > > 嵌套）；首行 [!info] 标记升级为提示块
    const q = line.match(RE_QUOTE);
    if (q) {
      const level = Math.min(MAX_INDENT, q[1].replace(/\s/g, '').length - 1);
      let rest = q[2];
      let callout = '';
      let coTitle = '';
      const cm = rest.match(RE_CALLOUT);
      if (cm) {
        callout = normalizeCallout(cm[1]);
        coTitle = cm[2].trim();
        rest = '';
      }
      resetList();
      const qb = mkQuote(rest, Math.max(0, level), callout, coTitle);
      // 空行断组：上一块是引用、但紧邻的上一行不是引用行 → 这是新的独立引用，
      // 打 bqStart。没有它，两条独立引用在 DOM 里和一条引用的续行无法区分，
      // 视觉上连成一框，存盘还会并成一段
      const lastEl = frag.lastElementChild;
      if (lastEl && lastEl.dataset && lastEl.dataset.type === 'bq'
        && !(i > 0 && RE_QUOTE.test(lines[i - 1]))) qb.dataset.bqStart = '1';
      frag.appendChild(qb);
      i++;
      continue;
    }

    // 任务列表
    const task = line.match(RE_TASK);
    if (task) {
      const col = leadingCols(task[1]);
      const lvl = levelOf(col);
      setLiCol(lvl, col + (task[0].length - task[1].length - task[3].length));
      frag.appendChild(mkLi('task', task[3], lvl, task[2].toLowerCase() === 'x'));
      i++;
      continue;
    }

    // 无序列表
    const ul = line.match(RE_UL);
    if (ul) {
      const col = leadingCols(ul[1]);
      const lvl = levelOf(col);
      setLiCol(lvl, col + (ul[0].length - ul[1].length - ul[2].length));
      frag.appendChild(mkLi('ul', ul[2], lvl));
      i++;
      continue;
    }

    // 有序列表
    const ol = line.match(RE_OL);
    if (ol) {
      const col = leadingCols(ol[1]);
      const lvl = levelOf(col);
      setLiCol(lvl, col + (ol[0].length - ol[1].length - ol[3].length));
      /* 起点只认序列首项：md 里 `3.` 开头要能从 3 开始，而第 2、3 项写着的
         2、3 只是行号。把它们都记成起点，搬一次块就整组错号（见 mkLi 注释） */
      let prevEl = frag.lastElementChild;
      /* 隔着子内容块（lc）的下一项仍是同一序列的续项，不是新起点 */
      while (prevEl && prevEl.dataset && prevEl.dataset.type === 'lc') prevEl = prevEl.previousElementSibling;
      const seqHead = !(prevEl && prevEl.dataset && prevEl.dataset.type === 'li'
        && prevEl.dataset.list === 'ol' && (+prevEl.dataset.indent || 0) === lvl);
      frag.appendChild(mkLi('ol', ol[3], lvl, false,
        seqHead ? (parseInt(ol[2], 10) || 1) : 1));
      i++;
      continue;
    }

    // 普通段落（先看是不是列表项的子内容段落：缩进到进行中某一项的正文列）
    if (contentCols.length) {
      const col = leadingCols(line.match(/^\s*/)[0]);
      let owner = -1;
      for (let k = contentCols.length - 1; k >= 0; k--) {
        if (contentCols[k] != null && col >= contentCols[k]) { owner = k; break; }
      }
      if (owner >= 0) {
        frag.appendChild(mkLc(line.trim(), owner));
        i++;
        continue;
      }
    }
    resetList();
    const baP = splitBlockAlign(line.replace(/\s+$/, ''));
    frag.appendChild(mkPara(baP.text, baP.align));
    i++;
  }

  if (!frag.firstElementChild) frag.appendChild(mkPara(''));

  // 提示块的续行：callout 头行后面连着的普通引用行 = 同一个框的正文。
  // 打上 coFollow 标记（纯视觉染色），序列化只认 data-callout，不会写重 [!x]
  const kids = [...frag.children];
  for (let k = 0; k < kids.length; k++) {
    const el = kids[k];
    if (!el.dataset || el.dataset.type !== 'bq' || !el.dataset.callout) continue;
    for (let m = k + 1; m < kids.length; m++) {
      const s = kids[m];
      if (!s.dataset || s.dataset.type !== 'bq' || s.dataset.callout) break;
      if (s.dataset.bqStart) break;   // 空行断出的独立引用自成一框，不继承上面的提示块色
      s.dataset.coFollow = el.dataset.callout;
    }
  }
  return frag;
}

/* ============================================================
 * 块 -> Markdown
 * ============================================================ */

function tableToMarkdown(block) {
  const table = block.querySelector('table');
  if (!table) return [];
  const rows = [...table.querySelectorAll('tr')];
  const cols = rows.length ? rows[0].children.length : 0;
  const aligns = (table.dataset.aligns || '').split(',').slice(0, cols);
  /* 空单元格里的 <br> 是光标占位，不是内容 —— 只有格子里真有文字才写 <br> */
  const cellText = (c) => {
    const hasText = (c.textContent || '').replace(/[\u200b\s]/g, '') !== '';
    return (hasText ? inlineToMd(c, '<br>') : '').replace(/\|/g, '\\|');
  };
  const line = (cells) => '| ' + cells.join(' | ') + ' |';

  const out = [];
  out.push(line([...rows[0].children].map(cellText)));
  out.push('| ' + Array.from({ length: cols }, (_, i) => {
    const a = aligns[i] || '';
    if (a === 'center') return ':---:';
    if (a === 'right') return '---:';
    if (a === 'left') return ':---';
    return '---';
  }).join(' | ') + ' |');
  for (const r of rows.slice(1)) out.push(line([...r.children].map(cellText)));
  return out;
}

/* 代码块里的文本：<br> 还原成换行（textContent 会丢掉 <br>）。
   真正的实现搬到 codehilite.js —— 高亮分词要按「同一份文本」算偏移，
   两处各写一遍迟早漂移。这里留个别名，调用点不用改。 */
const codeToText = codeText;

/* 写剪贴板统一走 clipboard.js（离屏 textarea + execCommand('copy')）。
   以前这里有一份同样的实现，另一处在标签右键；两份迟早漂移，而且标签右键那份
   用的是 WebView2 里会抛错的 navigator.clipboard.writeText。 */

/**
 * 换块类型时要搬的那段文字 —— 取 **Markdown 源**，不是 textContent。
 * 用 textContent 会把 `**加粗**` 退成纯字、把 `[链接](url)` 退成标题，
 * 换一次类型等于把行内格式悄悄削掉一层。
 * 代码块与公式里的换行由 <br> 表示，交给 codeToText 还原成 \n。
 */
function blockMarkdownText(el) {
  const type = el.dataset.type || 'p';
  if (type === 'code') return codeToText(el.querySelector('.w-code') || el);
  if (type === 'math') return codeToText(el.querySelector('.w-tex') || el);
  const body = inlineToMd(el.querySelector('.w-text') || el);
  /* 提示块的标题存在 data-callout-title 里、不在正文，换类型时得一起搬走，
     否则「> [!info] 我的标题」转成代码块会变成一个空块 —— 用户写的字就没了 */
  const title = type === 'bq' ? el.dataset.calloutTitle || '' : '';
  if (!title) return body;
  return body ? title + '\n' + body : title;
}

/**
 * 单个块的「原始序列化」：只依赖块自身（文本 + data-*），不含列表标记/缩进
 * 列宽（那要跟着前文走）、也不含块间空行（那要看邻居类型）。
 * 这两样在 assemble 阶段现算 —— 所以缓存可以放心按块失效。
 */
function rawBlock(el) {
  const type = el.dataset.type || 'p';

  if (type === 'hr') return { type, lines: ['---'] };
  if (type === 'table') return { type, lines: tableToMarkdown(el) };

  if (type === 'code') {
    const text = codeToText(el.querySelector('.w-code') || el);
    return { type, lines: ['```' + (el.dataset.lang || ''), text, '```'] };
  }

  if (type === 'math') {
    // $$ 由这里补回去：块里只存裸 TeX，粘贴/编辑都不会把定界符弄丢
    const text = codeToText(el.querySelector('.w-tex') || el);
    if (el.dataset.mathInline === '1' && !text.includes('\n')) {
      return { type, lines: ['$$' + text + '$$'] };
    }
    return { type, lines: ['$$', text, '$$'] };
  }

  const t = el.querySelector('.w-text') || el;
  const text = inlineToMd(t);
  /* 块级对齐写成行尾属性：只有段落和标题吃得到（列表 / 引用 / 表格各有自己的
     结构，对齐在那里没有对应物，硬塞会让序列化的前缀和标记打架） */
  const alignSfx = el.dataset.align ? ` {.${el.dataset.align}}` : '';

  if (/^h[1-6]$/.test(type)) {
    return { type, lines: ['#'.repeat(+type[1]) + ' ' + text + alignSfx] };
  }
  if (type === 'li') {
    // 标记与缩进列宽依赖前文（cols），组装时再拼
    return { type, text };
  }
  if (type === 'lc') {
    // 子内容段落：缩进同样依赖前文（所属 li 的正文列），组装时再拼
    return { type, text };
  }
  if (type === 'bq') {
    const depth = (+el.dataset.indent || 0) + 1;
    const prefix = '> '.repeat(depth);
    const co = el.dataset.callout || '';
    if (co) {
      // 标记行 + 正文行：> [!info] 标题 / > 正文
      const title = el.dataset.calloutTitle || '';
      const lines = [prefix + `[!${co}]` + (title ? ` ${title}` : '')];
      if (text.trim()) lines.push(prefix + text);
      return { type, lines, co: true };
    }
    return { type, lines: [prefix + text], bqStart: !!el.dataset.bqStart };
  }
  return { type, lines: [text + alignSfx] };
}

/**
 * 块的序列化指纹：覆盖序列化会读取的全部输入。
 * - dataset：type/indent/num/list/checked/start/lang/callout/calloutTitle/
 *   bqStart/mathInline —— 前缀、标记全从这里来（aligns 在内层 table 上，单取）
 * - 正文文字
 * - **行内标签的顺序**（图片地址 / alt / 尺寸、链接 href 随身带着）
 * 组装时逐块校验，不符就重算该块 —— 这是增量缓存的唯一正确性依据。
 *
 * ⛔ 别只数标签个数（1.2.18 之前就是这么写的，撞了）：`用 <code>npm i</code> 装`
 * 与 `<code>用 npm i 装</code>` 的 textContent 和 CODE 计数**完全一样**，
 * 签名撞了缓存就当它没改 —— 用户点了行内码按钮，DOM 明明变了，存盘还是
 * 旧的那份，看起来「点了没反应」。同理，改图片尺寸、改链接地址而文字不变，
 * 也必须能区分，所以属性要进签名。
 *
 * 成本：纯文本块（段落 / 标题的常态，万块级文档里占绝大多数）走 childNodes
 * 快路径；只有含行内标签的块才走一趟树 —— 与原来一次 querySelectorAll 同量级。
 */
function blockSig(el) {
  const ds = el.dataset;
  let s = (ds.type || '') + '|' + (ds.indent || '') + '|' + (ds.num || '') + '|'
    + (ds.list || '') + '|' + (ds.checked || '') + '|' + (ds.start || '') + '|'
    + (ds.lang || '') + '|' + (ds.callout || '') + '|' + (ds.calloutTitle || '') + '|'
    + (ds.bqStart || '') + '|' + (ds.mathInline || '') + '|' + (ds.align || '');
  if (ds.type === 'table') {
    const table = el.querySelector('table');
    s += '|al' + (table ? table.dataset.aligns || '' : '');
  }
  const t = el.querySelector('.w-text') || el;
  if (t !== el) s += '|wt' + t.childNodes.length;
  // 快路径：正文里只有纯文本节点 → 不存在任何行内标签/图片，直接出签名
  let simple = true;
  for (const n of t.childNodes) { if (n.nodeType !== 3) { simple = false; break; } }
  if (simple) return s + '\u0001' + el.textContent;

  /* 慢路径：文字与标签按顺序编进同一个串。分隔符用控制字符，
     正文里不会出现，不会和文字本身混淆。 */
  let struct = '';
  const walk = (n) => {
    const kids = n.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const c = kids[i];
      if (c.nodeType === 3) { struct += c.nodeValue; continue; }
      if (c.nodeType !== 1) continue;
      struct += '\u0002' + c.tagName;
      if (c.tagName === 'IMG') {
        struct += '#' + (c.getAttribute('data-src') || '') + '#' + (c.getAttribute('alt') || '')
          + '@' + (c.getAttribute('width') || '') + 'x' + (c.getAttribute('height') || '')
          + '!' + (c.getAttribute('data-align') || '');
      } else if (c.tagName === 'A') {
        struct += '#' + (c.getAttribute('href') || '');
      } else if (c.tagName === 'SPAN') {
        /* 颜色 / 字号变了而文字没变，也必须能区分 —— 否则点了色板，
           DOM 变了、签名没变，存盘还是旧的那份（1.2.18 撞过的那个坑） */
        struct += '#' + (c.getAttribute('style') || '');
      }
      walk(c);
      struct += '\u0003';
    }
  };
  walk(t);
  return s + '\u0001' + struct;
}

/**
 * 编辑视图 DOM -> Markdown。
 *
 * cache（WeakMap，块 -> { sig, ...raw }）是编辑器的增量通道：组装时逐块
 * 校验签名，只有变过的块重新序列化。不传 cache 就全量现算 —— 行为与
 * 逐块现算完全一致，只是省掉重复劳动。
 *
 * 组装（块间空行、列表缩进列宽、首尾空行修剪）永远全量现算：
 * 这些依赖邻居与上下文，成本只是逐块读类型，量级远小于序列化本身。
 */
export function blocksToMarkdown(root, cache = null) {
  const chunks = [];
  // 列表缩进按 CommonMark 的「列」算：子项要缩进到父项正文所在的列
  // （"- " 占 2 列、"1. " 占 3 列、" - [ ] " 占 6 列），这样交给任何渲染器都不会散架
  const cols = [];

  for (const el of root.children) {
    const sig = blockSig(el);
    let entry = cache ? cache.get(el) : null;
    if (!entry || entry.sig !== sig) {
      entry = rawBlock(el);
      entry.sig = sig;
      if (cache) cache.set(el, entry);
    }
    const c = entry;
    const type = c.type;

    if (type === 'li') {
      const kind = el.dataset.list || 'ul';
      const lvl = Math.min(+el.dataset.indent || 0, MAX_INDENT);
      cols.length = lvl + 1;
      const base = lvl === 0 ? 0 : (cols[lvl - 1] ?? lvl * 2);
      const marker = kind === 'ol'
        ? `${el.dataset.num || 1}. `
        : kind === 'task'
          ? `- [${el.dataset.checked === '1' ? 'x' : ' '}] `
          : '- ';
      chunks.push({ type, lines: [' '.repeat(base) + marker + c.text] });
      cols[lvl] = base + marker.length;
    } else if (type === 'lc') {
      /* 列表项的子内容段落：缩进到所属列表项的正文列（cols[lvl]）。
         与前后块之间按普通段落补空行（tight 只认 li-li / bq 续行）——
          空行隔开的才是独立段落，否则外部渲染器会把它并进上一项的同一段 */
      const lvl = Math.min(+el.dataset.indent || 0, MAX_INDENT);
      const base = cols[lvl] ?? ((lvl + 1) * 2);
      /* 空子内容块写空行（和空段落一致），别留一行缩进空格 */
      const text = c.text && c.text.trim() !== '' ? ' '.repeat(base) + c.text : '';
      chunks.push({ type, lines: [text] });
      cols.length = Math.min(cols.length, lvl + 1);
    } else {
      chunks.push(c);
      cols.length = 0;
    }
  }

  // 块之间要不要空行：列表项之间、连续引用之间必须紧凑（空行会变成 loose list、
  // 或者把一段引用拆成两段），其余块之间补一个空行 —— Markdown 靠它断块。
  // 例外：引用后面跟的是**提示块**时必须断开 —— 不然两个 [!xx] 标记会进同一段
  // 引用，预览里第二个标记变成普通文字，往返一次就丢了类型；
  // 带 bqStart 的引用是空行断出来的独立条目，也要断开
  const tight = (a, c) => ((a === 'li' || a === 'lc') && (c.type === 'li' || c.type === 'lc'))
    || (a === 'bq' && c.type === 'bq' && !c.co && !c.bqStart);
  const lines = [];
  let prev = null;
  for (const c of chunks) {
    // 空段落本身就是一行空行，别再额外补一行（否则两个空行越攒越多）
    const isBlankBlock = c.lines.length === 1 && c.lines[0] === '';
    if (lines.length && prev && !tight(prev, c) && !isBlankBlock) lines.push('');
    lines.push(...c.lines);
    prev = c.type;
  }
  // 首尾空行在 Markdown 里没有意义，顺手去掉（编辑器里仍可留空段落当落脚点）。
  // 开头那个空段落尤其要清掉：把标题文字删光后它会留在最前面，存盘就多出两行空行。
  while (lines.length && lines[0].trim() === '') lines.shift();
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  return lines.join('\n');
}

/* ============================================================
 * 大文档：块记录（模型）+ 视口渲染
 *
 * 10MB 级文档一次建 7.8 万个 DOM 块，代价并不在插入（bulk 148ms），而在
 * 「parse 时逐块 createElement + innerHTML」和「整树样式结算」。所以大文档
 * 不再整篇进 DOM：先扫成轻量记录（只存原文切片），DOM 里永远只保留视口
 * 附近几十个块，滚动时窗口搬家、用 padding 顶出剩余高度。
 *
 * 记录里的 md 就是**原文切片**，不重写用户的文件：载入 → 序列化往返
 * 天然逐字节一致，省掉整篇重新拼装的时间。
 * ============================================================ */

/** 块的估计高度（未实测时用）。只影响滚动条长度与跳转定位，
 *  真正渲染过之后会被实测值替代。 */
function estimateH(r) {
  const nl = r.nl || 0;
  if (r.type === 'code') return 22 * (nl + 1) + 44;
  if (r.type === 'table') return 34 * (nl + 1);
  if (r.type === 'hr') return 30;
  if (r.type === 'math') return 24 * (nl + 1) + 16;
  const len = r.type === 'li' ? ((r.li && r.li.text) || '').length
    : r.type === 'lc' ? ((r.lc && r.lc.text) || '').length
      : (r.md ? r.md.length : 0);
  const wraps = Math.max(1, Math.ceil(len / 44));
  return wraps * 26 + 12;
}

/** 围栏收尾行：同字符、≥3 个、整行只有它 */
const isFenceClose = (l, ch) => {
  const t = l.trim();
  if (!t || t.charCodeAt(0) !== ch.charCodeAt(0)) return false;
  for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) !== ch.charCodeAt(0)) return false;
  return t.length >= 3;
};

/**
 * Markdown -> 块记录数组（不建 DOM）。
 * 扫描顺序与 parseMarkdown 完全一致：围栏 → $$ → hr → 标题 → 表格 → 引用
 * → 任务/无序/有序 → 段落；空行只累计成块间隔。
 * 每行先做一次首字符判定再进正则 —— 18 万行 × 8 条正则的级联是载入期
 * 最贵的一笔开销，绝大多数行一条都不该跑。
 */
function parseRecords(md) {
  const src = String(md).replace(/\r\n?/g, '\n');
  const lines = src.split('\n');
  const recs = [];
  const levelOf = makeLevelTracker();
  /* 进行中的列表项正文列（与 parseMarkdown / blocksToMarkdown 同一口径） */
  const contentCols = [];
  const setLiCol = (lvl, col) => { contentCols[lvl] = col; contentCols.length = lvl + 1; };
  let i = 0;
  let gap = 0;                      // 距上一块的空行数

  const push = (rec, lineNo) => {
    if (recs.length) recs[recs.length - 1].gap = gap;
    gap = 0;
    rec.line = lineNo;
    rec.nl = 0;
    if (rec.type !== 'li' && rec.type !== 'lc') { levelOf.reset(); contentCols.length = 0; }
    recs.push(rec);
  };

  while (i < lines.length) {
    const raw = lines[i];
    /* 空行：只记账。行首空白用码点判断，省掉一次 trim() 分配 */
    let k = 0;
    const len = raw.length;
    while (k < len) { const ch = raw.charCodeAt(k); if (ch !== 32 && ch !== 9) break; k++; }
    if (k === len) { gap++; i++; continue; }

    const c = raw.charCodeAt(k);
    const lineNo = i;

    /* ``` / ~~~ 围栏代码块 */
    if (c === 96 || c === 126) {
      const f = raw.match(RE_FENCE);
      if (f) {
        const from = i;
        const marker = f[1][0];
        i++;
        while (i < lines.length && !isFenceClose(lines[i], marker)) i++;
        if (i < lines.length) i++;
        const rec = { type: 'code', md: lines.slice(from, i).join('\n'), lang: f[2] || '' };
        rec.nl = i - from - 1;
        push(rec, lineNo);
        continue;
      }
    }

    /* $$ 块级公式：吃成一个块，和 parseMarkdown 一致 */
    if (c === 36 && raw.startsWith('$$', k)) {
      const from = i;
      const rest = raw.slice(k + 2);
      if (/^([\s\S]*?)\$\$\s*$/.test(rest)) {
        i++;
      } else {
        i++;
        while (i < lines.length) {
          if (/^([\s\S]*?)\$\$\s*$/.test(lines[i])) { i++; break; }
          i++;
        }
      }
      const rec = { type: 'math', md: lines.slice(from, i).join('\n') };
      rec.nl = i - from - 1;
      push(rec, lineNo);
      continue;
    }

    /* 分割线（必须先于列表判定：`---` 也是主题目里最容易被误判的一行） */
    if ((c === 45 || c === 42 || c === 95) && RE_HR.test(raw)) {
      push({ type: 'hr', md: raw.replace(/\s+$/, '') }, lineNo);
      i++;
      continue;
    }

    /* 标题 */
    if (c === 35) {
      const h = raw.match(RE_HEADING);
      if (h) {
        /* 空标题原地降级为正文（与 parseMarkdown 同规则） */
        const empty = h[2].trim() === '';
        push({ type: empty ? 'p' : 'h' + h[1].length, md: empty ? '' : raw.replace(/\s+$/, '') }, lineNo);
        i++;
        continue;
      }
    }

    /* 表格：本行含 |，下一行是分隔行 */
    if (raw.indexOf('|') >= 0 && i + 1 < lines.length && lines[i + 1].indexOf('-') >= 0
      && RE_TABLE_SEP.test(lines[i + 1])) {
      const from = i;
      let j = i + 2;
      while (j < lines.length && lines[j].indexOf('|') >= 0 && !/^\s*$/.test(lines[j])) j++;
      i = j;
      const rec = { type: 'table', md: lines.slice(from, i).join('\n') };
      rec.nl = i - from - 1;
      push(rec, lineNo);
      continue;
    }

    /* 引用 / 提示块 */
    if (c === 62) {
      const q = raw.match(RE_QUOTE);
      if (q) {
        const level = Math.min(MAX_INDENT, q[1].replace(/\s/g, '').length - 1);
        const rest = q[2];
        const cm = rest.match(RE_CALLOUT);
        const rec = { type: 'bq', md: raw.replace(/\s+$/, ''), indent: Math.max(0, level) };
        if (cm) {
          rec.callout = normalizeCallout(cm[1]);
          rec.calloutTitle = cm[2].trim();
        }
        /* 空行断组的独立引用才打 bqStart —— 判据与 parseMarkdown 相同 */
        const prev = recs[recs.length - 1];
        if (prev && prev.type === 'bq' && !(i > 0 && RE_QUOTE.test(lines[i - 1]))) rec.bqStart = 1;
        push(rec, lineNo);
        i++;
        continue;
      }
    }

    /* 任务列表 / 无序 / 有序 */
    if (c === 45 || c === 42 || c === 43 || (c >= 48 && c <= 57)) {
      const task = raw.match(RE_TASK);
      if (task) {
        const col = leadingCols(task[1]);
        const indent = levelOf(col);
        setLiCol(indent, col + (task[0].length - task[1].length - task[3].length));
        push({
          type: 'li', md: raw.replace(/\s+$/, ''),
          li: { kind: 'task', indent, checked: task[2].toLowerCase() === 'x', text: task[3], num: 1 },
        }, lineNo);
        i++;
        continue;
      }
      const ul = raw.match(RE_UL);
      if (ul) {
        const col = leadingCols(ul[1]);
        const indent = levelOf(col);
        setLiCol(indent, col + (ul[0].length - ul[1].length - ul[2].length));
        push({
          type: 'li', md: raw.replace(/\s+$/, ''),
          li: { kind: 'ul', indent, text: ul[2], num: 1 },
        }, lineNo);
        i++;
        continue;
      }
      const ol = raw.match(RE_OL);
      if (ol) {
        const col = leadingCols(ol[1]);
        const indent = levelOf(col);
        setLiCol(indent, col + (ol[0].length - ol[1].length - ol[3].length));
        const num = parseInt(ol[2], 10) || 1;
        /* 起点只认序列首项（见 mkLi 的注释）：续项的 num 只是行号，
           记成 start 会让「搬块 / 删首项」之后整组从 2 开始 */
        let pi = recs.length - 1;
        while (pi >= 0 && recs[pi].type === 'lc') pi--;
        const pv = pi >= 0 ? recs[pi] : null;
        const seqHead = !(pv && pv.type === 'li' && pv.li && pv.li.kind === 'ol'
          && (pv.li.indent || 0) === indent);
        const li = { kind: 'ol', indent, text: ol[3], num };
        if (seqHead && num !== 1) li.start = num;
        push({ type: 'li', md: raw.replace(/\s+$/, ''), li }, lineNo);
        i++;
        continue;
      }
    }

    /* 列表项的子内容段落：缩进到进行中某一项的正文列（与 parseMarkdown 同规则）。
       空行不会清掉 contentCols，所以松散列表里空行之后的缩进段落也认 */
    if (contentCols.length) {
      const col = leadingCols(raw.slice(0, k));
      let owner = -1;
      for (let lv = contentCols.length - 1; lv >= 0; lv--) {
        if (contentCols[lv] != null && col >= contentCols[lv]) { owner = lv; break; }
      }
      if (owner >= 0) {
        const text = raw.slice(k).replace(/\s+$/, '');
        push({ type: 'lc', md: raw.replace(/\s+$/, ''), lc: { indent: owner, text } }, lineNo);
        i++;
        continue;
      }
    }

    /* 普通段落：一行一块 */
    push({ type: 'p', md: raw.replace(/\s+$/, '') }, lineNo);
    i++;
  }

  if (!recs.length) recs.push({ type: 'p', md: '', gap: 0, line: 0, nl: 0 });
  /* 提示块续行：callout 头行后面紧跟的普通引用行属于同一个框（纯视觉染色）。
     规则与 parseMarkdown 尾部那段一致：遇非引用块或下一个 callout 就断。 */
  let co = '';
  for (const r of recs) {
    if (r.type !== 'bq') { co = ''; continue; }
    if (r.callout) { co = r.callout; continue; }
    if (r.bqStart) { co = ''; continue; }   // 空行断出的独立引用不继承提示块色
    if (co) r.coFollow = co;
  }
  return recs;
}

/** 记录数组 -> Markdown（列表缩进列宽与前文相关，逐块推进） */
function recordsToMd(recs) {
  const out = [];
  const cols = [];
  for (const r of recs) {
    if (r.type === 'li' && r.li) {
      const lvl = Math.min(r.li.indent || 0, MAX_INDENT);
      cols.length = lvl + 1;
      const base = lvl === 0 ? 0 : (cols[lvl - 1] ?? lvl * 2);
      const marker = r.li.kind === 'ol'
        ? `${r.li.num || 1}. `
        : r.li.kind === 'task'
          ? `- [${r.li.checked ? 'x' : ' '}] `
          : '- ';
      out.push(' '.repeat(base) + marker + r.li.text);
      cols[lvl] = base + marker.length;
    } else if (r.type === 'lc' && r.lc) {
      /* 列表项子内容段落：缩进到所属列表项的正文列 */
      const lvl = Math.min(r.lc.indent || 0, MAX_INDENT);
      const base = cols[lvl] ?? ((lvl + 1) * 2);
      const text = r.lc.text || '';
      out.push(text.trim() ? ' '.repeat(base) + text : '');
      cols.length = Math.min(cols.length, lvl + 1);
    } else {
      out.push(r.md || '');
      cols.length = 0;
    }
    for (let g = 0; g < (r.gap || 0); g++) out.push('');
  }
  return out.join('\n');
}

/** 记录数组 → markdown 原文（trail：原文结尾有没有换行，见 _render 的说明） */
function serializeRecs(recs, trail) {
  let md = recordsToMd(recs);
  if (trail && md && !md.endsWith('\n')) md += '\n';
  return md;
}

/** 相邻两块之间要不要空行（同列表项、同组引用不空） */
const sameLi = (a, b) => a === b || (!!a && !!b && a.kind === b.kind
  && a.indent === b.indent && a.num === b.num && a.start === b.start
  && a.checked === b.checked && a.text === b.text);
const sameLc = (a, b) => a === b || (!!a && !!b && a.indent === b.indent && a.text === b.text);
/** 两条记录的逻辑内容是否相同（高度缓存 h、DOM 引用不参与） */
const sameRec = (a, b) => a.md === b.md && a.type === b.type && a.nl === b.nl
  && a.gap === b.gap && a.callout === b.callout
  && a.bqStart === b.bqStart && a.coFollow === b.coFollow && sameLi(a.li, b.li)
  && sameLc(a.lc, b.lc);

const gapBetween = (a, b) => (((a.type === 'li' || a.type === 'lc') && (b.type === 'li' || b.type === 'lc'))
  || (a.type === 'bq' && b.type === 'bq' && !b.callout && !b.bqStart)) ? 0 : 1;

/** 列表项的 md 切片（物化时喂给 parseMarkdown；缩进按层级写足） */
const liMd = (li) => ' '.repeat(Math.max(0, Math.min(li.indent || 0, MAX_INDENT)) * 2)
  + (li.kind === 'ol' ? `${li.num || 1}. ` : li.kind === 'task' ? `- [${li.checked ? 'x' : ' '}] ` : '- ')
  + (li.text || '');

/** 子内容段落的 md 切片（只用于记录的 md 缓存；物化直接走 mkLc） */
const lcMd = (lc) => ' '.repeat(Math.max(0, Math.min(lc.indent || 0, MAX_INDENT)) * 2 + 2)
  + (lc.text || '');

/* ============================================================
 * DOM / 光标工具
 * ============================================================ */

const textEl = (block) => block.querySelector('.w-text') || block;

/**
 * 元素内第一个 / 最后一个文本节点。
 * 选区的边界要落在**文本节点**上，不能落在元素上：元素边界（`(el, 0)`）看起来
 * 是同一个位置，但 Chromium 在「已选中一个内联元素」之后再执行全选会把选区
 * 整块吃掉（见 handleKey 里 Ctrl+A 的实测记录）。
 */
function firstTextNode(el) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  return w.nextNode();
}

function lastTextNode(el) {
  const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let last = null;
  let n;
  while ((n = w.nextNode())) last = n;
  return last;
}


function placeCaret(node, offset = 0) {
  const sel = window.getSelection();
  const r = document.createRange();
  try { r.setStart(node, offset); } catch { r.selectNodeContents(node); }
  r.collapse(true);
  sel.removeAllRanges();
  sel.addRange(r);
}

function offsetIn(el) {
  const sel = window.getSelection();
  if (!sel.rangeCount) return 0;
  const r = sel.getRangeAt(0);
  if (!el.contains(r.endContainer)) return 0;
  const pre = document.createRange();
  pre.selectNodeContents(el);
  pre.setEnd(r.endContainer, r.endOffset);
  return pre.toString().length;
}

/**
 * 字符偏移 → (文本节点, 节点内偏移)。`setCaretOffset` 和「按视觉 x 落到某一行」
 * 都要这个换算，只许有一份实现：两处各写一份 walker，迟早有一处漏掉零宽空格
 * 或 `<br>` 占位，光标就偏一个字符。返回 null 表示宿主里一个文本节点都没有。
 */
function caretPoint(el, offset) {
  let left = Math.max(0, offset);
  const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  let last = null;
  while (node) {
    const len = node.nodeValue.length;
    if (left <= len) return { node, offset: left };
    left -= len;
    last = node;
    node = walker.nextNode();
  }
  return last ? { node: last, offset: last.nodeValue.length } : null;
}

function setCaretOffset(el, offset) {
  const p = caretPoint(el, offset);
  if (p) { placeCaret(p.node, p.offset); return; }
  const r = document.createRange();
  r.selectNodeContents(el);
  r.collapse(false);
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

const isEmptyText = (el) => el.textContent.replace(/\u200b/g, '').trim() === '';

function ensurePlaceholder(el) {
  if (isEmptyText(el) && !el.querySelector('img')) el.innerHTML = '<br>';
}

/**
 * 一段文字里有没有**写得出来的字符**。
 * 空白、零宽空格垫片、BOM 都不算：它们在 DOM 里占着一个节点，
 * 但撑不出一个能点的落点，用户看不见也站不上去。
 */
const hasVisibleText = (s) => String(s).replace(/[\s\u200b]/g, '') !== '';

/**
 * `node` 之后、同一个父节点里还有没有**能写字的内容**。
 *
 * 三种东西不算内容，它们正是「按 → 看起来没反应」的来源：
 *   · 空白文本（markdown 原文里的尾随空格）；
 *   · 零宽空格垫片（我们自己插的落脚点，序列化时剥掉）；
 *   · `<br>`（Chromium 在块尾补的占位、`Shift+Enter` 的软换行）。
 * `<br>` 后面若还有文字，遍历会继续看到那个文本节点 → 仍算有内容，
 * 光标该落到下一行，交给浏览器。
 *
 * 其余元素兄弟（链接、图片、加粗壳……）一律算内容：那些位置浏览器
 * 自己有走法，不归我们接管。
 */
function hasWritableAfter(node) {
  for (let n = node.nextSibling; n; n = n.nextSibling) {
    if (n.nodeType === 3) {
      if (hasVisibleText(n.nodeValue)) return true;
      continue;
    }
    if (n.nodeType === 1 && n.tagName === 'BR') continue;
    return true;
  }
  return false;
}

/**
 * 片段里**不在 `<code>` 之内**的文字。
 * 行内码的开关靠它判语义：码外一个正经字都没有 → 这次点击是「取消码」；
 * 夹着普通文字（哪怕只是码外的空格）→ 整段变码。
 * 只跳过 CODE 子树，别的行内壳（strong / a / mark）要照常下去收文本，
 * 否则「**粗** `码`」这种会被当成「码外没字」。
 */
function textOutsideCodes(root) {
  let s = '';
  const walk = (n) => {
    for (let i = 0; i < n.childNodes.length; i++) {
      const c = n.childNodes[i];
      if (c.nodeType === 3) { s += c.nodeValue; continue; }
      if (c.nodeType !== 1 || c.tagName === 'CODE') continue;
      walk(c);
    }
  };
  walk(root);
  return s;
}

/* ============================================================
 * 编辑器
 * ============================================================ */

export class WysiwygEditor {
  constructor(root, opts = {}) {
    this.root = root;
    this.onChange = opts.onChange || (() => {});
    /* 剪贴板里是图片时交给外层落盘（wysiwyg 不碰磁盘，也不认识 Tauri）。
       返回 Promise，完成后自己把图片插进来，所以这里只管转交。 */
    this.onPasteImage = opts.onPasteImage || null;
    /* 双击图片：交给外层弹灯箱放大看（内核不造浮层 DOM，只报告哪张图） */
    this.onImagePreview = opts.onImagePreview || null;
    /* 图片缩放手柄框：fixed 挂在 body 上的独立一层，跟着选中图片的矩形走 */
    this.imgBox = null;
    this.imgBoxImg = null;
    /* 「选中的图片」= 点击图片到点别处之间这段状态。imgBoxImg 只给浮层定位用，
       selImg 则让 currentImage() / 键盘删除都认它 —— 点图片时光标只是落在图后，
       单纯看 DOM 选区在右键或删除时会找不回这张图（2.2.17 用户报「点完右键丢选择、
       删除删错东西」）。二者同生共死（showImgBox / hideImgBox 一起设、一起清） */
    this.selImg = null;
    this.resizing = false;
    /* Ctrl/⌘ + 点击链接：打开它。不按修饰键时仍然是「把光标放进去好改文字」 */
    this.openLink = opts.openLink || null;
    this.silent = false;
    this.composing = false;
    // 新文档默认按「以换行结尾」存（POSIX 惯例），载入文件时再按实际内容修正
    this.trailingNewline = true;
    this.history = [];
    this.hIndex = -1;
    this.hLast = 0;
    this.hBytes = 0;
    this.hCoalesce = true;
    // 菜单/工具栏点击时焦点可能暂时离开编辑区，记住最后所在块以保持命令有目标
    this.lastBlock = null;
    this.lastCell = null;
    /* 「块选中」：把若干块当成一个操作单元（Notion 的 block selection）。
       和文字选区互斥、不进文档模型，整篇重渲染时一并作废。
       blockSel 是**锚块**（最先选中的那一块，单块命令都以它为准），
       blockSelSet 是全集（Shift 扩展出来的连续范围也在这里）。
       分割线没有光标位，从 1.2 起就是靠这套状态承载删除的；
       现在它同时服务「Shift+点手柄选一段 → 整组删除 / 移动 / 换类型」。 */
    this.blockSel = null;
    this.blockSelSet = new Set();
    this.onBlockSelect = opts.onBlockSelect || null;

    /* ---- 增量序列化 ----
       每次击键都要把整篇 DOM 写回 Markdown，大文档（万行级）下这是卡顿的
       最大来源。方案：块内容序列化按块缓存（WeakMap，块 -> { sig, ...raw }），
       sig 是序列化全部输入的廉价指纹（dataset + textContent + br/img 计数）。
       组装时逐块校验签名，不符就地重算 —— 正确性只依赖这个校验，
       不依赖任何事件回调（MutationObserver 在实测中会漏记录，不可信）。 */
    this.mdCache = new WeakMap();
    this.loading = false;     // 大文档分块插入期间为 true，输入一律不响应
    this.onProgress = opts.onProgress || null;
    this._flushTimer = 0;     // 输入路径的延迟序列化（见 queueFlush）
    /* 这块 DOM 归哪个标签。切标签后迟到的 flush 必须写回它自己的标签 ——
       只看 activeTab() 会把上一个文件的内容灌进刚打开的那个。 */
    this.ownerTabId = null;

    /* 「块后待插入」：带边界的块末尾按 → / ↓ 出块时，方向键**不改文档**，
       只把「这一块后面还缺一行」记在这里。等用户真的按回车或开始输入，
       才把那个空段落建出来（见 materializeGap）。一次性：任何光标移动、
       快捷键、失焦、重渲染都把它清掉，绝不残留到别的操作上。
       读写一律走 setGapAfter() / clearGapAfter()，好让那条「插入指示线」
       和状态同生共死 —— 以前是散落的赋值，漏一处线就会赖在屏幕上。 */
    this.gapAfter = null;
    this.gapHint = null;

    /* ---- 视口渲染（仅超大文档启用，见 _render 的分流） ----
       records 是块的唯一真相（每项存 md 原文切片），root.children 只是
       视口附近那一小段窗口。滚动时窗口搬家，剩余高度用 padding 顶出来。 */
    this.virtual = false;
    this.records = null;
    this.winStart = 0;
    this.winCount = 0;
    this.cum = null;          // 记录高度的前缀和（滚动定位用）
    this._cumDirty = true;    // 块高被实测修正/结构增删后置脏，见 _rebuildCum
    this.padTop = 0;
    this._vLock = false;      // 防止「调整 scrollTop → 再触发滚动」自激
    /* 视口模式下的「逻辑全选」：Ctrl+A 的语义是整篇文档，但 DOM 里只有窗口
       那几十块 —— 让浏览器原生全选就等于「只选了窗口」，随后打字会把窗口外的
       内容当成「未选中」删掉（实测 10MB 文档一次丢 47 块）。所以这里自己标记
       全文已选，编辑动作改由模型层整篇替换。 */
    this._selAll = false;

    /* 拖选期间（按下左键到松开）窗口只许变长、不许搬家：搬家会 replaceChildren
       掉锚点所在的节点，浏览器随即丢掉整个选区 —— 跨屏拖选等于白拖。 */
    this._drag = false;
    root.addEventListener('pointerdown', (e) => { if (e.button === 0) this._drag = true; }, true);
    const endDrag = () => { this._drag = false; };
    document.addEventListener('pointerup', endDrag, true);
    document.addEventListener('pointercancel', endDrag, true);
    window.addEventListener('blur', endDrag);

    /* 出块期间那条常驻插入线钉在块的底边上，滚动后要跟着走；块被窗口化
       重铺掉时 syncGapHint() 自己会把它藏起来。 */
    root.addEventListener('scroll', () => { this._onVirtualScroll(); this.syncGapHint(); this.positionImgBox(); }, { passive: true });
    root.addEventListener('input', () => this.onInput());
    root.addEventListener('keydown', (e) => {
      /* 选中图片时 Delete / Backspace 删的是这张图（见 handleImageSelKey）；
         其它键照旧先收起缩放框，再把键交给 handleKey */
      if (this.handleImageSelKey(e)) return;
      this.hideImgBox();
      this.handleKey(e);
    });
    /* 点中不可编辑的分割线后，WebView2 会把焦点交还 body（实测 pointerdown
       preventDefault + 保留折叠 Range 都拦不住），只挂在 root 上的 keydown
       收不到 Delete / Backspace。块选中态的按键在 document 捕获层接管，
       处理完就截断，免得 root 的 handleKey 再跑一遍。 */
    document.addEventListener('keydown', (e) => {
      if (e.isComposing || e.keyCode === 229 || this.loading) return;
      if (!this.blockSel || !this.blockSel.isConnected) return;
      if (this.handleBlockSelKey(e)) e.stopPropagation();
    }, true);
    /* 点别处就取消块选中：手柄与块菜单要点这一块，必须豁免。不能只判
       「编辑区内」—— 点在其它段落上一样该取消。
       分割线不再单列一条：点它由 handlePointerDown 交给「光标落到线下方」，
       而模式里点它会被下面那条 blockAtPoint 拦住（继续算选那一块）。 */
    document.addEventListener('pointerdown', (e) => {
      if (!this.blockSel) return;
      /* 右键不清块选中：这一下就是为了对选中的那几块开菜单，
         清掉等于菜单没有目标（右下的 contextmenu 紧随其后） */
      if (e.button !== 0) return;
      const t = e.target;
      if (t && t.closest && (t.closest('.w-handle') || t.closest('.w-bmenu'))) return;
      /* 块选择模式里点正文 = 换个块选中（由 handlePointerDown 接管）。
         这一条必须放在取消之前 —— 点上去就退出的话，模式根本立不住。
         判据用几何命中而不是 closest：点在行右侧空白或块间缝隙时 closest
         是 null，但用户点的是「那一行」，这一下还得交给模式去处理。
         ⛔ 别退回 closest 判据：那正是「点偏一点就整片清空」的来源。 */
      if (this.blockSelSet.size && this.blockAtPoint(e.clientX, e.clientY)) return;
      this.clearBlockSel();
    }, true);
    root.addEventListener('beforeinput', (e) => this.onBeforeInput(e));
    root.addEventListener('copy', (e) => this.onCopy(e, false));
    root.addEventListener('cut', (e) => this.onCopy(e, true));
    root.addEventListener('compositionstart', () => {
      this.composing = true;
      /* 中文输入法起手也是「要输入了」：先把块后那一行建出来，组字文本
         才会落在它里面，而不是写进下一块的正文。 */
      if (this.gapAfter) this.materializeGap();
      /* 块选中态起手输入法：把光标送回锚块末尾、退出选中，**不删块**。
         以前这里（和 handleBlockSelKey 那条）会把整组顶掉，但组字起手时
         删 DOM 会打断输入法 —— 字符反而落到别处。删多块的入口留给 Delete
         和块选中右键菜单，它们都在操作结束之后才动 DOM。 */
      if (this.blockSel) {
        const b = this.blockSel;
        this.clearBlockSel();
        if (b && b.isConnected) this.focusBlock(b, true);
      }
    });
    root.addEventListener('compositionend', () => { this.composing = false; this.onInput(); });
    root.addEventListener('paste', (e) => this.handlePaste(e));
    /* 失焦只在真有未落账的编辑时才 flush。没编辑过也 flush 的话，序列化的
       规范化写法（* → - 之类）会经 onChange 写进 tab.content —— 用户一个字
       没动，标签却亮脏标记，只能靠保存一次才消掉。 */
    root.addEventListener('blur', () => { this.clearGapAfter(); if (this.pending()) this.flush(); });
    root.addEventListener('click', (e) => this.handleClick(e));
    root.addEventListener('pointerdown', (e) => this.handlePointerDown(e));
    /* 列表项的三击：圆点（.w-li-marker）与复选框（.w-check）都是
       contenteditable=false，浏览器把「这一段」算在那个不可编辑的节点上 ——
       单击只落光标，**三击一个字符都不选**（真机实测：三击圆点后选区为空，
       三击文字才选得出）。这里自己接管：三击落在列表块上就选这一项的正文，
       与原生 <li> 的观感一致（原生也不高亮圆点，但整行文字是选中的）。
       ⛔ 别挪到 handlePointerDown 里判 e.detail：PointerEvent 的 detail
       恒为 0，拿不到连击次数；mousedown 才有。 */
    root.addEventListener('mousedown', (e) => this.handleTriplePick(e));
    root.addEventListener('pointermove', (e) => this.hoverImgCorner(e));
    /* 双击图片 → 放大预览（灯箱由 app.js 打开，内核只认图 + 回调） */
    root.addEventListener('dblclick', (e) => {
      const img = e.target && e.target.closest ? e.target.closest('img.w-img') : null;
      if (!img || !this.root.contains(img)) return;
      e.preventDefault();
      if (this.onImagePreview) this.onImagePreview(img);
    });
    /* 点到别处就收起图片缩放框（手柄本身、图片本身、右键菜单里除外；正在拖时不动）。
       菜单项虽然 mousedown 被 preventDefault 保住了选区，但 pointerdown 仍会先到这里 ——
       不豁免 .ctx-menu 的话，点「图片 → 居中」那一下就把 selImg 清掉，命令报「请把光标放到图片上」 */
    document.addEventListener('pointerdown', (e) => {
      if (!this.imgBoxImg || this.resizing) return;
      const t = e.target;
      if (t && t.closest && (t.closest('.w-img-box') || t.closest('img.w-img') || t.closest('.ctx-menu'))) return;
      this.hideImgBox();
    }, true);
    window.addEventListener('resize', () => this.positionImgBox());
    /* 引用组整组悬停：组内任一行被指向，同组所有行一起点亮（见 hoverBqGroup）。
       CSS :hover 只能命中鼠标下那一行，引用/提示块的整组反馈必须靠 JS 打标 */
    this._bqHoverEls = [];
    root.addEventListener('pointermove', (e) => this.hoverBqGroup(e));
    // 块尾插入指示线：鼠标移到最后一个块下方的空白处时出现，点击插入一行。
    // 线挂在滚动容器（root 父层，自带 position:relative）上 —— 不能挂进 root，
    // 块遍历/序列化都假定 root 的孩子全是 .w-block
    this.insertLine = document.createElement('div');
    this.insertLine.className = 'w-insert-line';
    (root.parentElement || root).appendChild(this.insertLine);
    /* 「块后待插入」的常驻提示：和 hover 插入线**必须**是两个元素。
       hoverInsertLine() 每次 pointermove 都可能 hideInsertLine()，共用一条线
       的话，用户出块后随手挪一下鼠标，提示就被擦掉了。 */
    this.gapHint = document.createElement('div');
    this.gapHint.className = 'w-gap-hint';
    const hintLine = document.createElement('span');
    hintLine.className = 'w-gap-hint-line';
    const hintLabel = document.createElement('span');
    hintLabel.className = 'w-gap-hint-label';
    hintLabel.dataset.i18n = '按 Enter 在此插入一行';
    hintLabel.textContent = tt('按 Enter 在此插入一行');
    this.gapHint.append(hintLine, hintLabel);
    (root.parentElement || root).appendChild(this.gapHint);
    root.addEventListener('pointermove', (e) => this.hoverInsertLine(e));
    root.addEventListener('mouseleave', () => { this.hideInsertLine(); this.hoverBqGroup(null); });
    root.addEventListener('dragstart', (e) => {
      // 图片别被浏览器原生拖走（拖出去会变成「把图拖到别的程序」），
      // 右下角改宽用的是自己的指针逻辑
      if (e.target && e.target.tagName === 'IMG') e.preventDefault();
    });
    root.addEventListener('dragover', (e) => e.preventDefault());
    root.addEventListener('drop', (e) => {
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) return;
      e.preventDefault();
    });
    // 光标离开某个标题时，把它亮出来的 ### 收回去
    this._selMatchRaf = 0;
    this._brkRaf = 0;
    this._onSelChange = () => { this.collapseHashes(); this.scheduleSelMatch(); this.scheduleBracketMatch(); this.syncCellRing(); };
    document.addEventListener('selectionchange', this._onSelChange);
    /* 代码块高亮：只在 DOM 真的变了才重算。输入、粘贴、撤销、render、
       视口搬家都会落到这里 —— 比在每个出口各挂一次可靠（少一处就少一次
       「有的路径高亮不刷新」的怪象）。它不碰 DOM，所以不会自激。 */
    this._codeObs = new MutationObserver(() => this.scheduleCodeHilite());
    this._codeObs.observe(root, { childList: true, subtree: true, characterData: true });
  }

  /* 选中一段文字时，把文档里相同的文字一并标亮（selmatch.js，纯视图）。
     selectionchange 在拖选期间每帧都来，用 rAF 合并成一帧一次；整篇重渲染
     之后旧 Range 指向的节点已经被摘掉，必须当场清掉，否则灰底会残留。 */
  scheduleSelMatch() {
    if (this._selMatchRaf) return;
    this._selMatchRaf = requestAnimationFrame(() => {
      this._selMatchRaf = 0;
      updateSelMatch(this.root, window.getSelection());
    });
  }

  clearSelMatchNow() {
    if (this._selMatchRaf) { cancelAnimationFrame(this._selMatchRaf); this._selMatchRaf = 0; }
    clearSelMatch();
  }

  /* 光标贴着代码块里的括号时，标出配对的那一颗（bracket.js，纯视图）。
     和「相同文字」同一套调度：selectionchange 拖选期间每帧都来，rAF 合并；
     全文重渲染后旧 Range 指着被摘掉的节点，_render 里必须当场清。 */
  scheduleBracketMatch() {
    if (this._brkRaf) return;
    this._brkRaf = requestAnimationFrame(() => {
      this._brkRaf = 0;
      updateBracketMatch(this.root, window.getSelection());
    });
  }

  clearBracketMatchNow() {
    if (this._brkRaf) { cancelAnimationFrame(this._brkRaf); this._brkRaf = 0; }
    clearBracketMatch();
  }

  /**
   * 排一次代码块高亮重算。输入时每键都排，所以必须防抖 —— 分词 + 建 Range
   * 在长代码块上不是免费的；停手 120ms 后算一次，视觉上仍是「边打边上色」。
   * 大文档载入期间（loading）先让路，载完再来。
   */
  scheduleCodeHilite(delay = 120) {
    if (this._hlTimer) clearTimeout(this._hlTimer);
    this._hlTimer = setTimeout(() => {
      this._hlTimer = 0;
      if (this.loading) { this.scheduleCodeHilite(200); return; }
      refreshCode(this.root);
    }, delay);
  }

  /* ---------------- 公共 API ---------------- */

  /** 文档换了目录，图片相对路径要跟着换基准（渲染前调用） */
  setDocDir(dir) { docDir = dir || ''; }

  render(md, restore) {
    this.clearGapAfter();          // 整篇换掉，旧的「块后」位置已经没有意义
    /* YAML 头不进块模型：它上面没有「一行」，光标落不进去，退格也不该把它并进
       第一段。这里拆掉，正文单独渲染；序列化时再原样接回去（见 toMarkdown）。
       raw + body 拼起来与原文件逐字节相同，所以来回切模式不会改一个字。 */
    const fm = splitFrontmatter(md);
    this.front = fm.has ? fm : null;
    const body = fm.has ? fm.body : String(md ?? '');
    this._render(body, restore);
    /* 撤销基线先用「源文本」顶上 —— 它就是盘上的真状态，不必为了基线把
       整篇 DOM 再序列化一遍（万行文档下那是秒级的无谓开销）。之后空闲时
       预热块缓存并核对一次：往返结果与源文本一致（绝大多数）就维持源文本；
       有出入（罕见的非规范写法被归一化）再换成往返结果，保证首次编辑的
       脏判定不错乱。 */
    if (this.virtual && this.records) {
      /* 视口模式的基线存记录快照：整篇文本是 8 万块的 12 MB 字符串，
         而快照只是记录数组的浅拷贝（块对象共享），620 KB 一份 */
      this.history = [{ recs: this.records.slice(), trail: this.trailingNewline, caret: null }];
      this.hBytes = snapSize(this.history[0]);
    } else {
      this.history = [{ md: body, caret: null }];
      this.hBytes = bytesOf(body);
    }
    this.hIndex = 0;
    this.hLast = 0;
    this.hCoalesce = false;
    this.syncEmptyHint();
  }

  /* 空闲时把块序列化预热进缓存；全部热完后组装一次与源文本核对基线。 */
  _warmBaseline(srcMd) {
    clearTimeout(this._warmTimer);
    let i = 0;
    const kids = this.root.children;
    const step = () => {
      /* 用户已经动过手（或基线已被换掉）就别再抢：缓存在每次 flush 里
         本来就在增量维护，这里的预热只是锦上添花。 */
      if (this._edited || this.history[0].md !== srcMd) return;
      const end = Math.min(kids.length, i + 2000);
      for (; i < end; i++) {
        const el = kids[i];
        if (!this.mdCache.has(el)) this.mdCache.set(el, { ...rawBlock(el), sig: blockSig(el) });
      }
      if (i < kids.length) { this._warmTimer = setTimeout(step, 16); return; }
      const rt = blocksToMarkdown(this.root, this.mdCache);
      if (rt !== srcMd) {
        this.history[0] = { md: rt, caret: null };
        this.hBytes = bytesOf(rt);
      }
    };
    this._warmTimer = setTimeout(step, 300);
  }

  _render(md, restore) {
    /* render() 和撤销恢复都会走到这里，两条路都会把 root 的孩子整批换掉。
       「相同文本」的 Range 还指着被摘掉的节点，必须当场清，否则灰底残留。
       括号配对同理 —— 不清的话，切标签后旧代码块里的括号还亮着。 */
    this.hideImgBox();
    this.clearSelMatchNow();
    this.clearBracketMatchNow();
    /* 记下原文有没有结尾换行：序列化只吐「行」，补不补最后那个 \n 得看原来的样子。
       不记的话每次编辑都会把文件的结尾换行吃掉，git 立刻给你一行
       "\ No newline at end of file"。
       空文档不改这个标记 —— 用户清空重写时不该顺手把文件的换行习惯改掉。 */
    if (md) this.trailingNewline = md.endsWith('\n');
    this.silent = true;
    this._edited = false;
    this._selAll = false;      // 重建后旧选区已不存在，全选标记随之作废
    clearTimeout(this._warmTimer);
    this.root.innerHTML = '';
    this._exitVirtual();
    this.lastBlock = null;
    this.lastCell = null;
    const hadSel = this.blockSelSet.size > 0;
    this.blockSel = null;      // 旧块已被整批换掉，块选中态一并作废
    this.blockSelSet.clear();
    /* 外层要靠这个回调收掉「已选 N 块」提示条与选择模式的 class ——
       光清本地的 Set，切完标签那一条会挂在屏幕上不走 */
    if (hadSel && this.onBlockSelect) this.onBlockSelect(null);
    /* 大文档（>1MB）走视口渲染：块只存记录、DOM 里只留视口附近几十个。
       中小文档维持原路径（DOM 即模型），行为一字不变。 */
    if (md.length > BIG_DOC_CHARS) {
      this._renderVirtual(md, restore);
      return;
    }
    const frag = parseMarkdown(md);
    const total = frag.childNodes.length;
    this.root.appendChild(frag);
    /* 载入不再全量 normalize：parse 产出的 DOM 由构造函数保证规范
       （空标题的降级也挪进了 parse），逐块 sweep 在万行文档下纯属浪费。 */
    this.renumber();
    if (restore) this.restoreCaret(restore);
    /* 超大文档才开视口外跳渲染（cv:auto 在可编辑块上有选区副作用，见 CSS） */
    this.root.classList.toggle('cv-auto', total > BIG_DOC_BLOCKS);
    this.silent = false;
    this._warmBaseline(md);
  }

  async _renderProgressive(md, restore) {
    this.loading = true;
    /* 载入期间临时摘掉 contenteditable：编辑宿主里的每次 DOM 变异，
       Chromium 都要做选区/光标整理；摘掉后是纯 DOM 插入。
       cv-auto 同理只在非编辑宿主里生效。 */
    const ceRestore = this.root.contentEditable;
    this.root.contentEditable = 'false';
    this.root.classList.add('cv-auto');
    const gen = (this._loadGen = (this._loadGen || 0) + 1);
    try {
      const chunks = splitParseChunks(md);
      /* 首段小步快跑：parse + append + 让一帧，第一屏文字尽早可见 */
      this.root.appendChild(parseMarkdown(chunks[0]));
      if (this.onProgress) this.onProgress(0, 0);
      await nextFrame();
      if (gen !== this._loadGen) return;
      /* 其余段落：parse + bulk append，中途不让帧 —— 每让一帧就是一次
         全树样式重算（实测 200ms+），攒到最后只结一次账。
         任何一段 parse 出错都不能留下半截文档：退回整篇同步 parse。 */
      try {
        for (let k = 1; k < chunks.length; k++) {
          if (gen !== this._loadGen) return;
          this.root.appendChild(parseMarkdown(chunks[k]));
          if (this.onProgress) this.onProgress(k + 1, chunks.length);
        }
      } catch (err) {
        console.error(tt('[渐进载入] 分段 parse 失败，整篇重载'), err);
        if (gen !== this._loadGen) return;
        this.root.innerHTML = '';
        this.root.appendChild(parseMarkdown(md));
      }
      if (gen !== this._loadGen) return;
      this.renumber();
      if (restore) this.restoreCaret(restore);
    } finally {
      if (gen === this._loadGen) {                // 被新一轮载入接管时别动全局状态
        this.root.contentEditable = ceRestore;
        this.silent = false;
        this.loading = false;
        if (this.onProgress) this.onProgress(1, 1);
        this._warmBaseline(md);
      }
    }
  }

  /* ==================== 视口渲染（超大文档） ==================== */

  /** 退出视口模式：把 padding 与模型都清掉，回到「DOM 即模型」的老路径 */
  _exitVirtual() {
    this.virtual = false;
    this.records = null;
    this.cum = null;
    this.winStart = 0;
    this.winCount = 0;
    this.root.classList.remove('virtual');
    this.root.style.removeProperty('--vpad-top');
    this.root.style.removeProperty('--vpad-bot');
  }

  _renderVirtual(md, restore) {
    this.loading = true;
    this.root.classList.remove('cv-auto');
    try {
      this.records = parseRecords(md);
    } catch (err) {
      /* 记录扫描出岔子就退回渐进载入（整篇进 DOM），绝不留半截文档 */
      console.error(tt('[视口渲染] 记录扫描失败，退回整篇载入'), err);
      this.loading = false;
      this._renderProgressive(md, restore);
      return;
    }
    this.virtual = true;
    this.root.classList.add('virtual');
    this.winStart = 0;
    this.winCount = 0;
    this.cum = null;
    const startIdx = restore && restore.blockIndex != null ? Math.max(0, restore.blockIndex - 6) : 0;
    this._windowAt(startIdx, false);
    this._renumberVirtual();
    if (restore) this.restoreCaret(restore);
    this.loading = false;
    /* _render() 在开头把 silent 置真、在本体末尾复位；视口分支提前 return 了，
       必须在这里补回来。漏了它的后果不是「少一次优化」：onInput / flush 全部
       早退 → 编辑不进 tab.content、标签永不变脏、自动保存永远不写、撤销全空。 */
    this.silent = false;
  }

  /** 记录的高度前缀和（未实测的块用估计值）。
   *  纯依赖块高，窗口搬家不影响它 —— 用脏标记挡住滚动时的重复计算：
   *  十万级记录重算一次 3ms 出头，滚一下算一遍就等于白烧 20% CPU。 */
  _rebuildCum() {
    const n = this.records.length;
    if (!this.cum || this.cum.length !== n + 1) {
      this.cum = new Float64Array(n + 1);
      this._cumDirty = true;
    }
    if (!this._cumDirty) return this.cum[n];
    let s = 0;
    for (let i = 0; i < n; i++) {
      this.cum[i] = s;
      const r = this.records[i];
      s += r.h || estimateH(r);
    }
    this.cum[n] = s;
    this._cumDirty = false;
    return s;
  }

  /** 内容纵坐标 y 落在第几块（与 syncOutline 同源：单调，二分） */
  _indexAtY(y) {
    const n = this.records.length;
    let lo = 0;
    let hi = n - 1;
    let pick = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid] <= y) { pick = mid; lo = mid + 1; } else hi = mid - 1;
    }
    return pick;
  }

  /** 单条记录 -> DOM 块。单块 parse 看不到邻居，模型层的标注在这里补齐 */
  _materialize(rec) {
    let el = null;
    try {
      if (rec.type === 'lc' && rec.lc) {
        el = mkLc(rec.lc.text || '', Math.min(rec.lc.indent || 0, MAX_INDENT));
      } else {
        const src = rec.type === 'li' && rec.li ? liMd(rec.li) : (rec.md || '');
        el = parseMarkdown(src).firstElementChild;
      }
    } catch {
      el = null;
    }
    if (!el) el = mkPara('');
    if (rec.type === 'li' && rec.li) {
      el.dataset.indent = String(Math.min(rec.li.indent || 0, MAX_INDENT));
      el.style.setProperty('--li-indent', el.dataset.indent);
      if (rec.li.kind === 'ol') el.dataset.num = String(rec.li.num || 1);
    }
    if (rec.type === 'lc' && rec.lc) {
      el.dataset.indent = String(Math.min(rec.lc.indent || 0, MAX_INDENT));
      el.style.setProperty('--li-indent', el.dataset.indent);
    }
    if (el.dataset.type === 'bq') {
      if (rec.bqStart) el.dataset.bqStart = '1'; else delete el.dataset.bqStart;
      if (rec.coFollow) el.dataset.coFollow = rec.coFollow;
      if (rec.bqTail) el.dataset.bqTail = '1'; else delete el.dataset.bqTail;
    }
    return el;
  }

  /** 视口高度。元素没被限高时 clientHeight 会等于内容高度（测试页/异常布局），
   *  拿它算窗口会把整篇都塞进 DOM —— 超出量级就退回默认值 */
  _viewportH() {
    const h = this.root.clientHeight;
    return h > 0 && h < 20000 ? h : 700;
  }

  /**
   * 把窗口搬到 startIdx：重建这一小段 DOM，实测高度，用 padding 顶出
   * 上下剩余空间。keepAnchor=true 时调整 scrollTop，保证视口里的画面不动。
   */
  _windowAt(startIdx, keepAnchor) {
    const n = this.records.length;
    const vh = this._viewportH();
    startIdx = Math.max(0, Math.min(startIdx, n - 1));
    /* padding 里编码的是**绝对文档偏移**（32 + 窗口前所有块的高度），
       所以同一个文档位置对应的 scrollTop 天生不变。只有一种情况会让画面
       跳动：窗口上方的块这次被实测、高度估计值被修正 → 前缀和变了。
       记下修正前的偏移，搬完再补这笔差。 */
    this._rebuildCum();
    const offBefore = this.cum[startIdx];

    /* 覆盖 4 屏：滚动时窗口不必每屏都搬家，且编辑到窗口边界附近时
       前后兄弟仍然在 DOM 里（合并/拆分要用）。上限 600 块兜底，
       防止极端行高下窗口无限膨胀 */
    const targetH = vh * 4;
    const MAX_WIN = 600;
    let end = startIdx;
    let h = 0;
    while (end < n && (h < targetH || end === startIdx) && end - startIdx < MAX_WIN) {
      h += this.records[end].h || estimateH(this.records[end]);
      end++;
    }

    const focused = this.root.contains(document.activeElement);
    const caret = focused ? this.caretState() : null;

    const nodes = new Array(end - startIdx);
    for (let i = startIdx, k = 0; i < end; i++, k++) {
      const rec = this.records[i];
      nodes[k] = this._materialize(rec);
    }
    this.winStart = startIdx;
    this.winCount = end - startIdx;
    this.root.replaceChildren(...nodes);
    this._measureWindow();
    this._applyPadding();
    /* 光标还在新窗口里才恢复 —— 在窗口外说明用户滚到别处看，别把他拽回去 */
    if (caret && caret.blockIndex >= startIdx && caret.blockIndex < end) {
      this.restoreCaret(caret);
      if (focused) this.root.focus({ preventScroll: true });
    }
    if (keepAnchor) {
      const delta = this.cum[startIdx] - offBefore;
      if (delta) {
        this._vLock = true;
        this.root.scrollTop += delta;
        this._vLock = false;
      }
    }
  }

  /** 实测量一遍窗口内块的高度（只读，不写样式，一次布局内完成） */
  _measureWindow() {
    this._measureFrom(0);
  }

  /** 只量窗口里从第 from 个孩子往后的块（续长窗口时只量新加的） */
  _measureFrom(from) {
    const kids = this.root.children;
    let changed = false;
    for (let i = from; i < kids.length; i++) {
      const r = this.records[this.winStart + i];
      if (!r) continue;
      const box = kids[i].getBoundingClientRect();
      /* 只在真变了才置脏：窗口里绝大多数块每趟实测都是同一个值，
         每次搬家都无条件作废前缀和等于把脏标记白写一遍 */
      if (box.height > 0 && box.height !== r.h) {
        r.h = box.height;
        changed = true;
      }
    }
    if (changed) this._cumDirty = true;
  }

  /** 用两个伪元素顶出窗口之外的内容高度。
   *  为什么不用 padding：clientHeight 含 padding，几百万像素的 padding 会把
   *  滚动容器本身撑高（box-sizing 一变就完全失效）；伪元素不参与
   *  root.children，块下标、firstElementChild 这些假定都还成立。 */
  _applyPadding() {
    this._rebuildCum();
    const n = this.records.length;
    const vh = this._viewportH();
    this.padTop = PAD_TOP + this.cum[this.winStart];
    const below = this.cum[n] - this.cum[this.winStart + this.winCount];
    this.root.style.setProperty('--vpad-top', Math.round(this.cum[this.winStart]) + 'px');
    this.root.style.setProperty('--vpad-bot', Math.round(below + vh * 0.4 + 24) + 'px');
  }

  _onVirtualScroll() {
    if (!this.virtual || this.loading || this._vLock || !this.records) return;
    if (this.root.classList.contains('hidden')) return;
    const vh = this._viewportH();
    this._rebuildCum();
    const y = this.root.scrollTop - PAD_TOP;
    const top = this._indexAtY(Math.max(0, y - vh * 0.3));
    const bot = this._indexAtY(Math.max(0, y + vh * 1.5));
    /* 视口仍稳稳落在窗口里就不动 —— 搬家本身要 parse 几十块（10ms 级），
       但会打断选区与滚动惯性，能少搬就少搬。
       判据是「窗口是否完整盖住 [top, bot]」：顶端不能要求 top > winStart，
       文档最顶上 top 恒等于 winStart（0），那样写会白搬好几次才稳住。 */
    /* 拖选中：朝选区推进的方向续长窗口，节点因此不会被摘掉，选区可以一直
       延下去（自动滚屏也会跟着走）。续不动了（到文末/到上限）再退回搬家。 */
    if (this._drag && this._hasRange()) {
      if (top < this.winStart + 1 && this._growWindow(-1)) return;
      if (bot > this.winStart + this.winCount - 2 && this._growWindow(1)) return;
    }
    if (top >= this.winStart && bot <= this.winStart + this.winCount - 2) return;
    this._windowAt(Math.max(0, top - 1), true);
  }

  /** 当前是否有落在编辑器里的非折叠选区 */
  _hasRange() {
    const sel = window.getSelection();
    return !!(sel && sel.rangeCount && !sel.isCollapsed && this.root.contains(sel.anchorNode));
  }

  /**
   * 把窗口朝 dir 续长一块（只增不减，约一屏）。给拖选用：内容必须在 DOM 里，
   * 选区才延得下去。返回 false 表示续不动（到文首/文末，或触到 MAX_DRAG_WIN）。
   */
  _growWindow(dir) {
    const n = this.records.length;
    if (this.winCount >= MAX_DRAG_WIN) return false;
    const vh = this._viewportH();
    if (dir > 0) {
      const from = this.winStart + this.winCount;
      if (from >= n) return false;
      const room = Math.min(n, from + 300, this.winStart + MAX_DRAG_WIN);
      let end = from;
      let h = 0;
      while (end < room && h < vh) {
        h += this.records[end].h || estimateH(this.records[end]);
        end++;
      }
      const nodes = new Array(end - from);
      for (let i = from, k = 0; i < end; i++, k++) nodes[k] = this._materialize(this.records[i]);
      this.root.append(...nodes);
      this.winCount = end - this.winStart;
      this._measureFrom(from - this.winStart);
      this._applyPadding();
      return true;
    }
    const to = this.winStart;
    if (to <= 0) return false;
    const room = Math.max(0, to - 300, this.winStart + this.winCount - MAX_DRAG_WIN);
    let from = to;
    let h = 0;
    while (from > room && h < vh) {
      h += this.records[from - 1].h || estimateH(this.records[from - 1]);
      from--;
    }
    const add = to - from;
    const nodes = new Array(add);
    for (let i = from, k = 0; i < to; i++, k++) nodes[k] = this._materialize(this.records[i]);
    this.root.prepend(...nodes);
    this.winStart = from;
    this.winCount += add;
    /* 上面的补偿量要用真实高度：估计值和实测差几十像素，画面就会跳一下 */
    const kids = this.root.children;
    let added = 0;
    for (let i = 0; i < add; i++) {
      const box = kids[i].getBoundingClientRect();
      if (box.height > 0) { this.records[from + i].h = box.height; added += box.height; }
    }
    if (added) this._cumDirty = true;
    this._applyPadding();
    /* 上方的占位少了「新长出来这些块」的高度，视口会整体上移同样的量 —— 补回来 */
    if (added) {
      this._vLock = true;
      this.root.scrollTop = Math.max(0, this.root.scrollTop - added);
      this._vLock = false;
    }
    return true;
  }

  /** 把窗口里被编辑过的块并回模型（结构变了就同步增删记录） */
  _syncWindow() {
    if (!this.virtual || !this.records) return;
    const kids = this.root.children;
    const n = kids.length;
    const start = this.winStart;
    let resized = false;
    if (n !== this.winCount) {
      const add = n - this.winCount;
      if (add > 0) {
        this.records.splice(start + this.winCount, 0,
          ...Array.from({ length: add }, () => ({ type: 'p', md: '', gap: 1, line: 0, nl: 0 })));
      } else {
        this.records.splice(start + n, -add);
      }
      this.winCount = n;
      this.cum = null;
      resized = true;
    }
    /* 只记「类型真的变了」的块：内容改了不需要动间距（改个字不该把段落之间的
       紧凑写法拆开）；只有块类型变了，间距规则才跟着变 */
    let typeFrom = -1;
    let typeTo = -1;
    for (let i = 0; i < n; i++) {
      const el = kids[i];
      const r = this.records[start + i];
      if (!r) continue;
      const type = el.dataset.type || 'p';
      let next;
      if (type === 'li') {
        const prev = r.li || {};
        const li = {
          kind: el.dataset.list || 'ul',
          indent: Math.min(+(el.dataset.indent || 0), MAX_INDENT),
          num: +(el.dataset.num || 1),
          start: prev.start || 1,
          checked: el.dataset.checked === '1',
          text: inlineToMd(textEl(el)),
        };
        next = { ...r, md: liMd(li), type: 'li', nl: 0, li, lc: null, callout: '', bqStart: 0, coFollow: '' };
      } else if (type === 'lc') {
        const lc = {
          indent: Math.min(+(el.dataset.indent || 0), MAX_INDENT),
          text: inlineToMd(textEl(el)),
        };
        next = { ...r, md: lcMd(lc), type: 'lc', nl: 0, li: null, lc, callout: '', bqStart: 0, coFollow: '' };
      } else {
        const rb = rawBlock(el);
        next = {
          ...r,
          md: rb.lines.join('\n'),
          nl: rb.lines.length - 1,
          type,
          li: null,
          lc: null,
          callout: el.dataset.callout || '',
          bqStart: el.dataset.bqStart ? 1 : 0,
          coFollow: el.dataset.coFollow || '',
        };
      }
      /* 记录是只读的：撤销快照就是记录数组的浅拷贝，原地改字段会把历史里的
         旧状态一起改掉（那就撤不回去了）。因此内容有变才换新对象 —— 没变的块
         保持同一个引用，快照之间共享，内存几乎不涨。 */
      if (!sameRec(r, next)) this.records[start + i] = next;
      if (r.type !== type) {
        if (typeFrom < 0 || i < typeFrom) typeFrom = i;
        if (i > typeTo) typeTo = i;
      }
    }
    if (resized) {
      /* 结构变了：整段重算间隔（新块没有原始间距可用） */
      for (let i = 0; i < n - 1; i++) this._setGap(start + i);
    } else if (typeFrom >= 0) {
      /* 只动变类型块的左右邻：块间隔只跟相邻两块的类型有关 */
      const lo = Math.max(0, typeFrom - 1);
      const hi = Math.min(n - 1, typeTo + 1);
      for (let i = lo; i < hi; i++) this._setGap(start + i);
    }
  }

  /** 重算第 i 块与其后一块的间距（同样写时复制，见 _syncWindow 的说明） */
  _setGap(i) {
    const a = this.records[i];
    const b = this.records[i + 1];
    if (!a || !b) return;
    const g = gapBetween(a, b);
    if (a.gap !== g) this.records[i] = { ...a, gap: g };
  }

  /** 模型层编号：整篇算一遍，只把结果套到窗口 DOM 上 */
  _renumberVirtual() {
    if (!this.records) return;
    this._syncWindow();
    const recs = this.records;
    const counters = [];
    for (let i = 0; i < recs.length; i++) {
      const r = recs[i];
      if (r.type === 'li' && r.li) {
        if (r.li.kind !== 'ol') continue;
        const ind = Math.min(r.li.indent || 0, MAX_INDENT);
        counters.length = ind + 1;
        if (counters[ind] == null) counters[ind] = r.li.start || 1;
        else counters[ind] += 1;
        r.li.num = counters[ind];
      } else if (r.type !== 'li' && r.type !== 'lc') {
        counters.length = 0;
      }
      if (r.type === 'bq') {
        const nx = recs[i + 1];
        r.bqTail = !!(nx && nx.type === 'bq' && !nx.bqStart);
      }
    }
    const kids = this.root.children;
    for (let i = 0; i < kids.length; i++) {
      const r = recs[this.winStart + i];
      if (!r) continue;
      const el = kids[i];
      if (r.type === 'li' && r.li) {
        el.dataset.indent = String(Math.min(r.li.indent || 0, MAX_INDENT));
        el.style.setProperty('--li-indent', el.dataset.indent);
        if (r.li.kind === 'ol') el.dataset.num = String(r.li.num || 1);
      }
      if (r.type === 'bq') {
        if (r.bqTail) el.dataset.bqTail = '1'; else delete el.dataset.bqTail;
      }
    }
  }

  /** 滚到第 idx 块（大纲点击 / 查找跳转 / 行号跳转都走它） */
  scrollToBlockIndex(idx, center = false) {
    if (!this.records) return;
    const n = this.records.length;
    idx = Math.max(0, Math.min(idx, n - 1));
    if (!this.virtual) {
      const el = this.root.children[idx];
      if (el) el.scrollIntoView({ block: center ? 'center' : 'start' });
      return;
    }
    const vh = this._viewportH();
    this._windowAt(Math.max(0, idx - 4), false);
    /* 先强制一次布局：padding 刚改过，浏览器的 scrollHeight 还是旧值，
       直接写 scrollTop 会被夹到旧的最大值上，跳转就落空 */
    void this.root.scrollHeight;
    /* 绝对位置 = 顶部留白 + 该块之前的全部高度（padTop 里已经含窗口起点，
       不能再加，否则重复计一次） */
    this._vLock = true;
    this.root.scrollTop = Math.max(0, Math.round(
      PAD_TOP + this.cum[idx] - (center ? vh / 2 : Math.min(96, vh * 0.3)),
    ));
    this._vLock = false;
  }

  /** 第 n 个标题块（大纲点第 n 项） */
  scrollToHeadingIndex(n) {
    if (!this.virtual || !this.records) return;
    let seen = 0;
    for (let i = 0; i < this.records.length; i++) {
      if (/^h[1-6]$/.test(this.records[i].type)) {
        if (seen === n) { this.scrollToBlockIndex(i); return; }
        seen++;
      }
    }
  }

  /** 当前视口顶部上方最后一个标题在大纲里的序号（-1 = 还没有标题） */
  headingIndexAt() {
    if (!this.virtual || !this.records) return -1;
    this._rebuildCum();
    const y = Math.max(0, this.root.scrollTop - PAD_TOP + Math.min(96, this._viewportH() * 0.3));
    const at = this._indexAtY(y);
    let seen = -1;
    for (let i = 0; i <= at && i < this.records.length; i++) {
      if (/^h[1-6]$/.test(this.records[i].type)) seen++;
    }
    return seen;
  }

  /** 行号（Markdown 源行，0 起）-> 块下标 */
  scrollToLine(line) {
    if (!this.virtual || !this.records) return;
    let idx = 0;
    for (let i = 0; i < this.records.length; i++) {
      if (this.records[i].line <= line) idx = i; else break;
    }
    this.scrollToBlockIndex(idx, true);
  }

  /** 全文查找（返回匹配所在块的下标；实际匹配由调用方在窗口 DOM 里再定位） */
  findMatches(re) {
    if (!this.virtual || !this.records) return null;
    this._syncWindow();
    const recs = this.records;
    const starts = new Array(recs.length);
    let text = '';
    for (let i = 0; i < recs.length; i++) {
      starts[i] = text.length;
      text += (recs[i].md || '') + '\n';
    }
    const out = [];
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text))) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      const off = m.index;
      let lo = 0;
      let hi = recs.length - 1;
      let pick = 0;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (starts[mid] <= off) { pick = mid; lo = mid + 1; } else hi = mid - 1;
      }
      out.push({ block: pick, off });
      if (out.length >= 2000) break;
    }
    return out;
  }

  /** 这块 DOM 还有没有没落账的编辑（切走前要不要读回来的唯一判据） */
  pending() { return !!(this._edited || this._flushTimer); }

  /** 编辑已落账到属于它的标签：清掉挂起标记与待触发的 flush。
      不清的话，标签刚切走时那次迟到的 blur 会把旧 DOM 序列化一遍，
      经 onChange 写进「此刻的 activeTab」——也就是刚打开的下一个文件。 */
  markCommitted() {
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = 0; }
    this._edited = false;
  }

  toMarkdown() {
    /* 正文末尾那个换行先决定，再拼头：front.raw 自带它后面那个 \n，
       所以 raw + body 与原文件逐字节一致（splitFrontmatter 的定义） */
    let body;
    if (this.virtual) {
      /* 窗口里的块可能刚被改过：先把这几个块的 DOM 并回模型，再拼整篇。
         成本与窗口大小成正比（几十块），与文档大小无关 —— 这就是大文档
         序列化从 ~700ms 降到 1ms 级的原因。 */
      this._syncWindow();
      body = this._serializeRecords();
    } else {
      body = blocksToMarkdown(this.root, this.mdCache);
      if (this.trailingNewline && body && !body.endsWith('\n')) body += '\n';
    }
    return (this.front?.raw || '') + body;
  }

  caretState() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return null;
    const cell = this.currentCell();
    if (cell) {
      const block = cell.closest('.w-block');
      return { blockIndex: this.indexOf(block), cell: this.cellIndex(cell), offset: offsetIn(cell) };
    }
    const block = this.currentBlock();
    if (!block) return null;
    return { blockIndex: this.indexOf(block), offset: offsetIn(textEl(block)) };
  }

  restoreCaret(state) {
    if (!state) return;
    let block = null;
    if (this.virtual) {
      /* 记录里的下标是全文下标，窗口里只放了一小段：不在窗口就先搬家 */
      let local = state.blockIndex - this.winStart;
      if (local < 0 || local >= this.root.children.length) {
        this._windowAt(Math.max(0, state.blockIndex - 4), false);
        local = state.blockIndex - this.winStart;
      }
      block = this.root.children[local];
    } else {
      block = this.root.children[state.blockIndex];
    }
    if (!block) return;
    if (state.cell) {
      const table = block.querySelector('table');
      const cell = table && table.querySelectorAll('th,td')[state.cell];
      if (cell) { setCaretOffset(cell, state.offset || 0); return; }
    }
    setCaretOffset(textEl(block), state.offset || 0);
  }

  /* ---------------- 历史（撤销 / 重做） ---------------- */

  pushHistory(md) {
    const now = Date.now();
    const last = this.history[this.hIndex];
    const recs = !!(this.virtual && this.records);
    /* 没有真改动就别占一条历史。记录快照按对象引用判等：内容没变的块始终是
       同一个对象（_syncWindow 写时复制），所以这个比较是几万次指针比较，零成本 */
    const same = recs && last && last.recs
      ? sameRecs(last.recs, this.records)
      : (!!last && last.md === md);
    if (same) { this.hLast = now; return; }
    const snap = recs
      ? { recs: this.records.slice(), trail: this.trailingNewline, caret: this.caretState() }
      : { md, caret: this.caretState() };
    if (last && this.hCoalesce && now - this.hLast < 700) {
      this.hBytes -= snapSize(this.history[this.hIndex]);
      this.history[this.hIndex] = snap;
      this.hBytes += snapSize(snap);
    } else {
      this.history = this.history.slice(0, this.hIndex + 1);
      this.history.push(snap);
      this.hBytes += snapSize(snap);
      if (this.history.length > 200) this.hBytes -= snapSize(this.history.shift());
      /* 条数上限 200 是按小文档定的。600 段的文档每份快照 60 KB，
         200 条就是 12 MB 常驻。所以再按总字节封一道顶，超了丢最旧的：
         长文档的撤销深度换内存，短文档完全不受影响。
         视口文档的一份快照按 8 万块 × 8 字节 = 620 KB 折算，同一道顶
         能留十几步 —— 而不是整篇文本快照下的 1 步。 */
      while (this.hBytes > HISTORY_BYTES && this.history.length > 2) {
        this.hBytes -= snapSize(this.history.shift());
      }
      this.hIndex = this.history.length - 1;
    }
    this.hLast = now;
  }

  /** 工具栏 / 菜单用它决定能不能点：到栈底了就该是灰的，点了没反应更糟 */
  canUndo() { return this.hIndex > 0; }
  canRedo() { return this.hIndex < this.history.length - 1; }

  undo() {
    // 停手 400ms 内按撤销：先把挂起的输入落成快照，不然这几下会丢
    if (this._flushTimer) this.flush();
    if (this.hIndex <= 0) return false;
    this.hIndex--;
    this._applyHistory(this.history[this.hIndex]);
    this.hCoalesce = false;
    return true;
  }

  redo() {
    // 有挂起输入说明撤销后又打了字，redo 本就该失效 —— flush 顺带把 redo 分支截掉
    if (this._flushTimer) this.flush();
    if (this.hIndex >= this.history.length - 1) return false;
    this.hIndex++;
    this._applyHistory(this.history[this.hIndex]);
    this.hCoalesce = false;
    return true;
  }

  /**
   * 应用一条历史。记录快照只换数组 + 重建窗口（几十毫秒），
   * 文本快照才走整篇渲染（只有小文档/降级路径才会用到）。
   */
  _applyHistory(s) {
    if (s.recs && this.virtual) {
      this._restoreRecords(s);
      this.onChange(this._serializeRecords());
      return;
    }
    /* 记录快照遇上非视口模式（替换整篇后文档变小这类）：先序列化再整篇渲染 */
    const md = s.recs ? serializeRecs(s.recs, s.trail) : s.md;
    this._render(md, s.caret);
    this.onChange(md);
  }

  /** 用快照里的记录重建视图（不重新解析原文） */
  _restoreRecords(s) {
    this.records = s.recs.slice();
    this.trailingNewline = !!s.trail;
    this.silent = true;
    this._selAll = false;
    this.lastBlock = null;
    this.lastCell = null;
    this.cum = null;
    this._cumDirty = true;
    this.winStart = 0;
    this.winCount = 0;
    const n = this.records.length;
    const idx = s.caret && s.caret.blockIndex != null ? s.caret.blockIndex : 0;
    this.root.innerHTML = '';
    this._windowAt(Math.max(0, Math.min(idx - 2, n - 1)), false);
    this._renumberVirtual();
    if (s.caret) this.restoreCaret(s.caret);
    this.silent = false;
    this._edited = true;
  }

  /** 记录 → markdown（视口模式的唯一序列化出口，结尾换行规则与 toMarkdown 一致） */
  _serializeRecords() {
    return serializeRecs(this.records, this.trailingNewline);
  }

  /* ---------------- 基础定位 ---------------- */

  /* 不要写 [...this.root.children].indexOf()：每次调用都会把 600 个块复制成数组，
     而它在每次击键的 caretState 里都要跑一次。 */
  indexOf(block) {
    const kids = this.root.children;
    for (let i = 0; i < kids.length; i++) {
      if (kids[i] === block) return this.virtual ? i + this.winStart : i;
    }
    return -1;
  }

  /**
   * 按锚点找标题块（目录里的 [标题](#slug) 靠它跳转）。
   * slug 用和渲染时同一个函数现算，不预先存在 DOM 上 ——
   * 改标题文字之后不用重新标注，算出来自然就变了。
   */
  findHeadingBySlug(slug) {
    if (this.virtual && this.records) {
      /* 窗口里可能一个标题都没有：在记录上算 slug（与渲染共用同一函数），
         命中后把窗口搬过去。返回 null 之外调用方只做滚动，不摸 DOM。 */
      const idx = [];
      const texts = [];
      for (let i = 0; i < this.records.length; i++) {
        const t = this.records[i].type;
        if (/^h[1-6]$/.test(t)) {
          idx.push(i);
          /* 块尾的对齐属性不是标题文字，算锚点前必须摘掉 —— 否则带对齐的
             标题在这里算出的 slug 会多一段，点目录跳不过去 */
          texts.push(splitBlockAlign(
            (this.records[i].md || '').replace(/^#{1,6}\s*/, '').replace(/\s*#+\s*$/, '')
          ).text);
        }
      }
      const k = headingSlugs(texts).indexOf(String(slug));
      if (k < 0) return null;
      this.scrollToBlockIndex(idx[k]);
      return this.root.children[idx[k] - this.winStart] || null;
    }
    const heads = [...this.root.querySelectorAll('.w-h')];
    const texts = heads.map((b) => (b.querySelector('.w-text') || b).textContent || '');
    const i = headingSlugs(texts).indexOf(String(slug));
    return i >= 0 ? heads[i] : null;
  }

  /* ---------------- 块选中（块级操作单元） ----------------
     分割线 contentEditable=false，浏览器不会给它选区。过去只能靠「下面垫一个
     空段落 + 退格特判删线」绕，结果空行与线的生命周期绑死：删空行把线一起
     删了，线自己反倒点不中。这里给它一份显式的块选中态，与文字选区互斥。
     同一套状态现在也服务「Shift+点手柄选一段 → 整组删除 / 移动 / 换类型」。

     两个字段分工：blockSel 是锚块（单块命令与手柄定位都看它），
     blockSelSet 是全集（批量命令看它）。只选一块时两者相同。 */

  /** 选中一块。opt.additive（Shift）= 从锚块扩展到这一块；再点锚块本身则取消。 */
  selectBlock(block, opt = {}) {
    if (!block || !this.root.contains(block)) return;
    if (opt.additive && this.blockSel && this.blockSel.isConnected) {
      if (block === this.blockSel) {
        if (this.blockSelSet.size > 1) this.selectBlockRange(block);   // 收回成单块
        else this.clearBlockSel();
        return;
      }
      this.selectBlockRange(block);
      return;
    }
    for (const b of this.blockSelSet) b.classList.remove('w-sel');
    this.blockSelSet.clear();
    this.blockSelSet.add(block);
    this.blockSel = block;
    block.classList.add('w-sel');
    this._afterBlockSel();
  }

  /** 从锚块到 to 的连续范围（按文档顺序，两端都含） */
  selectBlockRange(to) {
    if (!to || !this.root.contains(to)) return;
    const a = this.blockSel && this.blockSel.isConnected ? this.blockSel : to;
    const kids = [...this.root.children];
    let i = kids.indexOf(a);
    let j = kids.indexOf(to);
    if (i < 0 || j < 0) { this.selectBlock(to); return; }
    if (i > j) [i, j] = [j, i];
    for (const b of this.blockSelSet) b.classList.remove('w-sel');
    this.blockSelSet.clear();
    for (let k = i; k <= j; k++) { this.blockSelSet.add(kids[k]); kids[k].classList.add('w-sel'); }
    this.blockSel = a;                  // 锚块不动：再 Shift 点别处是从它往外量
    this._afterBlockSel();
  }

  /** 块选中之后统一收尾：钉住编辑宿主焦点 + 通知外层（手柄要跟过去） */
  _afterBlockSel() {
    this.lastBlock = this.blockSel;
    /* 别把选区清空：没有 Range 时 Chromium 会把焦点甩回 body，之后 keydown
       根本到不了编辑区（「点中线再按 Delete」毫无反应）。在 root 上放一个
       折叠 Range 把编辑宿主钉住 —— 它不可见、不产生文字高亮，块选中态由
       currentBlock() 优先返回，不受这个落点影响。 */
    const sel = window.getSelection();
    const at = [...this.root.children].indexOf(this.blockSel);
    const r = document.createRange();
    r.setStart(this.root, Math.max(0, at));
    r.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r);
    this.root.focus({ preventScroll: true });
    if (this.onBlockSelect) this.onBlockSelect(this.blockSel);
  }

  /** 选中的块，按文档顺序展开（引用整组算在内）。批量命令都走这一份。 */
  selectedBlocks() {
    if (!this.blockSelSet.size) return [];
    const want = new Set();
    for (const b of this.blockSelSet) {
      if (!b.isConnected) continue;
      for (const x of this.bqGroupOf(b)) want.add(x);
    }
    return [...this.root.children].filter((b) => want.has(b));
  }

  /** 坐标 → 视觉上「这一行」是哪一块。
   *
   *  ⚠️ 不能用 closest('.w-block') 代替：`.w-block` 的盒子只有文字那么宽
   *  （实测一段三字正文 99px，窗口还宽着），块与块之间还有 13px 的 margin。
   *  用户点「这一行」时经常落在行右侧空白、或两行之间的缝里，那时 closest
   *  是 null。在选择模式里 null 的意思是「点空白 = 全取消」—— 一次点空就把
   *  刚选好的一片清掉，手感就是「选不上」。
   *
   *  所以模式内的命中按几何算：垂直方向取最近的一块（缝隙两边各让一半，
   *  距离上限 12px 略大于实测缝宽 13/2），水平方向只要求落在正文列里。
   *  再远（文档末尾下方、页边距）才算真空白，仍然用来退出。 */
  blockAtPoint(x, y) {
    const rr = this.root.getBoundingClientRect();
    if (x < rr.left - 8 || x > rr.right + 8) return null;
    let best = null;
    let bestD = 13;
    for (const b of this.root.children) {
      if (!b.classList || !b.classList.contains('w-block')) continue;
      const r = b.getBoundingClientRect();
      /* 折起来的块是 display:none，rect 全 0 —— 高度判空已经把它排除。
         ⛔ 别再显式判 w-fold-hide：序列化一条块都不能少，那条不变量
         靠「源码里没有 fold-hide 过滤」守着，这里多一句就假红。 */
      if (!r.height) continue;
      const d = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (d < bestD) { bestD = d; best = b; }
    }
    return best;
  }

  /** 贴边空白（块间缝隙 / 正文左右留白 / 首块上方）→ 光标该落到哪一块。
   *
   *  与 blockAtPoint 的差别有两处，都是刻意的：
   *   · **不设 13px 上限**。用户点在字的左边三四十像素外的留白上，意思仍然是
   *     「这一行」；拿不到落点就等于「点了没反应」。
   *   · **末块下沿以下返回 null**。那块空白的语义是「去文末写字」，走
   *     handleClick 原来的路（末块能落脚就送光标进去，代码块 / 表格垫一行）。
   */
  blockForCaretAt(y) {
    const vis = [];
    for (const b of this.root.children) {
      if (!b.classList || !b.classList.contains('w-block')) continue;
      const r = b.getBoundingClientRect();
      if (r.height) vis.push({ b, r });       // 折起来 / 还没渲染的块 rect 全 0
    }
    if (!vis.length) return null;
    if (y > vis[vis.length - 1].r.bottom) return null;
    if (y < vis[0].r.top) return vis[0].b;
    let best = null;
    let bestD = Infinity;
    for (const { b, r } of vis) {
      const d = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (d < bestD) { bestD = d; best = b; }
    }
    return best;
  }

  /** 把光标放到 block 里「鼠标那个高度」的位置。块外沿取行首 / 行尾；
   *  块内部（左右留白）交给 caretRangeFromPoint —— 它给的是那一行最近的字间。 */
  placeCaretAt(block, x, y) {
    const r = block.getBoundingClientRect();
    if (y <= r.top) { this.placeCaretStart(block); return; }
    if (y >= r.bottom) { this.placeCaretEnd(block); return; }
    const t = textEl(block);
    const accept = (cr) => !!cr && (cr.startContainer === t || t.contains(cr.startContainer));
    const fromPoint = (px) => (typeof document.caretRangeFromPoint === 'function'
      ? document.caretRangeFromPoint(px, y) : null);
    let cr = fromPoint(x);
    if (!accept(cr)) {
      /* 点在左右留白里，浏览器可能把落点算到相邻的块、或干脆算到容器上。
         把 x 夹进这一块的盒子再问一次，总能落回「那一行」。 */
      cr = fromPoint(Math.min(Math.max(x, r.left + 1), r.right - 1));
    }
    if (accept(cr)) {
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(cr);
      return;
    }
    /* 问不出来（图片块、虚拟渲染的空档）：块中线以上取行首，以下取行尾 */
    if (y > (r.top + r.bottom) / 2) this.placeCaretEnd(block);
    else this.placeCaretStart(block);
  }

  /** 这组块在文档里是不是一串紧挨着的兄弟（空组按连续算）。
      整组移动 / 「收成一段」这类命令要先问它：非连续集合上语义立不住。 */
  isContiguousList(list) {
    if (!list || list.length < 2) return true;
    const kids = this.root.children;
    const i = [...kids].indexOf(list[0]);
    if (i < 0) return false;
    for (let k = 1; k < list.length; k++) {
      if (kids[i + k] !== list[k]) return false;
    }
    return true;
  }

  /** 当前选中集是不是连续的一段 */
  isContiguousSelection() {
    return this.isContiguousList(this.selectedBlocks());
  }

  /** Ctrl/Cmd+点：把这一块（引用按整组）加进 / 移出选中集，其余不动。
      Shift 走的是 selectBlockRange（从锚块往外量），两个手势分工不同。 */
  toggleBlockSel(block) {
    if (!block || !this.root.contains(block)) return;
    const group = this.bqGroupOf(block);
    const on = group.every((b) => this.blockSelSet.has(b));
    if (on) {
      for (const b of group) { this.blockSelSet.delete(b); b.classList.remove('w-sel'); }
      if (!this.blockSelSet.size) { this.clearBlockSel(); return; }
      /* 锚块被移出时把锚点交给剩下的第一块：后续 Shift 从这儿量，
         否则锚点指向一个已经不在集合里的块，范围会算到意料之外的地方 */
      if (!this.blockSel || !this.blockSelSet.has(this.blockSel)) {
        this.blockSel = this.selectedBlocks()[0] || null;
      }
    } else {
      for (const b of group) { this.blockSelSet.add(b); b.classList.add('w-sel'); }
      if (!this.blockSel || !this.blockSelSet.has(this.blockSel)) this.blockSel = group[0];
    }
    this._afterBlockSel();
  }

  /** 把一组连续块上移 / 下移一位。返回是否真的动了 —— 到顶/到底要能
     告诉调用方，否则「按了没反应」会被当成快捷键没生效。
     ⛔ 非连续选中直接拒绝：1、3 各滑一格没有自洽的落点（中间没选的块会被
     推来推去），Notion 也只给拖动、不给上下移。拖动那条路不受影响 ——
     它是一次 DocumentFragment 搬到目标处，相对顺序仍然保持。 */
  _shiftBlocks(list, dir) {
    if (!list.length) return false;
    if (!this.isContiguousList(list)) return false;
    const first = list[0];
    const last = list[list.length - 1];
    const inSel = new Set(list);
    let moved = false;
    if (dir < 0) {
      const prev = first.previousElementSibling;
      if (prev) {
        /* 引用是三四行一个逻辑块：整组搬，不能只搬第一行。
           bqGroupOf 对非引用块返回 [自己]，两种情况一条路径 */
        const pg = this.bqGroupOf(prev).filter((b) => !inSel.has(b));
        if (pg.length) { last.after(...pg); moved = true; }
      }
    } else {
      const next = last.nextElementSibling;
      if (next) {
        const ng = this.bqGroupOf(next).filter((b) => !inSel.has(b));
        if (ng.length) { first.before(...ng); moved = true; }
      }
    }
    if (!moved) return false;
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    first.scrollIntoView({ block: 'nearest' });
    return true;
  }

  /** 块选中态整体上移 / 下移一位 */
  moveSelection(dir) {
    return this._shiftBlocks(this.selectedBlocks(), dir);
  }

  /** 没有块选中时，移动光标所在的那一块（引用整组跟着走），光标留在块里。
   *  这是 Ctrl+Shift+↑/↓ 最常用的形态 —— 用户不会为了挪一行先去选块。 */
  moveCurrentBlock(dir) {
    if (this.blockSelSet.size) return this.moveSelection(dir);
    const block = this.currentBlock();
    if (!block || !this.root.contains(block)) return false;
    const group = this.bqGroupOf(block);
    const off = offsetIn(textEl(block));
    if (!this._shiftBlocks(group, dir)) return false;
    /* DOM 节点被整体搬走之后 Chromium 会把选区丢到 root，
       手动把光标放回原来的字位 —— 否则挪完一行就没法接着打字了 */
    if (off >= 0 && block.isConnected) setCaretOffset(textEl(block), off);
    return true;
  }

  /** 删除全部选中的块。光标落到原位置上方那一块末尾，删光了补一个空段落。 */
  deleteSelection() {
    const list = this.selectedBlocks();
    if (!list.length) return;
    const prev = list[0].previousElementSibling;
    const next = list[list.length - 1].nextElementSibling;
    this.clearBlockSel();
    for (const b of list) b.remove();
    const land = prev && prev.isConnected ? prev : (next && next.isConnected ? next : null);
    if (land && land.dataset.type === 'hr') this.selectBlock(land);
    else if (land) this.placeCaretEnd(land);
    else this.placeCaretStart(this.root.appendChild(mkPara('')));
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /** 拖拽要搬的块：手柄所在块在选中集里就搬整组，否则搬它自己（引用整组）。 */
  dragGroup(block) {
    if (!block) return [];
    if (this.blockSelSet.has(block)) return this.selectedBlocks();
    return this.bqGroupOf(block);
  }

  /** 把 list 整体搬到 target 之前 / 之后（拖拽松手时调用）。
   *  落点落在要搬的那组里面时不动 —— 那等于把组拆开再塞回去，没有意义。 */
  dropBlocks(list, target, after) {
    const nodes = (list || []).filter((b) => b && b.isConnected && this.root.contains(b));
    if (!nodes.length || !target || !this.root.contains(target)) return false;
    if (nodes.includes(target)) return false;
    /* 一次搬一个 DocumentFragment：逐个 insertBefore 会产生中间态，
       列表编号、引用成组这些「依赖相邻关系」的判定在中间态里会算错一次 */
    const frag = document.createDocumentFragment();
    for (const b of nodes) frag.appendChild(b);
    if (after) target.after(frag);
    else target.before(frag);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    return true;
  }

  clearBlockSel() {
    if (!this.blockSelSet.size && !this.blockSel) return;
    for (const b of this.blockSelSet) b.classList.remove('w-sel');
    this.blockSelSet.clear();
    const had = this.blockSel;
    this.blockSel = null;
    if (had && this.onBlockSelect) this.onBlockSelect(null);
  }

  currentBlock() {
    if (this.blockSel && this.blockSel.isConnected && this.root.contains(this.blockSel)) return this.blockSel;
    const sel = window.getSelection();
    if (sel.rangeCount) {
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      const b = el ? el.closest('.w-block') : null;
      if (b && this.root.contains(b)) { this.lastBlock = b; return b; }
      // 选区已经在编辑器里但不在任何块上 → 老老实实返回 null
      if (el && this.root.contains(el)) return null;
    }
    return this.lastBlock && this.root.contains(this.lastBlock) ? this.lastBlock : null;
  }

  currentCell() {
    const sel = window.getSelection();
    if (sel.rangeCount) {
      const node = sel.anchorNode;
      const el = node && (node.nodeType === 1 ? node : node.parentElement);
      const c = el ? el.closest('th,td') : null;
      if (c && this.root.contains(c)) { this.lastCell = c; return c; }
      // 光标从表格移回正文时要立刻失效，否则「表格命令」会打在旧表格上
      if (el && this.root.contains(el)) { this.lastCell = null; return null; }
    }
    return this.lastCell && this.root.contains(this.lastCell) ? this.lastCell : null;
  }

  /** 表格里光标停在哪一格 —— 用一颗 class 画描边。
      为什么不用 CSS 的 `td:focus`：单元格没有 tabindex，焦点永远在 root 上，
      那条规则一次都不会命中（2026-11-30 查过：点一格之后 activeElement 还是
      .wysiwyg）。以前屏幕上唯一的「状态」是悬停铺的灰底，用户报「整张表发灰」
      就是它。现在改成跟着光标走的一圈强调色描边：聚焦＝框，悬停＝更细的中性框，
      两者都不填底色。 */
  syncCellRing() {
    const cell = this.currentCell();
    if (cell === this._ringCell) return;
    if (this._ringCell) this._ringCell.classList.remove('w-cell-on');
    this._ringCell = cell && cell.classList ? cell : null;
    if (this._ringCell) this._ringCell.classList.add('w-cell-on');
  }

  placeCaretStart(block) {
    const t = textEl(block);
    if (t.firstChild && t.firstChild.nodeName === 'BR') return placeCaret(t, 0);
    setCaretOffset(t, 0);
  }

  placeCaretEnd(block) {
    const t = textEl(block);
    setCaretOffset(t, t.textContent.length);
  }

  /** 把光标放到指定块的首位或末尾（行首手柄用：菜单点完要回到原来那一行） */
  focusBlock(block, atEnd = false) {
    if (!block || !block.isConnected) return;
    this.root.focus();
    if (atEnd) this.placeCaretEnd(block);
    else this.placeCaretStart(block);
  }

  /** 在指定块之后插一个空段落并返回它（行首「+」插入新块用） */
  insertEmptyAfter(block) {
    const p = mkPara('');
    if (block && block.isConnected) block.after(p);
    else this.root.appendChild(p);
    return p;
  }

  /** 在指定块之前插一个空段落并返回它（出块要「插在块与下一块中间」） */
  insertEmptyBefore(block) {
    const p = mkPara('');
    block.before(p);
    return p;
  }

  isCaretAtStart(block) { return offsetIn(textEl(block)) === 0; }

  /**
   * 「看得见的最后一个字符之后」的字符偏移，以及末尾是不是藏着一条
   * **不生成可点击行**的裸 `\n`。出口（↓/→）与入口（↑）共用这一份判据。
   *
   * 尾部垫的零宽空格不算内容：代码块末行、空单元格都会垫一个当落脚点，
   * 若按 `textContent.length` 判，光标停在「abc」之后时 offset 是 3、长度是 4，
   * 判定为「还没到头」—— 于是 → 交给浏览器，它只是跨过那个看不见的字符，
   * 用户看到的是「按一下没反应，得按两下才出块」。
   *
   * code / math 的正文是带真换行的文本（white-space: pre-wrap）。末尾那个
   * `\n` 不生成可点击的行：光标最多停在它前面，浏览器也只肯把行尾点击
   * 映射到那里。1.2.7 修出块时在这里剥掉它；↑ 从块后一行往回进块时，
   * 浏览器找不到这条「上一行」的落点，会**整块跳过**落到更前面一块 ——
   * 同一个根因，两个方向都要读这份判据。
   *
   * 只忽略一个：再往前的每个 \n 都对应一条看得见的空行，光标能站上去，
   * 全剥掉会让用户在倒数第二行按 → 也出块。表格 / 引用 / 列表的换行是
   * `<br>` 或单元格边界，textContent 里没有裸 \n，不受影响。
   */
  visibleEnd(block) {
    const host = textEl(block);
    const raw = host.textContent;
    let end = raw.length;
    while (end > 0 && raw[end - 1] === ZWSP) end--;
    const type = block.dataset.type;
    const invisibleNL = (type === 'code' || type === 'math')
      && end > 0 && raw[end - 1] === '\n';
    if (invisibleNL) end--;
    return { host, end, invisibleNL };
  }

  /** 光标是不是停在**看得见的最后一个字符之后**（判据见 visibleEnd） */
  isCaretAtEnd(block) {
    const { host, end } = this.visibleEnd(block);
    return offsetIn(host) >= end;
  }

  /** 列表项 / 引用 / 段落里的「空」：连一个可见字符都没有，**且没有图片**。
      含图片的块不是空块（回车续项、退格删块、顶替空段都必须当它有内容）—— 旧判据
      只看正文文字，子列表项里贴一张图后按回车会被当成空项而 `setIndent(ind-1)`，
      整项莫名升成父级。 */
  isEmptyBlock(block) {
    const t = textEl(block);
    return isEmptyText(t) && !t.querySelector('img');
  }

  /* ---------------- 输入主流程 ---------------- */

  onInput() {
    if (this.silent || this.loading) return;
    /* 空文档提示必须**跟着每一次 input 即时退场**：打字路径走 queueFlush，
       要停手 400ms 才落账；原来只靠 flush 里的 syncEmptyHint 摘提示，连续打字
       时计时器被一路重置，正在打的字会和提示叠上好一阵。放在 composing 早退
       之前：输入法组字文本进 DOM 同样是 input 事件。 */
    this.syncEmptyHint();
    /* 开始输入（含输入法）就不再是「选中图片」状态：缩放框收起，光标停在图后，
       打出来的字正常落在图后面。resize 不走 input，拖手柄不会误清 */
    if (this.selImg) this.hideImgBox();
    if (this.composing) return;
    this.normalize(true);   // 只扫光标附近，见 normalize 的说明
    if (this.applyBlockRule()) { this.renumber(); this.queueFlush(); return; }   // 接管 = 结构变化，全量重排一次
    this.applyInlineRule();
    // 纯打字不 renumber：编号只随结构变化，结构路径都显式全量重排。
    // 万块级文档上全量扫一遍是每键几十毫秒，打字路径背不起。
    this.hCoalesce = true;
    this.queueFlush();
  }

  /**
   * 输入路径的 flush 延后到停手再执行。
   * 全量序列化（含 78k 块的签名校验）实测热缓存仍要 ~750ms，逐键执行必然卡顿；
   * 而它的三个用途（撤销快照、tab.content、自动保存）都只关心「最终内容」，
   * 停手 400ms 后同步一次即可。回车 / 格式命令等动作型入口仍走 flush()
   * 立即序列化，撤销粒度不受影响。
   */
  queueFlush() {
    if (this._flushTimer) clearTimeout(this._flushTimer);
    this._flushTimer = setTimeout(() => { this._flushTimer = 0; this.flush(); }, 400);
  }

  /* ---------------- 视口模式的全选 ----------------
   * DOM 里只放窗口那几十块，所以浏览器原生 Ctrl+A 只能选到窗口 —— 用户随后
   * 打字，就等于「只留下窗口内容」，窗口外的几万块被当成未选中而删掉。
   * 这里把「全选」提升成模型层的概念：选区铺满窗口（看得见），真动作由
   * beforeinput / copy / cut 接管，按整篇文档处理。
   */

  /**
   * 当前选区是不是**已经盖住**这个元素的内容。Ctrl+A 在代码块里分两步走
   * （先选块、再选全篇），靠它判断「已经走到第几步」——判据是选区本身，
   * 不记状态，用户中途点别处、切标签都不会残留。
   *
   * 用「覆盖」而不是「边界完全相同」：`selectNodeContents` 把边界放在元素上、
   * 我们手动选的时候放在文本节点上，(el, 0) 与 (firstText, 0) 在 DOM 里是
   * 同一个位置，但用 `=== 0` 比容易因为容器不同而判错（判错的表现是第二次
   * Ctrl+A 又选了一遍块，永远扩不到全文）。
   */
  _isWholeRange(el) {
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return false;
    const first = firstTextNode(el);
    const last = lastTextNode(el);
    if (!first || !last) return false;
    const a = document.createRange();
    a.setStart(first, 0);
    a.collapse(true);
    const b = document.createRange();
    b.setStart(last, last.nodeValue.length);
    b.collapse(true);
    const r = sel.getRangeAt(0);
    return r.compareBoundaryPoints(Range.START_TO_START, a) <= 0
      && r.compareBoundaryPoints(Range.END_TO_END, b) >= 0;
  }

  /** 整篇全选（非视口模式）。不交给浏览器，理由见 handleKey 里 Ctrl+A 的注释 */
  _selectAllDom() {
    const kids = this.root.children;
    if (!kids.length) return;
    const r = document.createRange();
    /* 顺序有讲究：selectNodeContents 会重置整个 range，先圈末块再拉回起点 */
    r.selectNodeContents(kids[kids.length - 1]);
    r.setStart(textEl(kids[0]), 0);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  }

  /** 选区是否仍然覆盖「整个窗口」（用户一旦点别处 / 收窄选区就作废） */
  _selAllHeld() {
    if (!this.virtual || !this.records) return false;
    const kids = this.root.children;
    if (!kids.length) return false;
    const sel = window.getSelection();
    if (!sel.rangeCount || sel.isCollapsed) return false;
    const a = document.createRange();
    a.setStart(textEl(kids[0]), 0);
    a.collapse(true);
    const b = document.createRange();
    b.selectNodeContents(kids[kids.length - 1]);
    b.collapse(false);
    const r = sel.getRangeAt(0);
    /* START_TO_START ≤ 0：选区起点不晚于首块开头；END_TO_END ≥ 0：终点不早于末块末尾 */
    return r.compareBoundaryPoints(Range.START_TO_START, a) <= 0
      && r.compareBoundaryPoints(Range.END_TO_END, b) >= 0;
  }

  _selectAllVirtual() {
    const kids = this.root.children;
    if (!kids.length) return;
    const r = document.createRange();
    /* 顺序有讲究：selectNodeContents 会**重置整个 range**（起点也跟着变成该节点开头），
       所以必须先圈住末块，再把起点往回拉到首块开头。反过来写，选区就只剩最后一块。 */
    r.selectNodeContents(kids[kids.length - 1]);
    r.setStart(textEl(kids[0]), 0);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    this._selAll = true;
    this.root.focus({ preventScroll: true });
  }

  /** 整篇替换：重建文档，并让撤销一步回到替换前 */
  _replaceWholeDoc(text) {
    this._selAll = false;
    const prev = this.toMarkdown();
    /* 替换前的状态要先按当前模式存好快照 —— render 之后旧记录就没了 */
    const before = this.virtual && this.records
      ? { recs: this.records.slice(), trail: this.trailingNewline, caret: null }
      : { md: prev, caret: null };
    this.lastBlock = null;
    this.render(text, { blockIndex: 0, offset: 0 });
    if (prev !== text) {
      const after = this.virtual && this.records
        ? { recs: this.records.slice(), trail: this.trailingNewline, caret: null }
        : { md: text, caret: null };
      this.history = [before, after];
      this.hIndex = 1;
      this.hBytes = snapSize(before) + snapSize(after);
    }
    this._edited = true;
    this.flush();
  }

  onBeforeInput(e) {
    /* beforeinput 是「真的要写入了」的最后一道口子：IME 组字、粘贴、
       以及不经过 keydown 的输入都从这里进。此时才把块后那一行建出来。 */
    if (this.gapAfter) {
      const t = e.inputType || '';
      if (t === 'insertParagraph' || t === 'insertLineBreak') {
        e.preventDefault();
        this.materializeGap();
        return;
      }
      if (t.startsWith('insert')) this.materializeGap();
      else this.clearGapAfter();
    }
    /* 选中文字后打反引号：浏览器会**用 ` 直接替换整个选区**，选中的字当场就没了。
       用户的意思显然是「把这段变成行内码」—— 走格式按钮同一条路（已选中码时
       自然就变成取消）。代码块 / 公式块里不接管：那儿反引号就是普通字符。 */
    if (e.inputType === 'insertText' && e.data === '`' && !e.isComposing) {
      const sel = window.getSelection();
      if (sel.rangeCount && !sel.isCollapsed && this.root.contains(sel.anchorNode)) {
        const blk = this.currentBlock();
        const ty = blk ? blk.dataset.type : '';
        if (ty !== 'code' && ty !== 'math') {
          e.preventDefault();
          this.toggleInline('code');
          return;
        }
      }
    }
    if (!this._selAll) return;
    if (!this._selAllHeld()) { this._selAll = false; return; }
    const t = e.inputType || '';
    if (t === 'insertText' || t === 'insertReplacementText') {
      e.preventDefault();
      this._replaceWholeDoc(e.data || '');
      return;
    }
    if (t === 'insertFromPaste' || t === 'insertFromDrop') {
      e.preventDefault();
      const dt = e.dataTransfer;
      this._replaceWholeDoc(dt ? dt.getData('text/plain') : '');
      return;
    }
    if (t === 'insertParagraph' || t === 'insertLineBreak') {
      e.preventDefault();
      this._replaceWholeDoc('\n');
      return;
    }
    if (t.indexOf('delete') === 0) {
      e.preventDefault();
      this._replaceWholeDoc('');
    }
  }

  onCopy(e, isCut) {
    if (!this._selAll) return;
    if (!this._selAllHeld()) { this._selAll = false; return; }
    /* 拿不到剪贴板就别放行：剪切会退化成「只删窗口」，那是丢数据的第二种走法 */
    if (!e.clipboardData) { e.preventDefault(); return; }
    const md = this.toMarkdown();
    e.clipboardData.setData('text/plain', md);
    e.preventDefault();
    this._selAll = false;
    if (isCut) this._replaceWholeDoc('');
  }

  flush() {
    if (this.silent || this.loading) return;
    if (this._flushTimer) { clearTimeout(this._flushTimer); this._flushTimer = 0; }
    /* 文档变了，重复块的标记就作废（再标也不对：块已经不是一个字的了）。
       放在 flush 里而不是 input 里，是因为所有改动路径最后都走这里。 */
    this.clearDuplicates();
    this._edited = true;
    this.syncEmptyHint();
    const md = this.toMarkdown();
    this.pushHistory(md);
    this.onChange(md);
  }

  /** 空文档（只有一个空段落）时给一行淡提示：新建之后不是一块白板。
   *  判据放在 flush / render 之后，而不是靠 CSS 的 :empty —— 空段落里有 <br>，
   *  它永远不是 :empty。 */
  syncEmptyHint() {
    const kids = this.root.children;
    const only = kids.length === 1 ? kids[0] : null;
    const empty = !!only && (only.dataset.type || 'p') === 'p' && this.isEmptyBlock(only);
    const had = this.root.classList.contains('w-empty-doc');
    if (empty !== had) this.root.classList.toggle('w-empty-doc', empty);
    /* 文案挂在**块**上，不是 root：::before 的 attr() 只读它自己所属元素的
       属性，写在 root 上取不到。
       ⛔ 别在 empty === had 时提前返回：块被 normalize / 规则替换成新元素时
       class 状态没变（都空），新块却没带 data-ph，提示会空着。 */
    if (empty) {
      const ph = tt('输入 / 唤起块菜单，或直接开始写');
      if (only.dataset.ph !== ph) only.dataset.ph = ph;
    } else if (only && only.dataset.ph) {
      delete only.dataset.ph;
    }
  }

  /* ---------------- DOM 规范化 ---------------- */

  /**
   * 块里除了 .w-text，偶尔会多出浏览器自己塞的节点。最常见的是**选中整行文字
   * 后按删除**：Chromium 会把内容清空，却在 .w-text 外面留一个孤立的 <br>。
   * 那个 <br> 会撑出一整行高度，于是标题下面那条装饰线看起来"凭空往下移了一行"。
   * 这里把它扫掉；万一游离节点里真有文字，就并回 .w-text，不丢内容。
   */
  sweepBlock(b, t) {
    const keep = (n) => n.nodeType === 1
      && (n.classList.contains('w-li-marker')
        || n.classList.contains('w-codebar')
        || n.classList.contains('w-hash')
        || n.classList.contains('w-co-head')
        || n.tagName === 'INPUT');
    const before = [];
    const after = [];
    let seen = false;
    for (const n of [...b.childNodes]) {
      if (n === t) { seen = true; continue; }
      if (keep(n)) continue;
      (seen ? after : before).push(n);
    }
    if (!before.length && !after.length) return;

    const absorb = (list, atStart) => {
      // 从后往前插，保证多节点时顺序不乱
      for (const n of atStart ? [...list].reverse() : list) {
        if (n.nodeType === 1 && n.tagName === 'BR') { n.remove(); continue; }
        if (n.nodeType === 3) {
          if (!n.nodeValue || !n.nodeValue.trim()) { n.remove(); continue; }
          t.insertBefore(n, atStart ? t.firstChild : null);
          continue;
        }
        if (n.nodeType !== 1) { n.remove(); continue; }
        // 有内容的容器：把孩子搬进去，容器本身丢掉
        while (n.firstChild) t.insertBefore(n.firstChild, atStart ? t.firstChild : null);
        n.remove();
      }
    };
    absorb(before, true);
    absorb(after, false);
  }

  /**
   * 规范化 DOM。**不改块类型** —— 空标题的降级只在解析阶段做（见 parseMarkdown），
   * 这里的判据是「同一份 DOM 渲染两遍必须一模一样」，不能带任何取舍性质的改写。
   *
   * @param local true = 只扫光标块与左右邻块。击键路径必须传 true：
   *   浏览器塞的游离节点、重复的 .w-text 只会在刚编辑过的地方冒出来，
   *   而全量扫一遍 600 个块 + 每块 sweepBlock，是单次击键最大的一块开销。
   *   远处的问题留给下一次全量（粘贴 / 换块）。
   */
  normalize(local = false) {
    const caret = this.currentBlock();
    /* 选区快照：下面会搬动文本节点（sweepBlock 把浏览器塞到块里的游离文字
       并回 .w-text、顶层游离节点包段落）。Chromium 会在 insertBefore 搬走
       承载选区的文本节点时把选区边界**退化成块元素上的 (block, 0)** ——
       表现为输入法确认后光标跑到文字前面（整行选中含粗体/行内码等行内元素
       再输入时必现）。收尾时若原边界还在文档里且当前选区已不是它，就放回去。
       ⛔ 不能反过来「当前选区在 .w-text 里就不管」：退化后的 (block, 0) 也
       可能被浏览器挂到刚建好的 .w-text 上，一样看着像在字前。normalize 自己
       不主动挪光标（空壳那个分支用 caretMark 单独摆），所以这里恢复是安全的。 */
    const sel0 = window.getSelection();
    const snap = sel0 && sel0.rangeCount
      ? { an: sel0.anchorNode, ao: sel0.anchorOffset, fn: sel0.focusNode, fo: sel0.focusOffset }
      : null;
    const near = caret
      ? [caret.previousElementSibling, caret, caret.nextElementSibling].filter(Boolean)
      : null;
    const scope = local && near ? near : [...this.root.childNodes];

    // 顶层游离节点（浏览器偶尔会造出 div/br/text）→ 包成段落
    for (const n of scope) {
      if (n.nodeType === 1 && n.classList.contains('w-block')) continue;
      if (n.nodeType === 3 && !n.nodeValue.trim()) { n.remove(); continue; }
      const p = mkPara('');
      const pt = textEl(p);
      pt.innerHTML = '';
      if (n.nodeType === 3) pt.textContent = n.nodeValue;
      else while (n.firstChild) pt.appendChild(n.firstChild);
      n.replaceWith(p);
    }

    const blocks = local && near
      ? near.filter((b) => b.nodeType === 1 && b.classList.contains('w-block'))
      : [...this.root.children];

    for (const b of blocks) {
      const type = b.dataset.type;
      if (type === 'table' || type === 'hr') continue;
      let t = b.querySelector('.w-text');
      if (!t) {
        /* 先建**空**的 .w-text：mkText('') 自带占位 <br>，sweepBlock 把浏览器
           塞在块里的文字并进来后那个 <br> 会留在字后（多出一行高），而收尾的
           ensurePlaceholder 看到有字了不会再动它。空块由 ensurePlaceholder 兜底 */
        t = document.createElement('span');
        t.className = 'w-text';
        b.appendChild(t);
      }
      this.sweepBlock(b, t);
      /* ⛔ 这里不许加「块是空的又是个标题就降级」。删光标题里的字，用户的意思
         多半是「重写这个标题」，不是「不要标题了」；击键路径走过来就会把类型当场
         抹掉。空标题降级只在解析阶段做一次（parseMarkdown / 大文档 records 两条
         路径，见「跳过全量扫描」的说明），退出类型只有退格与回车两条显式的路。 */
      // 清掉空的行内包裹（删字后常见的 <strong></strong>）。
      // 判空必须忽略零宽空格 —— contenteditable 会往空元素里塞 \u200b 当落脚点，
      // 有它在 textContent 就不为空，于是这个 <strong> 活下来，
      // 接下来打的字全被它包成粗体（表现为「删光重打还是粗的」）。
      const blankInline = (el) => !el.textContent.replace(/\u200b/g, '') && !el.querySelector('img');
      const r0 = window.getSelection();
      const caret0 = r0 && r0.rangeCount ? r0.getRangeAt(0) : null;
      /* 光标正夹在空壳里时不能删完壳再 `setCaretOffset(t, 0)` —— 那会把光标
         甩回块首（长段落里写着写着光标一下跑到最前面）。原位置留一个注释
         节点当书签，等空壳清完按书签算偏移，落回壳原来的位置。 */
      let caretMark = null;
      t.querySelectorAll('strong,em,code,del,b,i,strike,a').forEach((el) => {
        if (!blankInline(el)) return;
        if (caret0 && el.contains(caret0.startContainer)) {
          if (!caretMark) { caretMark = document.createComment(''); el.replaceWith(caretMark); }
          else el.remove();
          return;
        }
        el.remove();
      });
      /* 行内码只能一层。粘贴的富文本、旧版本留下的 <code><code>x</code></code>
         会被序列化成双反引号，再打开就变成「反引号显示在字面上」的错乱。
         入口（toggleInline）已经收敛，这里兜住所有别的来路。 */
      t.querySelectorAll('code code').forEach((inner) => {
        const parent = inner.parentNode;
        while (inner.firstChild) parent.insertBefore(inner.firstChild, inner);
        inner.remove();
      });
      // 相邻同标签合并，避免 **a****b**
      /* code 也要合并：两个行内码紧挨着在 Markdown 里无法表达 —— 闭合串和下一个
         开串会粘成更长的串，读回来变成「一条码、内容里多两个反引号」。
         视觉上两条相邻的码本来就挨着，合并成一条看不出差别。 */
      for (const el of [...t.children]) {
        const prev = el.previousElementSibling;
        if (!prev || prev.nodeName !== el.nodeName) continue;
        if (!['STRONG', 'EM', 'DEL', 'B', 'I', 'STRIKE', 'CODE'].includes(el.nodeName)) continue;
        while (el.firstChild) prev.appendChild(el.firstChild);
        el.remove();
      }
      if (type === 'code') {
        if (!t.textContent) t.innerHTML = '<br>';
      } else {
        ensurePlaceholder(t);
      }
      // 删掉的空壳如果正夹着光标，按书签把它放回壳原来的位置
      if (caretMark) {
        const pre = document.createRange();
        pre.selectNodeContents(t);
        pre.setEndBefore(caretMark);
        const off = pre.toString().length;
        caretMark.remove();
        setCaretOffset(t, off);
      }
    }

    if (!this.root.firstElementChild) this.root.appendChild(mkPara(''));

    if (snap && snap.an && snap.fn && snap.an.isConnected && snap.fn.isConnected
      && this.root.contains(snap.an) && this.root.contains(snap.fn)) {
      const s = window.getSelection();
      const same = s.rangeCount && s.anchorNode === snap.an && s.anchorOffset === snap.ao
        && s.focusNode === snap.fn && s.focusOffset === snap.fo;
      if (!same) {
        try { s.setBaseAndExtent(snap.an, snap.ao, snap.fn, snap.fo); } catch { /* 节点已不可用 */ }
      }
    }
  }

  /* ---------------- 输入即转换（Markdown 语法糖） ---------------- */

  /**
   * 段首输入 "# " / "- " / "1. " / "> " / "```" / "- [ ] " 立刻转成对应块。
   *
   * 判据是「光标之前这一小段文字」（mark），不是整行 —— 光标可以停在已有文字
   * 的正前方，只敲标记，标记后面的文字原样留在新块里。于是「先写内容再补 #」
   * 和「先打 # 再写内容」是同一件事。
   * 搬运后半段用 Range 取 DOM 片段而不是 textContent，行内样式（**粗体**、
   * 链接、行内码）才不会被抹平。
   */
  applyBlockRule() {
    const block = this.currentBlock();
    if (!block) return false;
    if (block.dataset.type === 'bq') {
      /* 引用行里直接敲 [!info] 空格：本行升级为提示块，光标后的文字当标题
         （GitHub 习惯写法 > [!info] 标题）。只对引用行放行，其余块维持原路 */
      const sel0 = window.getSelection();
      if (!sel0.rangeCount || !sel0.isCollapsed) return this.upgradeTaskItem(block);
      const bt = textEl(block);
      if (!bt.contains(sel0.getRangeAt(0).startContainer)) return this.upgradeTaskItem(block);
      const mark = (bt.textContent || '').slice(0, offsetIn(bt));
      const m = mark.match(/^\[!(info|warning|danger|success|note|tip|important|caution)\]\s$/i);
      if (!m) return this.upgradeTaskItem(block);
      const r = sel0.getRangeAt(0);
      const tail = document.createRange();
      tail.setStart(r.endContainer, r.endOffset);
      tail.setEnd(bt, bt.childNodes.length);
      const title = tail.toString().replace(/\u200b/g, '').trim();
      const nb = mkQuote('', +block.dataset.indent || 0, normalizeCallout(m[1]), title);
      block.replaceWith(nb);
      /* 提示块要整组同色：本行升级成提示块之后，同组下面的普通引用行
         一并染成续行色（与 parseMarkdown 尾部那段的规则一致） */
      this.markCoFollow(nb, nb.dataset.callout);
      this.placeCaretStart(nb);
      this.hCoalesce = false;
      this.flush();
      return true;
    }
    if (block.dataset.type !== 'p' && block.dataset.type !== 'lc') return this.upgradeTaskItem(block);
    const t = textEl(block);
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const here = sel.getRangeAt(0);
    if (!t.contains(here.startContainer)) return false;
    const text = t.textContent;
    if (!text) return false;
    const off = offsetIn(t);
    const mark = text.slice(0, off);
    if (!mark || mark.length > 16) return false;

    /** 光标之后的文字搬进新块，光标落在它前面 */
    const takeover = (nb) => {
      const r = document.createRange();
      r.setStart(here.startContainer, here.startOffset);
      r.setEnd(t, t.childNodes.length);
      if (!r.collapsed) {
        const frag = r.extractContents();
        // 空段落里那个占位 <br> 不能跟着搬 —— 新块自己会补一个，
        // 多出来的一行高会把后续的回车拆分算歪。
        for (const n of [...frag.childNodes]) {
          if (n.nodeType === 1 && n.tagName === 'BR') n.remove();
        }
        const hasContent = [...frag.childNodes].some((n) => n.nodeType === 1
          || (n.nodeValue || '').replace(/[\s\u200b]/g, ''));
        if (hasContent) {
          const nt = textEl(nb);
          nt.innerHTML = '';
          nt.appendChild(frag);
        }
      }
      block.replaceWith(nb);
      // 紧跟着上一条引用敲 "> " 转出来的 = 新的独立引用。不打标记的话
      // .w-bq + .w-bq 的紧凑规则会把它粘进上面的框（视觉连体、序列化并段）
      if (nb.dataset.type === 'bq') {
        const pb = nb.previousElementSibling;
        if (pb && pb.dataset && pb.dataset.type === 'bq') nb.dataset.bqStart = '1';
        /* 反过来：在引用**上方**一行敲出来的引用，下面的引用自己不打标就会被
           当成这条的续行，两条并成一框（存盘也并段）。引用组两边都要断开 */
        const nx = nb.nextElementSibling;
        if (nx && nx.dataset && nx.dataset.type === 'bq' && !nx.dataset.bqStart) nx.dataset.bqStart = '1';
      }
      this.placeCaretStart(nb);
      this.hCoalesce = false;
      this.renumber();
      this.flush();
      return true;
    };

    // --- / *** / ___ → 分割线（只有整行就这些字符时才触发）
    if (mark === text && /^(-{3,}|\*{3,}|_{3,})$/.test(mark)) {
      const hr = mkHr();
      block.replaceWith(hr);
      /* 逐字敲出来的线：落脚点就在它下面那一行，转完直接能接着写。
         ⛔ 不能借菜单插入那条 selectBlock(hr)：_afterBlockSel 把 Range 钉在
         线的上一个子节点索引上，光标看着停在线前，接着打字在文末会被吞、
         有下文会落进上面那块，还得再按一次键才解除选中态。
         块选中态留给「菜单插入 / Ctrl·Shift+手柄 / 退格删线」这些场景。 */
      const next = hr.nextElementSibling;
      const p = next && (next.dataset.type || 'p') === 'p' && this.isEmptyBlock(next)
        ? next : this.insertEmptyAfter(hr);
      this.placeCaretStart(p);
      this.hCoalesce = false;
      this.flush();
      return true;
    }

    /* 子内容块里敲列表标记：新项跟当前子内容同级（不退到顶格） */
    const baseInd = block.dataset.type === 'lc' ? Math.min(MAX_INDENT, +(block.dataset.indent || 0)) : 0;
    const rules = [
      [/^(#{1,6})\s$/, (m) => mkHeading(m[1].length)],
      /* 空格才是触发条件，单看 ``` 就转的话语言名会被吃掉：
         打到第三个反引号时块已经变成代码块，紧接着敲的 js 只能落在正文里。
         不带空格的写法（```js + 回车）由 handleEnter 接住。 */
      [/^```([\w#+.-]*)\s$/, (m) => mkCode('', m[1] || '')],
      [/^>\s$/, () => mkQuote('')],
      /* [!info] 这类标记 + 空格 → 提示块。> 开头的走上面那条，所以这里不用带 >；
         文件里来的 > [!info] 由 parseMarkdown 认 */
      [/^\[!(info|warning|danger|success|note|tip|important|caution)\]\s$/i,
        (m) => mkQuote('', 0, normalizeCallout(m[1]), '')],
      [/^([-*+])\s\[([ xX])\]\s$/, (m) => mkLi('task', '', baseInd, m[2].toLowerCase() === 'x')],
      [/^([-*+])\s$/, () => mkLi('ul', '', baseInd)],
      [/^(\d{1,9})[.)]\s$/, (m) => mkLi('ol', '', baseInd, false, parseInt(m[1], 10) || 1)],
    ];

    for (const [re, build] of rules) {
      const m = mark.match(re);
      if (!m) continue;
      return takeover(build(m));
    }
    return false;
  }

  /**
   * 无序项里接着打 "[ ] "（或 "[x] "）就升级成任务项。
   *
   * 逐字输入时 "- " 会先把段落变成无序列表，后面那截 "[ ] " 就再也碰不到
   * 段首规则了（此时块已经不是 p）—— 表现为一个圆点后面跟着字面的 "[ ]"，
   * 任务列表只能靠「粘贴整行」或格式菜单才做得出来。
   */
  upgradeTaskItem(block) {
    if (block.dataset.type !== 'li' || block.dataset.list !== 'ul') return false;
    const t = textEl(block);
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const here = sel.getRangeAt(0);
    if (!t.contains(here.startContainer)) return false;
    const off = offsetIn(t);
    const m = t.textContent.slice(0, off).match(/^\[([ xX])\]\s$/);
    if (!m) return false;

    const nb = mkLi('task', '', Number(block.dataset.indent) || 0, m[1].toLowerCase() === 'x');
    const nt = textEl(nb);
    const r = document.createRange();
    r.setStart(here.startContainer, here.startOffset);
    r.setEnd(t, t.childNodes.length);
    if (!r.collapsed) {
      const frag = r.extractContents();
      // 空项里那个占位 <br> 别搬过去，否则任务项开头多一个空行
      for (const n of [...frag.childNodes]) {
        if (n.nodeType === 1 && n.tagName === 'BR') n.remove();
      }
      if ([...frag.childNodes].some((n) => n.nodeType === 1
        || (n.nodeValue || '').replace(/[\s\u200b]/g, ''))) {
        nt.innerHTML = '';
        nt.appendChild(frag);
      }
    }
    block.replaceWith(nb);
    this.placeCaretStart(nb);
    this.hCoalesce = false;
    this.renumber();
    this.flush();
    return true;
  }

  /** 行内标记：输入到收尾符时立刻变成真正的样式 */
  applyInlineRule() {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const range = sel.getRangeAt(0);
    const node = range.startContainer;
    const off = range.startOffset;
    if (node.nodeType !== 3 || off === 0) return false;
    const parent = node.parentElement;
    if (!parent) return false;
    const textWrap = parent.closest('.w-text');
    if (!textWrap || textWrap.classList.contains('w-code') || textWrap.classList.contains('w-tex')) return false;

    const before = node.nodeValue.slice(0, off);
    const rest = node.nodeValue.slice(off);

    /* 反引号的**另一种输入顺序**：先把收尾符打在段末，再回头补开头那个。
       光标这时停在段首、前面只有一个孤零零的开启符，闭合符还在光标后面 ——
       只看 before 的规则永远碰不到它，用户看到的就是「手动打反引号不生效」。

       ⛔ 必须要求光标前**再没有别的反引号**（lead 里没有），否则在一段字面
       反引号中间打字会把后面一大截顺手吞成码。
       ⛔ 只认行内码：粗体 / 删除线要两头各打两个字符，路径不一样，先不扩大。 */
    if (!parent.closest('code') && before.charCodeAt(off - 1) === 96) {
      const lead = before.slice(0, -1);
      if (lead.indexOf('`') < 0) {
        const j = rest.indexOf('`');
        const content = j > 0 ? rest.slice(0, j) : '';
        if (content && content.indexOf('\n') < 0) {
          const el = document.createElement('code');
          el.textContent = content;
          this.placeInlineAt(node, off - 1, off + j + 1, el);
          return true;
        }
      }
    }

    const rules = [
      { re: /\*\*([^*\n]+)\*\*$/, tag: 'strong' },
      { re: /__([^_\n]+)__$/, tag: 'strong' },
      { re: /~~([^~\n]+)~~$/, tag: 'del' },
      { re: /==([^=\n]+)==$/, tag: 'mark' },
      { re: /`([^`\n]+)`$/, tag: 'code' },
      { re: /!\[([^\]\n]*)\]\(([^)\s]+)\)$/, img: true },
      { re: /\[([^\]\n]+)\]\(([^)\s]+)\)$/, link: true },
      { re: /(?<![*\w])\*([^*\n]+)\*$/, tag: 'em' },
      { re: /(?<![_\w])_([^_\n]+)_$/, tag: 'em' },
    ];

    for (const rule of rules) {
      const m = before.match(rule.re);
      if (!m) continue;
      // 已经在该标签里就不再嵌套（比如在粗体里再打 **）
      if (rule.tag && parent.closest(rule.tag)) continue;
      if (rule.link && parent.closest('a')) continue;

      const start = off - m[0].length;

      let el;
      if (rule.img) {
        el = document.createElement('img');
        el.className = 'w-img';
        el.setAttribute('data-src', m[2]);
        el.setAttribute('src', resolveDocImg(m[2], docDir));
        el.setAttribute('alt', m[1] || '');
      } else if (rule.link) {
        el = document.createElement('a');
        el.setAttribute('href', m[2]);
        el.textContent = m[1];
      } else {
        el = document.createElement(rule.tag);
        el.textContent = m[1];
      }
      this.placeInlineAt(node, start, off, el);
      return true;
    }
    return false;
  }

  /**
   * 把文本节点里的 `[start, end)` 换成 `el`，在它后面补一个零宽空格垫片，
   * 光标摆到垫片之后。
   *
   * 垫片是关键的：不补的话 Chromium 会把紧接着打的字继续塞进刚建的元素里
   * （看起来就像粗体 / 行内码没结束），序列化出来成了 `**粗 尾**`。
   * 浏览器在这个 input 事件收尾时还会再修一次选区，所以延后一个微任务再摆一次。
   */
  placeInlineAt(node, start, end, el) {
    const r = document.createRange();
    r.setStart(node, start);
    r.setEnd(node, end);
    r.deleteContents();
    r.insertNode(el);

    /* 紧挨着的行内码不能再起一条：Markdown 表达不了（闭合串会和下一个开串
       粘成更长的串，读回来变成「一条码、内容里多两个反引号」）。并进已有的
       那一条 —— 视觉上两条相邻的码本来就挨着，看不出差别。 */
    if (el.tagName === 'CODE') {
      const prev = el.previousElementSibling;
      if (prev && prev.nodeName === 'CODE') {
        const frag = document.createDocumentFragment();
        while (prev.firstChild) frag.appendChild(prev.firstChild);
        el.insertBefore(frag, el.firstChild);
        prev.remove();
      }
      const next = el.nextElementSibling;
      if (next && next.nodeName === 'CODE') {
        while (next.firstChild) el.appendChild(next.firstChild);
        next.remove();
      }
    }

    const tail = document.createTextNode(ZWSP);
    el.after(tail);
    const at = document.createRange();
    at.setStart(tail, 1);
    at.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(at);
    queueMicrotask(() => {
      const s2 = window.getSelection();
      if (!s2.rangeCount || !tail.parentNode) return;
      s2.removeAllRanges();
      s2.addRange(at);
    });
  }

  /* ---------------- 键盘 ---------------- */

  /**
   * 块选中态的按键。返回 true 表示这一下已经消费，
   * 调用方别再往下派发 —— document capture 与 root 的 handleKey 共用这一份。
   */
  handleBlockSelKey(e) {
    if (!this.blockSel || !this.blockSel.isConnected) return false;
    const b = this.blockSel;
    const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
    /* 整组上移/下移：Ctrl+Shift+↑/↓（Notion 同款）。放在最前面 ——
       它带修饰键，下面的 plain 分支都不会命中，但必须抢在浏览器
       「Ctrl+Shift+↑ 扩展选区到文档头」之前。 */
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      e.preventDefault();
      this.moveSelection(e.key === 'ArrowUp' ? -1 : 1);
      return true;
    }
    if (plain && (e.key === 'Backspace' || e.key === 'Delete')) {
      e.preventDefault();
      this.deleteSelection();
      return true;
    }
    if (e.key === 'Escape' || e.key === 'Tab') {
      e.preventDefault();
      this.clearBlockSel();
      return true;
    }
    /* 其余按键一律「退出选中 + 光标回到锚块末尾」。
       以前这里还有「打字整组被顶掉」和「方向键先收缩到端点」两支，都去掉了：
       前者靠 keydown 判 e.key.length === 1，输入法组合期（isComposing / key
       是 Process）命不中，字会落到块选中用的那个折叠假 Range 上 —— 用户看到
       的是「没替换，反而在下面多出字符」。删十块的入口留 Delete 和右键菜单
       就够，不必再赌一次输入法。 */
    this.clearBlockSel();
    if (b && b.isConnected) this.focusBlock(b, true);
    return false;
  }

  handleKey(e) {
    if (this.loading) { e.preventDefault(); return; }   // 大文档分块载入期间不响应
    /* 229 = VK_PROCESSKEY：输入法组字期间的按键。真机上某些输入法的确认键
       （回车/空格/数字）keydown 到达时 isComposing 已经是 false，只剩 229 ——
       不拦会把回车当拆段、Tab 当缩进，光标当场跳去别的块。app.js 的斜杠面板、
       compare 的按键都按同一个判据拦。 */
    if (e.isComposing || e.keyCode === 229) return;
    if (this.handleBlockSelKey(e)) return;

    /* Ctrl+Shift+↑/↓：整块移动（Notion 同款）。有块选中时上面已经消费掉了，
       这里管「光标在块里、没选块」这条更常用的路。表格里不接管 ——
       那里的上下是在格子间走，搬走整张表不是用户的意思。 */
    if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
      if (!this.currentCell()) {
        e.preventDefault();
        this.moveCurrentBlock(e.key === 'ArrowUp' ? -1 : 1);
        return;
      }
    }

    /* 出块时记下的「块后还缺一行」，只在用户真的要写入时才兑现。
       方向键 / 退格 / Tab / 快捷键一律让它失效 —— 移动光标不该改文档。 */
    if (this.gapAfter) {
      const plain = !e.ctrlKey && !e.metaKey && !e.altKey;
      if (plain && e.key === 'Enter') {
        const p = this.materializeGap();
        if (p) { e.preventDefault(); return; }   // 这一下回车就是「插一个空行」
      } else if (plain && e.key.length === 1) {
        /* 不 preventDefault：先把空段落和光标放好，浏览器随后把这个字符
           输进刚放好的位置，不会写进下一块的正文。 */
        this.materializeGap();
      } else if (e.key === 'Process' || e.key === 'Unidentified' || e.key === 'Dead') {
        /* IME 起手键：状态留给 compositionstart，那里才是组字的起点 */
      } else {
        this.clearGapAfter();
      }
    }
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const block = this.currentBlock();
    const cell = this.currentCell();

    // 撤销 / 重做 / 行内格式
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      /* Typora 式「强制插入新行」：只在带边界块的末尾生效（见 insertLineBelow）。
         不在末尾也 preventDefault —— 不让浏览器把 Ctrl+Enter 当成一次普通换行
         写进代码块里，那会变成「按了却悄悄改了文档」。 */
      if (k === 'enter') {
        e.preventDefault();
        this.insertLineBelow();
        return;
      }
      if (k === 'a') {
        /* 代码块里 Ctrl+A = 选中**这一块自己的代码**（编辑器里的共识：想改一段
           代码时先全选它）。再按一次才扩到整篇 —— 判据是「选区是不是已经盖住
           这块」，不是记状态，所以用户中途点别处也不会残留。

           全篇这一下**自己选、不交给浏览器**：WebView2 里在「已选中某个内联块」
           之后执行 SelectAll，会把选区整块吃掉（实测 `execCommand('selectAll')`
           返回 true 而选区变空，anchor 从 SPAN 掉回 #text、collapsed）。 */
        const code = block && block.dataset.type === 'code'
          ? block.querySelector('.w-code') : null;
        const inCode = code && !this._isWholeRange(code);
        e.preventDefault();
        if (inCode) {
          /* 边界落在**文本节点**上，不是元素上：元素边界会让下一次的全选
             把自己吃掉（同上），也让「已经选满了没有」难以判断 */
          const r = document.createRange();
          const first = firstTextNode(code);
          const last = lastTextNode(code);
          if (first && last) { r.setStart(first, 0); r.setEnd(last, last.nodeValue.length); }
          else r.selectNodeContents(code);
          sel.removeAllRanges();
          sel.addRange(r);
          return;
        }
        if (this.virtual && this.records) this._selectAllVirtual();
        else this._selectAllDom();
        return;
      }
      if (k === 'z') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
      if (k === 'y') { e.preventDefault(); this.redo(); return; }
      if (k === 'b') { e.preventDefault(); this.toggleInline('strong'); return; }
      if (k === 'i') { e.preventDefault(); this.toggleInline('em'); return; }
      return;
    }
    if (e.altKey || e.metaKey) return;

    if (e.key === 'Tab') return this.handleTab(e, block, cell);
    if (e.key === 'Enter') return this.handleEnter(e, block, cell);
    if (e.key === 'Backspace') return this.handleBackspace(e, block, cell);
    if (e.key === 'Delete') return this.handleDelete(e, block, cell);
    /* → 也要过这里：表格右下角和代码块末行没有它就走不出去 */
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'ArrowRight') {
      return this.handleArrow(e, block, cell);
    }
  }

  handleTab(e, block, cell) {
    if (cell) {
      e.preventDefault();
      this.moveCell(e.shiftKey ? -1 : 1);
      return;
    }
    if (block && block.dataset.type === 'li') {
      e.preventDefault();
      const ind = +block.dataset.indent || 0;
      if (e.shiftKey) {
        if (ind > 0) this.setIndent(block, ind - 1);
        else this.toParagraph(block, 0);
        return;
      }
      if (ind >= MAX_INDENT) return;
      /* Tab 的两种意思：
         ① 前一项就在同一层或更深（有「上一项」可以当父）→ 缩进一级变子列表，
            和一直以来的行为一致；
         ② 自己已在子级、而前一项比它浅（这一层下面没有别的项可当父）→ 再按
            Tab 不再凭空造出更深的孤儿层级，而是把这一项取消编号、变成上一项
            的子内容块（用户说的「下一项 Tab 后，再按一个 Tab 改内容块」）。 */
      const prevLv = this.prevListLevel(block);
      if (prevLv >= ind) { this.setIndent(block, ind + 1); return; }
      if (ind > 0) {
        const owner = this.ownerIndentFor(block, ind);
        if (owner >= 0) this.toListContent(block, owner);
      }
      return;
    }
    if (block && block.dataset.type === 'lc') {
      e.preventDefault();
      /* 子内容块上按 Tab / Shift+Tab：恢复成编号子项（撤销「再按一次 Tab」） */
      this.toListItem(block, (+block.dataset.indent || 0) + 1);
      return;
    }
    if (block && block.dataset.type === 'code') {
      e.preventDefault();
      document.execCommand('insertText', false, '  ');
      return;
    }
    e.preventDefault();
    document.execCommand('insertText', false, '    ');
  }

  handleEnter(e, block, cell) {
    if (cell) {
      e.preventDefault();
      if (e.shiftKey) { document.execCommand('insertLineBreak'); this.flush(); return; }  // 格内换行
      this.cellEnter();
      return;
    }
    if (!block) return;
    const type = block.dataset.type;
    // 块级结构上回车：在它下方开新段落继续写。不然表格、分割线就是死路 ——
    // 进得去出不来，只能靠点别处才能脱身
    if (type === 'hr' || type === 'table') {
      e.preventDefault();
      const p = this.insertEmptyAfter(block);
      this.placeCaretStart(p);
      this.flush();
      return;
    }
    e.preventDefault();
    /* Shift+Enter：列表项里的「子内容」块（Typora 式，不带编号的正文段落）。
       在 li 上把光标后的内容（或空）切成一个 lc 子段；在 lc 上再按 = 同属主
       的下一段（空 lc 上不叠空块）。普通段落里的 Shift+Enter 保持原样。 */
    if (e.shiftKey && (type === 'li' || type === 'lc')) {
      if (type === 'lc' && this.isEmptyBlock(block)) return;
      this.splitToChildContent(block);
      return;
    }
    if (type === 'code' || type === 'math') {
      /* 块内回车**永远**是换行。曾经按 Typora 的约定「停在空末行再按一次就出块」，
         结果是：写完一行顺手回车想空一行，第二下就被弹出去，还要按退格把块收回来。
         出块已经有专门的路 —— → / ↓ 在块末把光标送到块后面（见 handleArrow）。 */
      this.codeNewline();
      return;
    }

    // 段落里整行就是 ``` 或 ```js，回车开代码块（Typora 的习惯写法）。
    // 语言名在这里才拿得到：逐字输入时不会提前把块转掉。
    if (type === 'p') {
      const ct = textEl(block);
      const fence = (ct.textContent || '').match(/^```([\w#+.-]*)$/);
      if (fence && !ct.querySelector('*')) {
        const nb = mkCode('', fence[1] || '');
        block.replaceWith(nb);
        this.placeCaretStart(nb);
        this.hCoalesce = false;
        this.renumber();
        this.flush();
        return;
      }
    }
    this.hideHashes(block);           // 回车 = 这个标题写完了，### 收起
    if (type === 'lc') { this.enterInLc(block); return; }
    this.splitBlock(block);
  }

  /** 子内容块所属的列表项：往前找层级 ≤ 自己的第一条 li（跳过更深的子项） */
  ownerLiOf(block) {
    if (!block || block.dataset.type !== 'lc') return null;
    const lvl = +block.dataset.indent || 0;
    let n = block.previousElementSibling;
    while (n) {
      const ty = n.dataset.type;
      if (ty === 'li') {
        if ((+n.dataset.indent || 0) <= lvl) return n;
      } else if (ty !== 'lc') {
        break;
      }
      n = n.previousElementSibling;
    }
    return null;
  }

  /** 紧挨着的前一条列表块（li / lc）的层级；前面不是列表返回 -1 */
  prevListLevel(block) {
    const prev = block.previousElementSibling;
    if (!prev) return -1;
    const ty = prev.dataset.type;
    if (ty !== 'li' && ty !== 'lc') return -1;
    return +prev.dataset.indent || 0;
  }

  /** 自己在 `indent` 层时，往上找能当父项的那条列表块的层级（找不到返回 -1） */
  ownerIndentFor(block, indent) {
    let n = block.previousElementSibling;
    while (n) {
      const ty = n.dataset.type;
      if (ty === 'li' || ty === 'lc') {
        const lv = +n.dataset.indent || 0;
        if (lv < indent) return lv;
      } else {
        break;
      }
      n = n.previousElementSibling;
    }
    return -1;
  }

  /** 列表项 → 子内容块（取消编号，变成上一项的内容） */
  toListContent(block, ownerIndent) {
    const t = textEl(block);
    const off = offsetIn(t);
    const lc = mkLc('', ownerIndent);
    const lt = textEl(lc);
    lt.innerHTML = '';
    while (t.firstChild) lt.appendChild(t.firstChild);
    ensurePlaceholder(lt);
    block.replaceWith(lc);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    setCaretOffset(lt, off);
  }

  /** 子内容块 → 列表项（恢复编号，层级 `indent`；kind 缺省沿用所属列表的 kind） */
  toListItem(block, indent, kind) {
    const lvl = Math.max(0, Math.min(MAX_INDENT, indent));
    const owner = kind ? null : this.ownerLiOf(block);
    const listKind = kind || (owner && owner.dataset.list) || 'ul';
    const t = textEl(block);
    const off = offsetIn(t);
    const li = mkLi(listKind, '', lvl);
    const lt = textEl(li);
    lt.innerHTML = '';
    while (t.firstChild) lt.appendChild(t.firstChild);
    ensurePlaceholder(lt);
    block.replaceWith(li);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    setCaretOffset(lt, off);
  }

  /** Shift+Enter：把光标后的内容切进一个新的子内容块（li / lc → 同属主的 lc） */
  splitToChildContent(block) {
    const t = textEl(block);
    const sel = window.getSelection();
    let frag;
    if (sel.rangeCount && t.contains(sel.getRangeAt(0).endContainer)) {
      const range = sel.getRangeAt(0);
      const tail = range.cloneRange();
      tail.selectNodeContents(t);
      tail.setStart(range.endContainer, range.endOffset);
      frag = tail.extractContents();
    } else {
      frag = document.createDocumentFragment();
    }
    if (!t.textContent && !t.querySelector('img')) t.innerHTML = '<br>';
    const ind = +block.dataset.indent || 0;
    const nb = mkLc('', ind);
    const nt = textEl(nb);
    nt.innerHTML = '';
    nt.appendChild(frag);
    ensurePlaceholder(nt);
    block.after(nb);
    this.placeCaretStart(nb);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /** 在子内容块里按回车：回到列表 —— 空块（或光标在行首）这一块直接变回
      所属层级的列表项；否则光标后的内容切成一条新的列表项接在后面 */
  enterInLc(block) {
    const owner = this.ownerLiOf(block);
    const kind = (owner && owner.dataset.list) || 'ul';
    const ind = +block.dataset.indent || 0;
    const t = textEl(block);
    const sel = window.getSelection();
    const off = offsetIn(t);
    const atStart = this.isCaretAtStart(block);
    if (this.isEmptyBlock(block) || atStart || !sel.rangeCount || !t.contains(sel.getRangeAt(0).endContainer)) {
      const li = mkLi(kind, '', ind);
      const lt = textEl(li);
      lt.innerHTML = '';
      while (t.firstChild) lt.appendChild(t.firstChild);
      ensurePlaceholder(lt);
      block.replaceWith(li);
      this.renumber();
      this.hCoalesce = false;
      this.flush();
      setCaretOffset(lt, atStart ? 0 : Math.min(off, lt.textContent.length));
      return;
    }
    const range = sel.getRangeAt(0);
    const tail = range.cloneRange();
    tail.selectNodeContents(t);
    tail.setStart(range.endContainer, range.endOffset);
    const frag = tail.extractContents();
    if (!t.textContent && !t.querySelector('img')) t.innerHTML = '<br>';
    const li = mkLi(kind, '', ind);
    const lt = textEl(li);
    lt.innerHTML = '';
    lt.appendChild(frag);
    ensurePlaceholder(lt);
    block.after(li);
    this.placeCaretStart(li);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /**
   * 光标紧挨着的那张图片（dir = -1 前一张、dir = 1 后一张），没有返回 null。
   * 只认同一个块正文里的 `img.w-img`：空文本节点跳过、包在 `<a>` / 行内标签里
   * 的图片往里走一层；遇到有字的文本节点 / `<br>` 就停 —— 那才是紧挨着的东西。
   */
  imageBesideCaret(block, dir) {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return null;
    const host = textEl(block);
    if (!host) return null;
    const r = sel.getRangeAt(0);
    const c = r.startContainer;
    if (!host.contains(c)) return null;
    let node;
    if (c.nodeType === 3) {
      if (dir < 0) {
        if (r.startOffset > 0) return null;
        node = c.previousSibling;
      } else {
        if (r.startOffset < c.nodeValue.length) return null;
        node = c.nextSibling;
      }
    } else {
      const kids = c.childNodes || [];
      node = dir < 0 ? kids[r.startOffset - 1] : kids[r.startOffset];
    }
    for (;;) {
      while (node && node.nodeType === 3 && node.nodeValue === '') {
        node = dir < 0 ? node.previousSibling : node.nextSibling;
      }
      if (!node) return null;
      if (node.nodeType === 1) {
        if (node.tagName === 'IMG' && node.classList.contains('w-img')) return node;
        if (node.tagName === 'BR') return null;
        node = dir < 0 ? node.lastChild : node.firstChild;
        continue;
      }
      return null;
    }
  }

  handleBackspace(e, block, cell) {
    const sel = window.getSelection();
    if (!sel.isCollapsed) return;      // 有选区：交给浏览器删
    if (cell) return;                  // 单元格内正常删字
    if (!block) return;
    const type = block.dataset.type;

    if (type === 'code' || type === 'math') {
      if (this.isEmptyBlock(block) && this.root.children.length > 1) {
        e.preventDefault();
        this.removeBlock(block);
        return;
      }
      // 行首是「<br> + 零宽空格」垫出来的：浏览器第一次退格只会吃掉
      // 看不见的零宽空格，等于白按。识别这个形态自己删干净
      if (this.codeBackspace()) e.preventDefault();
      return;
    }
    if (type === 'table') return;
    /* 光标紧挨着图片（图后 / 图前）：退格 / Delete 删的是这张图。
       浏览器的默认退格对图片并不按「一个原子」处理：光标在图片后时它会跳过
       图片去删前面的文字、甚至把图片所在的空块并进上一块（用户报「光标在图片后
       按退格，删掉了图片前的内容」）。所以紧贴图片的退格/删除必须自己接管。 */
    const imgBefore = this.imageBesideCaret(block, -1);
    if (imgBefore) { e.preventDefault(); this.removeImage(imgBefore); return; }
    if (!this.isCaretAtStart(block)) return;

    if (type === 'li') {
      e.preventDefault();
      const ind = +block.dataset.indent || 0;
      if (ind > 0) this.setIndent(block, ind - 1);
      else this.toParagraph(block, 0);   // 顶层列表项 ← 退回普通段落
      return;
    }
    if (type === 'lc') {
      e.preventDefault();
      if (this.isEmptyBlock(block)) {
        /* 空子内容块：删掉，光标退回所属列表项末尾 */
        const owner = this.ownerLiOf(block) || block.previousElementSibling;
        block.remove();
        if (owner) this.placeCaretEnd(owner);
        else this.root.appendChild(mkPara(''));
        this.renumber();
        this.hCoalesce = false;
        this.flush();
        return;
      }
      const prevLc = block.previousElementSibling;
      if (prevLc && prevLc.dataset.type === 'lc') { this.mergeBack(block, prevLc); return; }
      if (prevLc && prevLc.dataset.type === 'li'
        && (+prevLc.dataset.indent || 0) <= (+block.dataset.indent || 0)) {
        this.mergeBack(block, prevLc);
        return;
      }
      if (prevLc && prevLc.dataset.type === 'li') {
        this.toListItem(block, (+block.dataset.indent || 0) + 1);
        return;
      }
      this.toParagraph(block, 0);
      return;
    }

    if (type === 'bq') {
      e.preventDefault();
      const lvl = +block.dataset.indent || 0;
      if (lvl > 0) this.setQuoteLevel(block, lvl - 1);
      else {
        // 引用组的续行（含提示块正文）：行首退格并回上一行，而不是整个逃出引用。
        // 只有引用组的第一行才「退回普通段落」
        const prev = block.previousElementSibling;
        if (prev && prev.dataset.type === 'bq' && !(+prev.dataset.indent || 0)) this.mergeBack(block, prev);
        else this.toParagraph(block, 0);
      }
      return;
    }

    /* 标题的行首退格。
       空标题：一步退回正文 —— 没有内容要保护，逐级删 # 纯属折腾（删光文字的
       时候用户已经在心里把这一块当「待重写的标题」了，退格就是「不当标题了」）。
       非空标题：先把 ### 亮出来，之后每按一次删一个 #，级别一级一级降。 */
    if (/^h[1-6]$/.test(type)) {
      e.preventDefault();
      const mark = this.hashEl(block);
      if (this.isEmptyBlock(block) && !textEl(block).querySelector('img')) {
        if (mark) mark.remove();
        this.degradeHeading(block);
        this.hCoalesce = false;
        this.renumber();
        this.flush();
        return;
      }
      if (mark) this.demoteHeading(block);
      else this.showHashes(block);
      return;
    }

    const prev = block.previousElementSibling;
    if (!prev) { e.preventDefault(); return; }
    e.preventDefault();
    if (prev.dataset.type === 'hr') {
      /* 分割线是独立块：退格只删这个空段落，线留着。删完把线选中，
         想删线再按一次退格 —— 两步都有可见反馈。原来这里直接 prev.remove()，
         空行和线的生命周期绑死，才出现「删空行就把线删了」。 */
      if (this.isEmptyBlock(block)) {
        block.remove();
        this.renumber();
      }
      this.selectBlock(prev);
      return;
    }
    if (this.needsLineBelow(prev)) {
      /* 表格 / 代码块 / 公式块后面那个空段落是给它们垫的落脚行。行首退格应该
         把它删掉、光标退回块末 —— 原来只 placeCaretEnd 不删块，那一行永远删不掉。
         非空行仍只送光标：先把字删完，再按一次才轮到删这一行。 */
      if (this.isEmptyBlock(block)) {
        block.remove();
        this.renumber();
        this.hCoalesce = false;
        this.flush();
      }
      this.placeCaretEnd(prev);
      return;
    }
    this.mergeBack(block, prev);
  }

  handleDelete(e, block, cell) {
    const sel = window.getSelection();
    if (!sel.isCollapsed || cell || !block) return;
    if (block.dataset.type === 'code' || block.dataset.type === 'table') return;
    /* 光标紧挨着图片前：Delete 同样删这张图（与退格删图对称） */
    const imgAfter = this.imageBesideCaret(block, 1);
    if (imgAfter) { e.preventDefault(); this.removeImage(imgAfter); return; }
    if (!this.isCaretAtEnd(block)) return;
    const next = block.nextElementSibling;
    if (!next) return;
    e.preventDefault();
    if (next.dataset.type === 'hr') {
      /* 行末 Delete 撞上分割线：不删线，只把它选中；再按一次才删整块 */
      this.selectBlock(next);
      return;
    }
    if (next.dataset.type === 'table' || next.dataset.type === 'code') return false;
    /* 空块 + Delete：删掉空块自己，让下一块原样上移。
       原来无条件 mergeForward —— 把下一块内容搬进空块、删掉下一块，于是
       「标题A → 回车 → 空段 → Delete」把标题B 当场降成正文（块级样式丢失）。
       空块没有内容也没有格式意图，要删的是它自己，不是下一块；与 Backspace 撞
       needsLineBelow 时空块「删块 + 光标退回上一块」对称。含图的块不算空块。 */
    if (this.isEmptyBlock(block) && !block.querySelector('img')) {
      block.remove();
      this.placeCaretStart(next);
      this.renumber();
      this.hCoalesce = false;
      this.flush();
      return;
    }
    this.mergeForward(block, next);
  }

  /**
   * 代码/公式块内的退格。codeNewline 换行时垫了「<br> + 零宽空格」，
   * 新行行首退格时浏览器会先吃掉看不见的零宽空格 —— 用户感觉按了没反应。
   * 这里识别该形态自己删：返回 true 表示已处理（调用方 preventDefault）。
   */
  codeBackspace() {
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const r = sel.getRangeAt(0);
    const node = r.startContainer;
    if (node.nodeType !== 3) return false;
    const off = r.startOffset;
    const v = node.nodeValue;

    /* 光标停在整块的末尾、前一个字符是换行：那是「末尾空行」。
       浏览器对这种位置的退格会跳过末尾的换行，直接删掉上一行最后一个字
       （实测 `line1\nline2\n` 末尾退格删掉的是 `2`）。自己删这个换行。 */
    if (off === v.length && off > 0 && v[off - 1] === '\n') {
      node.nodeValue = v.slice(0, off - 1);
      const rng = document.createRange();
      rng.setStart(node, off - 1);
      rng.collapse(true);
      sel.removeAllRanges();
      sel.addRange(rng);
      this.hCoalesce = false;
      return true;
    }

    // 前一个字符是零宽空格（行首垫片）：删掉它并接回上一行
    if (off > 0 && v[off - 1] === ZWSP) {
      const atLineStart = off === 1 && (!v.slice(0, off - 1).length);
      node.nodeValue = v.slice(0, off - 1) + v.slice(off);
      const br = atLineStart ? node.previousSibling : null;
      if (atLineStart && br && br.nodeName === 'BR') {
        /* 先把 br 之前的节点取出来再动手：两边都 remove 之后
           node.previousSibling 是 null、node.parentNode 也是 null，
           caretToPrevLine 两个分支都落空，光标会被甩到整块开头的
           「块外」位置 —— 用户看到的就是「退格一下跑上面去了」。 */
        const prevNode = br.previousSibling;
        br.remove();
        if (!node.nodeValue) node.remove();
        this.caretToPrevLine(prevNode, r.startContainer);
      } else {
        const rng = document.createRange();
        rng.setStart(node, off - 1);
        rng.collapse(true);
        sel.removeAllRanges();
        sel.addRange(rng);
      }
      this.hCoalesce = false;
      return true;
    }

    // 光标在节点最前、前一个兄弟就是 <br>：删 <br> 接行
    if (off === 0 && node.previousSibling && node.previousSibling.nodeName === 'BR') {
      const br = node.previousSibling;
      br.remove();
      this.caretToPrevLine(node.previousSibling, node);
      this.hCoalesce = false;
      return true;
    }
    return false;
  }

  /** 删掉换行后把光标放到上一行末尾（prev = 被删位置前的节点） */
  caretToPrevLine(prev, removed) {
    const sel = window.getSelection();
    const rng = document.createRange();
    if (prev && prev.nodeType === 3) rng.setStart(prev, prev.nodeValue.length);
    else if (prev) { rng.selectNodeContents(prev); rng.collapse(false); }
    else if (removed && removed.parentNode) rng.setStart(removed.parentNode, 0);
    else return;
    rng.collapse(true);
    sel.removeAllRanges();
    sel.addRange(rng);
  }

  /**
   * → 从**行内码末尾**走出来。
   *
   * 行内码是块里最后一个行内元素时（「用 `npm i` 装」写成「用 `npm i`」这种结尾），
   * 它后面没有文本节点，浏览器就没有「再往右一格」的落点：→ 成了死键，而用户
   * 这时接着打字，字符会继续写进码里（变成 `npm ixyz`）—— 想改的是正文，改的
   * 却是代码。这里只做一件事：把光标摆到码**外面**、同一个块里面，末尾垫一个
   * 零宽空格当落脚点（序列化时被剥掉，文档一字不变）。
   *
   * 判据全读 DOM，不记状态，只看「后面有没有**能写字**的东西」：
   *   · 光标在码里，且从光标到码尾只剩不可见字符（零宽垫片、空白）；
   *   · 从码逐层往上到**正文宿主**（段落是 `.w-text`，单元格是 `td/th`），
   *     每层后面的兄弟都不可写 —— 空白文本、零宽垫片、`<br>` 都跳过。
   *     后面还有字、链接、图片时浏览器本来就能走，一律不抢（抢了会打乱
   *     折行与列对齐）。
   *
   * ⛔ 别用「后面有没有节点」当判据（1.2.18 就是这么写的，用户报「有时候
   * 没反应」）：markdown 原文里的尾随空格、Chromium 在块尾补的 `<br>`、
   * 点了行内码按钮还没打字时码里那个零宽空格，都会让这条路悄悄失效：
   * 能站的位置和能看见的字不是一回事。
   *
   * ⛔ 也别扩大到「所有行内元素」：加粗/斜体末尾接字时，浏览器自己就能走，
   * 多拦一下只会让快捷键式的选区行为变得不可预期。用户报的就是行内码。
   */
  exitInlineCodeTail(e) {
    if (e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return false;
    const sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    const r = sel.getRangeAt(0);
    const from = r.startContainer.nodeType === 1 ? r.startContainer : r.startContainer.parentElement;
    const code = from && from.closest ? from.closest('code') : null;
    if (!code || !this.root.contains(code)) return false;
    /* 代码块 / 公式块的正文用 .w-code / .w-tex 装着，不是行内码 */
    if (code.closest('.w-code, .w-tex')) return false;

    /* 光标必须停在码**末尾**：码里剩下的部分还有字就交给浏览器（往右走一格）。
       剩下的只有零宽垫片时同样算「到头」—— 否则在空码里按 → 会先把垫片
       跨过去，用户看到的是「第一下没反应」。码里的空格是**看得见**的，
       仍然算内容（浏览器该在码内挪一格）。 */
    const rest = document.createRange();
    try {
      rest.setStart(r.startContainer, r.startOffset);
      rest.setEnd(code, code.childNodes.length);
    } catch { return false; }
    if (rest.toString().replace(/\u200b/g, '') !== '') return false;

    /* 逐层往上确认「每层之后都没有能写字的内容」，直到块的正文宿主为止 ——
       脚下真正要落的点是宿主内部、最外层那个尾随包装之后。
       表格单元格没有 .w-text，格子本身就是宿主（否则会一路走到 <tr>，
       被旁边那一格拦下来，等于永远不接管）。 */
    const block = code.closest('.w-block');
    if (!block) return false;
    const host = code.closest('td, th') || textEl(block);
    if (!host.contains(code)) return false;
    let tail = code;
    let el = code.parentElement;
    while (el && el !== host) {
      if (hasWritableAfter(tail)) return false;
      tail = el;
      el = el.parentElement;
    }
    if (el !== host || hasWritableAfter(tail)) return false;

    /* 落地：光标放在同一行、码的**后面**。
       落点必须是一个**非空白**的锚点 —— 零宽空格垫片。不能把光标摆到
       尾随空格上：Chromium 认为行尾空白会被折叠，`insertText` 会把插入点
       规范化到最近的可见文字，于是字又写回了码里（用户看到的就是
       「光标显示在码外，打字却还进码」）。垫片序列化时剥掉，文件不变。
       尾部已有的垫片复用它，不重复插；尾随空白跨过去，让字接在空格之后。 */
    let land = null;
    let at = tail;
    for (let n = tail.nextSibling; n; n = n.nextSibling) {
      if (n.nodeType === 3) {
        if (n.nodeValue === ZWSP) { land = n; at = n; continue; }
        if (hasVisibleText(n.nodeValue)) break;
        at = n;              // 尾随空白：跨过去，别把字插在空格前面
        continue;
      }
      break;                 // <br> / 其它元素：就停在这儿，不跨行
    }
    if (!land) { land = document.createTextNode(ZWSP); at.after(land); }
    e.preventDefault();
    placeCaret(land, land.nodeValue.length);
    return true;
  }

  /**
   * 带边界的块的方向键出口：光标已经在**块内最后一个可编辑位置**时，
   * ↓ 与 → 把光标送到块外（表格最后一格、代码块 / 公式块末行、引用与提示块末行、
   * 列表最后一项）。没有这条路的话，这些块只能靠鼠标点击才能离开。
   *
   * ↓ 与 → 共用同一个出口（caretAfterBlock）。**方向键绝不改文档**：块后已经有
   * 空段落就停进去，没有就只记一个一次性的「块后待插入」状态，等用户按回车
   * 或开始输入时才把空行建出来。出块就先插一行会让标签变脏、撤销栈凭空多一条，
   * 用户只是移动光标而已。
   */
  handleArrow(e, block, cell) {
    /* → 在行内码末尾先走出去（见 exitInlineCodeTail）。必须排在单元格分支
       之前：表格格里的行内码同样是「后面没内容就走不掉」，否则 → 会一路
       走到 tableExit，直接把人送出整张表，跳过了「格内、码外」这个位置。 */
    if (e.key === 'ArrowRight' && this.exitInlineCodeTail(e)) return;
    const exit = e.key === 'ArrowDown' || e.key === 'ArrowRight';
    if (cell) {
      /* ↑↓ 在格之间是「同一列上下走」。不接管的话浏览器按**阅读顺序**跳
         （↓ 从中间格跑到右边一格），和 → 一模一样 —— 用户报的就是这个。 */
      const info = this.tableInfo();
      if (!info) return;
      if (e.key === 'ArrowUp' || e.key === 'ArrowDown') return this.arrowInCell(e, info);
      if (!exit) return;
      if (!this.atTableExit(info)) return;
      e.preventDefault();
      this.caretAfterBlock(info.block);
      return;
    }
    if (!exit) {
      /* ↑ 的「入口」：见 arrowIntoBlock。Shift+↑ 是扩选区，Ctrl/Cmd/Alt 组合
         各有含义，一律不接管；其余情况浏览器本来就对，插一手只会弄丢折行、
         滚动和按列对齐。 */
      if (e.key === 'ArrowUp' && !e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
        this.arrowIntoBlock(e, block);
      }
      return;
    }
    if (!block) return;
    if (!this.endsBounded(block)) {
      /* 紧跟着一条分割线：它本身没有光标位，光标停在上面那一行的末尾按 ↓
         就再也没有下文（分割线落在文末时尤其明显）。这里只是「穿过一条线」：
         线下面有正文就直接落进去；线在文末则保持光标不动、只记下「线后待插入」，
         等用户真的按回车才在线下开一行。 */
      const after = block.nextElementSibling;
      if (e.key === 'ArrowDown' && after && after.dataset.type === 'hr'
        && this.isCaretAtEnd(block)) {
        e.preventDefault();
        const target = after.nextElementSibling;
        if (target) this.placeCaretStart(target);
        else this.caretAfterBlock(after);
      }
      return;
    }
    if (!this.isCaretAtEnd(block)) return;
    e.preventDefault();
    this.caretAfterBlock(block);
  }

  /**
   * ↑ 从「块后一行」回到带边界的块里。
   *
   * 1.2.7 只修了出口（↓/→ 在块末出块），入口一直交给浏览器。code / math
   * 正文末尾那个裸 `\n` 不生成可点击行，浏览器从下一块往回找「上一行」时
   * 找不到落点，于是**整块跳过**，落到更前面一块 —— 用户看到的就是
   * 「光标在代码块后一行按 ↑，跑到了代码块前面那个块」。
   *
   * 只在浏览器确实会跳块的条件下接管：前一块是 code/math、末尾有不可见
   * `\n`、光标在当前块的第一视觉行。没有这个尾行时实测浏览器能正常进块
   * （见 test/wysiwyg.html 的对照组），不该抢。
   *
   * ⛔ 绝不改文档：只 preventDefault + 摆光标，和出口的「方向键零改动」
   * 契约一致；出块状态 `gapAfter` 由 handleKey 开头按非写入键清掉。
   */
  arrowIntoBlock(e, block) {
    if (!block) return false;
    const prev = this.siblingVisible(block, -1);
    if (!prev || (prev.dataset.type !== 'code' && prev.dataset.type !== 'math')) return false;
    const { host, end, invisibleNL } = this.visibleEnd(prev);
    if (!invisibleNL || !this.onFirstVisualLine(block)) return false;
    e.preventDefault();
    this.placeCaretAtColumn(prev, host, end, this.caretX(block));
    return true;
  }

  /** 光标是不是在当前块的第一视觉行（折行长段落的第二行往上不该出块） */
  onFirstVisualLine(block) {
    const sel = window.getSelection();
    const cr = sel.rangeCount ? sel.getRangeAt(0).getClientRects()[0] : null;
    if (!cr) return true;      // 空段落只有 <br>，没有 rect，它本身就是第一行
    const t = textEl(block);
    const tr = t.getClientRects()[0];
    if (!tr) return true;
    const cs = getComputedStyle(t);
    const lh = parseFloat(cs.lineHeight) || parseFloat(cs.fontSize) * 1.6 || 20;
    return cr.top - tr.top < lh * 0.6;
  }

  /** 当前光标的屏幕 x；空段落没有 rect 时退回宿主左边缘 */
  caretX(block) {
    const sel = window.getSelection();
    const cr = sel.rangeCount ? sel.getRangeAt(0).getClientRects()[0] : null;
    return cr ? cr.left : textEl(block).getBoundingClientRect().left;
  }

  /**
   * 把光标放进带边界块的**最后一个可见行**，按屏幕 x 对齐（和浏览器原生 ↑
   * 的语义一致），而不是无脑丢到行尾。先量「可见末尾」那一行的中线，再用
   * caretRangeFromPoint 问浏览器这个 x 该落在哪两个字符之间；问不到或落到
   * 块外就退回可见末尾，宁可少对齐一列也不能把光标甩进别的块。
   */
  placeCaretAtColumn(block, host, end, x) {
    const p = caretPoint(host, end);
    if (!p) { this.placeCaretEnd(block); return; }
    const anchor = document.createRange();
    try { anchor.setStart(p.node, p.offset); } catch { this.placeCaretEnd(block); return; }
    anchor.collapse(true);
    const cr = anchor.getClientRects()[0] || anchor.getBoundingClientRect();
    let hit = null;
    if (cr && cr.height > 0 && typeof document.caretRangeFromPoint === 'function') {
      const r = document.caretRangeFromPoint(x, cr.top + cr.height / 2);
      if (r && (r.startContainer === host || host.contains(r.startContainer))) hit = r;
    }
    if (hit) {
      hit.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(hit);
    } else {
      placeCaret(p.node, p.offset);
    }
  }

  /**
   * 这一块是不是「带边界的块」的**最后一行**。带边界的块把光标包在结构里，
   * 走到最后一个可编辑位置之后，下一行已经不在块内 —— 只有它们需要出口：
   *
   *   表格（最后一格）/ 代码块 / 公式块 / 引用 / 提示块 / 列表
   *
   * 引用与提示块一行一块，组内还有下一行时交给浏览器：它知道换行折了几行、
   * 要不要顺手滚动，我们插一手只会更差。列表同理（下一项还是 li 就不管）。
   * `data-bq-tail` 正是「这一行后面还跟着同一组的引用行」，renumber() 维护。
   */
  endsBounded(block) {
    const type = block.dataset.type;
    if (type === 'code' || type === 'math') return true;
    if (type === 'bq') return !block.dataset.bqTail;
    if (type === 'li') {
      const next = block.nextElementSibling;
      /* 紧跟子内容块时也交给浏览器（和下一个 li 一样，都是列表的一部分） */
      return !(next && next.dataset && (next.dataset.type === 'li' || next.dataset.type === 'lc'));
    }
    /* 表格靠上面的 cell 分支处理：块本身不长光标位，这里再放行会让
       光标在表格根节点上乱跑 */
    return false;
  }

  /* ---------------- 块后待插入：状态与可见提示 ---------------- */

  /** 唯一的状态写入口：状态与那条插入指示线同生共死，不许再散落赋值 */
  setGapAfter(block) {
    this.gapAfter = block ? { block } : null;
    this.syncGapHint();
  }

  clearGapAfter() { this.setGapAfter(null); }

  /**
   * 把「按回车会在哪儿开一行」画出来。参考 Notion 的块间插入线：光标即使被
   * 送进了下一块，线仍然钉在**出块那一块的底边**，用户一眼就知道插入点在
   * 两块之间，不是在光标现在站着的那一块里。纯视图层，不进序列化、不改文档。
   */
  syncGapHint() {
    const hint = this.gapHint;
    if (!hint) return;
    const gap = this.gapAfter;
    const block = gap && gap.block;
    /* 块被窗口化重铺 / 整篇重渲染后就成了游离节点，提示必须跟着作废 */
    if (!block || !block.isConnected || block.parentElement !== this.root) {
      hint.style.display = 'none';
      return;
    }
    const host = hint.parentElement;
    if (!host) { hint.style.display = 'none'; return; }
    const r = block.getBoundingClientRect();
    const h = host.getBoundingClientRect();
    /* 滚出视口就别把线画到容器外面；状态留着，滚回来线会自己出现 */
    if (r.bottom < h.top || r.top > h.bottom) { hint.style.display = 'none'; return; }
    const label = hint.querySelector('.w-gap-hint-label');
    if (label) label.textContent = tt('按 Enter 在此插入一行');   // 切语言后下一轮就跟上
    /* 先显示才量得到标签宽度：双栏窄编辑区里它可能比块还宽。把容器至少撑到
       「标签 + 24px」，左边的线才不会被挤没（见 styles.css 的 .w-gap-hint）。 */
    hint.style.display = 'flex';
    const labelW = label ? label.getBoundingClientRect().width : 0;
    hint.style.top = (r.bottom - h.top) + 'px';
    hint.style.left = (r.left - h.left) + 'px';
    hint.style.width = Math.max(r.width, labelW + 24) + 'px';
  }

  /**
   * Ctrl/Cmd+Enter：Typora 式「强制插入新行」，一步到位，不用先按方向键出块。
   * ⛔ **只在带边界块内最后一个可编辑位置生效**：在代码块中间按会把代码
   *    劈成两段，在普通段落里按更是无的放矢（那里按回车本来就能开行）。
   *    不满足条件时连浏览器默认行为一起拦掉，文档一个字都不改。
   * 与 gapAfter 无关：这是一条独立的、确定性的命令。
   */
  insertLineBelow() {
    const cell = this.currentCell();
    if (cell) {
      const info = this.tableInfo();
      if (!info || !this.atTableExit(info)) return false;
      return this.forceGapAfter(info.block);
    }
    const block = this.currentBlock();
    if (!block || !this.endsBounded(block) || !this.isCaretAtEnd(block)) return false;
    return this.forceGapAfter(block);
  }

  /** 保证 block 后面有一个可写的空段落：已有就复用，没有才新建并落库 */
  forceGapAfter(block) {
    const next = this.siblingVisible(block, 1);
    if (next && (next.dataset.type || 'p') === 'p' && this.isEmptyBlock(next)) {
      this.clearGapAfter();
      this.placeCaretStart(next);
      return true;
    }
    const p = this.insertEmptyAfter(block);
    this.clearGapAfter();
    this.placeCaretStart(p);
    this.flush();
    return true;
  }

  /**
   * 带范围的块（表格 / 代码块 / 公式块 / 引用 / 列表）的末尾不长光标位，
   * → / ↓ 得把人送出去。**但方向键只是移动光标，绝不改文档**：
   *
   *   1. 块后已经是空段落 —— 直接停进去，本来就有落脚点；
   *   2. 块后还有能站人的块 —— 落到它开头（光标确实离开了块），同时记下
   *      「块后还缺一行」；
   *   3. 块后什么都没有，或紧跟着没有光标位的分割线 —— 光标保持不动，
   *      同样只记下「块后还缺一行」。
   *
   * 第 2/3 条的 `gapAfter` 是一次性状态：用户按回车或开始输入时，
   * `materializeGap()` 才在块与下一块之间插入真段落。这样既保住了
   * 「出块后回车就能加一个空行」，又不会让按一下方向键就多一个空行、
   * 标签变脏、撤销栈凭空多一条。
   *
   * ⛔ 别用「临时占位块」或把 Range 悬在子节点间隙来假装有一行：前者会在
   * 窗口化重铺 / 切标签时消失，后者在 WebView2 里回车会被吞、打字会被
   * 吸回表格最后一格。要落脚点就建真段落，且只在该建的时候建。
   */
  caretAfterBlock(block) {
    const next = this.siblingVisible(block, 1);
    if (next && (next.dataset.type || 'p') === 'p' && this.isEmptyBlock(next)) {
      this.clearGapAfter();
      this.placeCaretStart(next);
      return;
    }
    this.setGapAfter(block);
    if (next && next.dataset.type !== 'hr') this.placeCaretStart(next);
  }

  /**
   * 点击分割线时把光标交给紧邻的正文。
   *
   * 分割线自己没有光标位，1.2–2.0 的做法是「点一下就整块选中」，靠选中态
   * 承载 Delete。但那圈浅橙底会被读成「这根线被选中了」，而用户只是想在
   * 线的附近接着写 —— 选择模式是另一套（Ctrl / Shift + 点抓手进去），
   * 点一下线不该把人拖进那个模式。
   *
   * 落点顺序：线下面有块 → 落到它开头（点完往下写，最像用户的本意）；
   * 线在文末 → 退回上一块末尾。⛔ 不为这一下凭空补空行：点一下不该改文档
   * （要开新行有 Enter / Ctrl+Enter，以及「块后待插入」那条提示）。
   * 返回 false 表示上下都没有可站人的块（整篇只有一根线的极端情形），
   * 调用方自己保焦点就行。
   */
  caretAcrossHr(block) {
    if (!block || !this.root.contains(block)) return false;
    const next = this.siblingVisible(block, 1);
    const prev = next ? null : this.siblingVisible(block, -1);
    if (!next && !prev) return false;
    /* 先聚焦再摆光标：WebView2 里焦点还在别处时 focus() 会把 Range 冲掉 */
    this.root.focus({ preventScroll: true });
    if (next) this.placeCaretStart(next);
    else this.placeCaretEnd(prev);
    return true;
  }

  /**
   * 兑现「块后待插入」：插一个真段落、把光标放进去、flush 对齐
   * records / 序列化 / 撤销 / 脏标记。只在用户真的要写入时调用。
   * 返回 null 表示状态已失效（块被重铺掉了），调用方按常规处理这次按键。
   */
  materializeGap() {
    const gap = this.gapAfter;
    this.clearGapAfter();
    if (!gap) return null;
    const block = gap.block;
    if (!block || !block.isConnected || block.parentElement !== this.root) return null;
    const p = this.insertEmptyAfter(block);
    this.placeCaretStart(p);
    this.flush();
    return p;
  }

  /* ---------------- 结构操作 ---------------- */

  setIndent(block, n) {
    block.dataset.indent = String(Math.max(0, Math.min(MAX_INDENT, n)));
    block.style.setProperty('--li-indent', block.dataset.indent);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    this.placeCaretEnd(block);
  }

  setQuoteLevel(block, n) {
    block.dataset.indent = String(Math.max(0, Math.min(MAX_INDENT, n)));
    block.style.setProperty('--bq-indent', block.dataset.indent);
    this.hCoalesce = false;
    this.flush();
    this.placeCaretEnd(block);
  }

  /** 光标所在引用组里顶着 [!x] 头的那一行；不是提示块组返回 null */
  calloutHeadOf(block) {
    if (!block || block.dataset.type !== 'bq') return null;
    if (block.dataset.callout) return block;
    const g = this.bqGroupOf(block);
    for (const b of g) if (b.dataset.callout) return b;
    return null;
  }

  /** 当前块改成指定类型的提示块；已是该类型则退回普通引用，普通引用则原地升级。
      引用整组是一个逻辑块：光标落在续行上也按整组换算（提示块头永远落在组首） */
  setCallout(type) {
    const cur = this.currentBlock();
    if (!cur) return;
    if (cur.dataset.type === 'bq') {
      const block = this.calloutHeadOf(cur) || this.bqGroupOf(cur)[0] || cur;
      if (block.dataset.callout === type) { this.clearCallout(block); return; }
      const title = block.dataset.calloutTitle || '';
      block.dataset.callout = type;
      const old = block.querySelector('.w-co-head');
      const head = mkCalloutHead(type, title);
      if (old) old.replaceWith(head);
      else block.insertBefore(head, block.firstChild);
      if (title) block.dataset.calloutTitle = title;
      /* 续行跟着换色 / 一起上色：提示块整组同色，改类型和普通引用升级都走这里 */
      this.markCoFollow(block, type);
      this.hCoalesce = false;
      this.flush();
      this.placeCaretEnd(block);
      return;
    }
    /* 段落/标题/列表/代码块 → 提示块，内容跟过去（convertBlock 统一按行搬） */
    this.convertBlock('bq', { callout: type });
  }

  /** 给紧跟在提示块头行后、同组（未打 bqStart）的普通引用行染续行色；
      co 为空表示摘掉染色。遇到非引用 / 下一组 / 另一个提示块头就停，
      与 parseMarkdown 尾部、parseRecords 的 coFollow 判据一致。 */
  markCoFollow(block, co) {
    let n = block.nextElementSibling;
    while (n && n.dataset && n.dataset.type === 'bq' && !n.dataset.bqStart && !n.dataset.callout) {
      if (co) n.dataset.coFollow = co;
      else delete n.dataset.coFollow;
      n = n.nextElementSibling;
    }
  }

  /** 取消提示块样式，退回普通引用 —— 引用本身留着（右键「普通」走这条） */
  clearCallout(block = this.currentBlock()) {
    if (!block) return;
    /* 光标在提示块正文行（续行）上时，要摘的是它所在组的那个提示块头 */
    block = this.calloutHeadOf(block) || block;
    if (block.dataset.type !== 'bq' || !block.dataset.callout) return;
    const title = block.dataset.calloutTitle || '';
    const body = inlineToMd(textEl(block));
    delete block.dataset.callout;
    delete block.dataset.calloutTitle;
    block.querySelector('.w-co-head')?.remove();
    this.markCoFollow(block, '');
    /* 标题文字原来只存在 data-callout-title 里：摘掉提示块得把它放回正文，
       否则用户写的标题凭空消失。标题与正文并存时按两行引用留下 */
    const parts = [title, body].filter((s) => s && s.trim());
    const t = textEl(block);
    t.innerHTML = parts.length ? inlineHtml(parts[0]) : '';
    ensurePlaceholder(t);
    let anchor = block;
    for (let i = 1; i < parts.length; i++) {
      const nb = mkQuote(parts[i], 0);
      anchor.after(nb);
      anchor = nb;
    }
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    this.placeCaretEnd(block);
  }

  /* ---------------- 标题的 ### 标记 ----------------
   * 在标题行首按退格，不会立刻把标题级别砍掉，而是先把 `###` 亮出来（正文一个字都不动），
   * 再按一次删掉一个 #，一级一级往回退，删光了才退回正文。这样：
   *   · 「改标题级别」从一次误操作变成可控的逐级倒退；
   *   · 手滑退格不会把整行文字和级别一起弄丢；
   *   · 标记只是视觉层，不进 .w-text、不进 Markdown，序列化天然不受影响。
   */

  /** 块里的 ### 标记（处于明文态时才有） */
  hashEl(block) {
    if (!block) return null;
    for (const n of block.children) if (n.classList && n.classList.contains('w-hash')) return n;
    return null;
  }

  hashesOf(block) {
    const h = this.hashEl(block);
    return h ? (h.textContent.match(/#/g) || []).length : 0;
  }

  /** 标题退回正文：原地改类型不换节点，光标与块下标都不受影响 */
  degradeHeading(block) {
    block.dataset.type = 'p';
    block.classList.remove('w-h');
    block.classList.add('w-p');
  }

  /** 第一次退格：把 ### 亮出来，级别与正文都不动 */
  showHashes(block) {
    if (this.hashEl(block)) return;
    const lvl = +(block.dataset.type || 'h1')[1] || 1;
    const h = document.createElement('span');
    h.className = 'w-hash';
    h.contentEditable = 'false';
    h.textContent = '#'.repeat(lvl);
    block.insertBefore(h, textEl(block));
  }

  /** 退格删掉一个 #：降一级；删光了就退回正文 */
  demoteHeading(block) {
    const h = this.hashEl(block);
    if (!h) return;
    const lvl = this.hashesOf(block);
    if (lvl > 1) {
      h.textContent = '#'.repeat(lvl - 1);
      block.dataset.type = 'h' + (lvl - 1);
      this.hCoalesce = false;
      this.flush();
      return;
    }
    h.remove();
    this.degradeHeading(block);
    this.hCoalesce = false;
    this.renumber();
    this.flush();
  }

  /** 收起标记（回车、光标离开这个块）。标记本身不是内容，所以不必 flush */
  hideHashes(block) {
    const h = this.hashEl(block);
    if (!h) return false;
    h.remove();
    /* 这里原来还有一条「收标记时块是空的就把标题降成正文」。它和 normalize 的那条
       一起造成了「删光标题文字，标题当场没了」。空标题要留着 —— 光标离开、切标签、
       点别处都不该偷偷改类型（见 normalize 里的说明）。 */
    return false;
  }

  /** 光标已经不在的块：把标记全部收回去。标记不进 Markdown，收完不必 flush */
  collapseHashes() {
    if (this.silent || !this.root.isConnected) return;
    const marks = this.root.querySelectorAll('.w-hash');
    if (!marks.length) return;
    const cur = this.currentBlock();
    for (const h of marks) {
      const b = h.closest('.w-block');
      if (b && b !== cur) this.hideHashes(b);
    }
  }

  /** 把块换成段落，保留行内内容与光标位置 */
  toParagraph(block, caretOffset = null) {
    const t = textEl(block);
    const off = caretOffset == null ? offsetIn(t) : caretOffset;
    const p = mkPara('');
    const pt = textEl(p);
    pt.innerHTML = '';
    while (t.firstChild) pt.appendChild(t.firstChild);
    ensurePlaceholder(pt);
    block.replaceWith(p);
    setCaretOffset(pt, off);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /** 回车拆分：光标前留在当前块，光标后进入新块（保留行内样式）。
      `batch` = 调用方要连着拆好几刀（批量粘贴），收尾的 renumber / flush 由它自己
      做一次 —— 逐行 flush 在万块文档上是一次几百毫秒的全量序列化。 */
  splitBlock(block, batch = false) {
    const type = block.dataset.type;

    // 空标题：在空白标题里回车 = 我要写正文
    if (/^h[1-6]$/.test(type) && this.isEmptyBlock(block)) {
      this.toParagraph(block, 0);
      return;
    }
    /* 非空标题的行首回车：在标题**上面**插一个空段落，标题原样不动。
       原来落到下面的拆分逻辑 —— nextBlockFor 给标题返回的是普通段落，整个标题
       文字被搬进新 p，h2 当场降成正文（用户报的「标题样式丢失」）。正文块首回车
       本来就是「上面多一个空行、文字往下去」，标题该走同一条语义。
       空标题仍走上面的 toParagraph（那个回车的意思是「我要写正文」）。 */
    if (/^h[1-6]$/.test(type) && !this.isEmptyBlock(block) && this.isCaretAtStart(block)) {
      const p = this.insertEmptyBefore(block);
      this.placeCaretStart(p);
      if (!batch) { this.renumber(); this.hCoalesce = false; this.flush(); }
      return;
    }
    // 空列表项：退出列表，同理
    // 空引用 / 空提示块**不退出**：回车是在下面继续写一行引用，块本身不该
    // 静悄悄变成段落（提示块的类型、配色会跟着一起丢）。退出引用有两条现成的路：
    // 行首退格、→ 在块末出块。
    if ((type === 'li' || type === 'bq') && this.isEmptyBlock(block)) {
      const ind = +block.dataset.indent || 0;
      if (type === 'li' && ind > 0) { this.setIndent(block, ind - 1); return; }
      if (type === 'bq' && ind > 0) { this.setQuoteLevel(block, ind - 1); return; }
      if (type === 'li') { this.toParagraph(block, 0); return; }
    }

    const t = textEl(block);
    const sel = window.getSelection();
    const range = sel.getRangeAt(0);
    const tail = range.cloneRange();
    tail.selectNodeContents(t);
    tail.setStart(range.endContainer, range.endOffset);
    const frag = tail.extractContents();
    if (!t.textContent && !t.querySelector('img')) t.innerHTML = '<br>';

    const nb = this.nextBlockFor(block);
    const nt = textEl(nb);
    nt.innerHTML = '';
    nt.appendChild(frag);
    ensurePlaceholder(nt);

    block.after(nb);
    // 提示块（callout）的续行：给新行染上同一色，视觉上还是同一个框。
    // 纯展示标记 —— 序列化只认 data-callout，不会把 [!x] 写重
    if (type === 'bq') {
      if (block.dataset.callout) nb.dataset.coFollow = block.dataset.callout;
      else if (block.dataset.coFollow) nb.dataset.coFollow = block.dataset.coFollow;
    }
    this.placeCaretStart(nb);
    if (batch) return;          // 连着拆：由调用方统一收尾
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  nextBlockFor(block) {
    const type = block.dataset.type;
    if (type === 'li') {
      return mkLi(block.dataset.list || 'ul', '', +block.dataset.indent || 0);
    }
    if (type === 'bq') return mkQuote('', +block.dataset.indent || 0);
    return mkPara('');
  }

  /** 退格合并：把当前块内容并入上一块，光标停在接缝处 */
  mergeBack(block, prev) {
    const pt = textEl(prev);
    const ct = textEl(block);
    while (pt.lastChild && pt.lastChild.nodeName === 'BR') pt.removeChild(pt.lastChild);
    const joinAt = pt.textContent.length;
    while (ct.firstChild) {
      const n = ct.firstChild;
      if (n.nodeName === 'BR') { ct.removeChild(n); continue; }
      pt.appendChild(n);
    }
    block.remove();
    /* 两个空段落合并时，双方的占位 <br> 都被上面的循环跳过了，pt 会一个子节点
       都不剩 —— .w-text 没有行盒就塌成 0 高。视觉上像「一次删了两行」，下一次
       退格还会因为光标无处落脚而甩进更前面那个块（标题里就表现为光标跑到标题
       前面、还亮出 ###）。空块必须留一个占位 <br> 撑住行高与落点。 */
    ensurePlaceholder(pt);
    setCaretOffset(pt, joinAt);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /** Delete 合并：把下一块并入当前块 */
  mergeForward(block, next) {
    const ct = textEl(block);
    const nt = textEl(next);
    while (ct.lastChild && ct.lastChild.nodeName === 'BR') ct.removeChild(ct.lastChild);
    const joinAt = ct.textContent.length;
    while (nt.firstChild) {
      const n = nt.firstChild;
      if (n.nodeName === 'BR') { nt.removeChild(n); continue; }
      ct.appendChild(n);
    }
    next.remove();
    setCaretOffset(ct, joinAt);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  removeBlock(block) {
    const prev = block.previousElementSibling || block.nextElementSibling;
    block.remove();
    if (prev) this.placeCaretEnd(prev);
    else this.root.appendChild(mkPara(''));
    this.renumber();   // 删块可能改变相邻引用的 data-bq-tail（编号同理）
    this.hCoalesce = false;
    this.flush();
  }

  /**
   * 引用整组是一个逻辑块：从组首一路到下一个「空行断出的独立引用」或别的块之前。
   * 别的类型就是自己一块。bqStart 只打在独立引用上（parseMarkdown / buildRecords
   * 两处判据相同），所以「前一块是 bq 且自己没有 bqStart」就是续行。
   *
   * 一行文字仍可各自编辑，但手柄、转换、删除都拿整组当操作单元 —— 组内某一行
   * 不许再被单独改类型或删成半截引用。序列化与虚拟滚动记录保持一行一块不动。
   */
  bqGroupOf(block) {
    if (!block) return [];
    if (block.dataset.type !== 'bq' || !this.root.contains(block)) return [block];
    let first = block;
    while (!first.dataset.bqStart) {
      const p = first.previousElementSibling;
      if (!p || p.dataset.type !== 'bq') break;
      first = p;
    }
    const group = [first];
    let b = first;
    while (b.nextElementSibling && b.nextElementSibling.dataset.type === 'bq'
      && !b.nextElementSibling.dataset.bqStart) {
      b = b.nextElementSibling;
      group.push(b);
    }
    return group;
  }

  /* ---------------- 标题折叠 ----------------
     折叠是**视图状态**，一个字节都不进 md：Markdown 没有「折叠」这个语法，
     把它写进文件只会制造假 diff。折叠时给后续块挂 .w-fold-hide（display:none），
     DOM 不动、序列化照常读全部块 —— 存盘内容与展开时完全一致。

     记忆的键是「级别 + 标题文字」而不是块下标：下标会因为前面插一行而全部错位。
     代价是改了标题文字就自然展开 —— 那本来也是另一节了，不算错误。 */

  foldKey(block) {
    const lv = +(String(block.dataset.type || '').slice(1)) || 1;
    const t = (textEl(block).textContent || '').replace(/\u200b/g, '').trim();
    return lv + '|' + t;
  }

  /** 这一标题管辖到哪一块为止（下一个同级或更高级的标题）；到文档尾返回 null */
  foldStop(block, level) {
    let b = block.nextElementSibling;
    while (b) {
      const m = /^h([1-6])$/.exec(b.dataset.type || '');
      if (m && +m[1] <= level) return b;
      b = b.nextElementSibling;
    }
    return null;
  }

  collapseFold(block) {
    const lv = +(String(block.dataset.type || '').slice(1));
    if (!lv) return;
    const stop = this.foldStop(block, lv);
    block.dataset.folded = '1';
    let b = block.nextElementSibling;
    while (b && b !== stop) { b.classList.add('w-fold-hide'); b = b.nextElementSibling; }
  }

  expandFold(block) {
    const lv = +(String(block.dataset.type || '').slice(1)) || 1;
    delete block.dataset.folded;
    const stop = this.foldStop(block, lv);
    let b = block.nextElementSibling;
    while (b && b !== stop) {
      b.classList.remove('w-fold-hide');
      /* 里面还嵌着别的折叠标题：它自己管的那段继续藏着，直接跳过，
         否则「展开外层」会把内层的折叠一起展开 */
      if (b.dataset.folded === '1' && /^h[1-6]$/.test(b.dataset.type || '')) {
        b = this.foldStop(b, +b.dataset.type.slice(1));
        continue;
      }
      b = b.nextElementSibling;
    }
  }

  toggleFold(block) {
    if (!block || !/^h[1-6]$/.test(block.dataset.type || '')) return false;
    if (block.dataset.folded === '1') { this.expandFold(block); return false; }
    this.collapseFold(block);
    return true;
  }

  expandAllFolds() {
    for (const b of this.root.children) {
      if (b.dataset.folded === '1') delete b.dataset.folded;
      b.classList.remove('w-fold-hide');
    }
  }

  /** 按记住的键重新折叠（切标签 / 重开文件 / 整篇重渲染之后调用） */
  applyFolds(keys) {
    this.expandAllFolds();
    if (!keys || !keys.size) return;
    for (const b of [...this.root.children]) {
      if (!/^h[1-6]$/.test(b.dataset.type || '')) continue;
      if (keys.has(this.foldKey(b))) this.collapseFold(b);
    }
  }

  /** 下一块 / 上一块，跳过被折叠隐藏的（display:none 的块光标进不去，
   *  方向键如果直接取 previousElementSibling 会把光标丢进看不见的地方） */
  siblingVisible(el, dir) {
    let b = dir < 0 ? el.previousElementSibling : el.nextElementSibling;
    while (b && b.classList.contains('w-fold-hide')) {
      b = dir < 0 ? b.previousElementSibling : b.nextElementSibling;
    }
    return b;
  }

  lastVisible() {
    let b = this.root.lastElementChild;
    while (b && b.classList.contains('w-fold-hide')) b = b.previousElementSibling;
    return b;
  }

  /** 块级删除：普通块删一块，引用删整组，表格 / 代码块删整块。
   *  光标落到相邻块末尾；删光了就补一个空段落并站进去。 */
  deleteBlock(block = null) {
    if (!block) block = this.currentBlock();
    if (!block || !this.root.contains(block)) return;
    if (this.blockSelSet.has(block) || block === this.blockSel) this.clearBlockSel();
    const group = this.bqGroupOf(block);
    const first = group[0];
    const last = group[group.length - 1];
    const prev = first.previousElementSibling || last.nextElementSibling;
    for (const b of group) b.remove();
    if (prev && prev.isConnected) this.placeCaretEnd(prev);
    else this.placeCaretStart(this.root.appendChild(mkPara('')));
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  codeNewline() {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const r = sel.getRangeAt(0);
    r.deleteContents();

    // 用 <br> 表示换行。不能往文本节点里塞 '\n'：Chromium 会在下一次输入时
    // 把行尾的 '\n' 规整掉，光标就漂到换行前面去了。序列化时把 <br> 还原成 '\n'。
    // 后面再跟一个零宽空格：否则行尾的 <br> 会被当成占位符，接着输入又跑回上一行。
    const br = document.createElement('br');
    r.insertNode(br);
    const tail = document.createTextNode(ZWSP);
    br.after(tail);
    const after = document.createRange();
    after.setStart(tail, 1);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
    this.hCoalesce = false;
    this.flush();
  }

  /** 光标是否落在「只能放原文的块」里（代码块 / 公式块）—— 粘贴要区别对待。
      只看真正的正文宿主（.w-code / .w-tex）：点语言条那种 contenteditable=false
      的装饰层不算，否则会往一个不可写的地方塞节点。 */
  caretInRawBlock() {
    const block = this.currentBlock();
    if (!block) return false;
    const type = block.dataset.type;
    if (type !== 'code' && type !== 'math') return false;
    const host = textEl(block);
    const sel = window.getSelection();
    if (!sel.rangeCount) return false;
    const node = sel.getRangeAt(0).startContainer;
    const el = node && (node.nodeType === 1 ? node : node.parentElement);
    return !!(el && host.contains(el));
  }

  /** 把一段原文插到光标处（代码块 / 公式块内部的粘贴）。
      换行一律用 <br>，理由同 codeNewline：往文本节点里塞 '\n'，Chromium 下一次
      输入会把行尾那个吃掉，光标漂到换行前面。末尾再垫一个零宽空格，否则以换行
      结尾的粘贴会让光标停在行尾的 <br> 上，接着打字跑回上一行。 */
  insertRawText(text) {
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    /* 空块里只有一个占位 <br>：先摘掉再插，否则粘进来的内容前面会多一个空行
       （序列化时那个 <br> 就是一次换行）。空块里光标只可能在开头，所以直接归位。 */
    const block = this.currentBlock();
    const host = block ? textEl(block) : null;
    if (host && host.childNodes.length === 1 && host.firstChild.nodeName === 'BR') {
      host.textContent = '';
      const atStart = document.createRange();
      atStart.selectNodeContents(host);
      atStart.collapse(true);
      sel.removeAllRanges();
      sel.addRange(atStart);
    }
    const r = sel.getRangeAt(0);
    r.deleteContents();
    const frag = document.createDocumentFragment();
    const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
    lines.forEach((ln, i) => {
      if (i) frag.appendChild(document.createElement('br'));
      if (ln) frag.appendChild(document.createTextNode(ln));
    });
    const tail = document.createTextNode(ZWSP);
    frag.appendChild(tail);
    r.insertNode(frag);       // insertNode 会把 frag 的孩子搬走，tail 的引用不受影响
    const after = document.createRange();
    after.setStart(tail, tail.nodeValue.length);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
    this.hCoalesce = false;
    this.flush();
  }

  /** 有序列表重新编号（每个连续 run 各自从头算，嵌套层级各自计数）。
   *  顺手维护引用组的 data-bq-tail（前行是否紧跟一条未断开的引用，
   *  CSS 拿它折叠引用框 —— 不能用 :has(+ ...)，见 styles.css 的说明）。
   *  所有结构变化路径都会调用本方法，这里注解零额外扫描成本。 */
  renumber() {
    /* 视口模式：编号在所有记录上算（窗口外的块也要正确），只把结果套回窗口 */
    if (this.virtual) { this._renumberVirtual(); return; }
    let counters = [];
    for (const b of this.root.children) {
      if (b.dataset.type === 'bq') {
        const nx = b.nextElementSibling;
        if (nx && nx.dataset.type === 'bq' && !nx.dataset.bqStart) b.dataset.bqTail = '1';
        else delete b.dataset.bqTail;
      }
      /* 子内容块不打断列表（既不清空计数，也不占编号） */
      if (b.dataset.type === 'lc') continue;
      if (b.dataset.type !== 'li') { counters = []; continue; }
      if (b.dataset.list !== 'ol') continue;
      const ind = +b.dataset.indent || 0;
      counters.length = ind + 1;
      if (counters[ind] == null) {
        /* 序列首项：显式起点说了算（md 里 `3.` 开头），默认 1 */
        counters[ind] = +(b.dataset.start || 1);
      } else {
        counters[ind] += 1;
        /* 起点只属于序列首项。搬块、删首项之后，原来带着 start 的那一项可能
           已经排到中间 —— 残留的 start 会在它下次成为首项时把整组带歪 */
        if (b.dataset.start) delete b.dataset.start;
      }
      const num = counters[ind];
      b.dataset.num = String(num);
      /* marker 永远是首孩子（mkLi 先造它）——命中就不必 querySelector，
         万行文档 li 数以万计，这个查询在载入路径上是白扔的时间 */
      let m = b.firstElementChild;
      if (!m || !m.classList.contains('w-li-marker')) m = b.querySelector('.w-li-marker');
      if (m && m.textContent !== num + '.') m.textContent = num + '.';
    }
  }

  /* ---------------- 行内格式 ---------------- */

  /** 选区是否老老实实待在某一个单元格里。是就返回那个单元格，否则 null。
   *
   *  行内格式**可以**在单元格里套（`**张三**`、`==张三==` 在 Markdown 表格里合法，
   *  解析与序列化两头都认），但只能在**同一格**里：跨格 extractContents 会把
   *  `<td>` 一起搬进 `<mark>`，表格当场散架。以前这里一刀切全禁，结果是
   *  「表格里的字选得中、却加不了粗也高亮不了」。 */
  selInOneCell() {
    const cell = this.currentCell();
    if (!cell) return null;
    const sel = window.getSelection();
    if (!sel.rangeCount) return null;
    const r = sel.getRangeAt(0);
    const elOf = (n) => (n.nodeType === 1 ? n : n.parentElement);
    const from = elOf(r.startContainer);
    const to = elOf(r.endContainer);
    if (!from || !to || !cell.contains(from) || !cell.contains(to)) return null;
    return cell;
  }

  /** 行内切换：有选区就包一层，没有就插入零宽占位继续输入 */
  toggleInline(kind) {
    if (this.currentCell() && !this.selInOneCell()) return;   // 跨格不套格式
    const sel = window.getSelection();
    if (!sel.rangeCount || !this.currentBlock()) return;

    const map = { strong: 'bold', em: 'italic', del: 'strikeThrough' };
    if (map[kind]) {
      // 交给浏览器：它自带的开关语义最稳，产出 <b>/<i>/<strike>，序列化能认
      document.execCommand(map[kind]);
      this.hCoalesce = false;
      this.flush();
      return;
    }

    const range = sel.getRangeAt(0);
    const elOf = (n) => (n && n.nodeType === 1 ? n : (n ? n.parentElement : null));
    const codeAt = (node) => {
      const el = elOf(node);
      const c = el && el.closest ? el.closest('code') : null;
      /* 代码块 / 公式块的正文用 .w-code / .w-tex 装着，不是行内码 */
      return c && this.root.contains(c) && !c.closest('.w-code, .w-tex') ? c : null;
    };

    /* 没有选区：已经在码里就是「取消」，否则插一个占位码接着输入 */
    if (range.collapsed) {
      const code = codeAt(range.startContainer);
      if (!code) {
        const el = document.createElement('code');
        el.textContent = ZWSP;
        range.insertNode(el);
        placeCaret(el.firstChild, 1);
      } else {
        /* 取消整个码，光标留在原内容末尾 —— 拆完再找原位置是找不到的 */
        const text = document.createTextNode(code.textContent);
        code.replaceWith(text);
        placeCaret(text, text.nodeValue.length);
      }
      this.hCoalesce = false;
      this.flush();
      return;
    }

    /* 有选区：跨块 / 跨格都不碰 —— extractContents 会把块结构一起搬走 */
    const host = this.currentCell() || this.currentBlock();
    if (!host) return;
    const from = elOf(range.startContainer);
    const to = elOf(range.endContainer);
    if (!from || !to || !host.contains(from) || !host.contains(to)) return;

    /* 统一切法：把选中的内容**取出来**，先剥掉里面所有的 `<code>` 外壳，
       再决定「取消」还是「重新包一层」。这样不管怎么选都不会套出
       `<code><code>`：整段本来是码 → 取消；夹着普通文字 → 整段变码。

       ⛔ 别用 `commonAncestorContainer.closest('code')` 判「已经在码里」：
       拖选时起点常停在前一个文本节点的末尾，选区明明只盖着码，判断却是
       null —— 于是又包一层，用户看到的就是「两层行内码、样式错乱」。

       ⛔ 也别让选区端点停在码里：`Range.insertNode` 插在 startContainer
       处，端点落在码内时新元素会插进 `<code>` 里面，照样是两层。边界先
       抬到这个码的外面 —— 顺带把「只选中码里一半」变成「整个码」，
       语义正好是取消。 */
    const lift = (node, atStart) => {
      const c = codeAt(node);
      if (!c) return null;
      const parent = c.parentNode;
      let i = 0;
      for (let n = parent.firstChild; n && n !== c; n = n.nextSibling) i++;
      return { node: parent, offset: i + (atStart ? 0 : 1) };
    };
    const ls = lift(range.startContainer, true);
    const le = lift(range.endContainer, false);
    if (ls) range.setStart(ls.node, ls.offset);
    if (le) range.setEnd(le.node, le.offset);

    const frag = range.extractContents();
    const codes = [...frag.querySelectorAll('code')];
    /* 码外一个正经字都没有 = 这次点击的语义是「取消码」 */
    const unwrap = codes.length > 0 && !hasVisibleText(textOutsideCodes(frag));

    /* 残留的嵌套（粘贴的富文本、旧版本存下的）一并拆平；被切开的码
       （选中码里一部分）也在这里变成纯文本 */
    for (let c = frag.querySelector('code'); c; c = frag.querySelector('code')) {
      const parent = c.parentNode;
      while (c.firstChild) parent.insertBefore(c.firstChild, c);
      c.remove();
    }

    if (unwrap) {
      const last = frag.lastChild;
      range.insertNode(frag);
      /* 光标落到原内容末尾：取消后多半是要接着改这段字 */
      if (last) placeCaret(last, last.nodeType === 1 ? last.childNodes.length : last.nodeValue.length);
    } else if (hasVisibleText(frag.textContent)) {
      const el = document.createElement('code');
      el.appendChild(frag);
      range.insertNode(el);
      const after = document.createRange();
      after.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(after);
    } else {
      /* 选中的全是空白：原样放回，别造出一个只有空格的行内码 */
      range.insertNode(frag);
    }

    /* extract 之后原地会留下空壳（选区正好盖住整个码时，原 code 被掏空）：
       它的背景和内边距还在，视觉上就是一小块莫名的色块 */
    for (const c of host.querySelectorAll('code')) {
      if (!hasVisibleText(c.textContent)) c.remove();
    }

    this.hCoalesce = false;
    this.flush();
  }

  /** 高亮：<mark> ↔ `==文字==`。返回 'on' / 'off' / false（没动）。
   *
   *  不走 execCommand：它只认 hiliteColor/bgColor，产出的是 <span style="background">，
   *  而我们的「文件就是纯文本 Markdown」这条底线要求能序列化回 `==文字==`。
   *  只处理同一段里的选区 —— 跨段取内容会把两段的块结构一起拆散。 */
  toggleMark() {
    /* 单元格里也能高亮，但只限单格内 —— 跨格会把表格结构拆散（同 toggleInline） */
    const cell = this.currentCell();
    if (cell && !this.selInOneCell()) return false;
    const sel = window.getSelection();
    if (!sel.rangeCount) return false;
    const block = cell || this.currentBlock();
    if (!block) return false;
    const range = sel.getRangeAt(0);
    const elOf = (n) => (n.nodeType === 1 ? n : n.parentElement);
    const from = elOf(range.startContainer);
    const to = elOf(range.endContainer);
    if (!from || !to || !block.contains(from) || !block.contains(to)) return false;

    /* 判断「已经在 mark 里」不能只看端点落在哪个元素：拖选一个高亮词时，起点常常
       停在它前面那个文本节点的末尾，closest('mark') 是空的。改成看选中文字本身
       和 mark 的文字是否一致 —— 一致就是「整块选中」，脱掉。 */
    const mark = from.closest('mark') || to.closest('mark');
    if (mark) {
      if (mark.textContent.trim() !== String(sel).trim()) return false;  // 只选中半块：不动，免得出 ==== 
      const text = document.createTextNode(mark.textContent);
      mark.replaceWith(text);
      const r = document.createRange();
      r.setStart(text, 0);
      r.setEnd(text, text.nodeValue.length);
      sel.removeAllRanges();
      sel.addRange(r);
      this.hCoalesce = false;
      this.flush();
      return 'off';
    }
    if (range.collapsed) return false;
    const el = document.createElement('mark');
    el.appendChild(range.extractContents());
    range.insertNode(el);
    const after = document.createRange();
    after.setStartAfter(el);
    after.collapse(true);
    sel.removeAllRanges();
    sel.addRange(after);
    this.hCoalesce = false;
    this.flush();
    return 'on';
  }

  /* ---------------- 高亮重复行 ---------------- */

  /** 现在有没有标亮着 —— 直接问 DOM，不另存一份布尔值。
   *
   *  标记只存在于块节点上，而**所有重建都会把节点换掉**：切模式走 _render、
   *  视口搬家走 _windowAt、撤销大文档走 _restoreRecords、整篇替换（大段粘贴）
   *  也走 _render。另存一份的后果就是它跟 DOM 说两套 —— 用户看到的是
   *  「切完模式菜单勾还亮着，点第一次只是把这个勾去掉」。从 DOM 读出来就
   *  永远不会说谎，也不必在每条重建路径上记得补一句复位（漏一条就是同一个 bug）。 */
  get dupOn() { return !!this.root.querySelector('.w-dup'); }

  /** 把「内容出现不止一次」的块标出来，返回标了多少块。
   *
   *  按块算而不是按行算：代码块是「一个块十行」，行级标记在 DOM 里落不下去；
   *  而这里的「一块」正是编辑时的一行（代码块 / 表格除外）。
   *  视口渲染的大文档只标当前可见的那些块 —— 看不见的部分标了也没人看见。 */
  paintDuplicates() {
    this.clearDuplicates();
    const groups = new Map();
    for (const b of this.root.children) {
      const t = (b.textContent || '').trim();
      if (!t) continue;
      const g = groups.get(t);
      if (g) g.push(b); else groups.set(t, [b]);
    }
    let n = 0;
    for (const g of groups.values()) {
      if (g.length < 2) continue;
      for (const b of g) { b.classList.add('w-dup'); n++; }
    }
    return n;
  }

  clearDuplicates() {
    for (const b of this.root.querySelectorAll('.w-dup')) b.classList.remove('w-dup');
  }

  /** 保留旧接口：菜单里的「加粗/斜体」等通过标记字符串调用 */
  wrapInline(marker) {
    const map = { '**': 'strong', '_': 'em', '`': 'code', '~~': 'del' };
    this.toggleInline(map[marker] || 'strong');
  }

  /* ---------------- 块级命令 ---------------- */

  /** 在光标所在块上切换列表类型；同类型再点一次取消 */
  toggleList(kind) {
    const block = this.currentBlock();
    if (!block) return;
    if (block.dataset.type === 'lc') {
      /* 子内容块点列表：在原地变成所属层级的列表项（不另起一行、不丢层级） */
      this.toListItem(block, +block.dataset.indent || 0, kind);
      return;
    }
    if (block.dataset.type === 'li') {
      const same = (block.dataset.list || 'ul') === kind;
      if (same) { this.toParagraph(block, null); return; }
      this._setListKind(block, kind);
      this.renumber();
      this.hCoalesce = false;
      this.flush();
      this.placeCaretEnd(block);
      return;
    }

    /* 段落/标题/引用/代码块 → 列表，内容跟过去（代码块按行拆成一个条目一行） */
    this.convertBlock('li', { list: kind });
  }

  /** 列表项原地换 kind（ul / ol / task）：只换 marker，文本与缩进不动。
      不调 renumber —— 批量转换时让调用方在最外层重排一次。 */
  _setListKind(block, kind) {
    block.dataset.list = kind;
    block.classList.toggle('w-task', kind === 'task');
    if (kind === 'task') {
      const marker = block.querySelector('.w-li-marker');
      if (marker) {
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.className = 'w-check';
        cb.tabIndex = -1;
        cb.contentEditable = 'false';
        marker.replaceWith(cb);
      }
    } else {
      const cb = block.querySelector('.w-check');
      if (cb) {
        const m = document.createElement('span');
        m.className = 'w-li-marker';
        m.contentEditable = 'false';
        m.textContent = kind === 'ol' ? '1.' : '•';
        cb.replaceWith(m);
      }
    }
  }

  /** 标题级别：0 = 正文 */
  toggleHeading(level) {
    const block = this.currentBlock();
    if (!block) return;
    const cur = block.dataset.type;
    if (cur === 'table' || cur === 'hr') return;
    const target = level === 0 ? 'p' : 'h' + level;
    if (cur === target) {
      // 同级标题再点一次 = 退回正文（原地搬行内节点，光标位置不跳）
      if (level !== 0) this.toParagraph(block, null);
      return;
    }
    /* 代码块/公式是多行块，转标题或正文得按行拆开，压成一行等于丢内容；
       其余块统一按 Markdown 源搬家 —— 用 textContent 会把 **加粗** 这类
       行内格式削掉。退回正文这条走原地搬节点，光标位置不跳 */
    if (level === 0) {
      if (cur === 'code' || cur === 'math') this.convertBlock('p');
      else this.toParagraph(block, null);
      return;
    }
    this.convertBlock(target);
  }

  /** 在当前块之后插入一个新块并聚焦 */
  insertAfter(block, nb) {
    const anchor = block || this.root.lastElementChild;
    if (anchor) anchor.after(nb);
    else this.root.appendChild(nb);
    return nb;
  }

  /**
   * 在光标所在块前/后插入一段 Markdown（「插入目录」走这条）。
   * 用 parseMarkdown 而不是手搓 DOM：块类型、行内结构才能和正常渲染完全一致，
   * 否则插入的列表可能缺 marker、有序列表编号也不对。
   */
  insertMarkdown(md, before = false) {
    const frag = parseMarkdown(md);
    if (!frag.firstChild) return false;
    const block = this.currentBlock();
    if (!block) this.root.appendChild(frag);
    else if (before) block.before(frag);
    else block.after(frag);
    this.renumber();
    this.flush();
    return true;
  }

  /**
   * 把光标所在的块**原地**换成另一种类型，内容跟过去。
   *
   * 「换类型」和「插入一个新块」是两件事。此前：
   *   · 代码块上点「引用」—— 毫无反应（引用那条分支只认段落和标题）；
   *   · 引用上点「代码块」—— 引用原地不动，下面凭空多出一个空代码块。
   * 两个方向都不是用户要的，根子在于每个命令各写了一套「只认某几种源类型」的判断。
   * 这里统一成一条：凡是「一行文本」的块都能互转。
   *
   * 表格与分割线没有可搬的文本，返回 false 由调用方另起新块。
   * 代码块和公式是多行的，转给逐行块（段落/标题/列表/引用）时**按行拆开** ——
   * 压成一行才是真丢内容。
   */
  convertBlock(type, opts = {}) {
    const cur = this.currentBlock();
    if (!cur) return false;
    const nodes = this._convertNodes(cur, type, opts);
    if (!nodes) return false;
    this.placeCaretEnd(nodes[nodes.length - 1]);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    return true;
  }

  /** convertBlock 的本体：把 cur（引用整组）换成 type，返回新节点数组；
      不该转（表格 / 分割线 / 已经是这个类型）返回 null。
      光标、重排、入栈交给调用方 —— 批量转换要一次重排、一次入栈，
      逐块 flush 会把一步撤销拆成 N 步。 */
  _convertNodes(cur, type, opts = {}) {
    /* 引用整组是一个逻辑块：光标落在续行上也要连组首一起转，否则第二行会被
       单独改成标题、留下半截引用。别的类型 group 就只有自己，下面与原来等价。 */
    const group = this.bqGroupOf(cur);
    const block = group[0];
    const last = group[group.length - 1];
    const from = block.dataset.type || 'p';
    if (from === 'table' || from === 'hr') return null;
    if (from === type) return null;

    const src = group.map((b) => blockMarkdownText(b)).join('\n');
    /* 只有代码/公式能把多行塞进一个块；其余类型一行一块。
       末尾的空行是代码块那个"空末行"的产物，搬过去只会多出一行空白 */
    let lines;
    if (type === 'code' || type === 'math') lines = [src];
    else {
      lines = src.split('\n');
      while (lines.length > 1 && !lines[lines.length - 1].trim()) lines.pop();
    }

    const nodes = lines.map((line, i) => {
      switch (type) {
        case 'code':
          return mkCode(line, opts.lang != null ? opts.lang : (from === 'code' ? block.dataset.lang || '' : ''));
        case 'math': return mkMath(line);
        // 只有第一行顶 [!info] 头，其余是续行（见下面的 coFollow）
        case 'bq': return mkQuote(line, 0, i === 0 ? opts.callout || '' : '');
        case 'li': return mkLi(opts.list || 'ul', line,
          from === 'lc' ? Math.min(MAX_INDENT, +(block.dataset.indent || 0)) : 0, false, 1);
        default: return /^h[1-6]$/.test(type) ? mkHeading(+type[1], line) : mkPara(line);
      }
    });

    /* 换掉之后邻居就找不回来了，先记下整组后面的那块（提示块续行清理要用） */
    const next0 = last.nextElementSibling;
    block.replaceWith(nodes[0]);
    for (let i = 1; i < nodes.length; i++) nodes[i - 1].after(nodes[i]);
    /* 组内其余行一起摘掉：它们是同一个逻辑块的正文，不能留下来当独立块 */
    for (let i = 1; i < group.length; i++) group[i].remove();

    /* 引用组的边界不能因为换类型就凭空消失。原来这两块之间隔着别的东西，
       转成引用后不该被紧凑规则吸进旁边的框 —— 那等于顺手改了另一块的语义。
       两个方向都要管：前一块是引用 → 自己另起一组；后一块是引用 → 把它断开 */
    if (type === 'bq') {
      const pb = nodes[0].previousElementSibling;
      if (pb && pb.dataset && pb.dataset.type === 'bq') nodes[0].dataset.bqStart = '1';
      const nx = nodes[nodes.length - 1].nextElementSibling;
      if (nx && nx.dataset && nx.dataset.type === 'bq' && !nx.dataset.bqStart) nx.dataset.bqStart = '1';
      /* 多行转提示块：后面几行是同一个框的正文续行，不该各顶一个 [!x] 头 */
      if (opts.callout) {
        for (let i = 1; i < nodes.length; i++) nodes[i].dataset.coFollow = opts.callout;
      }
    } else if (from === 'bq' && block.dataset.callout) {
      /* 提示块的头被转走了：紧跟的续行会变成「没有头的染色块」，一并摘掉 */
      const co = block.dataset.callout;
      let n = next0;
      while (n && n.dataset && n.dataset.type === 'bq' && n.dataset.coFollow === co) {
        delete n.dataset.coFollow;
        n = n.nextElementSibling;
      }
    }

    return nodes;
  }

  /** 把选中的块整体换成同一类型（块选中右键菜单用）。
      一次 renumber、一次入栈：撤销一步就回到转换前。 */
  setSelectionType(type, opts = {}) {
    const list = this.selectedBlocks();
    if (!list.length) return false;
    const made = [];
    const kind = opts.list || 'ul';
    for (const b of list) {
      if (!b.isConnected) continue;
      /* 列表项换列表类型是原地改 marker，不走 _convertNodes（from===type） */
      if (type === 'li' && b.dataset.type === 'li') {
        this._setListKind(b, kind);
        for (const x of this.bqGroupOf(b)) made.push(x);
        continue;
      }
      const nodes = this._convertNodes(b, type, opts);
      if (nodes) made.push(...nodes);
    }
    if (!made.length) return false;
    /* 转换之后旧节点全被换掉了：重新选中新的一批，模式继续（用户可以接着
       右键当正文/标题，或直接 Esc 退出） */
    this.blockSelSet.clear();
    for (const n of made) { this.blockSelSet.add(n); n.classList.add('w-sel'); }
    this.blockSel = made[0];
    this.renumber();
    this.hCoalesce = false;
    this._afterBlockSel();
    this.flush();
    return true;
  }

  /** 选中块拼回 Markdown（「复制为 Markdown」）。
      块之间按原文的空行习惯走：同一段列表、同一组引用之间不空行。
      ⛔ 别用 blockMarkdownText：它只给块内文本，列表项会丢掉 `- ` / `1. `，
      复制出去粘到别的编辑器里就是一堆裸段落。 */
  selectionMarkdown() {
    const list = this.selectedBlocks();
    if (!list.length) return '';
    const out = [];
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      /* 只有「真的挨着」且同属一组才不空行。非连续多选时中间隔着没选的块，
         两条列表项各自是独立段落，粘出去必须分开 */
      if (i) {
        const adjacent = list[i - 1].nextElementSibling === b;
        out.push(adjacent && this.sameBlockGroup(list[i - 1], b) ? '\n' : '\n\n');
      }
      const rb = rawBlock(b);
      if (rb.type === 'li') {
        const kind = b.dataset.list || 'ul';
        const pad = ' '.repeat(Math.max(0, +(b.dataset.indent || 0)) * 2);
        const mark = kind === 'ol' ? `${+(b.dataset.num || 1)}. `
          : kind === 'task' ? `- [${b.dataset.checked === '1' ? 'x' : ' '}] ` : '- ';
        out.push(pad + mark + (rb.text || ''));
      } else if (rb.type === 'lc') {
        const pad = ' '.repeat((Math.max(0, +(b.dataset.indent || 0)) + 1) * 2);
        out.push(pad + (rb.text || ''));
      } else {
        out.push((rb.lines || [rb.text || '']).join('\n'));
      }
    }
    return out.join('');
  }

  /** 相邻两块在原文里是不是「贴着」的（同列表 / 同引用组） */
  sameBlockGroup(a, b) {
    const ta = a.dataset.type;
    const tb = b.dataset.type;
    if (ta === 'li' && tb === 'li') return true;
    if (ta === 'bq' && tb === 'bq' && !b.dataset.bqStart) return true;
    return false;
  }

  insertBlock(type) {
    const block = this.currentBlock();
    if (type === 'hr') {
      const hr = mkHr();
      this.insertAfter(block, hr);
      /* 不垫空段落：分割线自己是独立块，插入后选中它（可立刻 Delete 撤销，
         或按 Enter / 打字在它下方开一行）。落脚行按需产生，不是插入的副产物。 */
      this.selectBlock(hr);
      this.hCoalesce = false;
      this.flush();
      return;
    }
    if (type === 'code' || type === 'math') {
      /* 有内容的块一律原地改类型：在引用上点「代码块」，要的是这段引用变成代码，
         而不是引用不动、下面多一个空代码块。表格/分割线没有文本可搬，才另起新块 */
      if (this.convertBlock(type)) return;
      const nb = type === 'code' ? mkCode('', '') : mkMath('');
      // 空行上直接顶替，别在代码块前留一个空段落
      if (block && block.dataset.type === 'p' && this.isEmptyBlock(block)) block.replaceWith(nb);
      else this.insertAfter(block, nb);
      this.placeCaretStart(nb);
      this.hCoalesce = false;
      this.flush();
      return;
    }
    if (type === 'quote') {
      if (block && block.dataset.type === 'bq') {
        /* 引用整组是一个逻辑块：取消引用也要整组退回正文（不能只把光标那一行
           变成段落、留下半截引用）；提示块则只是摘样式、引用保留 */
        const head = this.bqGroupOf(block)[0];
        if (head.dataset.callout) this.clearCallout(head);
        else this.convertBlock('p');
        return;
      }
      this.convertBlock('bq');
      return;
    }
  }

  /** 插入表格；rows 含表头行 */
  insertTable(rows = 3, cols = 3) {
    const block = this.currentBlock();
    const t = mkTable(rows, cols);
    // 光标停在空行上时直接顶替它，避免表格前面多出一个空段落
    if (block && block.dataset.type === 'p' && this.isEmptyBlock(block)) block.replaceWith(t);
    else this.insertAfter(block, t);
    // 表格落在文档末尾时补一个段落，否则回车/方向键没地方落脚
    if (!t.nextElementSibling) t.after(mkPara(''));
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    this.focusCell(t, 0, 0);
  }

  /* ---------------- 表格 ---------------- */

  tableInfo() {
    const cell = this.currentCell();
    if (!cell) return null;
    const table = cell.closest('table');
    const block = table.closest('.w-block');
    const rows = [...table.querySelectorAll('tr')];
    const row = cell.parentElement;
    return {
      cell, table, block, rows,
      rowIdx: rows.indexOf(row),
      colIdx: [...row.children].indexOf(cell),
      cells: [...table.querySelectorAll('th,td')],
    };
  }

  cellIndex(cell) {
    const table = cell.closest('table');
    return [...table.querySelectorAll('th,td')].indexOf(cell);
  }

  /** 单元格按 `<br>` 切出的「行」区间（字符偏移，左闭右开）。
   *
   *  空单元格里的 `<br>` 是 mkCell 放的光标占位，末尾那个 `<br>` 同理 ——
   *  `tableToMarkdown()` 也是这么判的（没有文字就整格写空）。它们**不算新的一行**：
   *  算进去的话，空格子里按 ↓ 会被当成「格内还有下一行」而放行给浏览器，
   *  浏览器在表格里按阅读顺序走，于是 ↓ 变成往右跳一格。
   *
   *  偏移口径与 setCaretOffset / Range.toString() 一致：`<br>` 不占字符、
   *  零宽空位算 1 个字符。内联元素（<strong>/<mark>…）里的文本用 TreeWalker
   *  按文档顺序累加，不能只看直接子节点。 */
  cellLines(cell) {
    const lines = [];
    let start = 0;
    let end = 0;
    const walk = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT);
    let n = walk.nextNode();
    while (n) {
      if (n.nodeType === 3) end += n.nodeValue.length;
      else if (n.nodeName === 'BR') { lines.push({ start, end }); start = end; }
      n = walk.nextNode();
    }
    lines.push({ start, end });
    /* 只丢最后一个空段：连续两个空段说明用户真的按过 Shift+Enter，
       得留一行给他站。整格只有一个占位 <br> 时丢完也还剩一行。 */
    const last = lines[lines.length - 1];
    if (lines.length > 1 && last.start === last.end) lines.pop();
    return lines;
  }

  /** 指定端点在格内的字符偏移。有选区时要读 focus 端（光标所在），
   *  不能用 range 的 start —— 反向选择时两者不是同一个位置。 */
  cellOffsetAt(cell, node, offset) {
    if (!node || !cell.contains(node)) return 0;
    const pre = document.createRange();
    pre.selectNodeContents(cell);
    try { pre.setEnd(node, offset); } catch { return 0; }
    return pre.toString().length;
  }

  /** 表格右下角那一格、光标又在末尾 —— 这是「↓ / → 出表」唯一的出口 */
  atTableExit(info) {
    if (!info) return false;
    if (info.rowIdx !== info.rows.length - 1) return false;
    if (info.colIdx !== info.cell.parentElement.children.length - 1) return false;
    return this.isCaretAtEnd(info.cell);
  }

  /** 表格里的 ↑↓：**一律自己接管**，绝不交给浏览器默认行为。
   *
   *  单元格没有自己的「行」，浏览器把整张表当一溜行内盒子，↑↓ 走的是
   *  **阅读顺序**（中间格 ↓ 往右跑，和 → 一模一样）。旧版只在「格内没有
   *  下一行」时才 preventDefault，其余情况放行给浏览器做「格内行移动」——
   *  可浏览器在表格里根本不做格内行移动。再加上空单元格的占位 `<br>`
   *  被算成真换行，同一个格子光标在 `<br>` 前 / 后行为还不一样，这就是
   *  用户看到的「有时候上下、有时候左右」。
   *
   *  顺序：格内还有硬换行（Shift+Enter）先走格内那一行；走完了才到同一列的
   *  相邻表格行 —— `tableInfo().rows` 含 thead，表头是第 0 行，↑↓ 都能进出。
   *  到上下边界停住；只有右下角那一格 ↓ 出表（和 → 共用判据）。
   *  Shift+↑/↓ 也走这条纵向路径，用 setBaseAndExtent 把选区扩到目标位置。 */
  arrowInCell(e, info) {
    /* 这一下不能省、也不能只在某些分支做：浏览器默认在表格里就是横向跳。 */
    e.preventDefault();
    const down = e.key === 'ArrowDown';
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const lines = this.cellLines(info.cell);
    const off = this.cellOffsetAt(info.cell, sel.focusNode, sel.focusOffset);
    let li = lines.findIndex((l) => off < l.end);
    if (li < 0) li = lines.length - 1;
    const col = off - lines[li].start;
    const anchor = { node: sel.anchorNode, offset: sel.anchorOffset };

    let target = info.cell;
    let dst;
    if (down ? li < lines.length - 1 : li > 0) {
      dst = lines[li + (down ? 1 : -1)];               // 格内上 / 下一行
    } else {
      const row = info.rows[info.rowIdx + (down ? 1 : -1)];
      if (!row) {
        if (down && this.atTableExit(info)) this.caretAfterBlock(info.block);
        return;                                        // 上下边界：停住
      }
      target = row.children[info.colIdx];
      if (!target) return;
      const dl = this.cellLines(target);
      /* 往下进目标格落在它第一行、往上落在最后一行，行内按同一字符列对齐 */
      dst = dl[down ? 0 : dl.length - 1];
    }
    setCaretOffset(target, dst.start + Math.min(col, dst.end - dst.start));
    if (e.shiftKey && anchor.node && anchor.node.isConnected) {
      const r = sel.getRangeAt(0);
      sel.setBaseAndExtent(anchor.node, anchor.offset, r.startContainer, r.startOffset);
    }
  }

  focusCell(block, row, col) {
    const table = block.querySelector('table');
    const rows = [...table.querySelectorAll('tr')];
    const cell = rows[row] && rows[row].children[col];
    if (!cell) return;
    this.root.focus();
    setCaretOffset(cell, 0);
  }

  moveCell(dir) {
    const info = this.tableInfo();
    if (!info) return;
    const { table, cell } = info;
    let cells = [...table.querySelectorAll('th,td')];
    let idx = cells.indexOf(cell) + dir;
    if (idx >= cells.length) {
      this.addRow('end');
      cells = [...table.querySelectorAll('th,td')];
      idx = cells.indexOf(cell) + dir;
    }
    if (idx < 0) idx = 0;
    if (idx >= cells.length) idx = cells.length - 1;
    const target = cells[idx];
    if (target) setCaretOffset(target, target.textContent.length);
  }

  cellEnter() {
    const info = this.tableInfo();
    if (!info) return;
    const { table, rowIdx, colIdx, rows } = info;
    // 整行都空时回车 = 退出表格，在下方开段落（Typora 约定，和引用/列表的
    // 「空行回车退出」是同一套双击模式）。不然空行回车只会不停加行，出不来。
    const row = rows[rowIdx];
    const rowEmpty = [...row.children].every((c) => !(c.textContent || '').replace(/\u200b/g, '').trim());
    if (rowEmpty) {
      const block = table.closest('.w-block');
      const p = this.insertEmptyAfter(block);
      this.placeCaretStart(p);
      this.flush();
      return;
    }
    if (rowIdx >= rows.length - 1) this.addRow('below');
    const rows2 = [...table.querySelectorAll('tr')];
    const target = rows2[rowIdx + 1] && rows2[rowIdx + 1].children[colIdx];
    if (target) setCaretOffset(target, target.textContent.length);
  }

  /**
   * 插行。pos: 'above' | 'below' | 'end'
   * 落到表头行上时统一插进数据区（表头上方插一行没有意义）
   */
  addRow(pos = 'below') {
    const info = this.tableInfo();
    if (!info) return;
    const { table, cell } = info;
    const cols = table.querySelector('thead tr').children.length;
    const tr = document.createElement('tr');
    for (let i = 0; i < cols; i++) tr.appendChild(mkCell('td', '', this.colAlign(table, i)));

    const tbody = table.querySelector('tbody');
    const curRow = cell.parentElement;
    if (curRow.parentElement.tagName === 'THEAD') tbody.prepend(tr);
    else if (pos === 'above') curRow.before(tr);
    else if (pos === 'end') tbody.appendChild(tr);
    else curRow.after(tr);

    this.hCoalesce = false;
    this.flush();
  }

  colAlign(table, i) {
    const arr = (table.dataset.aligns || '').split(',');
    return arr[i] || '';
  }

  /** 设置当前列的对齐方式（'' / left / center / right） */
  setColAlign(align) {
    const info = this.tableInfo();
    if (!info) return;
    const { table, colIdx } = info;
    const arr = (table.dataset.aligns || '').split(',');
    while (arr.length <= colIdx) arr.push('');
    arr[colIdx] = align;
    table.dataset.aligns = arr.join(',');
    for (const tr of table.querySelectorAll('tr')) {
      const c = tr.children[colIdx];
      if (!c) continue;
      if (align) { c.dataset.align = align; c.style.textAlign = align; }
      else { delete c.dataset.align; c.style.textAlign = ''; }
    }
    this.hCoalesce = false;
    this.flush();
  }

  /* ---------------- 块级对齐 / 行内颜色与字号 ---------------- */

  /**
   * 设置块级对齐（'' / left / center / right）。返回实际生效的块数。
   * 块多选时整组一起改；不支持对齐的块（列表 / 引用 / 表格）直接跳过 ——
   * 菜单里那一行本来就不该摆出来，这里再兜一道，免得快捷键绕过菜单改坏结构。
   */
  setBlockAlign(align) {
    const list = (this.blockSelSet && this.blockSelSet.size)
      ? [...this.blockSelSet]
      : [this.currentBlock()].filter(Boolean);
    let n = 0;
    for (const b of list) {
      if (!canAlignBlock(b)) continue;
      if (align) b.dataset.align = align; else delete b.dataset.align;
      n++;
    }
    if (!n) return 0;
    /* 一次操作 = 一步撤销：不和前面的打字合并 */
    this.hCoalesce = false;
    this.flush();
    return n;
  }

  /** 当前块的对齐；不支持对齐的块返回 null（菜单据此决定摆不摆那一行） */
  currentAlign() {
    const b = this.currentBlock();
    if (!b || !canAlignBlock(b)) return null;
    return b.dataset.align || '';
  }

  /** 光标处 / 选中的图片；没有就返回 null（右键菜单据此决定摆不摆「图片」组） */
  currentImage() {
    /* 先看图片选中态：点图之后光标只在图后面（不是落在图里），右键/对齐/删除
       都靠它认出「现在选的是哪张图」 */
    if (this.selImg && this.selImg.isConnected && this.root.contains(this.selImg)) return this.selImg;
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    /* 图片被点中时选区有三种形态：光标停在父节点且 offset 指向图片、
       光标停在图片内、起点落在图片本身。三种都认 */
    const at = (n, off) => {
      if (!n) return null;
      if (n.nodeType !== 1) return null;
      if (n.tagName === 'IMG') return n;
      const k = n.childNodes[off];
      return k && k.tagName === 'IMG' ? k : null;
    };
    const hit = at(range.startContainer, range.startOffset) || at(range.endContainer, range.endOffset);
    if (hit && this.root.contains(hit)) return hit;
    const el = range.startContainer.nodeType === 1
      ? range.startContainer : range.startContainer.parentElement;
    const img = el && el.closest ? el.closest('img') : null;
    return img && this.root.contains(img) ? img : null;
  }

  currentImageAlign() {
    const img = this.currentImage();
    return img ? (img.dataset.align || '') : null;
  }

  /**
   * 图片对齐。落点是 alt 后缀（`![图|300|center](a.png)`）—— 这套语法
   * 在别的编辑器里**一点残渣都不留**：alt 只在图片加载失败时才显示。
   * 所以图片用后缀、标题段落用 `{.center}`，两个语法各管一摊，不互相冒充。
   */
  setImageAlign(align) {
    const img = this.currentImage();
    if (!img) return false;
    if (align) {
      img.dataset.align = align;
      /* 居中 / 右对齐靠自动外边距，不靠 text-align：img 是行内替换元素，
         父级 text-align 只在它独占一行时才碰巧有效 */
      img.style.display = 'block';
      img.style.marginLeft = align === 'right' || align === 'center' ? 'auto' : '0';
      img.style.marginRight = align === 'center' ? 'auto' : '0';
    } else {
      /* 默认 = 回到普通的行内图片，样式一概不留 */
      delete img.dataset.align;
      img.style.display = '';
      img.style.marginLeft = '';
      img.style.marginRight = '';
    }
    /* 对齐把图从行内挪成块（居中 / 右对齐外边距变了），缩放框跟着新位置走 */
    if (this.selImg === img) this.positionImgBox();
    this.hCoalesce = false;
    this.flush();
    return true;
  }

  /** 选区所在颜色 / 字号，给药丸点亮用 */
  currentSpanStyle() {
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return { color: '', size: 0 };
    const n = sel.getRangeAt(0).startContainer;
    const el = n && (n.nodeType === 1 ? n : n.parentElement);
    const sp = el && el.closest ? el.closest('span[style]') : null;
    if (!sp || !this.root.contains(sp)) return { color: '', size: 0 };
    const st = sanitizeSpanStyle(sp.getAttribute('style') || '');
    const c = /(?:^|;)color:([^;]+)/i.exec(st);
    const f = /(?:^|;)font-size:(\d+(?:\.\d)?)px/i.exec(st);
    return { color: c ? c[1] : '', size: f ? Number(f[1]) : 0 };
  }

  /**
   * 给选中的文字套颜色 / 字号。
   * patch = { color?: string, size?: number }，传空串 / 0 表示去掉这一项。
   *
   * 两条路径：
   *   · 选区完整落在同一个 span 里 → **原地改它的 style**。不拆不重包，
   *     否则每点一次颜色就多一层嵌套，第三次点同一个色会得到三层 span。
   *   · 其余情况 → 把选区取出来、清掉内层的同族声明、重新包一层。
   *     清内层是必须的：不清的话外层的 `color:A` 会被内层的 `color:B` 盖住，
   *     用户点了新颜色却发现只有一半字变色。
   *
   * 没有选区时不做（返回 false）：颜色和字号是「这段时间的文字」的属性，
   * 对着一个光标设置它没有可附着的对象，猜一个范围出来只会改错地方。
   */
  applySpanStyle(patch) {
    if (this.currentCell() && !this.selInOneCell()) return false;   // 跨格不套格式
    const sel = window.getSelection();
    if (!sel || !sel.rangeCount) return false;
    const range = sel.getRangeAt(0);
    if (range.collapsed) return false;
    const host = this.currentCell() || this.currentBlock();
    if (!host) return false;
    const elOf = (n) => (n && n.nodeType === 1 ? n : (n ? n.parentElement : null));
    const from = elOf(range.startContainer);
    const to = elOf(range.endContainer);
    if (!from || !to || !host.contains(from) || !host.contains(to)) return false;

    /** 在既有声明上套用 patch，返回清洗后的 style 串（可能为空 = 不该有 span） */
    const build = (base) => {
      const keep = new Map();
      for (const d of sanitizeSpanStyle(base).split(';')) {
        if (!d) continue;
        const i = d.indexOf(':');
        keep.set(d.slice(0, i), d.slice(i + 1));
      }
      if ('color' in patch) { if (patch.color) keep.set('color', patch.color); else keep.delete('color'); }
      if ('size' in patch) { if (patch.size) keep.set('font-size', patch.size + 'px'); else keep.delete('font-size'); }
      /* 重建完必须补深色版：`--dk` 是 DOM 专用、清洗时被有意丢掉的东西，
         不补的话「换完颜色深色主题下就不提亮了」（这正是第一版漏掉的） */
      const st = [...keep].map(([k, v]) => k + ':' + v).join(';');
      return st ? withDarkVariant(st) : '';
    };

    const spanOf = (node) => {
      const el = elOf(node);
      const s = el && el.closest ? el.closest('span[style]') : null;
      return s && s !== host && host.contains(s) ? s : null;
    };
    const s1 = spanOf(range.startContainer);
    const s2 = spanOf(range.endContainer);

    if (s1 && s1 === s2) {
      const st = build(s1.getAttribute('style') || '');
      if (st) s1.setAttribute('style', st);
      else {
        const kids = [...s1.childNodes];
        s1.replaceWith(...kids);      // 两项都去掉了：壳也拆掉，别留空 span
      }
      this.hCoalesce = false;
      this.flush();
      return true;
    }

    const frag = range.extractContents();
    for (const sp of [...frag.querySelectorAll('span[style]')]) {
      const st = build(sp.getAttribute('style') || '');
      if (st) sp.setAttribute('style', st);
      else sp.replaceWith(...[...sp.childNodes]);
    }
    const st = build('');
    if (!st) {
      /* patch 的结果是「什么样式都不剩」：只把取出来的内容放回去 */
      range.insertNode(frag);
      this.hCoalesce = false;
      this.flush();
      return true;
    }
    const span = document.createElement('span');
    span.setAttribute('style', st);
    span.appendChild(frag);
    range.insertNode(span);
    /* 保持选中：用户下一步多半还要点字号或换色 */
    const r2 = document.createRange();
    r2.selectNodeContents(span);
    sel.removeAllRanges();
    sel.addRange(r2);
    this.hCoalesce = false;
    this.flush();
    return true;
  }

  addCol(before = false) {    const info = this.tableInfo();
    if (!info) return;
    const { table, colIdx } = info;
    const at = before ? colIdx : colIdx + 1;
    for (const tr of table.querySelectorAll('tr')) {
      const isHead = tr.parentElement.tagName === 'THEAD';
      const cell = mkCell(isHead ? 'th' : 'td', '', '');
      const ref = tr.children[at];
      if (ref) tr.insertBefore(cell, ref);
      else tr.appendChild(cell);
    }
    const aligns = (table.dataset.aligns || '').split(',');
    aligns.splice(at, 0, '');
    table.dataset.aligns = aligns.join(',');
    this.hCoalesce = false;
    this.flush();
  }

  delRow() {
    const info = this.tableInfo();
    if (!info) return;
    const { table, block, cell } = info;
    const tr = cell.parentElement;
    if (tr.parentElement.tagName === 'THEAD') return;          // 表头不删
    const bodyRows = [...table.querySelectorAll('tbody tr')];
    if (bodyRows.length <= 1) { this.delTable(); return; }      // 只剩一行：连表一起删
    tr.remove();
    this.hCoalesce = false;
    this.flush();
    this.focusCell(block, 0, Math.min(info.colIdx, table.querySelector('thead tr').children.length - 1));
  }

  delCol() {
    const info = this.tableInfo();
    if (!info) return;
    const { table, block, colIdx } = info;
    if (table.querySelector('thead tr').children.length <= 1) { this.delTable(); return; }
    for (const tr of table.querySelectorAll('tr')) {
      const c = tr.children[colIdx];
      if (c) c.remove();
    }
    const aligns = (table.dataset.aligns || '').split(',');
    aligns.splice(colIdx, 1);
    table.dataset.aligns = aligns.join(',');
    this.hCoalesce = false;
    this.flush();
    this.focusCell(block, 0, Math.min(colIdx, table.querySelector('thead tr').children.length - 1));
  }

  delTable() {
    const info = this.tableInfo();
    if (!info) return;
    const block = info.block;
    const prev = block.previousElementSibling;
    block.remove();
    if (prev) this.placeCaretEnd(prev);
    else { const p = mkPara(''); this.root.prepend(p); this.placeCaretStart(p); }
    this.hCoalesce = false;
    this.flush();
  }

  /** 表格菜单 / 上下文菜单统一入口 */
  tableCommand(cmd) {
    switch (cmd) {
      case 'rowAbove': this.addRow('above'); break;
      case 'rowBelow': this.addRow('below'); break;
      case 'colBefore': this.addCol(true); break;
      case 'colAfter': this.addCol(false); break;
      case 'delRow': this.delRow(); break;
      case 'delCol': this.delCol(); break;
      case 'delTable': this.delTable(); break;
      default: break;
    }
  }

  isInTable() { return !!this.currentCell(); }

  /* ---------------- 链接 ---------------- */

  applyLink(url) {
    if (!url) return;
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const range = sel.getRangeAt(0);
    const text = range.toString() || url;
    const a = document.createElement('a');
    a.setAttribute('href', url);
    a.textContent = text;
    range.deleteContents();
    range.insertNode(a);
    const after = document.createRange();
    after.setStartAfter(a);
    after.collapse(true);
    this.root.focus();
    sel.removeAllRanges();
    sel.addRange(after);
    this.hCoalesce = false;
    this.flush();
  }

  /* ---------------- 图片 ---------------- */

  /**
   * 在光标处插一张图。src 用相对路径（assets/xxx.png）时，WebView2 会按
   * 文档所在目录解析；纯网络地址原样用。
   * 插完在图片后补一个空文本节点，否则光标进不到图后面，接着打字会叠在图上。
   */
  insertImage(src, alt = '') {
    if (!src) return;
    const block = this.currentBlock();
    if (!block) return;
    const t = textEl(block);
    const img = document.createElement('img');
    img.className = 'w-img';
    img.setAttribute('data-src', src);
    img.setAttribute('src', resolveDocImg(src, docDir));
    img.setAttribute('alt', alt);

    const sel = window.getSelection();
    if (sel.rangeCount && t.contains(sel.getRangeAt(0).startContainer)) {
      const range = sel.getRangeAt(0);
      range.deleteContents();
      range.insertNode(img);
    } else {
      t.appendChild(img);
    }
    img.after(document.createTextNode(ZWSP));
    this.placeCaretEnd(block);
    this.hCoalesce = false;
    this.flush();
  }

  /**
   * 只写 width 属性，高度删掉交给浏览器按原比例算——两个都写死会在换图后
   * 拉变形。上限取编辑区宽度：拖过头的尺寸存进 md 也没意义，正文又是
   * max-width:100%，存 900 只会得到一张被压回去的图。
   */
  applyImgSize(img, w) {
    const maxW = Math.max(120, Math.round(this.root.clientWidth || 0));
    const px = Math.min(Math.max(24, Math.round(w)), maxW);
    img.setAttribute('width', String(px));
    img.removeAttribute('height');
    return px;
  }

  /* ---- 图片缩放框 ----
     img 本身在 contenteditable 里不能塞子节点（会进序列化 / 光标），所以
     八颗拖拽点挂在一个 fixed 的浮层上，跟着选中图片的矩形走。
     四角改宽（等比，只写 width）+ 左右边中改宽；上下边中改高（显式宽高）。
     这样 alt 后缀始终是合法写法：`|300` 或 `|300x200`。 */
  ensureImgBox() {
    if (this.imgBox) return this.imgBox;
    const box = document.createElement('div');
    box.className = 'w-img-box hidden';
    box.setAttribute('aria-hidden', 'true');
    for (const dir of ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w']) {
      const h = document.createElement('span');
      h.className = 'w-img-h';
      h.dataset.dir = dir;
      h.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        const img = this.imgBoxImg;
        if (!img || !img.isConnected || !this.root.contains(img)) return;
        e.preventDefault();
        e.stopPropagation();
        this.startImgResize(img, dir, e.clientX, e.clientY);
      });
      /* 别让拖拽点上的按下把编辑区焦点 / 选区抢走 */
      h.addEventListener('mousedown', (e) => e.preventDefault());
      box.appendChild(h);
    }
    document.body.appendChild(box);
    this.imgBox = box;
    return box;
  }

  showImgBox(img) {
    if (!img || !img.isConnected || !this.root.contains(img)) return;
    this.imgBoxImg = img;
    this.selImg = img;
    const box = this.ensureImgBox();
    box.classList.remove('hidden');
    this.positionImgBox();
  }

  hideImgBox() {
    this.imgBoxImg = null;
    this.selImg = null;
    if (this.imgBox) this.imgBox.classList.add('hidden');
  }

  positionImgBox() {
    const box = this.imgBox;
    if (!box || box.classList.contains('hidden')) return;
    const img = this.imgBoxImg;
    if (!img || !img.isConnected || !this.root.contains(img)) { this.hideImgBox(); return; }
    const r = img.getBoundingClientRect();
    const rr = this.root.getBoundingClientRect();
    /* 图片滚出编辑区就收起：fixed 浮层不吃 root 的裁剪，留着会压到工具栏上 */
    if (!r.width || !r.height || r.bottom <= rr.top || r.top >= rr.bottom
        || r.right <= rr.left || r.left >= rr.right) {
      this.hideImgBox();
      return;
    }
    box.style.left = `${r.left}px`;
    box.style.top = `${r.top}px`;
    box.style.width = `${r.width}px`;
    box.style.height = `${r.height}px`;
  }

  /* 拖拽八向缩放点。拖的时候用内联样式实时反馈，松手才落 md。
     dir：nw/n/ne/e/se/s/sw/w（和浮层 data-dir 一致）。 */
  startImgResize(img, dir = 'se', startX = 0, startY = 0) {
    const rect = img.getBoundingClientRect();
    const startW = rect.width || img.naturalWidth || 320;
    const startH = rect.height || img.naturalHeight || Math.round(startW * 0.75);
    const sx = dir.includes('e') ? 1 : (dir.includes('w') ? -1 : 0);
    const sy = dir.includes('s') ? 1 : (dir.includes('n') ? -1 : 0);
    const corner = !!(sx && sy);
    const cursor = (sx && sy)
      ? ((sx === sy) ? 'nwse-resize' : 'nesw-resize')
      : (sx ? 'ew-resize' : 'ns-resize');
    const maxW = Math.max(120, Math.round(this.root.clientWidth || 0));
    let moved = false;
    const move = (ev) => {
      const dx = ev.clientX - startX;
      const dy = ev.clientY - startY;
      if (!moved && !dx && !dy) return;
      moved = true;
      if (corner) {
        /* 角点：沿主拖动轴算缩放比，宽高比锁住 → 只写 width，height 保持 auto */
        const sH = (startW + sx * dx) / startW;
        const sV = (startH + sy * dy) / startH;
        const scale = Math.abs(sH - 1) >= Math.abs(sV - 1) ? sH : sV;
        const px = this.applyImgSize(img, startW * scale);
        img.style.width = `${px}px`;
        img.style.height = 'auto';
        /* 拖左边（w/nw/sw）时右边缘钉住：负外边距把加宽的部分往左推 */
        img.style.marginLeft = sx < 0 ? `${startW - px}px` : '';
      } else if (sx) {
        /* 左右边中：只改宽，高度按比例跟 */
        const px = this.applyImgSize(img, startW + sx * dx);
        img.style.width = `${px}px`;
        img.style.height = 'auto';
        img.style.marginLeft = sx < 0 ? `${startW - px}px` : '';
      } else if (sy) {
        /* 上下边中：改高（宽固定），宽高都写成显式属性 → `|宽x高` */
        const w = Math.min(Math.max(24, Math.round(startW)), maxW);
        const h = Math.min(9999, Math.max(24, Math.round(startH + sy * dy)));
        img.setAttribute('width', String(w));
        img.setAttribute('height', String(h));
        img.style.width = `${w}px`;
        img.style.height = `${h}px`;
      }
      this.positionImgBox();
    };
    const up = () => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      img.style.width = '';
      img.style.height = '';
      img.style.marginLeft = '';
      img.style.cursor = '';
      if (this.hoverImg === img) { this.hoverImg.style.cursor = ''; this.hoverImg = null; }
      img.classList.remove('w-img-resizing');
      this.resizing = false;
      if (moved) {
        this.hCoalesce = false;   // 一次拖拽 = 一步撤销，不和前面的输入合并
        this.flush();
      }
      this.positionImgBox();
    };
    this.resizing = true;
    img.classList.add('w-img-resizing');
    img.style.cursor = cursor;
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  handlePointerDown(e) {
    this.clearGapAfter();      // 鼠标重新摆了光标，「块后待插入」立刻作废
    /* 块选择模式：这一层只用来选块。
       点某块 = 加进选中集（Ctrl/Shift 与否都一样，范围模型下点哪块就是扩到哪块），
       点块外空白 = 退出。整个模式里不把光标放进正文 —— 那正是「只选不编辑」。 */
    if (this.blockSelSet.size) {
      if (e.button !== 0) return;    // 右键交给 contextmenu，别在这里换选中
      e.preventDefault();
      /* 默认行为挡得住，click 照样会派发：那一下会走「点空白 → 文末补一行」
         把光标搬到文档末尾。记个时间戳让 handleClick 放过这一次。 */
      this._skipClickTs = performance.now();
      /* 命中一块：优先 closest（表格单元格、代码块内部都能准确定位），
         落空时按几何找「鼠标所在的那一行」—— 行右侧空白与块间缝隙都算。
         两个都落空才是真空白（文档末尾下方、页边距），那才退出模式。 */
      const blk = (e.target && e.target.closest ? e.target.closest('.w-block') : null)
        || this.blockAtPoint(e.clientX, e.clientY);
      if (!blk) { this.clearBlockSel(); return; }
      /* Ctrl/Cmd+点 = 加选 / 取消这一块（与抓手上的手势同一口径） */
      if (e.ctrlKey || e.metaKey) { this.toggleBlockSel(blk); return; }
      /* 点在锚块上 = 保持不变。别用 selectBlock({additive:true})：它在「锚块只是
         单选」时会 toggle 成全取消 —— 手抖点一下正文，整片选区就没了。 */
      if (blk === this.blockSel) return;
      this.selectBlockRange(blk);
      return;
    }
    /* 复制按钮按下的那一下别把编辑区的光标/选区抢走 */
    if (e.target && e.target.closest && e.target.closest('.cc-copy')) { e.preventDefault(); return; }
    /* 分割线 contentEditable=false：浏览器在按下这一刻的默认动作会把焦点甩到
       body，随后所有 keydown 都到不了编辑区 —— 必须在 pointerdown 就
       preventDefault 保住焦点。但**不许顺手选中它**：整块浅橙底看着就是
       「这根线被选中了」，而用户只是点了一下它（选择模式有自己明说的入口）。
       光标交给紧邻的正文，点完接着写。若浏览器仍派发 click，那一支是幂等的。 */
    const hr = e.target && e.target.closest && e.target.closest('.w-block[data-type="hr"]');
    if (hr) {
      e.preventDefault();
      if (!this.caretAcrossHr(hr)) this.root.focus({ preventScroll: true });
      return;
    }
    const img = e.target;
    if (!img || img.tagName !== 'IMG' || !img.classList.contains('w-img')) return;
    this.showImgBox(img);
    if (e.button !== 0) return;
    const r = img.getBoundingClientRect();
    /* 右下角 14px 还是快捷抓手（旧习惯直接拖），拖拽点以浮层上的 8 颗为主 */
    if (r.right - e.clientX <= 14 && r.bottom - e.clientY <= 14) {
      e.preventDefault();
      this.startImgResize(img, 'se', e.clientX, e.clientY);
      return;
    }
    /* 其余位置点击 = 选中这张图：光标落到图片后面（同块内）。没有这一步，
       选区还留在上一次的光标处 —— 右键时菜单拿不到图片（对齐组消失），
       按 Delete 删的是别处的字（2.2.17 用户报「图片删除还有问题」） */
    this.selectImage(img);
  }

  /** 选中图片并把光标落在它后面（collapsed）。只动光标，不碰文档内容 */
  selectImage(img) {
    if (!img || !img.isConnected || !this.root.contains(img)) return false;
    this.showImgBox(img);
    if (document.activeElement !== this.root) this.root.focus({ preventScroll: true });
    const parent = img.parentNode;
    if (!parent) return true;
    const range = document.createRange();
    const after = img.nextSibling;
    if (after && after.nodeType === 3) range.setStart(after, 0);
    else if (parent.nodeType === 1) {
      const idx = [...parent.childNodes].indexOf(img);
      range.setStart(parent, Math.min(idx + 1, parent.childNodes.length));
    } else {
      range.setStartAfter(img);
    }
    range.collapse(true);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    this.lastBlock = img.closest ? img.closest('.w-block') : this.lastBlock;
    return true;
  }

  /** 选中图片时的键盘：Delete / Backspace 删图。返回 true = 这次按键已处理 */
  handleImageSelKey(e) {
    const img = this.selImg;
    if (!img || !img.isConnected || !this.root.contains(img)) return false;
    if (e.isComposing || e.keyCode === 229) return false;
    if (e.ctrlKey || e.metaKey || e.altKey) return false;
    if (e.key !== 'Delete' && e.key !== 'Backspace') return false;
    e.preventDefault();
    this.removeImage(img);
    return true;
  }

  /** 删除一张图片：独占一块就连块删（落点同 deleteBlock），图文混排只删图并
      把光标留在原处。一次删除 = 一步撤销 */
  removeImage(img = null) {
    const target = img || this.currentImage();
    if (!target || !target.isConnected || !this.root.contains(target)) return false;
    const block = target.closest ? target.closest('.w-block') : null;
    const parent = target.parentNode;
    const idx = parent ? [...parent.childNodes].indexOf(target) : -1;
    this.hideImgBox();
    target.remove();
    if (!block || !this.root.contains(block)) { this.flush(); return true; }
    if (this.isEmptyBlock(block)) {
      if (this.root.children.length > 1) { this.removeBlock(block); return true; }
      this.placeCaretEnd(block);
      this.hCoalesce = false;
      this.flush();
      return true;
    }
    if (parent && parent.isConnected) {
      const r = document.createRange();
      const after = parent.childNodes[idx];
      const before = parent.childNodes[idx - 1];
      if (after && after.nodeType === 3) r.setStart(after, 0);
      else if (after) r.setStartBefore(after);
      else if (before && before.nodeType === 3) r.setStart(before, before.nodeValue.length);
      else r.setStart(parent, Math.min(Math.max(idx, 0), parent.childNodes.length));
      r.collapse(true);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
    }
    this.renumber();
    this.hCoalesce = false;
    this.flush();
    return true;
  }

  /** 三击列表项 = 选中这一项的整行正文。
      为什么要自己接管见构造函数里 `handleTriplePick` 那条注释。只处理列表块：
      段落 / 标题 / 引用的正文就在一个可编辑文本节点里，浏览器原生三击是对的，
      抢过来只会丢掉原生的「三击后继续四击扩选」那套行为。
      返回 true 表示这一次按下已被吃掉（随后补派的 click 会因为有选区而自行
      放过 —— 见 handleClick 开头「有选区就直接返回」）。 */
  handleTriplePick(e) {
    if (e.button !== 0 || e.detail < 3) return false;
    const t = e.target;
    const blk = t && t.closest ? t.closest('.w-block[data-type="li"]') : null;
    if (!blk) return false;
    const text = blk.querySelector('.w-text');
    if (!text) return false;
    e.preventDefault();
    /* 选区必须落在焦点节点里，否则浏览器下一帧就把它收掉（比如刚才焦点
       还在终端 / 侧栏上）。放在改选区之前。 */
    if (document.activeElement !== this.root) this.root.focus({ preventScroll: true });
    /* 只框住 .w-text 的内容：原生三击会把范围停到下一块的开头，多出半截
       「幽灵高亮」压在下一项上（真机实测 rects 里多出下一行圆点那两个）。
       也不连圆点：它是 contenteditable=false 的独立 span，连进来会把「•」
       一起写进复制的文本里。 */
    const r = document.createRange();
    r.selectNodeContents(text);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    return true;
  }

  hoverImgCorner(e) {
    const img = e.target && e.target.tagName === 'IMG' ? e.target : null;
    if (this.hoverImg && this.hoverImg !== img) {
      this.hoverImg.style.cursor = '';
      this.hoverImg = null;
    }
    if (!img || this.resizing) return;
    const r = img.getBoundingClientRect();
    const corner = r.right - e.clientX < 14 && r.bottom - e.clientY < 14;
    img.style.cursor = corner ? 'nwse-resize' : '';
    this.hoverImg = corner ? img : null;
  }

  /** 引用组整组悬停：指向组内任一行，同组所有行一起打 data-bq-hover。
      不能只靠 CSS :hover —— 那只能命中鼠标下面那一行，多行引用只亮一行像被切开；
      提示块更糟：被悬停的彩色行单独盖成灰底，和同框其它行割裂（2.2.16）。
      同组每行都已在点亮集中时直接返回，组内来回移动不重复扫 bqGroupOf。 */
  hoverBqGroup(e) {
    const on = this._bqHoverEls || [];
    let hit = null;
    if (e) {
      const el = e.target && e.target.closest ? e.target.closest('.w-block') : null;
      if (el && el.dataset.type === 'bq' && this.root.contains(el)) hit = el;
    }
    if (hit && hit.dataset.bqHover === '1') return;
    if (!hit && !on.length) return;
    for (const b of on) delete b.dataset.bqHover;
    if (!hit) { this._bqHoverEls = []; return; }
    const group = this.bqGroupOf(hit);
    for (const b of group) b.dataset.bqHover = '1';
    this._bqHoverEls = group;
  }

  /* ---------------- 粘贴 / 点击 ---------------- */

  handlePaste(e) {
    // 先看剪贴板里有没有图片。截图后直接 Ctrl+V 是最常用的插图方式，
    // 以前这里只读 text/plain，图片会被静默丢掉，用户完全不知道为什么没反应。
    const files = [...((e.clipboardData && e.clipboardData.files) || [])];
    const img = files.find((f) => f && /^image\//.test(f.type));
    if (img && this.onPasteImage) {
      e.preventDefault();
      this.onPasteImage(img);
      return;
    }
    e.preventDefault();
    const text = (e.clipboardData || window.clipboardData).getData('text/plain');
    if (!text) return;
    /* 粘贴也是「要写入了」：先把块后那一行建出来，下面按宿主分派时
       currentBlock() 才会是那个新空段落，而不是下一块的正文。 */
    if (this.gapAfter) this.materializeGap();
    const cell = this.currentCell();
    if (cell) {
      // 单元格里只取第一行，避免把表格结构塞进单元格
      document.execCommand('insertText', false, text.replace(/\r?\n/g, ' '));
      return;
    }

    /* 代码块 / 公式块里粘贴 = 原文进块，绝不按 Markdown 解析。
       走下面那条解析路的话，粘一段 JSON 会变成五六个段落：空代码块被
       `replaceWith` 整块换掉（代码块凭空消失），非空的则把段落插到块**外面**
       （内容跑到代码块下方，块里一个字节没多）。两条都不是「粘贴」的意思。 */
    if (this.caretInRawBlock()) {
      this.insertRawText(text);
      return;
    }

    const lines = text.replace(/\r\n?/g, '\n').split('\n');
    if (lines.length === 1) {
      document.execCommand('insertText', false, lines[0]);
      return;
    }

    /* 列表项 / 引用行是「容器块」：多行要往容器里续，不能按段落插到块后面 ——
       那样列表被拦腰截断（`- 第二项` 后面冒出三个普通段落，还各隔一个空行）。
       续行规则和回车完全一致：li 续同 kind 同缩进，bq 续同缩进并接住提示块颜色。 */
    const hostBlock = this.currentBlock();
    if (hostBlock && (hostBlock.dataset.type === 'li' || hostBlock.dataset.type === 'lc'
      || hostBlock.dataset.type === 'bq')) {
      this.pasteLinesInContainer(hostBlock, lines);
      return;
    }

    // 多行：整段按 Markdown 解析成块，顶替当前空行或插到当前块之后。
    // 这样从别处粘一段带标题/列表的文字，结构是保留的，而不是糊成一行行纯文本。
    const block = this.currentBlock();
    const nodes = [...parseMarkdown(text).children];
    if (!nodes.length) return;
    if (block && this.isEmptyBlock(block)) block.replaceWith(...nodes);
    else if (block) block.after(...nodes);
    else this.root.append(...nodes);
    this.placeCaretEnd(nodes[nodes.length - 1]);
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  /** 在容器块（列表项 / 引用行）里粘贴多行：等价于逐行按回车续行。
      整段算一次编辑 —— 期间把 `silent` 打开，别让每行都跑一遍 onInput 的
      规范化与块规则，末尾统一 renumber + flush 一次。

      空行不占一项：容器里「一行 = 一项」，空行只是排版，而空列表项在模型里
      存不住（序列化直接丢掉），真去造一个空的 li/bq 只会留下一块看不见的空位。
      代价是粘多段文本进引用会并成一个引用组 —— 比「空行把引用断成两截、后面
      几段全变正文」好解释。 */
  pasteLinesInContainer(block, lines) {
    const items = lines.filter((s) => s !== '');
    if (!items.length) return;
    const sel = window.getSelection();
    if (!sel.rangeCount) return;
    const prevSilent = this.silent;
    this.silent = true;
    try {
      let cur = block;
      sel.getRangeAt(0).deleteContents();
      document.execCommand('insertText', false, items[0]);
      for (let i = 1; i < items.length; i++) {
        /* 等于按一次回车：li 续同 kind、同缩进，lc 变同层列表项，bq 续同缩进并接住提示块的颜色。
           拆完光标落在新块行首，接着写下一行。 */
        if (cur.dataset.type === 'lc') this.enterInLc(cur);
        else this.splitBlock(cur, true);
        cur = this.currentBlock() || cur;
        document.execCommand('insertText', false, items[i]);
      }
    } finally {
      this.silent = prevSilent;
    }
    this.renumber();
    this.hCoalesce = false;
    this.flush();
  }

  handleClick(e) {
    this.clearGapAfter();
    /* 块选择模式里那一下 pointerdown 已经处理完了（选块 / 退出），
       随后补派的 click 不能再按「点正文 / 点空白」走一遍 */
    if (this._skipClickTs && performance.now() - this._skipClickTs < 500) {
      this._skipClickTs = 0;
      return;
    }
    /* 块选中态的取消统一由 document 的 pointerdown 判定：click 的 target
       是按下点与松开点的最近公共祖先，点在分割线上时它可能落回 root，
       在这里无条件清就会把 pointerdown 刚选中的那一块抹掉。 */
    if (this.loading) return;
    /* 代码块右上角的「复制」：整块代码直接进剪贴板，不需要先选中。
       必须待在选区判断之前 —— 用户常常是先选了一段、再想起来复制整块，
       而下面那句「有选区就直接返回」会把这个点击吞掉。 */
    const cc = e.target && e.target.closest && e.target.closest('.cc-copy');
    if (cc) {
      e.preventDefault();
      const blk = cc.closest('.w-block');
      const code = blk && blk.querySelector('.w-code');
      if (code && writeClipboard(codeToText(code))) {
        cc.classList.add('done');
        clearTimeout(cc._doneTimer);
        cc._doneTimer = setTimeout(() => cc.classList.remove('done'), 1200);
      }
      this.root.focus({ preventScroll: true });
      return;
    }
    /* 分割线没有光标位，浏览器给不了选区：点中它就把光标交给紧邻的正文，
       **不进块选中态**（那一圈浅橙底会被读成「它被选中了」，可用户只是
       点了一下）。和代码块复制按钮一样放在「有选区就返回」之前，
       免得被拖选判断吞掉。 */
    const hrHit = e.target && e.target.closest && e.target.closest('.w-block[data-type="hr"]');
    if (hrHit) {
      e.preventDefault();
      if (!this.caretAcrossHr(hrHit)) this.root.focus({ preventScroll: true });
      return;
    }
    /* 刚用鼠标拖选完，别再当成「点了一下」处理。
       跨块拖选之后 `click` 的 target 是**按下点与松开点的最近公共祖先** ——
       选到两行以上时它就是 root 本身，和「点了正文空白」长得一模一样。
       以前照空白处理：在文末补一个空段落、把光标搬进去，用户刚选好的一段字
       在松手那一刻就没了（「所见即所得无法选多行」的真身就是这个）。
       mousedown 已经把选区收起过，所以「点了但没选中任何东西」不受影响。 */
    const sel0 = window.getSelection();
    if (sel0 && !sel0.isCollapsed) return;
    const a = e.target.closest && e.target.closest('a');
    if (a) {
      // Ctrl/⌘ + 点击 = 打开链接；直接点仍然是定位光标（否则想改链接文字就没法下手了）
      const href = a.getAttribute('href') || '';
      if ((e.ctrlKey || e.metaKey) && href && this.openLink) {
        e.preventDefault();
        this.openLink(href);
        return;
      }
      e.preventDefault();
      const r = document.createRange();
      r.selectNodeContents(a);
      r.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(r);
      return;
    }
    const cb = e.target.closest && e.target.closest('.w-check');
    if (cb) {
      const b = cb.closest('.w-block');
      if (cb.checked) b.dataset.checked = '1';
      else delete b.dataset.checked;
      this.hCoalesce = false;
      this.flush();
      return;
    }
    // 点正文空白：把光标送回文末能打字的地方。以前这里只要点在最后一块
    // 下方就无条件 insertEmptyAfter —— 于是每点一次空白就多一个空行，
    // 越点越长；而这个兜底本来只为「块后光标出不去」存在，不该成为加行的入口。
    if (e.target === this.root) {
      /* 再确认一次「这一下真的点在空白上」：公共祖先就是 root 只说明
         「按下点与松开点不在同一个块里」，不代表点在块外的空白处。
         按坐标问元素，命中任何块（含块里的 .w-text）就只是「点在字上」。 */
      const under = document.elementFromPoint(e.clientX, e.clientY);
      if (under && under.closest && under.closest('.w-block')) return;
      this.root.focus();
      const last = this.lastVisible();
      if (!last) return;
      this.hideInsertLine();
      /* 先问「这一点是不是落在某一行的高度上」—— 块间那 13px 的缝、正文左右
         的留白、首块上方的空白都算。以前这里一律把光标送去末块，于是点一下：
         浏览器刚在鼠标处画出的光标跳到文档另一头（40vh 的尾部留白里根本看不见），
         看着就是「光标闪一下就没了」。点在字左边 / 右边 / 两段之间，意思始终是
         「把光标放到这一行」。 */
      const near = this.blockForCaretAt(e.clientY);
      if (near) { this.placeCaretAt(near, e.clientX, e.clientY); return; }
      /* 剩下的是末块下方那块空白：去文末能打字的地方 */
      /* 末块本身能落脚（段落 / 标题 / 引用末行 / 列表末项 / 那个空段落），
         光标进去就够；只有代码块、公式块、表格、分割线把光标包在结构里，
         块内没有可写的尾位，才需要给它垫一行。补过一次之后那个空段落
         就是末块，再点空白只会聚焦它，不会继续长。 */
      if (!this.needsLineBelow(last)) { this.placeCaretEnd(last); return; }
      const p = this.insertEmptyAfter(last);
      this.placeCaretStart(p);
      this.flush();
    }
  }

  /**
   * 这一块下面要不要垫一行才能站人。代码块 / 公式块 / 表格 / 分割线把光标
   * 包在自己的结构里（表格还得进格子、分割线连光标位都没有），点在它们下方
   * 的空白上也没有可写的位置 —— 只有这几种块垫底时才补一个空段落。
   *
   * 引用与列表的末行本身就是可写位置，段落和标题更不用说：它们垫底时
   * 点空白只是把光标送回去，不再顺手加行。
   */
  needsLineBelow(block) {
    const type = block && block.dataset && block.dataset.type;
    return type === 'code' || type === 'math' || type === 'table' || type === 'hr';
  }

  /* ---------------- 块尾插入指示线 ---------------- */
  /* 只在「点了真的会多一行」的时候亮：末块是代码块 / 公式块 / 表格 / 分割线。
     别的块垫底时点空白只是把光标送回去（见 needsLineBelow），
     亮线会骗人 —— 用户会以为点一下能加行，点了却没有。 */
  hoverInsertLine(e) {
    const ind = this.insertLine;
    const last = this.lastVisible();
    if (!last || !this.needsLineBelow(last)) { this.hideInsertLine(); return; }
    const lastRect = last.getBoundingClientRect();
    if (e.clientY <= lastRect.bottom + 2) { this.hideInsertLine(); return; }
    const rootRect = this.root.getBoundingClientRect();
    ind.style.display = 'block';
    /* 同 paintDropLine：块的 rect 是视口坐标，减容器顶就够了。
       再加一次 scrollTop 会把线推到视口下方 —— 这条提示就永远看不见了 */
    ind.style.top = (lastRect.bottom - rootRect.top - 1) + 'px';
    ind.style.left = (lastRect.left - rootRect.left) + 'px';
    ind.style.width = lastRect.width + 'px';
  }

  hideInsertLine() {
    if (this.insertLine) this.insertLine.style.display = 'none';
  }
}


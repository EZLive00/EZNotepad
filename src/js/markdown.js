// ============================================================
// markdown.js —— 自研轻量 Markdown 渲染器（零依赖）
// 支持：标题 / 粗斜体 / 删除线 / 行内码 / 围栏代码块 / 列表(含任务)
//       / 引用 / 链接 / 图片 / 表格 / 分割线 / 段落 / 硬换行 / HTML 转义
// ============================================================

import { tt } from './i18n.js';
export function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeAttr(s) {
  return escapeHtml(s).replace(/'/g, '&#39;');
}

/**
 * 图片地址落地：Markdown 里存相对路径（assets/x.png）才方便整个文件夹拷走，
 * 但 WebView 只能加载 http(s) / asset: 这类地址，相对路径会被当成
 * http://tauri.localhost/assets/x.png 去要内嵌资源 —— 必然 404。
 * 所以显示时把相对路径拼成绝对路径再转成 asset 协议；序列化时仍写回相对路径
 * （img 上的 data-src 保存原值）。
 */
export function resolveDocImg(src, docDir) {
  if (!src || !docDir) return src;
  if (/^(https?:|data:|blob:|asset:|file:)/i.test(src)) return src;
  if (/^[a-z]:[\\/]/i.test(src) || src.startsWith('//')) return src;   // 已经是绝对路径
  const abs = docDir.replace(/[\\/]+$/, '') + '/' + src.replace(/^\.\//, '');
  try {
    const conv = window.__TAURI_INTERNALS__ && window.__TAURI_INTERNALS__.convertFileSrc;
    return conv ? conv(abs, 'asset') : src;
  } catch { return src; }
}

/**
 * 标题锚点用的 slug（GitHub 风格，但对中文友好：中日韩字符原样保留）。
 * 目录跳转靠它，所以规则必须稳定 —— 改这里等于让旧目录里的链接失效。
 */
/**
 * 图片 alt 里可以带尺寸：`![示意图|300](a.png)`、`![示意图|300x200](a.png)`，
 * 以及对齐：`![示意图|300x200|center](a.png)`、`![示意图|center](a.png)`。
 *
 * 用 alt 承载而不是另发明一套语法，是因为 alt 本来就是「图片的描述」，
 * 换成 <img width> 之后任何 Markdown 阅读器都能原样接受。对齐也放在这里：
 * alt 只在图片加载失败时才被看见，所以别的编辑器**不会露出语法的残渣**
 * （块尾的 `{.center}` 做不到这一点，那是块级语法唯一的代价）。
 *
 * 对齐必须排在尺寸**后面**：`|300|center` 而不是 `|center|300`，
 * 这样解析是「先摘尾部的对齐词，剩下的再按尺寸读」，两种都只写时也不歧义。
 */
export function splitImgAlt(alt) {
  let s = String(alt || '');
  let align = '';
  const a = /\s*\|\s*(left|center|right)\s*$/i.exec(s);
  if (a) {
    align = a[1].toLowerCase();
    s = s.slice(0, a.index);
  }
  const m = /^(.*?)\s*\|\s*(\d{1,4})(?:\s*x\s*(\d{1,4}))?\s*$/.exec(s);
  if (!m) return { text: s, width: 0, height: 0, align };
  return { text: m[1], width: Number(m[2]) || 0, height: Number(m[3]) || 0, align };
}

/* ============================================================
 * 行内 HTML 白名单：<span style="color:…;font-size:…">
 *
 * 为什么只放行这一种标签：颜色和字号在 Markdown 世界里**没有**纯文本写法，
 * 所有编辑器（Typora / Obsidian / VS Code）实现它时都用内联 HTML。用
 * `[文字]{color=red}` 这类属性语法反而更糟 —— GitHub 会把方括号和属性原样
 * 显示出来，而 <span style> 被它 sanitize 之后至少只剩文字本身。
 *
 * 放行的代价是必须自己当守门人：文档内容不可信（可能来自别人给的 .md、
 * 也可能是粘贴进来的网页），所以这里是**严格白名单**而非黑名单 ——
 * 标签只认 span，属性只认 style，style 里只认 color / font-size，
 * 两个值再各自用锚定的正则校验。其余一切原样交给 escapeHtml 变文本。
 * ============================================================ */

/** 命名色只认这 16 个 CSS 基础色 + 几个常用的，别把 148 个全列进来。
 *  存成「名字 → hex」而不是集合：算深色提亮版时需要具体色值。 */
const NAMED_HEX = {
  black: '#000000', silver: '#c0c0c0', gray: '#808080', grey: '#808080',
  white: '#ffffff', maroon: '#800000', red: '#ff0000', purple: '#800080',
  fuchsia: '#ff00ff', green: '#008000', lime: '#00ff00', olive: '#808000',
  yellow: '#ffff00', navy: '#000080', blue: '#0000ff', teal: '#008080',
  aqua: '#00ffff', orange: '#ffa500', brown: '#a52a2a', crimson: '#dc143c',
  tomato: '#ff6347', gold: '#ffd700', indigo: '#4b0082', pink: '#ffc0cb',
};

/* 锚定到字符串首尾：防止 `color:red;background:url(x)` 这种「第二个分号后面
   夹带私货」的写法漏过去（split(';') 之后每段仍然要求整段匹配，所以双重保险） */
const RE_COLOR = /^(#[0-9a-f]{3}|#[0-9a-f]{6}|rgb\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*\)|rgba\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*(?:0|1|0?\.\d+)\s*\))$/i;
const RE_SIZE = /^(\d{1,3}(?:\.\d)?)px$/i;

/** 字号范围：比正文（15px 左右）小一档到能当标题用，再大就是排版事故了 */
export const SPAN_SIZE_MIN = 10;
export const SPAN_SIZE_MAX = 96;

/* ---------------- 深色主题的提亮版 ----------------
   色板是按**浅底 ≥ 4.5:1** 挑的，同一批值放进近黑的纸面只剩 2.8~4.3:1。
   深色下必须亮一档，但 CSS 没有「把元素自己设的颜色提亮」这种能力：
     · filter: brightness() 对 **inline 元素不生效**（inline 不建立层叠上下文，
       实测深色下颜色纹丝不动 —— 这一版最早就是这么写的）；
     · color-mix(… currentColor …) 里的 currentColor 取的是**继承色**
       （即正文色），不是元素自己设的那个。
   所以提亮值在**渲染时**算好，塞进同一个 span 的 `--dk` 变量，深色主题用
   一条 !important 覆盖。文件里仍然只存原色：sanitizeSpanStyle 不认
   `--dk`，序列化时会被丢掉。 */
const DARK_PAPER = [13, 14, 16];           // #0d0e10，深色主题的纸面
/* 目标对比度。4.5 是 AA 的正文底线，但深底上的彩色小字按 5:1 提亮后实测
   仍然「看着发灰」（截图核过两轮）—— 深色下浅字的视觉重量要更高一档才立得住。
   6.5 是往上试到「醒目但不到刺眼」的那一档 */
const DARK_MIN_RATIO = 6.5;
const liftCache = new Map();

const hexToRgb = (hex) => {
  let h = String(hex).replace('#', '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (!/^[0-9a-f]{6}$/i.test(h)) return null;
  return [0, 2, 4].map((i) => parseInt(h.slice(i, i + 2), 16));
};
const toHex = (rgb) => '#' + rgb.map((v) => v.toString(16).padStart(2, '0')).join('');
const lin = (c) => { const v = c / 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
const lum = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
const ratioOn = (rgb, bg) => {
  const [a, b] = [lum(rgb), lum(bg)].sort((x, y) => y - x);
  return (a + 0.05) / (b + 0.05);
};

const rgbToHsl = (rgb) => {
  const [r, g, b] = rgb.map((v) => v / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  if (!d) return [0, 0, l];
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  let h;
  if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
  else if (max === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return [h / 6, s, l];
};
const hslToRgb = (h, s, l) => {
  if (!s) { const v = Math.round(l * 255); return [v, v, v]; }
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    let u = t < 0 ? t + 1 : (t > 1 ? t - 1 : t);
    if (u < 1 / 6) return p + (q - p) * 6 * u;
    if (u < 1 / 2) return q;
    if (u < 2 / 3) return p + (q - p) * (2 / 3 - u) * 6;
    return p;
  };
  return [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((v) => Math.round(v * 255));
};

/**
 * 同一色相、提亮到深色纸面够看的版本（结果按原色缓存）。
 *
 * 在 HSL 里做而不是直接混白 / 乘系数：
 *   · 混白会把饱和度冲淡，红变成粉（#ce2c31 → #e0787b，实测看着发灰发粉）；
 *   · 乘系数对纯色根本无效 —— #ff0000 的 g/b 都是 0，乘任何系数还是 0。
 * 所以保持 h 不动、只抬 l，同时把 s 补高一截（提亮本身就会掉饱和）。
 */
export function darkVariant(hex) {
  if (liftCache.has(hex)) return liftCache.get(hex);
  const rgb = hexToRgb(hex);
  if (!rgb) { liftCache.set(hex, ''); return ''; }
  const [h, s] = rgbToHsl(rgb);
  const s2 = Math.min(1, s * 1.18);
  let out = '';
  for (let l = 0.28; l <= 0.94; l += 0.02) {
    const c = hslToRgb(h, s2, l);
    if (ratioOn(c, DARK_PAPER) >= DARK_MIN_RATIO) { out = toHex(c); break; }
  }
  liftCache.set(hex, out);
  return out;
}

/** 把白名单允许的颜色写法归一成 hex（深色提亮要用具体数值） */
function colorToHex(v) {
  const s = String(v).trim().toLowerCase();
  if (NAMED_HEX[s]) return NAMED_HEX[s];
  if (s.startsWith('#')) return hexToRgb(s) ? toHex(hexToRgb(s)) : '';
  const m = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})/.exec(s);
  if (!m) return '';
  const rgb = [1, 2, 3].map((i) => Math.min(255, Number(m[i])));
  return toHex(rgb);
}

/**
 * 给一段**已经清洗过**的 style 补上深色版。
 *
 * 所有写 span style 的地方都必须走这里 —— 渲染时一次、编辑时改色 / 改字号
 * 又一次。⛔ 只在渲染那条路补是不够的：用户在编辑区里换完颜色，
 * wysiwyg 会用 sanitizeSpanStyle 把 style 重建一遍（那是有意为之，
 * `--dk` 必须被丢掉才不入文件），重建完 `--dk` 就没了，深色主题下这句
 * 彩色字不再提亮 —— 而它看上去「刚才还好好的」。
 */
export function withDarkVariant(st) {
  const m = /(?:^|;)color:([^;]+)/i.exec(st);
  const dk = m ? darkVariant(colorToHex(m[1])) : '';
  return st + (dk ? ';--dk:' + dk : '');
}

/**
 * 清洗一段 style 值，只留下白名单内的声明。
 * @returns {string} 形如 `color:#ce2c31;font-size:17px`；全被拒时返回空串
 */
export function sanitizeSpanStyle(raw) {
  const keep = [];
  for (const part of String(raw || '').split(';')) {
    const i = part.indexOf(':');
    if (i < 0) continue;
    const key = part.slice(0, i).trim().toLowerCase();
    const val = part.slice(i + 1).trim().toLowerCase();
    if (!val) continue;
    if (key === 'color') {
      if (NAMED_HEX[val]) { keep.push('color:' + val); continue; }
      if (RE_COLOR.test(val) && /^(#|rgb)/i.test(val)) keep.push('color:' + val);
      continue;
    }
    if (key === 'font-size') {
      const m = RE_SIZE.exec(val);
      if (!m) continue;
      const n = Number(m[1]);
      if (n >= SPAN_SIZE_MIN && n <= SPAN_SIZE_MAX) keep.push(`font-size:${n}px`);
    }
  }
  return keep.join(';');
}

/**
 * 把**已经过 escapeHtml** 的行内文本里的 span 还原成真标签，其余一律不动。
 *
 * 放在转义之后是为了安全：任何没通过清洗的标签此时都已经是 `&lt;…&gt;`
 * 形态，天然不会变成 DOM。通过清洗的那一段，值和属性名都已经被重建
 * （不是原文拼接），所以也不存在把用户原文塞进属性里的路径。
 *
 * 配平判断也在这里做（在转义态上做，等价且只剩一个入口）：不配平时
 * **整段原样返回**，一个标签都不还原。
 */
export function wrapInlineSpans(escaped) {
  const s = String(escaped);
  if (s.indexOf('&lt;span') < 0) return s;

  /* 只认「span + style + 引号值」这一种形态。值里带 `&`（比如原文是
     `color:a&amp;b`）的候选一律认不出来 —— 那本来也过不了白名单，
     让它留在文本态是对的。
     引号要同时认 `&quot;` 和裸 `"`：预览与导出走 markdown.js 的 escapeHtml
     （会转引号），而所见即所得的内核走它自己的 escapeHtml（**不转**引号，
     属性另有 escapeAttr）。只认一种的话，编辑区里那层颜色永远出不来。
     开标签那段必须带捕获组：替换回调靠 `tok.charAt(4)` 区分闭标签之外，
     还要靠捕获组拿到 style 值。 */
  const re = /&lt;span\s+style=(?:"([^"&]*)"|&quot;([^"&]*)&quot;)\s*&gt;|&lt;\/span\s*&gt;/gi;

  /* 一遍扫平衡：先出现闭标签、或最后还有没关的，都判不配平 */
  let depth = 0;
  let m;
  while ((m = re.exec(s))) {
    if (m[0].charAt(4) === '/') {
      if (depth === 0) return s;
      depth--;
    } else depth++;
  }
  if (depth !== 0) return s;

  /* 栈式配对而不是「先全开再全关」：开标签被白名单拒绝时，它那一层的闭标签
     也必须留在文本态。否则会剩一个孤立的真 `</span>` —— 轻则被浏览器忽略，
     重则把外层某个 span 提前闭合，一段文字莫名不再着色。 */
  const stack = [];
  return s.replace(re, (tok, q1, q2) => {
    if (tok.charAt(4) === '/') {
      if (!stack.length) return tok;
      return stack.pop() ? '</span>' : tok;
    }
    const st = sanitizeSpanStyle(q1 !== undefined ? q1 : q2);
    stack.push(!!st);
    if (!st) return tok;
    /* 深色主题的提亮值跟着同一个 span 走（理由见 DARK_PAPER 上面那段） */
    return `<span style="${withDarkVariant(st)}">`;
  });
}

export function slugify(text) {
  const s = String(text)
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')   // 链接 / 图片只取文字
    .replace(/[`*_~]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[\s\u3000]+/g, '-')
    .replace(/[^\p{L}\p{N}\-_]/gu, '')
    .replace(/-{2,}/g, '-')
    .replace(/^-|-$/g, '');
  return s || 'section';
}

/**
 * 按 CommonMark 的 code span 规则把一段行内文本拆成「文本 / 代码」片段。
 *
 * 定界符是**任意长度**的反引号串，闭合必须是**同样长**的一串 —— 于是
 * ``a`b`` 里那个单反引号是内容、不是定界符。只认单反引号（老写法）会把
 * 「码里带反引号」的那一段从中间切开：存下 ``npm `i``，预览 / 导出里只剩 npm。
 *
 * 内容首尾同时是空白、又不全空白时剥掉一层（规范如此）。序列化端 codeSpanMd
 * 按同一条规则加垫，两头对称 —— 这是「读回来一字不差」的唯一依据。
 *
 * `\`` 读成一个**字面反引号**、不当定界符。编辑器只在一种情况下写它：字面反引号
 * 紧贴着行内码（``` `a` `` ``` 这种），不转义的话闭合串会和它粘成两连串，
 * 读回来整段就不是码了 —— 实测丢过样式。别的反斜杠转义编辑器不产出、这里也不处理。
 *
 * @returns {Array<{code: boolean, text: string}>} 文本与代码交替出现的片段
 */
export function splitCodeSpans(src) {
  const out = [];
  const s = String(src);
  const pushText = (t) => {
    if (!t) return;
    if (t.indexOf('\\') >= 0) t = t.replace(/\\`/g, '`');
    const last = out[out.length - 1];
    if (last && !last.code) last.text += t;
    else out.push({ code: false, text: t });
  };
  /* 被反斜杠转义的反引号不是定界符，找串时直接跳过 */
  const escaped = (j) => j > 0 && s.charCodeAt(j - 1) === 92;
  const tickFrom = (from) => {
    for (let j = s.indexOf('`', from); j >= 0; j = s.indexOf('`', j + 1)) {
      if (!escaped(j)) return j;
    }
    return -1;
  };
  let i = 0;
  while (i < s.length) {
    const open = tickFrom(i);
    if (open < 0) { pushText(s.slice(i)); break; }
    let k = open;
    while (k < s.length && s[k] === '`' && !escaped(k)) k++;
    const n = k - open;
    /* 往后找长度**恰好**为 n 的反引号串；更长的跳过（那是别人的定界符） */
    let p = k;
    let close = -1;
    while (p < s.length) {
      const q = tickFrom(p);
      if (q < 0) break;
      let e = q;
      while (e < s.length && s[e] === '`' && !escaped(e)) e++;
      if (e - q === n) { close = q; break; }
      p = e;
    }
    if (open > i) pushText(s.slice(i, open));
    if (close < 0) { pushText(s.slice(open, k)); i = k; continue; }   // 没有闭合：原样留着
    let c = s.slice(k, close);
    if (c.length >= 2 && c.charCodeAt(0) === 32 && c.charCodeAt(c.length - 1) === 32 && c.trim()) {
      c = c.slice(1, -1);
    }
    if (c) out.push({ code: true, text: c });
    else pushText(s.slice(open, close + n));   // 空码：原样留成文本，不进 <code>
    i = close + n;
  }
  return out;
}

/**
 * 行内码的 Markdown 定界符（splitCodeSpans 的逆运算）。
 *
 * 内容里有反引号时必须用**更长**的一串，否则闭合串会撞上内容里的反引号，
 * 整段被从中间切开 —— 用户在行内码里打一个反引号，存盘再打开就少一截。
 * 首尾是反引号、或首尾同时是空白（又不全空白）时垫一个空格：解析端会剥掉
 * 这一层，原文一字不差；不垫的话定界符会和内容粘成一串，闭合就找不到了。
 */
export function codeSpanMd(t) {
  /* 快路径：绝大多数行内码里没有反引号，一个 indexOf 就够 */
  if (t.indexOf('`') < 0) {
    return (/^ .* $/.test(t) && t.trim()) ? '` ' + t + ' `' : '`' + t + '`';
  }
  let max = 0;
  for (let i = 0; i < t.length;) {
    if (t[i] !== '`') { i++; continue; }
    let j = i;
    while (j < t.length && t[j] === '`') j++;
    if (j - i > max) max = j - i;
    i = j;
  }
  const d = '`'.repeat(max + 1);
  const pad = (t.charCodeAt(0) === 96 || t.charCodeAt(t.length - 1) === 96
    || (/^ .* $/.test(t) && t.trim())) ? ' ' : '';
  return d + pad + t + pad + d;
}

/** 行内元素渲染 */
export function inline(text, imgResolver) {
  // 先保护行内代码，避免其中的 * _ 被误解析
  const codes = [];
  let s = '';
  for (const seg of splitCodeSpans(text)) {
    if (!seg.code) { s += seg.text; continue; }
    codes.push(seg.text);
    s += `\u0000C${codes.length - 1}\u0000`;
  }

  /* 再保护公式，同样是为了不被强调语法吃掉：$x_1 * y$ 里的 _ 和 * 是下标与乘号，
     不是斜体。必须赶在 escapeHtml 之前取原文 —— 转义后 KaTeX 拿到的是 &lt; 而不是 <。 */
  const maths = [];
  const hold = (tex, display) => {
    maths.push({ tex, display });
    return `\u0001M${maths.length - 1}\u0001`;
  };
  s = s.replace(/\$\$([\s\S]+?)\$\$/g, (_, t) => hold(t, true));
  s = s.replace(/\$(?=[^\s$])([^$\n]*?[^\s$])\$/g, (_, t) => hold(t, false));

  s = escapeHtml(s);

  /* span 白名单：配平判断与清洗都在 wrapInlineSpans 里做（它只认转义态，
     不配平就整段原样返回，绝不生成半对标签） */
  s = wrapInlineSpans(s);

  // 图片 ![alt](src "title")，alt 里可以带尺寸：![说明|300](a.png) 或 |300x200，尾部还能带 |center
  s = s.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+&quot;([^&]*)&quot;)?\)/g,
    (_, alt, src, title) => {
      const { text, width, height, align } = splitImgAlt(alt);
      const shown = imgResolver ? imgResolver(src) : src;
      const dim = (width ? ` width="${width}"` : '') + (height ? ` height="${height}"` : '');
      /* 对齐用 block + 自动外边距，不用 text-align：img 是行内替换元素，
         父元素的 text-align 只在图片独占一行时才碰巧有效，写着写着就会失效 */
      const as = align === 'center'
        ? ' style="display:block;margin-left:auto;margin-right:auto"'
        : (align === 'right' ? ' style="display:block;margin-left:auto;margin-right:0"' : '');
      return `<img src="${shown}" alt="${escapeAttr(text)}"${dim}${as}${title ? ` title="${title}"` : ''}>`;
    });

  // 链接 [text](href)
  s = s.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g,
    (_, txt, href) => `<a href="${href}" target="_blank" rel="noreferrer">${txt}</a>`);

  // 自动链接 <http://...> 已被转义处理，这里跳过
  // 粗斜体 / 粗体 / 斜体 / 删除线
  s = s.replace(/\*\*\*([^*]+)\*\*\*/g, '<strong><em>$1</em></strong>');
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, '$1<em>$2</em>');
  s = s.replace(/(^|\W)__([^_]+)__(?!_)/g, '$1<strong>$2</strong>');
  s = s.replace(/(^|\W)_([^_\n]+)_(?!\w)/g, '$1<em>$2</em>');
  s = s.replace(/~~([^~]+)~~/g, '<del>$1</del>');
  /* ==高亮==：行内代码已经被换成占位符，这里不会误伤代码里的 ==。
     不用 \W 边界：中文紧贴时左边没有非字字符，==重点==在一句话中间也得认。 */
  s = s.replace(/==([^=\n]+)==/g, '<mark>$1</mark>');

  // 还原行内代码
  s = s.replace(/\u0000C(\d+)\u0000/g, (_, i) => `<code>${escapeHtml(codes[+i])}</code>`);

  /* 还原公式：内容重新转义一次，让 DOM 里的文本正好是原始 TeX，
     auto-render 读的就是这段文本（页面上仍是 $…$，等它来渲染）。 */
  s = s.replace(/\u0001M(\d+)\u0001/g, (_, i) => {
    const { tex, display } = maths[+i];
    const t = escapeHtml(tex);
    return display ? `$$${t}$$` : `$${t}$`;
  });
  return s;
}

function splitRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

const isTableSep = (line) => /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/.test(line) && line.includes('-');

/** 表格行的对齐方式 */
function tableAlign(cell) {
  const c = String(cell).trim();
  const l = c.startsWith(':');
  const r = c.endsWith(':');
  if (l && r) return 'center';
  if (r) return 'right';
  if (l) return 'left';
  return '';
}

/**
 * 把收集到的列表项（带缩进层级）渲染成真正嵌套的 <ul>/<ol>。
 * 纯字符串拼接，不依赖 DOM，方便在无 document 的环境里复用。
 */
function listToHtml(items) {
  /** 层级栈：{ indent, tag, liOpen } */
  const stack = [];
  let html = '';

  const closeList = () => {
    const lv = stack.pop();
    if (lv.liOpen) html += '</li>';
    html += `</${lv.tag}>`;
  };

  for (const it of items) {
    // 列表项的子内容块：不新开 <li>，接在上一个 <li> 里当段落
    if (it.cont) {
      while (stack.length && stack[stack.length - 1].indent > it.indent) closeList();
      const top0 = stack[stack.length - 1];
      // 有打开的列表项就挂进去；孤立的缩进段（前面没有列表项）按普通段落兜底
      html += top0 && top0.liOpen ? `<p class="md-li-cont">${it.text}</p>` : `<p>${it.text}</p>`;
      continue;
    }
    const tag = it.ordered ? 'ol' : 'ul';

    // 1. 缩进回退 → 关掉更深的层
    while (stack.length && it.indent < stack[stack.length - 1].indent) closeList();

    let top = stack[stack.length - 1];
    // 2. 同层但换了列表类型 → 关掉当前列表，另起一个
    if (top && it.indent === top.indent && top.tag !== tag) {
      closeList();
      top = stack[stack.length - 1];
    }

    const needNew = !top || it.indent > top.indent || top.tag !== tag;
    if (needNew) {
      const cls = it.task !== null ? ' class="task-list"' : '';
      const start = it.ordered && it.start > 1 ? ` start="${it.start}"` : '';
      html += `<${tag}${cls}${start}>`; // 父层的 <li> 保持打开，形成嵌套
      stack.push({ indent: it.indent, tag, liOpen: false });
    } else if (top.liOpen) {
      html += '</li>';
    }

    const body = it.task !== null
      ? `<input type="checkbox" disabled${it.task ? ' checked' : ''}> ${it.text}`
      : it.text;
    html += `<li>${body}`;
    stack[stack.length - 1].liOpen = true;
  }

  while (stack.length) closeList();
  return html;
}

/** 同名标题依次加 -1 -2：目录里两条「## 说明」得各自有地方落 */
function nextSlug(seen, text) {
  const base = slugify(text);
  const n = seen.get(base) || 0;
  seen.set(base, n + 1);
  return n ? `${base}-${n}` : base;
}

/**
 * 一批标题的锚点。生成目录时用它，和渲染时用的是同一套规则 ——
 * 两边但凡差一点，目录里的链接就跳不过去。
 */
export function headingSlugs(texts) {
  const seen = new Map();
  return texts.map((t) => nextSlug(seen, t));
}

function uniqueSlug(text, opts) {
  const seen = opts.__slugs || (opts.__slugs = new Map());
  return nextSlug(seen, text);
}

/** 块尾对齐属性：`{.center}` / `{.right}` / `{.left}` */
export function splitBlockAlign(text) {
  const s = String(text);
  const m = /\s*\{\.(left|center|right)\}\s*$/i.exec(s);
  if (!m) return { text: s, align: '' };
  return { text: s.slice(0, m.index), align: m[1].toLowerCase() };
}

/** 对齐写成内联 style 而不是 class：导出的 HTML / PDF 是脱离本应用存在的，
    带一份需要额外样式表的 class 出去，等于在别人的文档里丢效果 */
const alignAttr = (align) => (align ? ` style="text-align:${align}"` : '');

/**
 * 提示块（callout / alert，Obsidian 与 GitHub alerts 同款语法）：
 *   > [!info]  可选标题
 *   > 正文……
 * 键是语法标记（小写），value 的 label 是默认标题（中文原文走词条表）、
 * icon 对应图标精灵里的 id。note/tip/important/caution 是 GitHub alerts
 * 的命名，收编为别名。
 *
 * ⚠️ label 必须是 getter：写成 `label: tt('警告')` 会在**模块加载时**把译文
 * 固化下来，之后 setLang() 再切语言，预览和所见即所得里还是中文（用户报
 * 「所见即所得模式下提示上面的文字还是中文，比如警告」）。每次读 def.label
 * 都重新查一次当前语言，调用方不用改。别把整个对象 spread/序列化缓存。
 */
export const CALLOUT_TYPES = {
  info:    { get label() { return tt('信息'); }, icon: 'info' },
  warning: { get label() { return tt('警告'); }, icon: 'triangle-alert' },
  danger:  { get label() { return tt('危险'); }, icon: 'octagon-alert' },
  success: { get label() { return tt('成功'); }, icon: 'circle-check' },
  note:      { get label() { return tt('信息'); }, icon: 'info', aliasOf: 'info' },
  tip:       { get label() { return tt('成功'); }, icon: 'circle-check', aliasOf: 'success' },
  important: { get label() { return tt('警告'); }, icon: 'triangle-alert', aliasOf: 'warning' },
  caution:   { get label() { return tt('危险'); }, icon: 'octagon-alert', aliasOf: 'danger' },
};

export const RE_CALLOUT = /^\[!(info|warning|danger|success|note|tip|important|caution)\]\s*(.*)$/i;

/** `[!NOTE]` → 'info'（大小写与别名归一） */
export function normalizeCallout(name) {
  const key = String(name).toLowerCase();
  return CALLOUT_TYPES[key]?.aliasOf || (CALLOUT_TYPES[key] ? key : '');
}

/**
 * 渲染整篇 Markdown。
 * @param {string} md
 * @param {{codeHighlight?: (code:string, lang:string)=>string}} opts
 */
export function renderMarkdown(md, opts = {}) {
  const hl = opts.codeHighlight || ((c) => escapeHtml(c));
  const resolveImg = opts.imgResolver || null;   // 相对图片路径 -> 可加载的绝对地址
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  let i = 0;

  const listItems = [];
  const colStack = [];
  /* 每层列表项的「正文列」（缩进 + 标记宽度，任务项含 `[ ] `）：
     比这更深的普通段落行是该项的子内容块，归到所属项里不新开列表 */
  const contentCols = [];

  const flushList = () => {
    if (!listItems.length) return;
    out.push(listToHtml(listItems));
    listItems.length = 0;
    colStack.length = 0;
    contentCols.length = 0;
  };

  /** 列表缩进同理：按「列」判断层级，2 / 3 / 4 空格都能读对 */
  const levelOf = (col) => {
    while (colStack.length && col < colStack[colStack.length - 1]) colStack.pop();
    if (!colStack.length) colStack.push(col);
    else if (col > colStack[colStack.length - 1]) colStack.push(col);
    return colStack.length - 1;
  };

  const colsOf = (ws) => {
    let n = 0;
    for (const ch of ws) n += ch === '\t' ? 4 : 1;
    return n;
  };

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fence = line.match(/^\s*(```|~~~)\s*([\w#+-]*)\s*$/);
    if (fence) {
      flushList();
      const marker = fence[1];
      const lang = fence[2] || '';
      const body = [];
      i++;
      while (i < lines.length && !new RegExp(`^\\s*${marker}\\s*$`).test(lines[i])) {
        body.push(lines[i]);
        i++;
      }
      i++; // 跳过结束围栏
      const code = body.join('\n');
      out.push(`<pre><code class="lang-${escapeAttr(lang)}">${hl(code, lang)}</code></pre>`);
      continue;
    }

    // 块级公式 $$ … $$（允许跨行：矩阵、多行推导没人挤在一行里写）
    if (/^\s*\$\$/.test(line)) {
      flushList();
      const rest = line.replace(/^\s*\$\$/, '');
      const same = rest.match(/^([\s\S]*?)\$\$\s*$/);
      if (same) {
        out.push(`<div class="math-block">$$${escapeHtml(same[1])}$$</div>`);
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
      out.push(`<div class="math-block">$$${escapeHtml(buf.join('\n').trim())}$$</div>`);
      continue;
    }

    // 空行：先不拆列表 —— 松散列表里空行后的缩进段落仍属于上一项
    // （与编辑器 parseMarkdown 同口径：非列表块出现时才 flushList）
    if (/^\s*$/.test(line)) {
      i++;
      continue;
    }

    // 分割线
    if (/^\s*([-*_])\s*(\1\s*){2,}$/.test(line)) {
      flushList();
      out.push('<hr>');
      i++;
      continue;
    }

    // ATX 标题
    const h = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (h) {
      flushList();
      const lv = h[1].length;
      /* 块尾属性 `{.center}` 必须在算锚点**之前**摘掉：带着它算出来的 id
         会多出 `-center`，目录里的链接和旧文档里已有的链接就全对不上了 */
      const ba = splitBlockAlign(h[2]);
      out.push(`<h${lv} id="${escapeAttr(uniqueSlug(ba.text, opts))}"${alignAttr(ba.align)}>${inline(ba.text, resolveImg)}</h${lv}>`);
      i++;
      continue;
    }

    // 表格：表头 + 分隔行
    if (line.includes('|') && i + 1 < lines.length && isTableSep(lines[i + 1])) {
      flushList();
      const head = splitRow(line);
      const aligns = splitRow(lines[i + 1]).map(tableAlign);
      const sty = (k) => (aligns[k] ? ` style="text-align:${aligns[k]}"` : '');
      /* 单元格换行约定：<br> 字面文本 → 真换行（与编辑器的 mkCell 对称）。
         占位符躲过 escapeHtml，inline 之后再还原 */
      const cellInline = (c) => inline(String(c).replace(/<br\s*\/?>/gi, '\u0001BR\u0001'), resolveImg)
        .replace(/\u0001BR\u0001/g, '<br>');
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].includes('|') && !/^\s*$/.test(lines[i])) {
        rows.push(splitRow(lines[i]));
        i++;
      }
      out.push('<table><thead><tr>' + head.map((c, k) => `<th${sty(k)}>${cellInline(c)}</th>`).join('') + '</tr></thead><tbody>');
      for (const r of rows) {
        out.push('<tr>' + head.map((_, k) => `<td${sty(k)}>${cellInline(r[k] || '')}</td>`).join('') + '</tr>');
      }
      out.push('</tbody></table>');
      continue;
    }

    // 引用（含嵌套内容，简单实现：连续 > 行合并）。
    // 首行带 [!info] 这类标记时升级为提示块（callout）：染色 + 图标标题行。
    if (/^\s*>\s?/.test(line)) {
      flushList();
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
        buf.push(lines[i].replace(/^\s*>\s?/, ''));
        i++;
      }
      let co = '';
      let coTitle = '';
      const cm = buf[0] && buf[0].match(RE_CALLOUT);
      if (cm) {
        co = normalizeCallout(cm[1]);
        coTitle = cm[2].trim();
        buf.shift();
      }
      if (co) {
        const def = CALLOUT_TYPES[co];
        const label = coTitle || def.label;
        const body = buf.length ? renderMarkdown(buf.join('\n'), opts) : '';
        out.push(
          `<blockquote class="md-callout md-callout-${co}">`
          + `<div class="co-head"><svg class="co-ico"><use href="#i-${def.icon}"/></svg>${inline(label, resolveImg)}</div>`
          + `${body}</blockquote>`
        );
      } else {
        out.push(`<blockquote>${renderMarkdown(buf.join('\n'), opts)}</blockquote>`);
      }
      continue;
    }

    // 无序列表 / 任务列表
    const ul = line.match(/^(\s*)[-*+]\s+(.*)$/);
    if (ul) {
      let text = ul[2];
      let task = null;
      const t = text.match(/^\[([ xX])\]\s+(.*)$/);
      if (t) {
        task = t[1].toLowerCase() === 'x';
        text = t[2];
      }
      const lvl = levelOf(colsOf(ul[1]));
      const pfx = line.match(/^\s*[-*+]\s+(?:\[[ xX]\]\s+)?/);
      contentCols[lvl] = colsOf(pfx ? pfx[0] : ul[1] + '- ');
      contentCols.length = lvl + 1;
      listItems.push({
        indent: lvl,
        ordered: false,
        start: 1,
        text: inline(text, resolveImg),
        task,
      });
      i++;
      continue;
    }

    // 有序列表
    const ol = line.match(/^(\s*)\d+[.)]\s+(.*)$/);
    if (ol) {
      const lvl = levelOf(colsOf(ol[1]));
      const pfx = line.match(/^\s*\d+[.)]\s+/);
      contentCols[lvl] = colsOf(pfx ? pfx[0] : ol[1] + '1. ');
      contentCols.length = lvl + 1;
      listItems.push({
        indent: lvl,
        ordered: true,
        start: +(line.match(/\d+/)?.[0] || 1),
        text: inline(ol[2], resolveImg),
        task: null,
      });
      i++;
      continue;
    }

    // 列表项的子内容块：缩进到所属项正文列的普通段落行（不拆列表）
    if (listItems.length && contentCols.length && line.trim()) {
      const col = colsOf(line.match(/^\s*/)[0]);
      let owner = -1;
      for (let k = contentCols.length - 1; k >= 0; k--) {
        if (contentCols[k] != null && col >= contentCols[k]) { owner = k; break; }
      }
      if (owner >= 0) {
        listItems.push({ indent: owner, cont: true, text: inline(line.trim(), resolveImg) });
        i++;
        continue;
      }
    }

    // 段落（连续非空行合并，行尾两个空格 = 硬换行）
    flushList();
    /* 先收原文再统一 inline：块尾的 `{.center}` 得在拼 HTML **之前**摘掉，
       否则它会被行内解析器当成正文原样画出来 */
    const para = [];
    while (
      i < lines.length &&
      !/^\s*$/.test(lines[i]) &&
      !/^\s*(#{1,6})\s+/.test(lines[i]) &&
      !/^\s*(```|~~~)/.test(lines[i]) &&
      !/^\s*>\s?/.test(lines[i]) &&
      !/^\s*[-*+]\s+/.test(lines[i]) &&
      !/^\s*\d+[.)]\s+/.test(lines[i]) &&
      !/^\s*([-*_])\s*(\1\s*){2,}$/.test(lines[i])
    ) {
      para.push(lines[i]);
      i++;
    }
    if (para.length) {
      /* 只认最后一行：一段里出现两次的话，前者是正文、后者才是属性 */
      const ba = splitBlockAlign(para[para.length - 1]);
      if (ba.align) para[para.length - 1] = ba.text;
      const body = para
        .map((l) => (l.endsWith('  ') ? inline(l.trimEnd(), resolveImg) + '<br>' : inline(l, resolveImg)))
        .join('\n');
      out.push(`<p${alignAttr(ba.align)}>${body}</p>`);
    }
  }
  flushList();
  return `<div class="md">${out.join('\n')}</div>`;
}

/** 提取大纲：Markdown 标题 */
export function outlineFromMarkdown(md) {
  const res = [];
  const lines = String(md).replace(/\r\n?/g, '\n').split('\n');
  let inFence = false;
  lines.forEach((line, idx) => {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (inFence) return;
    const m = line.match(/^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/);
    if (m) {
      /* 块尾对齐属性不是标题的一部分：带着它算出来的锚点和渲染端不一致，
         目录里的链接就跳不过去了（app.js 的 headingSlugs 也吃这串文字） */
      const t = splitBlockAlign(m[2]).text;
      res.push({ level: m[1].length, text: t.replace(/[*_`~]/g, ''), line: idx });
    }
  });
  return res;
}

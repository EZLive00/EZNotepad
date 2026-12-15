// ============================================================
// plain-editor.js —— 纯文本编辑区（CodeMirror 6 的唯一封装点）
//
// 架构约定（重要）：
//   · 整个项目里只有这个文件 import ../../vendor/cm6.js，
//     app.js 一行 CM6 的 API 都不碰。将来换编辑器只改这一层。
//   · 对外接口全部是「文本 + 字符偏移」的语义，没有 DOM 细节，
//     也没有 CM6 的 Position/Selection 类型泄漏出去。
//   · 唯一真源仍是 tab.content：外面读 value / 写 value 即可。
//
// 和旧 textarea 的对应关系：
//     el.editor.value            → .value
//     el.editor.selectionStart   → .selection.from
//     el.editor.setSelectionRange(a,b) → .setSelection(a, b)
//     el.editor.scrollTop        → .scrollTop
//     execCommand('undo')        → .undo()
//     Tab 缩进 / 回车继承缩进     → CM6 的 defaultKeymap 自带
// ============================================================
import {
  EditorState, EditorView, ViewPlugin, Compartment, StateEffect, StateField, Decoration,
  lineNumbers, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars,
  drawSelection, dropCursor, keymap,
  rectangularSelection, crosshairCursor,
  history, defaultKeymap, historyKeymap, indentWithTab,
  indentMore, indentLess, undo as cmUndo, redo as cmRedo, selectAll as cmSelectAll,
  undoDepth, redoDepth,
  syntaxHighlighting, indentOnInput, indentUnit, bracketMatching, foldGutter, foldKeymap, foldable,
  closeBrackets, closeBracketsKeymap, highlightSelectionMatches, StreamLanguage,
  javascript, python, rust, go, json, css, html, sql, yaml, markdown, java, cpp,
  less, sass, vue, php,
  shell, properties, xml, toml, ruby, lua, swift, perl, powerShell, dockerfile, diff,
  r, julia, haskell, clojure, erlang, groovy, protobuf, cmake, nginx, vb,
  verilog, vhdl, fortran, pascal, stex, http,
  kotlin, csharp, scala, dart, objectiveC,
} from '../../vendor/cm6.js';
import { cmTheme, cmHighlight } from './theme.js';
import { LANGS, normalizeLang } from '../langs.js';

/* CM6 默认折叠标记是字形 "⌄" / "›"：尖，而且跟着文字基线走，行高一大就偏上。
   换成自绘圆角 chevron，描边走 currentColor（theme.js 里挂 --fg-faint），
   展开朝下、折叠朝右。markerDOM 只收到 open 布尔值，拿不到 view，
   所以 title 用固定中文，不做 i18n。 */
const FOLD_SVG_NS = 'http://www.w3.org/2000/svg';
function foldMarkerDOM(open) {
  const wrap = document.createElement('span');
  wrap.className = 'cm-fold-icon';
  wrap.title = open ? '折叠' : '展开';
  const svg = document.createElementNS(FOLD_SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('width', '12');
  svg.setAttribute('height', '12');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.6');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  const path = document.createElementNS(FOLD_SVG_NS, 'path');
  path.setAttribute('d', open ? 'M2.5 4.5L6 8L9.5 4.5' : 'M4.5 2.5L8 6L4.5 9.5');
  svg.appendChild(path);
  wrap.appendChild(svg);
  return wrap;
}

/* ---------------- Sticky Line：IDEA 式祖先链 ----------------
   对齐 IDEA 2024.1 起 Sticky Lines 的**结果**（滚动时把祖先声明钉在顶部），
   但把两个曾经让用户觉得「不好用」的实现换掉了：

     · 它挂在编辑器面板的**纵向流**里（`stickyHost`），不是浮在正文上方的
       绝对定位层。出现时它自己占 h，编辑器被往下挤，正文从悬浮条下方开始
       —— 往下滚到某段内部时，顶部那几行永远不会被盖住。
       （上一版用「padding-top + scrollTop 等量补偿」：视觉位置不动，等于
       悬浮条正压在当前第一行上，用户的原话就是「挡住滚动到顶部的内容」。）
     · 判据只用 `scrollTop - 实时 paddingTop + 1`，与悬浮条自身状态彻底解耦；
       show/hide 不再碰 padding 与 scrollTop，反馈震荡这一整类问题消失。
     · 短块不钉：行数 < STICKY_MIN_LINES，或像素高度不到视口的
       STICKY_MIN_VIEW_RATIO 都不显示。「目的是找到完整的段」—— 一屏就能
       看完的段不需要便签，这正是用户两次提的那条口径。
     · 某层起始行还在视野里就不钉；点某条 = 跳到那个声明（IDEA 的导航）。
     · 默认关闭（settings.stickyLine），设置页可开。关掉时连滚动回调都不算。 */
const STICKY_MAX_BACK = 400;
const STICKY_MAX_ROWS = 5;         // 再多会把正文挤没
const STICKY_MAX_CHARS = 160;
const STICKY_MIN_LINES = 10;       // 少于此行数的块不钉
const STICKY_MIN_VIEW_RATIO = 0.8; // 且至少要占到视口八成高（一屏看完的不钉）

class StickyLine {
  constructor(view, host) {
    this.view = view;
    this.host = host || view.dom.parentElement || view.dom;
    this.enabled = false;
    this.raf = 0;

    this.el = document.createElement('div');
    this.el.className = 'sn-sticky';
    this.numCol = document.createElement('div');
    this.numCol.className = 'sn-sticky-nums';
    this.codeCol = document.createElement('div');
    this.codeCol.className = 'sn-sticky-code';
    this.el.append(this.numCol, this.codeCol);
    /* 插在面板最前面、编辑流之前：它是纵向 flex 项，出现时正文自然让位 */
    this.host.insertBefore(this.el, this.host.firstChild);

    this.onScroll = () => { if (this.enabled) this.schedule(); };
    view.scrollDOM.addEventListener('scroll', this.onScroll, { passive: true });
    /* 点某条 sticky 行跳到对应声明 —— 和 IDEA 一样是导航，不是开关 */
    this.onClick = (e) => this.jumpTo(e);
    this.el.addEventListener('click', this.onClick);
  }

  /** 设置页的开关。关掉时立刻收起，之后的滚动重算一律跳过 */
  setEnabled(on) {
    on = !!on;
    if (on === this.enabled) return;
    this.enabled = on;
    if (on) this.schedule(); else this.hide();
  }

  /** 点击 sticky 行 → 滚动并把光标放到那条声明的起始位置 */
  jumpTo(e) {
    const row = e.target.closest('[data-sn-pos]');
    if (!row || !this.el.contains(row)) return;
    const pos = Number(row.getAttribute('data-sn-pos'));
    if (!Number.isFinite(pos)) return;
    const view = this.view;
    e.preventDefault();
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: 'start' }),
    });
    view.focus();
  }

  schedule() {
    if (!this.enabled || this.raf) return;
    this.raf = requestAnimationFrame(() => {
      this.raf = 0;
      if (this.enabled) this.refresh();
    });
  }

  refresh() {
    if (!this.enabled) { this.hide(); return; }
    const view = this.view;
    const st = view.state;
    const sc = view.scrollDOM;
    /* 判据只用单一的几何量：当前视口第一行对应的文档位置。
       paddingTop 是正文自己的上边距，悬浮条从不改它 —— 因此这个值与
       悬浮条是显示还是收起完全无关，不存在 show→判成出区间→hide→… 的翻转。 */
    const pad = parseFloat(getComputedStyle(view.contentDOM).paddingTop) || 0;
    const docY = Math.max(0, sc.scrollTop - pad + 1);
    const top = view.lineBlockAtHeight(docY).from;

    /* 从当前行往上扫，收集所有「起始行已滚出视野、且区间还罩着 top」的
       折叠区间，得到祖先链。foldable(st, line.from, line.to) 只返回**从
       line.from 开始**的区间，所以逐行调用才能拿到外层的类/函数。
       ⛔ 不是只看一行：同一起点可能有多个候选，逐行扫才能拿到完整链。 */
    const chain = [];
    let line = view.lineBlockAt(top);
    for (let i = 0; i < STICKY_MAX_BACK; i++) {
      const r = foldable(st, line.from, line.to);
      if (r && r.from <= top && r.to > top && !chain.some((x) => x.from === r.from)) {
        const startBlock = view.lineBlockAt(r.from);
        const startText = st.doc.lineAt(r.from).text;
        /* 长够的块才值得钉：行数下限 + 视口占比下限。
           折叠后像素高度会缩，缩到不够高自然不钉 —— 也正确。 */
        const lines = st.doc.lineAt(r.to).number - st.doc.lineAt(r.from).number + 1;
        const spanPx = view.lineBlockAt(r.to).bottom - startBlock.top;
        if (startBlock.bottom < docY && /[([{]/.test(startText)
            && lines >= STICKY_MIN_LINES
            && spanPx >= sc.clientHeight * STICKY_MIN_VIEW_RATIO) {
          chain.push(r);
          if (chain.length >= STICKY_MAX_ROWS) break;
        }
      }
      if (line.from === 0) break;
      line = view.lineBlockAt(line.from - 1);
    }
    /* 从外到内显示（IDEA：所属类在上、当前方法在下） */
    chain.sort((a, b) => a.from - b.from);
    if (!chain.length) { this.hide(); return; }

    const nums = [];
    const codes = [];
    for (const r of chain) {
      const lineNo = st.doc.lineAt(r.from).number;
      /* 只去尾部空白：保留缩进，悬浮行才和下面的正文对齐 */
      const text = st.doc.lineAt(r.from).text.replace(/\s+$/, '');
      if (!text) continue;
      const num = document.createElement('div');
      num.textContent = String(lineNo);
      num.setAttribute('data-sn-pos', String(r.from));
      nums.push(num);
      const code = document.createElement('div');
      code.textContent = text.slice(0, STICKY_MAX_CHARS);
      code.setAttribute('data-sn-pos', String(r.from));
      codes.push(code);
    }
    if (!nums.length) { this.hide(); return; }
    this.numCol.replaceChildren(...nums);
    this.codeCol.replaceChildren(...codes);

    const gut = view.dom.querySelector('.cm-gutters');
    if (gut) {
      this.el.style.setProperty('--sn-sticky-gutter-w', `${gut.getBoundingClientRect().width}px`);
    }
    this.el.classList.add('on');
  }

  hide() {
    if (!this.el.classList.contains('on')) return;
    /* 清掉上一帧的行，避免收起后 DOM 里还留着旧内容 */
    this.numCol.replaceChildren();
    this.codeCol.replaceChildren();
    this.el.classList.remove('on');
  }

  destroy() {
    if (this.raf) cancelAnimationFrame(this.raf);
    this.view.scrollDOM.removeEventListener('scroll', this.onScroll);
    this.el.removeEventListener('click', this.onClick);
    this.el.remove();
  }
}

/**
 * 语言工厂表：key 是 langs.js 里的 `cm` 字段，不是扩展名。
 *
 * 三条来路，按优先级排：
 *   1. @codemirror/lang-* 的 lezer 语法（增量解析，最准）；
 *   2. @codemirror/legacy-modes 的 stream 模式（老 CodeMirror 的语法，
 *      一次性扫描，够用且覆盖广）；
 *   3. legacy 里的 `clike` 家族（kotlin / csharp / scala / dart / objc
 *      都在里面导出，直接拿来用，不自己写关键字表）。
 *
 * 想加语言：先去 langs.js 登记，再看 vendor-entry 那边有没有语法可引，
 * 最后在这里补一行工厂。**不要**在这里写正则分词。
 */
const stream = (m) => () => StreamLanguage.define(m);
const CM = {
  javascript: () => javascript(),
  js: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }),
  tsx: () => javascript({ typescript: true, jsx: true }),
  py: () => python(),
  rust: () => rust(),
  go: () => go(),
  json: () => json(),
  css: () => css(),
  scss: () => sass({ indented: false }),
  less: () => less(),
  html: () => html(),
  vue: () => vue(),
  xml: () => StreamLanguage.define(xml),
  php: () => php(),
  sql: () => sql(),
  yaml: () => yaml(),
  markdown: () => markdown(),
  java: () => java(),
  c: () => cpp(),
  cpp: () => cpp(),
  sh: stream(shell),
  ini: stream(properties),
  toml: stream(toml),
  ruby: stream(ruby),
  lua: stream(lua),
  swift: stream(swift),
  perl: stream(perl),
  ps1: stream(powerShell),
  dockerfile: stream(dockerfile),
  diff: stream(diff),
  r: stream(r),
  jl: stream(julia),
  hs: stream(haskell),
  clj: stream(clojure),
  erl: stream(erlang),
  groovy: stream(groovy),
  proto: stream(protobuf),
  cmake: stream(cmake),
  nginx: stream(nginx),
  vb: stream(vb),
  verilog: stream(verilog),
  vhdl: stream(vhdl),
  fortran: stream(fortran),
  pascal: stream(pascal),
  tex: stream(stex),
  http: stream(http),
  kotlin: stream(kotlin),
  csharp: stream(csharp),
  scala: stream(scala),
  dart: stream(dart),
  objc: stream(objectiveC),
};

/* ---------------- 高亮重复行（纯装饰） ----------------
   行级装饰，不动文档：行号只是视图上的标记，文档一改就作废
   —— 重新映射会让「刚才标的是哪几行」越漂越远，所以 docChanged 直接清空。 */
const setDupLines = StateEffect.define();

function buildDupLines(nums, state) {
  const doc = state.doc;
  const marks = [];
  for (const n of [...nums].sort((a, b) => a - b)) {
    if (n < 1 || n > doc.lines) continue;
    marks.push(Decoration.line({ class: 'cm-dup' }).range(doc.line(n).from));
  }
  return marks.length ? Decoration.set(marks) : Decoration.none;
}

const dupLinesField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setDupLines)) return buildDupLines(e.value, tr.state);
    return tr.docChanged ? Decoration.none : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ---------------- 文字高亮（非 Markdown 文件专用，纯视图） ----------------
   `==` 是 Markdown 语法：往 .txt / 代码文件里写它，既污染文件、又没有任何渲染
   —— 用户看到的就是「前后多了两个 ==，字却没亮」。这些文件的「高亮」改成
   一层 CM6 装饰，只在编辑区显示，不落盘。
   和「高亮重复行」不同，docChanged 时这里不清空：字符区间可以用
   changes.mapPos 精确映射，标记跟着文字走；行号那样一改就漂才必须作废。 */
const setViewMarks = StateEffect.define();

function buildViewMarks(ranges, state) {
  const len = state.doc.length;
  const marks = [];
  for (const r of ranges || []) {
    const from = Math.max(0, Math.min(len, Math.trunc(r.from) || 0));
    const to = Math.max(from, Math.min(len, Math.trunc(r.to) || 0));
    if (to > from) marks.push(Decoration.mark({ class: 'cm-view-mark' }).range(from, to));
  }
  return marks.length ? Decoration.set(marks, true) : Decoration.none;
}

const viewMarksField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setViewMarks)) return buildViewMarks(e.value, tr.state);
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ---------------- 查找高亮（全部匹配 + 当前匹配，纯视图） ----------------
   源码模式没有装 @codemirror/search，所以原本查找只把**当前那一处**设成选区，
   其余匹配一个都不标 —— 用户报「查找高亮不明显」，一半是这里的锅：
   在一屏十几个「红」里只有一个有颜色，看上去就像什么都没高亮。
   装饰跟着文档映射走（docChanged 时 map），和「重复行」不同：字符区间可映射。 */
const setFindHits = StateEffect.define();

function buildFindHits({ hits, cur }, state) {
  const len = state.doc.length;
  const marks = [];
  const put = (from, to, cls) => {
    const a = Math.max(0, Math.min(len, Math.trunc(from) || 0));
    const b = Math.max(a, Math.min(len, Math.trunc(to) || 0));
    if (b > a) marks.push(Decoration.mark({ class: cls }).range(a, b));
  };
  (hits || []).forEach((r, i) => {
    /* 当前这一处单独上色：两个 mark 叠在一起时 CSS 谁赢不好控制，直接排除 */
    if (i === cur) return;
    put(r.from, r.to, 'cm-find-hit');
  });
  const c = (hits || [])[cur];
  if (c) put(c.from, c.to, 'cm-find-cur');
  return marks.length ? Decoration.set(marks, true) : Decoration.none;
}

const findHitsField = StateField.define({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects) if (e.is(setFindHits)) return buildFindHits(e.value, tr.state);
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/* ---------------- 缩进参考线（IDEA 式，纯视图） ----------------
   JSON / 代码文件里每一层缩进在行首画一条极淡的竖线 —— 长 JSON、深层嵌套里
   光看空白分不清层级。只装饰**视口内的行**（ViewPlugin + visibleRanges），
   10 万行文档不建全量装饰；它不改文档，粘贴 / 撤销与它无关。

   `--ig-step` 是缩进单位：从文档前 1200 行统计相邻非空行的缩进差取众数
   （2 空格 JSON / 4 空格 Java / Tab 都能各自认对；注释行前多出的一个空格只有
   一两票，赢不过众数，不会退化成「每 1ch 一条线」）。认不出时退回 4。
   竖线画在 step、2*step … 直到本行缩进层级为止，第一级线正好落在正文起始列。
   空白行沿用上下邻行里较浅的那一级（min），代码里每空一行参考线不会断开。

   只给代码类文件（kind = code / json）：Markdown 源码、纯文本、CSV 不画。
   配色与线宽在 styles.css 的 `.cm-line.cm-ig` 与 --indent-guide。 */
const INDENT_SAMPLE_LINES = 1200;
const INDENT_SAMPLE_CHARS = 50000;
const INDENT_BLANK_SCAN = 80;

function indentColumns(ws) {
  let w = 0;
  for (let i = 0; i < ws.length; i++) {
    w += ws.charCodeAt(i) === 9 ? 4 - (w % 4) : 1;
  }
  return w;
}

function indentStepOf(doc) {
  const text = doc.sliceString(0, Math.min(doc.length, INDENT_SAMPLE_CHARS));
  const lines = text.split('\n');
  const freq = new Map();
  let prev = null;
  let n = 0;
  for (const line of lines) {
    if (++n > INDENT_SAMPLE_LINES) break;
    let j = 0;
    while (j < line.length && (line.charCodeAt(j) === 32 || line.charCodeAt(j) === 9)) j++;
    if (j === line.length) continue;      // 空白行不参与统计
    const w = indentColumns(line.slice(0, j));
    if (prev !== null) {
      const d = Math.abs(w - prev);
      if (d >= 1 && d <= 8) freq.set(d, (freq.get(d) || 0) + 1);
    }
    prev = w;
  }
  let best = 0;
  let bestN = 0;
  for (const [d, count] of freq) {
    if (count > bestN || (count === bestN && d < best)) { best = d; bestN = count; }
  }
  return best || 4;
}

function buildIndentGuides(view, step) {
  const doc = view.state.doc;
  const seen = new Set();
  const marks = [];
  /* null = 这一行没有非空白内容；否则返回缩进层级（向下取整到整层） */
  const levelOf = (lineNo) => {
    const text = doc.line(lineNo).text;
    let j = 0;
    while (j < text.length && (text.charCodeAt(j) === 32 || text.charCodeAt(j) === 9)) j++;
    if (j === text.length) return null;
    return j === 0 ? 0 : Math.floor(indentColumns(text.slice(0, j)) / step);
  };
  for (const { from, to } of view.visibleRanges) {
    const first = doc.lineAt(from).number;
    const last = doc.lineAt(to).number;
    for (let no = first; no <= last; no++) {
      if (seen.has(no)) continue;
      seen.add(no);
      let level = levelOf(no);
      if (level === null) {
        /* 空行：看上下最近两行非空行，取较浅的一级 */
        let up = 0;
        for (let k = no - 1; k >= 1 && k >= no - INDENT_BLANK_SCAN; k--) {
          const v = levelOf(k);
          if (v !== null) { up = v; break; }
        }
        let down = 0;
        for (let k = no + 1; k <= doc.lines && k <= no + INDENT_BLANK_SCAN; k++) {
          const v = levelOf(k);
          if (v !== null) { down = v; break; }
        }
        level = Math.min(up, down);
      }
      if (level > 0) {
        marks.push(Decoration.line({
          class: 'cm-ig',
          attributes: { style: `--ig-step:${step}ch;--ig-count:${level}` },
        }).range(doc.line(no).from));
      }
    }
  }
  return marks.length ? Decoration.set(marks, true) : Decoration.none;
}

const indentGuidePlugin = ViewPlugin.fromClass(class {
  constructor(view) {
    /* 缩进单位只在文档变化时重新采样；纯滚动直接用缓存，不重复扫前 1200 行 */
    this.step = indentStepOf(view.state.doc);
    this.decorations = buildIndentGuides(view, this.step);
  }
  update(u) {
    if (u.docChanged) {
      this.step = indentStepOf(u.state.doc);
      this.decorations = buildIndentGuides(u.view, this.step);
    } else if (u.viewportChanged) {
      this.decorations = buildIndentGuides(u.view, this.step);
    }
  }
}, { decorations: (v) => v.decorations });

/** 哪些文件类型画缩进参考线：代码 + JSON（md / txt / data 不画） */
function wantsIndentGuides(langKey) {
  const kind = LANGS[langKey] && LANGS[langKey].kind;
  return kind === 'code' || kind === 'json';
}

export class PlainEditor {
  /**
   * @param {HTMLElement} host 挂载容器（#editor）
   * @param {object} opts
   *   language   扩展名，如 'js' / 'py' / 'md'
   *   value      初始文本
   *   readOnly   是否只读
   *   onChange   () => void          文档内容变了（不区分来源，载入时不触发）
   *   onCursor   () => void          光标或选区变了
   *   stickyHost 在哪个容器里给 Sticky Line 让位（缺省 = host 的父级）
   *   sticky     是否启用 Sticky Line（默认关闭，设置页可开）
   */
  constructor(host, opts = {}) {
    this.host = host;
    this.opts = opts;
    this.silent = false;        // 程序化写入期间压住 onChange
    this.readOnly = !!opts.readOnly;
    this.langKey = normalizeLang(opts.language);

    this.langComp = new Compartment();
    this.readOnlyComp = new Compartment();
    /* 自动换行是 Compartment：切换时不重建 state，撤销历史和选区都还在。
       一个 Compartment 只能装「一个扩展」或扩展数组，所以「不换行」时塞空数组。 */
    this.wrapComp = new Compartment();
    this.wrap = opts.wrap !== false;
    /* 缩进参考线按文件类型开关；另存为改扩展名时用 setLanguage 原地切换 */
    this.guideComp = new Compartment();

    const state = EditorState.create({
      doc: opts.value || '',
      extensions: this._exts(),
    });

    this.view = new EditorView({ state, parent: host });
    /* 滚动回调：大纲要跟着滚（谁滚谁负责通知，外部不必知道滚动容器是谁） */
    this.view.scrollDOM.addEventListener('scroll', () => this.opts.onScroll?.(), { passive: true });
    /* Sticky Line 挂在编辑器面板的纵向流里（不是盖在正文上），默认关闭 */
    this.sticky = new StickyLine(this.view, opts.stickyHost);
    this.sticky.setEnabled(opts.sticky === true);
  }

  /* ---------------- 内部 ---------------- */

  _exts() {
    return [
      foldGutter({ markerDOM: foldMarkerDOM }), // 折叠箭头在最左，然后是行号，和 VS Code 同序
      lineNumbers(),
      highlightActiveLineGutter(),
      highlightActiveLine(),
      highlightSpecialChars(),
      history(),
      drawSelection(),
      /* 选中一段文字 → 文档里相同的文字一并标亮（纯视图装饰，不改文档）。
         选项名是 minSelectionLength 而不是 minLength，写错了会被静默忽略。
         中文一个字就是一个词，所以最小长度保持 1；maxMatches 与所见即所得
         那侧的上限对齐，避免长文档里铺满一屏灰底。扩展只处理可见范围。
         ⚠️ 查找时这层会和 .cm-find-hit 抢同一段文字（内层灰底盖住金黄），
         由 styles.css 的 `body[data-find="1"] .cm-selectionMatch` 置透明解决 ——
         别改成 reconfigure 关扩展：实测输入回填时会被 clearFindMarks 又打开。 */
      highlightSelectionMatches({ minSelectionLength: 1, maxMatches: 300 }),
      dropCursor(),
      /* Alt + 拖动 = 竖着选一列（改对齐的表格、批量加前缀时用得上）；
         Alt 按住时光标变十字，提示这个模式存在 */
      rectangularSelection(),
      crosshairCursor(),
      indentOnInput(),
      indentUnit.of('    '),            // 默认是 2 空格，这里跟原来 textarea 的 Tab 宽度保持一致
      bracketMatching(),
      /* 打 ( 自动补 )：写代码和写 Markdown 链接都用得上。
         光标放在一对括号中间时，再打右括号是「跳过去」而不是插入一个 */
      closeBrackets(),
      /* 长行折着显示是记事本的默认行为；关掉之后长行横向滚（见 setWrap）。
         放在 Compartment 里而不是写死，切换时撤销历史和选区都不会丢 */
      this.wrapComp.of(this.wrap ? EditorView.lineWrapping : []),
      keymap.of([...closeBracketsKeymap, ...defaultKeymap, ...historyKeymap, ...foldKeymap, indentWithTab]),
      cmTheme,
      syntaxHighlighting(cmHighlight),
      this.langComp.of(this._langExt(this.langKey)),
      this.guideComp.of(wantsIndentGuides(this.langKey) ? [indentGuidePlugin] : []),
      this.readOnlyComp.of(this._roExt(this.readOnly)),
      /* 高亮重复行：默认空集合，等 setDupLines 推一个 effect 进来 */
      dupLinesField,
      /* 非 Markdown 文件的文字高亮：切标签时由 setViewMarks 重放 */
      viewMarksField,
      /* 查找命中的两层高亮：全部匹配 + 当前匹配，由 setFindHits 推 effect 进来 */
      findHitsField,
      /* 剪贴板里是图片：拦下来交给外层落盘，否则 CM6 会安静地什么都不做 */
      EditorView.domEventHandlers({
        paste: (e) => {
          const files = [...((e.clipboardData && e.clipboardData.files) || [])];
          const img = files.find((f) => f && /^image\//.test(f.type));
          if (!img || !this.opts.onPasteImage) return false;
          e.preventDefault();
          this.opts.onPasteImage(img);
          return true;
        },
      }),
      EditorView.updateListener.of((u) => {
        if (u.docChanged && !this.silent) this.opts.onChange?.();
        if (u.selectionSet || u.docChanged) this.opts.onCursor?.();
        /* 文档内容变了，折叠区间也变了；下一帧重算悬浮条 */
        if (u.docChanged || u.viewportChanged) this.sticky?.schedule();
      }),
    ];
  }

  _langExt(key) {
    const def = LANGS[key];
    const make = def && def.cm && CM[def.cm];
    return make ? make() : [];
  }

  _roExt(v) {
    return v ? [EditorState.readOnly.of(true), EditorView.editable.of(false)] : [];
  }

  /** 偏移钳到文档范围内：上层算错位置时宁可落到末尾，也不要抛异常炸掉整次操作 */
  _clamp(n) {
    const len = this.view.state.doc.length;
    return Math.max(0, Math.min(len, Number.isFinite(n) ? n : 0));
  }

  /* ---------------- 内容 ---------------- */

  get value() { return this.view.state.doc.toString(); }

  /**
   * 同一文档内替换内容：保留撤销历史（格式化、转大写、插入链接都走这里）。
   * 切换文档请用 load()。
   */
  set value(text) {
    const cur = this.view.state.doc.toString();
    if (cur === text) return;
    this.silent = true;
    try {
      this.view.dispatch({ changes: { from: 0, to: cur.length, insert: text } });
    } finally {
      this.silent = false;
    }
  }

  /** 换一份文档：重建 state，旧文档的撤销历史不串到新文档上 */
  load(text, language) {
    if (language !== undefined) this.langKey = normalizeLang(language);
    const prevScroll = this.view.scrollDOM.scrollTop;
    this.silent = true;
    try {
      this.view.setState(EditorState.create({ doc: text || '', extensions: this._exts() }));
      this.view.scrollDOM.scrollTop = prevScroll;
      /* 换文档后 scrollTop 被程序改动，重算悬浮条（祖先链偏移已全部失效） */
      this.sticky.schedule();
    } finally {
      this.silent = false;
    }
  }

  get lineCount() { return this.view.state.doc.lines; }

  /* ---------------- 选区 ---------------- */

  get selection() {
    const r = this.view.state.selection.main;
    return { from: r.from, to: r.to };
  }

  get selectedText() {
    const { from, to } = this.selection;
    return this.view.state.sliceDoc(from, to);
  }

  /** 光标所在行列（都是 1 起）；状态栏用，比切字符串算快 */
  get cursor() {
    const st = this.view.state;
    const pos = st.selection.main.head;
    const line = st.doc.lineAt(pos);
    return { line: line.number, col: pos - line.from + 1, pos };
  }

  setSelection(from, to = from) {
    const a = this._clamp(from);
    this.view.dispatch({ selection: { anchor: a, head: this._clamp(to) } });
  }

  /* ---------------- 高亮重复行 ---------------- */

  /** nums 是 1 起的行号；传空数组等于清空 */
  setDupLines(nums) {
    this.view.dispatch({ effects: setDupLines.of(nums || []) });
  }

  clearDupLines() { this.setDupLines([]); }

  /** 现在有没有标亮着（菜单的勾选状态要问它，文档一改它自己就变 false） */
  get hasDupHighlight() {
    return this.view.state.field(dupLinesField).size > 0;
  }

  /* ---------------- 文字高亮（非 Markdown 文件，纯视图） ---------------- */

  /** 当前挂着的高亮区间（已按文档改动映射过），用来存回标签、切回来重放 */
  get viewMarks() {
    const out = [];
    const it = this.view.state.field(viewMarksField).iter();
    while (it.value) { out.push({ from: it.from, to: it.to }); it.next(); }
    return out;
  }

  setViewMarks(ranges) {
    this.view.dispatch({ effects: setViewMarks.of(ranges || []) });
  }

  hasViewMark(from, to) {
    return this.viewMarks.some((r) => r.from < to && r.to > from);
  }

  /** 选区已标过就取消，否则加上。返回 'on' / 'off' 给 toast 用。 */
  toggleViewMark(from, to) {
    const cur = this.viewMarks;
    const kept = cur.filter((r) => !(r.from < to && r.to > from));
    const off = kept.length !== cur.length;
    if (!off && to > from) kept.push({ from, to });
    this.setViewMarks(kept);
    return off ? 'off' : 'on';
  }

  /**
   * 查找命中：hits 是 `[{from, to}]`（源码偏移），cur 是「当前」在 hits 里的下标。
   * cur = -1 表示只标全部匹配。传空数组等于清空。
   */
  setFindHits(hits, cur = -1) {
    this.view.dispatch({ effects: setFindHits.of({ hits: hits || [], cur }) });
  }

  clearFindHits() {
    this.setFindHits([], -1);
  }

  /* ---------------- 视图 ---------------- */

  get element() { return this.host; }

  focus() { this.view.focus(); }

  get hasFocus() { return this.view.hasFocus; }

  get scrollTop() { return this.view.scrollDOM.scrollTop; }
  set scrollTop(v) { this.view.scrollDOM.scrollTop = v; }

  get scrollHeight() { return this.view.scrollDOM.scrollHeight; }

  /** 滚动容器在窗口里的纵坐标（大纲高亮与点击跳转都要用它换算基准线） */
  get rectTop() { return this.view.scrollDOM.getBoundingClientRect().top; }

  setVisible(v) { this.host.classList.toggle('hidden', !v); }

  /**
   * 选中某个偏移并把这一行滚到视野中间。
   * opt.atTop 为真时改为「行顶贴在 yMargin 像素处」（相对滚动容器顶）——大纲点击用。
   * 不走 scrollIntoView 的 yMargin（它对齐的是光标矩形，差半行距），自己按窗口坐标增量补差。
   * 目标点略高于基准线 8px：高亮判据是「基准线落在哪个行块里」，正好压线会取到上一块。
   *
   * opt.focus === false 时不把焦点抢回编辑区：查找定位每敲一个字都会走到这里，
   * 抢一次焦点查找框就失焦一次 —— 症状是「输入一个字符就不能继续打了」。
   * 选区照样设进 view（CM6 的 dispatch 不要求焦点），只是不高亮成活动选区。
   */
  revealOffset(pos, end = pos, opt = {}) {
    const from = this._clamp(pos);
    this.view.dispatch({ selection: { anchor: from, head: this._clamp(end) } });
    if (opt.atTop) {
      const view = this.view;
      const target = this.rectTop + (opt.yMargin ?? 96) - 8;
      /* 行顶的窗口坐标 → 把这一行顶到 target 上 */
      const fix = () => {
        view.scrollDOM.scrollTop += view.documentTop + view.lineBlockAt(from).top - target;
      };
      fix();
      /* CM6 首屏量的是估算行高，滚一次才把视口外的行测出来：120 行的文档
         实测会长高近 500px。只按第一次的量算落点，目标行会停在基准线下方
         一整行的位置 —— 大纲点「第 22 节」，高亮却停在第 21 节。
         下一帧按新布局再校一次，落点才真的贴到基准线上。 */
      requestAnimationFrame(fix);
    } else {
      this.view.dispatch({ effects: EditorView.scrollIntoView(from, { y: 'center' }) });
    }
    if (opt.focus !== false) this.view.focus();
  }

  /** 滚到某行（1 起），不改变选区 */
  scrollToLine(line) {
    const st = this.view.state;
    const n = Math.max(1, Math.min(st.doc.lines, line));
    const pos = st.doc.line(n).from;
    this.view.dispatch({ effects: EditorView.scrollIntoView(pos, { y: 'center' }) });
  }

  /**
   * 视口内某一点的纵坐标（相对可视区顶部）落在第几行（1 起）。
   * 大纲跟随滚动用：算「现在读到哪一行」，不用自己累加行高（折行会算错）。
   */
  lineAtViewportY(viewportY = 0) {
    const view = this.view;
    // CM6 的高度是「文档坐标」（从文档顶端算起），documentTop 是文档顶端在视口里的位置
    const docY = viewportY - view.documentTop;
    const block = view.lineBlockAtHeight(Math.max(0, docY));
    return view.state.doc.lineAt(block.from).number;
  }

  /* ---------------- 配置 ---------------- */

  setLanguage(language) {
    const key = normalizeLang(language);
    if (key === this.langKey) return;
    this.langKey = key;
    this.view.dispatch({
      effects: [
        this.langComp.reconfigure(this._langExt(key)),
        this.guideComp.reconfigure(wantsIndentGuides(key) ? [indentGuidePlugin] : []),
      ],
    });
  }

  setReadOnly(v) {
    if (v === this.readOnly) return;
    this.readOnly = v;
    this.view.dispatch({ effects: this.readOnlyComp.reconfigure(this._roExt(v)) });
  }

  /** Sticky Line 开关（设置页那一项）。关闭时立刻收起、不占位 */
  setSticky(on) { this.sticky.setEnabled(on); }

  /** 自动换行开关。横向滚动的状态由 CM6 自己管：关掉之后 scrollDOM 会
      出现横向滚动条，`lineWrapping` 一加回来宽度立刻回收。 */
  setWrap(on) {
    const v = on !== false;
    if (v === this.wrap) return;
    this.wrap = v;
    this.view.dispatch({ effects: this.wrapComp.reconfigure(v ? EditorView.lineWrapping : []) });
  }

  /* ---------------- 编辑命令 ---------------- */

  undo() { return cmUndo(this.view); }
  redo() { return cmRedo(this.view); }
  /* 工具栏/菜单的可用状态：CM6 的撤销深度只能问这两个函数，
     view.state 里翻不出来（historyField 没导出） */
  canUndo() { return undoDepth(this.view.state) > 0; }
  canRedo() { return redoDepth(this.view.state) > 0; }
  selectAll() { cmSelectAll(this.view); }

  /** 用文本替换当前选区（粘贴、插入片段） */
  insertText(str) {
    this.view.dispatch(this.view.state.replaceSelection(str));
    this.view.focus();
  }

  /** 替换指定区间，可选替换后选中新区间 */
  replaceRange(from, to, insert, { select = false } = {}) {
    const a = this._clamp(from);
    this.view.dispatch({
      changes: { from: a, to: this._clamp(to), insert },
      selection: select ? { anchor: a, head: a + insert.length } : undefined,
      scrollIntoView: true,
    });
  }

  /** ⇥ / ⇧⇥：有选区缩进整段，没选区缩进当前行 */
  indent(dedent = false) {
    return dedent ? indentLess(this.view) : indentMore(this.view);
  }

  destroy() {
    this.sticky.destroy();
    this.view.destroy();
    this.host.innerHTML = '';
  }
}

// ============================================================
// app.js —— 应用主控：标签、视图、模式、命令、快捷键
// 各业务能力（渲染 / 对比 / 合并 / 格式化）独立成模块，这里只做编排
// ============================================================
import { createTab, tabs, settings, saveSettings, LS, isDirty, activeTab, setActive, removeTab, DEFAULTS } from './state.js';
import * as be from './backend.js';
import { detectKind, kindLabel, modesFor, formatByKind, lineOps, caseOps, externalFileKind } from './format.js';
import { newDocTypes } from './langs.js';
import { renderPreview, extractOutline } from './preview.js';
import { outlineFromMarkdown, headingSlugs } from './markdown.js';
import { splitFrontmatter, parseFrontmatter, allTags } from './frontmatter.js';
import { propsHtml } from './propbar.js';
import { WysiwygEditor, relabelCallouts, canAlignBlock } from './wysiwyg.js';
import { PlainEditor } from './editor/plain-editor.js';
import { toast, dialog, confirmBox, contextMenu, closeContextMenu } from './ui.js';
import { MergeWizard } from './mergewizard.js';
import { showShortcuts } from './shortcuts.js';
import { exportPdf, exportPdfTo } from './pdf.js';
import { resetDiagramCache } from './diagram.js';
import { exportHtml } from './exporthtml.js';
import { iconHTML, setIcon } from './icons.js';
import { createAppMenu } from './appmenu.js';
import * as domfind from './domfind.js';
import { FileTree } from './filetree.js';
import * as viewer from './viewer.js';
import { isSvgName, renderSvgPreview, releaseSvgPreview } from './svgpreview.js';
import { showHistory } from './history.js';
import { freeUntitledName, moveById } from './taborder.js';
import { isTearoffLabel, leftTabbar, hitsRect, tabSeed } from './tearoff.js';
import { inBarBand, planDrop } from './tabdrag.js';
import { listen } from '../vendor/api/event.js';
import * as win from './win.js';
import { tt, setLang, resolveLang, getLang, applyDom, LANGS } from './i18n.js';
import { errText } from './errors.js';
import { manualDoc } from './manual.js';
import { writeClipboard } from './clipboard.js';
import { initTerm, toggleTerm, termHasFocus, termVisible, relayoutTerm, refreshTermTheme, openTerm, closeTerm, termScreen, termIds, termSend, termPalette } from './term.js';

const $ = (id) => document.getElementById(id);

/* ---------------- 子面板（三向合并） ---------------- */
/* 文本对比与文件夹对比都是独立窗口（compare.html / foldercmp.html），
   这里只留还留在主窗口里的三向合并向导 */
const merge = new MergeWizard({ openTab: (name, content, opts) => newTab(name, content, null, opts) });
const el = {
  tabs: $('tabs'),
  editor: $('editor'),
  wysiwyg: $('wysiwyg'),
  preview: $('preview'),
  previewPane: $('previewPane'),
  outlineList: $('outlineList'),
  outlinePane: $('outlinePane'),
  mid: $('midSplitter'),
  outlineSplitter: $('outlineSplitter'),
  editorPane: $('editorPane'),
  viewerPane: $('viewerPane'),
  modeLabel: $('modeLabel'),
  modeIcon: $('modeIcon'),
  modeMenu: $('modeMenu'),
  fmtBadge: $('fmtBadge'),
  btnSave: $('btnSave'),
  btnUndo: $('btnUndo'),
  btnRedo: $('btnRedo'),
  stPos: $('stPos'),
  stLines: $('stLines'),
  stWords: $('stWords'),
  stChars: $('stChars'),
  stSel: $('stSel'),
  stEOL: $('stEOL'),
  stEncoding: $('stEncoding'),
  findbar: $('findbar'),
  workspace: $('workspace'),
  winTitle: $('winTitle'),
  menubar: $('menubar'),
  wcMax: $('wcMax'),
  wcMaxIcon: $('wcMaxIcon'),
  editWrap: $('editWrap'),
  quickPreview: $('quickPreview'),
  previewBack: $('previewBack'),
  propBar: $('propBar'),
  wHandle: $('wHandle'),
  whFold: $('whFold'),
  whAdd: $('whAdd'),
  whMenu: $('whMenu'),
  wBlockMenu: $('wBlockMenu'),
  wysFloat: $('wysFloat'),
  sideOutline: $('sideOutline'),
  sideFiles: $('sideFiles'),
  sideTabs: [...document.querySelectorAll('.side-tab')],
  sideAdd: $('sideAdd'),
  sideLocate: $('sideLocate'),
  sideRefresh: $('sideRefresh'),
  ftQuery: $('ftQuery'),
  ftMore: $('ftMore'),
  ftBody: $('ftBody'),
  ftClear: $('ftClear'),
};

/* ---------------- 纯文本 / 代码编辑区 ----------------
 * CodeMirror 6 实例。全项目只有 js/editor/plain-editor.js 认识 CM6，
 * 这里拿到的只是一组「读写文本 + 选区偏移」的方法。
 * 全应用共用一个实例（和原来的 textarea 一样），切标签时换内容。
 */
const plain = new PlainEditor(el.editor, {
  wrap: settings.wrap !== false,
  /* 悬浮条在编辑面板里让位（不盖正文），且默认关闭 —— 设置页可开 */
  stickyHost: el.editorPane,
  sticky: settings.stickyLine === true,
  onChange: () => onEditorInput(),
  onCursor: () => updateCursorPos(),
  onScroll: () => scheduleOutlineSync(),
  onPasteImage: (file) => insertImageFromFile(file),
});

/* 模式文案每次取用时才算 —— 写成常量会在模块加载那一刻定死，
   切语言后工具栏仍是旧语言 */
const modeMeta = () => ({
  // short 用于工具栏/标题栏这类横向空间紧张的地方
  wysiwyg: { label: tt('所见即所得'), short: tt('所见即所得'), icon: 'type' },
  edit: { label: tt('编辑模式'), short: tt('编辑'), icon: 'code' },
  preview: { label: tt('预览模式'), short: tt('预览'), icon: 'eye' },
});

let currentLang = '';

/* ---------------- 主题 ---------------- */
function applyTheme() {
  const sysDark = window.matchMedia('(prefers-color-scheme: dark)').matches;
  const dark = settings.theme === 'dark' || (settings.theme === 'auto' && sysDark);
  const before = document.body.dataset.theme;
  document.body.dataset.theme = dark ? 'dark' : 'light';
  /* 图里的颜色是 mermaid 渲染时写死在 SVG 上的，主题一换就得重画：
     缓存按主题分开存，这里把旧主题的那份丢掉 */
  if (before !== document.body.dataset.theme) {
    resetDiagramCache();
    schedulePreview();
  }
  /* 终端的配色是实例属性（xterm 不会自己读 CSS 变量），换主题时单独刷一遍 */
  refreshTermTheme();
}

/* ---------------- WYSIWYG ---------------- */
/* 输入路径上的三件事都做节流：字数统计、大纲重建、标签栏重绘。
   它们的结果不会随每一次击键变化（标题没动、脏标记第一次就亮了），
   但每算一次都是全文扫描 + 重建 DOM。600 段的文档里，这是单次击键最大的一块开销。 */
let statsTimer = 0;
function scheduleStats() {
  clearTimeout(statsTimer);
  /* 字数统计要对全文做正则扫描，超大文档下一次就是上百毫秒 —— 防抖按体量放大 */
  const big = (activeTab()?.content?.length || 0) > 1_000_000;
  statsTimer = setTimeout(refreshStats, big ? 800 : 150);
}

let outlineTimer = 0;
function scheduleOutline() {
  clearTimeout(outlineTimer);
  /* 大纲提取对全文逐行正则，超大文档下一次上百毫秒 —— 防抖按体量放大 */
  const big = (activeTab()?.content?.length || 0) > 1_000_000;
  outlineTimer = setTimeout(updateOutline, big ? 800 : 250);
}

/* ---------------- 块选择模式 ----------------
   选中一块或多块时，整块淡橙底 + 顶部一条提示。模式里只做三件事：
   换选中的块（点正文）、整组操作（右键菜单 / Ctrl+Shift+↑↓ / Delete）、退出（Esc）。
   抓手与行首 + 在模式里一律不显示 —— 它们属于「编辑这一块」，和「选这一段」
   是两套意图，同时摆着只会互相误触。 */
let selHintEl = null;
function updateSelHint() {
  const n = wys.blockSelSet ? wys.blockSelSet.size : 0;
  el.editWrap.classList.toggle('w-selmode', n > 0);
  if (!n) { if (selHintEl) selHintEl.classList.add('hidden'); return; }
  if (!selHintEl) {
    selHintEl = document.createElement('div');
    selHintEl.className = 'w-selhint';
    selHintEl.setAttribute('role', 'status');
    el.editWrap.appendChild(selHintEl);
  }
  /* 这条提示是模式里唯一的说明书：没有多选框，用户不知道「怎么加下一块」，
     所以必须把三个手势都写出来 —— 点行 = 扩成范围，Ctrl+点 / 点抓手 = 单块加选。
     抓手也要写进去：它就在每一行左边，是「就选这一块」最省事的入口。 */
  selHintEl.textContent = tt('已选 {n} 块 · 点行扩选 · Ctrl+点或抓手加选 · 右键操作 · Esc 退出', { n });
  selHintEl.classList.remove('hidden');
}

const wys = new WysiwygEditor(el.wysiwyg, {
  /* 每 10 视觉行一条浅色虚线（overlay），跟编辑区共用一个开关 */
  /* 点中分割线：它自己没有光标位，把块手柄的锚点直接钉到这一块上，
     别等 selectionchange 拿旧锚点把刚选中的块盖掉 */
  onBlockSelect: (block) => {
    updateSelHint();
    if (!block) { anchorBlock = null; hideHandle(); return; }
    /* 手柄跟在鼠标压着的那一块上，别跟着锚块跳。
       范围选中时「锚块」是范围起点（可能远在文档另一头）；选择模式里
       用户刚点过的行更不该空出一个没有按钮的洞 —— 他要接着点那里的抓手。
       只有鼠标那块已经不在文档里（块被删 / 换标签）才退回锚块。 */
    if (handleBlock && handleBlock.isConnected) { placeHandle(handleBlock); return; }
    anchorBlock = block;
    placeHandle(block);
  },
  /* 大文档分块载入的进度：状态栏行数位临时显示百分比。
     完成时（done === total）调度一次统计，把「载入中 x%」换回真实行数 ——
     否则最后一条进度文字会永远留在状态栏上（onChange 在载入期被抑制，
     开文档时排下的那次统计早在载入完成前就跑完了）。 */
  onProgress: (done, total) => {
    if (total === 0) { el.stLines.textContent = tt('载入中…'); return; }   // 渐进载入：首段已上屏，剩余总量未知
    if (total > 0 && done < total) el.stLines.textContent = tt('载入中 {n}%', { n: Math.round((done / total) * 100) });
    else scheduleStats();
  },
  onChange: (md) => {
    /* DOM 归谁：切标签的瞬间可能有一次迟到的 flush（失焦 → 序列化），
       那一刻 activeTab() 已经指向新标签了，直接写就是「开 A 得到 B 的内容」。
       ownerTabId 是渲染时钉下的归属，只在真的换了标签时才分流。 */
    const own = wys.ownerTabId != null ? tabs.find((x) => x.id === wys.ownerTabId) : null;
    if (own && own !== activeTab()) {
      if (own.content !== md) own.content = md;
      return;
    }
    const t = activeTab();
    if (!t) return;
    if (t.content !== md) {
      t.content = md;
      schedulePreview();
      scheduleStats();
      scheduleOutline();
      scheduleDraft();
      scheduleAutoSave();
      scheduleQuickSave(t);
      updateStatus();
      scheduleFindRefresh();
    }
  },
  onPasteImage: (file) => insertImageFromFile(file),
  onImagePreview: (img) => { wys.hideImgBox(); openImageLightbox(img.currentSrc || img.src, img.alt || ''); },
  openLink: (href) => openExternal(href),
});

/** 渲染前先把这块 DOM 钉给当前标签：迟到的 flush 只能写回它自己的标签 */
function renderWys(content, caret) {
  const t = activeTab();
  wys.ownerTabId = t ? t.id : null;
  wys.render(content, caret);
  /* 折叠是视图状态、存在标签上（见 state.js 的 folds）。整篇重渲染会重建
     全部块，折叠类也跟着没了 —— 渲染完按记下的键重新折一遍。 */
  if (t && t.folds) wys.applyFolds(t.folds);
}

/* ---------------- 标签 ---------------- */
/** 标签上显示的名字。速记的磁盘文件名是 quicknote.md（跟着数据目录走、不随界面语言变），
 *  但标签上应该写「速记」——用户认的是这个功能，不是文件名 */
const tabLabel = (t) => (!t ? '' : t.quickNote ? tt('速记') : t.name);

/** 标题栏中间那行文字 + 系统窗口标题（任务栏 / Alt+Tab 用） */
let titleTimer = 0;
function refreshTitle() {
  const t = activeTab();
  const dirty = t ? isDirty(t) : false;
  const name = tabLabel(t);
  const shown = settings.showWinTitle === false
    ? ''
    : (t ? (dirty ? '• ' + name : name) : 'EZNotepad');
  if (el.winTitle && el.winTitle.textContent !== shown) el.winTitle.textContent = shown;
  // 保存按钮兼作「有改动」的提示：没有工具行的其它文件操作了，这里点一下最直接
  if (el.btnSave) el.btnSave.classList.toggle('dirty', dirty);
  const docTitle = t ? `${dirty ? '• ' : ''}${name} — EZNotepad` : 'EZNotepad';
  if (document.title !== docTitle) document.title = docTitle;
  clearTimeout(titleTimer);
  titleTimer = setTimeout(() => win.setTitle(docTitle), 300);
}


/* 这扇窗口是不是「从标签条拖出来的」那一种（label = tearoff-N，见 Rust 侧
   open_tearoff_window）。两种窗口共用同一份页面，行为只在这里分叉三处：
   拖回主窗口、关窗时把标签交回去、不写自己的会话/草稿（会话是主窗口的）。 */
let IS_TEAROFF = false;
/* 拆出去的窗口正在「离开」：合并已经发生，关闭守卫别再拦一次 */
let tearoffLeaving = false;

/* 上一次画出来的标签栏。输入时 updateStatus 会走 renderTabs，
   而 tag 的名字、脏标记、顺序在连打十几个字里通常一个都没变——
   全量重建（清空 + 重建 + 重绑事件 + 重解析图标）纯属白干。 */
let tabsSig = '';

function renderTabs() {
  const act = activeTab();
  const sig = tabs.map((t) => `${t.id}|${tabLabel(t)}|${t.path || ''}|${isDirty(t) ? 1 : 0}|${t.extChanged ? 1 : 0}|${t.ding ? 1 : 0}|${t.builtin || ''}`).join('~')
    + '#' + (act ? act.id : '');
  if (sig === tabsSig && el.tabs.children.length) return;
  tabsSig = sig;
  el.tabs.innerHTML = '';
  for (const t of tabs) {
    const b = document.createElement('div');
    b.className = 'tab' + (act && t.id === act.id ? ' active' : '');
    if (t.ding) b.classList.add('ding');         // 钉住：没有关闭键，换成钉子
    if (t.extChanged) b.classList.add('stale');   // 后台标签被外部改过，点开时会问
    b.title = t.path || t.name;
    b.dataset.id = String(t.id);
    const name = document.createElement('span');
    name.className = 'tab-name';
    name.textContent = tabLabel(t);
    // data-bold 供 CSS 伪元素预留加粗宽度，渲染签名已含标签文字，名字变了会跟着重建
    name.dataset.bold = tabLabel(t);
    b.appendChild(name);
    if (isDirty(t)) {
      const d = document.createElement('span');
      d.className = 'tab-dot';
      b.appendChild(d);
    }
    /* 钉住的标签没有关闭键，占位换成钉子 —— 不是装饰：中键、Ctrl+W、菜单里的
       「关闭」全都被挡着，标签上得有个东西解释「为什么关不掉」。
       宽度与关闭键一样是 18px，钉与不钉之间标签不会跳。 */
    if (t.ding) {
      const pin = document.createElement('span');
      pin.className = 'tab-pin';
      pin.innerHTML = iconHTML('pin');
      pin.title = tt('已钉住，右键可取消');
      b.appendChild(pin);
    } else {
      const x = document.createElement('button');
      x.className = 'tab-close';
      x.innerHTML = iconHTML('x');
      x.title = tt('关闭');
      x.onclick = (e) => { e.stopPropagation(); closeTab(t.id); };
      b.appendChild(x);
    }
    b.onclick = (e) => {
      // 拖动松手补的那一次 click：位置和松手点重合就认出来
      if (dragEndAt && Math.abs(e.clientX - dragEndAt.x) <= 2
        && Math.abs(e.clientY - dragEndAt.y) <= 2) {
        dragEndAt = null;
        return;
      }
      activate(t.id);
    };
    /* 中键关闭：几乎所有带标签的软件都认这个手势，缺了会一直误开新标签 */
    b.addEventListener('auxclick', (e) => {
      if (e.button !== 1) return;
      e.preventDefault();
      closeTab(t.id);
    });
    b.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
    attachTabDrag(b, t);

    b.oncontextmenu = (e) => {
      e.preventDefault();
      const idx = tabs.findIndex((x) => x.id === t.id);
      /* 钉住的标签谁都不关：自己的「关闭」变灰，三个方向只看「没钉住的那些」
         还有没有得关 —— 光看标签个数会在剩下全是钉子时给出一个点了没反应的项 */
      contextMenu(e.clientX, e.clientY, [
        { label: t.ding ? tt('取消钉住') : tt('钉住标签'), action: () => setDing(t.id, !t.ding) },
        { sep: true },
        { label: tt('关闭'), shortcut: 'Ctrl+W', disabled: t.ding, action: () => closeTab(t.id) },
        { label: tt('关闭其他'), disabled: !tabs.some((x) => x.id !== t.id && closableByBatch(x)), action: () => closeOthers(t.id) },
        { label: tt('关闭左侧'), disabled: !tabs.slice(0, idx).some(closableByBatch), action: () => closeLeft(t.id) },
        { label: tt('关闭右侧'), disabled: !tabs.slice(idx + 1).some(closableByBatch), action: () => closeRight(t.id) },
        { sep: true },
        { label: tt('复制文件路径'), disabled: !t.path, action: () => copyPath(t.path) },
        { label: tt('在文件夹中显示'), disabled: !t.path, action: () => revealInFolder(t.path) },
      ]);
    };
    el.tabs.appendChild(b);
  }
  refreshTitle();
  scheduleTabOverflow();
  reportTabbarRect();
}

/** 钉住 / 取消钉住。
 *
 *  「钉住」只承诺两件事：标签上不画关闭键，批量关闭（关闭其他 / 左侧 / 右侧）
 *  绕开它。它不动顺序、不改激活、不算脏 —— 就是一把防手滑的锁：这个文件我暂时
 *  不关，别的标签怎么批量收拾都别把它带走。
 *
 *  状态跟着会话走（见 saveDraft / restoreSession）：钉住的人要的是「重启后它
 *  还在那儿」，不然每次开机都得重新钉一遍。 */
function setDing(id, on) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  t.ding = !!on;
  renderTabs();
  saveDraft();
}

/* ---------------- 标签拖出 / 拖回 ----------------

   界面里的那条管线（attachTabDrag，在下面）负责判「松手落在哪儿」；这里只负责
   「判到了之后做什么」：建窗口搬过去、或者收回来。两扇窗口之间是 OS 级拖放，
   HTML5 的 dataTransfer 过不去，`dragDropEnabled` 又不能关（主窗口还要接外部
   拖进来的文件），所以两边都不传数据，只比坐标 —— 拖回用到的主窗口标签栏矩形
   见 reportTabbarRect。

   两条路都不跨 WebView 传数据，Windows / macOS 同一套。 */

/** 把标签拆成独立窗口。建窗失败就把标签留在原处 —— 连未保存的内容一起消失
    才是最坏的结果，宁可什么都不发生。 */
async function tearOffTab(id, x, y) {
  const t = tabs.find((v) => v.id === id);
  if (!t) return;
  /* 速记不拆：路径是固定的那一个，两扇窗口同时写它必然互相覆盖 */
  if (t.quickNote) {
    toast(tt('速记不能拆成独立窗口'));
    return;
  }
  try {
    /* 松手点有时是 (0,0)（dragend 在窗口外给不出坐标）：退回本窗口右上角附近，
       总比把新窗口丢到屏幕左上角好 */
    const px = x || (window.screenX + 120);
    const py = y || (window.screenY + 40);
    await be.openTearoffWindow([tabSeed(t, isDirty(t))], px, py);
  } catch (e) {
    toast(errText(e));
    return;
  }
  const wasActive = activeTab() && activeTab().id === id;
  if (wasActive) persistCurrentView();
  removeTab(id);
  syncWatches();
  if (!tabs.length) newTab(untitledName('md'), '');
  else if (wasActive) activate(activeTab().id);
  /* activate 在「已经激活」时会提前返回，拖的是后台标签时更没有东西去重画标签条，
     所以这里补一次（renderTabs 有签名短路，没变化时不做功） */
  renderTabs();
}

/** 拆出去的窗口把手上全部标签交回主窗口，然后关自己。
    关窗（点 × / Alt+F4）走的是同一条路：拆出去的东西不该因为关一扇窗就丢。 */
async function mergeAllToMain() {
  if (tearoffLeaving) return;
  tearoffLeaving = true;
  forceClose = true;
  const list = tabs.map((t) => tabSeed(t, isDirty(t))).filter(Boolean);
  try { await be.mergeTabsToMain(list); } catch (e) { toast(errText(e)); }
  win.closeWindow();
}

/** 主窗口接收交回来的标签。有路径且不脏的按路径重开（顺便和已开着的标签对上），
    其余连正文一起接 —— 未命名文档的正文只存在于刚才那扇窗口里。 */
async function adoptTab(s) {
  if (!s || !s.name) return;
  if (s.path && !s.dirty) {
    const already = tabs.find((t) => t.path === s.path);
    if (already) {
      if (s.ding) already.ding = true;
      activate(already.id);
      return;
    }
    const t = await openPath(s.path).catch(() => null);
    if (t) { applySeed(t, s); return; }
  }
  const t = newTab(s.name, s.content || '', s.path || null);
  /* 脏标记得跟着回来：newTab 把 savedContent 记成了传进来的正文，
     那样「还有未保存」的点会消失，用户会以为内容已经落盘 */
  if (s.dirty) t.savedContent = null;
  applySeed(t, s);
}

/** 新窗口按种子开标签：模式只还原用户当初那个（不支持就交给默认），钉住照带 ——
    钉住是标签自己的状态，换个窗口看一眼不该把它抖掉 */
function applySeed(t, s) {
  if (!t || !s) return;
  if (s.ding) t.ding = true;
  if (!s.mode) return;
  if (!modesFor(detectKind(t.name)).includes(s.mode)) return;
  t.mode = s.mode;
  if (activeTab() === t) setMode(s.mode);
}

async function openSeed(s) {
  if (!s || !s.name) return null;
  if (s.path && !s.dirty) {
    const t = await openPath(s.path).catch(() => null);
    if (t) { applySeed(t, s); return t; }
  }
  const t = newTab(s.name, s.content || '', s.path || null);
  if (s.dirty) t.savedContent = null;
  applySeed(t, s);
  return t;
}

/* ---------------- 标签拖拽（换位 / 拖出 / 拖回，一条管线） ----------------

   ⛔ 不要改用 HTML5 拖放。Windows 上 Tauri 的 `dragDropEnabled: true` 会把整个
   窗口的拖放交给 OS，页面里的 draggable / dragstart / dragover / drop 一个都不会
   触发 —— 不报错、不弹框，拖了就是不动（macOS 不受影响，所以只看 mac 看不出来）。
   而 `dragDropEnabled` 又关不得：主窗口还要接住从资源管理器拖进来的文件。
   所以这里全部自己跟 pointer 事件，靠松手的位置分派三种意图：

     · 还在标签条纵向带子里            → 换位（中线定插前插后，画 2px 竖线）
     · 出了带子、但没出 leftTabbar 的垫距 → 什么也不做（排序时手抖，别把窗口拆了）
     · 出了垫距                        → 主窗口拆成新窗口 / 拆出去的窗口合回主窗口

   setPointerCapture 保证指针移出窗口之后仍能收到 move / up，这是「拖回主窗口」
   那一侧唯一能拿到松手坐标的办法。 */

/** 当前每张标签的左侧位置与宽度（视觉顺序，含被拖的那张） */
function tabRects() {
  return Array.from(el.tabs.querySelectorAll('.tab')).map((n) => {
    const r = n.getBoundingClientRect();
    return { id: Number(n.dataset.id), left: r.left, width: r.width };
  });
}

/* 拖完松手后浏览器还会补一次 click（指针捕获把它派回标签本身）。那一次不能当
   「激活标签」用 —— 拖完顺手把别的标签切过来不是用户要的。
   用坐标认它：这次 click 的位置就是松手位置，而键盘触发的 click 是 (0,0)。
   ⛔ 别用「window 捕获阶段吞下一次 click」：键盘激活（Enter / 空格）也派发
   click，会把下一次真正的点击吞掉；也别用定时器，click 什么时候派发不由我们定。 */
let dragEndAt = null;

function attachTabDrag(node, t) {
  node.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // 关闭键自己有点击语义，别把它变成拖拽的起点
    if (e.target.closest && e.target.closest('.tab-close')) return;
    dragEndAt = null;   // 新的一次按下：上一次拖拽留下的坐标作废
    const x0 = e.clientX;
    const y0 = e.clientY;
    let dragging = false;
    let slot = null;
    try { node.setPointerCapture(e.pointerId); } catch { /* 合成事件没有真指针，捕获失败也照走 */ }

    const clearMarks = () => {
      el.tabs.querySelectorAll('.tab').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    };
    const paint = (s) => {
      clearMarks();
      if (!s) return;
      const target = Array.from(el.tabs.querySelectorAll('.tab'))
        .find((n) => Number(n.dataset.id) === s.toId);
      if (target) target.classList.add(s.after ? 'drop-after' : 'drop-before');
    };

    const stop = () => {
      node.removeEventListener('pointermove', move);
      node.removeEventListener('pointerup', up);
      node.removeEventListener('pointercancel', cancel);
      node.removeEventListener('lostpointercapture', cancel);
      node.classList.remove('dragging');
      document.body.classList.remove('tab-dragging');
      clearMarks();
      stopTabEdgeScroll();
    };
    const release = (ev) => {
      try { node.releasePointerCapture(ev.pointerId); } catch { /* 已经释放过 */ }
    };

    const move = (ev) => {
      if (!dragging) {
        // 4px 之内仍算点击：手一抖就把点标签变成拖标签会很难用
        if (Math.hypot(ev.clientX - x0, ev.clientY - y0) < 4) return;
        dragging = true;
        node.classList.add('dragging');
        document.body.classList.add('tab-dragging');
      }
      ev.preventDefault();   // 拖标签不该顺带划出一段文字选区
      const bar = el.tabs.getBoundingClientRect();
      if (inBarBand(bar, { x: ev.clientX, y: ev.clientY })) {
        slot = planDrop(tabRects(), t.id, ev.clientX);
        paint(slot);
        tabEdgeScroll(ev.clientX);
      } else {
        slot = null;
        paint(null);
        stopTabEdgeScroll();
      }
    };

    const cancel = (ev) => {
      stop();
      release(ev);
    };

    const up = async (ev) => {
      stop();
      release(ev);
      if (!dragging) return;   // 没挪过 = 一次普通点击，交给 onclick 切标签
      dragEndAt = { x: ev.clientX, y: ev.clientY };

      const bar = el.tabs.getBoundingClientRect();
      if (inBarBand(bar, { x: ev.clientX, y: ev.clientY })) {
        /* 落点按松手这一刻重算，不用拖动途中的 slot：最后一次 move 之后
           指针还会再走几个像素，用旧值会插错一格 */
        const drop = planDrop(tabRects(), t.id, ev.clientX);
        if (drop) moveTab(t.id, drop.toId, drop.after);
        return;
      }
      /* 拆出去的窗口：松手落在主窗口标签栏上就合回去。
         矩形是主窗口报的相对坐标 + 主窗口此刻的屏幕位置（见 reportTabbarRect）。 */
      if (IS_TEAROFF) {
        const rect = await be.mainTabbarRect().catch(() => null);
        if (hitsRect(rect, window.screenX + ev.clientX, window.screenY + ev.clientY)) mergeAllToMain();
        return;
      }
      if (leftTabbar(bar, { x: ev.clientX, y: ev.clientY })) tearOffTab(t.id, ev.screenX, ev.screenY);
    };

    node.addEventListener('pointermove', move);
    node.addEventListener('pointerup', up);
    node.addEventListener('pointercancel', cancel);
    /* 捕获被系统收走（窗口被抢焦点、拖到别的窗口时）而没有 pointerup：
       当作取消，否则标签会一直淡淡的，像卡住了 */
    node.addEventListener('lostpointercapture', cancel);
  });
}

/* 主窗口把标签栏的位置报给后端：拆出去的窗口靠它判断「松手落在标签栏上」。
   报的是**相对窗口左上角**的坐标 —— 后端取的时候再加上主窗口当时的屏幕位置，
   于是窗口被拖到副屏也不会失效（前端拿不到无边框窗口的移动事件）。
   标签栏高度会随样式变，所以不缓存，渲染完和窗口尺寸变化时各报一次
   （120ms 防抖：拉窗口时 resize 一帧能来十几次）。 */
let tabbarRectTimer = 0;
function reportTabbarRect() {
  if (IS_TEAROFF) return;
  clearTimeout(tabbarRectTimer);
  tabbarRectTimer = setTimeout(() => {
    const bar = document.querySelector('.tabbar');
    if (!bar) return;
    const r = bar.getBoundingClientRect();
    be.setMainTabbarRect(r.left, r.top, r.width, r.height)
      .catch(() => { /* 浏览器里调试没有后端，静默 */ });
  }, 120);
}

/* ---------------- 标签条溢出 ----------------
   标签开到十几个之后，标签条本身能横向滚动，但滚动条是隐藏的：用户既看不出
   「后面还有」，也没有可抓的东西。补三个入口，都很轻：
     1) 滚轮横滚（垂直滚轮直接当横向用，标签条没有纵向可滚的东西）
     2) 拖标签换位时贴着左右边自动滚（否则拖到看不见的地方就停住了）
     3) 右侧「全部标签」下拉，列一份带滚动条的清单，点一下就切过去 */
let tabOverflowRaf = 0;
function scheduleTabOverflow() {
  if (tabOverflowRaf) return;
  tabOverflowRaf = requestAnimationFrame(() => {
    tabOverflowRaf = 0;
    syncTabOverflow();
  });
}

function syncTabOverflow() {
  const strip = el.tabs;
  if (!strip) return;
  const over = strip.scrollWidth - strip.clientWidth > 1;
  const more = $('tabMore');
  if (more) more.classList.toggle('hidden', !over);
  /* 当前标签必须留在视野里：新建的排在最后，切换到的可能在第 20 个 ——
     不滚过去，界面上就是「点了没反应」 */
  const act = strip.querySelector('.tab.active');
  if (act) {
    const ar = act.getBoundingClientRect();
    const sr = strip.getBoundingClientRect();
    if (ar.left < sr.left) strip.scrollLeft -= sr.left - ar.left;
    else if (ar.right > sr.right) strip.scrollLeft += ar.right - sr.right;
  }
}

/** 「全部标签」清单：一条一个标签，当前那颗打勾，未保存的带点 */
function showTabList() {
  const btn = $('tabMore');
  const r = btn ? btn.getBoundingClientRect() : { left: 120, bottom: 60 };
  const cur = activeTab();
  const items = [{ head: tt('{a}（{b}）', { a: tt('全部标签'), b: tabs.length }) }];
  for (const t of tabs) {
    items.push({
      label: (cur && t.id === cur.id ? '✓ ' : '   ') + tabLabel(t) + (isDirty(t) ? ' ●' : ''),
      hint: t.path || t.name,
      action: () => activate(t.id),
    });
  }
  contextMenu(r.left, r.bottom + 2, items, { stayOnScroll: true });
}

/** 滚轮当横向滚动条用。deltaMode 为「行」时一格只有 3，要放大到看得动 */
function tabWheel(e) {
  const strip = el.tabs;
  if (!strip || strip.scrollWidth - strip.clientWidth <= 1) return;
  const unit = e.deltaMode === 1 ? 16 : 1;      // 1 = 按行
  const d = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
  if (!d) return;
  e.preventDefault();
  strip.scrollLeft += d * unit;
}

/** 拖标签换位时贴边自动滚：指针停在带子左右 28px 内就持续滚。
    要靠 rAF 自己循环 —— dragover 在指针不动时不会再来第二次 */
const tabEdge = { x: 0, raf: 0 };
function tabEdgeScroll(clientX) {
  tabEdge.x = clientX;
  if (tabEdge.raf) return;
  const step = () => {
    const strip = el.tabs;
    if (!strip) { tabEdge.raf = 0; return; }
    const sr = strip.getBoundingClientRect();
    const zone = 28;
    let v = 0;
    if (tabEdge.x < sr.left + zone) v = -Math.ceil((sr.left + zone - tabEdge.x) / 3);
    else if (tabEdge.x > sr.right - zone) v = Math.ceil((tabEdge.x - (sr.right - zone)) / 3);
    if (!v || strip.scrollWidth - strip.clientWidth <= 1) { tabEdge.raf = 0; return; }
    strip.scrollLeft += v;
    tabEdge.raf = requestAnimationFrame(step);
  };
  tabEdge.raf = requestAnimationFrame(step);
}
function stopTabEdgeScroll() {
  if (tabEdge.raf) cancelAnimationFrame(tabEdge.raf);
  tabEdge.raf = 0;
}

/** 把 fromId 这个标签挪到 toId 之前/之后（DOM 拖拽只改变顺序，不影响内容） */
function moveTab(fromId, toId, after) {
  const next = moveById(tabs, fromId, toId, after);
  if (next === tabs) return;
  tabs.splice(0, tabs.length, ...next);   // tabs 是导出的常量数组，只能原地改
  renderTabs();
}

async function revealInFolder(p) {
  try {
    const { revealItemInDir } = await import('../vendor/plugin-opener/dist-js/index.js');
    await revealItemInDir(p);
  } catch { toast(tt('无法打开文件位置')); }
}

/** 复制路径到系统剪贴板。与文件树行右键共用 clipboard.js —— WebView2 里
    navigator.clipboard.writeText 会抛 NotAllowedError，旧实现还无条件报「已复制」。 */
function copyPath(p) {
  if (!p) return;
  toast(writeClipboard(p) ? tt('路径已复制') : tt('无法复制路径'));
}

/* ---------------- 批量关闭 ----------------
   以前「关闭其他 / 关闭右侧」直接 removeTab：未保存的标签连问都不问就没了，
   比单个「关闭」还倒退一截。现在三个方向统一走 closeMany：整批只确认一次，
   保存用 saveAllQuiet（各标签自己的 t.content —— readEditor 读的是屏幕上那个
   活动标签，拿去写别的文件就是把 A 的正文灌进 B），没有路径、存不进去的
   脏标签写进草稿，和退出时「存成草稿，下次启动还能恢复」走同一条路。 */
async function closeMany(ids, keepId) {
  /* 钉住的标签不参与批量关闭 —— 在入口处滤掉，三个方向（其他/左/右）
     以及以后可能多出来的调用点都不必各自记得这件事。
     内置手册现在可以关（只读且不脏，批量关闭对它不会有保存询问）。 */
  const set = new Set(ids.filter((id) => {
    const t = tabs.find((x) => x.id === id);
    return t && !t.ding;
  }));
  if (!set.size) return;
  /* 速记永远算干净，但它是防抖写盘的：关之前先 flush，否则最后几个字会丢 */
  for (const t of tabs) if (set.has(t.id) && t.quickNote) await flushQuickNote(t);
  const dirty = tabs.filter((t) => set.has(t.id) && isDirty(t));
  if (dirty.length) {
    const names = dirty.map((t) => `<b>${t.name}</b>`).join('、');
    const r = await dialog({
      title: tt('还有未保存的内容'),
      body: tt('{n} 个标签有未保存的修改：{names}。', { n: dirty.length, names }),
      buttons: [
        { id: 'save', label: tt('全部保存并关闭'), primary: true, key: 'Y' },
        { id: 'discard', label: tt('不保存并关闭'), key: 'N' },
        { id: 'cancel', label: tt('取消'), key: 'Esc' },
      ],
    });
    if (r === 'cancel') return;
    if (r === 'save') {
      await saveAllQuiet(dirty);
      /* 保存完仍脏的＝没路径的 / 写失败的，别跟着 removeTab 一起消失。
         持久化到 draftStash：输入防抖、activate、beforeunload 每轮都会重调
         saveDraft()，只在参数里带一次会被下一轮覆盖。restoreDrafts 后清空。 */
      const stash = dirty.filter(isDirty).map((t) => ({
        path: t.path, name: t.name, content: t.content,
        encoding: t.encoding, bom: t.bom, eol: t.eol, mode: t.mode,
        scrollTop: t.scrollTop || 0, caret: t.caret ?? null, time: Date.now(),
      }));
      if (stash.length) LS.set('draftStash', [...LS.get('draftStash', []), ...stash].slice(-20));
    }
  }
  /* 活动标签若在待关名单里，必须先落账再 removeTab —— removeTab 会把 activeId
     换成下一个，那之后的 persistCurrentView 看到的是新标签 + 旧 DOM */
  if (activeTab() && set.has(activeTab().id)) persistCurrentView();
  /* ⛔ 遍历的是滤过的 set，不是传进来的 ids —— 用 ids 的话上面的过滤全白做，
     钉住的标签照样被 removeTab 摘掉（真机现象：钉住了，点「关闭左侧」它还是没了） */
  for (const id of set) removeTab(id);
  syncWatches();
  if (!tabs.length) { newTab(untitledName('md'), ''); return; }
  activate(keepId);
}

/* closeMany 会滤掉钉住的标签，这里也不必先剔 —— 但「有没有得关」的判断
   （右键菜单的禁用态）必须和它同一套口径，所以两处都按这条算。
   内置手册现在可关，跟普通标签走同一条口径。 */
const closableByBatch = (t) => !t.ding;
function closeOthers(id) {
  closeMany([...tabs].filter((t) => t.id !== id).map((t) => t.id), id);
}
function closeLeft(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  if (idx <= 0) return;
  closeMany([...tabs].slice(0, idx).map((t) => t.id), id);
}
function closeRight(id) {
  const idx = tabs.findIndex((t) => t.id === id);
  closeMany([...tabs].slice(idx + 1).map((t) => t.id), id);
}

/**
 * 一份文档落位在哪个模式。
 *
 * **空白文档恒用该类型的默认档**（Markdown 是所见即所得，其余是编辑模式），
 * 不看 `lastMode`。理由不是「好看」，是「预览打不了字」：
 *
 * 预览是只读的 —— 非 md 的「预览」更是把同一个编辑器直接锁住 —— 而新建完第一件事
 * 一定是打字。只要 `lastMode[kind]` 里躺着一个 `'preview'`，之后每次新建都掉进一个
 * 打不了字的视图，看起来就像「新建坏了」。用户报的「新建文件默认是预览」就是这条。
 *
 * ⛔ 别以为 `lastMode` 只会被手动切换写：换窗口接管标签时 `applySeed` 会把那扇窗里
 * 的模式记进去，所以它随时可能是 `'preview'`，且没人点过「预览」。
 *
 * 有内容的文档才回填 `lastMode` —— 「我上一次是这么看它的」对旧文件成立，打开旧文件
 * 沿用同一个视角是合理的；空文档根本没有「上次怎么看」可言。
 *
 * SVG 单独一条：它和 .py/.js 同属 code 族，用 `lastMode['code']` 会让「在别的代码
 * 文件里看过预览」把每个新开的 SVG 都直接盖成图片 —— 那种串味比记住模式更糟。
 * 所以 SVG 永远从源码进来，要预览按 Ctrl+3（或模式菜单）。
 */
function landingMode(name, content) {
  const kind = detectKind(name);
  const modes = modesFor(kind);
  if (isSvgName(name)) return 'edit';
  const remembered = content ? settings.lastMode[kind] : '';
  return modes.includes(remembered) ? remembered : modes[0];
}

export function newTab(name = tt('未命名.md'), content = '', path = null, opts = {}) {
  const t = createTab(name, content, path);
  t.mode = landingMode(name, content);
  Object.assign(t, opts);
  tabs.push(t);
  activate(t.id);
  syncWatches();
  focusNewTab(t);
  return t;
}

/**
 * 新标签一上台，就把焦点交给编辑区；空文档（新建出来的那种）还要把光标
 * 钉在第一个位置 —— 否则新建完直接打字是没反应的，得先点一下正文。
 *
 * 对话框关闭时焦点还留在已经 display:none 的弹层按钮上，浏览器不会自动
 * 把它转交给编辑区（ui.js 里那个 30ms 的初始焦点定时器也已随关窗作废）。
 *
 * 非空文档只给焦点、不重新摆光标：打开文件、恢复草稿、历史版本都可能带着
 * scrollTop / caret。实测新建流程里聚焦不会把 setMode 刚恢复的滚动位置拽走，
 * 硬把选区挪到第一块反而会把它拽回顶部。速记自己会在 newTab 之后调
 * focusQuickEnd() 落到末尾，不受这里影响。
 */
function focusNewTab(t) {
  if (!t || activeTab() !== t) return;
  /* 模态框还开着时别抢：它的 Enter / Esc 是绑在浮层上的 */
  const dlg = document.getElementById('dlgOverlay');
  if (dlg && !dlg.classList.contains('hidden')) return;
  if (t.mode === 'wysiwyg') {
    if (!t.content) {
      const first = wys.root.firstElementChild;   // 空文档解析出来就是一个空段落
      if (first) wys.focusBlock(first, false);
      else wys.root.focus();
    } else {
      wys.root.focus();
    }
  } else if (viewKindOf(t) === 'editor') {
    plain.focus();
  }
}

/* ---------------- 切走再回来，光标要还在 ----------------
   WebView2 在窗口失焦时把 DOM 焦点交还给 body，回来时**不会**自动还给它原来的
   元素：不做点什么的话，切去别的软件看一眼再回来，敲字就进了空气（用户报的
   「丢失本程序的光标」就是这个）。所以失焦时记一份光标位置，回来时只要焦点
   确实掉在空处就还回去。

   ⛔ 别无条件抢焦点：用户可能切回来就是为了继续在查找框、重命名框里打字。
   只有 activeElement 是 body / html（没人接住）时才动，对话框开着时一律不动。 */
let caretMemo = null;
/* 只有「窗口真的失过焦」才值得还焦点。不加这个标记的话，任何一次 focus 事件
   —— 页面内部把焦点挪到某个临时输入框、输入框用完被移除、焦点掉回 body ——
   都会顺手把光标抢回正文，用户点开的东西就自己失焦了。 */
let caretLostByBlur = false;

function rememberCaret() {
  caretLostByBlur = true;
  const t = activeTab();
  if (!t) { caretMemo = null; return; }
  const v = viewKindOf(t);
  caretMemo = {
    tabId: t.id,
    /* wys 的选区在 DOM Selection 里，切窗口后可能被清掉，所以自己存一份；
       CM6 的选择区在 state 里，失焦不会丢，记下来只是免得 focus() 之后被重排挤走 */
    wys: v === 'wys' ? wys.caretState() : null,
    cm: v === 'editor' ? plain.selection : null,
  };
}

function restoreEditorFocus() {
  if (!caretLostByBlur) return;      // 没失过焦就别抢
  caretLostByBlur = false;
  const t = activeTab();
  if (!t) return;
  const ae = document.activeElement;
  const idle = !ae || ae === document.body || ae === document.documentElement;
  if (!idle) return;
  const dlg = document.getElementById('dlgOverlay');
  if (dlg && !dlg.classList.contains('hidden')) return;
  const v = viewKindOf(t);
  const memo = caretMemo && caretMemo.tabId === t.id ? caretMemo : null;
  caretMemo = null;
  if (v === 'wys') {
    wys.root.focus();
    if (memo && memo.wys) wys.restoreCaret(memo.wys);
  } else if (v === 'editor') {
    plain.focus();
    if (memo && memo.cm) plain.setSelection(memo.cm.from, memo.cm.to);
  }
}

function activate(id) {
  persistCurrentView();
  setActive(id);
  const t = activeTab();
  renderTabs();
  if (!t) { clearView(); return; }
  /* 查看器标签（图片 / 压缩包 / 音视频…）不走编辑器的那套：模式、光标、大纲、
     查找在这里都没有意义。整块正文区交给 viewer，然后直接返回。 */
  if (t.viewer) { showViewer(t); tree.setActive(t.path); saveDraft(); return; }
  currentLang = (t.name.split('.').pop() || '').toLowerCase();
  const kind = detectKind(t.name);
  const allowed = modesFor(kind);
  let mode = t.mode;
  if (!mode || !allowed.includes(mode)) {
    /* SVG 不进 lastMode（见 newTab）：它的 kind 是 code，那个记忆是所有代码
       文件共用的，会让「看过一次图」变成「以后每个代码文件都开预览」 */
    const last = isSvgName(t.name) ? '' : settings.lastMode[kind];
    mode = allowed.includes(last) ? last : allowed[0];
  }
  setMode(mode, { fromActivate: true });
  tree.setActive(t.path);
  saveDraft();
  /* 这个标签在后台待着的时候被外部改过？现在它上台了，正是问的时候 */
  if (t.extChanged) setTimeout(() => checkExternalChange(t), 60);
}

function clearView() {
  renderedTabId = null;
  viewer.clear(el.viewerPane);
  el.viewerPane.classList.add('hidden');
  el.editWrap.classList.remove('hidden');
  plain.load('');
  wys.clearBlockSel();      // 编辑区被整批换掉，块选中态不该残留
  wys.clearSelMatchNow();   // 编辑区被清空，全局的高亮注册表不会自己消失
  el.wysiwyg.innerHTML = '';
  releaseSvgPreview(el.preview);
  el.preview.innerHTML = '<div class="diff-empty">' + tt('没有打开的文件') + '</div>';
  el.preview.__pvText = null;   // 容器被换掉了，预览的内容签名也要一起作废
  el.outlineList.innerHTML = '<div class="outline-empty">' + tt('新建或打开一个文件开始。') + '</div>';
  el.fmtBadge.textContent = '—';
}

/**
 * 查看器标签上台：正文区整个交给 viewer。
 *
 * setMode 平时做的收尾（模式标签、大纲、状态栏）在这里要自己做一遍 ——
 * 它每一行都假定「有个编辑器要装内容」，而这里根本没有。
 * 先显示再渲染：图片的「适应窗口」要量舞台尺寸，藏在 display:none 里量出来是 0。
 */
function showViewer(t) {
  renderedTabId = null;          // 编辑器里装的不是它，任何序列化路径都该让开
  el.editWrap.classList.add('hidden');
  el.viewerPane.classList.remove('hidden');
  el.previewPane.classList.add('hidden');
  el.mid.classList.add('hidden');
  el.editorPane.classList.remove('hidden');
  el.editorPane.style.flex = '1';
  if (!el.findbar.classList.contains('hidden')) closeFind();
  viewer.render(t, el.viewerPane);
  el.modeLabel.textContent = tt('查看');
  setIcon(el.modeIcon, 'eye');
  updateModeMenu('viewer', []);
  updateOutline();
  refreshStats();
  updateStatus();
}

/* 编辑器里现在**显示着**的是哪个标签的内容。
   有了它才敢把 DOM 序列化回 t.content：切标签时 activeTab() 已经换成新标签，
   而编辑器 DOM 还是旧的 —— 不核对身份就把旧 DOM 写进新标签，
   等于把上一篇的内容灌进刚切过去的那一篇（真机表现：关掉 A 之后 B 被写成了 A）。 */
let renderedTabId = null;

/* ---------------- 模式 / 布局 ---------------- */

/** 这一屏实际在显示什么形态：'wys' | 'editor' | 'preview' | 'none'
 *
 *  ⛔ 不能拿 `t.mode === 'preview'` 当「右侧预览 DOM 正显示着」用 —— 非 Markdown
 *  的预览是只读编辑器（见 setMode 里的 inlinePreview），它的行号、滚动、查找
 *  全在 CM6 那套里。凡是「按当前视图取内容 / 算位置 / 画高亮」的地方都要问它，
 *  自己判 mode 就会去空的预览容器里查标题、把滚动量记到错的容器上。 */
function viewKindOf(t = activeTab()) {
  if (!t) return 'none';
  if (t.viewer) return 'viewer';
  if (t.mode === 'wysiwyg') return 'wys';
  /* 右侧预览 DOM 正显示着的两种：md 的渲染版，和 SVG 的图片版。
     SVG 的预览里没有可读文字（只有一张 <img>），所以大纲 / 查找在这条路上
     自然取到空 —— 那正是期望：图里没有字可找。 */
  if (t.mode === 'preview' && (detectKind(t.name) === 'md' || isSvgName(t.name))) return 'preview';
  return 'editor';
}

function setMode(mode, opt = {}) {
  const t = activeTab();
  if (!t) return;
  /* 查看器标签没有模式可切：Ctrl+1/2/3、模式菜单、命令面板全汇到这里，
     一律忽略（按钮那边已经置灰，这里是兜底）。 */
  if (t.viewer) return;
  /* 从查看器回到文本文档：把正文区收回来，并把图片/视频的 src 撤掉，
     否则关掉查看器后大图还挂在 DOM 上占着解码后的内存 */
  if (!el.viewerPane.classList.contains('hidden')) {
    viewer.clear(el.viewerPane);
    el.viewerPane.classList.add('hidden');
  }
  el.editWrap.classList.remove('hidden');
  /* 内置手册是只读的：模式下拉里另外两项点了也切不过去，
     否则用户一进编辑模式就能改，改完又没处保存，只会变成一肚子疑问。
     ⛔ 别把 toast 关在「t.mode !== 'preview'」后面 —— 手册本来就是预览模式，
     那个条件恒假，于是点「编辑」既不切换也不提示，看起来就像按钮坏了。 */
  if (isBuiltin(t) && mode !== 'preview') {
    toast(tt('内置手册是只读的'));
    return;
  }
  /* 这两条要在改动 t.mode / renderedTabId 之前取：后面的「恢复光标与滚动」
     判的就是「编辑器里刚换了东西没有」 */
  const cameFromOtherTab = renderedTabId !== t.id;
  const prevView = viewKindOf(t);
  const kind = detectKind(t.name);
  const allowed = modesFor(kind);
  if (!allowed.includes(mode)) {
    const fallback = allowed.includes(settings.lastMode[kind]) ? settings.lastMode[kind] : allowed[0];
    toast(tt('{kind} 不支持「{mode}」，已切到「{fallback}」', { kind: kindLabel(kind), mode: modeMeta()[mode].label, fallback: modeMeta()[fallback].label }));
    mode = fallback;
  }
  /* 从所见即所得切走：先把挂起的输入落进 t.content（失焦触发的 flush 是异步的，
     下面的 plain.load 会抢在前面拿到旧内容）。只在真有未落账的编辑时才读 ——
     没编辑过就读，会把序列化的规范化写法（* → - 之类）写回去，无编辑也亮脏标记。 */
  if (renderedTabId === t.id && t.mode === 'wysiwyg' && mode !== 'wysiwyg') {
    if (wys.pending()) t.content = wys.toMarkdown();
    /* 落账完就把挂起标记清掉：DOM 即将换成别的视图，之后那次迟到的 blur
       不能再 flush 一遍 —— 那时 onChange 眼里的「当前标签」已经是别人了。 */
    wys.markCommitted();
  }
  /* 旧代码这里有一句「changedTab || (t.content = readEditor(t))」：手动切换时
     短路跳过，activate 时则在 t.mode 不合法、被回退成 allowed[0] 的那次真的
     去读 —— 而那一刻编辑器 DOM 还是上一个标签的，读回来就是把别人的文档写进
     这个标签。wys 切走时的同步已由上面的守卫完成（edit 模式的输入本来就走
     onEditorInput 实时同步），这句只是坏兜底，整句删掉。 */
  t.mode = mode;
  /* 只记忆用户手动切换的模式。激活标签时的自动落位不算「选择」——
     否则默认模式在第一次打开文件时就被写进 lastMode 变成粘滞值，
     以后改默认永远轮不到生效。
     ⛔ SVG 不记：它落在 code 族里，一条 'preview' 会把所有代码文件的默认
     模式一起改掉（下次开 .py 先给你看只读预览）。 */
  if (!opt.fromActivate && !isSvgName(t.name)) { settings.lastMode[kind] = mode; saveSettings(); }

  el.modeLabel.textContent = modeMeta()[mode].short || modeMeta()[mode].label;
  setIcon(el.modeIcon, modeMeta()[mode].icon);

  /* 双栏只对 Markdown 有意义：非 md 右侧那半只是同一份文字的第二个视图。
     留着它，「预览」就会独占整宽 —— 切个模式宽度翻倍，正是要避免的形态变化。 */
  const split = settings.layout === 'split' && kind === 'md';
  /* 非 Markdown 没有「渲染后」这回事：预览就是同一个编辑器锁住输入。
     以前这里不分类型，代码文件切预览会换成另一套 DOM（另一套行号样式、
     另一套滚动容器、查找还得按 DOM 文字重算），用户看到的是「显示形态变了」，
     而他要的只是「不能改」。所以非 md 的预览 = 编辑器的只读态：
     行号、折行、滚动、高亮、查找全都还是原来那套。

     SVG 是唯一的例外：它真有第二种形态（矢量图），预览就该把图渲染出来。
     仍然只有「编辑 / 预览」两个模式，不新增第三个 —— Ctrl+3、模式菜单、
     命令面板、设置里记住的偏好全都照旧复用。 */
  const svgPreview = mode === 'preview' && isSvgName(t.name);
  const inlinePreview = mode === 'preview' && kind !== 'md' && !svgPreview;
  const showEditor = mode !== 'preview' || inlinePreview;
  const showWys = mode === 'wysiwyg';
  const showPreview = !inlinePreview && (split || mode === 'preview');

  plain.setVisible(showEditor && !showWys);
  /* 只读标记必须在 load 之前定：load 会按 this.readOnly 重建 state */
  plain.setReadOnly(inlinePreview);
  el.wysiwyg.classList.toggle('hidden', !showWys);
  /* 预览模式下把整个编辑面板收掉：只藏里面那两个视图的话，
     这块 flex:1 的空壳还在，预览只占右半边，左半边一片空白。 */
  el.editorPane.classList.toggle('hidden', !showEditor);
  el.previewPane.classList.remove('hidden');
  el.previewPane.classList.toggle('hidden', !showPreview);
  el.mid.classList.toggle('hidden', !(showEditor && showPreview));
  el.editorPane.style.flex = '1';
  el.previewPane.style.flex = split ? '1' : '1';

  const docDir = t.path ? be.dirName(t.path) : '';
  if (showWys) {
    wys.setDocDir(docDir); renderWys(t.content);
  }
  else if (showEditor) {
    /* 同一个标签、同一份内容就不重建编辑器：只读预览和编辑是同一个视图，
       唯一的差别是能不能打字。load() 会 setState，CM6 随后按锚点重新量一遍
       再写 scrollTop —— 实测只按一下「预览」，滚动量从 1173 跳到 1445。
       换了标签或内容真的变了才需要重装。 */
    if (cameFromOtherTab || prevView !== 'editor' || plain.value !== t.content) {
      plain.load(t.content, currentLang);
    }
    /* 视图高亮跟着标签走：load() 会重建 state、把它清空，这里按标签重放，
       也不会把 A 的高亮带到 B。 */
    plain.setViewMarks(t.viewMarks || []);
  }
  /* 从这一行起，编辑器里装的就是 t 的内容了。之前它是上一个标签的 */
  renderedTabId = t.id;
  if (showPreview) {
    if (svgPreview) paintSvgPreview(t, el.preview);
    else renderPreview(kind, t.content, currentLang, el.preview, docDir);
  } else dropPreviewDom();

  /* 快捷预览 / 回到源码：编辑与预览各一颗，位置相同（右上角）。
     只有「这个类型真的有另一种形态」才给，而现在**只剩 SVG** —— 它本质是文本，
     一边源码一边渲染图，是真两份东西。其余一律不给（2026-12-11 用户口径）：
     · 所见即所得本身就是预览效果，md 用右上角那个模式下拉切就够，不必再给一颗；
     · .json / .py / .txt 的「预览」只是同一个 CM6 换成只读（本函数上面那句
       「唯一的差别是能不能打字」说的就是它），零信息量，还浮在正文右上角挡住
       内容与点击；
     · 内置手册只读、查看器（图片 / 压缩包）不是编辑器。
     ⛔ 别再拿 `allowed.includes('preview')` 当判据 —— 那句对一切非 md 文本都成立，
     正是「非图片文件也有预览按钮」的来源。图片走查看器，本来就没有这对按钮。 */
  const canPeek = !isBuiltin(t) && !t.viewer && isSvgName(t.name);
  el.quickPreview.classList.toggle('hidden', !(canPeek && showEditor && !showWys));
  el.previewBack.classList.toggle('hidden', !(canPeek && showPreview));

  updateModeMenu(kind, allowed);
  updateOutline();
  refreshStats();
  updateStatus();   // 切换文件/模式后格式徽标、行列数、草稿状态都要跟着变
  /* 查找结果绑在「当前视图的 DOM」上：换模式就换了 DOM，旧匹配的偏移全部作废
     （预览走的也是 DOM 分支）。不重算的话，切模式后高亮要么落在空的、要么不出现 */
  if (!el.findbar.classList.contains('hidden')) {
    /* 「选区内」只对源码编辑有意义：DOM 模式按看得见的文字算，源码偏移套不上 */
    if (viewKindOf(t) !== 'editor') { $('findScope').disabled = true; $('findScope').checked = false; }
    runFind();
  }
  if (showPreview) el.preview.scrollTop = t.previewScroll || 0;
  /* 切回这个标签时把光标和滚动放回原处。
     `fromActivate` 不能当判据：工具栏、Ctrl+2、右键菜单全都带着它，于是每次
     手动换模式都会拿标签里那个旧 scrollTop 覆盖编辑器刚保住的位置。非 md 的
     「预览」和编辑是同一个滚动容器，一覆盖就成了「切预览跳回顶部」。
     真正的判据是「编辑器里装的刚被换掉」：换了标签，或者刚才显示的不是编辑器。 */
  if ((cameFromOtherTab || prevView !== 'editor') && showEditor && !showWys && t.caret != null) {
    const pos = Math.min(t.caret, plain.value.length);
    plain.setSelection(pos);
    plain.scrollTop = t.scrollTop || 0;
  } else if ((cameFromOtherTab || prevView !== 'wys') && showWys && t.scrollTop) {
    el.wysiwyg.scrollTop = t.scrollTop;
  }
  // 手柄只属于所见即所得：切到编辑/预览就收起来
  if (mode === 'wysiwyg') { anchorBlock = null; refreshHandle(); }
  else { closeBlockMenu(); hideHandle(); wys.hideImgBox(); }
  syncPropBar();
}

/* 预览不在屏幕上时把它那份 DOM 丢掉。display:none 只是不画，节点还在 ——
   一篇 900 行的文档在所见即所得模式下等于把正文在内存里放了两份
   （实测多出 6000+ 节点）。切回预览时 setMode 会重新渲染，代价约 100ms。 */
function dropPreviewDom() {
  if (!el.preview) return;
  /* SVG 预览挂着一张 Blob，先撤再清 DOM。放在 childElementCount 判断之前：
     空容器也可能是「刚渲染失败的 SVG」，那也有一张待撤销的 Blob。 */
  releaseSvgPreview(el.preview);
  if (!el.preview.childElementCount) return;
  el.preview.innerHTML = '';
  el.preview.__pvText = null;
  el.preview.__pvKind = null;
  el.preview.__pvLang = null;
  el.preview.__pvDir = null;
}

function updateModeMenu(kind, allowed) {
  const t = activeTab();
  const ro = isBuiltin(t);   // 内置手册只读：只有「预览」能点
  /* SVG 的预览是真渲染出来的图，菜单项上直接写明白 —— 否则「预览」在这一族
     里平时都是「只读源码」，用户没法从字面看出这里会变成一张图 */
  const svg = !!t && !t.viewer && isSvgName(t.name);
  el.modeMenu.querySelectorAll('button[data-mode]').forEach((b) => {
    const m = b.dataset.mode;
    b.classList.toggle('checked', !!t && t.mode === m);
    b.classList.toggle('disabled', ro ? m !== 'preview' : !allowed.includes(m));
    /* data-ro 让点击提示说「只读」，而不是「文件类型不支持该模式」 */
    if (ro && m !== 'preview') b.dataset.ro = '1';
    else delete b.dataset.ro;
    b.title = (ro && m !== 'preview') ? tt('内置手册是只读的')
      : (svg && m === 'preview' ? tt('把这份 SVG 渲染成图片') : '');
  });
}

function setLayout(layout) {
  settings.layout = layout;
  saveSettings();
  const t = activeTab();
  if (t) setMode(t.mode, { fromActivate: true });
}

/* ---------------- 专注模式 ----------------
   标题栏必须留着：窗口是无边框的，连标题栏都没了就没法拖、没法最小化关闭，
   等于把用户关在自己写的文档里。所以只收敛标签行、侧栏、状态栏和菜单，
   标题栏退成半透明 —— 视觉上几乎只剩正文，鼠标移到顶上又都能用。 */
function applyZen() {
  document.body.dataset.zen = settings.zen ? '1' : '';
  if (settings.zen) refreshTitle();
}

/** 切一次专注模式；返回切换后的状态 */
function toggleZen(force) {
  settings.zen = force === undefined ? !settings.zen : !!force;
  saveSettings();
  applyZen();
  // 侧栏一藏，编辑容器的宽度就变了，大纲和当前光标要重新对一次
  if (!settings.zen) { updateOutline(); scheduleOutlineSync(); }
  toast(settings.zen ? tt('专注模式：Esc 退出') : tt('已退出专注模式'));
  return settings.zen;
}

/* ---------------- 预览 ---------------- */
/** 画 SVG 预览。回到源码的按钮在预览面板层（#previewBack，setMode 管显隐），
 *  图滚多远都固定在右上角 —— 不再由这个函数画，也就不会出现
 *  「某条重载路径忘了传回调、按钮凭空消失」那类缺陷。
 *  ⛔ 三处（setMode / schedulePreview / 下面这个函数）仍必须走同一个渲染入口。 */
function paintSvgPreview(t, target) {
  renderSvgPreview(t.content, target);
}

let previewTimer = 0;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    const t = activeTab();
    if (!t || el.previewPane.classList.contains('hidden')) return;
    const scroll = el.preview.scrollTop;
    /* SVG 的预览是渲染出来的图，不走 renderPreview 的「按类型排版」那一套。
       外部改动重载（setContent）在预览模式下也会走到这里 —— 不分流就会把
       图片面当场换成一份带行号的只读源码，看着像「刚存一下就退回去了」。 */
    if (isSvgName(t.name)) paintSvgPreview(t, el.preview);
    else renderPreview(detectKind(t.name), t.content, currentLang, el.preview, t.path ? be.dirName(t.path) : '');
    el.preview.scrollTop = scroll;
  }, 120);
}

/* 上一次画出来的大纲长什么样。签名里带上行号：标题文字没变、位置变了，
   点进去也得跳到新行，所以不能只比文字。 */
let outlineSig = '';
/* 大纲视图属于哪个标签。列表是窗口化的：换文档时滚动位置与窗口游标必须一起
   归零，否则会拿上一份文档的 scrollTop 去算新文档的可见区间（见 updateOutline）。 */
let outlineTabId = null;
/* 与 outlineItems 一一对应的按钮节点，外加「当前亮着的那一项」。
   每次同步只动这两个节点 —— 不要遍历整个列表：四万项的大纲里逐一
   classList.toggle 等于每 70ms 制造几万次样式失效（实测把滚动帧时间
   从 17ms 顶到 178ms，视口渲染本身没问题，全被这一步拖垮）。 */
let outlineNodes = [];
let outlineActive = -1;
/* 大纲列表也窗口化：万级标题时，把三万个按钮都塞进侧栏，主文档每重排一次
   就要连带它们算一遍（实测 33k 项：滚动 17ms → 72ms）。这里只铺视口附近
   那一段，上下用 padding 占位，滚动条位置与点击跳转都不变。 */
const OUTLINE_ROW = 28;          // 行高，与 .outline-item 的 CSS 高度一致
const OUTLINE_OVER = 12;         // 上下各多铺几行，滚动时不闪白
let outlineStart = 0;
let outlineEnd = 0;
let outlineScrollRaf = 0;
let outlineScrollBound = false;
/* 侧栏可视高度单独缓存：clientHeight 把我们自己设的上下 padding 也算在内，
   而且首帧布局没稳定时它等于「内容高度」（几十万像素）—— 拿它算窗口会一次
   把整张表都铺出来，铺出来又把盒子撑高，自我锁定成非窗口态。 */
let outlineViewH = 0;
let outlineFitTries = 0;
/* 侧栏盒子的观察者：高度一变就作废上面的缓存（见 updateOutline 里的说明） */
let outlineRO = null;

/** 大纲为空时说明「为什么没有」：光说「没有可提取的结构」，用户会以为是 bug。
    每种格式能生成大纲的依据不一样，各说各的。
    必须写成函数 —— 里面的 tt() 要等语言确定后才取词（顶层常量会在切语言后卡在旧语言）。 */
const outlineEmptyHint = () => ({
  md: tt('用 # 定义标题后，这里会出现大纲。'),
  txt: tt('未发现章节标记（# 标题、编号或 ===）。'),
  data: tt('表格文本一行一条记录，不提取大纲。'),
  code: tt('未找到函数或类定义。'),
  json: tt('当前文件没有可提取的结构。'),
});

function updateOutline() {
  const t = activeTab();
  if (!t) return;
  const show = settings.outlineVisible;
  el.outlinePane.classList.toggle('hidden', !show);
  el.outlineSplitter.classList.toggle('hidden', !show);
  if (!show) return;
  /* 换文档 = 换一份数据：先归零滚动位置、窗口游标与签名，再重铺。
     少了这一步，renderOutlineWindow 会拿上一份文档的 scrollTop（几万像素）
     去算新文档的可见区间，start 落到 end 之后，new Array(负数) 当场抛异常、
     DOM 原封不动 —— 用户看到的是「切了文件大纲还是旧的，滚回顶部才刷新」。
     同一文档内编辑导致的结构变化不能归零：用户正滚在中间看大纲，标题增删
     不该把他拽回顶部。区分依据是标签 id，不是大纲签名。 */
  if (outlineTabId !== t.id) {
    outlineTabId = t.id;
    el.outlineList.scrollTop = 0;
    outlineStart = outlineEnd = 0;
    outlineNodes = [];
    outlineActive = -1;
    outlineSig = '';
  }
  const kind = detectKind(t.name);
  const items = extractOutline(kind, t.content);
  outlineItems = items;
  if (!items.length) {
    outlineSig = '';
    outlineNodes = [];
    outlineActive = -1;
    /* 查看器里的文件（图片 / 压缩包 / 二进制）根本没「章节」这回事，
       别拿 txt 那句「未发现章节标记」去解释一张 png */
    const hint = t.viewer ? tt('这个文件没有大纲。')
      : (outlineEmptyHint()[kind] || tt('当前文件没有可提取的结构。'));
    el.outlineList.innerHTML = '<div class="outline-empty">' + hint + '</div>';
    return;
  }
  /* 结构没变就别重建 DOM：改正文时标题几乎不动，而重建 600 个按钮
     比跑一次正则贵得多。高亮的跟随由 scheduleOutlineSync 单独负责。 */
  const sig = items.map((it) => `${it.level}:${it.line}:${it.text}`).join('\n');
  if (sig === outlineSig && outlineItems.length) return;
  outlineSig = sig;
  outlineActive = -1;
  if (!outlineScrollBound) {
    outlineScrollBound = true;
    el.outlineList.addEventListener('scroll', () => {
      if (outlineScrollRaf) return;
      outlineScrollRaf = requestAnimationFrame(() => {
        outlineScrollRaf = 0;
        renderOutlineWindow(false);
      });
    }, { passive: true });
    /* 侧栏的高度不只随窗口变：开 / 关终端、拖终端上边缘、折叠侧栏，都会改它，
       而 window.resize 一次都不发。缓存着旧的 outlineViewH 继续算窗口，铺出来的
       那一段就会短于真实视口 —— 底部一片空白，而且往下滚也补不上（每次滚动仍
       按旧高度重算）。用户报的「终端打开后大纲底部空白 / 滚不到底」就是它。
       观察列表自己的盒子：高度真的变了才作废缓存并重铺。
       ⛔ 别用 contentRect：那份不含 padding，和 clientHeight 差 16px，
          一路差下去底部的 pad 总会多铺或少铺一行。 */
    if (typeof ResizeObserver === 'function') {
      outlineRO = new ResizeObserver(() => {
        const h = el.outlineList.clientHeight;
        /* 40 ~ 4000 与第一次测量的口径一致：隐藏 / 还没布局时是 0，
           不能拿它当视口，否则窗口一缩小就把缓存改成 0、再也没人重算 */
        if (h < 40 || h > 4000) return;
        if (Math.abs(h - outlineViewH) < 2) return;
        outlineViewH = h;
        outlineFitTries = 0;
        renderOutlineWindow(true);
      });
      outlineRO.observe(el.outlineList);
    } else {
      window.addEventListener('resize', () => {
        outlineViewH = 0;
        outlineFitTries = 0;
        renderOutlineWindow(true);
      });
    }
  }
  renderOutlineWindow(true);
  scheduleOutlineSync();     // 重建后立刻把「当前章节」点亮，不要等下一次滚动
}

/** 按侧栏的滚动位置铺出可见的那一段（force=true 表示内容刚换，必须重建） */
function renderOutlineWindow(force) {
  const list = el.outlineList;
  const n = outlineItems.length;
  if (!n) {
    /* 空态的那句话是 updateOutline 写的，这里一个节点都不许动。
       曾经这里写的是 replaceChildren()：切标签时列表内容一变短，浏览器把
       scrollTop 从 498 夹回 0，顺手触发一次 scroll，那个 rAF 正好走进来，
       把刚写好的「未发现章节标记」当场抹掉 —— 面板剩一块空白，用户分不清
       是「这个文件没有结构」还是大纲坏了。既然 outlineItems 只有 updateOutline
       能改，它为空时 DOM 一定已经是空态，这里只负责把窗口化游标归零。 */
    outlineNodes = [];
    outlineStart = outlineEnd = 0;
    return;
  }
  if (!outlineViewH) {
    const cand = list.clientHeight;
    /* 40 ~ 4000：小于 40 说明还没布局（或侧栏被折叠），大于 4000 说明量到的
       是内容高度 —— 两种都不算数，留给下一帧重试 */
    if (cand > 40 && cand < 4000) outlineViewH = cand;
  }
  if (!outlineViewH && outlineFitTries < 3) {
    outlineFitTries++;
    requestAnimationFrame(() => { if (!outlineViewH) renderOutlineWindow(true); });
  }
  const h = outlineViewH || 600;
  /* 数据变短（换文档 / 一次删掉大量标题）时，旧 scrollTop 会指向不存在的行。
     先夹回合法范围，再算窗口；start/end 都按 n 收口且保证 end >= start，
     new Array(end - start) 就永远不会拿到负数、也不会铺出一段空窗口。 */
  const maxTop = Math.max(0, n * OUTLINE_ROW - h);
  if (list.scrollTop > maxTop) list.scrollTop = maxTop;
  const start = Math.max(0, Math.min(n, Math.floor(list.scrollTop / OUTLINE_ROW) - OUTLINE_OVER));
  const end = Math.min(n, Math.max(start, Math.ceil((list.scrollTop + h) / OUTLINE_ROW) + OUTLINE_OVER));
  if (!force && start === outlineStart && end === outlineEnd) return;
  outlineStart = start;
  outlineEnd = end;
  const frag = document.createDocumentFragment();
  const nodes = new Array(end - start);
  for (let i = start; i < end; i++) {
    const it = outlineItems[i];
    const b = document.createElement('button');
    b.className = `outline-item h${Math.min(6, it.level)}`;
    b.textContent = it.text;
    b.title = it.text;
    b.onclick = () => gotoLine(it.line, i);
    if (i === outlineActive) b.classList.add('active');
    nodes[i - start] = b;
    frag.appendChild(b);
  }
  outlineNodes = nodes;
  /* 未铺出来的部分用两个空 div 顶出高度（滚动条长度与位置都对得上真实条目数）。
     用 padding 顶不行：padding 算进 clientHeight，而且首帧布局未稳定时会把
     列表盒子自己撑到几十万像素高 —— 子元素不会。 */
  const top = document.createElement('div');
  top.className = 'outline-pad';
  top.style.height = start * OUTLINE_ROW + 'px';
  const bottom = document.createElement('div');
  bottom.className = 'outline-pad';
  bottom.style.height = (n - end) * OUTLINE_ROW + 'px';
  const all = document.createDocumentFragment();
  all.appendChild(top);
  all.appendChild(frag);
  all.appendChild(bottom);
  /* replaceChildren 先把子节点全摘掉，容器高度瞬间归零，浏览器顺手把 scrollTop
     夹到 0 —— 再把内容插回来也不会自己复原。不保这一手，列表只要重铺一次
     （跟随高亮、切标签、标题增减）用户刚滚到的位置就跳回顶部；跟随高亮时
     表现为「索引算到了第 30 节，却永远亮在第一屏」。 */
  const keepTop = list.scrollTop;
  list.replaceChildren(all);
  if (keepTop && list.scrollTop !== keepTop) list.scrollTop = keepTop;
}

/** 当前章节高亮：只动「旧 → 新」两个节点，且只在它们被铺出来时动手 */
function paintOutlineActive(cur) {
  const n = outlineItems.length;
  if (cur >= n) cur = n - 1;
  if (cur === outlineActive) return;
  const prev = outlineActive;
  outlineActive = cur;
  const at = (i) => (i >= outlineStart && i < outlineEnd ? outlineNodes[i - outlineStart] : null);
  const oldNode = at(prev);
  if (oldNode) oldNode.classList.remove('active');
  /* 当前项落在已铺窗口之外：先把大纲列表滚过去，再点亮。
     窗口化之后，长文档在矮窗口里只铺得下二十来行，滚到后面章节时这一项
     根本不在 DOM 里 —— 只「加类」等于给 null 加类，用户看到的是整个大纲
     没有任何高亮，跟随直接失效。落点取视口 1/4 处，上方留出前文，
     与编辑区那条基准线的观感一致。 */
  if (cur >= 0 && !at(cur)) {
    const list = el.outlineList;
    const h = outlineViewH || list.clientHeight || 600;
    list.scrollTop = Math.max(0, cur * OUTLINE_ROW - h * 0.25);
    renderOutlineWindow(true);
  }
  const newNode = at(cur);
  if (newNode) newNode.classList.add('active');
}

/* ---------------- 大纲跟随滚动 ---------------- */
/* 三种模式的滚动容器各不相同（CM6 自己一个、所见即所得一个、预览一个），
   但判断逻辑一样：找到「最后一个顶部越过基准线的标题」。
   用标题相对容器顶部的距离，而不是自己累加行高——折行的行高算不准。 */
let outlineItems = [];
let outlineTick = 0;

function scheduleOutlineSync() {
  clearTimeout(outlineTick);
  outlineTick = setTimeout(syncOutline, 70);
}

function syncOutline() {
  const t = activeTab();
  if (!t || !settings.outlineVisible) return;
  if (!outlineItems.length) return;

  let cur = -1;
  const view = viewKindOf(t);
  if (view === 'wys' && wys.virtual) {
    /* 视口模式：DOM 里只有窗口那一小段，标题数量对不上。
       高亮改由块模型按滚动位置算（等价于原来的「标题顶 ≤ 基准线」二分）。 */
    cur = atScrollEnd(el.wysiwyg.scrollTop, el.wysiwyg.scrollHeight, el.wysiwyg.clientHeight)
      ? outlineItems.length - 1
      : wys.headingIndexAt();
  } else if (view === 'wys' || view === 'preview') {
    const box = view === 'wys' ? el.wysiwyg : el.preview;
    const heads = box.querySelectorAll(view === 'wys' ? '.w-h' : 'h1,h2,h3,h4,h5,h6');
    if (atScrollEnd(box.scrollTop, box.scrollHeight, box.clientHeight)) {
      cur = heads.length - 1;      // 到底了：最后一个标题就是当前章节
    } else {
      /* +1px 抵消 scrollBy 的取整误差：点击跳转把标题顶落到基准线上，但 scrollTop
         取整后标题可能停在基准线下方零点几像素（实测落点 96.4 vs 基准 96），严格
         `<=` 会判成上一节（点第 15 节亮第 14 节）。高亮判定必须和点击跳转同口径。 */
      const top = box.getBoundingClientRect().top + outlineBaseline(box) + 1;
      /* 标题在文档里自上而下排列，顶部坐标单调递增，可以二分。
         以前是 forEach 逐个量 —— 600 个标题就是 600 次布局查询，滚动时每 70ms 一轮。 */
      let lo = 0, hi = heads.length - 1, found = -1;
      while (lo <= hi) {
        const mid = (lo + hi) >> 1;
        if (heads[mid].getBoundingClientRect().top <= top) { found = mid; lo = mid + 1; }
        else hi = mid - 1;
      }
      cur = found;
    }
  } else {
    // lineAtViewportY 收窗口坐标：基准线要加上编辑器在窗口里的偏移
    const baseY = plain.rectTop + outlineBaseline(el.editor);
    const line = atScrollEnd(plain.scrollTop, plain.scrollHeight, el.editor.clientHeight)
      ? Infinity
      : plain.lineAtViewportY(baseY) - 1;   // 0 起
    /* 大纲里的行号自上而下单调递增，二分找最后一个 ≤ line 的项 */
    let lo = 0, hi = outlineItems.length - 1, found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (outlineItems[mid].line <= line) { found = mid; lo = mid + 1; }
      else hi = mid - 1;
    }
    cur = found;
  }
  paintOutlineActive(cur);
}

/** 大纲高亮的基准线：容器顶往下 96px（矮窗口取 30% 高）。点击跳转必须落在这条线上，高亮才对得上 */
function outlineBaseline(box) { return Math.min(96, box.clientHeight * 0.3); }

/** 滚到（几乎）底时高亮让给最后一个标题，否则文末标题够不到基准线、点了也不亮 */
function atScrollEnd(scrollTop, scrollHeight, clientHeight) {
  return scrollHeight > clientHeight + 4 && scrollHeight - scrollTop - clientHeight < 2;
}

function gotoLine(line, idx = null) {
  const t = activeTab();
  if (!t) return;
  // 大纲点击走「标题顶贴基准线」，和高亮判定共用 outlineBaseline，点谁谁亮
  const view = viewKindOf(t);
  if (view === 'wys' && idx != null) {
    if (wys.virtual) { wys.scrollToHeadingIndex(idx); return; }   // 窗口外的标题也得能跳
    const h = el.wysiwyg.querySelectorAll('.w-h')[idx];
    if (h) { scrollBoxToHeading(el.wysiwyg, h); return; }
  }
  if (view === 'preview' && idx != null) {
    const h = el.preview.querySelectorAll('h1,h2,h3,h4,h5,h6')[idx];
    if (h) { scrollBoxToHeading(el.preview, h); return; }
  }
  if (view === 'wys') {          // 兜底：按行号数块（搜索结果跳转等无序号入口）
    if (wys.virtual) { wys.scrollToLine(line); return; }
    let acc = 0;
    for (const blk of el.wysiwyg.children) {
      if (acc >= line) { blk.scrollIntoView({ block: 'center', behavior: 'smooth' }); return; }
      acc += blk.dataset.type === 'code' ? (blk.textContent.split('\n').length + 1) : 1;
    }
    return;
  }
  const lines = t.content.split('\n');
  let off = 0;
  for (let i = 0; i < line && i < lines.length; i++) off += lines[i].length + 1;
  plain.revealOffset(off, off + (lines[line] || '').length,
    { atTop: idx != null, yMargin: outlineBaseline(el.editor) });
  updateStatus();
}

/** 把容器里某个标题滚到基准线（容器顶往下 outlineBaseline 处），带动高亮跟随 */
function scrollBoxToHeading(box, h) {
  const delta = h.getBoundingClientRect().top - box.getBoundingClientRect().top - outlineBaseline(box);
  box.scrollBy({ top: delta, behavior: 'smooth' });
}

/* ---------------- 侧栏：大纲 / 文件 ---------------- */
const tree = new FileTree({
  body: el.ftBody,
  be,
  toast,
  onOpen: (p, line) => openPathAt(p, line),
  menu: contextMenu,
  ask: askText,
  confirm: (title, html) => confirmBox(title, html, tt('删除'), tt('取消')),
  onReveal: (p) => revealInFolder(p),
  /* 文件树右键「在此处打开终端」：目录就是它自己，文件取所在目录（filetree 算好传进来）。
     走 openTerm 而不是 toggleTerm —— 用户点的是「在这里开一个」，不是「开关面板」 */
  onTerm: (dir) => openTerm({ cwd: dir }).catch((e) => toast(errText(e))),
  /* 「添加文件夹」在三个地方出现（侧栏头、树里空白处右键、空状态那个按钮），
     都汇到这一个入口 —— 每个地方各写一遍取目录的流程，早晚会长歪 */
  onAddFolder: () => addFolder(),
  /* 树只负责视图，存盘交给这里 */
  onRootsChanged: (roots) => {
    settings.folders = roots.slice();
    saveSettings();
  },
  /* 展开状态也交给外面存：程序重开时按它恢复（2026-12-20）。树是懒加载的，
     只记路径不记内容，恢复时该读哪一层读哪一层 */
  onExpandedChanged: (paths) => {
    settings.treeExpanded = paths.slice();
    saveSettings();
  },
  /* 树里选中两个文件右键「比较」：左边是被右键的那个 */
  onCompare: (l, r) => be.openCompareWindow(l, r).catch((e) => toast(tt('打不开对比窗口：') + e)),
  /* 右键「历史版本」按被右键的那个路径列快照；那个文件可能没打开，
     不能偷懒复用只认 activeTab 的入口 */
  onHistory: (p, name) => showHistoryForPath(p, name),
  /* 改名 / 移动要带着已打开的标签一起走，否则标签还指着旧路径，
     下次保存就凭空造出一个同名文件（删除的情况则是把内容写回已删位置）。
     `isDir` 为真时按前缀整段搬 —— 拖走一个目录，里面开着的文件全跟着换位置。 */
  onRenamed: (oldPath, newPath, isDir) => {
    const pre = String(oldPath).replace(/[\\/]+$/, '');
    const hit = (p) => p === oldPath
      || (isDir && (p.startsWith(pre + '\\') || p.startsWith(pre + '/')));
    const moved = tabs.filter((t) => t.path && hit(t.path));
    if (!moved.length) return;
    for (const t of moved) {
      t.path = newPath + t.path.slice(oldPath.length);
      t.name = be.baseName(t.path);
      t.mtime = null;
      t.extChanged = false;
    }
    const cur = activeTab();
    if (cur && cur.path) currentLang = (cur.name.split('.').pop() || '').toLowerCase();
    renderTabs();
    refreshTitle();
    syncWatches();
  },
  onDeleted: (p) => {
    const t = tabs.find((x) => x.path === p);
    if (!t) return;
    /* 文件没了，内容还留在标签里：断掉磁盘关系，别让人一保存又把它写回来 */
    t.path = null;
    t.mtime = null;
    t.extChanged = false;
    if (!t.name.includes(tt('（已删除）'))) t.name += tt('（已删除）');
    renderTabs();
    refreshTitle();
    syncWatches();
    toast(tt('文件已删除，标签内容保留，可另存为新文件'));
  },
});

/** 单行文本输入框。dialog 的 body 支持塞 DOM，和「跳转到行」走同一套 */
function askText(title, label, value, okLabel = tt('确定')) {
  const box = document.createElement('div');
  box.innerHTML = `<div class="dlg-text"></div><input class="dlg-input" id="askInput">`;
  box.querySelector('.dlg-text').textContent = label;
  const input = box.querySelector('#askInput');
  input.value = value || '';
  const p = dialog({
    title,
    body: box,
    buttons: [{ id: 'ok', label: okLabel, primary: true }, { id: 'cancel', label: tt('取消') }],
  }).then((r) => (r === 'ok' ? input.value.trim() : null));
  setTimeout(() => { input.focus(); input.select(); }, 40);
  return p;
}

/** 侧栏两个页面互斥显示；记住上次用的是哪个 */
/**
 * 把侧栏叫出来并切到某一页。
 *
 * 「打开一个文件目录」「定位当前文件」「点标签搜库」都要这一套：侧栏可能被
 * 设成隐藏（视图 → 侧栏），先让它出现，再切页，最后才谈展开定位 —— 反过来的话
 * 作用在一个 display:none 的容器上，scrollIntoView 等于没滚。
 */
function revealSidebar(which = 'files') {
  if (!settings.outlineVisible) {
    settings.outlineVisible = true;
    saveSettings();
    updateOutline();
  }
  setSide(which);
}

function setSide(side) {
  const s = side === 'files' ? 'files' : 'outline';
  settings.side = s;
  saveSettings();
  el.sideTabs.forEach((b) => b.classList.toggle('active', b.dataset.side === s));
  el.sideOutline.classList.toggle('hidden', s === 'files');
  el.sideFiles.classList.toggle('hidden', s !== 'files');
  /* 侧栏头那两颗只属于文件页的按钮（添加文件夹 / 定位）靠这个属性显隐 ——
     大纲页留着它们，就是两个点了没反应的按钮 */
  el.outlinePane.dataset.side = s;
}

/**
 * 侧栏的刷新按钮：把界面重新对齐到磁盘上的真相。
 *
 * 两件事，都是「用户已经知道外面变了，别再自作聪明」：
 *   · 文件页在前台 → 重扫当前文件夹。别的程序刚建的文件、改名、删除立刻出现；
 *     搜索状态下按当前查询重搜一遍，而不是把结果换成树（人还在看命中列表）。
 *   · 当前标签有路径 → 从磁盘重读。和「外部改动」那条自动检查不同：
 *     这里是用户主动要求，**不比对 mtime**（比对只会得出「没变」，
 *     可用户明明点了刷新——比如文件系统时间戳精度不够的那种改动）。
 *     有未保存改动时先问一句，重读会把这些改动丢掉。
 *
 * 预览模式下重读同样走 reloadTab → setContent，渲染视图跟着刷新。
 */
async function refreshFromDisk() {
  const filesFront = !el.sideFiles.classList.contains('hidden');
  if (filesFront) {
    const q = el.ftQuery.value.trim();
    if (q) await tree.search(q);
    else await tree.render();
  }
  const t = activeTab();
  if (!t || !t.path) return;
  if (isDirty(t)) {
    const go = await confirmBox(
      tt('重新载入'), tt('当前有未保存的修改，重新载入会丢弃它们。继续？'),
      tt('重新载入'), tt('保留我的')
    );
    if (!go) return;
  }
  try {
    const m = await be.fileMtime(t.path);
    await reloadTab(t, m);
    toast(tt('已重新载入'));
  } catch (e) {
    toast(tt('重新载入失败：') + e);
  }
}

/* ------------------------------------------------------------
   属性区与标签
   ------------------------------------------------------------ */

/**
 * 属性条：只在所见即所得下出现。
 *
 * 源码模式下 YAML 就在正文里，再显示一条是同一份东西给两遍；预览模式由
 * preview.js 渲染成正文顶部的卡片（随内容滚动，导出 PDF / HTML 也带着）。
 * 这里只管编辑态那一根。按 yaml 文本做签名缓存 —— 打字时 updateStatus 会
 * 反复调它，重新解析一遍 YAML 没必要。
 */
function syncPropBar() {
  const bar = el.propBar;
  const t = activeTab();
  if (!bar) return;
  if (!t || t.mode !== 'wysiwyg' || detectKind(t.name) !== 'md') {
    bar.classList.add('hidden');
    bar.__sig = '';
    return;
  }
  const fm = splitFrontmatter(t.content);
  if (!fm.has) { bar.classList.add('hidden'); bar.__sig = ''; return; }
  if (bar.__sig !== fm.yaml) {
    bar.__sig = fm.yaml;
    bar.innerHTML = propsHtml(parseFrontmatter(fm.yaml).entries, { label: tt('属性') });
  }
  bar.classList.toggle('hidden', !bar.firstElementChild);
}

/**
 * 点标签 → 在库里搜它。
 *
 * 不自己做索引：标签搜索就是一次普通的文件夹搜索（词就是 `#tag`），
 * 复用现成的那条路。全库标签聚合要等持久索引（P2），现在硬扫一遍
 * 只会在每次点击时卡一下。
 */
async function searchTag(tag) {
  const t = String(tag || '').trim();
  if (!t) return;
  if (!tree.hasRoot) { toast(tt('先在侧栏选择一个文件夹')); return; }
  revealSidebar('files');
  el.ftQuery.value = '#' + t;
  el.ftClear.classList.remove('hidden');
  await tree.search('#' + t);
}

/** 标签点击统一在 document 上代理：属性条与预览正文里的是同一套 .tag */
function bindTagClicks() {
  document.addEventListener('click', (e) => {
    const tag = e.target.closest?.('.tag[data-tag]');
    if (!tag) return;
    e.preventDefault();
    e.stopPropagation();
    searchTag(tag.dataset.tag);
  });
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Enter' && e.key !== ' ') return;
    const tag = e.target.closest?.('.tag[data-tag]');
    if (!tag) return;
    e.preventDefault();
    searchTag(tag.dataset.tag);
  });
}

/**
 * 「在文件列表中定位」：把当前标签对应到文件树里的那一行。
 *
 * 三件事按顺序做，顺序不能换：先把侧栏叫出来（用户可能设了「显示侧栏」为关），
 * 再切到「文件」页，最后才展开定位 —— 树的行是在页面可见后才有高度的，
 * 反过来做的话 scrollIntoView 作用在一个 display:none 的容器上，等于没滚。
 */
async function locateCurrentFile() {
  const t = activeTab();
  if (!t) return;
  if (!t.path) { toast(tt('这个标签还没保存到磁盘，文件列表里没有它')); return; }
  if (!tree.hasRoot) { toast(tt('先在侧栏选择一个文件夹')); return; }
  revealSidebar('files');
  const r = await tree.reveal(t.path);
  if (r === 'outside') toast(tt('当前文件不在已打开的文件夹里'));
  else if (r === 'gone') toast(tt('文件列表里找不到这个文件'));
}

/** 从搜索结果打开：先开文件，等它渲染完再跳到那一行 */async function openPathAt(p, line) {
  await openPath(p);
  if (line) setTimeout(() => gotoLine(line - 1), 90);
}

/**
 * 添加一个文件夹到侧栏。
 *
 * 以前叫 pickFolder / setFolder，是「换掉当前这个根」：换个目录 = 上一棵树的
 * 展开状态全丢。现在同一个窗口可以同时挂几个根（两摊业务各一个目录），
 * 所以这里只加不换；要去掉某个根，在树里那个根的分组行上点 ×。
 */
async function addFolder() {
  const p = await be.pickFolder(tt('选择文件夹'));
  if (!p) return;
  setSide('files');
  el.ftQuery.value = '';
  el.ftClear.classList.add('hidden');
  const added = await tree.addRoot(p);
  /* 已经在列表里：展开它、别让人以为「点了没反应」 */
  if (!added) toast(tt('这个文件夹已经在列表里了'));
}

/** 把根列表整体设成这几个（探针与「恢复默认」用；不要把这段逻辑复制第二份） */
async function setFolders(list) {
  setSide('files');
  el.ftQuery.value = '';
  el.ftClear.classList.add('hidden');
  await tree.setRoots(list || []);
}

/** 旧接口：设成唯一根（探针沿用这个入口，测的是用户按下去会发生的事） */
async function setFolder(p) { return setFolders(p ? [p] : []); }

function clearFolder() {
  el.ftQuery.value = '';
  el.ftClear.classList.add('hidden');
  setFolders([]);
}

/* ---------------- 侧栏：大纲 / 文件 ---------------- */
function setupSidebar() {
  el.sideTabs.forEach((b) => { b.onclick = () => setSide(b.dataset.side); });
  el.sideLocate.onclick = locateCurrentFile;
  el.sideRefresh.onclick = refreshFromDisk;
  el.sideAdd.onclick = addFolder;
  bindTagClicks();
  /* 设置入口只在两处：顶部菜单栏的「设置」和 Ctrl+,（同一个 showSettings）。
     侧栏那个齿轮去掉了——它紧挨「大纲/文件」，看着像「这一栏的设置」。 */

  let ftTimer = 0;
  el.ftQuery.addEventListener('input', () => {
    el.ftClear.classList.toggle('hidden', !el.ftQuery.value);
    clearTimeout(ftTimer);
    ftTimer = setTimeout(() => tree.search(el.ftQuery.value), 320);
  });
  el.ftQuery.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { el.ftQuery.value = ''; el.ftClear.classList.add('hidden'); tree.render(); }
  });
  el.ftClear.onclick = () => {
    el.ftQuery.value = '';
    el.ftClear.classList.add('hidden');
    tree.render();
  };

  /* ---- 搜索选项 ----
     搜索只有「看」这一件事：命中行点一下就在编辑器里打开那一行，改哪一处、
     怎么改都交给编辑区的查找替换。跨文件批量替换不再提供 —— 那是个改磁盘的
     动作，误点一次要按文件去翻历史快照才能救回来，而真实需求几乎不存在。

     Aa / 正则原来在搜索框里各占一个小方块，220px 的侧栏被吃掉一半输入区。
     收进这个 ⋯ 菜单：两个带勾选的开关，点一下切换、菜单留着（还要能接着点另一个）。 */
  const rerunSearch = () => {
    clearTimeout(ftTimer);
    ftTimer = setTimeout(() => tree.search(el.ftQuery.value), 60);
  };
  const paintSearchMode = () => {
    el.ftMore.classList.toggle('on', tree.regex || tree.caseSensitive);
    el.ftMore.title = tree.regex || tree.caseSensitive ? tt('搜索选项（有开关开着）') : tt('搜索选项');
  };
  const toggleSearchFlag = (key) => {
    tree[key] = !tree[key];
    paintSearchMode();
    if (el.ftQuery.value) rerunSearch();
  };
  el.ftMore.onclick = () => {
    const r = el.ftMore.getBoundingClientRect();
    contextMenu(r.right - 2, r.bottom + 4, [
      { label: tt('区分大小写'), checked: () => tree.caseSensitive, action: () => toggleSearchFlag('caseSensitive') },
      { label: tt('按正则表达式匹配'), checked: () => tree.regex, action: () => toggleSearchFlag('regex') },
      { sep: true },
      { label: tt('清除搜索'), action: () => el.ftClear.onclick() },
    ], { stayOnScroll: true });
  };
  paintSearchMode();

  setSide(settings.side || 'outline');
  // 有记住的根就都画出来；没有也要画一次（显示「还没打开文件夹」的引导）
  /* 展开状态跟根列表分段恢复：先按上次记住的那份填 expanded，再让 setRoots 只画
     不展开（expandRoots: false）—— 没存过（首次启动 / 老版本升级）就是空集合，
     整棵树全部折叠（2026-12-20）。⛔ 别用 setRoots 的默认展开，那会把每个根都展开，
     用户上次折着的东西全没了 */
  tree.setExpanded(settings.treeExpanded || []);
  tree.setRoots(settings.folders || [], { expandRoots: false }).catch(() => {});
}

/* ---------------- 设置面板 ---------------- */
/* 设置项原来散在「视图」菜单里：主题、字号、单双栏各占一行，还看不出当前字号是多少。
   集中成一个面板，改一项立刻生效，不需要「确定」。 */
/** 语言偏好落地的唯一出口：改设置 → 生效 → 把「按需取词」的地方重刷一遍。
    静态 HTML 走 data-i18n（applyDom 一次扫完，顺带把已打开的设置面板就地翻掉），
    菜单顶级标签走 update()，其余是渲染时才算文案的动态区域（状态栏、大纲、预览）。 */
function applyLang() {
  setLang(resolveLang(settings.lang));
  applyDom();
  if (menuApi) menuApi.update(menuTree());
  const t = activeTab();
  if (t && t.mode) el.modeLabel.textContent = modeMeta()[t.mode].short || modeMeta()[t.mode].label;
  /* 模式下拉的说明行是 tt() 渲染时才算的动态区，换语言后要就地重刷 */
  if (t && t.mode) {
    const kind = detectKind(t.name);
    updateModeMenu(kind, modesFor(kind));
  }
  updateOutline();
  refreshStats();   // 状态栏「N 字」「N 字符」同属动态区
  updateStatus();
  tree.render();
  /* 所见即所得的提示块标题是建 DOM 时写死的文本节点，schedulePreview()
     只重画预览那一侧。这里就地改默认标题，不动正文、不动撤销栈。 */
  relabelCallouts(el.wysiwyg);
  schedulePreview();
  refreshTitle();
}

function showSettings() {
  const box = document.createElement('div');
  box.className = 'set-panel';
  /* 面板里的文案一律写 data-i18n + 中文兜底，末尾 applyDom(box) 统一翻。
     这样换语言时同一个 applyDom 能把开着的面板就地刷掉，不用关掉重开。 */
  const langOpts = ['auto'].concat(LANGS.map((l) => l.code)).map((c) => {
    const name = c === 'auto' ? '跟随系统' : (LANGS.find((l) => l.code === c) || {}).name || c;
    return `<option value="${c}"${c === settings.lang ? ' selected' : ''}${c === 'auto' ? ' data-i18n="跟随系统"' : ''}>${name}</option>`;
  }).join('');

  /* 主题不再是一排文字按钮：三张「小窗口」直接预览浅色 / 深色 / 跟随系统，
     点之前就看得到结果。外面仍是 .set-seg[data-name="theme"]，测试与复位
     逻辑照旧认它 */
  const themeCard = (v, label, on) => `
    <button type="button" data-v="${v}" class="${on ? 'on' : ''}">
      <span class="set-theme-card" aria-hidden="true">
        <span class="set-theme-win"><span class="set-theme-bar"></span><span class="set-theme-line"></span><span class="set-theme-line short"></span></span>
      </span>
      <span class="set-theme-name" data-i18n="${label}">${label}</span>
    </button>`;

  /* 开关行：真正的 checkbox 还在 DOM 里（.checked 与 change 事件照旧），
     只是视觉上藏起来，由紧邻的 .set-switch 画成滑动开关 */
  const toggle = (id, label, desc, checked) => `
    <label class="set-item set-toggle">
      <span class="set-item-text">
        <span class="set-name" data-i18n="${label}">${label}</span>
        <span class="set-desc" data-i18n="${desc}">${desc}</span>
      </span>
      <input type="checkbox" id="${id}"${checked ? ' checked' : ''} />
      <span class="set-switch" aria-hidden="true"></span>
    </label>`;

  box.innerHTML = `
    <nav class="set-nav" role="tablist" aria-orientation="vertical">
      <button type="button" class="set-tab on" data-page="look" role="tab" aria-selected="true">
        ${svgIco('sun')}<span data-i18n="外观">外观</span>
      </button>
      <button type="button" class="set-tab" data-page="ui" role="tab" aria-selected="false">
        ${svgIco('columns-2')}<span data-i18n="界面">界面</span>
      </button>
      <button type="button" class="set-tab" data-page="file" role="tab" aria-selected="false">
        ${svgIco('folder')}<span data-i18n="文件">文件</span>
      </button>
      <button type="button" class="set-tab" data-page="keys" role="tab" aria-selected="false">
        ${svgIco('keyboard')}<span data-i18n="快捷键">快捷键</span>
      </button>
      <div class="set-nav-fill"></div>
      <button type="button" class="mini ghost" id="setReset" data-i18n="恢复默认设置">恢复默认设置</button>
    </nav>

    <div class="set-body">
      <section class="set-page" data-page="look">
        <header class="set-hero">
          <h3 class="set-title" data-i18n="外观">外观</h3>
          <p class="set-sub" data-i18n="主题、字号与阅读宽度，改完立刻生效。">主题、字号与阅读宽度，改完立刻生效。</p>
        </header>

        <div class="set-group">
          <div class="set-label" data-i18n="主题">主题</div>
          <div class="set-seg set-theme-seg" data-name="theme">
            ${themeCard('auto', '跟随系统', settings.theme === 'auto')}
            ${themeCard('light', '浅色', settings.theme === 'light')}
            ${themeCard('dark', '深色', settings.theme === 'dark')}
          </div>
        </div>

        <div class="set-card">
          <div class="set-item">
            <div class="set-item-text">
              <span class="set-name" data-i18n="字号">字号</span>
              <span class="set-desc" data-i18n="调整界面文字大小">调整界面文字大小</span>
            </div>
            <div class="set-zoom">
              <button type="button" class="set-step" data-zoom="-1" title="缩小" data-i18n-title="缩小">−</button>
              <span class="set-value" id="setFontSize">${settings.fontSize} px</span>
              <button type="button" class="set-step" data-zoom="1" title="放大" data-i18n-title="放大">+</button>
            </div>
            <button type="button" class="set-link" id="setFontReset" data-i18n="重置">重置</button>
          </div>
          <div class="set-item">
            <div class="set-item-text">
              <span class="set-name" data-i18n="正文宽度">正文宽度</span>
              <span class="set-desc" data-i18n="限制正文行宽，长文更好读">限制正文行宽，长文更好读</span>
            </div>
            <div class="set-zoom">
              <button type="button" class="set-step" data-rw="-1" title="变窄" data-i18n-title="变窄">−</button>
              <span class="set-value" id="setReadWidth">${settings.readWidth} px</span>
              <button type="button" class="set-step" data-rw="1" title="变宽" data-i18n-title="变宽">+</button>
            </div>
            <button type="button" class="set-link" id="setReadReset" data-i18n="重置">重置</button>
          </div>
        </div>
      </section>

      <section class="set-page hidden" data-page="ui">
        <header class="set-hero">
          <h3 class="set-title" data-i18n="界面">界面</h3>
          <p class="set-sub" data-i18n="界面语言与窗口布局。">界面语言与窗口布局。</p>
        </header>

        <div class="set-group">
          <div class="set-label" data-i18n="语言">语言</div>
          <div class="set-card">
            <div class="set-item">
              <div class="set-item-text">
                <span class="set-name" data-i18n="界面语言">界面语言</span>
              </div>
              <div class="set-select-wrap">
                <select class="set-select" id="setLang">${langOpts}</select>
                ${svgIco('chevron-down')}
              </div>
            </div>
          </div>
        </div>

        <div class="set-group">
          <div class="set-label" data-i18n="布局">布局</div>
          <div class="set-card">
            ${toggle('setOutline', '显示侧栏', '在左侧显示大纲与文件树', settings.outlineVisible)}
            ${toggle('setSplit', '双栏', '在编辑区旁并排显示预览', settings.layout === 'split')}
            ${toggle('setStickyLine', '悬浮显示外层声明', '滚进长代码块内部时，在顶部浮一条外层声明。一屏能看完的段落不显示。', settings.stickyLine)}
          </div>
        </div>
      </section>

      <section class="set-page hidden" data-page="file">
        <header class="set-hero">
          <h3 class="set-title" data-i18n="文件">文件</h3>
          <p class="set-sub" data-i18n="保存方式、磁盘监听与工作文件夹。">保存方式、磁盘监听与工作文件夹。</p>
        </header>

        <div class="set-group">
          <div class="set-label" data-i18n="写入">写入</div>
          <div class="set-card">
            ${toggle('setAutoSave', '自动保存', '文字修改后自动写回磁盘', settings.autoSave)}
            ${toggle('setWatch', '监听外部修改', '文件被其他程序改动时提示重新载入', settings.watchFiles !== false)}
          </div>
        </div>

        <div class="set-group">
          <div class="set-group-head">
            <span class="set-label" data-i18n="工作文件夹">工作文件夹</span>
            <div class="set-group-act">
              <button type="button" class="mini" id="setPickFolder" data-i18n="添加…">添加…</button>
              <button type="button" class="mini ghost" id="setClearFolder" data-i18n="全部移除">全部移除</button>
            </div>
          </div>
          <div class="set-card" id="setFolders"></div>
        </div>
      </section>

      <section class="set-page hidden" data-page="keys">
        <header class="set-hero">
          <h3 class="set-title" data-i18n="快捷键">快捷键</h3>
          <p class="set-sub" data-i18n="所有命令的当前键位，可按习惯更改。">所有命令的当前键位，可按习惯更改。</p>
        </header>

        <div class="set-keytools">
          <div class="set-search">
            ${svgIco('search')}
            <input type="text" id="setKeyFilter" class="set-search-input" placeholder="搜索命令…" data-i18n-ph="搜索命令…" data-i18n-aria="搜索命令…" aria-label="搜索命令…" autocomplete="off" spellcheck="false" />
          </div>
          <!-- 说明放在列表上方：列表要滚，放在下面就永远在视野之外 -->
          <div class="set-hint" data-i18n="按下新组合键即生效，Esc 取消。">按下新组合键即生效，Esc 取消。</div>
        </div>
        <div class="keys-wrap" id="setKeysList"></div>
      </section>
    </div>
  `;
  applyDom(box);

  /* 左分类 + 右内容：切换只是隐藏/显示整段 DOM —— 所有 input 都还在原处，
     改哪一项都即时生效（这个面板本来就没有「确定」按钮）。 */
  const showPage = (id) => {
    box.querySelectorAll('.set-nav [data-page]').forEach((b) => {
      const on = b.dataset.page === id;
      b.classList.toggle('on', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
    box.querySelectorAll('.set-page').forEach((p) => p.classList.toggle('hidden', p.dataset.page !== id));
    const body = box.querySelector('.set-body');
    if (body) body.scrollTop = 0;
  };
  const nav = box.querySelector('.set-nav');
  nav.onclick = (e) => {
    const b = e.target.closest('[data-page]');
    if (b) showPage(b.dataset.page);
  };
  /* 分类栏按 tablist 的惯例走：↑↓ 循环换页，Home / End 跳首尾 */
  nav.addEventListener('keydown', (e) => {
    const tabs = [...nav.querySelectorAll('[data-page]')];
    const i = tabs.indexOf(document.activeElement);
    if (i < 0) return;
    let n = -1;
    if (e.key === 'ArrowDown') n = (i + 1) % tabs.length;
    else if (e.key === 'ArrowUp') n = (i - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') n = 0;
    else if (e.key === 'End') n = tabs.length - 1;
    if (n < 0) return;
    e.preventDefault();
    tabs[n].focus();
    showPage(tabs[n].dataset.page);
  });

  /* 工作文件夹：每个根单独一行、单独可移除（树那边的「×」是同一个动作）。
     以前只显示「N 个文件夹」，想拿掉其中一个得关掉设置去侧栏找 */
  const paintFolder = () => {
    const wrap = box.querySelector('#setFolders');
    if (!wrap) return;
    const list = settings.folders || [];
    wrap.innerHTML = '';
    if (!list.length) {
      const em = document.createElement('div');
      em.className = 'set-folder-empty';
      em.setAttribute('data-i18n', '未打开文件夹');
      em.textContent = tt('未打开文件夹');
      wrap.appendChild(em);
    } else {
      list.forEach((p) => {
        const row = document.createElement('div');
        row.className = 'set-folder-row';
        row.title = p;
        const ic = document.createElement('span');
        ic.className = 'set-folder-ico';
        ic.innerHTML = svgIco('folder');
        const name = document.createElement('span');
        name.className = 'set-folder-path';
        name.textContent = p;
        const x = document.createElement('button');
        x.type = 'button';
        x.className = 'set-folder-x';
        x.innerHTML = svgIco('x');
        x.title = tt('从侧栏移除（磁盘上的文件不动）');
        x.setAttribute('aria-label', tt('从侧栏移除（磁盘上的文件不动）'));
        x.onclick = async () => { await tree.removeRoot(p); paintFolder(); };
        row.append(ic, name, x);
        wrap.appendChild(row);
      });
    }
    const clr = box.querySelector('#setClearFolder');
    if (clr) clr.disabled = !list.length;
  };
  paintFolder();
  paintKeyList(box.querySelector('#setKeysList'));

  const keyFilter = box.querySelector('#setKeyFilter');
  if (keyFilter) keyFilter.addEventListener('input', () => paintKeyList(box.querySelector('#setKeysList')));

  box.querySelector('#setLang').onchange = (e) => {
    settings.lang = e.target.value;
    saveSettings();
    applyLang();      // applyDom 顺带把这块还开着的面板翻掉
    /* dialog() 的标题和按钮文案是一次性写死的，applyDom 管不到（#dlgTitle 没有、
       也不能有 data-i18n —— 每个对话框的标题都不一样），这里就地补一次；
       快捷键列表的命令名同样是渲染时才取词，重画一遍 */
    const dt = document.getElementById('dlgTitle');
    if (dt) dt.textContent = tt('设置');
    const ok = document.querySelector('#dlgFoot button.primary');
    if (ok) ok.textContent = tt('完成');
    paintKeyList(box.querySelector('#setKeysList'));
    paintFolder();
  };

  box.querySelectorAll('.set-seg button').forEach((b) => {
    b.onclick = () => {
      settings.theme = b.dataset.v;
      saveSettings();
      applyTheme();
      b.parentElement.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  box.querySelectorAll('[data-zoom]').forEach((b) => {
    b.onclick = () => {
      zoom(Number(b.dataset.zoom));
      box.querySelector('#setFontSize').textContent = `${settings.fontSize} px`;
    };
  });
  box.querySelector('#setFontReset').onclick = () => {
    settings.fontSize = DEFAULTS.fontSize;
    saveSettings();
    applyFont();
    box.querySelector('#setFontSize').textContent = `${DEFAULTS.fontSize} px`;
  };
  box.querySelectorAll('[data-rw]').forEach((b) => {
    b.onclick = () => {
      const next = (Number(settings.readWidth) || DEFAULTS.readWidth) + Number(b.dataset.rw) * READ_W_STEP;
      settings.readWidth = Math.min(READ_W_MAX, Math.max(READ_W_MIN, next));
      saveSettings();
      applyReadWidth();
      box.querySelector('#setReadWidth').textContent = `${settings.readWidth} px`;
    };
  });
  box.querySelector('#setReadReset').onclick = () => {
    settings.readWidth = DEFAULTS.readWidth;
    saveSettings();
    applyReadWidth();
    box.querySelector('#setReadWidth').textContent = `${DEFAULTS.readWidth} px`;
  };
  box.querySelector('#setOutline').onchange = (e) => {
    settings.outlineVisible = e.target.checked;
    saveSettings();
    updateOutline();
  };
  box.querySelector('#setWatch').onchange = (e) => {
    settings.watchFiles = e.target.checked;
    saveSettings();
    syncWatches();
    toast(settings.watchFiles ? tt('已开启磁盘改动监听') : tt('已关闭磁盘改动监听'));
  };
  box.querySelector('#setSplit').onchange = (e) => {
    setLayout(e.target.checked ? 'split' : 'single');
    updateStatus();
  };
  box.querySelector('#setStickyLine').onchange = (e) => {
    settings.stickyLine = e.target.checked;
    saveSettings();
    plain.setSticky(settings.stickyLine);
  };
  box.querySelector('#setAutoSave').onchange = (e) => {
    settings.autoSave = e.target.checked;
    saveSettings();
    toast(settings.autoSave ? tt('自动保存已开启') : tt('自动保存已关闭'));
  };
  box.querySelector('#setPickFolder').onclick = async () => {
    await addFolder();
    paintFolder();
  };
  box.querySelector('#setClearFolder').onclick = () => { clearFolder(); paintFolder(); };
  box.querySelector('#setReset').onclick = async () => {
    const ok = await confirmBox(tt('恢复默认设置'), tt('主题、字号、正文宽度、布局、自动保存都会回到出厂状态，文件夹设置也会清空。<br><br>确定？'), tt('恢复'), tt('取消'));
    if (!ok) return;
    /* 直接铺 DEFAULTS：字段增删只维护一处，不会漏项。
       keymap / lastMode 必须换成新对象 —— 否则 settings 和 DEFAULTS 共用同一份引用，
       以后改自定义键位会反过来改掉默认值 */
    Object.assign(settings, DEFAULTS, { keymap: {}, lastMode: {} });
    saveSettings();
    applyTheme();
    applyFont();
    setLayout(settings.layout);
    updateOutline();
    clearFolder();
    paintFolder();
    paintKeyList(box.querySelector('#setKeysList'));
    box.querySelector('#setFontSize').textContent = `${settings.fontSize} px`;
    box.querySelector('#setReadWidth').textContent = `${settings.readWidth} px`;
    box.querySelectorAll('.set-seg[data-name="theme"] button').forEach((x) => x.classList.toggle('on', x.dataset.v === DEFAULTS.theme));
    box.querySelector('#setOutline').checked = true;
    box.querySelector('#setSplit').checked = false;
    box.querySelector('#setStickyLine').checked = DEFAULTS.stickyLine === true;
    box.querySelector('#setAutoSave').checked = true;
    box.querySelector('#setWatch').checked = DEFAULTS.watchFiles !== false;
    box.querySelector('#setLang').value = settings.lang;
    applyLang();
    toast(tt('已恢复默认设置'));
  };

  dialog({ title: tt('设置'), body: box, buttons: [{ id: 'ok', label: tt('完成'), primary: true }], wide: true });
}

/* ---------------- 状态栏 ---------------- */
/** 统计行数 / 字数 / 字符数：**单趟扫描，不分配中间数组**。
 *  原先用 split('\n') + 两个全局 match，10MB 文档上要 125ms、还要为 18 万个
 *  行号造一批临时字符串（GC 也跟着抖）；改成一次 charCodeAt 扫描只要 39ms。
 *  口径与原来逐字对齐：行数 = 换行数 + 1，字数 = 中日韩单字 + ASCII 连续段。 */
function countStats(text) {
  let lines = 1;
  let words = 0;
  let run = false;          // 是否正处在一段 ASCII 词里
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c === 10) lines++;
    if (c >= 0x4e00 && c <= 0x9fa5) {      // 中日韩统一表意文字：一字一词
      words++;
      run = false;
    } else if ((c >= 48 && c <= 57) || (c >= 65 && c <= 90) || (c >= 97 && c <= 122)
      || c === 95 || c === 45 || c === 39) {   // 0-9 A-Z a-z _ ' -
      if (!run) { words++; run = true; }
    } else {
      run = false;
    }
  }
  return { lines, words, chars: text.length };
}

function refreshStats() {
  const t = activeTab();
  if (!t) return;
  /* 渐进载入进行中别覆盖「载入中…」：大文档上这次调用会落在载入冻结期，
     把进度文字冲掉后，完成前的状态栏就一直是假数据 */
  if (wys.loading) return;
  /* 查看器没有行列可数：左边放文件类型，右边放体积/尺寸，中间留空 */
  if (t.viewer) {
    el.stLines.textContent = viewer.kindName(t.viewer.info);
    el.stWords.textContent = '';
    el.stChars.textContent = viewer.statusText(t);
    return;
  }
  const { lines, words, chars } = countStats(t.content);
  el.stLines.textContent = tt('{n} 行', { n: lines });
  el.stWords.textContent = tt('{n} 字', { n: words });
  el.stChars.textContent = tt('{n} 字符', { n: chars });
}

/**
 * 只刷新状态栏的行列。
 * CM6 每次选区变化（包括按方向键）都会回调，走完整 updateStatus 会连标签栏
 * 一起重建 DOM，太亏。所以光标单独一条轻量路径。
 */
function updateCursorPos() {
  const t = activeTab();
  if (!t) return;
  if (viewKindOf(t) === 'editor') {
    const c = plain.cursor;
    el.stPos.textContent = tt('行 {line}，列 {col}', { line: c.line, col: c.col });
    el.stPos.hidden = false;
  } else {
    /* 另外两种模式没有「行/列」这回事，整条收起来。
       以前在这里写一个「—」，等于在状态栏最左边摆一个问号：
       用户得先判断这个横杠是什么，才能判断它重不重要 */
    el.stPos.textContent = '';
    el.stPos.hidden = true;
  }
}

/* ---------------- 选区字符数 ----------------
   框选一段想知道「到底多少个字」，现在只能复制到别处再数 —— 太蠢。
   监听挂在 document 上：三种模式的选区都是真实 DOM 选区（CM6 也维护同步的
   DOM 选区），一处监听就够。拖动时这个事件每移一像素都响，用 rAF 合并成一次计算。 */
let selRaf = 0;
function syncSelCount() {
  if (selRaf) return;
  selRaf = requestAnimationFrame(() => {
    selRaf = 0;
    let n = 0;
    const sel = document.getSelection();
    if (sel && !sel.isCollapsed && sel.rangeCount) {
      const node = sel.anchorNode;
      const host = node && (node.nodeType === 1 ? node : node.parentElement);
      /* 只算正文里的选区：对话框输入框、查找框里选中几个字，不是「选了正文多少字」 */
      if (host && host.closest('#preview, #editorPane') && !host.closest('input, textarea')) {
        n = String(sel).length;
      }
    }
    if (n > 0) {
      el.stSel.textContent = tt('已选 {n} 字符', { n });
      el.stSel.hidden = false;
    } else {
      el.stSel.textContent = '';
      el.stSel.hidden = true;
    }
  });
}

function updateStatus() {
  const t = activeTab();
  if (!t) { syncHist(); return; }
  if (t.viewer) {
    /* 换行符/编码对一张图没有意义，别把上一个文档的 LF / UTF-8 留在那儿 */
    /* 格式只出现在徽章上：换行符/编码两个槽在查看器里都没有意义，
       填成同一个格式会变成「ZIP …… ZIP」，一行里说两遍 */
    el.stEOL.textContent = '—';
    el.stEncoding.textContent = '—';
    el.fmtBadge.textContent = (t.viewer.info.format || '').toUpperCase() || '—';
    el.stPos.hidden = true;
    renderTabs();
    syncHist();
    return;
  }
  el.stEOL.textContent = t.eol;
  el.stEncoding.textContent = t.encoding;
  /* SVG 在语言表里归 xml（kind=code），状态栏写「代码」会让「预览出来是张图」
     显得莫名其妙 —— 徽章写格式本身 */
  el.fmtBadge.textContent = isSvgName(t.name) ? 'SVG' : kindLabel(detectKind(t.name));
  updateCursorPos();
  renderTabs();
  syncHist();
}

/* ---------------- 草稿 ---------------- */
let draftTimer = 0;
function scheduleDraft() {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(saveDraft, 400);
}

/* 草稿存**所有**脏标签，不再是「只存当前这个」。
   旧实现有两个致命处：切到一个干净的已保存文件时走 `LS.del('draft')`，
   把上一个标签的草稿顺手删了；退出时也只看得见活动标签，其余标签的改动
   连声招呼都不打就没了。 */
const DRAFT_MAX_BYTES = 4 * 1024 * 1024;   // localStorage 一般 5MB，给设置和会话留余量

function saveDraft() {
  /* 拆出去的窗口不写会话也不写草稿：这两份东西是主窗口的（同一个 localStorage），
     它一写就会把主窗口的标签列表整个盖掉。它的内容由「关窗前合并回去」兜底。 */
  if (IS_TEAROFF) return;
  /* 速记不进会话：它不是「上次打开的文档」，而是一个随时能一键回到的地方。
     混进去还会连带把它的路径塞进「最近打开」，那两份列表就都不干净了。
     内置手册同理：它没有路径，会话恢复也认不出来，下次启动该由 manualSeen 决定。 */
  const session = tabs.filter((t) => !t.quickNote && !isBuiltin(t)).map((t) => ({
    path: t.path, name: t.name, mode: t.mode,
    scrollTop: t.scrollTop || 0, previewScroll: t.previewScroll || 0, caret: t.caret ?? null,
    ding: !!t.ding,
  }));
  LS.set('session', session);
  const act = activeTab();
  LS.set('sessionActive', act ? (act.path || act.name) : '');

  /* draftStash 是刚被批量关掉、用户选了「保存」却没路径落盘的标签。它们已经
     不在 tabs 里，却必须每轮都进草稿：输入防抖、activate、beforeunload 都会
     重调 saveDraft()，只写一次会被下一轮覆盖掉。排在后面，容量不够时按
     「从后往前取」的规则优先保住它们；restoreDrafts 成功后会清空。 */
  const pending = [...tabs.filter(isDirty), ...LS.get('draftStash', [])];
  if (!pending.length) { LS.del('drafts'); LS.del('draft'); LS.del('draftStash'); return; }
  /* 容量不够时从最前面的开始放弃：最近改的那个一定保得住 */
  let budget = DRAFT_MAX_BYTES;
  const list = [];
  for (let i = pending.length - 1; i >= 0; i--) {
    const t = pending[i];
    const size = (t.content || '').length * 2;   // UTF-16 粗算
    if (size > budget) continue;
    budget -= size;
    list.unshift({
      path: t.path, name: t.name, content: t.content,
      encoding: t.encoding, bom: t.bom, eol: t.eol, mode: t.mode,
      scrollTop: t.scrollTop || 0, caret: t.caret ?? null, time: Date.now(),
    });
  }
  LS.set('drafts', list);
  LS.del('draft');            // 老版本的单份草稿键，读完就清掉
}

/* 返回恢复了几份。没有草稿返回 0 */
async function restoreDrafts() {
  /* 老版本只有一个 draft 对象，读到就升级成数组 */
  const list = LS.get('drafts', null) || (LS.get('draft', null) ? [LS.get('draft')] : []);
  if (!list.length) return 0;

  const valid = [];
  for (const d of list) {
    if (!d || !d.content) continue;
    if (d.path) {
      /* 磁盘内容和草稿一样 → 其实已经存过了，不算未保存（两边都按 LF 比） */
      try { const r = await be.readText(d.path); if (toLF(r.content) === toLF(d.content)) continue; } catch {}
      valid.push(d);
    } else if (d.content.trim()) {
      valid.push(d);           // 未命名文档：有字就值得留
    }
  }
  if (!valid.length) { LS.del('drafts'); LS.del('draft'); LS.del('draftStash'); return 0; }

  const names = valid.map((d) => `<b>${d.name}</b>`).join('、');
  const when = new Date(valid[valid.length - 1].time || Date.now()).toLocaleString();
  const keep = await confirmBox(
    valid.length === 1 ? tt('恢复上次的草稿') : tt('恢复 {n} 份未保存的内容', { n: valid.length }),
    tt('上次关闭时（{when}）还有没保存的内容：{names}。<br><br>是否全部恢复？', { when, names }),
    tt('恢复'), tt('丢弃')
  );
  if (!keep) { LS.del('drafts'); LS.del('draft'); LS.del('draftStash'); return 0; }

  for (const d of valid) {
    const t = newTab(d.name, d.content, d.path, {
      encoding: d.encoding || 'UTF-8', bom: !!d.bom, eol: d.eol || 'LF', mode: d.mode,
      scrollTop: d.scrollTop || 0, caret: d.caret ?? null,
    });
    /* 恢复出来的内容要和磁盘比，而不是和它自己比 —— 否则一打开就是「已保存」，
       关窗时也不会提醒，等于把草稿又还回去了 */
    t.savedContent = '';
    if (d.path) {
      try { const r = await be.readText(d.path); t.savedContent = toLF(r.content); } catch {}
    }
  }
  renderTabs();
  LS.del('drafts'); LS.del('draft'); LS.del('draftStash');
  saveDraft();          // 恢复过程中 activate 覆盖过 session，这里写回完整状态
  toast(valid.length === 1 ? tt('草稿已恢复') : tt('已恢复 {n} 份草稿', { n: valid.length }));
  return valid.length;
}

/* 按会话里的顺序重开标签，并把光标/滚动位置放回去 */
async function restoreSession() {
  const session = LS.get('session', null);
  if (!Array.isArray(session) || !session.length) return 0;
  const activeKey = LS.get('sessionActive', '');
  let n = 0;
  let last = null;
  let activeId2 = null;
  for (const s of session) {
    if (!s || !s.path) continue;            // 未命名的走草稿那条路
    const t = await openPath(s.path);
    if (!t) continue;
    if (s.mode && modesFor(detectKind(t.name)).includes(s.mode)) t.mode = s.mode;
    t.scrollTop = s.scrollTop || 0;
    t.previewScroll = s.previewScroll || 0;
    t.caret = s.caret ?? null;
    t.ding = !!s.ding;
    n++;
    last = t;
    if (s.path === activeKey) activeId2 = t.id;
  }
  const goal = activeId2 || (last && last.id);
  if (goal) activate(goal);
  return n;
}

/* ---------------- 自动保存 / 外部改动 ---------------- */
/* 自动保存只针对「已经存在于磁盘上的文件」：未命名文档没有路径，
   静默写盘会让人在文件管理里凭空多出一堆东西，所以仍然要手动保存。 */
let autoSaveTimer = 0;
function scheduleAutoSave() {
  if (!settings.autoSave) return;
  clearTimeout(autoSaveTimer);
  autoSaveTimer = setTimeout(() => {
    const t = activeTab();
    if (t && t.path && isDirty(t)) saveTab(t, false, { silent: true, auto: true });
  }, 1200);
}

/* 窗口重新获得焦点时比对一次修改时间。别的编辑器（或生成脚本）改了同一个文件，
   我们再保存就会把对方的改动默默抹掉——这是记事本类软件最伤数据的一种 bug。 */
/* 正在检查的标签 id：事件密集时别给同一个文件弹两次窗。
   以前这里是「全局一个锁」，多标签场景下会让别的标签被整个跳过。 */
const extChecking = new Set();
async function checkExternalChange(tab) {
  const t = tab || activeTab();
  if (!t || !t.path || t.mtime == null || extChecking.has(t.id)) return;
  /* 速记整条不参与这个比对。它没有「保存」这个动作，磁盘上那份就是它的镜像 ——
     每一笔改动都是我们自己写下去的，拿 mtime 一比必然是「磁盘上更新了」，
     等于自己提醒自己（用户报的就是这个：切去别的软件再回来，速记弹「文件已在
     磁盘上更新」）。而且那条分支会走 reloadTab → 重建编辑器，光标和滚动都回不到
     原处，用户看到的第二个症状就是「丢光标」。 */
  if (t.quickNote) return;
  extChecking.add(t.id);
  t.extChanged = false;
  try {
    const m = await be.fileMtime(t.path);
    if (m == null || m === t.mtime) return;
    if (!isDirty(t)) {
      /* 时间戳变了 ≠ 内容变了。我们自己刚写过（保存后再采样 mtime 的窗口期里，
         事件/焦点检查可能先到一步）、两个标签指着同一个文件、或者别的程序把一个
         字都没改的文件重新落了一遍盘 —— 这几种情况重载都是白折腾：内容一样，
         提示是噪声，重建编辑器还会把光标挪走。
         判断标准就一条：磁盘上的内容和我们手里的**逐字相同**，那就不是「更新」，
         只把基准时间换掉。 */
      const r = await be.readText(t.path).catch(() => null);
      if (r && toLF(r.content) === t.content) {
        t.mtime = m;
        t.encoding = r.encoding;
        t.eol = r.eol;
        t.bom = r.bom;
        return;
      }
      await reloadTab(t, m);
      toast(tt('文件已在磁盘上更新，已重新载入'));
      return;
    }
    const reload = await confirmBox(
      tt('文件已在外部修改'),
      tt('<b>{name}</b> 在打开之后被其他程序改过。<br><br>重新载入会丢掉你这里的修改。', { name: t.name }),
      tt('重新载入'), tt('保留我的')
    );
    if (!reload) return;
    await reloadTab(t, m);
    toast(tt('已重新载入'));
  } catch {
    /* 读不到就算了：真正的失败留给保存时报错，别在这里弹窗打扰 */
  } finally {
    extChecking.delete(t.id);
    renderTabs();
  }
}

/* ---------------- 文件变化监听 ----------------
   后端只盯着「已打开文档所在目录」那一层，并且只放行我们关心的文件名，
   所以这里收到的事件是稀疏的。仍然做一层 250ms 合并：一次保存常被拆成
   「截断 + 写 + 改属性」好几个事件。 */

let watchTimer = 0;
/** 把当前打开的文件列表同步给后端；频繁开关标签时合并成一次调用 */
function syncWatches() {
  clearTimeout(watchTimer);
  watchTimer = setTimeout(() => {
    /* 速记不监听：它由我们自己写，监听自己只会把每次自动保存当成「外部改动」 */
    const paths = settings.watchFiles === false ? [] : tabs.filter((t) => t.path && !t.quickNote).map((t) => t.path);
    be.watchFiles(paths).catch(() => { /* 监听不上不影响任何编辑功能 */ });
  }, 300);
}

let fsTimer = 0;
const fsQueue = new Set();
function onFsChange(paths) {
  if (settings.watchFiles === false) return;
  for (const p of paths || []) fsQueue.add(p);
  clearTimeout(fsTimer);
  fsTimer = setTimeout(() => {
    const list = [...fsQueue];
    fsQueue.clear();
    for (const p of list) {
      const t = tabs.find((x) => x.path === p);
      if (!t) continue;
      if (activeTab() && activeTab().id === t.id) checkExternalChange(t);
      /* 后台标签不弹窗：人正在另一个文件里写字，这时候弹框只会被当成噪声。
         先挂个标记，标签上冒出小圆点，切过去的那一刻再问。 */
      else { t.extChanged = true; renderTabs(); }
    }
  }, 250);
}

/** 把磁盘上的最新内容装回标签（不动 mtime 就让下一次检查又弹一遍） */
async function reloadTab(t, mtime) {
  const r = await be.readText(t.path);
  t.mtime = mtime;
  t.encoding = r.encoding;
  t.eol = r.eol;
  t.bom = r.bom;
  t.content = toLF(r.content);
  t.savedContent = t.content;
  if (activeTab() && activeTab().id === t.id) setContent(t.content);
  else updateStatus();
}

/* ---------------- 文件操作 ---------------- */
export async function openPath(path) {
  /* 从文件树 / 拖放 / 最近打开里点到速记本身：走同一个入口，别开出第二个标签。
     两个标签写同一个文件，后保存的会把先保存的盖掉。 */
  const qp = quickPath || await quickFile().catch(() => null);
  if (qp && path === qp) return openQuickNote();

  const existing = tabs.find((t) => t.path === path);
  if (existing) {
    /* 已是当前标签就别再 activate —— activate 会整篇重渲染，
       大文档等于白白重载好几秒 */
    const act = activeTab();
    if (!act || act.id !== existing.id) activate(existing.id);
    return existing;
  }

  /* 本程序打不开的格式：**问一句**再交给系统，不自己偷偷拉别的程序。
     以前 PDF 是直接 openExternal —— 用户点一个文件，屏幕上突然冒出 Edge，
     既不知道是谁打开的，也不知道程序为什么不自己显示，看着就像程序坏了。
     文件树 / 拖放 / 命令行 / 最近打开都汇到 openPath，这一处分流全部覆盖。 */
  if (externalFileKind(path)) {
    await askSystemOpen(path, 'pdf');
    return null;
  }

  /* 先认类型再决定用哪条路读。以前这里一律 readText，于是一张 png 点开
     就弹「这是二进制文件」—— 文件明明是好的，用户只会以为程序坏了。
     探测本身失败（文件没了 / 没有权限）不在这里报错：交给下面的 readText
     报它那个更具体的错误（io.read 带系统原因）。 */
  let info = null;
  try { info = await be.probeFile(path); } catch { info = null; }
  const kind = (info && info.kind) || '';
  if (kind === 'office') return askSystemOpen(path, 'office').then(() => null);
  /* 音视频 / 字体 / 二进制不内嵌：系统里默认关联的那个程序本来就比我们能糊的强。
     音视频要扛所有编码（WebView2 放不了的格式一大把）、字体得真的装进系统才看得准、
     十六进制除了「确认里面是什么」没有第二种用途 —— 双击一个 mp3，用户期待的是
     响起来，不是应用里多出一块灰色播放条。仍然是先问一句再交系统，不偷偷拉程序。 */
  if (kind === 'audio' || kind === 'video') return askSystemOpen(path, 'media').then(() => null);
  if (kind === 'font') return askSystemOpen(path, 'font').then(() => null);
  if (kind === 'pdf') return askSystemOpen(path, 'pdf').then(() => null);
  /* 压缩包分两种：能进查看器的直接开；7z/rar 这类我们解不了的先问，
     省得开出一个只说「打不开」的空标签。 */
  if (kind === 'archive') {
    return viewer.canBrowseArchive(info) ? newViewerTab(info) : askSystemOpen(path, 'archive').then(() => null);
  }
  /* 图片是唯一「打开只为看」、而且我们做得比系统顺手的一类：缩放 / 适应 / 棋盘透明底
     都是即时的，Windows 照片要先等启动。所以它留在内置查看器里。 */
  if (kind === 'image') return newViewerTab(info);
  if (info && !info.text) return askSystemOpen(path, 'binary').then(() => null);

  try {
    const r = await be.readText(path);
    // 先拿到修改时间再建标签：否则「刚打开就被自己当成外部改动」
    const mtime = await be.fileMtime(path).catch(() => null);
    const t = newTab(r.name, toLF(r.content), r.path, { encoding: r.encoding, bom: r.bom, eol: r.eol, mtime });
    addRecent(path);
    return t;
  } catch (e) {
    /* 探测没给出答案（老文件 / 探测失败），但按文本读出来是二进制：
       同样是「本程序打不开」，问一句再交系统，别直接甩一个错误框 */
    if (e && e.code === 'file.binary') { await askSystemOpen(path, 'binary'); return null; }
    dialog({ title: tt('无法打开'), body: errText(e) });
    return null;
  }
}

/**
 * 「本程序打不开，要不要用系统程序打开？」
 *
 * 两件事要分清：**本程序打不开** 和 **本程序不替用户做决定**。点一下就无声地
 * 启动别的程序，用户既不知道是谁开的，也不知道为什么本程序不肯自己显示；
 * 更糟的是误点一次（比如手滑点了个 exe 旁边的文件）根本没法拦。
 * 所以所有交系统的路径都先过这里，确认之后才 openExternal。
 *
 * 返回 true = 已经交给系统了；false = 用户取消 / 系统那边也打不开。
 *
 * 排队：一次可能来好几个打不开的文件（拖一组、命令行一串、文件关联多选）。
 * `dialog()` 是单例浮层，第二个弹层会直接盖掉第一个的 DOM，而第一个的 Promise
 * 再也不会 resolve（`await openPath` 就永远挂在那儿）。所以这里串成一条链，
 * 问完一个再问下一个。
 */
let askQueue = Promise.resolve();

function askSystemOpen(path, why) {
  const run = () => askSystemOpenNow(path, why);
  const p = askQueue.then(run, run);
  askQueue = p.catch(() => { /* 一次问崩了不能拖住后面排队的 */ });
  return p;
}

async function askSystemOpenNow(path, why) {
  const reason = {
    pdf: tt('本程序不内置 PDF 阅读器。'),
    office: tt('本程序不直接打开 Office 文档。'),
    archive: tt('本程序还打不开这种压缩包。'),
    media: tt('本程序不内置音视频播放器。'),
    font: tt('本程序不内置字体预览。'),
    binary: tt('本程序不显示二进制文件的内容。'),
  }[why] || tt('本程序打不开这个文件。');

  /* 正文用 DOM 拼（textContent）：文件名里带 < > & 的时候，拼 HTML 会被当标签，
     路径里这些都是合法字符。 */
  const body = document.createElement('div');
  const nameEl = document.createElement('div');
  nameEl.className = 'dlg-text dlg-name';
  nameEl.textContent = be.baseName(path);
  const whyEl = document.createElement('div');
  whyEl.className = 'dlg-text';
  whyEl.textContent = reason + tt('要交给系统里默认关联的程序打开吗？');
  body.append(nameEl, whyEl);

  const r = await dialog({
    title: tt('用系统程序打开？'),
    body,
    buttons: [
      { id: 'ok', label: tt('用系统程序打开'), primary: true, key: 'Y' },
      { id: 'cancel', label: tt('取消'), key: 'N' },
    ],
  });
  if (r !== 'ok') return false;
  try {
    await be.openExternal(path);
    addRecent(path);
    return true;
  } catch (e) {
    dialog({ title: tt('无法打开'), body: errText(e) });
    return false;
  }
}

/**
 * 开一个查看器标签：只读，没有正文。
 *
 * content 故意留空 —— isDirty 是「content !== savedContent」，空对空恒不脏，
 * 于是自动保存、关标签确认、草稿这些路径天然绕开它，不用到处加判断。
 * 真正的数据在 t.viewer 里：探测结果 + 归档的浏览状态（当前目录/筛选/条目）。
 */
function newViewerTab(info) {
  const t = createTab(info.name, '', info.path);
  t.viewer = { info, entries: null, prefix: '', filter: '', entry: null };
  t.mode = 'viewer';
  t.readonly = true;
  t.mtime = info.mtime ? info.mtime * 1000 : null;
  tabs.push(t);
  activate(t.id);
  syncWatches();
  addRecent(info.path);
  return t;
}

async function openFileDialog() {
  const p = await be.pickFile();
  if (p) openPath(p);
}

async function saveTab(t = activeTab(), saveAs = false, opts = {}) {
  if (!t) return false;
  /* 查看器是只读的：Ctrl+S 在这里不该有任何反应，也别去动磁盘上的原文件 */
  if (t.viewer) return false;
  /* 速记没有保存对话框这条路：它的位置是固定的，写就是了 */
  if (t.quickNote) return quickNoteSaveNow(t, saveAs);
  const silent = !!opts.silent;
  if (!t.path || saveAs) {
    const p = await be.pickSavePath(t.path || t.name);
    if (!p) return false;
    t.path = p;
    t.name = be.baseName(p);
    t.external = false;
    currentLang = (t.name.split('.').pop() || '').toLowerCase();
    plain.setLanguage(currentLang);   // 另存为可能改了扩展名，着色要跟着换
    syncWatches();                    // 文件落到了新目录，监听要跟过去
  }
  try {
    t.content = readEditor(t);
    const content = t.eol === 'CRLF' ? t.content.replace(/\r?\n/g, '\r\n') : t.content.replace(/\r\n?/g, '\n');
    /* 覆盖之前先对一眼修改时间：文件被别的程序改过还硬写，就是把对方的改动抹掉。
       自动保存（silent）同样要问——它更不该悄悄覆盖别人的东西 */
    if (!saveAs && t.mtime != null) {
      const cur = await be.fileMtime(t.path).catch(() => null);
      if (cur != null && cur !== t.mtime) {
        const overwrite = await confirmBox(
          tt('文件已被其他程序修改'),
          tt('磁盘上的 <b>{name}</b> 在打开之后被改过，保存会覆盖那些改动。', { name: t.name }),
          tt('仍然覆盖'), tt('取消')
        );
        if (!overwrite) return false;
      }
    }
    /* 落盘之前先留一份旧的：一键格式化、排序去重之后想反悔，
       撤销栈未必翻得回去（还有 8MB 上限），这是最后一道 */
    if (t.savedContent && t.savedContent !== t.content) {
      /* 自动保存走合并窗口，Ctrl+S 是显式里程碑。别拿 silent 代替 auto：
         silent 只管要不要弹「已保存」，别处（安静批量保存）也会用它。 */
      await be.saveHistory(t.path, t.savedContent, !!opts.auto).catch(() => {});
    }
    await be.saveText({ path: t.path, content, encoding: t.encoding, bom: t.bom });
    t.savedContent = t.content;
    t.mtime = await be.fileMtime(t.path).catch(() => t.mtime);
    saveDraft();               // 这个标签干净了，把它从草稿堆里摘掉
    addRecent(t.path);
    updateStatus();
    if (!silent) toast(tt('已保存 {name}', { name: t.name }));
    return true;
  } catch (e) {
    dialog({ title: tt('保存失败'), body: errText(e) });
    return false;
  }
}

const saveTabAs = (t) => saveTab(t, true);

/* ---------------- 速记 ----------------
   一份固定位置的临时笔记：写了就是写了，没有「保存」这个动作。

   它本身仍是普通的 Markdown 标签（能切模式、能导出、能搜索），只有三处不同，
   而这三处正是「速记」与「文档」的分界线：
   · 不进「最近打开」、不进会话恢复 —— 那两处是用户自己管理的文档的地盘；
   · 永远不显示脏标记、关窗不追问 —— 内容随时都在磁盘上（state.js 的 isDirty）；
   · 路径固定、由后端给（应用数据目录下一份），前端不拼、也不要用户选。 */
let quickPath = null;      // 固定路径：问一次后端就记住
let quickTimer = 0;        // 打字 → 落盘的防抖
let quickWarned = false;   // 写失败只弹一次，别让每个字都弹一窗

/** 速记的路径固定，前端不拼。打不开时由调用方决定怎么说 */
async function quickFile() {
  if (!quickPath) quickPath = await be.quickNotePath();
  return quickPath;
}

/** 光标放到速记末尾：临时记录永远是「接着上次往下写」 */
function focusQuickEnd(t) {
  if (!t || activeTab() !== t) return;
  if (t.mode === 'wysiwyg') {
    const last = wys.root.lastElementChild;
    if (last) wys.focusBlock(last, true);
    else wys.root.focus();
  } else if (viewKindOf(t) === 'editor') {
    plain.setSelection(plain.value.length);
    plain.revealOffset(plain.value.length);
    plain.focus();
  }
}

export async function openQuickNote() {
  /* 已经开着就切过去 —— 再开一个同路径的标签，两个编辑器会互相覆盖 */
  const open = tabs.find((t) => t.quickNote);
  if (open) {
    if (!activeTab() || activeTab().id !== open.id) activate(open.id);
    focusQuickEnd(open);
    return open;
  }

  let path;
  try {
    path = await quickFile();
  } catch (e) {
    dialog({ title: tt('速记打不开'), body: errText(e) });
    return null;
  }

  /* 第一次用的时候文件还不存在，那不是错误，是「还没写过」 —— 空着开即可。
     但「文件在、读不出来」（二进制 / 没权限）要明说：那种情况下继续写下去，
     等于把用户原来的笔记盖掉。 */
  let text = '';
  let meta = { encoding: 'UTF-8', bom: false, eol: 'LF' };
  try {
    const r = await be.readText(path);
    text = toLF(r.content);
    meta = { encoding: r.encoding, bom: r.bom, eol: r.eol };
  } catch (e) {
    const exists = await be.fileMtime(path).catch(() => null);
    if (exists != null) {
      dialog({ title: tt('速记打不开'), body: errText(e) });
      return null;
    }
  }

  const t = newTab(be.baseName(path), text, path, { ...meta, quickNote: true });
  t.savedContent = text;      // 刚从磁盘读的，就是「磁盘上的那份」
  renderTabs();
  focusQuickEnd(t);
  return t;
}

/* ---------------- 内置使用手册 ----------------
   内容随程序编译进去（manual.js），不是磁盘上的文件：没有路径、不进会话、
   只允许预览。可关闭，关掉后从「帮助 → 使用手册」随时再开 —— 因为内容随程序走，
   每次打开都是当前这一版的说明，不会出现「用户机器上还留着一份 1.2 的旧手册」。 */
function openManual() {
  const had = tabs.find((x) => x.builtin === 'manual');
  if (had) { activate(had.id); return had; }
  const t = newTab(tt('使用手册.md'), manualDoc(getLang()), null, { builtin: 'manual', mode: 'preview' });
  /* 预览模式下没有编辑入口，也就永远不脏 —— 不会在关窗时被问「要保存吗」 */
  t.savedContent = t.content;
  renderTabs();
  return t;
}

/** 是不是内置文档：不进会话、只读、可关闭（目前只有手册一份） */
const isBuiltin = (t) => !!(t && t.builtin);

function scheduleQuickSave(t) {
  if (!t || !t.quickNote) return;
  clearTimeout(quickTimer);
  quickTimer = setTimeout(() => { flushQuickNote(t); }, 350);
}

/** 立刻落盘。返回 false 表示这次没写成功（调用方决定要不要拦住关闭/退出） */
async function flushQuickNote(t = tabs.find((x) => x.quickNote)) {
  if (!t || !t.quickNote) return true;
  clearTimeout(quickTimer);
  /* 屏幕上那个标签的内容要先从编辑器读回来：编辑器的 flush 是防抖的，
     打完最后一个字就关窗的话，t.content 里还差最后几个字 */
  if (activeTab() === t) t.content = readEditor(t);
  if (t.content === t.savedContent) return true;
  try {
    await be.saveText({ path: t.path, content: t.content, encoding: t.encoding, bom: t.bom });
    t.savedContent = t.content;
    quickWarned = false;
    return true;
  } catch (e) {
    /* 磁盘满、目录被删、文件被占用 —— 这时候沉默才是真的伤人。说一次就够 */
    if (!quickWarned) {
      quickWarned = true;
      dialog({ title: tt('速记没有写进磁盘'), body: errText(e) });
    }
    return false;
  }
}

/** Ctrl+S 落在速记上：不弹保存框（路径是固定的），只把待写的内容落地 */
async function quickNoteSaveNow(t, copy = false) {
  t.content = readEditor(t);
  if (copy) {
    /* 「另存为」对速记意味着「导出一份副本」：绝不能改 t.path，
       否则接下来的自动保存会写到那个副本上，速记本身从此不再更新 */
    const p = await be.pickSavePath(t.name);
    if (!p) return false;
    try {
      await be.saveText({ path: p, content: t.content, encoding: 'UTF-8', bom: false });
      toast(tt('已保存 {name}', { name: be.baseName(p) }));
      return true;
    } catch (e) {
      dialog({ title: tt('保存失败'), body: errText(e) });
      return false;
    }
  }
  const ok = await flushQuickNote(t);
  if (ok) toast(tt('速记已保存'));
  return ok;
}

/** 清空速记。清掉之前先存一份历史快照：这是唯一能反悔的地方 */
async function clearQuickNote() {
  let path;
  try {
    path = await quickFile();
  } catch (e) {
    dialog({ title: tt('速记打不开'), body: errText(e) });
    return;
  }
  const t = tabs.find((x) => x.quickNote);
  if (t) await flushQuickNote(t);
  let old = t ? t.content : '';
  if (!t) {
    try { old = toLF((await be.readText(path)).content); } catch { /* 还没写过 */ }
  }
  if (!old.trim()) { toast(tt('速记本来就是空的')); return; }

  const ok = await confirmBox(
    tt('清空速记'),
    tt('速记里现在的 {n} 个字会被清掉。<br><br>清空之前会留一份到「历史版本」，需要时还能找回。', { n: old.length }),
    tt('清空'), tt('取消')
  );
  if (!ok) return;
  try {
    await be.saveHistory(path, old).catch(() => {});
    await be.saveText({ path, content: '', encoding: 'UTF-8', bom: false });
  } catch (e) {
    dialog({ title: tt('清空失败'), body: errText(e) });
    return;
  }
  if (t) {
    t.content = '';
    t.savedContent = '';
    /* 只在速记**正显示着**的时候才动编辑器。以前这里无条件 setContent('')，
       而 setContent 写的是「当前活动标签」——开着别的文档时清速记，被清空的是
       那个文档（文件没动，但屏幕上的内容没了，接着一保存就真的覆盖掉）。
       不显示时不碰编辑器：t.content 已经置空，标签切过去时自然渲染成空 */
    if (activeTab() === t) setContent('');
    else renderTabs();
    focusQuickEnd(t);
  }
  toast(tt('速记已清空'));
}

/* 我们自己已经确认过一次关闭时，让 close-requested 直接放行，避免二次弹窗 */
let forceClose = false;
/* 选了「不保存退出」：连草稿兜底也跳过（beforeunload 里的 saveDraft 要看它） */
let discardOnQuit = false;

/* 退出前把**所有**标签看一遍。以前只检查活动标签：开三个未命名文档各写一段，
   退出时只有一个进了草稿，其余静默消失。
   返回：false=取消；'discard'=不保存退出（调用方须跳过 saveDraft）；true=正常放行。 */
async function confirmQuit() {
  /* 它不在「未保存」名单里（速记永远算干净），所以必须单独收尾 —— 否则那 350ms
     防抖窗口里打下的最后几个字会随着窗口一起消失，而且不会有任何提示 */
  await flushQuickNote();
  const dirty = tabs.filter(isDirty);
  if (!dirty.length) return true;
  const names = dirty.map((t) => `<b>${t.name}</b>`).join('、');
  const noPath = dirty.filter((t) => !t.path).length;
  const r = await dialog({
    title: tt('还有未保存的内容'),
    body: tt('{n} 个标签有未保存的修改：{names}。', { n: dirty.length, names })
      /* 不再补一句「要如何处理？」：下面三个按钮就是三个答案，
         再问一遍等于让用户把同一件事读两遍 */
      + (noPath ? tt('<br><br>其中 {n} 个还没保存过文件：「全部保存并退出」会把它们存成草稿，下次启动还能恢复；「不保存退出」会一并丢弃。', { n: noPath }) : ''),
    buttons: [
      { id: 'save', label: tt('全部保存并退出'), primary: true, key: 'Y' },
      { id: 'discard', label: tt('不保存退出'), key: 'N' },
      { id: 'cancel', label: tt('取消'), key: 'Esc' },
    ],
  });
  if (r === 'cancel') return false;
  if (r === 'discard') return 'discard';
  await saveAllQuiet(dirty);
  return true;
}

/** 统一的「确认完、准备关窗」收尾：discard 时连草稿也不留 */
function finishQuit(ok) {
  if (ok === 'discard') discardOnQuit = true;
  else saveDraft();
  forceClose = true;
  /* 拆出去的窗口挂在这个进程上，主窗口一关就再也回不去了（内容也不落盘），
     一起收掉，别留一扇点了没反应的裸窗口 */
  be.closeTearoffWindows().catch(() => {});
}

/* 批量保存不能走 saveTab()：它靠 readEditor(t) 取内容，而那只对屏幕上那个
   标签成立，拿去写别的文件就是把 A 的正文灌进 B。这里统一用各标签自己的
   t.content（切走时已经同步过）。写不进去的（文件被外部改过 / 权限不足）
   不阻塞退出，交给草稿兜底。 */
async function saveAllQuiet(list) {
  for (const t of list) {
    if (!t.path) continue;
    try {
      const cur = await be.fileMtime(t.path).catch(() => null);
      if (t.mtime != null && cur != null && cur !== t.mtime) continue;   // 被别处改过，不覆盖
      const content = t.eol === 'CRLF'
        ? t.content.replace(/\r?\n/g, '\r\n')
        : t.content.replace(/\r\n?/g, '\n');
      await be.saveText({ path: t.path, content, encoding: t.encoding, bom: t.bom });
      t.savedContent = t.content;
      /* 基准时间要取**写完之后**的。写之前采到的那个 cur 已经是旧的了，拿它当基准
         等于每次批量保存都埋一个「磁盘变了」的假信号，下次切窗口回来就弹窗自问自答。 */
      t.mtime = await be.fileMtime(t.path).catch(() => cur);
    } catch { /* 留给草稿 */ }
  }
  renderTabs();
  updateStatus();
}

async function closeTab(id) {
  const t = tabs.find((x) => x.id === id);
  if (!t) return;
  /* 内置手册可以关：内容随程序走，关掉后从「帮助 → 使用手册」随时再开。
     它永远是预览模式、savedContent 等于 content，所以不会弹「要保存吗」。 */
  /* 钉住的标签连自己都关不掉（右键里的「关闭」已变灰，这里兜住 × 之外的
     中键、Ctrl+W 和菜单「文件→关闭」）。要关先取消钉住，这是钉住的意思是全部。 */
  if (t.ding) {
    toast(tt('「{name}」已钉住，先取消钉住才能关闭', { name: tabLabel(t) }));
    return;
  }
  /* 速记的改动是防抖写盘的，关得比 350ms 快就还没落地 —— 先写完再关 */
  if (t.quickNote) await flushQuickNote(t);
  if (isDirty(t)) {
    persistCurrentView();
    const r = await dialog({
      title: tt('未保存的修改'),
      body: tt('<b>{name}</b> 有未保存的修改。', { name: t.name }),
      buttons: [
        { id: 'save', label: tt('保存'), primary: true, key: 'Y' },
        { id: 'discard', label: tt('不保存'), key: 'N' },
        { id: 'cancel', label: tt('取消'), key: 'Esc' },
      ],
    });
    if (r === 'cancel') return;
    if (r === 'save' && !(await saveTab(t))) return;
  }
  const wasActive = activeTab() && activeTab().id === id;
  /* 关之前先落账，而且要赶在 removeTab 之前 —— removeTab 会把活动标签换成下一个，
     那之后的 persistCurrentView 看到的是新标签 + 旧 DOM */
  if (wasActive) persistCurrentView();
  removeTab(id);
  syncWatches();
  if (!tabs.length) { newTab(untitledName('md'), ''); return; }
  activate(wasActive ? activeTab().id : (activeTab() || tabs[tabs.length - 1]).id);
}

function addRecent(path) {
  /* 速记不进「最近打开」：它有专门入口（Ctrl+Shift+M / 侧栏顶部），
     塞进来只是噪音；而它又是**自动保存**的 —— 每敲一个字 saveTab 都会走到这里，
     不挡的话「最近打开」会被同一个速记路径反复顶到第一位，
     真正想找的文件反而被挤下去。顺手把历史遗留的条目一起滤掉。 */
  if (!path || (quickPath && path === quickPath)) return;
  const list = LS.get('recent', []).filter((p) => p !== path && !(quickPath && p === quickPath));
  list.unshift(path);
  LS.set('recent', list.slice(0, 12));
}

/** 文件菜单里的「最近打开」：文件名当主文字，所在目录当右侧小字（只留末级目录名） */
function recentMenuItems() {
  const list = LS.get('recent', []).filter(Boolean).slice(0, 6);
  if (!list.length) return [];
  const items = list.map((p) => ({
    label: be.baseName(p) || p,
    hint: p,
    kbd: (be.dirName(p).split(/[\\/]/).pop() || '').slice(0, 16),
    action: () => openPath(p),
  }));
  items.push({ id: 'clearRecent', label: tt('清除记录') });
  return [{ sep: true }, { head: tt('最近打开') }, ...items];
}

/* ---------------- 内容读写 ---------------- */
/* 内存里的内容统一 LF 表示。磁盘上的 CRLF 只留在 t.eol 这个标记上，保存时按它写回
   （saveTab 已有 normalize）。不这样做的话，模式切换时 readEditor 序列化出的 LF
   会和 savedContent 里的 CRLF 对不上 —— 刚打开、一个字没动的文件立刻亮脏标记，
   只能靠保存一次才消掉。 */
const toLF = (s) => s.replace(/\r\n?/g, '\n');

/** 从当前视图读回内容（保证不丢编辑） */
function readEditor(t) {
  if (!t) return '';
  if (t.mode === 'wysiwyg') return wys.toMarkdown();
  if (viewKindOf(t) === 'editor') return plain.value;
  return t.content;
}

function setContent(text, opts = {}) {
  const t = activeTab();
  if (!t) return;
  t.content = text;
  if (t.mode === 'wysiwyg') renderWys(text, opts.caret);
  else plain.value = text;
  schedulePreview();
  scheduleStats();     // 大文档下全文字数统计不便宜，走防抖不挡打开
  scheduleOutline();   // 大纲同理：提取 + 上万按钮的构建不挡打开
  scheduleDraft();
  updateStatus();
  syncPropBar();       // 刷新/外部改动会把 YAML 头换掉，属性条要跟着换
}

function onEditorInput() {
  const t = activeTab();
  if (!t) return;
  t.content = plain.value;
  /* 文档改过之后，视图高亮的字符区间已被 CM6 映射过；存回标签，
     否则下次切模式重放旧区间，黄底会整段漂走。 */
  t.viewMarks = plain.viewMarks;
  schedulePreview();
  refreshStats();
  updateOutline();
  scheduleDraft();
  scheduleAutoSave();
  scheduleQuickSave(t);
  updateStatus();
}

function surround(marker) {
  const t = activeTab();
  if (!t) return;
  if (t.mode === 'wysiwyg') { wys.wrapInline(marker); return; }
  if (t.mode !== 'edit') { toast(tt('预览模式下不能编辑')); return; }
  const { from, to } = plain.selection;
  const sel = plain.selectedText;
  const next = plain.value.slice(0, from) + marker + sel + marker + plain.value.slice(to);
  setContent(next);
  plain.setSelection(from + marker.length, from + marker.length + sel.length);
  plain.focus();
}

/* ---------------- 高亮（==文字== / <mark>） ----------------
   两个方向都要能走：右键点一次标上，再点一次取消。
   所见即所得交给 wys.toggleMark()（它自己认 <mark>）；编辑模式在源码上加 / 脱
   两个 `==`，光标按「刚才是脱掉了标记还是加上了标记」重新算。 */

/** 选区是不是已经标亮了 —— 右键菜单据此决定显示「高亮」还是「取消高亮」 */
function selectionHighlighted() {
  const t = activeTab();
  if (!t) return false;
  /* 非 Markdown 文件没有 == 语法：高亮是编辑区里的视图标记，得问 CM6 的装饰。
     落到下面「源码里有没有 ==」那段会出事 —— 代码文件里写个 a == b，
     菜单就永远显示「取消高亮」。 */
  if (detectKind(t.name) !== 'md') {
    if (t.mode !== 'edit') return false;
    const { from, to } = plain.selection;
    return to > from && plain.hasViewMark(from, to);
  }
  if (t.mode === 'wysiwyg') {
    const s = window.getSelection();
    if (!s || !s.rangeCount) return false;
    const elOf = (n) => n && (n.nodeType === 1 ? n : n.parentElement);
    /* 两端都看：拖选一个高亮词时，起点往往停在前一个文本节点的末尾 */
    return !!((elOf(s.anchorNode) && elOf(s.anchorNode).closest('mark'))
      || (elOf(s.focusNode) && elOf(s.focusNode).closest('mark')));
  }
  const { from, to } = plain.selection;
  if (to <= from) return false;
  const v = plain.value;
  const sel = v.slice(from, to);
  return (v.slice(from - 2, from) === '==' && v.slice(to, to + 2) === '==')
    || (sel.startsWith('==') && sel.endsWith('==') && sel.length > 4);
}

function toggleHighlight() {
  const t = activeTab();
  if (!t) return;
  /* 非 Markdown 文件：== 不是这些文件的语法，写进去只会多两个不渲染的字符
     （用户看到的「只有前后出现 ==，并没有显示高亮」）。改成只给选区挂一层
     视图装饰，当场显示黄底、再点一次取消，文件内容一个字节都不动。 */
  if (detectKind(t.name) !== 'md') {
    if (t.mode !== 'edit') { toast(tt('预览模式下不能编辑')); return; }
    const { from, to } = plain.selection;
    if (to <= from) { toast(tt('先选中要标亮的文字')); return; }
    const r = plain.toggleViewMark(from, to);
    t.viewMarks = plain.viewMarks;
    toast(r === 'on' ? tt('已高亮') : tt('已取消高亮'));
    return;
  }
  if (t.mode === 'wysiwyg') {
    const r = wys.toggleMark();
    if (!r) toast(tt('先选中同一段里要标亮的文字'));
    else toast(r === 'on' ? tt('已高亮') : tt('已取消高亮'));
    return;
  }
  if (t.mode !== 'edit') { toast(tt('预览模式下不能编辑')); return; }
  const { from, to } = plain.selection;
  if (to <= from) { toast(tt('先选中要标亮的文字')); return; }
  const v = plain.value;
  const sel = v.slice(from, to);
  /* 三种「已经标过」的情形都要能脱掉：标记在选区里、在选区外两侧、
     以及选区正好含标记（三击选中整行）。漏掉哪一种都会出现 `====` 四连。 */
  const inner = sel.startsWith('==') && sel.endsWith('==') && sel.length > 4;
  const outer = !inner && v.slice(from - 2, from) === '==' && v.slice(to, to + 2) === '==';
  let next;
  let at;
  let len;
  if (inner) {
    const core = v.slice(from + 2, to - 2);
    next = v.slice(0, from) + core + v.slice(to);
    at = from; len = core.length;
  } else if (outer) {
    next = v.slice(0, from - 2) + sel + v.slice(to + 2);
    at = from - 2; len = sel.length;
  } else {
    next = v.slice(0, from) + '==' + sel + '==' + v.slice(to);
    at = from + 2; len = sel.length;
  }
  if (next === v) return;
  setContent(next);
  plain.setSelection(at, at + len);
  plain.focus();
  toast(inner || outer ? tt('已取消高亮') : tt('已高亮'));
}

/* ---------------- 高亮重复行 ----------------
   纯视图动作，不动文档。编辑模式标在「行」上（CM6 的行装饰），所见即所得标在
   「块」上 —— 代码块是「一个块十行」，行级标记在 DOM 里落不下去。
   文档一改标记就作废：行号会漂，重新映射只会越标越错。 */

/** 出现不止一次的行的行号（1 起；忽略首尾空白，空行不算重复） */
function dupLineNumbers(text) {
  const lines = String(text).split('\n');
  const count = new Map();
  for (const l of lines) {
    const k = l.trim();
    if (k) count.set(k, (count.get(k) || 0) + 1);
  }
  const out = [];
  lines.forEach((l, i) => {
    const k = l.trim();
    if (k && count.get(k) > 1) out.push(i + 1);
  });
  return out;
}

function dupPainted() {
  const t = activeTab();
  if (!t) return false;
  return t.mode === 'wysiwyg' ? !!wys.dupOn : !!plain.hasDupHighlight;
}

function toggleDupLines() {
  const t = activeTab();
  if (!t) return;
  if (dupPainted()) {
    if (t.mode === 'wysiwyg') wys.clearDuplicates(); else plain.clearDupLines();
    toast(tt('已取消重复行高亮'));
    return;
  }
  if (t.mode === 'wysiwyg') {
    const n = wys.paintDuplicates();
    toast(n ? tt('已高亮 {n} 处重复内容', { n }) : tt('没有重复内容'));
    return;
  }
  if (t.mode !== 'edit') { toast(tt('请切换到编辑模式（Ctrl+2）再用')); return; }
  const nums = dupLineNumbers(plain.value);
  if (!nums.length) { toast(tt('没有重复行')); return; }
  plain.setDupLines(nums);
  toast(tt('已高亮 {n} 行重复内容', { n: nums.length }));
}

function requireEditMode() {
  const t = activeTab();
  if (!t) return false;
  if (t.mode === 'preview') { toast(tt('预览模式下不能编辑，请切换到编辑模式')); return false; }
  return true;
}
/** 块级格式命令只在「所见即所得」模式下有意义 */
function wysCmd(fn) {
  const t = activeTab();
  if (!t) return;
  if (t.mode !== 'wysiwyg') { toast(tt('该操作请在「所见即所得」模式下使用')); return; }
  fn(wys);
}

/**
 * 文档色板。⛔ 别拿主题变量（--red-11 之类）当文档色：那会随主题变，
 * 写进文件的就不是一个确定的颜色了。这里全是写死的值，挑选标准是
 * 「在浅色纸面 #ffffff 上对比度 ≥ 4.5:1」；深色主题由 CSS 统一提亮一档
 * （见 styles.css 里那两条 filter）。加色前先用对比度算一遍，别凭眼睛。
 */
const TEXT_COLORS = [
  { key: '红', hex: '#ce2c31' },
  { key: '橙', hex: '#cc4e00' },
  { key: '琥珀', hex: '#ab6400' },
  { key: '绿', hex: '#218358' },
  { key: '青', hex: '#008573' },
  { key: '蓝', hex: '#0d74ce' },
  { key: '紫', hex: '#6550b9' },
  { key: '品红', hex: '#8145b5' },
  { key: '灰', hex: '#545a62' },
];

/* 字号档位：四档快选（小注 / 略小 / 略大 / 小标题）。原来的六档里 17、24 和
   相邻档只差 3~4px，排在一行就是「十个按钮互相挤」—— 精确值交给旁边的步进器，
   档位只留一眼能分的四档。
   两头有硬边：10 是白名单下限，48 是「再大就不像正文了」的那条线。
   ⚠️ 文件格式本身认到 96px（别的编辑器写的要能正常显示），这把尺子只管输入 */
const TEXT_SIZES = [12, 14, 20, 28];
const TEXT_SIZE_MIN = 10;
const TEXT_SIZE_MAX = 48;

/** 块级对齐（段落 / 标题）。列表、引用、表格没有这个概念，给一句说明就够 */
function alignBlock(align) {
  wysCmd((w) => {
    const n = w.setBlockAlign(align);
    if (!n) { toast(tt('列表、引用和表格没有对齐设置')); return; }
    const word = { left: tt('左对齐'), center: tt('居中'), right: tt('右对齐') };
    toast(align ? tt('这一段已{how}', { how: word[align] }) : tt('这一段已取消对齐'));
  });
}

/** 给选中的文字改颜色 / 字号 */
function spanStyle(patch) {
  wysCmd((w) => {
    if (!w.applySpanStyle(patch)) toast(tt('请先选中要改的文字'));
  });
}

/** 选区当前的颜色与字号（色板 / 字号档的点亮依据） */
function spanStyleNow() {
  return wys && wys.currentSpanStyle ? wys.currentSpanStyle() : { color: '', size: 0 };
}

/* 右键菜单打开那一刻的选区。步进器要抢焦点才打得进字，而命令是照着
   window 的当前选区干活的 —— 进菜单前先存一份，提交时还回去。
   （药丸那一排不用存：它们的 mousedown 被 preventDefault 挡住，选区根本没丢） */
let wysMenuRange = null;

/** 步进器提交：还选区 → 改字号 → 把新选区存回来给下一次点。
 *  0 是「回正文大小」，不能跟 10px 的下限混为一谈 —— 夹之前先放过它 */
function applyTextSize(px) {
  const raw = Math.max(0, Math.round(Number(px) || 0));
  const v = raw === 0 ? 0 : Math.max(TEXT_SIZE_MIN, Math.min(TEXT_SIZE_MAX, raw));
  if (wysMenuRange) { try { restoreRange(wysMenuRange); } catch { /* 节点换代了就别硬塞 */ } }
  wysCmd((w) => {
    if (!w.applySpanStyle({ size: v })) { toast(tt('请先选中要改的文字')); return; }
    /* 重新包过 span，旧 range 指着的节点已经换代 —— 存新的。
       applySpanStyle 重建完会把选区落回新 span 上，所以这一步拿到的是好的 */
    const again = saveRange();
    if (again && !again.collapsed) wysMenuRange = again;
  });
}
/** 当前块的对齐；null = 这个块不支持对齐（菜单据此不摆那一行） */
function alignNow() {
  return wys && wys.currentAlign ? wys.currentAlign() : null;
}
/** 光标处的图片对齐；null = 光标不在图片上 */
function imageAlignNow() {
  return wys && wys.currentImageAlign ? wys.currentImageAlign() : null;
}
/** 图片对齐：落点是 alt 后缀，和段落对齐是两套（各自在别的编辑器里退化最轻） */
function imageAlign(align) {
  wysCmd((w) => {
    /* 成功不用提示：图片当场挪位，看得见 */
    if (!w.setImageAlign(align)) toast(tt('请把光标放到图片上'));
  });
}

/* ---------------- 图片放大预览（灯箱） ----------------
   所见即所得 / 预览里双击图片弹出，铺满窗口看大图；点任意处、× 或 Esc 关闭。
   不是「用系统程序打开」—— 只想看清一张图时不该等外部看图器启动。 */
let imgLightbox = null;
function closeImageLightbox() {
  if (!imgLightbox) return;
  window.removeEventListener('keydown', imgLightbox.onKey, true);
  imgLightbox.el.remove();
  imgLightbox = null;
}

function openImageLightbox(src, alt = '') {
  if (!src) return;
  closeImageLightbox();
  const box = document.createElement('div');
  box.className = 'img-lb';
  box.setAttribute('role', 'dialog');
  box.setAttribute('aria-modal', 'true');
  box.setAttribute('aria-label', alt || tt('图片'));
  box.title = tt('关闭');
  const img = document.createElement('img');
  img.className = 'img-lb-img';
  img.src = src;
  img.alt = alt;
  img.draggable = false;
  const x = document.createElement('button');
  x.type = 'button';
  x.className = 'img-lb-x';
  x.title = tt('关闭');
  x.setAttribute('aria-label', tt('关闭'));
  x.innerHTML = '<svg class="ico" aria-hidden="true"><use href="#i-x" /></svg>';
  box.append(img, x);
  const onKey = (e) => {
    if (e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    closeImageLightbox();
  };
  box.addEventListener('click', (e) => {
    e.preventDefault();
    closeImageLightbox();
  });
  window.addEventListener('keydown', onKey, true);
  document.body.appendChild(box);
  imgLightbox = { el: box, onKey };
}

/** 表格列对齐 */
function alignColumn(w, align) {
  if (!w.isInTable()) { toast(tt('请先把光标放进表格')); return; }
  w.setColAlign(align);
  const alignWord = { left: tt('左对齐'), center: tt('居中'), right: tt('右对齐') };
  toast(align ? tt('本列已{how}', { how: alignWord[align] }) : tt('本列已取消对齐'));
}

/** 调整当前块缩进（列表改层级、引用改嵌套深度） */
function shiftIndent(delta) {
  wysCmd((w) => {
    const b = w.currentBlock();
    if (!b) return;
    const n = Math.max(0, Math.min(6, (+b.dataset.indent || 0) + delta));
    if (b.dataset.type === 'bq') w.setQuoteLevel(b, n);
    else if (b.dataset.type === 'li') w.setIndent(b, n);
  });
}

/** 自定大小的插入表格 */
function tablePrompt() {
  const t = activeTab();
  if (!t) return;
  if (t.mode !== 'wysiwyg') { toast(tt('插入表格请在「所见即所得」模式下使用')); return; }
  const saved = saveRange();
  const box = document.createElement('div');
  box.innerHTML = '<div class="dlg-text">' + tt('行数（含表头）与列数：') + '</div>'
    + '<div class="dlg-row">'
    + '<input class="dlg-input" id="tblRows" value="3">'
    + '<span>' + tt('行') + '</span>'
    + '<input class="dlg-input" id="tblCols" value="3">'
    + '<span>' + tt('列') + '</span>'
    + '</div>';
  dialog({ title: tt('插入表格'), body: box, buttons: [{ id: 'ok', label: tt('插入'), primary: true }, { id: 'cancel', label: tt('取消') }] })
    .then((r) => {
      if (r !== 'ok') return;
      const rows = Math.max(1, Math.min(20, parseInt(document.getElementById('tblRows').value, 10) || 3));
      const cols = Math.max(1, Math.min(12, parseInt(document.getElementById('tblCols').value, 10) || 3));
      restoreRange(saved);
      wysCmd((w) => w.insertTable(rows, cols));
    });
  setTimeout(() => document.getElementById('tblRows')?.select(), 40);
}

/** 插入链接 */
function linkPrompt() {
  const t = activeTab();
  if (!t) return;
  if (t.mode !== 'wysiwyg') { toast(tt('插入链接请在「所见即所得」模式下使用')); return; }
  const saved = saveRange();
  const box = document.createElement('div');
  box.innerHTML = '<div class="dlg-text">' + tt('链接地址：') + '</div><input class="dlg-input" id="linkInput" value="https://">';
  dialog({ title: tt('插入链接'), body: box, buttons: [{ id: 'ok', label: tt('插入'), primary: true }, { id: 'cancel', label: tt('取消') }] })
    .then((r) => {
      if (r !== 'ok') return;
      const v = document.getElementById('linkInput').value.trim();
      if (!v || v === 'https://') return;
      restoreRange(saved);
      wys.applyLink(v);
    });
  setTimeout(() => document.getElementById('linkInput')?.select(), 40);
}

/**
 * 插入图片。两条路：
 *   · 本地图片 → 复制到文档同目录 assets/，写相对路径（文档连 assets 一起拷走还能显示）
 *   · 网络地址 → 原样写进 src
 * 未保存的文档没有「同目录」，先让用户存盘，否则图片只能落成绝对路径，换台机器就断。
 */
async function imagePrompt() {
  const t = activeTab();
  if (!t) return;
  if (t.mode !== 'wysiwyg') { toast(tt('插入图片请在「所见即所得」模式下使用')); return; }
  const saved = saveRange();
  const pick = await dialog({
    title: tt('插入图片'),
    body: tt('本地图片会复制到文档同目录的 <b>assets/</b> 下，用相对路径引用；也可以直接给一个网络地址。'),
    buttons: [
      { id: 'local', label: tt('选择本地图片…'), primary: true },
      { id: 'url', label: tt('网络地址…') },
      { id: 'cancel', label: tt('取消') },
    ],
  });

  if (pick === 'local') {
    if (!t.path) { toast(tt('请先保存文档，图片要放进它同目录的 assets/')); return; }
    const src = await be.pickImage();
    if (!src) return;
    try {
      const rel = await be.copyImageToAssets(src, t.path);
      restoreRange(saved);
      wys.insertImage(rel, '');
      toast(tt('图片已复制到 assets/'));
    } catch (e) {
      toast(tt('插入失败：') + e);
    }
    return;
  }

  if (pick === 'url') {
    const box = document.createElement('div');
    box.innerHTML = '<div class="dlg-text">' + tt('图片地址：') + '</div><input class="dlg-input" id="imgInput" value="https://">';
    const ok = await dialog({ title: tt('图片地址'), body: box, buttons: [{ id: 'ok', label: tt('插入'), primary: true }, { id: 'cancel', label: tt('取消') }] });
    if (ok !== 'ok') return;
    const url = document.getElementById('imgInput').value.trim();
    if (!url || url === 'https://') return;
    restoreRange(saved);
    wys.insertImage(url, '');
  }
}

/** 把相对路径的图片引用插到当前光标：所见即所得插 <img>，编辑模式插 ![](…) */
function placeImageRef(rel) {
  const t = activeTab();
  if (!t) return;
  if (t.mode === 'wysiwyg') wys.insertImage(rel, '');
  else plain.insertText(`![](${rel})`);
}

/**
 * 剪贴板截图 / 拖进来的图片文件 → 落盘到文档同目录 assets/ → 按当前模式插入引用。
 * 未保存的文档没有「同目录」，直接提示先存盘：图片落成绝对路径换台机器就断。
 */
async function insertImageFromFile(file) {
  const t = activeTab();
  if (!t) return;
  if (!t.path) { toast(tt('请先保存文档，图片要放进它同目录的 assets/')); return; }
  if (t.readonly) { toast(tt('当前标签是只读的')); return; }
  try {
    const ext = (String(file.type || '').split('/')[1] || 'png').replace(/^jpeg$/, 'jpg');
    const bytes = new Uint8Array(await file.arrayBuffer());
    const rel = await be.saveImageBytes(t.path, bytes, ext);
    // 截图这类没有文件名，alt 留空即可（Markdown 里就是 ![](assets/x.png)）
    placeImageRef(rel);
    toast(tt('图片已存入 assets/'));
  } catch (e) {
    toast(tt('插入图片失败：') + e);
  }
}

/* ---------------- 目录 ---------------- */

/** 标题文字进方括号前要清掉会截断链接语法的字符 */
const tocLabel = (s) => s.replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim() || tt('（无标题）');

/**
 * 插入目录：扫一遍标题，按层级缩进成 Markdown 列表。
 * 锚点用的是一套和渲染时完全相同的 slug 规则，所以 [标题](#slug) 在预览里能直接跳。
 * 位置：光标在第一块就插到文首，否则插在光标所在块之后。
 */
function insertToc() {
  const t = activeTab();
  if (!t) return;
  if (t.mode === 'preview') { toast(tt('预览模式是只读的，Ctrl+1 或 Ctrl+2 之后再插入')); return; }
  const heads = outlineFromMarkdown(readEditor(t));
  if (!heads.length) { toast(tt('这篇还没有标题，先用 # 写几行小标题')); return; }
  const slugs = headingSlugs(heads.map((h) => h.text));
  const min = Math.min(...heads.map((h) => h.level));
  const md = heads
    .map((h, i) => `${'  '.repeat(Math.max(0, h.level - min))}- [${tocLabel(h.text)}](#${slugs[i]})`)
    .join('\n');
  if (canWys()) {
    const b = wys.currentBlock();
    wys.insertMarkdown(md, !!(b && b === wys.root.firstElementChild));
  } else {
    plain.insertText(md + '\n');
  }
  toast(tt('已插入目录：{n} 个标题', { n: heads.length }));
}

/** 跳文档内锚点：目录里的 [标题](#slug) 走这条 */
function gotoAnchor(href) {
  const slug = decodeURIComponent(String(href).slice(1));
  if (!slug) return;
  const t = activeTab();
  if (!t) return;
  const esc = window.CSS && CSS.escape ? CSS.escape(slug) : slug.replace(/["\\]/g, '\\$&');

  if (t.mode === 'preview') {
    const node = el.preview.querySelector(`[id="${slug.replace(/["\\]/g, '\\$&')}"]`) || el.preview.querySelector('#' + esc);
    if (node) node.scrollIntoView({ block: 'start', behavior: 'smooth' });
    else toast(tt('找不到这一节'));
    return;
  }
  if (canWys()) {
    const block = wys.findHeadingBySlug(slug);
    if (!block) { toast(tt('找不到这一节')); return; }
    wys.focusBlock(block);
    block.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }
  // 编辑模式：源码里数一下第几个标题，再滚到那一行
  const heads = outlineFromMarkdown(plain.value);
  const i = headingSlugs(heads.map((h) => h.text)).indexOf(slug);
  if (i < 0) { toast(tt('找不到这一节')); return; }
  plain.scrollToLine(heads[i].line + 1);
}

/** Ctrl/⌘+点击正文里的链接：外链交给系统浏览器，相对路径当文件打开 */
async function openExternal(href) {
  const u = String(href || '').trim();
  if (!u) return;
  if (/^(https?:|mailto:|tel:)/i.test(u)) {
    try {
      const { openUrl } = await import('../vendor/plugin-opener/dist-js/index.js');
      await openUrl(u);
    } catch { toast(tt('无法打开链接')); }
    return;
  }
  if (u.startsWith('#')) { gotoAnchor(u); return; }
  const t = activeTab();
  const base = t && t.path ? be.dirName(t.path) : '';
  const p = /^([a-zA-Z]:[\\/]|[\\/])/.test(u) ? u : `${base}/${u}`;
  try { await openPath(p); } catch { toast(tt('打不开：') + p); }
}

/* ---------------- 新建文档：先选类型 ----------------
 * 类型清单来自 langs.js 的注册表（那里加一门语言，这里自动多一格）。
 * 最后一格是「自定义」：填任何扩展名都能建，认不出的扩展名按纯文本处理，
 * 不会因为「不在列表里」而拦住用户。
 */
const newTypes = () => newDocTypes().map((ty) => ({ ...ty, name: tt(ty.label) }));

/** 自定义扩展名归一：去掉前导点、只留一个词、小写；非法返回 '' */
function normExt(raw) {
  const s = String(raw || '').trim().replace(/^\.+/, '').toLowerCase();
  return /^[a-z0-9][a-z0-9_+-]{0,15}$/.test(s) ? s : '';
}

/** 新建文档的名字：连开三个不该都叫「未命名.md」——重名时依次加序号 */
function untitledName(ext) {
  return freeUntitledName(tabs.map((t) => t.name), ext);
}

/** 建一个空文档。非 Markdown 的类型只会开放编辑 / 预览两种模式（普通编辑器）。 */
function createNew(ext = 'md') {
  settings.lastNewExt = ext;
  saveSettings();
  newTab(untitledName(ext), '');
}

/** 新建入口：类型网格。点一下直接开；焦点默认停在「上次用过的那一格」，
 *  方向键随便走，回车建的是焦点那一格 */
async function newFilePrompt() {
  const box = document.createElement('div');
  box.className = 'new-types';
  const last = settings.lastNewExt || 'md';
  const types = newTypes();
  const cells = [];
  types.forEach((ty) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'new-type' + (ty.ext === last ? ' active' : '');
    b.dataset.dialogClose = ty.ext;
    b.innerHTML = `<b>${ty.name}</b><small>.${ty.ext}</small>`;
    box.appendChild(b);
    cells.push(b);
  });
  /* 上次用的是哪个类型，焦点就先落哪一格 */
  let cur = Math.max(0, types.findIndex((ty) => ty.ext === last));

  /* 自定义：填扩展名 → 建「未命名.<ext>」。按钮默认不可点，
     输入合法之后才挂 data-dialog-close（dialog 的点击代理靠它收尾） */
  const custom = document.createElement('div');
  custom.className = 'new-custom';
  const input = document.createElement('input');
  input.className = 'new-ext';
  input.type = 'text';
  input.spellcheck = false;
  input.maxLength = 16;
  input.placeholder = tt('自定义扩展名，如 r / kt / jsonl');
  input.setAttribute('aria-label', tt('自定义扩展名'));
  const go = document.createElement('button');
  go.type = 'button';
  go.className = 'new-go';
  go.textContent = tt('创建');
  go.disabled = true;
  const sync = () => {
    const ext = normExt(input.value);
    go.disabled = !ext;
    if (ext) go.dataset.dialogClose = ext; else delete go.dataset.dialogClose;
    go.title = ext ? tt('新建 .{ext} 文档', { ext }) : '';
  };
  input.addEventListener('input', sync);
  input.addEventListener('keydown', (e) => {
    /* 回车只认这一格：dialog 的全局 Enter 会去点主按钮，那会建上次的类型 */
    if (e.key === 'Enter' && !go.disabled) { e.preventDefault(); e.stopPropagation(); go.click(); }
  });
  custom.append(input, go);
  box.appendChild(custom);

  /* 方向键走格子。三件事必须一起做才成「一个可用的面板」：
     1) 列数从实际布局量出来，别写死 2 —— 换个宽度布局就变了，写死必错；
     2) 焦点用 roving tabindex 管 —— 28 个类型全留在 Tab 链上的话，
        想跳过这个面板要按二十八下 Tab；
     3) 最后一行再按 ↓ 落进自定义输入框，在输入框按 ↑ 回到网格 —— 它们是
        同一块面板的上下两半，方向键不该在中间断掉。←→ 在输入框里是光标
        在走，绝不能抢。 */
  const cols = () => {
    const top = cells[0].offsetTop;
    let n = 0;
    while (n < cells.length && cells[n].offsetTop === top) n++;
    return Math.max(1, n);
  };
  const focusCell = (i) => {
    cur = Math.max(0, Math.min(cells.length - 1, i));
    cells.forEach((c, j) => { c.tabIndex = j === cur ? 0 : -1; });
    cells[cur].focus();
  };
  cells.forEach((c, i) => {
    c.tabIndex = i === cur ? 0 : -1;
    c.addEventListener('keydown', (e) => {
      const n = cols();
      const col = i % n;
      let to = null;
      if (e.key === 'ArrowLeft' && col > 0) to = i - 1;
      else if (e.key === 'ArrowRight' && col < n - 1 && i + 1 < cells.length) to = i + 1;
      else if (e.key === 'ArrowUp' && i - n >= 0) to = i - n;
      else if (e.key === 'ArrowDown') to = i + n < cells.length ? i + n : -1;  /* -1 = 输入框 */
      else if (e.key === 'Home') to = 0;
      else if (e.key === 'End') to = cells.length - 1;
      else return;                     /* 回车/空格交给按钮自己的默认动作 */
      e.preventDefault();
      if (to === -1) input.focus(); else focusCell(to);
    });
  });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowUp' && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey) {
      e.preventDefault();
      focusCell(cur);
    }
  });

  const picked = await dialog({
    title: tt('新建文档'),
    body: box,
    focus: cells[cur],
    buttons: [
      { id: last, label: tt('新建 {type}', { type: types.find((t) => t.ext === last)?.name || 'Markdown' }), primary: true },
      { id: 'cancel', label: tt('取消') },
    ],
  });
  if (!picked || picked === 'cancel') return;
  createNew(picked);
}

/* 对话框会抢走焦点，动手前把编辑区选区存下来 */
function saveRange() {
  const sel = window.getSelection();
  return sel && sel.rangeCount ? sel.getRangeAt(0).cloneRange() : null;
}

function restoreRange(r) {
  if (!r) return;
  const sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(r);
}

/** 对全文或选区做整段替换的通用入口 */
function transformText(fn, label) {
  const t = activeTab();
  if (!t || !requireEditMode()) return;
  if (t.mode === 'wysiwyg') {
    const md = wys.toMarkdown();
    setContent(fn(md));
    renderWys(fn(md));
    toast(tt('{op}已应用', { op: label }));
    updateStatus();
    return;
  }
  const { from: s, to: e } = plain.selection;
  const hasSel = e > s;
  const content = plain.value;
  const target = hasSel ? content.slice(s, e) : content;
  const backup = content;
  const out = fn(target);
  const next = hasSel ? content.slice(0, s) + out + content.slice(e) : out;
  if (next === backup) { toast(tt('内容没有变化')); return; }
  setContent(next);
  if (hasSel) plain.setSelection(s, s + out.length);
  undoToast(tt('{op}已应用（{scope}）', { op: label, scope: hasSel ? tt('选区') : tt('全文') }), backup);
}

async function formatDoc() {
  const t = activeTab();
  if (!t || !requireEditMode()) return;
  t.content = readEditor(t);
  const kind = detectKind(t.name);
  const backup = t.content;
  try {
    /* 格式化引擎按需加载（2 MB 的 prettier），第一次按会多等一拍 */
    const r = await formatByKind(kind, t.content, t.name);
    if (r.text === t.content) {
      toast(r.forced ? tt('原文有语法错误，且没有可调整的空白') : tt('已经是最佳格式，无需调整'));
      return;
    }
    setContent(r.text);
    /* 宽松 / 兜底路径要在提示里说清楚用了哪条路；语法错误的行列只报出来，
       不 gotoLine —— 重新排版后行号已经变了，把光标送过去反而会误导。 */
    const bits = [...(r.notes || [])];
    if (r.error && r.error.line) {
      bits.push(tt('第 {line} 行第 {col} 列', { line: r.error.line, col: r.error.col }));
    }
    const notes = bits.length ? `（${bits.join('、')}）` : '';
    undoToast(tt('已格式化{notes}', { notes }), backup);
  } catch (e) {
    /* 语法错误已经在 formatByKind 里兜住了；能到这里只剩「引擎加载失败」
       这类真故障，值得弹框，但不再拿「文件有语法错误」去冤枉文本。 */
    const msg = String((e && e.message) || e)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    dialog({ title: tt('无法格式化'), body: `<span style="font-family:var(--font-mono);font-size:12px">${msg}</span>` });
  }
}

function undoToast(msg, backup) {
  const wrap = document.getElementById('toasts');
  const box = document.createElement('div');
  box.className = 'toast';
  box.style.cssText = 'display:flex;align-items:center;gap:12px;pointer-events:auto';
  const span = document.createElement('span');
  span.textContent = msg;
  const btn = document.createElement('button');
  btn.textContent = tt('撤销');
  btn.style.cssText = 'border:none;background:var(--accent-solid);color:var(--accent-fg);border-radius:var(--r-1);padding:2px 8px;font-size:var(--fs-1);cursor:pointer';
  btn.onclick = () => { setContent(backup); box.remove(); toast(tt('已撤销')); };
  box.append(span, btn);
  wrap.appendChild(box);
  setTimeout(() => { box.style.opacity = '0'; setTimeout(() => box.remove(), 300); }, 6000);
}

/* ---------------- 查找替换 ---------------- */
/* 两套匹配结果：
     · 编辑模式查的是 Markdown 源码，位置就是字符偏移；
     · 所见即所得查的是渲染后的 DOM，位置是「第几个块 + 块内偏移」。
   以前在所见即所得按 Ctrl+F 会被强行踢到编辑模式——查个词结果模式没了，
   现在两套并存，替换才需要回源码（改 DOM 会破坏行内样式）。 */
const find = { matches: [], index: 0, dom: false };

/* 输入框按内容长高：一行起步，插了换行就多一行，到四行封顶后内部滚动。
   查找框改成 textarea 是为了能看见换行——单行 input 里塞不进换行符，
   用户根本无从判断自己查的是「两个词」还是「跨行」。 */
function autoGrow(ta) {
  if (!ta) return;
  const MAX = 88;                       // ≈ 四行
  ta.style.height = 'auto';
  const h = Math.min(MAX, ta.scrollHeight || 26);
  ta.style.height = `${h}px`;
  ta.style.overflowY = (ta.scrollHeight || 0) > MAX ? 'auto' : 'hidden';
}

/* 在光标处插一个换行。IE 时代的 execCommand 不用管，textarea 手动切最稳 */
function insertNewlineIn(ta) {
  const a = ta.selectionStart ?? ta.value.length;
  const b = ta.selectionEnd ?? a;
  ta.value = `${ta.value.slice(0, a)}\n${ta.value.slice(b)}`;
  ta.selectionStart = a + 1;
  ta.selectionEnd = a + 1;
  autoGrow(ta);
  ta.dispatchEvent(new Event('input', { bubbles: true }));
  ta.focus();
}

/* 折叠 = 只查找，展开 = 多一行替换。箭头转 90°，和展开语义一致 */
function setFindExpanded(on) {
  el.findbar.classList.toggle('expanded', !!on);
  $('findReplaceRow').classList.toggle('hidden', !on);
  $('findExpand').setAttribute('aria-expanded', on ? 'true' : 'false');
  $('findExpand').title = on ? tt('收起替换（Ctrl+F）') : tt('展开替换（Ctrl+H）');
  if (on) autoGrow($('replaceInput'));
}

/**
 * 文本对比改成独立窗口：两栏并排 + 侧边预览条，塞在主窗口的浮层里
 * 宽度永远不够（两栏各要 600 起步）。
 * 不在打开时自动填左侧：想比的是哪两个文件，只有用户自己知道 ——
 * 把当前文件塞进左槽只会让人先把它清掉。两侧都空着，选文件或直接粘文本。
 */
function openCompareWindow() {
  be.openCompareWindow(null, null).catch((e) => toast(tt('打不开对比窗口：') + e));
}

/**
 * @param {boolean} [expand] true 展开替换行 / false 收起 / 不传则保持现状
 *   ——Ctrl+F 只管聚焦，不该把用户已经展开的替换行收回去。
 */
function openFind(expand) {
  const t = activeTab();
  if (!t) return;
  /* 查看器里没有可查找的文本（归档内部有自己的筛选框）。
     静默不响应比弹一条「不能查找」好 —— 用户只是误按了 Ctrl+F。 */
  if (t.viewer) return;
  el.findbar.classList.remove('hidden');
  if (expand != null) setFindExpanded(expand);
  // 「选区内」只在真的选了东西时才可用，否则勾了也没意义还让人困惑
  const sel = viewKindOf(t) === 'editor' ? plain.selectedText : '';
  $('findScope').disabled = !sel;
  if (!sel) $('findScope').checked = false;
  // 选中的文字直接填进查找框（含换行也行，跨块匹配现在支持）
  if (sel && sel.length <= 500) $('findInput').value = sel;
  autoGrow($('findInput'));
  $('findInput').focus();
  $('findInput').select();
  runFind();
}

function buildRegex() {
  const q = $('findInput').value;
  if (!q) return null;
  const flags = 'g' + ($('findCase').checked ? '' : 'i');
  if ($('findRegex').checked) {
    try { return new RegExp(q, flags); } catch { return null; }
  }
  let src = q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  /* 整词：只在查询串的头/尾是 ASCII 单词字符时加边界。
     中文没有词边界这回事（"标题" 匹配到 "副标题" 是正常的），
     硬套 \b 只会让中文查询永远匹配不到。 */
  if ($('findWord').checked) {
    if (/^\w/.test(q)) src = '(?<!\\w)' + src;
    if (/\w$/.test(q)) src += '(?!\\w)';
  }
  return new RegExp(src, flags);
}

function setFindCount() {
  $('findCount').textContent = `${find.matches.length ? find.index + 1 : 0}/${find.matches.length}`;
}

/* 在所见即所得里改字之后，旧的高亮范围已经错位。
   停手 300ms 重算一次（DOM 模式下重算不碰选区，不会打断输入）。 */
let findRefreshTimer = 0;
function scheduleFindRefresh() {
  if (!find.dom || el.findbar.classList.contains('hidden')) return;
  clearTimeout(findRefreshTimer);
  findRefreshTimer = setTimeout(() => {
    if (el.findbar.classList.contains('hidden') || !find.dom) return;
    runFind();
  }, 300);
}

function runFind() {
  const t = activeTab();
  const re = buildRegex();
  const prevIndex = find.index;
  find.matches = [];
  find.index = 0;
  if (!t || !re) { setFindCount(); clearFindMarks(); return; }

  /* 预览也是「渲染后的 DOM」：匹配必须按**看得见的文字**算，不能拿 md 源码的
     偏移去套（`**粗**` 在预览里只剩「粗」两个字）。以前预览落进下面的源码分支，
     匹配数得出来、高亮却画不到预览上，表现就是「预览模式搜不到内容」。
     非 md 的预览是只读编辑器，不算这一类 —— 它走源码分支（CM6 的高亮照旧）。 */
  const view = viewKindOf(t);
  if (view === 'wys' || view === 'preview') {
    find.dom = true;
    if (view === 'wys' && wys.virtual) {
      /* 视口模式：匹配在块模型上算（DOM 里只有窗口内容），
         跳转时再把对应块搬进窗口、由 DOM 现算高亮范围 */
      find.model = true;
      find.matches = wys.findMatches(re) || [];
    } else {
      find.model = false;
      find.matches = domfind.findInDom(view === 'wys' ? el.wysiwyg : el.preview, re);
    }
    // 编辑正文触发的刷新不要把人踢回第一处匹配
    find.index = Math.min(prevIndex, Math.max(0, find.matches.length - 1));
  } else {
    find.dom = false;
    const sel = plain.selection;
    const onlySel = $('findScope').checked && sel.to > sel.from;
    let m;
    re.lastIndex = 0;
    while ((m = re.exec(t.content))) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      const a = m.index;
      const b = a + m[0].length;
      if (!onlySel || (a >= sel.from && b <= sel.to)) find.matches.push([a, b]);
      if (find.matches.length > 5000) break;
    }
    // 从光标位置往后数，避免每次都从头开始跳
    const pos = plain.selection.from;
    const idx = find.matches.findIndex(([a]) => a >= pos);
    find.index = idx < 0 ? 0 : idx;
  }
  setFindCount();
  if (find.matches.length) locateMatch();
  else clearFindMarks();
}

function locateMatch() {
  const t = activeTab();
  if (!t || !find.matches.length) return;
  if (find.dom) {
    // 渲染后的两种视图都不靠选区表示命中，标志留着会把 CM6 的选区也染黄
    delete document.body.dataset.find;
    // 高亮交给 CSS Custom Highlight，不动 DOM —— contenteditable 里插 <mark> 会毁掉光标
    if (find.model) {
      const m = find.matches[find.index];
      if (m) wys.scrollToBlockIndex(m.block, true);
      // 只画窗口内的：窗口外的匹配没有 DOM，无法建 Range
      domfind.paint(domfind.findInDom(el.wysiwyg, buildRegex()), -1);
      return;
    }
    domfind.paint(find.matches, find.index);
    domfind.scrollTo(find.matches[find.index], t.mode === 'wysiwyg' ? el.wysiwyg : el.preview);
    return;
  }
  const [a, b] = find.matches[find.index] || [];
  if (a == null) return;
  /* 源码模式也要标出**全部**匹配：只把当前一处置成选区的话，一屏十几个命中也只有
     一个带颜色，看起来就像没高亮（用户 2026-11-30 报的就是这个）。
     装饰一次别铺太多：长文档能到几千处，取当前命中前后各一千条就够了 ——
     视口外的本来也看不见，铺满只会让每次跳转都重排一遍。 */
  let list = find.matches.map(([s, e]) => ({ from: s, to: e }));
  let ci = find.index;
  const CAP = 2000;
  if (list.length > CAP) {
    const start = Math.max(0, Math.min(list.length - CAP, find.index - CAP / 2));
    list = list.slice(start, start + CAP);
    ci = find.index - start;
  }
  plain.setFindHits(list, ci);
  /* 当前命中在源码模式就是那段选区（替换要靠它），而选区层会把装饰底色盖掉 ——
     挂个标志，让 styles.css 把选区层换成和 .cm-find-cur 同一块实底。 */
  document.body.dataset.find = '1';
  /* 不抢焦点：查找框每敲一个字都会走到这里，revealOffset 一 focus 查找框就失焦，
     表现就是「输入一个字符后再也打不进字」。选区照设，跳转照做。 */
  plain.revealOffset(a, b, { focus: false });
  updateStatus();
}

function findStep(dir) {
  if (!find.matches.length) { runFind(); return; }
  find.index = (find.index + dir + find.matches.length) % find.matches.length;
  setFindCount();
  locateMatch();
}

/** 替换要先回到编辑模式：在渲染后的 DOM 上改字会丢行内样式 */
async function switchToEditForReplace() {
  const t = activeTab();
  if (!t || t.mode !== 'wysiwyg') return true;
  const go = await confirmBox(
    tt('替换需要编辑模式'),
    tt('这一处匹配跨越了加粗、链接这类格式，在所见即所得里直接改会把它们弄乱。<br><br>切到编辑模式（Ctrl+2）继续替换？'),
    tt('切换并替换'), tt('取消')
  );
  if (!go) return false;
  setMode('edit', { fromActivate: true });
  runFind();
  return true;
}

/**
 * 所见即所得里就地替换一处：命中落在同一个文本节点内时直接改这个节点。
 * 行内样式（加粗 / 链接 / 行内代码）是节点边界，没被劈开就不会坏，
 * 改完 flush 一次让 md 重新序列化即可——比弹窗逼用户切模式顺手得多。
 * 命中劈开了一个 <strong> 时才返回 false，交给上层走「切到编辑模式」。
 * @param {boolean} [quiet] 批量时先攒着，最后统一 flush
 */
function replaceInDom(match, rep, quiet) {
  const r = domfind.rangeFor(match);
  if (!r || r.startContainer !== r.endContainer) return false;
  r.deleteContents();
  r.insertNode(document.createTextNode(rep));
  if (!quiet) {
    wys.hCoalesce = false;   // 一次替换 = 一步撤销
    wys.flush();
  }
  return true;
}

async function replaceOne() {
  const t = activeTab();
  if (!t || !find.matches.length) return;
  const rep = $('replaceInput').value;
  /* 预览是渲染结果：在这里改 DOM 回不到正文（也没法从 DOM 反推源码）。
     点「替换」就是要改文档，切到编辑模式再做 —— 顺带告诉用户视图为什么变了。 */
  if (t.mode === 'preview') {
    toast(tt('替换需要编辑模式'));
    setMode('edit', { fromActivate: true });
    runFind();
    if (!find.matches.length) return;
  }
  if (find.dom) {
    if (replaceInDom(find.matches[find.index], rep)) { runFind(); return; }
    if (!(await switchToEditForReplace())) return;
    if (!find.matches.length) return;
  }
  if (find.dom || !find.matches.length) return;
  const [a, b] = find.matches[find.index];
  setContent(t.content.slice(0, a) + rep + t.content.slice(b));
  runFind();
}

async function replaceAll() {
  const t = activeTab();
  if (!t) return;
  const rep = $('replaceInput').value;

  /* 预览同上：批量替换也得回编辑模式（源码里替换，预览随后重渲染）。 */
  if (t.mode === 'preview') {
    toast(tt('替换需要编辑模式'));
    setMode('edit', { fromActivate: true });
    runFind();
    if (!find.matches.length) { toast(tt('没有找到匹配项')); return; }
  }

  /* 所见即所得：从后往前就地替换，前面的偏移不会被改动影响。
     跨格式的那几处单独数出来，一个都不剩才不必退回编辑模式。 */
  if (find.dom) {
    const list = find.matches.slice();
    let ok = 0;
    for (let i = list.length - 1; i >= 0; i--) {
      if (replaceInDom(list[i], rep, true)) ok++;
    }
    if (ok) {
      wys.hCoalesce = false;
      wys.flush();
      runFind();
    }
    const rest = list.length - ok;
    if (!list.length) { toast(tt('没有找到匹配项')); return; }
    if (rest) toast(tt('已替换 {ok} 处；另有 {rest} 处跨越了格式，请切到编辑模式处理', { ok, rest }));
    else toast(tt('已替换 {n} 处', { n: ok }));
    return;
  }

  if (!(await switchToEditForReplace())) return;
  const re = buildRegex();
  if (!re) return;
  const sel = plain.selection;
  const onlySel = $('findScope').checked && sel.to > sel.from;
  let n = 0;
  if (onlySel) {
    // 只动选区那一段，前后原样拼回去（选区外的同名文字不该被牵连）
    const body = t.content.slice(sel.from, sel.to).replace(re, () => (n++, rep));
    if (!n) { toast(tt('选区内没有匹配项')); return; }
    setContent(t.content.slice(0, sel.from) + body + t.content.slice(sel.to));
  } else {
    const next = t.content.replace(re, () => (n++, rep));
    if (!n) { toast(tt('没有找到匹配项')); return; }
    setContent(next);
  }
  toast(tt('已替换 {n} 处', { n }));
  runFind();
}

/* 清掉两种视图上的查找痕迹：DOM 那边是 Custom Highlight，源码那边是 CM6 装饰，
   再加一个「当前命中靠选区表示」的标志。三处必须一起清，漏一个就会留下
   一块高亮或者一片染黄的选区。 */
function clearFindMarks() {
  domfind.clear();
  plain.clearFindHits();
  delete document.body.dataset.find;
}

function closeFind() {
  /* 焦点在查找栏里时关掉它，等于把人晾在半空：接着打字没反应。
     所以收起来之前先把焦点还给正文（点 ×、按 Esc 都走这里）。 */
  const hadFocus = el.findbar.contains(document.activeElement);
  el.findbar.classList.add('hidden');
  clearFindMarks();
  find.matches = [];
  if (!hadFocus) return;
  const t = activeTab();
  if (!t) return;
  /* 关查找条时焦点还给正文，但不能让这次 focus 把编辑区滚回顶部：
     查找刚滚到命中处，focus 会把光标（还留在原处）重新滚进视野 ——
     表现就是「一关搜索框页面跳回开头」。preventScroll 之外再兜一手
     scrollTop（个别宿主仍会同步滚），两步都不动文档内容。 */
  if (t.mode === 'wysiwyg') {
    const top = el.wysiwyg.scrollTop;
    el.wysiwyg.focus({ preventScroll: true });
    if (el.wysiwyg.scrollTop !== top) el.wysiwyg.scrollTop = top;
  } else if (viewKindOf(t) === 'editor') {
    const top = plain.scrollTop;
    plain.focus();
    if (plain.scrollTop !== top) plain.scrollTop = top;
  }
}

/** 拖进来的图片文件：走「复制到 assets」那条路，和「插入图片」对话框一致 */
async function insertImageFromPath(p) {
  const t = activeTab();
  if (!t) return false;
  if (!t.path) { toast(tt('请先保存文档，图片要放进它同目录的 assets/')); return true; }
  try {
    const rel = await be.copyImageToAssets(p, t.path);
    placeImageRef(rel);
    toast(tt('图片已存入 assets/'));
  } catch (e) {
    toast(tt('插入图片失败：') + e);
  }
  return true;
}

/* ---------------- 拖拽 / 分栏 ---------------- */

/** 拖入提示：原生通道下 WebView2 不再把外部拖放转成 HTML5 事件，页面收不到
    dragover —— 没有这层提示，用户拖到窗口上只会看到光标变成「禁止」，以为不支持 */
let dropHintEl = null;
/** 文件树拖入目标（文件夹 / 根）的显示名：去掉尾部分隔符取最后一段；盘符根用原文 */
function dropDirName(dir) {
  const t = String(dir || '').replace(/[\\/]+$/, '');
  return t.split(/[\\/]/).pop() || String(dir || '');
}
/** 外部拖入的落点：`treeDir` 非空表示松手会复制进这个文件夹（而不是插图片/开文档） */
function showDropHint(paths, treeDir) {
  if (!dropHintEl) {
    dropHintEl = document.createElement('div');
    dropHintEl.className = 'drop-hint hidden';
    dropHintEl.appendChild(document.createElement('div')).className = 'drop-hint-box';
    document.body.appendChild(dropHintEl);
  }
  let txt;
  if (treeDir) txt = tt('松手复制到「{name}」', { name: dropDirName(treeDir) });
  else {
    const imgs = (paths || []).filter((p) => be.isImagePath(p));
    const all = (paths || []).length;
    txt = all && imgs.length === all ? tt('松手插入图片') : tt('松手打开文件');
  }
  dropHintEl.firstChild.textContent = txt;
  dropHintEl.classList.remove('hidden');
}
/** 原生拖放事件的 position 是「相对 webview 客户区的物理像素」（wry: ScreenToClient），
    DOM 坐标是 CSS 像素 —— 125%/150% 缩放下就是两倍关系，要除以 devicePixelRatio。
    拿不到 position（旧平台 / 老接口）返回 null，退回原来的整窗行为 */
function dragCssPoint(payload) {
  const pos = payload && payload.position;
  if (!pos) return null;
  const x = Array.isArray(pos) ? pos[0] : pos.x;
  const y = Array.isArray(pos) ? pos[1] : pos.y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const dpr = window.devicePixelRatio || 1;
  return { x: x / dpr, y: y / dpr };
}
function hideDropHint() {
  if (dropHintEl) dropHintEl.classList.add('hidden');
}

/** 松手后按扩展名分流：图片进 assets/，其余按文档打开（多个文件 = 多个标签） */
async function dropPaths(paths) {
  const list = (paths || []).filter(Boolean);
  if (!list.length) return;
  /* 拖进来的可能是**文件夹**：那是「把这个目录加进侧栏」，不是「打开这个文件」。
     以前一律当文档 openPath，目录必然读失败 —— 界面上就是「拖了没反应」。 */
  const flags = await Promise.all(list.map((p) => be.isDir(p).catch(() => false)));
  const dirs = list.filter((_, i) => flags[i]);
  const rest = list.filter((_, i) => !flags[i]);
  if (dirs.length) {
    revealSidebar('files');
    let added = 0;
    for (const d of dirs) if (await tree.addRoot(d)) added++;
    toast(added ? tt('已添加 {n} 个文件夹', { n: added }) : tt('这些文件夹已经在列表里了'));
  }
  const imgs = rest.filter((p) => be.isImagePath(p));
  const docs = rest.filter((p) => !be.isImagePath(p));
  if (imgs.length) {
    const t = activeTab();
    if (!t || t.mode === 'preview') toast(tt('预览模式是只读的，Ctrl+1 或 Ctrl+2 之后再插入'));
    else for (const p of imgs) await insertImageFromPath(p);
  }
  for (const p of docs) await openPath(p);
}

/**
 * 文件拖放。窗口配置开着 dragDropEnabled（Tauri 默认值），wry 只在**注册了原生
 * 处理器**时才把 WebView2 的 AllowExternalDrop 关掉（wry-0.57.0/src/webview2/mod.rs:155），
 * 外部拖放于是全部走 onDragDropEvent 给我们**真实磁盘路径** —— 这正是「拖个 .md
 * 进来直接打开」和「拖图片保留原文件名」需要的东西。
 * 以前这里反过来设了 false：那样文件只是普通的 HTML5 drop，dataTransfer.files
 * 有字节没有路径，只能处理图片，拖文档进来啥也做不了。
 * 下面那条 DOM 分支保留作兜底（万一原生通道没注册上），标签内部拖拽换位不带
 * files，不会被它误拦。
 */
function setupDrop() {
  document.addEventListener('dragover', (e) => { e.preventDefault(); });
  document.addEventListener('drop', async (e) => {
    const files = [...((e.dataTransfer && e.dataTransfer.files) || [])];
    if (!files.length) return;   // 标签拖拽换位这类内部拖动有自己的处理器，别插手
    e.preventDefault();          // 后面的 await 之前必须落定，否则默认行为（导航到文件）会跑掉
    const t = activeTab();
    if (!t) return;
    if (t.mode === 'preview') { toast(tt('预览模式是只读的，Ctrl+1 或 Ctrl+2 之后再插入')); return; }
    const imgs = files.filter((f) => /^image\//.test(f.type));
    if (!imgs.length) { toast(tt('拖进来的不是图片；要打开文档请用「文件 → 打开」')); return; }
    for (const f of imgs) await insertImageFromFile(f);
  });

  import('../vendor/api/webview.js').then(({ getCurrentWebview }) => {
    /* 拖到文件树的文件夹行上 = 复制进那个目录（源文件不动）；其它位置仍是
       「图片进 assets/、文档打开、文件夹加进侧栏」的老分流 */
    let dragPaths = [];
    const treeDirAt = (p) => {
      const pt = dragCssPoint(p);
      return pt ? tree.extDropDirAt(pt.x, pt.y) : '';
    };
    const hover = (p) => {
      const pt = dragCssPoint(p);
      const dir = pt ? tree.paintExtDrop(pt.x, pt.y) : '';
      if (!pt || !dir) tree.clearExtDrop();
      showDropHint(dragPaths, dir);
      return dir;
    };
    getCurrentWebview().onDragDropEvent((ev) => {
      const p = ev.payload || {};
      if (p.type === 'enter') {
        dragPaths = p.paths || [];
        hover(p);
        return;
      }
      if (p.type === 'over') { hover(p); return; }
      const dropDir = p.type === 'drop' ? treeDirAt(p) : '';
      tree.clearExtDrop();
      hideDropHint();                       // leave 和 drop 都要收掉提示与高亮
      if (p.type === 'drop') {
        const list = p.paths || dragPaths;
        if (dropDir) tree.copyInto(dropDir, list);
        else dropPaths(list);
      }
    });
  }).catch(() => {});
}

function setupSplitters() {
  let dragging = null;
  el.mid.addEventListener('mousedown', (e) => { dragging = 'mid'; e.preventDefault(); });
  el.outlineSplitter.addEventListener('mousedown', (e) => { dragging = 'outline'; e.preventDefault(); });
  window.addEventListener('mousemove', (e) => {
    if (!dragging) return;
    document.body.style.cursor = 'col-resize';
    if (dragging === 'outline') {
      el.outlinePane.style.width = Math.max(140, Math.min(420, e.clientX)) + 'px';
    } else {
      const ws = el.workspace.getBoundingClientRect();
      const w = Math.max(240, ws.right - e.clientX);
      el.previewPane.style.flex = `0 0 ${w}px`;
    }
  });
  window.addEventListener('mouseup', () => { dragging = null; document.body.style.cursor = ''; });
  el.mid.addEventListener('dblclick', () => { el.previewPane.style.flex = '1'; });
}

/* ---------------- 其它命令 ---------------- */
function zoom(d) {
  settings.fontSize = Math.max(11, Math.min(24, Math.round((settings.fontSize + d) * 2) / 2));
  saveSettings();
  applyFont();
}

function applyFont() {
  const s = settings.fontSize;
  document.documentElement.style.setProperty('--fs-editor', s + 'px');
  el.preview.style.fontSize = s + 1.5 + 'px';
  el.wysiwyg.style.fontSize = s + 1.5 + 'px';
  applyReadWidth();
  refreshStats();
}

/* 正文栏宽：只写用户值 --rw，真正生效的 --read-measure 由 CSS 派生
   （专注模式要在用户值上乘 0.92，写死在这里就没法两者同时成立）。
   宽度不够时 CSS 的 max(--read-gutter, …) 会自动退回固定留白，不需要 JS 兜。 */
const READ_W_MIN = 560;
const READ_W_MAX = 1600;
const READ_W_STEP = 40;

function applyReadWidth() {
  const raw = Number(settings.readWidth) || DEFAULTS.readWidth;
  const w = Math.min(READ_W_MAX, Math.max(READ_W_MIN, raw));
  document.documentElement.style.setProperty('--rw', w + 'px');
}

/* 行显示模式（自动换行 / 不换行）。
   一条全局偏好、三个视图共用：编辑区是 CodeMirror 的 Compartment，预览与
   所见即所得靠 body[data-nowrap] 的 CSS（换行是浏览器默认，不换行才要额外声明）。
   用 toggleAttribute 而不是写 dataset.nowrap=''：空串属性同样会被 [data-nowrap]
   匹配，等于「开着也在不换行」。 */
function applyWrap() {
  const on = settings.wrap !== false;
  document.body.toggleAttribute('data-nowrap', !on);
  plain.setWrap(on);
}

function gotoLinePrompt() {
  const t = activeTab();
  if (!t) return;
  const total = t.content.split('\n').length;
  const box = document.createElement('div');
  box.innerHTML = `<div class="dlg-text">${tt('跳到第几行（1 – {total}）：', { total })}</div>
    <input class="dlg-input" id="gotoInput" value="1">`;
  dialog({ title: tt('跳转到行'), body: box, buttons: [{ id: 'ok', label: tt('跳转'), primary: true }, { id: 'cancel', label: tt('取消') }] })
    .then((r) => {
      if (r !== 'ok') return;
      const n = parseInt(document.getElementById('gotoInput').value, 10);
      if (n >= 1) gotoLine(n - 1);
    });
  setTimeout(() => document.getElementById('gotoInput')?.select(), 40);
}

/* 历史版本：快照住在应用数据目录，回滚一律「开成新标签」或「写回编辑器」，
   这个文件在按 Ctrl+S 之前一个字都不会变 */
function showHistoryPanel() {
  const t = activeTab();
  if (!t) return;
  if (!t.path) { toast(tt('这个文件还没保存过，没有历史版本')); return; }
  showHistoryForPath(t.path, t.name);
}

/* 按路径列历史版本：文件树右键点进来的文件可能压根没打开（没有标签），
   面板只认 path，不认「当前标签」。没有编辑目标时只给「查看」，不摆「恢复」——
   写回编辑器必须落到一个明确的标签上，不能写到用户没看着的文件里。 */
function showHistoryForPath(path, name) {
  const display = name || String(path).split(/[\\/]/).pop() || '';
  const cur = activeTab();
  showHistory({
    path,
    allowApply: !!cur && cur.path === path,
    onOpen: ({ text, time }) => {
      const d = new Date(time);
      const stamp = `${d.getMonth() + 1}-${String(d.getDate()).padStart(2, '0')} `
        + `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      newTab(tt('历史版本：{name}', { name: display }), text, null);
      toast(tt('已打开 {when} 的版本，要留下就「另存为」', { when: stamp }));
    },
    onApply: (text) => {
      const t = activeTab();
      if (!t || t.path !== path) return;   // 面板开着时用户换了标签
      t.content = text;
      setContent(text);
      updateStatus();
      toast(tt('已写回编辑器，按 Ctrl+S 才会改动文件'));
    },
  });
}

function cycleEol() {
  const t = activeTab();
  if (!t) return;
  t.eol = t.eol === 'LF' ? 'CRLF' : 'LF';
  el.stEOL.textContent = t.eol;
  toast(tt('换行符：{eol}（保存时生效）', { eol: t.eol }));
}

function changeEncoding() {
  const t = activeTab();
  if (!t) return;
  const box = document.createElement('div');
  box.innerHTML = `<div class="enc-now"><span>${tt('当前编码：')}</span><b>${t.encoding}</b>${t.bom ? `<em>${tt('（含 BOM）')}</em>` : ''}</div>
    <div class="dlg-label">${tt('以其它编码重新解读当前文件')}</div>
    <div class="enc-opts">${['UTF-8', 'GBK', 'UTF-16LE'].map((e) => `<button class="mini" data-reopen="${e}" ${t.path ? '' : 'disabled'}>${tt('按 {enc} 重新打开', { enc: e })}</button>`).join('')}</div>
    <div class="dlg-label">${tt('保存时使用编码')}</div>
    <div class="enc-opts enc-save">${['UTF-8', 'GBK', 'UTF-16LE'].map((e) => `<button class="mini${e === t.encoding ? ' primary' : ''}" data-saveenc="${e}">${e}</button>`).join('')}</div>
    <label class="enc-bom"><input type="checkbox" id="bomChk" ${t.bom ? 'checked' : ''}> ${tt('保存时写入 BOM')}</label>`;
  dialog({ title: tt('文件编码'), body: box, buttons: [{ id: 'cancel', label: tt('关闭') }] });
  setTimeout(() => {
    $('dlgBody').querySelectorAll('[data-saveenc]').forEach((b) => {
      b.onclick = () => {
        t.encoding = b.dataset.saveenc;
        t.bom = $('bomChk').checked;
        el.stEncoding.textContent = t.encoding + (t.bom ? ' BOM' : '');
        $('dlgOverlay').classList.add('hidden');
        toast(tt('保存编码：{enc}，保存后生效', { enc: t.encoding }));
      };
    });
    $('dlgBody').querySelectorAll('[data-reopen]').forEach((b) => {
      b.onclick = async () => {
        const enc = b.dataset.reopen;
        try {
          const r = await be.readTextAs(t.path, enc);
          setContent(r);
          t.encoding = enc;
          t.bom = false;
          el.stEncoding.textContent = enc;
          $('dlgOverlay').classList.add('hidden');
          toast(tt('已按 {enc} 重新解读', { enc }));
        } catch (e) { toast(tt('重新解读失败')); }
      };
    });
  }, 30);
}

async function reloadCurrent() {
  const t = activeTab();
  if (!t || !t.path) { toast(tt('当前标签没有对应文件')); return; }
  if (isDirty(t) && !(await confirmBox(tt('重新载入'), tt('当前有未保存的修改，重新载入会丢弃它们。继续？')))) return;
  const r = await be.readText(t.path);
  t.encoding = r.encoding;
  t.eol = r.eol;
  t.bom = r.bom;
  setContent(r.content);
  t.savedContent = r.content;
  updateStatus();
  toast(tt('已重新载入'));
}

function showWordCount() {
  const t = activeTab();
  if (!t) return;
  const text = readEditor(t) || t.content;
  const chars = text.length;
  const noSpace = text.replace(/\s/g, '').length;
  const cjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const words = (text.match(/[A-Za-z0-9_'-]+/g) || []).length;
  const lines = text.split('\n').length;
  const paras = text.split(/\n\s*\n/).filter((p) => p.trim()).length;
  const minutes = Math.max(1, Math.ceil(cjk / 350 + words / 200));
  dialog({
    title: tt('字数统计'),
    body: `<table class="kbd-table">
      <tr><td>${tt('行数')}</td><td>${lines}</td></tr>
      <tr><td>${tt('段落')}</td><td>${paras}</td></tr>
      <tr><td>${tt('字符（含空格）')}</td><td>${chars}</td></tr>
      <tr><td>${tt('字符（不含空格）')}</td><td>${noSpace}</td></tr>
      <tr><td>${tt('中文汉字')}</td><td>${cjk}</td></tr>
      <tr><td>${tt('英文单词')}</td><td>${words}</td></tr>
      <tr><td>${tt('预计阅读')}</td><td>${tt('约 {n} 分钟', { n: minutes })}</td></tr>
    </table>`,
  });
}

/* 版本号从 tauri.conf.json 读（编译期注入），不在这里写死 ——
   写死就等于每次发版都要记得改第二处，迟早对不上 */
async function showAbout() {
  const v = (await be.appVersion()) || '—';
  dialog({
    title: tt('关于 EZNotepad'),
    body: `<div class="dlg-text">
      <p style="margin-top:0"><b>EZNotepad</b> ${tt('版本 {v}', { v })}</p>
      <p>${tt('简单、轻量、好用：把 Markdown 写作、纯文本编辑和文件对比收在一个窗口里，免安装、不联网。')}</p>
      <p style="color:var(--fg-faint);font-size:12px">${tt('文件只在本机读写，不向任何服务器发送内容。')}</p>
    </div>`,
  });
}

/* ---------------- 自绘菜单 / 窗口按钮 ---------------- */
/** 当前可编辑元素：所见即所得是 contenteditable，纯文本是 CM6 的容器 */
function editTarget() {
  const t = activeTab();
  if (t && t.mode === 'wysiwyg') return el.wysiwyg;
  return el.editor;
}

/** 当前编辑器还能不能撤销 / 重做。工具栏按钮和菜单项都靠它决定要不要变灰 */
function canUndo() {
  const t = activeTab();
  if (!t) return false;
  if (t.mode === 'wysiwyg') return wys.canUndo();
  if (t.mode === 'edit') return plain.canUndo();
  return false;
}

function canRedo() {
  const t = activeTab();
  if (!t) return false;
  if (t.mode === 'wysiwyg') return wys.canRedo();
  if (t.mode === 'edit') return plain.canRedo();
  return false;
}

/** 工具行两个箭头的可用状态。输入、撤销、切标签、切模式都会落到这里 */
function syncHist() {
  if (el.btnUndo) el.btnUndo.disabled = !canUndo();
  if (el.btnRedo) el.btnRedo.disabled = !canRedo();
}

/**
 * 编辑命令分派。
 * 撤销 / 重做必须走**各自那一套**历史栈：所见即所得有一套自己的（wysiwyg.js），
 * 纯文本走 CM6 的。以前这里对 wysiwyg 一律 `execCommand('undo')`，用的是浏览器
 * 原生栈，而那份 DOM 是受控重绘的 —— 两套栈各记各的，混用会退到谁也没预期的
 * 位置（内容退一半、光标乱跑），比没有撤销更糟。
 */
function editCmd(cmd) {
  const t = activeTab();
  if (!t) return;
  if (t.mode === 'wysiwyg') {
    if (cmd === 'undo') { wys.undo(); syncHist(); return; }
    if (cmd === 'redo') { wys.redo(); syncHist(); return; }
    el.wysiwyg.focus();
    try { document.execCommand(cmd); } catch {}
    return;
  }
  if (t.mode !== 'edit') { toast(tt('预览模式下不能编辑')); return; }
  switch (cmd) {
    case 'undo': plain.undo(); syncHist(); break;
    case 'redo': plain.redo(); syncHist(); break;
    case 'selectAll': plain.selectAll(); break;
    default:
      // cut / copy / paste 交给浏览器：CM6 的 contenteditable 会接管这些剪贴板事件
      plain.focus();
      try { document.execCommand(cmd); } catch {}
  }
}

async function pasteFromClipboard() {
  const t = activeTab();
  if (!t) return;
  const inWys = t.mode === 'wysiwyg';
  if (inWys) el.wysiwyg.focus();
  else plain.focus();
  try {
    const text = await navigator.clipboard.readText();
    if (!text) { toast(tt('剪贴板是空的')); return; }
    if (inWys) document.execCommand('insertText', false, text);
    else plain.insertText(text);
  } catch {
    toast(tt('请按 Ctrl+V 粘贴'));
  }
}

function setTheme(mode) {
  settings.theme = mode;
  saveSettings();
  applyTheme();
}

/* ---------------- 命令表 ---------------- */
/** 当前标签在磁盘上的位置；还没保存过的文档、或者没开标签时为 '' */
function activePath() {
  const t = activeTab();
  if (!t) return '';
  return t.path || (t.quickNote ? quickPath || '' : '');
}

/** 终端的起始目录：当前文档所在目录 > 侧栏第一个根 > 空（交给后端用主目录）。
 *  这个顺序比「永远从主目录开」有用得多 —— 绝大多数时候你是在这篇笔记的
 *  目录里跑脚本、看产物。 */
function terminalCwd() {
  const p = activePath();
  if (p) return be.dirName(p);
  return (tree && tree.roots && tree.roots[0]) || '';
}

const commands = {
  new: newFilePrompt,
  open: openFileDialog,
  save: () => saveTab(),
  saveAs: () => saveTabAs(activeTab()),
  /* —— 速记 —— */
  quickNote: openQuickNote,
  quickClear: clearQuickNote,
  /* 对所有文件都成立（普通文档、速记、只读打开的日志）：拿当前标签的路径去资源管理器里定位 */
  reveal: async () => {
    let p = activePath();
    if (!p && activeTab()?.quickNote) {
      try { p = await quickFile(); } catch (e) { dialog({ title: tt('速记打不开'), body: errText(e) }); return; }
    }
    if (p) await revealInFolder(p);
  },
  closeTab: () => activeTab() && closeTab(activeTab().id),
  quit: async () => {
    persistCurrentView();
    const ok = await confirmQuit();
    if (!ok) return;
    finishQuit(ok);
    await win.closeWindow();
  },
  undo: () => editCmd('undo'),
  redo: () => editCmd('redo'),
  cut: () => editCmd('cut'),
  copy: () => editCmd('copy'),
  paste: pasteFromClipboard,
  selectAll: () => editCmd('selectAll'),
  /* 导出前先把编辑器里最新的内容收进 t.content：所见即所得那边是防抖 flush，
     打完最后一个字立刻按 Ctrl+P 的话，t.content 还差一截 */
  exportPdf: () => { const t = activeTab(); if (t && t.mode !== 'preview') t.content = readEditor(t); return exportPdf(); },
  exportHtml,
  palette: openPalette,
  history: showHistoryPanel,
  find: () => openFind(),
  replace: () => openFind(true),
  gotoLine: gotoLinePrompt,
  bold: () => surround('**'),
  italic: () => surround('_'),
  inlineCode: () => surround('`'),
  strike: () => surround('~~'),
  highlight: toggleHighlight,
  dupLines: toggleDupLines,
  format: formatDoc,

  /* —— 块级格式（仅所见即所得模式） —— */
  /* 块级删除：引用整组一起删，表格 / 代码块删整块。块内续行的退格仍按行并回
     上一行，两条路互不干扰 —— 这里删的是块，那里删的是字与软换行。 */
  deleteBlock: () => wysCmd((w) => w.deleteBlock()),
  body: () => wysCmd((w) => w.toggleHeading(0)),
  h1: () => wysCmd((w) => w.toggleHeading(1)),
  h2: () => wysCmd((w) => w.toggleHeading(2)),
  h3: () => wysCmd((w) => w.toggleHeading(3)),
  ul: () => wysCmd((w) => w.toggleList('ul')),
  ol: () => wysCmd((w) => w.toggleList('ol')),
  taskList: () => wysCmd((w) => w.toggleList('task')),
  quote: () => wysCmd((w) => w.insertBlock('quote')),
  /* 右键「引用」那排药丸里「普通」的意思是「切成普通引用」，不是「取消引用」：
     在提示块上应该只摘掉提示块样式，原先它跟 quote 走同一个命令，一点整个框
     就退成段落了。普通引用上再点一次仍然是取消（保持原来的开关手感） */
  plainQuote: () => wysCmd((w) => {
    const b = w.currentBlock();
    if (b && b.dataset.type === 'bq' && w.calloutHeadOf(b)) { w.clearCallout(b); return; }
    w.insertBlock('quote');
  }),
  calloutInfo: () => wysCmd((w) => w.setCallout('info')),
  calloutWarning: () => wysCmd((w) => w.setCallout('warning')),
  calloutDanger: () => wysCmd((w) => w.setCallout('danger')),
  calloutSuccess: () => wysCmd((w) => w.setCallout('success')),
  codeBlock: () => wysCmd((w) => w.insertBlock('code')),
  mathBlock: () => wysCmd((w) => w.insertBlock('math')),
  hr: () => wysCmd((w) => w.insertBlock('hr')),
  table: () => wysCmd((w) => w.insertTable(3, 3)),
  tablePrompt,
  image: imagePrompt,
  toc: insertToc,
  indentIn: () => shiftIndent(1),
  indentOut: () => shiftIndent(-1),
  link: linkPrompt,
  tableRowAbove: () => wysCmd((w) => w.tableCommand('rowAbove')),
  tableRowBelow: () => wysCmd((w) => w.tableCommand('rowBelow')),
  tableColBefore: () => wysCmd((w) => w.tableCommand('colBefore')),
  tableColAfter: () => wysCmd((w) => w.tableCommand('colAfter')),
  tableDelRow: () => wysCmd((w) => w.tableCommand('delRow')),
  tableDelCol: () => wysCmd((w) => w.tableCommand('delCol')),
  tableDel: () => wysCmd((w) => w.tableCommand('delTable')),
  tableAlignLeft: () => wysCmd((w) => alignColumn(w, 'left')),
  tableAlignCenter: () => wysCmd((w) => alignColumn(w, 'center')),
  tableAlignRight: () => wysCmd((w) => alignColumn(w, 'right')),
  tableAlignNone: () => wysCmd((w) => alignColumn(w, '')),
  alignBlockLeft: () => alignBlock('left'),
  alignBlockCenter: () => alignBlock('center'),
  alignBlockRight: () => alignBlock('right'),
  alignBlockNone: () => alignBlock(''),
  imageAlignLeft: () => imageAlign('left'),
  imageAlignCenter: () => imageAlign('center'),
  imageAlignRight: () => imageAlign('right'),
  imageAlignNone: () => imageAlign(''),
  textColor: (hex) => spanStyle({ color: hex }),
  textColorNone: () => spanStyle({ color: '' }),
  textSize: (px) => spanStyle({ size: px }),
  textSizeNone: () => spanStyle({ size: 0 }),
  toggleTheme: () => {
    settings.theme = settings.theme === 'auto' ? 'light' : settings.theme === 'light' ? 'dark' : 'auto';
    saveSettings();
    applyTheme();
    const themeWord = { auto: tt('跟随系统'), light: tt('浅色'), dark: tt('深色') };
    toast(tt('主题：{name}', { name: themeWord[settings.theme] }));
  },
  themeAuto: () => setTheme('auto'),
  themeLight: () => setTheme('light'),
  themeDark: () => setTheme('dark'),
  toggleLayout: () => setLayout(settings.layout === 'split' ? 'single' : 'split'),
  layoutSingle: () => setLayout('single'),
  layoutSplit: () => setLayout('split'),
  /* 换行组：三个视图共用一个设置（见 applyWrap）。
     从菜单/右键进来时焦点在各处，setWrap 只改偏好与 DOM，不碰焦点。 */
  wrapSoft: () => commands.setWrap(true),
  wrapNone: () => commands.setWrap(false),
  setWrap: (on) => {
    const v = on !== false;
    if ((settings.wrap !== false) === v) return;
    settings.wrap = v;
    saveSettings();
    applyWrap();
    toast(v ? tt('长行折到下一行显示') : tt('长行不折行，横向滚动查看'));
  },
  toggleOutline: () => {
    settings.outlineVisible = !settings.outlineVisible;
    saveSettings();
    updateOutline();
  },
  toggleToolbar: () => {
    settings.showToolbar = !settings.showToolbar;
    saveSettings();
    document.getElementById('toolbar').classList.toggle('hidden', !settings.showToolbar);
  },
  toggleWinTitle: () => {
    settings.showWinTitle = settings.showWinTitle === false;
    saveSettings();
    refreshTitle();
  },
  fullscreen: async () => {
    const on = await win.toggleFullscreen();
    if (on) toast(tt('已进入全屏，按 F11 退出'));
  },
  toggleZen: () => toggleZen(),
  /* 内嵌终端：开/收面板。真正的进程在 Rust 侧（src-tauri/src/pty.rs），
     这一条只管面板显隐 —— 收起终端不杀会话，再展开还是原来那个 shell。 */
  toggleTerm: () => toggleTerm(),
  newTerm: () => openTerm().catch((e) => toast(errText(e))),
  newTermAdmin: () => openTerm({ admin: true }).catch((e) => toast(errText(e))),
  zoomIn: () => zoom(1),
  zoomOut: () => zoom(-1),
  zoomReset: () => { settings.fontSize = DEFAULTS.fontSize; saveSettings(); applyFont(); },
  setMode,
  modeWysiwyg: () => setMode('wysiwyg', { fromActivate: true }),
  modeEdit: () => setMode('edit', { fromActivate: true }),
  modePreview: () => setMode('preview', { fromActivate: true }),
  textCompare: () => openCompareWindow(),
  folderCompare: () => be.openFolderCompareWindow(null, null).catch((e) => toast(tt('打不开对比窗口：') + errText(e))),
  merge: () => merge.open(),
  wordCount: showWordCount,
  reload: reloadCurrent,
  autoSave: () => {
    settings.autoSave = !settings.autoSave;
    saveSettings();
    toast(settings.autoSave ? tt('自动保存已开启：改动停下约 1 秒就写盘') : tt('自动保存已关闭'));
  },
  clearRecent: () => { LS.del('recent'); toast(tt('已清除最近记录')); },
  openFolder: addFolder,
  settings: showSettings,
  manual: openManual,
  shortcuts: showShortcuts,
  about: showAbout,
  encoding: changeEncoding,
  eol: cycleEol,
  sortAsc: () => transformText(lineOps.sortAsc, tt('升序排序')),
  sortDesc: () => transformText(lineOps.sortDesc, tt('降序排序')),
  sortNum: () => transformText(lineOps.sortNum, tt('按数字排序')),
  dedupe: () => transformText(lineOps.dedupe, tt('去重')),
  removeEmpty: () => transformText(lineOps.removeEmpty, tt('删除空行')),
  trimLines: () => transformText(lineOps.trimLines, tt('去除首尾空白')),
  upper: () => transformText(caseOps.upper, tt('转大写')),
  lower: () => transformText(caseOps.lower, tt('转小写')),
  title: () => transformText(caseOps.title, tt('首字母大写')),
};

/* ---------------- 菜单结构（自绘标题栏用） ---------------- */
const hasTab = () => !!activeTab();
/* 钉住的标签连自己都关不掉（见 closeTab），菜单项跟着置灰 —— 菜单里点了没反应
   比灰掉更难受。Ctrl+W 没得灰，由 closeTab 里那句提示兜住 */
const canCloseActive = () => !!activeTab() && !activeTab().ding;
const markMode = (m) => () => !!(activeTab() && activeTab().mode === m);
const canWys = () => !!(activeTab() && activeTab().mode === 'wysiwyg');
const inTable = () => canWys() && wys.isInTable();
const wysOnly = () => !canWys();
const previewMode = () => !!(activeTab() && activeTab().mode === 'preview');

/** 光标所在块的标题级别：0=正文，1~3=标题；
 *  光标在列表 / 引用 / 代码块 / 表格里时返回 -2（既不是正文也不是标题，四个都不点亮）；
 *  不在所见即所得模式返回 -1 */
const headingLevel = () => {
  if (!canWys()) return -1;
  const b = wys.currentBlock();
  if (!b) return 0;
  if (b.classList.contains('w-h')) {
    return parseInt(String(b.dataset.type || 'h1').replace('h', ''), 10) || 1;
  }
  return b.dataset.type === 'p' ? 0 : -2;
};

/* 表格命令只在光标进了表格之后才需要 —— 全塞进菜单会让它常年长着一截
   用不上的灰项，所以统一用这个判断把它们藏起来（不是变灰，是根本不出现） */
const noTable = () => !inTable();

/** 光标所在块的引用类型：''=普通引用，'info' 等=提示块；不是引用块返回 null。
    右键菜单的引用药丸拿它点亮当前值。引用整组是一个逻辑块：光标落在续行上，
    照样报它所在组那个提示块头的类型 */
const bqCallout = () => {
  if (!canWys()) return null;
  const b = wys.currentBlock();
  if (!b || b.dataset.type !== 'bq') return null;
  const head = wys.calloutHeadOf(b);
  return head ? head.dataset.callout || '' : '';
};

/** 光标所在表格列的当前对齐方式：'' | 'left' | 'center' | 'right'；不在表格里返回 null。
    右键菜单的对齐药丸拿它点亮当前值，不用点进去试 */
const colAlign = () => {
  if (!canWys() || !wys.isInTable()) return null;
  const info = wys.tableInfo();
  if (!info) return null;
  return ((info.table.dataset.aligns || '').split(',')[info.colIdx] || '').trim();
};

const menuTree = () => [
  {
    label: tt('文件'),
    /* 每次展开都重算：最近打开是动态的，固定数组会永远停在打开那一刻的样子 */
    items: () => [
      { id: 'new', label: tt('新建'), kbd: 'Ctrl+N' },
      { id: 'open', label: tt('打开…'), kbd: 'Ctrl+O' },
      { id: 'openFolder', label: tt('打开文件夹…'), icon: 'folder-open' },
      /* 紧挨着「打开文件夹」：这两件事问的是同一句话（「这个文件在磁盘的哪儿」），
         而且对**任何**打开着的文件都成立，不只速记 */
      { id: 'reveal', label: tt('在文件夹中显示'), icon: 'folder-open', disabled: () => !activePath() },
      ...recentMenuItems(),
      { sep: true },
      { id: 'save', label: tt('保存'), kbd: 'Ctrl+S', disabled: () => !hasTab() },
      { id: 'saveAs', label: tt('另存为…'), kbd: 'Ctrl+Shift+S', disabled: () => !hasTab() },
      { id: 'autoSave', label: tt('自动保存（约 1 秒）'), checked: () => !!settings.autoSave },
      { sep: true },
      /* 这三项后面不写省略号：它们点了就做，不再问「要导出成什么」以外的参数。
         省略号只留给「会先弹一个框让你填东西」的项（打开、另存为、查找…） */
      { id: 'exportPdf', label: tt('导出 PDF'), kbd: 'Ctrl+P', disabled: () => !hasTab() },
      { id: 'exportHtml', label: tt('导出网页（HTML）'), disabled: () => !hasTab() },
      { id: 'history', label: tt('历史版本'), disabled: () => !hasTab() },
      { id: 'reload', label: tt('重新载入'), kbd: 'Ctrl+R', disabled: () => !hasTab() },
      { sep: true },
      { id: 'closeTab', label: tt('关闭标签'), kbd: 'Ctrl+W', disabled: () => !canCloseActive() },
      /* 速记的其它辅助动作（插入时间 / 显示 / 复制路径）已经删掉：
         时间戳在正文里直接打更快，「显示」提到上面一条对谁都成立，
         复制路径在标签右键里本来就有。只剩「清空」没有别的入口，留一行 */
      { id: 'quickClear', label: tt('清空速记') },
      { sep: true },
      { id: 'quit', label: tt('退出') },
    ],
  },
  {
    label: tt('编辑'),
    items: [
      { id: 'undo', label: tt('撤销'), kbd: 'Ctrl+Z', disabled: () => !canUndo() },
      { id: 'redo', label: tt('重做'), kbd: 'Ctrl+Y', disabled: () => !canRedo() },
      { sep: true },
      { id: 'cut', label: tt('剪切'), kbd: 'Ctrl+X', disabled: () => !hasTab() },
      { id: 'copy', label: tt('复制'), kbd: 'Ctrl+C', disabled: () => !hasTab() },
      { id: 'paste', label: tt('粘贴'), kbd: 'Ctrl+V', disabled: () => !hasTab() },
      { id: 'selectAll', label: tt('全选'), kbd: 'Ctrl+A', disabled: () => !hasTab() },
      { sep: true },
      { id: 'find', label: tt('查找…'), kbd: 'Ctrl+F' },
      { id: 'replace', label: tt('替换…'), kbd: 'Ctrl+H' },
      { id: 'gotoLine', label: tt('跳转到行…'), kbd: 'Ctrl+G', disabled: () => !hasTab() },
    ],
  },
  {
    label: tt('格式'),
    items: [
      /* 四级别是互斥的单选题，横排一行：比竖着占 4 行省地方，
         而且当前级别一目了然（这是竖向文字菜单做不到的） */
      { head: tt('标题级别') },
      { row: [
        { id: 'body', label: tt('正文'), hint: tt('正文（取消标题）'), kbd: 'Ctrl+Alt+0', disabled: wysOnly, checked: () => headingLevel() === 0 },
        { id: 'h1', label: 'H1', hint: tt('一级标题'), kbd: 'Ctrl+Alt+1', disabled: wysOnly, checked: () => headingLevel() === 1 },
        { id: 'h2', label: 'H2', hint: tt('二级标题'), kbd: 'Ctrl+Alt+2', disabled: wysOnly, checked: () => headingLevel() === 2 },
        { id: 'h3', label: 'H3', hint: tt('三级标题'), kbd: 'Ctrl+Alt+3', disabled: wysOnly, checked: () => headingLevel() === 3 },
      ] },
      { note: tt('标题与列表只在所见即所得模式下可用，Ctrl + 1 切换'), hidden: () => canWys() },

      { head: tt('文字') },
      { id: 'bold', label: tt('加粗'), icon: 'bold', kbd: 'Ctrl+B', disabled: () => !hasTab() },
      { id: 'italic', label: tt('斜体'), icon: 'italic', kbd: 'Ctrl+I', disabled: () => !hasTab() },
      { id: 'strike', label: tt('删除线'), icon: 'strikethrough', kbd: 'Ctrl+Shift+X', disabled: () => !hasTab() },
      { id: 'inlineCode', label: tt('行内代码'), icon: 'code', disabled: () => !hasTab() },
      { id: 'highlight', label: tt('高亮'), disabled: () => !hasTab() },

      { head: tt('段落') },
      { id: 'ul', label: tt('无序列表'), icon: 'list', kbd: 'Ctrl+Shift+8', disabled: wysOnly },
      { id: 'ol', label: tt('有序列表'), icon: 'list-ordered', kbd: 'Ctrl+Shift+7', disabled: wysOnly },
      { id: 'taskList', label: tt('任务列表'), icon: 'list-todo', kbd: 'Ctrl+Shift+9', disabled: wysOnly },
      { id: 'quote', label: tt('引用'), icon: 'text-quote', kbd: 'Ctrl+Shift+Q', disabled: wysOnly },
      { id: 'calloutInfo', label: tt('信息提示块'), icon: 'info', disabled: wysOnly },
      { id: 'calloutWarning', label: tt('警告提示块'), icon: 'triangle-alert', disabled: wysOnly },
      { id: 'calloutDanger', label: tt('危险提示块'), icon: 'octagon-alert', disabled: wysOnly },
      { id: 'calloutSuccess', label: tt('成功提示块'), icon: 'circle-check', disabled: wysOnly },
      { id: 'codeBlock', label: tt('代码块'), icon: 'square-code', kbd: 'Ctrl+Shift+K', disabled: wysOnly },
      { id: 'indentIn', label: tt('增加缩进'), icon: 'indent-increase', kbd: 'Tab', disabled: wysOnly },
      { id: 'indentOut', label: tt('减少缩进'), icon: 'indent-decrease', kbd: 'Shift+Tab', disabled: wysOnly },
    ],
  },
  {
    /* 「加东西」和「改样子」本来就是两件事，混在一个菜单里 38 项谁都得找半天。
       拆出去之后：格式 15 项、插入 6 项，各自一屏看完 */
    label: tt('插入'),
    items: [
      { id: 'link', label: tt('链接…'), icon: 'link', kbd: 'Ctrl+K', disabled: wysOnly },
      { id: 'image', label: tt('图片…'), icon: 'image', disabled: wysOnly },
      { sep: true },
      { id: 'table', label: tt('表格 3 × 3'), icon: 'table', kbd: 'Ctrl+Shift+T', disabled: wysOnly },
      { id: 'tablePrompt', label: tt('表格（自定大小）…'), icon: 'table', disabled: wysOnly },
      { id: 'hr', label: tt('分割线'), icon: 'minus', disabled: wysOnly },
      { sep: true },
      { id: 'mathBlock', label: tt('数学公式块'), disabled: wysOnly },
      { id: 'toc', label: tt('目录…'), icon: 'list-tree', disabled: () => !hasTab() || previewMode() },
      /* 增删行列、调对齐这些「改已有表格」的操作不再占菜单位置：
         右键菜单里本来就有一整套，同一个命令没必要在两个地方各列一遍。
         这里只在光标真的进了表格时提一句，省得有人找不到 */
      { note: tt('光标在表格内右键，可增删行列、调整对齐'), hidden: noTable },
    ],
  },
  {
    label: tt('视图'),
    items: [
      { id: 'modeWysiwyg', label: tt('所见即所得'), kbd: 'Ctrl+1', checked: markMode('wysiwyg'), disabled: () => !hasTab() },
      { id: 'modeEdit', label: tt('编辑模式'), kbd: 'Ctrl+2', checked: markMode('edit'), disabled: () => !hasTab() },
      { id: 'modePreview', label: tt('预览模式'), kbd: 'Ctrl+3', checked: markMode('preview'), disabled: () => !hasTab() },
      { sep: true },
      { id: 'layoutSingle', label: tt('单栏'), kbd: 'Ctrl+Shift+L', checked: () => settings.layout === 'single' },
      { id: 'layoutSplit', label: tt('双栏'), checked: () => settings.layout === 'split' },
      { sep: true },
      /* 行显示模式：换行 / 不换行是一组单选。它对三种模式同时生效，
         所以放在「视图」而不是某个具体视图的设置里 */
      { id: 'wrapSoft', label: tt('自动换行'), checked: () => settings.wrap !== false },
      { id: 'wrapNone', label: tt('不换行'), checked: () => settings.wrap === false },
      { sep: true },
      { id: 'toggleOutline', label: tt('显示侧栏'), kbd: 'Ctrl+Shift+O', checked: () => settings.outlineVisible },
      { id: 'toggleToolbar', label: tt('显示快捷按钮'), checked: () => settings.showToolbar !== false },
      { id: 'toggleWinTitle', label: tt('标题栏显示文件名'), checked: () => settings.showWinTitle !== false },
      { sep: true },
      { id: 'zoomIn', label: tt('放大'), kbd: 'Ctrl+=' },
      { id: 'zoomOut', label: tt('缩小'), kbd: 'Ctrl+-' },
      { id: 'zoomReset', label: tt('实际大小'), kbd: 'Ctrl+0' },
      { sep: true },
      { id: 'themeAuto', label: tt('主题：跟随系统'), checked: () => settings.theme === 'auto' },
      { id: 'themeLight', label: tt('主题：浅色'), checked: () => settings.theme === 'light' },
      { id: 'themeDark', label: tt('主题：深色'), checked: () => settings.theme === 'dark' },
      { sep: true },
      { id: 'toggleZen', label: tt('专注模式'), kbd: 'F9', checked: () => settings.zen },
      { id: 'fullscreen', label: tt('全屏'), kbd: 'F11' },
    ],
  },
  {
    label: tt('工具'),
    items: [
      { id: 'palette', label: tt('命令面板…'), kbd: 'Ctrl+Shift+P' },
      { sep: true },
      { id: 'format', label: tt('一键格式化'), kbd: 'Ctrl+Alt+L', disabled: () => !hasTab() },
      { sep: true },
      { id: 'sortAsc', label: tt('按行升序排序'), disabled: () => !hasTab() },
      { id: 'sortDesc', label: tt('按行降序排序'), disabled: () => !hasTab() },
      { id: 'sortNum', label: tt('按数字排序'), disabled: () => !hasTab() },
      /* 在「去重」上面：一个只是让你先看见重复在哪，一个才是真删 —— 先看后改 */
      { id: 'dupLines', label: tt('高亮重复行'), checked: dupPainted, disabled: () => !hasTab() },
      { id: 'dedupe', label: tt('去除重复行'), disabled: () => !hasTab() },
      { id: 'removeEmpty', label: tt('删除空行'), disabled: () => !hasTab() },
      { id: 'trimLines', label: tt('去除首尾空白'), disabled: () => !hasTab() },
      { sep: true },
      { id: 'upper', label: tt('转大写'), disabled: () => !hasTab() },
      { id: 'lower', label: tt('转小写'), disabled: () => !hasTab() },
      { id: 'title', label: tt('首字母大写'), disabled: () => !hasTab() },
      { sep: true },
      { id: 'wordCount', label: tt('字数统计'), disabled: () => !hasTab() },
      { id: 'encoding', label: tt('文件编码…'), disabled: () => !hasTab() },
      { id: 'eol', label: tt('切换换行符'), disabled: () => !hasTab() },
    ],
  },
  {
    /* 设置原本塞在「工具」最后一项，位置不对：工具是「处理文本」（排序、去重、对比），
       设置是「配置软件」。提成顶级项后，它有了自己的位置，点一下直接开面板——
       没有下拉，所以不跟别的菜单抢「展开/收起」那套交互。 */
    label: tt('设置'),
    action: () => showSettings(),
  },
  {
    label: tt('帮助'),
    items: [
      { id: 'manual', label: tt('使用手册') },
      { id: 'shortcuts', label: tt('快捷键一览') },
      { id: 'about', label: tt('关于 EZNotepad') },
    ],
  },
  /* 两个高频入口放在菜单栏最右边，位置固定、伸手就到。
     它们原来分别躲在「文件」的第二位和「工具」的中段 —— 天天用的东西
     不该让人在菜单上找。

     速记仍然是**一个动作**：点一次直接打开，不套一层「打开速记」。
     辅助动作（插入时间 / 显示 / 复制路径 / 清空）留在「文件」的速记小节，
     频率低得多，不该借「打开」占用户第二次点击。 */
  {
    label: tt('速记'),
    action: () => { commands.quickNote(); },
  },
  {
    label: tt('对比'),
    items: [
      { id: 'textCompare', label: tt('文本对比…'), kbd: 'Ctrl+D' },
      { id: 'folderCompare', label: tt('文件夹对比…') },
      { id: 'merge', label: tt('三向合并…') },
    ],
  },
  {
    /* 终端从「工具」里提成独立一级、放在最右（对比之后）：它是常驻工作面，
       不是排序 / 去重 / 对比那类「处理文本」的动作；面板开关与新建会话
       都该伸手就到。新建终端沿用上次的 shell（settings.termShell），
       要挑 shell 或提权就走面板上页签旁那颗 ＋。 */
    label: tt('终端'),
    items: [
      { id: 'toggleTerm', label: tt('显示终端'), kbd: 'Ctrl+`', checked: () => termVisible() },
      { sep: true },
      { id: 'newTerm', label: tt('新建终端'), kbd: 'Ctrl+Shift+`' },
      { id: 'newTermAdmin', label: tt('以管理员身份新建终端') },
    ],
  },
];

/* 菜单实例只建一次。换语言时走 update(menuTree()) 而不是重建 ——
   createAppMenu 会往 document 上挂一套「点外面就关」的监听，重建等于叠一层，
   叠多了菜单开始自己闪。 */
let menuApi = null;
function setupAppMenu() {
  if (!el.menubar) return;
  menuApi = createAppMenu({
    bar: el.menubar,
    menus: menuTree(),
    run: (id) => { const fn = commands[id]; if (fn) fn(); },
  });
}

/* ---------------- 行首块手柄：+ 插入 / ⋮⋮ 换块类型 ----------------
   手柄挂在 .edit-wrap 上、在 contenteditable 之外，所以浏览器选不中它、
   退格删不到它、sweepBlock 也不会把它吸进正文。
   两张菜单都不含新逻辑：执行一律走 commands 表，和顶栏菜单同一条路。 */

const svgIco = (n) => `<svg class="ico" aria-hidden="true"><use href="#i-${n}" /></svg>`;

/* 图标要和「点了会发生什么」对得上：以前标题三级都画 `type`、列表两种都画
   `list-tree`、引用也是 `type`、表格是个空方框、链接是两个箭头，一列看下来
   分不出谁是谁。现在每个都用自己的图标。
   group 只用来在菜单里插分隔线：文本类 / 提示块，13 项一坨太难扫。

   key 是**面板打开时的单字符选择键**（面板焦点始终在编辑区，所以按键只能由
   keydown 自己分派，见 setupBlockHandle）。编号不连号而是按语义分段：
   0 归零、1~3 标题、4~6 三种列表、7~8 引用与代码、9 起给提示块，
   提示块的四个 key 用 warning / danger / success 的首字母，能盲打。
   数字只有十个，硬连号会把 w/d/s 挤成 a/b/c —— 那三个字母没有任何语义，
   每次都得看菜单，等于白做。 */
const blockKinds = () => [
  { id: 'body', label: tt('正文段落'), icon: 'pilcrow', group: 'text', key: '0' },
  { id: 'h1', label: tt('标题 1'), icon: 'heading-1', group: 'text', key: '1', kbd: 'Ctrl+Alt+1' },
  { id: 'h2', label: tt('标题 2'), icon: 'heading-2', group: 'text', key: '2', kbd: 'Ctrl+Alt+2' },
  { id: 'h3', label: tt('标题 3'), icon: 'heading-3', group: 'text', key: '3', kbd: 'Ctrl+Alt+3' },
  { id: 'ul', label: tt('无序列表'), icon: 'list', group: 'text', key: '4', kbd: 'Ctrl+Shift+8' },
  { id: 'ol', label: tt('有序列表'), icon: 'list-ordered', group: 'text', key: '5', kbd: 'Ctrl+Shift+7' },
  { id: 'taskList', label: tt('任务列表'), icon: 'list-todo', group: 'text', key: '6', kbd: 'Ctrl+Shift+9' },
  { id: 'quote', label: tt('引用'), icon: 'text-quote', group: 'text', key: '7', kbd: 'Ctrl+Shift+Q' },
  { id: 'codeBlock', label: tt('代码块'), icon: 'code', group: 'text', key: '8' },
  { id: 'calloutInfo', label: tt('信息提示块'), icon: 'info', group: 'callout', key: '9' },
  { id: 'calloutWarning', label: tt('警告提示块'), icon: 'triangle-alert', group: 'callout', key: 'w' },
  { id: 'calloutDanger', label: tt('危险提示块'), icon: 'octagon-alert', group: 'callout', key: 'd' },
  { id: 'calloutSuccess', label: tt('成功提示块'), icon: 'circle-check', group: 'callout', key: 's' },
];

/** 插入类：这几件事自己知道往哪插，不用先造空块。kbd 只是提示，真正的按键在快捷键表里。
    两张表的 key 不能重：面板只开一张，但用户在两张之间切换时不能有歧义。
    `T` 与 `t` 是同一族的两档（3×3 / 自定大小），大写那档要按 Shift。 */
const blockInserts = () => [
  /* Notion 的「+」：最常用的一件事就该排第一。kbd 只是 title / aria 提示，
     真正的 Ctrl+Enter 在 wysiwyg.js 里按「块末尾」判定，不注册成全局命令。 */
  { id: 'blank', label: tt('插入空行'), icon: 'plus', key: 'n', kbd: 'Ctrl+Enter' },
  { id: 'table', label: tt('表格（3 × 3）'), icon: 'table', key: 't', kbd: 'Ctrl+Shift+T' },
  { id: 'tablePrompt', label: tt('表格（自定大小）…'), icon: 'table', key: 'T' },
  { id: 'image', label: tt('图片…'), icon: 'image', key: 'i' },
  { id: 'link', label: tt('链接…'), icon: 'link', key: 'l', kbd: 'Ctrl+K' },
  { id: 'hr', label: tt('分割线'), icon: 'minus', key: '-' },
];
const SELF_INSERTING = new Set(['table', 'tablePrompt', 'image', 'link', 'hr']);

/* 最近用过的块类型（最多 5 个），存在 localStorage。Notion 的斜杠菜单顶上
   就有这么一段 —— 常用块不必每次在十几项里重新找。只记 id，标签与图标
   仍然从两张表里取，将来改了文案/图标不会留下过期记录。 */
const BM_RECENT_KEY = 'bmRecent';
function bmRecent() {
  const v = LS.get(BM_RECENT_KEY, []);
  return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, 5) : [];
}
function rememberBlockKind(id) {
  if (!id || id === 'deleteBlock') return;      // 删除是一次性动作，不该占推荐位
  LS.set(BM_RECENT_KEY, [id, ...bmRecent().filter((x) => x !== id)].slice(0, 5));
}

/* 手柄锚在哪个块上。Notion 式：鼠标悬停哪一行，手柄就贴哪一行；鼠标离开那一行
   （行间空隙、页边距、编辑区外）就收起。不再「钉在最后确定的那一行」——
   那样加了新行、鼠标没动时，按钮会尴尬地留在上一行。
   菜单打开期间手柄是菜单的定位锚点，任何「移开」逻辑都不得收它。 */
let anchorBlock = null;
let handleBlock = null;      // 当前画出手柄的那个块，由 placeHandle 写
let pointerInside = false;   // 鼠标是否在编辑区里
let handleTimer = 0;
let handleIdleTimer = 0;     // 移开块之后的收起延时
/* 手柄按钮浮在正文左侧的留白里，那一条不属于任何 .w-block。鼠标从正文移向按钮
   必然先穿过这段「非块区域」，若一离开块就立刻收，按钮永远点不到。
   留 220ms 走过这段路（进按钮有 mouseenter 再取消），手感仍是「移开即消失」。 */
const HANDLE_HIDE_DELAY = 220;
let bmMode = 'convert';
/* 面板是从 "/" 长出来的吗：这决定两件事——
   1) 关面板而没选任何项时，要把那个 "/" 补回正文（用户可能就是想打个斜杠）；
   2) 当前块是空段落时直接把这一块改类型，而不是在它下面再造一个（留个空行很难看）。 */
let bmFromSlash = false;
/* 被拦下的 "/" 应该回到哪里：{ block, off }。off 是按 .w-text 的字符偏移算的，
   跟 wysiwyg 的 offsetIn 同一套口径（忽略 <br>，零宽空格算一个字符）。 */
let slashAt = null;
/* 键盘高亮：焦点始终留在编辑区（菜单一抢焦点，正文选区就没了），所以「当前项」
   用 .hot 类表达，而不是真焦点。bmRows 只收**可键盘导航**的可执行项：
   head / sep 不收，破坏性的「删除这一块」也不收（见 openBlockMenu）。 */
let bmHot = -1;
let bmRows = [];

/** 块菜单开着的时候，手柄是它的定位锚点，不能被任何「鼠标离开」逻辑收掉 */
const blockMenuOpen = () => !el.wBlockMenu.classList.contains('hidden');

const isWysMode = () => !!activeTab() && activeTab().mode === 'wysiwyg';

/** 块当前是什么类型，用来在「转换」菜单里打勾 */
function kindOfBlock(b) {
  const t = b.dataset.type;
  if (t === 'li') return b.dataset.list === 'task' ? 'taskList' : (b.dataset.list === 'ol' ? 'ol' : 'ul');
  if (t === 'bq') {
    const co = b.dataset.callout;
    return co ? `callout${co[0].toUpperCase()}${co.slice(1)}` : 'quote';
  }
  if (t === 'code') return 'codeBlock';
  if (t === 'p') return 'body';
  if (/^h[1-6]$/.test(t)) return t;         // h4~h6 没有对应菜单项，只是不点亮
  return '';
}

function placeHandle(block) {
  if (!block || !block.isConnected || !block.classList.contains('w-block')) return hideHandle();
  /* 分割线也是独立块：从前这里直接藏掉手柄，它才「不算一个块」。
     现在手柄是它唯一的操作入口 —— 「＋」在线下面插东西，「⋮⋮」给出删除。 */
  /* 引用整组是一个逻辑块，只该有一个 ⋮⋮，钉在组首。续行上若再冒一个手柄，
     第二行看着就是可独立修改的块 —— 转换 / 删除会只作用在半截引用上。
     锚点一并归一，菜单与键盘操作就都落在同一个块上。 */
  if (block.dataset.type === 'bq') {
    const first = wys.bqGroupOf(block)[0];
    if (first && first !== block) block = first;
  }
  const host = el.editWrap.getBoundingClientRect();
  const r = block.getBoundingClientRect();
  /* 块滚出视野：只把元素藏起来，锚点留着 —— 滚回来还是它，不要重新按光标猜 */
  if (r.bottom < host.top + 4 || r.top > host.bottom - 4) {
    el.wHandle.classList.add('hidden');
    return;
  }
  handleBlock = block;
  anchorBlock = block;              // placeHandle 是唯一真源，锚点跟它同步
  /* 标题块多给一个折叠三角的位置：按钮组整体往左让一格，三角就成了
     「从正文往左划出来第一个碰到的东西」。文档末尾的标题后面没有内容，
     不给三角 —— 点它什么都不会发生，那是一个骗人的按钮。
     选择模式里三角让位（CSS），这 21px 也要收回来：只剩一个抓手却还按
     三个按钮的宽度往左偏，看着像浮错了行。 */
  const selMode = !!(wys.blockSelSet && wys.blockSelSet.size);
  const foldable = !selMode && /^h[1-6]$/.test(block.dataset.type || '')
    && !wys.virtual && !!nextFoldableSibling(block);
  el.whFold.classList.toggle('hidden', !foldable);
  const folded = block.dataset.folded === '1';
  el.whFold.classList.toggle('folded', folded);
  el.whFold.title = folded ? tt('展开') : tt('折叠');
  /* 抓手是进入选择模式的唯一入口，title 得写出这个手势 ——
     提示条只在模式里面才出现，第一次用的人没有任何别的线索 */
  el.whMenu.title = selMode
    ? tt('点一下选中这一块 · 点已选的块取消')
    : tt('点击打开菜单 · Ctrl+点选择 · 拖动搬移');
  el.wHandle.classList.remove('hidden');
  // 贴着首行：块可能是多行，手柄只对齐第一行
  el.wHandle.style.top = Math.round(Math.max(2, r.top - host.top + 2)) + 'px';
  /* 贴到正文左缘：按钮组宽度是算出来的，不是写死的 —— 三种形态只差在
     缺一个按钮（选择模式只留抓手 21px，标题多一个折叠三角 65px），
     写死偏移会让少一个按钮的形态凭空离正文远 21px。 */
  const gripW = selMode ? 21 : (foldable ? 65 : 43);
  el.wHandle.style.left = Math.round(Math.max(2, r.left - host.left - gripW - 2)) + 'px';
}

/** 这个标题下面还有块吗（折叠三角只在「折得起来」时出现） */
function nextFoldableSibling(block) {
  return !!block.nextElementSibling;
}

function hideHandle() {
  if (blockMenuOpen()) return;      // 菜单还开着，手柄得留在原地当锚点
  clearTimeout(handleIdleTimer);
  anchorBlock = null;
  handleBlock = null;
  el.wHandle.classList.add('hidden');
}

/** 鼠标离开当前块：给一小段宽限期再收，让鼠标来得及移进手柄按钮 */
function scheduleHandleHide() {
  clearTimeout(handleIdleTimer);
  if (blockMenuOpen()) return;      // 菜单开着，手柄是它的锚点，绝不收
  if (gripDrag) return;             // 正在拖块：手柄是指针捕获的目标，收掉就断了
  /* 块选中期间手柄是唯一入口（Shift+点出来的一段，只能从这儿删除/移动/
     换类型）。这时鼠标必然会在「正文 → 按钮」之间来回穿，按 hover 语义收掉
     等于把用户刚选好的东西的操作入口藏了。 */
  if (wys.blockSelSet && wys.blockSelSet.size) return;
  handleIdleTimer = setTimeout(() => {
    if (blockMenuOpen() || gripDrag) return;
    if (wys.blockSelSet && wys.blockSelSet.size) return;
    hideHandle();
  }, HANDLE_HIDE_DELAY);
}

/** 鼠标回到块上 / 进了手柄按钮：取消待执行的收起 */
function cancelHandleHide() {
  clearTimeout(handleIdleTimer);
}

function refreshHandle() {
  if (!isWysMode()) { hideHandle(); return; }
  /* 锚点优先；还没有锚点（刚进所见即所得、鼠标没动过）时退回光标所在块 */
  const target = anchorBlock && anchorBlock.isConnected ? anchorBlock : wys.currentBlock();
  if (target) placeHandle(target); else hideHandle();
}

function openBlockMenu(mode, fromSlash = false) {
  /* 同一刻只留一张浮层：右键菜单开着时去点左侧手柄、或反过来，旧的那张先收。
     以前两边各自独立，右键菜单 + 选区格式条 + 转换面板能同屏叠出三层。 */
  closeContextMenu();
  if (el.wysFloat) el.wysFloat.classList.add('hidden');
  wys.hideImgBox();
  if (!handleBlock || !handleBlock.isConnected) return;
  /* 鼠标打开的菜单没有待补的斜杠；万一切标签/切模式时漏了一个，这里一并作废，
     免得关面板时往旧块里插字符 */
  if (!fromSlash) slashAt = null;
  const box = el.wBlockMenu;
  // 同一个按钮再点一次 = 收起
  if (!box.classList.contains('hidden') && bmMode === mode) { closeBlockMenu(); return; }
  bmMode = mode;
  bmFromSlash = fromSlash;
  anchorBlock = handleBlock;        // 菜单锚在手柄上，锚点跟它对齐
  box.innerHTML = '';
  bmRows = [];
  bmHot = -1;
  box.scrollTop = 0;                // 重建后别继承上一次的滚动位置
  box.classList.remove('hidden');

  const head = (t) => {
    const d = document.createElement('div');
    d.className = 'bm-head';
    d.textContent = t;
    box.appendChild(d);
  };
  const sep = () => {
    const d = document.createElement('div');
    d.className = 'bm-sep';
    box.appendChild(d);
  };
  const item = (it, checked, navigable = true) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'bm-item' + (checked ? ' checked' : '') + (it.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    if (checked) b.setAttribute('aria-checked', 'true');
    /* 右侧固定显示面板内的**选择键**：一次按键就到位，这才是这张面板的主交互。
       全局快捷键退到 title / aria-keyshortcuts —— 两个 kbd 挤在一行会把
       「表格（自定大小）…」这种长标签顶到换行。 */
    b.dataset.key = it.key || '';
    b.innerHTML = svgIco(it.icon || 'type') + `<span>${it.label}</span>`
      + (it.key ? `<kbd class="bm-kbd">${it.key}</kbd>` : '');
    if (it.kbd) { b.title = it.kbd; b.setAttribute('aria-keyshortcuts', it.kbd); }
    b.addEventListener('mousedown', (e) => e.preventDefault());   // 保住编辑区选区
    /* 鼠标停在谁身上，Enter 就作用在谁身上 —— 键盘和鼠标混着用也不会错位。
       破坏性项不进 bmRows：它仍可鼠标点、hover 也有反馈，但 ↑↓ / Home / End
       的循环里永远不会有它，盲按到末项再 Enter 不会平白少一块。 */
    if (navigable) {
      const idx = bmRows.push(b) - 1;
      b.addEventListener('mouseenter', () => { bmHot = idx; });
    } else {
      /* 鼠标挪到删除项上时把键盘高亮清掉：否则别处还留着 .hot，
         这一刻按 Enter 会执行那个「别处的项」，用户却以为点在删除上。 */
      b.addEventListener('mouseenter', () => bmHover(-1));
    }
    b.onclick = () => bmRun(it.id);
    box.appendChild(b);
  };

  const cur = mode === 'convert' ? kindOfBlock(handleBlock) : '';
  if (handleBlock.dataset.type === 'hr' && mode !== 'insert') {
    /* 分割线没有可搬的文本，转换面板那一整排块类型对它全是死路
       （convertBlock 会直接 return）。只摆一条能兑现的块操作。
       ⛔ 别把插入面板也划进这一支：「＋」的意思是「在线下面加东西」，
       一个只有「删除这一块」的菜单等于把这个入口做废了。 */
    head(tt('分割线'));
    item({ id: 'deleteBlock', label: tt('删除这一块'), icon: 'trash-2', danger: true }, false, false);
  } else {
    /* 最近用过的块排在最前（Notion 的 Recently used）。只给插入面板 ——
       转换面板的项本来就少，多一段反而要往下找。这一组的项不给选择键：
       同一个 id 在下面还会出现一次，键盘直达只该命中一个。 */
    if (mode === 'insert') {
      const all = [...blockInserts(), ...blockKinds()];
      const rec = bmRecent().map((id) => all.find((x) => x.id === id)).filter(Boolean);
      if (rec.length) {
        head(tt('最近使用'));
        rec.forEach((it) => item({ ...it, key: '' }, false));
        sep();
      }
    }
    head(mode === 'insert' ? tt('在下方插入') : tt('转换这一块'));
    let prevGroup = '';
    blockKinds().forEach((it) => {
      if (prevGroup && it.group && it.group !== prevGroup) sep();
      if (it.group) prevGroup = it.group;
      item(it, it.id === cur);
    });
    if (mode === 'insert') {
      sep();
      head(tt('插入'));
      blockInserts().forEach((it) => item(it, false));
    } else {
      sep();
      /* 转换面板底部补上块级删除：和「改类型」同属块操作。故意不给选择键、
         也不进键盘导航 —— 面板里 0~9 / w / d / s 是盲打键，↑↓ / End + Enter
         同样是盲按；破坏性操作只留鼠标这条明确路径。 */
      item({ id: 'deleteBlock', label: tt('删除这一块'), icon: 'trash-2', danger: true }, false, false);
    }
  }

  // 贴着按钮展开；右边放不下就翻到左边，下边放不下就往上收
  const hr = el.wHandle.getBoundingClientRect();
  const mw = box.offsetWidth || 198;
  const mh = box.offsetHeight || 280;
  let left = hr.right + 8;
  let top = hr.top - 5;
  if (left + mw > window.innerWidth - 8) left = Math.max(8, hr.left - mw - 4);
  if (top + mh > window.innerHeight - 8) top = Math.max(8, window.innerHeight - mh - 8);
  box.style.left = Math.round(left) + 'px';
  box.style.top = Math.round(top) + 'px';
  /* 高亮要落在真正被点的那个按钮上：点 + 却亮抓手，会让人以为菜单开错了 */
  el.whAdd.classList.toggle('open', mode === 'insert');
  el.whMenu.classList.toggle('open', mode === 'convert');
}

/** 文本元素里的字符偏移 → DOM 位置。口径与 wysiwyg 的 offsetIn 一致
    （TreeWalker 只数文本节点，`<br>` 不算，零宽空格算一个字符）。 */
function textPosAt(root, offset) {
  const walk = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let left = Math.max(0, offset | 0);
  let node = walk.nextNode();
  let last = null;
  while (node) {
    const len = node.nodeValue.length;
    if (left <= len) return { node, off: left };
    left -= len;
    last = node;
    node = walk.nextNode();
  }
  return last ? { node: last, off: last.nodeValue.length } : { node: root, off: 0 };
}

/** 光标在 root 里的字符偏移；选区为空或不在 root 里返回 -1 */
function caretOffsetIn(root) {
  const sel = window.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return -1;
  const r = sel.getRangeAt(0);
  if (!root.contains(r.startContainer)) return -1;
  const pre = document.createRange();
  pre.selectNodeContents(root);
  pre.setEnd(r.startContainer, r.startOffset);
  return pre.toString().length;
}

/** 光标在某个块的 `.w-text` 里的字符偏移，**允许光标停在块元素本身**。
 *
 *  为什么需要它：把一行里最后一个字删掉之后，Chromium 会把文本节点连同光标一起
 *  上提到 `.w-block`（`.w-text` 里只剩一个 `<br>`），于是 `caretOffsetIn(t)` 的
 *  `root.contains(startContainer)` 当场失败、返回 -1 —— 「新行里打了字再删掉，
 *  接着敲 `/` 唤不出插入面板」就是这么来的（光标根本不在 `.w-text` 里）。
 *  这里按边界折算：落点在 `.w-text` 之前算 0，之后算末位。 */
function caretOffsetInBlock(block) {
  const t = block && block.querySelector('.w-text');
  if (!t) return -1;
  const sel = window.getSelection();
  if (!sel.rangeCount || !sel.isCollapsed) return -1;
  const r = sel.getRangeAt(0);
  if (t.contains(r.startContainer)) return caretOffsetIn(t);
  if (r.startContainer !== block) return -1;
  /* 块里除了 .w-text 还有可能就是列表符号 / 标题井号这些，按节点序判断前后 */
  let seen = false;
  for (let i = 0; i < r.startOffset && i < block.childNodes.length; i++) {
    if (block.childNodes[i] === t) { seen = true; break; }
  }
  return seen ? 0 : t.textContent.length;
}

/** 把被 "/" 吞掉的那个字符还给用户。只有「面板关了却什么都没选」才走这里。
    插回的是**原偏移**，不是当前光标 —— 点了一下别处再关面板，那个斜杠也该回到
    它本来该在的位置，而不是跟到新光标处。 */
function restoreSlash() {
  const s = slashAt;
  slashAt = null;
  if (!s) return;
  /* 面板还开着的这期间用户可能切了模式/切了标签：那时编辑区里的内容已经不是
     「他打字时那一份」，再往里插字符只会插到别人身上。丢掉比分错地方好。 */
  if (!isWysMode()) return;
  const block = s.block;
  if (!block || !block.isConnected) return;
  const t = block.querySelector('.w-text');
  if (!t) return;
  /* 光标还停在原处（Esc / 打字触发关闭）才把光标推到斜杠后面；
     已经点到别处的就别抢焦点。判据和开面板时同一套口径（能认「光标停在块上」）。 */
  const stick = caretOffsetInBlock(block) === s.off;
  const p = textPosAt(t, s.off);
  const r = document.createRange();
  try { r.setStart(p.node, p.off); } catch { return; }
  r.collapse(true);
  const ch = document.createTextNode('/');
  r.insertNode(ch);
  if (stick) {
    const sel = window.getSelection();
    const r2 = document.createRange();
    r2.setStartAfter(ch);
    r2.collapse(true);
    sel.removeAllRanges();
    sel.addRange(r2);
  }
  wys.flush();
}

function closeBlockMenu() {
  el.wBlockMenu.classList.add('hidden');
  el.wBlockMenu.innerHTML = '';
  bmRows = [];
  bmHot = -1;
  bmFromSlash = false;
  el.whAdd.classList.remove('open');
  el.whMenu.classList.remove('open');
  /* 没选东西就关掉 = 那个 "/" 得还给用户。放在清完 UI 之后：它要往正文里
     插字符、重排，菜单还留着会跟着抖一下。 */
  restoreSlash();
}

/** 高亮第 i 项（-1 = 都不亮），并保证它在菜单可视范围内 */
function bmHover(i) {
  bmHot = i;
  bmRows.forEach((b, n) => b.classList.toggle('hot', n === i));
  const b = bmRows[i];
  if (!b) return;
  /* 不用 scrollIntoView：它会把所有可滚动祖先一起滚，正文会跟着跳一下。
     菜单自己这层的 overflow 才是要调的对象。 */
  const box = el.wBlockMenu;
  const top = b.offsetTop;
  const h = b.offsetHeight;
  if (top < box.scrollTop) box.scrollTop = top - 4;
  else if (top + h > box.scrollTop + box.clientHeight) box.scrollTop = top + h - box.clientHeight + 4;
}

/** ↑↓ 环绕着走，跟顶栏菜单一个手感 */
function bmStep(dir) {
  const n = bmRows.length;
  if (!n) return;
  let i = bmHot;
  for (let k = 0; k < n; k++) {
    i = (i + dir + n) % n;
    if (bmRows[i] && !bmRows[i].disabled) { bmHover(i); return; }
  }
}

function bmRun(id) {
  const block = handleBlock;
  const mode = bmMode;
  const fromSlash = bmFromSlash;
  rememberBlockKind(id);
  /* 选定了就不再补斜杠：那个 "/" 是触发符，跟菜单里的项一起消费掉 */
  slashAt = null;
  closeBlockMenu();
  if (!block || !block.isConnected) return;
  if (mode === 'insert') {
    if (id === 'blank') {
      /* 「插入空行」永远在下方真开一行，不走 slash 面板的「空块复用」——
         那一支会让用户在空段落里按 / 选它时看起来什么都没发生。 */
      const nb = wys.insertEmptyAfter(block);
      wys.focusBlock(nb);
      wys.flush();
    } else if (SELF_INSERTING.has(id)) {
      /* 分割线没有光标位：除了「再插一条线」（它就插在线后面），其余
         自动插入都要一段正文落脚 —— 先在线下方开一行，命令再落进去。 */
      const at = block.dataset.type === 'hr' && id !== 'hr' ? wys.insertEmptyAfter(block) : block;
      wys.focusBlock(at, true);
      commands[id]?.();
    } else {
      /* 从 "/" 进面板、而这一块本来就是空的：直接把这块改掉。
         否则用户会看到「斜杠没了，标题出现在下面一行」，还留一个空段落。 */
      const reuse = fromSlash && !(block.textContent || '').replace(/[\s\u200b]/g, '');
      const nb = reuse ? block : wys.insertEmptyAfter(block);
      wys.focusBlock(nb);
      if (id !== 'body') commands[id]?.();
    }
  } else {
    wys.focusBlock(block);
    commands[id]?.();
  }
  clearTimeout(handleTimer);
  /* 操作可能换了块（插入新块 / 转换类型），锚点跟到操作后的光标处 */
  handleTimer = setTimeout(() => {
    anchorBlock = wys.currentBlock() || anchorBlock;
    refreshHandle();
  }, 0);
}

/* ---------------- 手柄拖动排序 ----------------
   Notion 的 grip：按住往上/下拖 = 搬动这一块（选中的话搬整组），松手落下；
   不拖 = 就是点了一下，开块菜单。用 pointer 事件而不是 HTML5 drag ——
   后者在 WebView2 里拖影子图与 setPointerCapture 会互相打架，也没法做到
   「松手才提交」。 */
let gripDrag = null;          // { block, list, y0, y, moved, target }
let dropLine = null;
let dragScrollRaf = 0;
/* 上次「pointerup 判定为点击」的时刻。合成 click（辅助技术、键盘 Enter、
   测试脚本）不走 pointer 序列，需要一条兜底路径；用时间戳把两条路去重，
   否则真实点击会开一次、click 再开一次 = 点开又立刻收起。 */
let gripMenuTs = 0;

function ensureDropLine() {
  if (dropLine && dropLine.isConnected) return dropLine;
  dropLine = document.createElement('div');
  dropLine.className = 'w-drop-line hidden';
  el.editWrap.appendChild(dropLine);
  return dropLine;
}

/** 落点指示线：画在目标块的上边或下边，横跨它的宽度 */
function paintDropLine(t) {
  const line = ensureDropLine();
  if (!t || !t.block.isConnected) { line.classList.add('hidden'); return; }
  const host = el.editWrap.getBoundingClientRect();
  const r = t.block.getBoundingClientRect();
  /* 不要在这里再加 wysiwyg.scrollTop：块的 rect 已经是当前视口坐标，
     减掉容器顶就是相对 .edit-wrap 的偏移。之前多加了一次滚动距离 ——
     文档一滚，线被推到视口外，看起来就像「拖的时候压根没有插入位置」。 */
  const y = (t.after ? r.bottom : r.top) - host.top;
  line.style.top = Math.round(y - 1) + 'px';
  line.style.left = Math.round(r.left - host.left) + 'px';
  line.style.width = Math.round(r.width) + 'px';
  line.classList.remove('hidden');
}

/** 指针落点 → { block, after }。跳过正在拖的那几块：拖着自己划过去时
    不该出现「插到自己前面」这种落点（dropBlocks 也会拒，但线不该先骗人）。 */
function dropTargetAt(clientY) {
  const skip = new Set(gripDrag ? gripDrag.list : []);
  const kids = [...el.wysiwyg.children].filter((b) => b.classList.contains('w-block') && !skip.has(b));
  if (!kids.length) return null;
  for (const b of kids) {
    const r = b.getBoundingClientRect();
    if (clientY < r.top + r.height / 2) return { block: b, after: false };
  }
  return { block: kids[kids.length - 1], after: true };
}

/** 拖到视口上下边缘时自动滚，滚完落点跟着变 —— 长文档里不滚就等于搬不远 */
function dragAutoScroll(clientY) {
  const host = el.editWrap.getBoundingClientRect();
  const edge = 48;
  let d = 0;
  if (clientY < host.top + edge) d = -(host.top + edge - clientY) / 3;
  else if (clientY > host.bottom - edge) d = (clientY - host.bottom + edge) / 3;
  if (!d) return false;
  const before = el.wysiwyg.scrollTop;
  el.wysiwyg.scrollTop = before + Math.max(-28, Math.min(28, d));
  return el.wysiwyg.scrollTop !== before;
}

/** 拖拽中的 rAF：指针停在边缘不动时 pointermove 不再来，只能自己循环 */
function dragLoop() {
  if (!gripDrag) return;
  if (dragAutoScroll(gripDrag.y)) {
    gripDrag.target = dropTargetAt(gripDrag.y);
    paintDropLine(gripDrag.target);
  }
  dragScrollRaf = requestAnimationFrame(dragLoop);
}

/** 指针移动：超过 5px 才算拖（手抖不算），之后每帧更新落点线 */
function onGripMove(clientY) {
  gripDrag.y = clientY;
  if (!gripDrag.moved) {
    if (Math.abs(clientY - gripDrag.y0) < 5) return;
    gripDrag.moved = true;
    for (const b of gripDrag.list) b.classList.add('w-dragging');
    el.editWrap.classList.add('w-dragging-active');
    clearTimeout(handleIdleTimer);
    dragScrollRaf = requestAnimationFrame(dragLoop);
  }
  gripDrag.target = dropTargetAt(clientY);
  paintDropLine(gripDrag.target);
}

function setupGrip() {
  const grip = el.whMenu;
  grip.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || !isWysMode()) return;
    const block = handleBlock;
    if (!block || !block.isConnected) return;
    e.preventDefault();
    /* 三个修饰键是三种意思，别混：
       Ctrl/Cmd+点 = 这一块加进 / 移出选中集（不连续多选，文件管理器的手感）；
       Shift+点 = 从锚块扩成连续一段。
       两下都只要「选」，不拖、不开菜单：这一下的意思是「我要对这一整块做点什么」，
       菜单会挡住要选的目标。顺手记时间戳：pointerup 之后浏览器还会派发一次 click，
       那条兜底路径会立刻把菜单打开 —— 选完就弹菜单正是最烦人的那种。 */
    /* 已经在选择模式里：点抓手的作用按修饰键分三条，别让「模式」把 Shift 吃掉：
       Shift = 从锚块扩成连续一段（和模式里点正文同一口径）；
       其余（含无修饰键）= 选 / 不选这一块。抓手是「就选这一块，别扩成一片」
       的唯一入口 —— 想再选远一点的另一块时，用户自然会去点那一行的抓手。
       以前这一步被 CSS 藏掉了，点下去落到 titlebar 上，看起来就是
       「Ctrl 加选不生效」。 */
    if (wys.blockSelSet && wys.blockSelSet.size) {
      gripMenuTs = performance.now();
      /* Shift 走 selectBlockRange，⛔ 别用 selectBlock({additive:true})：
         后者在「锚块只是单选」时会把整片取消 —— 想按住 Shift 从锚块往外
         扩一段，结果一按就全没了。 */
      if (e.shiftKey) wys.selectBlockRange(block);
      else wys.toggleBlockSel(block);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      gripMenuTs = performance.now();
      wys.toggleBlockSel(block);
      return;
    }
    if (e.shiftKey) {
      gripMenuTs = performance.now();
      wys.selectBlock(block, { additive: true });
      return;
    }
    gripDrag = { block, list: wys.dragGroup(block), y0: e.clientY, y: e.clientY, moved: false, target: null };
    try { grip.setPointerCapture(e.pointerId); } catch { /* 老宿主没有捕获也能拖 */ }
  });

  grip.addEventListener('pointermove', (e) => {
    if (!gripDrag) return;
    onGripMove(e.clientY);
  });

  /* move / up 挂在 document 上而不是手柄上：setPointerCapture 在个别宿主里
     会失败（合成事件、指针被别的层抢走），那时手柄收不到后续事件，
     拖到一半就断了。挂 document 只靠 gripDrag 状态判断，两条路都能走。 */
  document.addEventListener('pointermove', (e) => {
    if (!gripDrag) return;
    onGripMove(e.clientY);
  });

  const finish = (commit) => {
    if (!gripDrag) return;
    const g = gripDrag;
    gripDrag = null;
    cancelAnimationFrame(dragScrollRaf);
    dragScrollRaf = 0;
    for (const b of g.list) b.classList.remove('w-dragging');
    el.editWrap.classList.remove('w-dragging-active');
    if (dropLine) dropLine.classList.add('hidden');
    /* 这一下 pointer 序列已经处理完了（拖完 / 点了一下 / 取消）。
       记时间戳挡住随后那次 click —— 否则拖完松手会顺手把菜单弹出来。 */
    gripMenuTs = performance.now();
    if (!g.moved) { openBlockMenu('convert'); return; }   // 没拖动 = 一次点击
    if (!commit || !g.target) return;
    if (wys.dropBlocks(g.list, g.target.block, g.target.after)) {
      /* 搬完让手柄跟到搬走的那一块上，别停在原来的位置 */
      anchorBlock = g.list[g.list.length - 1];
      const first = g.list[0];
      if (first) first.scrollIntoView({ block: 'nearest' });
      refreshHandle();
    }
  };
  document.addEventListener('pointerup', () => finish(true));
  document.addEventListener('pointercancel', () => finish(false));
  /* 键盘 Enter/空格与辅助技术走的是 click，没有 pointer 序列；
     pointerup 那一路已经在同一瞬间开过菜单，用时间戳把它让开。 */
  grip.addEventListener('click', () => {
    if (performance.now() - gripMenuTs < 500) return;
    openBlockMenu('convert');
  });
  /* 指针捕获期间 pointerup 一定回到 grip；但窗口失焦时不会，兜一层 */
  window.addEventListener('blur', () => { if (gripDrag) finish(false); });
}

function setupBlockHandle() {
  if (!el.wHandle) return;
  el.wysiwyg.addEventListener('mousemove', (e) => {
    if (!isWysMode()) return;
    if (gripDrag) return;            // 拖块时手柄钉在拖拽起点，不跟着鼠标跑
    pointerInside = true;
    /* 菜单开着时一律不响应：手柄和菜单之间有缝，鼠标从按钮挪到菜单必然
       经过编辑区，这里若继续跑就会当场把菜单收掉（用户根本来不及点）。
       关菜单只认「点编辑区别处」「Esc」「滚动」三条路。 */
    if (blockMenuOpen()) return;
    const b = e.target.closest ? e.target.closest('.w-block') : null;
    /* 选择模式里按几何判「这一行」：.w-block 的盒子只有文字那么宽，
       鼠标压到行右侧空白时 closest 落空，手柄就会赖在上一行不动 ——
       用户想去点「这一行」的抓手，抓的却是上一行。 */
    const hit = b || (wys.blockSelSet && wys.blockSelSet.size
      ? wys.blockAtPoint(e.clientX, e.clientY) : null);
    /* Notion 式：压在块上就贴过去（并取消待执行的收起）；没压在任何块上
       （行间空隙、左右页边距）则启动收起 —— 鼠标停在哪一行，手柄就在哪一行。 */
    if (!hit) { scheduleHandleHide(); return; }
    cancelHandleHide();
    if (hit === anchorBlock) return;
    anchorBlock = hit;
    refreshHandle();
  });
  el.wysiwyg.addEventListener('mouseenter', () => { pointerInside = true; });
  /* 鼠标移出编辑区（去预览、去菜单、出窗口）：和离开块一样收起 */
  el.wysiwyg.addEventListener('mouseleave', () => { pointerInside = false; scheduleHandleHide(); });
  /* 滚动会让菜单和它的块错位，这时关掉比让它悬在空中好 */
  el.wysiwyg.addEventListener('scroll', () => {
    if (blockMenuOpen()) closeBlockMenu();
    refreshHandle();
  }, { passive: true });

  /* 选区字符数（三种模式共用一个监听，见 syncSelCount） */
  document.addEventListener('selectionchange', syncSelCount);

  /* 键盘移动光标时才让锚点跟着走；鼠标在场时以鼠标压着的块为准 */
  document.addEventListener('selectionchange', () => {
    if (!isWysMode() || blockMenuOpen()) return;
    clearTimeout(handleTimer);
    handleTimer = setTimeout(() => {
      if (pointerInside && anchorBlock && anchorBlock.isConnected) return;
      const c = wys.currentBlock();
      if (c) anchorBlock = c;
      refreshHandle();
    }, 0);
  });

  /* ---- "/" 起一个插入面板（手不离键盘） ----
     只认「空行」：这一块里没有任何文字时敲 "/" 才弹面板。行里已经写了东西
     （哪怕光标在行首、或前面是空白）都不弹 —— 日期 2026/11、路径 a/b、分数 1/2、
     "先写正文再补斜杠" 都归正常输入。代码块 / 公式块 / 表格单元格里也不弹 ——
     那里的 "/" 是正文里的字符。 */
  el.wysiwyg.addEventListener('keydown', (e) => {
    if (e.defaultPrevented || e.key !== '/') return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.isComposing || e.keyCode === 229) return;   // 组字中：标点归输入法
    if (!isWysMode() || blockMenuOpen()) return;
    const block = wys.currentBlock();
    if (!block || wys.currentCell()) return;
    if (!/^(p|h[1-6]|li|lc|bq)$/.test(block.dataset.type || '')) return;
    const t = block.querySelector('.w-text');
    if (!t) return;
    /* 用 block 口径读偏移：删空一行之后光标会停在 .w-block 上（不在 .w-text 里），
       非空口径会直接判 -1 —— 「打了字再删掉就唤不出面板」正是这个原因 */
    const off = caretOffsetInBlock(block);
    if (off < 0) return;
    /* 只有真正空的行才弹。用整块判空而不是「光标前是空白」——后者会让
       "已写好的文字 " 后面再敲 "/" 也弹出来，打断正常输入。 */
    if (!wys.isEmptyBlock(block) || t.querySelector('img')) return;
    /* 先确认菜单真能开（手柄落到这一块上），能开才吞掉这个字符 ——
       否则 "/" 被 preventDefault 掉了、菜单又没出来，字符就凭空没了 */
    anchorBlock = block;
    placeHandle(block);
    if (handleBlock !== block) return;
    e.preventDefault();
    slashAt = { block, off };
    openBlockMenu('insert', true);
  }, true);

  /* 输入法开始组字 = 用户要打中文了，面板不能再占着按键：否则「按 1 选第一个
     候选词」会变成「按 1 选了标题」。组字中的 keydown 本来就是 229/isComposing，
     到不了上面的分支，这条只是把「菜单悬在半空不动」这个歧义彻底收掉。 */
  document.addEventListener('compositionstart', () => {
    if (blockMenuOpen()) closeBlockMenu();
  }, true);

  /* 鼠标从正文移向按钮要穿过左侧留白（那段不属于任何块，会 scheduleHandleHide）。
     进出手柄本身要接管这个收起计时：进来取消、出去重新开始，按钮才点得到。 */
  el.wHandle.addEventListener('mouseenter', cancelHandleHide);
  el.wHandle.addEventListener('mouseleave', scheduleHandleHide);
  for (const b of [el.whAdd, el.whMenu, el.whFold]) b.addEventListener('mousedown', (e) => e.preventDefault());
  el.whAdd.onclick = () => openBlockMenu('insert');
  /* 折起来 / 展开：纯视图状态，存在标签上（folds），一个字节都不进 md */
  el.whFold.addEventListener('click', () => {
    const b = handleBlock;
    if (!b || !b.isConnected) return;
    const t = activeTab();
    const folded = wys.toggleFold(b);
    const key = wys.foldKey(b);
    if (t) {
      if (!t.folds) t.folds = new Set();
      if (folded) t.folds.add(key); else t.folds.delete(key);
    }
    /* 光标如果在刚被藏起来的那几块里，它会跟着 display:none 一起消失 ——
       把光标收回标题末尾，用户接着打字还在原地。 */
    const cur = wys.currentBlock();
    if (cur && cur.classList.contains('w-fold-hide')) wys.focusBlock(b, true);
    anchorBlock = b;
    placeHandle(b);
  });
  setupGrip();

  document.addEventListener('mousedown', (e) => {
    if (el.wBlockMenu.classList.contains('hidden')) return;
    if (el.wBlockMenu.contains(e.target) || el.wHandle.contains(e.target)) return;
    closeBlockMenu();
  });
  /* 菜单开着时的键盘：↑↓ Home End 选，Enter 执行，Esc 关。
     其余按键（字母、空格、退格）一律当成「我要打字了」—— 收起菜单、事件照常往下走，
     字符落进正文。不能像顶栏菜单那样拿空格当执行：这里焦点始终在编辑区，
     按空格的人百分之百是想打空格。Tab / ←→ 同理（不拦，让焦点或光标照常动）。 */
  document.addEventListener('keydown', (e) => {
    if (el.wBlockMenu.classList.contains('hidden')) return;
    /* 输入法组字中：Enter 是选候选，不是执行菜单项。229 是旧浏览器给的组字标记 */
    if (e.isComposing || e.keyCode === 229) return;
    const k = e.key;
    if (k === 'Escape') {
      e.preventDefault(); e.stopPropagation();
      closeBlockMenu();
      return;
    }
    /* "/"：面板开着的这一下，用户要的是「关掉面板并打一个斜杠」。
       由 "/" 唤醒的面板，原斜杠会被 closeBlockMenu 补回，所以这一下不再落字；
       点 + 号打开的面板没有待补的斜杠，字符照常落下。
       stopPropagation 是必须的：编辑区那层 "/" 监听不能用「菜单是否开着」来判断
       （此时已经关了），会当场把面板重新弹出来。 */
    if (k === '/') {
      if (slashAt) e.preventDefault();
      closeBlockMenu();
      e.stopPropagation();
      return;
    }
    if (k === 'Tab' || k === 'ArrowLeft' || k === 'ArrowRight') { closeBlockMenu(); return; }
    if (k === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); bmStep(1); return; }
    if (k === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); bmStep(-1); return; }
    if (k === 'Home') { e.preventDefault(); e.stopPropagation(); bmHover(0); return; }
    if (k === 'End') { e.preventDefault(); e.stopPropagation(); bmHover(bmRows.length - 1); return; }
    if (k === 'Enter') {
      if (bmHot >= 0 && bmRows[bmHot]) { e.preventDefault(); e.stopPropagation(); bmRows[bmHot].click(); }
      else closeBlockMenu();
      return;
    }
    /* 单字符直达：面板开着的这瞬间，数字和字母是「选择」不是「打字」。
       精确匹配优先 —— t 与 T 是同一族的两档（表格 3×3 / 自定大小）。
       没命中的字符照常掉进下面的「收起菜单、字符落进正文」，所以
       "/abc" 这种「其实想打斜杠」的输入只会多闪一下面板，不丢字。 */
    if (!e.ctrlKey && !e.metaKey && !e.altKey && k.length === 1) {
      const lk = k.toLowerCase();
      const hit = bmRows.find((b) => b.dataset.key === k)
        || bmRows.find((b) => b.dataset.key && b.dataset.key.toLowerCase() === lk);
      if (hit) { e.preventDefault(); e.stopPropagation(); hit.click(); return; }
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) closeBlockMenu();
  }, true);
}

/* ---------------- 所见即所得：选区浮动格式条 ----------------
   选了字之后，格式只能走右键菜单或背快捷键 —— 右键里还分文字 / 段落 / 表格
   三套菜单，想加粗得先找对区域。这里在选区上方浮一条 6 键工具条：
   加粗 / 斜体 / 删除线 / 行内代码 / 链接 / 高亮，点一下即生效。
   不抢焦点：按钮 mousedown 一律 preventDefault，选区原封不动留在正文里。 */
let wysFloatRaf = 0;
let wysFloatDown = false;     // 正在拖选：松手之前不弹，免得压在拖选终点下面
/* 只有纯文字块才配行内格式；代码块、公式、表格、分割线、图片块都不弹
   （表格里的行内格式仍可走右键菜单，那里知道「单格内才允许」） */
const WYS_FLOAT_KINDS = new Set(['p', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'lc', 'bq']);

function checkWysFloat() {
  const bar = el.wysFloat;
  if (!bar) return;
  const hide = () => bar.classList.add('hidden');
  const t = activeTab();
  if (!isWysMode() || blockMenuOpen() || wysFloatDown
      || document.querySelector('.ctx-menu')
      || !t || t.mode !== 'wysiwyg' || renderedTabId !== t.id) { hide(); return; }
  const sel = window.getSelection();
  if (!sel || !sel.rangeCount || sel.isCollapsed) { hide(); return; }
  const range = sel.getRangeAt(0);
  if (!String(sel).trim()) { hide(); return; }
  const elOf = (n) => (n && n.nodeType === 1 ? n : (n ? n.parentElement : null));
  const from = elOf(range.startContainer);
  const to = elOf(range.endContainer);
  const root = el.wysiwyg;
  if (!from || !to || !root.contains(from) || !root.contains(to)) { hide(); return; }
  const b1 = from.closest('.w-block');
  const b2 = to.closest('.w-block');
  /* 跨块选区没有自洽的行内格式语义（包进去会把块结构拆散）—— 不弹 */
  if (!b1 || b1 !== b2 || !WYS_FLOAT_KINDS.has(b1.dataset.type || '')) { hide(); return; }

  /* 当前选区命中的格式点亮：已经加粗的字再点一次就是取消 */
  const inTag = (q) => !!(from.closest(q) || to.closest(q));
  const state = {
    bold: inTag('b, strong'),
    italic: inTag('i, em'),
    strike: inTag('s, strike, del'),
    code: inTag('code'),
    link: inTag('a'),
    highlight: inTag('mark'),
  };
  bar.querySelectorAll('button[data-fmt]').forEach((b) => {
    const on = !!state[b.dataset.fmt];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });

  /* 先摘 hidden 再量尺寸（量隐藏元素拿到 0）；定位一律 fixed + 视口坐标 */
  bar.classList.remove('hidden');
  const rect = range.getBoundingClientRect();
  if (!rect || (!rect.width && !rect.height)) { hide(); return; }
  const pad = 8;
  const bw = bar.offsetWidth || 218;
  const bh = bar.offsetHeight || 34;
  let left = rect.left + rect.width / 2 - bw / 2;
  left = Math.max(pad, Math.min(window.innerWidth - pad - bw, left));
  let top = rect.top - bh - 9;
  if (top < pad) top = rect.bottom + 9;        // 上方放不下 → 翻到选区下方
  if (top + bh > window.innerHeight - pad) top = Math.max(pad, window.innerHeight - pad - bh);
  bar.style.left = `${Math.round(left)}px`;
  bar.style.top = `${Math.round(top)}px`;
}

function scheduleWysFloat() {
  if (wysFloatRaf) return;
  wysFloatRaf = requestAnimationFrame(() => {
    wysFloatRaf = 0;
    checkWysFloat();
  });
}

function setupWysFloat() {
  const bar = el.wysFloat;
  if (!bar) return;
  const run = {
    bold: () => commands.bold(),
    italic: () => commands.italic(),
    strike: () => commands.strike(),
    code: () => commands.inlineCode(),
    link: () => commands.link(),
    highlight: () => commands.highlight(),
  };
  bar.querySelectorAll('button[data-fmt]').forEach((b) => {
    b.addEventListener('mousedown', (e) => e.preventDefault());   // 保住选区
    b.onclick = () => {
      const fn = run[b.dataset.fmt];
      if (!fn) return;
      fn();
      scheduleWysFloat();
    };
  });
  document.addEventListener('selectionchange', scheduleWysFloat);
  el.wysiwyg.addEventListener('mousedown', () => { wysFloatDown = true; scheduleWysFloat(); });
  document.addEventListener('mouseup', () => {
    if (!wysFloatDown) return;
    wysFloatDown = false;
    scheduleWysFloat();
  });
  /* Esc 只收起浮条，不动选区也不拦事件（块菜单 / 专注模式另有自己的 Esc） */
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && !bar.classList.contains('hidden')) bar.classList.add('hidden');
  }, true);
  /* 滚动 / 改窗口大小 / 失焦：浮条和选区会错位，先收起来 */
  el.wysiwyg.addEventListener('scroll', () => bar.classList.add('hidden'), { passive: true });
  window.addEventListener('resize', () => bar.classList.add('hidden'));
  window.addEventListener('blur', () => bar.classList.add('hidden'));
  /* 任何右键菜单弹出（含标签、文件树、预览面的菜单）：选区格式条、块面板
     立刻让位，保证同一时刻只有一张浮层菜单。
     ⛔ 别在这里收图片缩放框：右键点在图片上时它必须留着（选中态不能因为开菜单就丢，
     菜单顶上的「图片」对齐组也靠它）；右键点在别处时，wysiwyg 的 document 捕获
     pointerdown 已经先把框收掉了（见 wysiwyg.js 里那条「点到别处就收起」）。 */
  document.addEventListener('ez-menu-open', () => {
    bar.classList.add('hidden');
    if (blockMenuOpen()) closeBlockMenu();
  });
}

/* ---------------- 事件绑定 ---------------- */

/** 块选中态的右键菜单：只作用于选中的那几块。
    这是模式里唯一的「说明书」—— 进去之后不用记快捷键，看一眼菜单就知道能做什么。
    整组转换走 setSelectionType：一次入栈，Ctrl+Z 一步退回整批。 */
function blockSelMenu(x, y) {
  const n = wys.blockSelSet.size;
  const toType = (label, type, opts) => ({ label, action: () => wys.setSelectionType(type, opts) });
  /* 非连续选中时上移/下移没有自洽语义（1、3 各滑一格会把中间没选的块推乱），
     置灰而不是隐藏：让人看见「有这功能，只是现在不能用」。 */
  const canMove = wys.isContiguousSelection();
  contextMenu(x, y, [
    { head: tt('已选 {n} 块', { n }) },
    { label: tt('上移'), shortcut: 'Ctrl+Shift+↑', disabled: !canMove, action: () => wys.moveSelection(-1) },
    { label: tt('下移'), shortcut: 'Ctrl+Shift+↓', disabled: !canMove, action: () => wys.moveSelection(1) },
    { sep: true },
    { head: tt('类型') },
    { row: [
      toType(tt('正文'), 'p'), toType(tt('标题 1'), 'h1'),
      toType(tt('标题 2'), 'h2'), toType(tt('标题 3'), 'h3'),
    ] },
    { row: [
      toType(tt('无序列表'), 'li', { list: 'ul' }), toType(tt('有序列表'), 'li', { list: 'ol' }),
      toType(tt('引用'), 'bq'), toType(tt('代码块'), 'code'),
    ] },
    { sep: true },
    { label: tt('复制为 Markdown'), action: () => writeClipboard(wys.selectionMarkdown()) },
    { label: tt('取消选择'), shortcut: 'Esc', action: () => wys.clearBlockSel() },
    { sep: true },
    { label: n > 1 ? tt('删除 {n} 块', { n }) : tt('删除'), danger: true, action: () => wys.deleteSelection() },
  ]);
}

function bindEvents() {
  /* 用 addEventListener 而不是 onclick：覆盖式赋值一旦被后续代码碰上就悄悄失效，
     而 addEventListener 至少不会互相顶掉 */
  const on = (id, fn) => { const n = $(id); if (n) n.addEventListener('click', fn); };

  /* 自绘标题栏：窗口按钮 + 最大化状态同步 */
  on('wcMin', () => win.minimize());
  on('wcMax', () => win.toggleMaximize());
  on('wcClose', () => commands.quit());
  let maxState = null;
  const syncMaxState = async () => {
    const max = !!(await win.isMaximized());
    if (max === maxState) return;
    maxState = max;
    if (el.wcMaxIcon) setIcon(el.wcMaxIcon, max ? 'copy' : 'square');
    if (el.wcMax) el.wcMax.title = max ? tt('还原') : tt('最大化');
  };
  window.addEventListener('resize', syncMaxState);
  setTimeout(syncMaxState, 80);

  /* 窗口失焦时让标题与窗口按钮变淡（Win11 原生标题栏就是这个行为） */
  const setBlur = (on) => document.body.classList.toggle('win-blur', on);
  window.addEventListener('blur', () => { setBlur(true); rememberCaret(); });
  window.addEventListener('focus', () => { setBlur(false); syncMaxState(); });
  document.addEventListener('visibilitychange', () => setBlur(document.hidden));

  on('btnUndo', commands.undo);
  on('btnRedo', commands.redo);
  on('btnFind', () => openFind());
  on('btnSave', commands.save);
  on('tabAdd', commands.new);
  /* 标签条溢出：滚轮横滚 + 「全部标签」下拉 + 拖标签时贴边自动滚 */
  $('tabMore').onclick = showTabList;
  el.tabs.addEventListener('wheel', tabWheel, { passive: false });
  window.addEventListener('resize', scheduleTabOverflow);

  $('btnMode').onclick = (e) => { e.stopPropagation(); el.modeMenu.classList.toggle('open'); };
  el.modeMenu.querySelectorAll('button[data-mode]').forEach((b) => {
    b.onclick = () => {
      if (b.dataset.ro) { toast(tt('内置手册是只读的')); return; }
      if (b.classList.contains('disabled')) { toast(tt('当前文件类型不支持该模式')); return; }
      setMode(b.dataset.mode, { fromActivate: true });
      el.modeMenu.classList.remove('open');
    };
  });
  document.addEventListener('mousedown', (e) => {
    if (!el.modeMenu.contains(e.target) && e.target.id !== 'btnMode' && !$('btnMode').contains(e.target)) {
      el.modeMenu.classList.remove('open');
    }
  });

  // 纯文本编辑区的内容变化、光标移动都由 PlainEditor 的 updateListener
  // 回调进来（相当于原来的 input / keyup / click），Tab 缩进和回车继承缩进
  // 也已由 CM6 的 keymap 接管。这里只剩右键菜单 —— CM6 不提供 UI。
  el.editor.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    // 菜单一弹出焦点就跑了，剪贴板命令前先把焦点还给编辑区
    const clip = (cmd) => () => { plain.focus(); try { document.execCommand(cmd); } catch {} };
    contextMenu(e.clientX, e.clientY, [
      { label: tt('剪切'), action: clip('cut') },
      { label: tt('复制'), action: clip('copy') },
      { label: tt('粘贴'), action: clip('paste') },
      { label: tt('全选'), action: () => { plain.focus(); plain.selectAll(); } },
      { sep: true },
      { label: tt('查找…'), shortcut: 'Ctrl+F', action: () => openFind() },
      { label: tt('替换…'), shortcut: 'Ctrl+H', action: () => openFind(true) },
      { label: tt('一键格式化'), shortcut: 'Ctrl+Alt+L', action: commands.format },
      { sep: true },
      { label: tt('转大写'), action: commands.upper },
      { label: tt('转小写'), action: commands.lower },
      { sep: true },
      /* 高亮两个字跟着选区状态换，和所见即所得那边同一套判断 */
      { label: selectionHighlighted() ? tt('取消高亮') : tt('高亮'), action: () => commands.highlight() },
      { label: tt('高亮重复行'), checked: dupPainted, action: () => commands.dupLines() },
      { sep: true },
      { lead: tt('换行'), seg: true, row: [
        { label: tt('自动换行'), hint: tt('长行折到下一行显示'), checked: () => settings.wrap !== false, action: () => commands.setWrap(true) },
        { label: tt('不换行'), hint: tt('长行不折行，横向滚动查看'), checked: () => settings.wrap === false, action: () => commands.setWrap(false) },
      ] },
    ]);
  });
  /* 预览区：双击图片放大看（和所见即所得同一盏灯箱） */
  el.preview.addEventListener('dblclick', (e) => {
    const img = e.target && e.target.closest ? e.target.closest('img') : null;
    if (!img || img.classList.contains('svg-pv-img')) return;
    e.preventDefault();
    openImageLightbox(img.currentSrc || img.src, img.alt || '');
  });

  /* 预览区右键：只读，所以不摆格式动作 —— 复制 / 全选 / 换行三件事。
     换行这一组和编辑区、所见即所得完全同一份实现，改哪儿都跟着变，
     用户在哪一面发现「这行太长」都能就地切掉。 */
  el.preview.addEventListener('contextmenu', (e) => {
    if (!activeTab()) return;
    e.preventDefault();
    const hasSel = !!String(window.getSelection() || '');
    contextMenu(e.clientX, e.clientY, [
      { label: tt('复制'), shortcut: 'Ctrl+C', disabled: !hasSel, action: () => { try { document.execCommand('copy'); } catch {} } },
      { label: tt('全选'), shortcut: 'Ctrl+A', action: () => {
        const r = document.createRange();
        r.selectNodeContents(el.preview);
        const s = window.getSelection();
        s.removeAllRanges();
        s.addRange(r);
      } },
      { sep: true },
      { lead: tt('换行'), seg: true, row: [
        { label: tt('自动换行'), hint: tt('长行折到下一行显示'), checked: () => settings.wrap !== false, action: () => commands.setWrap(true) },
        { label: tt('不换行'), hint: tt('长行不折行，横向滚动查看'), checked: () => settings.wrap === false, action: () => commands.setWrap(false) },
      ] },
    ]);
  });

  document.addEventListener('contextmenu', (e) => {
    if (e.target.closest('.wysiwyg')) {
      e.preventDefault();
      /* 块选中态先走专属菜单：文字格式那一套对着「整块」既没有焦点也说不通 ——
         这里要的是删几块、整组换类型、挪位置。 */
      if (wys.blockSelSet && wys.blockSelSet.size) {
        const hit = e.target.closest('.w-block');
        /* 右键点在选中集之外的块上：意思显然是「改成对这一块」，先把选中换过去 */
        if (hit && !wys.blockSelSet.has(hit)) wys.selectBlock(hit);
        blockSelMenu(e.clientX, e.clientY);
        return;
      }
      const tbl = wys.isInTable();
      /* 步进器会抢焦点，选区先存一份（见 applyTextSize） */
      wysMenuRange = saveRange();
      /* 这一套是所见即所得里唯一的右键入口，原来 23 项一口气竖排、7 条分隔线，
         表格里那一截足有 11 项，找「右对齐」得从上往下数。现在按「文字 / 段落 /
         表格」分组，同族动作横排一行：高度从约 870px 降到约 340px，
         当前标题级别和本列对齐方式还能点亮，不用点进去试 */
      /* 光标落在图片上时，菜单顶上加一组「图片」：宽度用右下角拖，
         这里只管对齐。快照一次就够 —— 菜单点完即关，不会需要在打开期间刷新 */
      const imgAlign = imageAlignNow();
      const items = [
        ...(imgAlign === null ? [] : [
          { head: tt('图片') },
          { lead: tt('对齐'), row: [
            { label: tt('左'), aria: tt('图片左对齐'), hint: tt('图片左对齐'), checked: () => imgAlign === 'left', action: () => commands.imageAlignLeft() },
            { label: tt('居中'), aria: tt('图片居中'), hint: tt('图片居中'), checked: () => imgAlign === 'center', action: () => commands.imageAlignCenter() },
            { label: tt('右'), aria: tt('图片右对齐'), hint: tt('图片右对齐'), checked: () => imgAlign === 'right', action: () => commands.imageAlignRight() },
            { label: tt('默认'), aria: tt('回到普通的行内图片'), hint: tt('回到普通的行内图片'), reset: true, checked: () => imgAlign === '', action: () => commands.imageAlignNone() },
          ] },
          /* 分组之间拉一条线：标题字号只比正文小一号，光靠留白不够分家 */
          { sep: true },
        ]),

        { head: tt('文字') },
        /* 每一行参数都带一个左侧 lead —— 从「样式」这行开始，菜单的读法就是
           「标题 → 这一行管什么 → 控件」，缺一个 lead 就等于突然从标题跳到按钮 */
        { lead: tt('样式'), bar: true, row: [
          { label: tt('加粗'), hint: tt('加粗'), icon: 'bold', iconOnly: true, shortcut: 'Ctrl+B', action: () => commands.bold() },
          { label: tt('斜体'), hint: tt('斜体'), icon: 'italic', iconOnly: true, shortcut: 'Ctrl+I', action: () => commands.italic() },
          { label: tt('删除线'), hint: tt('删除线'), icon: 'strikethrough', iconOnly: true, shortcut: 'Ctrl+Shift+X', action: () => commands.strike() },
          { label: tt('行内代码'), hint: tt('行内代码'), icon: 'code', iconOnly: true, action: () => commands.inlineCode() },
          { label: tt('插入链接'), hint: tt('插入链接'), icon: 'link', iconOnly: true, shortcut: 'Ctrl+K', action: () => commands.link() },
          /* 高亮放在同一行的末尾，但它是「开关」不是「加了就一直在」：
             点亮 = 选区已经标过，再点一下取消。文字按钮不用图标 —— 图标集里没有荧光笔，
             临时画一个比多几像素宽度更容易走样 */
          { label: tt('高亮'), hint: tt('把选中的文字标亮（==文字==）'), checked: selectionHighlighted, action: () => commands.highlight() },
        ] },
        /* 颜色与字号：紧跟在加粗/斜体那一行下面，同属「文字」。
           色板只画色点、不写色名（色名放 title），九个才排得下一行。
           「默认」放在末尾单独一项：它是「去掉」，和九个色不是同一类动作 */
        { lead: tt('颜色'), sw: true, row: [
          ...TEXT_COLORS.map((c) => ({
            label: tt(c.key),
            hint: tt('{name}色文字', { name: tt(c.key) }),
            swatch: c.hex,
            iconOnly: true,
            checked: () => spanStyleNow().color === c.hex,
            action: () => commands.textColor(c.hex),
          })),
          { label: tt('默认'), aria: tt('恢复正文颜色'), hint: tt('恢复正文颜色'), reset: true, checked: () => spanStyleNow().color === '', action: () => commands.textColorNone() },
        ] },
        { lead: tt('字号'), num: true, row: [
          ...TEXT_SIZES.map((n) => ({
            label: String(n),
            hint: tt('{n} 像素', { n }),
            checked: () => spanStyleNow().size === n,
            action: () => commands.textSize(n),
          })),
          /* 档位之外的值靠这个步进器：− / ＋ 一次一像素，也可以直接敲。
             上限下限都在 commit 前掐（TEXT_SIZE_MIN / MAX），留空 = 回正文大小 */
          { stepper: {
            min: TEXT_SIZE_MIN,
            max: TEXT_SIZE_MAX,
            value: spanStyleNow().size,
            base: Math.round(settings.fontSize),
            // 空 = 没有显式字号 = 跟着正文走。占位写「正文」比写「—」说得清
            placeholder: tt('正文'),
            aria: tt('自定义字号'),
            hint: tt('输入 {min}–{max} 的数字，留空恢复正文', { min: TEXT_SIZE_MIN, max: TEXT_SIZE_MAX }),
            decLabel: tt('减小字号'),
            incLabel: tt('增大字号'),
            onCommit: (px) => applyTextSize(px),
          } },
          { label: tt('默认'), aria: tt('恢复正文字号'), hint: tt('恢复正文字号'), reset: true, checked: () => spanStyleNow().size === 0, action: () => commands.textSizeNone() },
        ] },

        { sep: true },
        { head: tt('段落') },
        /* 「级别」而不是「标题」：这一行管的是块类型（正文 / H1–H3），
           跟下面「插入·标题 1」那种「插一个标题」不是一回事 */
        { lead: tt('级别'), seg: true, row: [
          { label: tt('正文'), checked: () => headingLevel() === 0, action: () => commands.body() },
          { label: 'H1', checked: () => headingLevel() === 1, action: () => commands.h1() },
          { label: 'H2', checked: () => headingLevel() === 2, action: () => commands.h2() },
          { label: 'H3', checked: () => headingLevel() === 3, action: () => commands.h3() },
        ] },
        /* 块级对齐只在段落 / 标题上摆（表格里下面那组「列对齐」才是对应的东西，
           列表和引用压根没有这个概念，摆出来就是死按钮） */
        ...(tbl || alignNow() === null ? [] : [
          { lead: tt('对齐'), row: [
            { label: tt('左'), aria: tt('这一段左对齐'), hint: tt('这一段左对齐'), checked: () => alignNow() === 'left', action: () => commands.alignBlockLeft() },
            { label: tt('居中'), aria: tt('这一段居中'), hint: tt('这一段居中'), checked: () => alignNow() === 'center', action: () => commands.alignBlockCenter() },
            { label: tt('右'), aria: tt('这一段右对齐'), hint: tt('这一段右对齐'), checked: () => alignNow() === 'right', action: () => commands.alignBlockRight() },
            { label: tt('默认'), aria: tt('取消对齐'), hint: tt('取消对齐'), reset: true, checked: () => alignNow() === '', action: () => commands.alignBlockNone() },
          ] },
        ]),
        { lead: tt('列表'), bar: true, row: [
          { label: tt('无序列表'), hint: tt('无序列表'), icon: 'list', iconOnly: true, shortcut: 'Ctrl+Shift+8', action: () => commands.ul() },
          { label: tt('有序列表'), hint: tt('有序列表'), icon: 'list-ordered', iconOnly: true, shortcut: 'Ctrl+Shift+7', action: () => commands.ol() },
          { label: tt('任务列表'), hint: tt('任务列表'), icon: 'list-todo', iconOnly: true, shortcut: 'Ctrl+Shift+9', action: () => commands.taskList() },
        ] },
        ...(tbl ? [] : [
          { lead: tt('提示块'), seg: true, row: [
            { label: tt('普通'), hint: tt('普通引用'), checked: () => bqCallout() === '', action: () => commands.plainQuote() },
            { label: tt('信息'), hint: tt('信息提示块'), checked: () => bqCallout() === 'info', action: () => commands.calloutInfo() },
            { label: tt('警告'), hint: tt('警告提示块'), checked: () => bqCallout() === 'warning', action: () => commands.calloutWarning() },
            { label: tt('危险'), hint: tt('危险提示块'), checked: () => bqCallout() === 'danger', action: () => commands.calloutDanger() },
            { label: tt('成功'), hint: tt('成功提示块'), checked: () => bqCallout() === 'success', action: () => commands.calloutSuccess() },
          ] },
        ]),
      ];
      if (tbl) {
        items.push(
          { sep: true },
          { head: tt('表格') },
          { lead: tt('插入'), row: [
            { label: tt('上方行'), action: () => commands.tableRowAbove() },
            { label: tt('下方行'), action: () => commands.tableRowBelow() },
            { label: tt('左侧列'), action: () => commands.tableColBefore() },
            { label: tt('右侧列'), action: () => commands.tableColAfter() },
          ] },
          /* 四个方向的对齐都留在这里：主菜单已不再重复列表格操作，
             右键是唯一入口，少一个就等于功能丢了 */
          { lead: tt('对齐'), row: [
            { label: tt('左'), aria: tt('本列左对齐'), hint: tt('本列左对齐'), checked: () => colAlign() === 'left', action: () => commands.tableAlignLeft() },
            { label: tt('居中'), aria: tt('本列居中'), hint: tt('本列居中'), checked: () => colAlign() === 'center', action: () => commands.tableAlignCenter() },
            { label: tt('右'), aria: tt('本列右对齐'), hint: tt('本列右对齐'), checked: () => colAlign() === 'right', action: () => commands.tableAlignRight() },
            { label: tt('默认'), aria: tt('本列取消对齐'), hint: tt('本列取消对齐'), reset: true, checked: () => colAlign() === '', action: () => commands.tableAlignNone() },
          ] },
          { lead: tt('删除'), danger: true, row: [
            { label: tt('本行'), hint: tt('删除光标所在行'), action: () => commands.tableDelRow() },
            { label: tt('本列'), hint: tt('删除光标所在列'), action: () => commands.tableDelCol() },
            { label: tt('整表'), hint: tt('删除整个表格'), action: () => commands.tableDel() },
          ] },
        );
      } else {
        items.push(
          { sep: true },
          { head: tt('插入') },
          { label: tt('表格 3 × 3'), shortcut: 'Ctrl+Shift+T', action: () => commands.table() },
          { label: tt('分割线'), action: () => commands.hr() },
        );
      }
      /* 剪贴板三项：所见即所得里右键以前只有「全选」没有复制，想把一段话带走
         还得自己记着 Ctrl+C。同族动作横排一行（lead「剪贴板」+ 剪切 / 复制 / 粘贴），
         和「对齐」「列表」那些行同一种读法；竖排三行会把整张菜单撑过 480px 的高度上限。
         动作走同一组 commands —— 菜单靠 mousedown preventDefault 保焦点，但浏览器原生
         命令按当前选区干活，动手前先把打开菜单时存的选区还回去（wysMenuRange） */
      const clip = (cmd) => () => {
        if (wysMenuRange) { try { restoreRange(wysMenuRange); } catch { /* 节点换代了就别硬塞 */ } }
        commands[cmd]();
      };
      items.push(
        { sep: true },
        { lead: tt('剪贴板'), row: [
          { label: tt('剪切'), shortcut: 'Ctrl+X', action: clip('cut') },
          { label: tt('复制'), shortcut: 'Ctrl+C', action: clip('copy') },
          { label: tt('粘贴'), shortcut: 'Ctrl+V', action: clip('paste') },
        ] },
        { label: tt('全选'), shortcut: 'Ctrl+A', action: () => document.execCommand('selectAll') },
        { label: tt('查找替换…'), shortcut: 'Ctrl+F', action: () => openFind() },
        { sep: true },
        /* 和编辑区右键同一组：所见即所得里长表格行、长段落也需要它 */
        { lead: tt('换行'), seg: true, row: [
          { label: tt('自动换行'), hint: tt('长行折到下一行显示'), checked: () => settings.wrap !== false, action: () => commands.setWrap(true) },
          { label: tt('不换行'), hint: tt('长行不折行，横向滚动查看'), checked: () => settings.wrap === false, action: () => commands.setWrap(false) },
        ] },
        /* 块级删除压到最底下：破坏性动作不和格式混在一段里（macOS 的
           「移到废纸篓」也在末位）。表格里已有「删除·整表」，同一个动作不重复摆 */
        ...(tbl ? [] : [
          { sep: true },
          { label: tt('删除块'), danger: true, action: () => commands.deleteBlock() },
        ]),
      );
      contextMenu(e.clientX, e.clientY, items);
    }
  });

  $('findInput').addEventListener('input', () => { autoGrow($('findInput')); runFind(); });
  $('findInput').addEventListener('keydown', (e) => {
    // Ctrl/⌘+Enter 插换行（和 IDEA 一致）；光按 Enter 仍然是跳到下一处
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      insertNewlineIn($('findInput'));
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? -1 : 1); }
    if (e.key === 'Escape') { closeFind(); }
  });
  $('replaceInput').addEventListener('input', () => autoGrow($('replaceInput')));
  $('replaceInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      insertNewlineIn($('replaceInput'));
      return;
    }
    if (e.key === 'Enter') { e.preventDefault(); replaceOne(); }
    if (e.key === 'Escape') { closeFind(); }
  });
  on('findNewline', () => insertNewlineIn($('findInput')));
  on('replaceNewline', () => insertNewlineIn($('replaceInput')));
  on('findExpand', () => setFindExpanded(!el.findbar.classList.contains('expanded')));
  on('findNext', () => findStep(1));
  on('findPrev', () => findStep(-1));
  on('findReplaceOne', replaceOne);
  on('findReplaceAll', replaceAll);
  on('findClose', closeFind);
  /* 快捷预览 / 回到源码：与 Ctrl+3 / Ctrl+2 走同一个 setMode，
     不会出现「按钮和快捷键行为不一致」这种二套逻辑 */
  on('quickPreview', () => setMode('preview'));
  on('previewBack', () => setMode('edit'));
  on('findCase', runFind);
  on('findRegex', runFind);
  on('findWord', runFind);
  on('findScope', runFind);

  /* 查找条上的 Alt 组合键。这三项的 title 里一直写着 Alt+C / Alt+R / Alt+W，
     但代码从来没实现过 —— 按下去什么也不发生，等于骗人。
     Alt+A 是 IDEA 的「全部替换」，补上之后不用鼠标也够得着。 */
  document.addEventListener('keydown', (e) => {
    if (el.findbar.classList.contains('hidden')) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    const toggle = (id) => {
      const n = $(id);
      if (!n || n.disabled) return;
      n.checked = !n.checked;
      runFind();
    };
    const k = (e.key || '').toLowerCase();
    if (k === 'c') { e.preventDefault(); toggle('findCase'); return; }
    if (k === 'r') { e.preventDefault(); toggle('findRegex'); return; }
    if (k === 'w') { e.preventDefault(); toggle('findWord'); return; }
    /* 只在替换行展开时才认：收起时替换框是空的，Alt+A 等于「全部删掉」 */
    if (k === 'a' && el.findbar.classList.contains('expanded')) { e.preventDefault(); replaceAll(); }
  });

  on('stEOL', cycleEol);
  on('stEncoding', changeEncoding);

  applyFont();
  applyTheme();
  applyWrap();
  document.getElementById('toolbar').classList.toggle('hidden', settings.showToolbar === false);
}

/* ---------------- 快捷键 ---------------- */
/* ---------------- 命令面板 ----------------
   命令表里已经有一百多条，靠菜单一层层找太慢。Ctrl+Shift+P 打开，
   输几个字就定位。列表直接从 MENU_TREE 抽 —— 以后菜单加了新命令，
   这里自动就有，不用维护第二份清单。

   1.5.0 起它同时是「跳转」入口（Notion 的 Ctrl+P 干的就是这件事）：
   除命令之外还并进「已打开的文件 / 最近打开 / 本文档的标题」。
   三类结果共用一个输入框、一套打分 —— 想找什么直接打，
   不用先想「这是命令还是文件」。 */
const pal = { el: null, sel: 0 };

function paletteItems() {
  const out = [];
  const seen = new Set();
  const walk = (items, group) => {
    for (const it of items) {
      if (!it || it.sep || it.head || it.note) continue;
      if (it.row) { walk(it.row, group); continue; }
      if (!it.id || !commands[it.id] || seen.has(it.id)) continue;
      seen.add(it.id);
      out.push({
        id: it.id,
        kind: 'cmd',
        label: String(it.label || it.id).replace(/…$/, ''),
        group,
        kbd: it.kbd || '',
        off: typeof it.disabled === 'function' ? !!it.disabled() : !!it.disabled,
        run: () => commands[it.id]?.(),
      });
    }
  };
  for (const m of menuTree()) {
    if (!m.items) continue;
    walk(typeof m.items === 'function' ? m.items() : m.items, m.label);
  }
  return out;
}

/** 面板里的文件：已打开的标签 + 最近打开。
 *  不扫目录 —— 扫盘是异步的，面板要能立刻出来；想找没打开的旧文件，
 *  「最近打开」和文件树都够用，为它把面板做成异步加载不值得。 */
function paletteFiles() {
  const out = [];
  const seen = new Set();
  for (const t of tabs) {
    const p = t.path || '';
    if (p && seen.has(p)) continue;
    if (p) seen.add(p);
    out.push({
      id: 'tab:' + t.id,
      kind: 'file',
      label: tabLabel(t),
      group: tt('已打开'),
      kbd: '',
      hint: p || tt('尚未保存'),
      run: () => { activate(t.id); },
    });
  }
  for (const p of LS.get('recent', []).filter(Boolean).slice(0, 10)) {
    if (seen.has(p)) continue;
    seen.add(p);
    out.push({
      id: 'recent:' + p,
      kind: 'file',
      label: be.baseName(p) || p,
      group: tt('最近使用'),
      kbd: '',
      hint: p,
      run: () => { openPath(p); },
    });
  }
  return out;
}

/** 面板里的标题：当前文档的大纲。直接算，不依赖侧栏大纲面板是否打开
 *  （updateOutline 在侧栏隐藏时是早退的，那时 outlineItems 是旧文档的）。 */
function paletteHeadings() {
  const t = activeTab();
  if (!t) return [];
  let items = [];
  try { items = extractOutline(detectKind(t.name), t.content || ''); } catch { return []; }
  return items.map((it, i) => ({
    id: 'head:' + i,
    kind: 'head',
    label: it.text || tt('（无标题）'),
    group: tt('跳到标题'),
    kbd: 'H' + it.level,
    hint: '',
    run: () => jumpToHeading(i, it),
  }));
}

/** 跳到第 i 个标题。三种模式三条路：所见即所得按块、编辑按行、预览按元素 */
function jumpToHeading(i, item) {
  if (canWys()) {
    if (wys.virtual) { wys.scrollToHeadingIndex(i); return; }
    const hs = [...el.wysiwyg.querySelectorAll('.w-h')];
    const b = hs[i];
    if (!b) return;
    /* 目标被折叠藏起来了：跳过去也看不见，先把折叠全部展开。
       这是「用户明确要去那一节」的时刻，展开比保持折叠更符合意图。 */
    if (b.classList.contains('w-fold-hide')) {
      wys.expandAllFolds();
      const t = activeTab();
      if (t && t.folds) t.folds.clear();
    }
    wys.focusBlock(b);
    b.scrollIntoView({ block: 'start' });
    return;
  }
  if (viewKindOf(activeTab()) === 'editor') { gotoLine(item.line + 1); return; }
  const hs = [...el.preview.querySelectorAll('h1,h2,h3,h4,h5,h6')];
  hs[i]?.scrollIntoView({ block: 'start' });
}

/** 子序列打分：连续命中、词首都加分。中文按字匹配，和拼音输入法一样「打几个字就行」 */
function fuzzyScore(text, q) {
  if (!q) return 1;
  const t = String(text).toLowerCase();
  const s = String(q).toLowerCase();
  let i = 0;
  let last = -2;
  let score = 0;
  for (const ch of s) {
    const idx = t.indexOf(ch, i);
    if (idx < 0) return 0;
    score += idx === last + 1 ? 3 : 1;
    if (idx === 0 || /[\s/·-]/.test(t[idx - 1])) score += 2;
    last = idx;
    i = idx + 1;
  }
  return score;
}

function closePalette() {
  if (!pal.el) return;
  pal.el.remove();
  pal.el = null;
}

function openPalette() {
  if (pal.el) { closePalette(); return; }
  const cmds = paletteItems();
  const files = paletteFiles();
  const heads = paletteHeadings();
  const wrap = document.createElement('div');
  wrap.className = 'palette';
  wrap.innerHTML = `<div class="palette-box" role="dialog" aria-modal="true" aria-label="${tt('命令面板')}">
      <div class="palette-search">
        <svg class="ico" aria-hidden="true"><use href="#i-search" /></svg>
        <input class="palette-input" placeholder="${tt('搜索命令、文件或标题…')}" spellcheck="false" autocomplete="off" aria-label="${tt('搜索命令、文件或标题…')}">
        <kbd class="palette-esc">Esc</kbd>
      </div>
      <div class="palette-list" role="listbox"></div>
      <div class="palette-foot">${tt('↑↓ 选择 · Enter 执行 · Esc 关闭')}</div>
    </div>`;
  const input = wrap.querySelector('.palette-input');
  const list = wrap.querySelector('.palette-list');
  let rows = [];
  let sel = 0;

  /** 现在高亮的是第几个**可执行行**（分组小标题不算行，不能被选中） */
  const mark = () => {
    const els = [...list.querySelectorAll('.palette-item')];
    els.forEach((c, i) => {
      c.classList.toggle('on', i === sel);
      c.setAttribute('aria-selected', i === sel ? 'true' : 'false');
    });
    els[sel]?.scrollIntoView({ block: 'nearest' });
  };

  const draw = () => {
    const q = input.value.trim();
    if (!q) {
      /* 空查询：三类各出一小段，按「最可能想干的事」排 ——
         打开面板的多半是要跳到某处或打开某个文件，命令跟在后面。 */
      rows = [...files.slice(0, 8), ...heads.slice(0, 8), ...cmds.slice(0, 10)];
    } else {
      rows = [...files, ...heads, ...cmds]
        .map((it) => ({ it, s: fuzzyScore(it.label + ' ' + it.group, q) }))
        .filter((r) => r.s > 0)
        .sort((a, b) => b.s - a.s || a.it.label.length - b.it.label.length)
        .slice(0, 20)
        .map((r) => r.it);
    }
    if (sel >= rows.length) sel = Math.max(0, rows.length - 1);
    list.innerHTML = '';
    if (!rows.length) {
      list.innerHTML = '<div class="palette-empty">' + svgIco('search') + '<span>' + tt('没有匹配的命令') + '</span></div>';
      return;
    }
    let lastGroup = '';
    rows.forEach((it, i) => {
      /* 分组小标题只在「换组」时插一次；有查询时结果混排，同一组常常只出现
         一两项，那时候标题反而比条目还多 —— 所以只给连续的同组结果加标题。 */
      if (it.group && it.group !== lastGroup) {
        lastGroup = it.group;
        const h = document.createElement('div');
        h.className = 'palette-head';
        h.textContent = it.group;
        list.append(h);
      }
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'palette-item' + (i === sel ? ' on' : '') + (it.off ? ' off' : '');
      row.dataset.kind = it.kind || '';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === sel ? 'true' : 'false');
      if (it.hint) row.title = it.hint;
      /* 每类结果带一个轻量图标：文件 / 标题 / 命令 一眼分得开，不用先读后缀 */
      const KIND_ICO = { file: 'file-text', head: 'heading-1', cmd: 'chevron-right' };
      row.innerHTML = '<span class="p-ico">' + svgIco(KIND_ICO[it.kind] || 'chevron-right') + '</span>'
        + '<span class="p-label"></span><span class="p-kbd"></span>';
      row.querySelector('.p-label').textContent = it.label;
      row.querySelector('.p-kbd').textContent = it.kbd || '';
      row.addEventListener('mouseenter', () => { sel = i; mark(); });
      row.addEventListener('click', () => run(i));
      list.append(row);
    });
  };

  const run = (i) => {
    const it = rows[i];
    if (!it) return;
    if (it.off) { toast(tt('「{name}」在当前状态下不可用', { name: it.label })); return; }
    closePalette();
    it.run ? it.run() : commands[it.id]?.();
  };

  input.addEventListener('input', () => { sel = 0; draw(); });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); e.stopPropagation(); sel = Math.min(sel + 1, rows.length - 1); mark(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); sel = Math.max(sel - 1, 0); mark(); }
    else if (e.key === 'Home') { e.preventDefault(); e.stopPropagation(); sel = 0; mark(); }
    else if (e.key === 'End') { e.preventDefault(); e.stopPropagation(); sel = Math.max(0, rows.length - 1); mark(); }
    else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); run(sel); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); closePalette(); }
  });
  wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) closePalette(); });

  document.body.append(wrap);
  pal.el = wrap;
  draw();
  input.focus();
}

/* ---------------- 快捷键自定义 ----------------
   默认键位写死在下面那串 if 里（一眼能看完、也不依赖配置）。
   自定义是一层「覆盖」：先查 settings.keymap，命中就执行并截断；
   没命中再走原来的判断。这样默认行为零改动，用户改坏了删掉配置即可复原。 */
const MOD_KEYS = { ctrl: 'mod', meta: 'mod', cmd: 'mod' };

/** 把一个 keydown 事件折成 "mod+shift+k" 这种稳定的字符串 */
function comboOf(e) {
  const parts = [];
  if (e.ctrlKey || e.metaKey) parts.push('mod');
  if (e.altKey) parts.push('alt');
  if (e.shiftKey) parts.push('shift');
  let k = e.key;
  if (k === ' ') k = 'space';
  else if (k.length === 1) k = k.toLowerCase();
  else k = k.toLowerCase();
  parts.push(k);
  return parts.join('+');
}

/** 菜单里写的 "Ctrl+Shift+8" → "mod+shift+8" */
function kbdToCombo(str) {
  if (!str) return '';
  const parts = String(str).split('+').map((p) => p.trim().toLowerCase()).filter(Boolean);
  return parts.map((p) => MOD_KEYS[p] || p).join('+');
}

/** "mod+shift+8" → "Ctrl+Shift+8"，给界面看 */
function comboToKbd(combo) {
  return String(combo || '').split('+').map((p) => {
    if (p === 'mod') return 'Ctrl';
    if (p === 'alt') return 'Alt';
    if (p === 'shift') return 'Shift';
    return p.length === 1 ? p.toUpperCase() : p.charAt(0).toUpperCase() + p.slice(1);
  }).join('+');
}

/** 菜单里所有带快捷键的命令（顺序和菜单一致） */
function keyRows() {
  const rows = [];
  for (const m of menuTree()) {
    if (!m.items) continue;
    const items = typeof m.items === 'function' ? m.items() : m.items;
    const walk = (arr) => arr.forEach((it) => {
      if (!it) return;
      if (it.row) { walk(it.row); return; }
      if (it.id && it.kbd && commands[it.id]) {
        rows.push({ id: it.id, label: it.label, kbd: it.kbd, group: m.label });
      }
    });
    walk(items);
  }
  return rows;
}

function keymap() {
  if (!settings.keymap) settings.keymap = {};
  return settings.keymap;
}

/** 这个命令身上挂着的自定义键（可能有多个） */
function customKeysOf(id) {
  return Object.keys(keymap()).filter((c) => keymap()[c] === id);
}

const escHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

/** 快捷键文字 → 键帽。
 *  纯按键串（Ctrl+Shift+S、F8 / F7）按 + 与 / 拆成一颗颗 <kbd>；
 *  带中文说明的条目（「菜单：插入 → 目录」「Ctrl / ⌘ + 点击目录里的条目」）
 *  不拆，整句按普通文字排 —— 把中文塞进键帽只会更难看懂。 */
function keycapHTML(text) {
  const s = String(text || '');
  if (!s) return '';
  if (/[\u3400-\u9fff]/.test(s)) return `<span class="key-plain">${escHtml(s)}</span>`;
  return s.split(/(\s*[+＋]\s*|\s*[\/／]\s*)/).map((part) => {
    if (!part) return '';
    if (/^\s*[+＋]\s*$/.test(part)) return '<span class="key-plus">+</span>';
    if (/^\s*[\/／]\s*$/.test(part)) return '<span class="key-or">/</span>';
    return `<kbd>${escHtml(part.trim())}</kbd>`;
  }).join('');
}

/** 按菜单分组画快捷键表；搜索框存在时按命令名 / 键位实时过滤。
 *  组标题用菜单名（文件 / 编辑 / 视图…），四十多行不再是一堵平墙。 */
function paintKeyList(list) {
  if (!list) return;
  const sel = document.getElementById('setKeyFilter');
  const q = sel ? sel.value.trim().toLowerCase() : '';
  const rows = keyRows().filter((r) => !q
    || r.label.toLowerCase().includes(q)
    || String(r.kbd).toLowerCase().includes(q)
    || customKeysOf(r.id).some((c) => comboToKbd(c).toLowerCase().includes(q)));
  list.innerHTML = '';
  if (!rows.length) {
    const empty = document.createElement('div');
    empty.className = 'key-empty';
    empty.textContent = tt('没有找到匹配项');
    list.appendChild(empty);
    return;
  }
  let group = '';
  let host = null;
  for (const r of rows) {
    if (r.group !== group) {
      group = r.group;
      const g = document.createElement('div');
      g.className = 'keys-group';
      const h = document.createElement('div');
      h.className = 'key-head';
      h.textContent = r.group || '';
      host = document.createElement('div');
      host.className = 'keys-list';
      g.append(h, host);
      list.appendChild(g);
    }
    const mine = customKeysOf(r.id);
    const row = document.createElement('div');
    row.className = 'key-row';
    row.innerHTML = '<span class="key-name"></span><span class="key-kbd"></span>';
    row.querySelector('.key-name').textContent = r.label.replace(/…$/, '');
    const kbd = row.querySelector('.key-kbd');
    kbd.innerHTML = keycapHTML(mine.length ? mine.map(comboToKbd).join(' / ') : r.kbd);
    kbd.classList.toggle('custom', mine.length > 0);

    const rec = document.createElement('button');
    rec.type = 'button';
    rec.className = 'mini';
    rec.textContent = tt('更改');
    rec.onclick = () => {
      rec.textContent = tt('按键…');
      rec.classList.add('waiting');
      recordCombo((combo) => {
        rec.textContent = tt('更改');
        rec.classList.remove('waiting');
        if (!combo) return;
        /* 一个命令只留一个自定义键；新键若被别的命令占着，直接接管 */
        for (const c of customKeysOf(r.id)) delete keymap()[c];
        keymap()[combo] = r.id;
        saveSettings();
        paintKeyList(list);
        toast(`${r.label.replace(/…$/, '')} → ${comboToKbd(combo)}`);
      });
    };

    const reset = document.createElement('button');
    reset.type = 'button';
    reset.className = 'mini ghost';
    reset.textContent = tt('恢复');
    /* 没有自定义键时整格留白而不是画一个灰掉的按钮：几十行灰按钮就是一片
       噪声，而「这里将来会长出一个按钮」这件事对用户没有价值。
       留格（而不是删掉）是为了让每一行的「修改」竖着对齐。 */
    reset.disabled = !mine.length;
    reset.style.visibility = mine.length ? '' : 'hidden';
    reset.onclick = () => {
      for (const c of customKeysOf(r.id)) delete keymap()[c];
      saveSettings();
      paintKeyList(list);
    };

    row.append(rec, reset);
    host.append(row);
  }
}

/** 捕获下一组按键。catch 阶段抢在全局快捷键前面，免得边录边触发命令 */
function recordCombo(cb) {
  const onKey = (e) => {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === 'Escape') { finish(null); return; }
    const hasMod = e.ctrlKey || e.metaKey || e.altKey;
    const isFn = /^F([1-9]|1[0-2])$/.test(e.key);
    if (!hasMod && !isFn) return;        // 光按字母会误吞输入，必须带修饰键或用功能键
    finish(comboOf(e));
  };
  const finish = (v) => {
    window.removeEventListener('keydown', onKey, true);
    cb(v);
  };
  window.addEventListener('keydown', onKey, true);
}

function setupKeys() {
  window.addEventListener('keydown', (e) => {
    /* ① 终端拿着键盘时，全局快捷键必须整体让路。
       shell 里 Ctrl+C 是中断、Ctrl+W 删词、Ctrl+K 删到行尾、Ctrl+A 到行首、
       Ctrl+L 清屏、Tab 是补全 —— 这里拦一个，那边就少一个功能，
       而且用户看到的是「Ctrl+C 停不掉命令」这种没法解释的现象。
       唯一保留的是「收起/展开终端」自己，否则开进去就出不来。
       （自定义键位也在这条之后 —— 用户把命令绑到 Ctrl+T 上时，
       在终端里按 Ctrl+T 仍该交给 shell。） */
    if (termHasFocus()) {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.code === 'Backquote') {
        e.preventDefault();
        /* 终端里也认 Ctrl+Shift+` = 新建终端（VSCode 同一个键位），
           Ctrl+` 只管收 / 展 —— 否则开在终端里就只能收回不能新建 */
        if (e.shiftKey) commands.newTerm();
        else toggleTerm();
      }
      return;
    }

    /* ② 自定义键位：命中就执行并结束，不再往下走 */
    const combo = comboOf(e);
    const map = keymap();
    if (Object.prototype.hasOwnProperty.call(map, combo)) {
      e.preventDefault();
      const id = map[combo];
      if (id && commands[id]) commands[id]();
      return;
    }

    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (!mod) {
      // F7 / F8 是「上一处 / 下一处差异」，只在对比窗口里有意义，那边自己处理
      /* F5：和 Ctrl+R 一样是「重新载入当前文件」。⛔ 不拦的话 WebView2 会把整个
         页面刷掉（会话恢复后看起来就是「全部页签被刷新」）；桌面记事本里
         「刷新」的意思是重读当前文件，不是重开软件。 */
      if (e.key === 'F5') { e.preventDefault(); commands.reload(); return; }
      if (e.key === 'F11') { e.preventDefault(); commands.fullscreen(); return; }
      if (e.key === 'F9') { e.preventDefault(); commands.toggleZen(); return; }
      if (e.key === 'F3') { findStep(e.shiftKey ? -1 : 1); e.preventDefault(); return; }
      // Esc 先关查找条，再退专注模式：有事正在做的时候别把整块界面收掉
      if (e.key === 'Escape') {
        if (!el.findbar.classList.contains('hidden')) { closeFind(); return; }
        if (settings.zen) { toggleZen(false); return; }
      }
      return;
    }
    const shift = e.shiftKey;
    let handled = true;

    // —— 块级格式：Ctrl+Alt+0/1/2/3 = 正文 / 一级 / 二级 / 三级标题 ——
    if (e.altKey && /^[0-3]$/.test(k)) {
      commands[k === '0' ? 'body' : 'h' + k]();
      e.preventDefault();
      return;
    }
    // 一键格式化：Ctrl+Alt+L（JetBrains 系列的 reformat 惯例）。
    // 原来是 Ctrl+Shift+F —— 那是 Windows / 输入法的「简体 ⇄ 繁体」默认切换，
    // 一按先把输入法切成繁体，格式化根本没轮到，属于「注册了但按不出来」。
    if (e.altKey && k === 'l') { commands.format(); e.preventDefault(); return; }
    // 列表用 e.code 判定：Shift+数字在不同键盘布局下 e.key 不是数字
    if (shift && e.code === 'Digit7') { commands.ol(); e.preventDefault(); return; }
    if (shift && e.code === 'Digit8') { commands.ul(); e.preventDefault(); return; }
    if (shift && e.code === 'Digit9') { commands.taskList(); e.preventDefault(); return; }

    if (k === 'n' && shift) openCompareWindow();
    else if (k === 'n') commands.new();
    else if (k === 'm' && shift) commands.quickNote();
    else if (k === ',' && !shift) commands.settings();
    else if (k === 'o' && shift) commands.toggleOutline();
    else if (k === 'o') commands.open();
    else if (k === 's' && shift) commands.saveAs();
    else if (k === 's') commands.save();
    /* Ctrl+R / Ctrl+Shift+R = 重新载入当前文件（读盘，有未保存改动先确认）。
       ⛔ 必须 preventDefault：不拦的话 WebView2 的浏览器加速键会刷新整个页面，
       全部页签跟着走一遍会话恢复 —— 用户看到的是「Ctrl+R 刷新了所有页签」。
       终端里另说：上面 termHasFocus() 已经提前 return，Ctrl+R 留给 shell 做历史搜索。 */
    else if (k === 'r') commands.reload();
    else if (k === 'w') commands.closeTab();
    else if (k === 'f') openFind();
    else if (k === 'h') openFind(true);
    else if (k === 'd') openCompareWindow();
    else if (k === 'g') commands.gotoLine();
    else if (k === 'l' && shift) commands.toggleLayout();
    else if (k === 'k' && shift) commands.codeBlock();
    else if (k === 'k') commands.link();
    else if (k === 'q' && shift) commands.quote();
    else if (k === 't' && shift) commands.table();
    else if (k === 'x' && shift) commands.strike();
    else if (k === '1') setMode('wysiwyg', { fromActivate: true });
    else if (k === '2') setMode('edit', { fromActivate: true });
    else if (k === '3') setMode('preview', { fromActivate: true });
    else if (k === '=' || k === '+') commands.zoomIn();
    else if (k === '-') commands.zoomOut();
    else if (k === '0') commands.zoomReset();
    else if (k === 'tab') cycleTab(shift ? -1 : 1);
    else if (k === 'p' && shift) openPalette();
    else if (k === 'p') commands.exportPdf();
    /* Ctrl+` = 显示/隐藏终端，Ctrl+Shift+` = 新建终端（VSCode / Windows Terminal
       同一套键位）。用 e.code 判：某些输入法布局下 ` 的 e.key 不是反引号 */
    else if (e.code === 'Backquote') {
      if (shift) commands.newTerm();
      else commands.toggleTerm();
    }
    else handled = false;
    if (handled) e.preventDefault();
  });
}

/* 菜单命令分发已经统一在自绘菜单里（setupAppMenu → commands 表），
   原生菜单的事件桥在窗口改成无边框后已无用，删除。 */

function cycleTab(dir) {
  if (tabs.length < 2) return;
  const i = tabs.findIndex((t) => t.id === activeTab().id);
  activate(tabs[(i + dir + tabs.length) % tabs.length].id);
}

function persistCurrentView() {
  const t = activeTab();
  if (!t) return;
  /* 编辑器里显示的不是它：DOM 属于别的标签，序列化过来就是串档 */
  if (renderedTabId !== t.id) return;
  /* 只读预览装的也是编辑器（非 md 的预览），滚动/光标同样要记 ——
     按它按下的是哪个模式判会漏掉这一类，切走再切回来视图就跳回顶部。 */
  const view = viewKindOf(t);
  if (view === 'wys') {
    /* 渐进载入进行中 DOM 只有半截，序列化它会把残缺内容写进 t.content，
       标签随即变脏 —— 自动保存一触发就用残篇覆盖磁盘文件。跳过：
       t.content 保持完整源文本，下次激活时重渲染即可。 */
    if (wys.loading) return;
    /* 同上：没编辑过就别把序列化结果写回 t.content —— 规范化（* → -）会
       凭空造出一个脏标记。真编辑过的标签 pending() 必然为真。
       落账后立刻清标记：切到下一个标签时那次迟到的 blur 不该再冲一遍。 */
    if (wys.pending()) { t.content = wys.toMarkdown(); wys.markCommitted(); }
    t.scrollTop = el.wysiwyg.scrollTop;
    t.caret = null;              // 所见即所得的 DOM 光标映射回源码偏移不可靠，只记住滚动位置
  } else if (view === 'editor') {
    t.content = plain.value;
    t.scrollTop = plain.scrollTop;
    t.caret = plain.selection.from;
  }
  if (el.previewPane && !el.previewPane.classList.contains('hidden')) t.previewScroll = el.preview.scrollTop;
}

/* ---------------- 启动 ---------------- */
/* 使用手册按语言取，见 manual.js。首次开机自动开一次（LS 里的 manualSeen
   记住这一笔），之后只能从「帮助 → 使用手册」进。 */
async function boot() {
  /* 先认出自己是不是被拆出来的那扇窗：下面「怎么开标签」「怎么保存草稿」
     「关窗做什么」三处都要按它分叉，晚一步问就来不及了 */
  IS_TEAROFF = isTearoffLabel(await win.label());
  /* 语言必须在任何界面文案生成之前定下来：菜单树、工具栏、状态栏、
     空态提示都是后面按需取词的，先定语言才不会渲染出旧语言再闪一下 */
  setLang(resolveLang(settings.lang));
  applyDom();

  bindEvents();
  setupKeys();
  setupAppMenu();
  setupSplitters();
  setupDrop();
  setupBlockHandle();
  setupWysFloat();
  setupSidebar();
  el.wysiwyg.addEventListener('scroll', scheduleOutlineSync, { passive: true });
  el.preview.addEventListener('scroll', scheduleOutlineSync, { passive: true });
  window.matchMedia('(prefers-color-scheme: dark)').addEventListener('change', () => {
    if (settings.theme === 'auto') applyTheme();
  });

  /* 速记的真实路径先问一次：菜单底部要显示「它存在哪」，
     而菜单是展开时才渲染的，预先拿到就不会先闪一行「不用保存」再换成路径 */
  quickFile().catch(() => {});

  /* 文件是外面推进来的：第二个实例双击、工具窗「在主窗口打开」。
     这件事必须**排在恢复流程前面**挂好 —— 恢复草稿是个模态框，用户不点它，
     boot 就停在那儿一行都不往下走；监听晚上一步注册，这期间推进来的路径会被
     直接丢掉，界面上就是「点了没反应」，而且只在真攒着未保存草稿的那次出现。
     早收到的先攒着，等恢复完再开，标签顺序才和会话一致。 */
  const earlyOpen = [];
  let bootDone = false;
  try {
    await listen('open-files', (e) => {
      const list = (e.payload || []).filter(Boolean);
      if (!bootDone) { earlyOpen.push(...list); return; }
      for (const p of list) openPath(p);
    });
  } catch {}

  /* 第二个实例被单实例插件收编时，除了文件，还可能带着**目录**（从资源管理器
     拖一个文件夹到 exe 上、命令行传目录）。目录不能当文件打开，它要加进侧栏。 */
  try {
    await listen('add-folders', async (e) => {
      const list = (e.payload || []).filter(Boolean);
      if (!list.length) return;
      revealSidebar('files');
      let added = 0;
      for (const p of list) if (await tree.addRoot(p)) added++;
      if (added) toast(tt('已添加 {n} 个文件夹', { n: added }));
    });
  } catch {}

  /* 拆出去的窗口把标签交回来：拖到标签栏上松手、或者直接关掉那扇窗 */
  try {
    await listen('tearoff:tabs', async (e) => {
      for (const s of e.payload || []) await adoptTab(s);
    });
  } catch {}

  /* 先按上次的标签列表开文件，再把没保存的内容捞回来。
     两件事各管一段：会话管「开过哪些文件」，草稿管「哪些还没存」。
     以前这里只恢复最近 5 个文件里的标签，第 6 个开始就静默消失。

     拆出去的窗口走另一条：它只开自己的那一个标签。会话 / 草稿 / 命令行文件
     都是主窗口的，在这里再走一遍就等于「拖出来一个，全部又复制一份」。 */
  if (IS_TEAROFF) {
    const seed = await be.takeTearoffSeed().catch(() => []);
    for (const s of seed || []) await openSeed(s);
    /* 拆窗通常是带着标签出来的；真空的就给一份手册，但**不置 manualSeen** ——
       首次开机这件事该由主窗口决定，别让一扇临时窗口替用户把标记吃掉 */
    if (!tabs.length) openManual();
  } else {
    const cliFiles = await be.initialFiles().catch(() => []);
    const cliFolders = await be.initialFolders().catch(() => []);
    const opened = await restoreSession().catch(() => 0);
    const drafts = await restoreDrafts().catch(() => 0);
    /* 命令行/文件关联带进来的文件：双击 .md 时系统把路径塞进 argv */
    for (const p of cliFiles || []) await openPath(p);
    /* 命令行带进来的目录：加进侧栏的根列表（已经记住的那些不动，是追加） */
    for (const p of cliFolders || []) await tree.addRoot(p);
    /* 第一次开机：把手册摆出来（这是唯一一次自动打开）。
       老版本升上来的用户也没有这个标记，会看到一次 —— 他们本来就没见过手册。
       之后启动就只剩「恢复上次的标签」，什么都没有时给一张空白纸。 */
    if (!LS.get('manualSeen', false)) {
      openManual();
      LS.set('manualSeen', true);
    } else if (!opened && !drafts && !(cliFiles || []).length) {
      newTab(untitledName('md'), '');
    }
  }
  setLayout(settings.layout);
  updateOutline();
  applyZen();

  /* 内嵌终端：这里只接线，不起进程。用户按 Ctrl+` 才会真的开一个 shell ——
     「一开应用后台就躺着个 powershell」属于自作主张。 */
  await initTerm({ getCwd: terminalCwd }).catch((e) => console.warn('[term]', e));
  window.addEventListener('resize', () => relayoutTerm());
  /* 图片解码完才知道真实尺寸，查看器在那时补发一次：状态栏要写上「200 × 120」 */
  window.addEventListener('ez:viewer-stats', () => {
    if (activeTab() && activeTab().viewer) { refreshStats(); updateStatus(); }
  });

  window.addEventListener('beforeunload', () => { persistCurrentView(); if (!discardOnQuit) saveDraft(); });

  /* Alt+F4 / 任务栏关闭不走标题栏那个按钮，不拦一下就绕过上面那套检查 */
  win.onCloseRequested(async (event) => {
    if (forceClose) return;
    event.preventDefault();
    persistCurrentView();
    /* 拆出去的窗口关掉 = 标签回到主窗口，不弹「要保存吗」：
       内容是交回去接着编辑，不是丢掉，那儿才是它该待的地方 */
    if (IS_TEAROFF) {
      await mergeAllToMain();
      return;
    }
    const ok = await confirmQuit();
    if (!ok) return;
    finishQuit(ok);
    win.closeWindow();
  });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden' && !discardOnQuit) { persistCurrentView(); saveDraft(); }
  });
  /* 回到窗口时看一眼文件有没有被别的程序改过（延迟一点点，避开切换动画期间的 IO 抖动） */
  window.addEventListener('focus', () => setTimeout(() => {
    /* 先把光标还给编辑区，再谈文件有没有变 —— 两件事都要在切回来这一下做完 */
    restoreEditorFocus();
    checkExternalChange();
  }, 250));

  /* 文件变化监听：后端推过来的是「命中名单的绝对路径」。
     拿不到事件源也不影响任何编辑功能，所以静默失败即可。 */
  try { await listen('fs-change', (e) => onFsChange(e.payload)); } catch {}
  syncWatches();

  /* 恢复流程走完，把之前攒下的文件开出来（空数组是常态，没有额外开销） */
  bootDone = true;
  for (const p of earlyOpen) openPath(p);
  earlyOpen.length = 0;

  /* 标签栏的屏幕矩形变了就要重报一次：拆出去的窗口靠它判「松手落在标签栏上」 */
  window.addEventListener('resize', reportTabbarRect);
  if (!IS_TEAROFF) reportTabbarRect();
}

/* 供子面板回调 */
window.__snp = {
  commands,
  plain,
  getActiveTab: activeTab,
  openPath,
  setContent,
  gotoLine,
  newTab,
  getEditorText: () => activeTab() && activeTab().content,
  /* 探针：拖出手势本身是鼠标轨迹，合成事件测不到，直接调这两个入口验后果 */
  tearOffTab,
  mergeAllToMain,
  adoptTab,
  openQuickNote,
  quickNoteFile: () => quickFile(),
  isBusy: () => wys.loading,
  editor: wys,          // 编辑器实例（与 __merge 同类调试面：真机 CDP 探针要用）
  /* 侧栏文件树。探针要验「一次挂两个根」：真实的入口（侧栏头的 ＋、拖目录进来）
     都要过系统对话框或原生拖放，自动化进不去，只能直接调这个入口验后果 */
  fileTree: tree,
  capture: persistCurrentView,
  openCompare: (l, r) => be.openCompareWindow(l, r),
  /* 探针：选文件夹要弹系统对话框，自动化进不去；这条走的是和选择框同一条路
     （setFolder 而不是直接 tree.setRoot），否则测的不是用户按下去会发生的事 */
  setFolder: (p) => setFolder(p),
  exportPdfTo: (p) => exportPdfTo(p),   // 探针：绕开系统保存框跑完整导出
  externalFileKind: (p) => externalFileKind(p),
  /* 大纲是窗口化渲染的：DOM 里只有视口那一段（含上下各 12 行），
     `.outline-item` 的数量随侧栏高度变化。探针要验「30 个标题都进了大纲」
     只能问这个，不能数 DOM 节点 —— 矮窗口下那样数到的是 25。 */
  outlineCount: () => outlineItems.length,
  outlineActive: () => outlineActive,
  /* 探针：历史快照的合并窗口在 Rust 侧，只能真调后端才验得到。
     三个都是只读语义之外的既有命令，不另造测试专用实现。 */
  historyProbe: {
    save: (p, text, auto) => be.saveHistory(p, text, auto),
    list: (p) => be.listHistory(p),
    read: (p) => be.readHistory(p),
    clear: (p) => be.clearHistory(p),
  },
  /* 探针：终端要验的是「pty 真的起来了、字节真的回流了、关掉进程真的没了」，
     这些都只能从外面问。给出打开/关闭入口和当前屏幕文本的读取点。 */
  term: {
    open: (o) => openTerm(o),
    close: (id) => closeTerm(id),
    visible: () => termVisible(),
    screen: (id) => termScreen(id),
    ids: () => termIds(),
    send: (t, id) => termSend(t, id),
    /* 调色板：浅色主题下「字是不是白的」「16 色有没有真映射」都从这里验 */
    palette: () => termPalette(),
  },
  /* 查看器的调试面：真机探针靠它拿类型、缩放、归档状态，不必去猜 DOM */
  viewer: {
    info: () => {
      const t = activeTab();
      return t && t.viewer ? t.viewer.info : null;
    },
    visible: () => !!(activeTab() && activeTab().viewer),
    state: () => {
      const t = activeTab();
      if (!t || !t.viewer) return null;
      const v = t.viewer;
      return {
        kind: v.info.kind,
        format: v.info.format,
        prefix: v.prefix || '',
        entry: v.entry || null,
        entries: (v.entries || []).length,
        scale: (t.vstate && t.vstate.scale) || 0,
        natural: (t.vstate && t.vstate.natural) || null,
        hexLines: (document.querySelector('#viewerPane .ar-hex') || {}).textContent
          ? document.querySelector('#viewerPane .ar-hex').textContent.split('\n').length
          : 0,
      };
    },
    /* 归档内部跳转（探针用；界面上是点行） */
    enter: (name) => {
      const t = activeTab();
      if (!t || !t.viewer) return false;
      t.viewer.prefix = String(name).endsWith('/') ? String(name) : String(name) + '/';
      t.viewer.entry = null;
      const host = el.viewerPane;
      host.__vwKey = null;
      viewer.render(t, host);
      return true;
    },
    openEntry: (name) => {
      const t = activeTab();
      if (!t || !t.viewer) return false;
      const row = el.viewerPane.querySelector('.ar-row[data-name="' + CSS.escape(String(name)) + '"]');
      if (row) { row.click(); return true; }
      return false;
    },
    setZoom: (s) => {
      const t = activeTab();
      if (!t || !t.viewer) return 0;
      t.vstate = t.vstate || {};
      t.vstate.fit = false;
      t.vstate.scale = s;
      const host = el.viewerPane;
      host.__vwKey = null;
      viewer.render(t, host);
      return s;
    },
  },
};
window.__merge = merge;

boot().catch((err) => {
  console.error(tt('[启动失败]'), err);
  try { document.getElementById('preview').innerHTML = '<div class="diff-empty">' + tt('启动失败：{msg}', { msg: (err && err.message) || '' }) + '</div>'; } catch {}
});

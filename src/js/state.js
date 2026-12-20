// ============================================================
// state.js —— 全局状态、标签模型、本地持久化（草稿 / 设置）
// ============================================================

import { tt } from './i18n.js';
export const LS = {
  get(k, d) {
    try { const v = localStorage.getItem('snp.' + k); return v === null ? d : JSON.parse(v); } catch { return d; }
  },
  set(k, v) {
    try { localStorage.setItem('snp.' + k, JSON.stringify(v)); } catch {}
  },
  del(k) { try { localStorage.removeItem('snp.' + k); } catch {} },
};

export const DEFAULTS = {
  theme: 'auto',        // auto | light | dark
  lang: 'auto',         // auto = 跟随系统；其余为 zh-CN / zh-TW / en / ja / ko / fr / de / es / pt
  fontSize: 13.5,
  /* 正文栏宽（px）：宽窗口下正文居中的最大宽度，见 applyReadWidth()。
     720 而非 800：15px 字号下一行约 48 个汉字，长文连续读不串行（2026-12-16）。 */
  readWidth: 720,
  /* 行显示模式：true = 自动换行（soft wrap），false = 不换行、横向滚动。
     三种模式（编辑 / 预览 / 所见即所得）和对比窗口共用这一个开关，
     改一处全跟着变 —— 这是「记事本」级别的全局偏好，不是某个视图的设置。
     编辑区（CodeMirror）走 Compartment 重配，其余靠 body[data-nowrap] 的 CSS。 */
  wrap: true,
  layout: 'single',     // single | split（2026-10-25 起默认单栏）
  outlineVisible: true,
  showToolbar: true,
  showWinTitle: true,   // 标题栏中间是否显示文件名
  lastMode: {},
  lastNewExt: 'md',     // 「新建」上次选的扩展名
  /* 悬浮显示外层声明（IDEA 式 Sticky Line）。默认关闭：它只在滚进长括号块
     内部时才出现，但会占掉顶部一行到五行，默认不打扰；要用在设置里开。 */
  stickyLine: false,
  autoSave: true,       // 自动保存（只对已存在于磁盘上的文件生效）
  /* 侧栏「文件」页的根目录，可以有多个（同时处理几摊业务）。
     以前是单个字符串 folder：一个窗口只能盯一个目录，换个目录就把上一棵树的
     展开状态全丢了。现在多个根并列在树里，各自独立展开。 */
  folders: [],
  /* 文件树展开状态：当前展开着的根/目录路径（只记开着的，不是折叠清单）。
     程序重开时按这份恢复上次的样子；没有这个键（首次启动 / 老用户升级到
     该键之前存过设置）就是空数组 → 整棵树全部折叠，等用户自己点开（2026-12-20）。
     只存展开的：恢复时只需列出开着的；目录被删后旧路径也会在恢复时被剪掉 */
  treeExpanded: [],
  side: 'outline',      // 侧栏当前页：outline | files
  zen: false,           // 专注模式：只留标题栏和正文
  watchFiles: true,     // 监听磁盘上的改动（别的程序改了文件实时提示）
  keymap: {},           // 自定义快捷键：{ 'mod+shift+k': 'commandId' }，优先于默认键位
  /* 内嵌终端：只记「面板多高」和「上次用的 shell」。
     不记「上次开着没」—— 一开应用就在后台起一个 shell 属于自作主张，
     用户没按 Ctrl+` 就不该有进程。 */
  termHeight: 260,
  termShell: 'powershell',
  __v: 6,               // 设置版本：默认值变更时 +1，触发下面的迁移
};

export const settings = Object.assign({}, DEFAULTS, LS.get('settings', {}));

/* 一次性迁移。早先这里是一整块「无条件覆盖」，只要版本号一变就把 layout /
   autoSave / lastMode / lang 全部重置 —— v4 → v5 时会顺手把用户选好的界面语言
   打回「跟随系统」。所以按**来源版本**分段：每段只处理它自己那一版引入的键。 */
{
  const stored = LS.get('settings', {});
  const from = Number(stored.__v) || 0;
  if (from !== DEFAULTS.__v) {
    /* v3 → v4：清掉 layout / autoSave / lastMode 的粘滞值（老用户的 localStorage
       里存着上一版的默认值，光改 DEFAULTS 对他们无效） */
    if (from < 4) {
      settings.layout = 'single';
      settings.autoSave = true;
      settings.lastMode = {};
      /* v4 新增界面语言偏好：老用户没有这个键 → 先「跟随系统」 */
      settings.lang = 'auto';
    }
    /* v4 → v5：侧栏从「一个文件夹」改成「多个根」，老值搬进 folders 数组。
       之后只认 folders，folder 这个键一并删掉，免得两处真相漂移。 */
    if (from < 5) {
      const old = stored.folders ?? (stored.folder ? [stored.folder] : []);
      settings.folders = Array.isArray(old) ? old.filter(Boolean) : [];
    }
    /* v5 → v6：默认正文栏宽 800 → 720（更舒服的阅读行长）。
       老用户 localStorage 里整份设置都存着，光改 DEFAULTS 不生效；
       只迁仍停在旧默认 800 的，自己调过的宽度保留。 */
    if (from < 6 && Number(settings.readWidth) === 800) settings.readWidth = DEFAULTS.readWidth;
    delete settings.folder;
    saveSettings();
  }
}

export function saveSettings() { LS.set('settings', settings); }

let tabSeq = 0;
export function createTab(name = tt('未命名.md'), content = '', path = null) {
  return {
    id: ++tabSeq,
    path,                       // 绝对路径，未保存为 null
    name,
    content,                    // Markdown / 纯文本源
    savedContent: content,
    encoding: 'UTF-8',
    bom: false,
    eol: 'LF',
    mode: null,                 // 当前模式（按类型自动决定）
    scrollTop: 0,
    caret: 0,
    readonly: false,
    external: false,            // 是否为外部生成（对比结果 / 合并结果）
    quickNote: false,           // 是不是那份固定位置的速记（见 app.js openQuickNote）
    /* 内置文档（目前只有使用手册）：内容随程序走，没有磁盘路径、只允许预览、
       不进会话；可关闭，关掉后从帮助菜单再开。用一个字符串标记是哪一份，
       别做成布尔量 —— 以后再加「更新日志」之类，加一个值就行。 */
    builtin: null,
    ding: false,                // 钉住：不画关闭键，批量关闭也绕开它（见 app.js setDing）
    mtime: null,                // 上次读/写这个文件时的修改时间（毫秒），用于发现外部改动
    /* 折叠了哪些标题：键是「级别 + 标题文字」（见 wysiwyg.js 的 foldKey）。
       纯视图状态，不写进文件、不算脏、不进撤销栈 —— 但它跟标签走，
       切走再切回来、换模式再换回来，标题还是折着的。 */
    folds: new Set(),
  };
}

export const tabs = [];
export let activeId = null;

export function setActive(id) { activeId = id; }
export const activeTab = () => tabs.find((t) => t.id === activeId) || null;

export function removeTab(id) {
  const i = tabs.findIndex((t) => t.id === id);
  if (i >= 0) tabs.splice(i, 1);
  if (activeId === id) activeId = tabs[Math.min(i, tabs.length - 1)] ? tabs[Math.min(i, tabs.length - 1)].id : null;
}

/* 脏标记 = 「内存里的内容和磁盘上的不一样」。
   速记是唯一例外：它没有「保存」这个动作，改动随时写盘，所以对它永远是干净的 ——
   否则每敲一个字标签上就闪一下小圆点、关窗时还弹「要保存吗」，等于把「不用保存」
   这件事又还给用户（见 app.js 的 flushQuickNote）。 */
export function isDirty(tab) {
  if (!tab || tab.quickNote) return false;
  return tab.content !== tab.savedContent;
}

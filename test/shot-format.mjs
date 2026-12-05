// ============================================================
// test/shot-format.mjs —— 文档排版（对齐 / 颜色 / 字号）的效果截图
//
//   node test/shot-format.mjs   →  SHOT_DIR/fmt-*.png
//
// 和 probe-format 的分工：那边验「存出来的字节对不对」，这边给人眼看
// 「长得对不对」。样式这东西只有截图能复核 —— 断言的绿不代表配色不糊。
// ============================================================
import fs from 'node:fs';
import path from 'node:path';
import { SHOT_DIR } from './harness.mjs';
import { ensureApp } from './lib/appctl.mjs';

const OUT = SHOT_DIR;
fs.mkdirSync(OUT, { recursive: true });
const PORT = process.env.CDP_PORT || 9333;
/* 没开就自己拉起来；跑完随进程退出收掉（和 probe 系列同一套） */
await ensureApp(PORT);

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && !/(?:compare|foldercmp)\.html/.test(t.url));
if (!page) { console.error('没有页面目标'); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pend = new Map();
ws.addEventListener('message', (e) => {
  const m = JSON.parse(e.data);
  const p = pend.get(m.id);
  if (p) { pend.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
});
await new Promise((r) => ws.addEventListener('open', r));

const call = (method, params = {}) => new Promise((res, rej) => {
  const id = ++seq;
  pend.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
});
const ev = (expr) => call('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })
  .then((r) => (r.exceptionDetails ? null : r.result.value));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = async (name) => {
  const { data } = await call('Page.captureScreenshot', { format: 'png' });
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(data, 'base64'));
  console.log(name, '->', file);
};

/* 一张占位图：真图会 404，破图的样子没法评价「居中对不对齐」 */
const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="360" height="150">'
  + '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">'
  + '<stop offset="0" stop-color="#2f6df6"/><stop offset="1" stop-color="#7c4dff"/>'
  + '</linearGradient></defs><rect width="360" height="150" rx="10" fill="url(#g)"/>'
  + '<text x="180" y="86" font-family="Segoe UI, sans-serif" font-size="20" fill="#fff"'
  + ' text-anchor="middle">示例图片</text></svg>';
const imgUrl = 'data:image/svg+xml;base64,' + Buffer.from(svg).toString('base64');

const DOC = [
  '## 居中的标题 {.center}',
  '',
  '正文里可以给一段字上色：<span style="color:#ce2c31">红</span>、'
    + '<span style="color:#0d74ce">蓝</span>、<span style="color:#218358">绿</span>、'
    + '<span style="color:#cc4e00">橙</span>，也可以只把某几个字放大：'
    + '<span style="font-size:22px">这个词大一号</span>。',
  '',
  '### 常规小标题',
  '',
  '一段用来对比的正文，长度刚好铺满两行，这样看对齐才有参照。'
    + '没有设对齐的段落一律靠左，和下面右对齐的那段形成对照。',
  '',
  '这一段是右对齐的，用于对比 {.right}',
  '',
  `![示例图|240|center](${imgUrl})`,
  '',
  '> [!info] 与既有样式共存',
  '> 提示块、引用、表格这些老元素不参与对齐，配色也不该被新的颜色功能影响。',
  '',
  '| 左 | 中 | 右 |',
  '|:--|:-:|--:|',
  '| 一 | 二 | 三 |',
].join('\n');

const setTheme = (t) => ev(`(() => {
  document.body.dataset.theme = ${JSON.stringify(t)};
  return document.body.dataset.theme;
})()`);

for (const theme of ['light', 'dark']) {
  await ev(`(() => {
    const s = window.__snp;
    s.newTab();
    s.setContent(${JSON.stringify(DOC)});
    s.commands.modePreview();
    return 1;
  })()`);
  await setTheme(theme);
  await sleep(320);
  await shot(`fmt-preview-${theme}.png`);

  await ev(`window.__snp.commands.modeWysiwyg()`);
  await sleep(300);
  await shot(`fmt-wys-${theme}.png`);

  /* 右键菜单：选中一行字再开菜单，色板和字号档要能看清热点与选中态 */
  await ev(`(() => {
    const p = document.querySelector('.wysiwyg .w-p .w-text');
    const r = document.createRange(); r.selectNodeContents(p);
    const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    document.querySelector('.wysiwyg .w-p').dispatchEvent(
      new MouseEvent('contextmenu', { bubbles: true, clientX: 260, clientY: 240 }));
    return 1;
  })()`);
  await sleep(220);
  await shot(`fmt-menu-${theme}.png`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(120);
}

await setTheme('light');
await ev(`window.__snp.commands.modePreview()`);
ws.close();
process.exit(0);

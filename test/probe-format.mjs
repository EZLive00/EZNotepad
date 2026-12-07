// ============================================================
// test/probe-format.mjs —— 文档排版（块对齐 / 图片对齐 / 行内颜色字号）真机探针
//
// 这些东西的**唯一**可信验证点是真壳子：解析、DOM、序列化、存盘要连成一圈，
// 单测只能证明渲染器认得字符串，证明不了「点了颜色之后存出来的文件对不对」。
//
//   node test/probe-format.mjs
// ============================================================
import { ensureApp } from './lib/appctl.mjs';

const PORT = process.env.CDP_PORT || 9333;
await ensureApp(PORT);

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = list.find((t) => t.type === 'page' && !/(?:compare|foldercmp)\.html/.test(t.url));
if (!page) { console.error('没有找到页面目标'); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
let seq = 0;
const pending = new Map();
ws.addEventListener('message', (e) => {
  const msg = JSON.parse(e.data);
  const p = pending.get(msg.id);
  if (p) { pending.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result); }
});
await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });

const ev = (expr) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({
    id, method: 'Runtime.evaluate',
    params: { expression: expr, awaitPromise: true, returnByValue: true },
  }));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const out = [];
const ok = (name, pass, extra = '') => out.push({ name, pass, extra });
/* 页面里求值并取值 */
const val = async (expr) => {
  const r = await ev(expr);
  return r.result ? r.result.value : undefined;
};

/* ---------- 准备：一份带图片的新文档，进所见即所得 ---------- */
await ev(`(() => {
  const s = window.__snp;
  s.newTab();
  s.setContent('第一段文字\\n\\n第二段文字\\n\\n![示例|120](a.png)');
  s.commands.modeWysiwyg();
  return 1;
})()`);
await sleep(260);

ok('进得了所见即所得', await val(`!!document.querySelector('.wysiwyg .w-p')`));
ok('图片块在 DOM 里', await val(`!!document.querySelector('.wysiwyg img.w-img')`));

/* ---------- 行内颜色：选中前两个字，点色板 ---------- */
const picked = await ev(`(() => {
  const t = document.querySelector('.wysiwyg .w-p .w-text');
  const tn = t.firstChild;
  const r = document.createRange();
  r.setStart(tn, 0); r.setEnd(tn, 2);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__snp.commands.textColor('#ce2c31');
  const sp = document.querySelector('.wysiwyg .w-text span[style]');
  return sp ? sp.getAttribute('style') : '';
})()`);
const colorStyle = picked.result ? picked.result.value : '';
ok('选中后能套上颜色', /color:#ce2c31/.test(colorStyle), colorStyle);
ok('存出来的 md 带 span 颜色',
  /<span style="color:#ce2c31">/.test(await val('window.__snp.getEditorText()')),
  await val('window.__snp.getEditorText()'));

/* 再叠字号：同一个 span 上应该变成两条声明，不是嵌套两层 span */
await ev(`(() => {
  const sp = document.querySelector('.wysiwyg .w-text span[style]');
  const r = document.createRange(); r.selectNodeContents(sp);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__snp.commands.textSize(20);
  return 1;
})()`);
await sleep(120);
ok('颜色与字号合并在同一个 span 上',
  await val(`(() => {
    const sp = document.querySelector('.wysiwyg .w-text span[style]');
    if (!sp) return false;
    /* 末尾可能跟着 --dk（深色版），它属于同一条声明串，不算另一层 */
    return /^color:#ce2c31;font-size:20px(;|$)/.test(sp.getAttribute('style'));
  })()`),
  await val(`(document.querySelector('.wysiwyg .w-text span[style]') || {getAttribute(){ return ''; }}).getAttribute('style')`));
ok('没有套成两层 span',
  await val(`document.querySelectorAll('.wysiwyg .w-text span[style] span[style]').length`) === 0);

/* 深色主题下要换提亮版（色板按浅底挑的，深底对比度不够）。
   ⛔ 这里查 computed color 而不是 filter：filter 对 inline span 不生效，
   早先那版就是靠 filter 写的，断言绿了、截图里颜色一动不动。 */
const lightColor = await val(`getComputedStyle(document.querySelector('.wysiwyg .w-text span[style]')).color`);
await ev(`document.body.dataset.theme = 'dark'`);
await sleep(80);
const darkColor = await val(`getComputedStyle(document.querySelector('.wysiwyg .w-text span[style]')).color`);
const lum = (c) => {
  const p = (String(c).match(/[\d.]+/g) || []).map(Number);
  return 0.2126 * p[0] + 0.7152 * p[1] + 0.0722 * p[2];
};
ok('深色下彩色字真的变亮了', lightColor !== darkColor && lum(darkColor) > lum(lightColor) + 20,
  JSON.stringify({ lightColor, darkColor }));
await ev(`document.body.dataset.theme = 'light'`);
await sleep(80);

/* ---------- 块级对齐：光标放进第二段，居中 ---------- */
const aligned = await ev(`(() => {
  const ps = document.querySelectorAll('.wysiwyg .w-p');
  const p = ps[ps.length - 1];
  const r = document.createRange();
  r.selectNodeContents(p.querySelector('.w-text'));
  r.collapse(true);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__snp.commands.alignBlockCenter();
  return p.dataset.align || '';
})()`);
ok('段落设上对齐属性', (aligned.result ? aligned.result.value : '') === 'center');
ok('对齐在页面上真的生效',
  (await val(`getComputedStyle([...document.querySelectorAll('.wysiwyg .w-p')].pop()).textAlign`)) === 'center');
ok('存出来的 md 带 {.center}',
  /\{.center\}/.test(await val('window.__snp.getEditorText()')),
  await val('window.__snp.getEditorText()'));

/* 列表没有对齐这个概念：点了要给出说明，不能把 dataset 写进去 */
const listGuard = await ev(`(() => {
  const s = window.__snp;
  s.setContent('- 列表项一\\n- 列表项二');
  const li = document.querySelector('.wysiwyg .w-li .w-text');
  const r = document.createRange(); r.selectNodeContents(li); r.collapse(true);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(r);
  const before = window.__snp.getEditorText();
  window.__snp.commands.alignBlockCenter();
  const el = document.querySelector('.wysiwyg .w-li');
  return JSON.stringify({ align: el.dataset.align || '', changed: before !== window.__snp.getEditorText() });
})()`);
const lg = JSON.parse((listGuard.result && listGuard.result.value) || '{}');
ok('列表不会被写入对齐', lg.align === '' && lg.changed === false, JSON.stringify(lg));

/* ---------- 图片对齐：写到 alt 后缀里 ---------- */
await ev(`window.__snp.setContent('![示例|120](a.png)')`);
await sleep(200);
await ev(`(() => {
  const img = document.querySelector('.wysiwyg img.w-img');
  const r = document.createRange(); r.selectNode(img);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__snp.commands.imageAlignCenter();
  return 1;
})()`);
await sleep(140);
ok('图片写入 data-align',
  (await val(`(document.querySelector('.wysiwyg img.w-img') || {}).dataset
    ? document.querySelector('.wysiwyg img.w-img').dataset.align : ''`)) === 'center');
ok('图片对齐存进 alt 后缀',
  /!\[示例\|120\|center\]\(a\.png\)/.test(await val('window.__snp.getEditorText()')),
  await val('window.__snp.getEditorText()'));

/* ---------- 表格单元格里改颜色：菜单摆得出这一行，就得真的存得下 ----------
   单元格序列化走 inlineToMd（tableToMarkdown 里那一路），所以 span 必须活着；
   如果哪天有人把它换成 textContent，这里会立刻红 —— 那才是「点了没反应」。 */
await ev(`window.__snp.setContent('| 甲 | 乙 |\\n| --- | --- |\\n| 一 | 二 |')`);
await sleep(240);
const cellStyled = await val(`(() => {
  const c = document.querySelectorAll('.wysiwyg td')[1];
  if (!c) return { err: 'no-cell' };
  const r = document.createRange(); r.selectNodeContents(c);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  window.__snp.commands.textColor('#0d74ce');
  const sp = c.querySelector('span[style]');
  return { style: sp ? sp.getAttribute('style') : '', color: sp ? getComputedStyle(sp).color : '' };
})()`);
await sleep(160);
ok('单元格里的文字也能套上颜色',
  /^color:#0d74ce/.test(cellStyled.style || ''), JSON.stringify(cellStyled));
ok('单元格里的颜色在屏幕上生效',
  cellStyled.color === 'rgb(13, 116, 206)', cellStyled.color);
const cellMd = await val('window.__snp.getEditorText()');
ok('单元格里的颜色存进了 md（没被 textContent 抹掉）',
  /\| <span style="color:#0d74ce[^"]*">二<\/span> \|/.test(cellMd), cellMd);
await ev(`window.__snp.commands.modeText()`);
await sleep(220);
ok('切回源码，单元格里的 span 原样在',
  /\| <span style="color:#0d74ce[^"]*">二<\/span> \|/.test(await val('window.__snp.getEditorText()')));
await ev(`window.__snp.commands.modeWysiwyg()`);
await sleep(260);

/* ---------- 右键菜单：色板 / 字号档 / 对齐三行都在 ---------- */
await ev(`window.__snp.setContent('一段用来开菜单的文字')`);
await sleep(200);
await ev(`(() => {
  const p = document.querySelector('.wysiwyg .w-p .w-text');
  const r = document.createRange(); r.selectNodeContents(p);
  const s = getSelection(); s.removeAllRanges(); s.addRange(r);
  document.querySelector('.wysiwyg .w-p').dispatchEvent(
    new MouseEvent('contextmenu', { bubbles: true, clientX: 220, clientY: 200 }));
  return 1;
})()`);
await sleep(160);
ok('菜单里出现色板（9 个色点）',
  (await val(`document.querySelectorAll('.ctx-menu .ctx-sw').length`)) === 9,
  await val(`document.querySelectorAll('.ctx-menu .ctx-sw').length`));
/* 四种行型各司其职：sw 色板 / num 档位 / bar 图标条 / seg 分段控件。
   数出来对不上就说明有人又把它改回「一律等宽铺满」了 */
ok('色板 / 档位 / 图标条 / 分段控件四种行型都在',
  (await val(`(() => { const m = document.querySelector('.ctx-menu');
    return ['sw', 'num', 'bar', 'seg'].map((k) => m.querySelectorAll('.ctx-row-' + k).length).join(''); })()`)) === '1123',
  await val(`(() => { const m = document.querySelector('.ctx-menu');
    return ['sw', 'num', 'bar', 'seg'].map((k) => document.querySelectorAll('.ctx-row-' + k).length).join(''); })()`));
ok('块对齐那一行在（段落可以对齐）',
  await val(`[...document.querySelectorAll('.ctx-menu .ctx-lead')].some((e) => e.textContent === '对齐')`));
ok('菜单没有溢出窗口',
  await val(`(() => { const m = document.querySelector('.ctx-menu').getBoundingClientRect();
    return m.left >= 0 && m.top >= 0 && m.right <= innerWidth && m.bottom <= innerHeight; })()`));

/* ---------- 字号步进器：预设之外的值靠它，两头有硬边 ----------
   这一段刻意用**真实的鼠标与键盘**（Input.dispatchMouseEvent / insertText /
   key），不走合成事件：要验的正是「输入框抢走焦点之后，编辑器里那份选区
   还找不回来」这类只有真壳子才暴露的问题。 */
const stepBox = (sel) => val(`(() => { const e = document.querySelector('${sel}');
  if (!e) return null; const r = e.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width }; })()`);
const clickAt = async (p) => {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method: 'Input.dispatchMouseEvent', params: { type, x: p.x, y: p.y, button: 'left', clickCount: 1 } }));
    });
  }
};
const key = async (k, code, vk) => {
  for (const type of ['keyDown', 'keyUp']) {
    await new Promise((res, rej) => {
      const id = ++seq;
      pending.set(id, { res, rej });
      ws.send(JSON.stringify({ id, method: 'Input.dispatchKeyEvent', params: { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk } }));
    });
  }
};

ok('字号行有步进器（− 输入框 ＋）',
  (await val(`document.querySelectorAll('.ctx-menu .ctx-step-b').length`)) === 2
  && !!(await val(`!!document.querySelector('.ctx-menu .ctx-step-i')`)));
ok('输入框现在是空的（选区没有显式字号，表示「正文」）',
  (await val(`document.querySelector('.ctx-menu .ctx-step-i').value`)) === '');

/* 连点两次 ＋：第一次会重建 span，第二次还能改 —— 选区没被输入框抢走 */
const plus1 = await stepBox('.ctx-menu .ctx-step-b[aria-label="增大字号"]');
await clickAt(plus1); await sleep(220);
const afterOne = await val('window.__snp.getEditorText()');
await clickAt(plus1); await sleep(220);
const afterTwo = await val('window.__snp.getEditorText()');
const sizeOf = (md) => { const m = /font-size:(\d+)px/.exec(md || ''); return m ? Number(m[1]) : 0; };
/* 基准是 settings.fontSize（默认 13.5 取整 14），但探针不假设它 —— 只断言相对变化 */
ok('点一次 ＋ 就真的变大', sizeOf(afterOne) > 0, afterOne);
ok('连点第二次照样生效（选区还在）', sizeOf(afterTwo) === sizeOf(afterOne) + 1,
  `${sizeOf(afterOne)} → ${sizeOf(afterTwo)}`);

/* 真敲一个值：点进输入框（编辑区丢焦点）→ 输入 33 → 回车 */
const inputBox = await stepBox('.ctx-menu .ctx-step-i');
await clickAt(inputBox); await sleep(120);
await new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method: 'Input.insertText', params: { text: '33' } }));
});
await key('Enter', 'Enter', 13);
await sleep(260);
const typed = await val('window.__snp.getEditorText()');
ok('真敲 33 回车 → 33px（焦点丢了也能改回选区）', sizeOf(typed) === 33, typed);
ok('菜单还开着（改字号不该把它关掉）', await val(`!!document.querySelector('.ctx-menu')`));

/* 越界：200 该被夹到 48 */
await clickAt(inputBox); await sleep(100);
await new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method: 'Input.insertText', params: { text: '200' } }));
});
await key('Enter', 'Enter', 13);
await sleep(260);
const tooBig = await val('window.__snp.getEditorText()');
ok('敲 200 被夹到上限 48', sizeOf(tooBig) === 48, tooBig);
ok('上限不是 96（那只是文件格式能认的范围）',
  !/font-size:(5\d|6\d|7\d|8\d|9\d)px/.test(tooBig), tooBig);

/* 留空回车 → 回正文大小（span 整个拆掉，不是 10px） */
await clickAt(inputBox); await sleep(100);
await val(`(() => { const i = document.querySelector('.ctx-menu .ctx-step-i'); i.select(); return 1; })()`);
await key('Delete', 'Delete', 46);
await key('Enter', 'Enter', 13);
await sleep(260);
const cleared = await val('window.__snp.getEditorText()');
ok('留空回车 = 回正文，span 整个拆掉', !/font-size:/.test(cleared) && !/<span/.test(cleared), cleared);

await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
await sleep(80);

/* ---------- 安全：文档里的恶意 span 不该变成 DOM ---------- */
await ev(`window.__snp.commands.modePreview()`);
await sleep(200);
await ev(`window.__snp.setContent('<span style="color:red;background:url(javascript:alert(1))">x</span>\\n\\n<script>window.__pwned = 1</script>')`);
await sleep(260);
ok('恶意 style 只剩白名单里的那条',
  await val(`(() => {
    const sp = document.querySelector('#preview .md span[style]');
    if (!sp) return false;
    const st = sp.getAttribute('style');
    return /^color:red/.test(st) && !/background|url|expression/i.test(st);
  })()`));
ok('script 没有被执行',
  await val(`typeof window.__pwned === 'undefined'`));

/* ---------- 往返：源码 → 富文本 → 源码，一个字都不许变 ---------- */
const roundTrip = await ev(`(() => {
  const s = window.__snp;
  const src = '## 居中的标题 {.center}\\n\\n'
    + '一段 <span style="color:#0d74ce;font-size:20px">蓝色大字</span> 与 <span style="color:red">红</span>\\n\\n'
    + '![图|120|center](a.png)\\n\\n'
    + '右对齐的一段 {.right}';
  s.setContent(src);
  s.commands.modeWysiwyg();
  const domOk = (() => {
    const h = document.querySelector('.wysiwyg .w-h');
    const ps = [...document.querySelectorAll('.wysiwyg .w-p')];
    const img = document.querySelector('.wysiwyg img.w-img');
    return {
      h: h ? h.dataset.align || '' : 'missing',
      right: ps.some((p) => p.dataset.align === 'right'),
      spans: document.querySelectorAll('.wysiwyg .w-text span[style]').length,
      imgAlign: img ? img.dataset.align || '' : 'missing',
    };
  })();
  s.commands.modeEdit();
  const back = s.getEditorText();
  s.commands.modeWysiwyg();
  const after = s.getEditorText();
  return JSON.stringify({ domOk, same: back === src, afterSame: after === back, back });
})()`);
const rt = JSON.parse((roundTrip.result && roundTrip.result.value) || '{}');
ok('富文本里对齐 / 颜色 / 图片对齐都认出来了',
  rt.domOk && rt.domOk.h === 'center' && rt.domOk.right === true
    && rt.domOk.spans === 2 && rt.domOk.imgAlign === 'center', JSON.stringify(rt.domOk));
ok('切回源码后与原文一字不差', rt.same === true, rt.back);
ok('再进富文本再出来，还是同一份', rt.afterSame === true, rt.back);

/* ---------- 收尾 ---------- */
ws.close();
out.forEach((r) => {
  if (r.pass) console.log('  ok   ' + r.name);
  else console.log('  FAIL ' + r.name + (r.extra ? '  → ' + JSON.stringify(r.extra) : ''));
});
const bad = out.filter((r) => !r.pass).length;
console.log(`\n${out.length - bad}/${out.length} 通过`);
process.exit(bad ? 1 : 0);

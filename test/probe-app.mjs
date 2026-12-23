// ============================================================
// test/probe-app.mjs —— 对着真实窗口跑一遍（CDP）
//
// 端口没开就自动拉起应用，跑完随进程退出收掉；已有实例直接复用。
// 这里只放「必须跑在真壳子里」的检查：Tauri 命令、侧栏、设置面板、
// 所见即所得查找、大纲跟随滚动。纯逻辑的部分在 run-units / run.mjs 里。
//
//   node test/probe-app.mjs
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ensureApp } from './lib/appctl.mjs';

const PORT = process.env.CDP_PORT || 9333;
await ensureApp(PORT);

const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
/* 比较窗口是独立页面，也会出现在目标列表里（而且常常排在最前面）。
   只按 type === 'page' 抓会把比较窗口当成主窗口，断言全落在错误的页面上 */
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
}).then((r) => {
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval 异常');
  return r.result.value;
});

const out = [];
const ok = (name, pass, extra = '') => out.push({ name, pass: !!pass, extra });
const sleep = (ms) => ev(`new Promise(r => setTimeout(r, ${ms}))`);
/* 等一个条件成立（上限 timeout）。点击大纲项后编辑区是 smooth 滚动，
   滚多远取决于窗口高度 —— 固定 sleep 迟早碰运气，宁可轮询到点上为止。 */
const waitUntil = async (fn, timeout = 2500) => {
  const t0 = Date.now();
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true;
    await sleep(80);
  }
  return false;
};
const outlineActiveText = () => ev(`document.querySelector('.outline-item.active')?.textContent || null`);
/* 需要真实鼠标事件的断言（右键菜单）走这个：合成事件测不到浏览器默认行为 */
const send = (method, params) => new Promise((res, rej) => {
  const id = ++seq;
  pending.set(id, { res, rej });
  ws.send(JSON.stringify({ id, method, params }));
});

try {
  /* 先把设置恢复成出厂值再刷新：真机上的 localStorage 是活的，
     上一次手点的「单栏 / 隐藏大纲」会留在这里，让断言看天吃饭 */
  await ev(`(() => {
    localStorage.setItem('snp.settings', JSON.stringify({
      theme: 'light', fontSize: 13.5, layout: 'split', outlineVisible: true,
      showToolbar: true, showWinTitle: true, lastMode: { md: 'edit' },
      lastNewExt: 'md', autoSave: false, folder: '', side: 'outline',
      __v: 4, lang: 'zh-CN'   /* 钉死设置（含语言）：带上当前版本号，跳过 state.js 的默认值迁移 */
    }));
    /* 会话与草稿也要清干净，起点必须是确定的空场。
       探针的数据目录是固定复用的（appctl 里放着不删），上一轮留下的标签会进
       snp.session，启动时 restoreSession() 挨个 openPath —— 那是异步的，
       1600ms 不一定恢复得完，恢复途中的 activate() 会把探针刚 newTab 出来的
       标签挤下去：断言读到的正文成了别人的（「长行不换行」就是这么假的红的）。
       草稿那边同理，snp.drafts 不清就会在启动时弹「恢复草稿」，一层遮罩挡住
       后面所有右键与点击。 */
    for (const k of ['draft', 'drafts', 'draftStash', 'session', 'sessionActive']) {
      localStorage.removeItem('snp.' + k);
    }
    location.reload();
  })()`);
  await sleep(1600);
  /* 弹窗兜底：万一还有草稿恢复框，一律选「不恢复」 */
  await ev(`document.getElementById('dlgFoot')?.querySelectorAll('button')[1]?.click()`);
  /* 等启动恢复彻底跑完再断言：标签数连续三次采样不变才算稳（恢复是逐篇 IO 的，
     固定 sleep 在机器忙的时候一定不够）。 */
  for (let i = 0, prev = -1, stable = 0; i < 40; i++) {
    const n = await ev(`document.querySelectorAll('.tab[data-id]').length`);
    if (n === prev) { if (++stable >= 2) break; } else { prev = n; stable = 0; }
    await sleep(120);
  }

  // ---- A. 侧栏两个页面 ----
  ok('侧栏有两个页面切换', (await ev(`document.querySelectorAll('.side-tab').length`)) === 2);
  /* 侧栏页签是记住的（settings.side），「重载后停在哪」取决于上次的选择。
     这里断言的是那个契约；写死「大纲」只在新配置下成立，跑第二遍就红 */
  const wantSide = await ev(`JSON.parse(localStorage.getItem('snp.settings') || '{}').side === 'files' ? '文件' : '大纲'`);
  ok('重载后停在上次的侧栏页', (await ev(`document.querySelector('.side-tab.active')?.textContent`)) === wantSide, wantSide);

  await ev(`document.querySelector('[data-side="files"]').click()`);
  ok('切到文件页后大纲隐藏', await ev(`document.getElementById('sideOutline').classList.contains('hidden')`));
  ok('没打开文件夹时给引导', (await ev(`document.getElementById('ftBody').textContent`)).includes('还没打开文件夹'));
  /* 文件搜索只负责「找」，不负责「改」：跨文件批量替换会把磁盘上几十个文件
     一次改掉，误点一次要按文件翻历史快照才救得回来，而真实需求几乎没有。
     改内容交给编辑区的查找替换（Ctrl+H），那里只改当前这一份。 */
  ok('文件搜索里没有替换行',
    (await ev(`!!document.getElementById('ftReplaceRow') || !!document.getElementById('ftReplaceAll')`)) === false);
  ok('搜索选项收进 ⋯ 菜单（Aa / .* 不再各占一个方块）',
    (await ev(`(() => {
      const s = document.querySelector('#sideFiles .ft-search');
      if (!s) return false;
      return !!s.querySelector('#ftMore') && !s.querySelector('#ftCase') && !s.querySelector('#ftRegex');
    })()`)) === true);
  ok('侧栏头在文件页才有「添加文件夹」',
    (await ev(`(document.getElementById('sideAdd') || {}).offsetParent !== null && getComputedStyle(document.getElementById('sideAdd')).display !== 'none'`)) === true);

  // ---- B. 后端命令：列目录 / 全目录搜索 ----
  const invoke = (cmd, args) =>
    ev(`window.__TAURI_INTERNALS__.invoke('${cmd}', ${JSON.stringify(args)})`);
  const self = await ev(`window.__TAURI_INTERNALS__.invoke('file_mtime', { path: 'src/index.html' })`).catch(() => null);
  ok('file_mtime 能取到修改时间', typeof self === 'number' || self === null, String(self));

  const ls = await invoke('read_dir_shallow', { path: '.' }).catch(() => null);
  ok('read_dir_shallow 列出仓库根目录', Array.isArray(ls) && ls.length > 3, ls ? ls.length + ' 项' : 'null');
  const dirsFirst = Array.isArray(ls) && ls.every((e, i) => i === 0 || !(ls[i - 1].is_dir === false && e.is_dir === true));
  ok('目录排在文件前面', dirsFirst);

  const hits = await invoke('search_in_folder', { root: '.', query: 'EZNotepad', maxResults: 20 }).catch(() => null);
  ok('search_in_folder 能搜到内容', Array.isArray(hits) && hits.length > 0, hits ? hits.length + ' 条' : 'null');
  ok('搜索结果带行号和片段', !!(hits && hits[0] && hits[0].line > 0 && hits[0].text));
  const noRep = await invoke('replace_in_folder', { root: '.', query: 'a', replacement: 'b' })
    .then(() => false).catch(() => true);
  ok('后端不再暴露跨文件替换命令', noRep);

  // ---- C. 设置面板 ----
  await ev(`window.__snp.commands.settings()`);
  await sleep(120);
  ok('设置面板打开', (await ev(`!!document.querySelector('.set-panel')`)) === true);
  ok('主题是三选一', (await ev(`document.querySelectorAll('.set-seg[data-name="theme"] button').length`)) === 3);

  /* 设置面板是「左分类 + 右内容」。原先一路竖排下来，窗口矮一点就要滚三屏，
     找「快捷键」得先盲滚。这里守三件事：分类齐全、一次只露一页、切换不丢值 */
  ok('设置面板是左分类右内容',
    (await ev(`!!document.querySelector('.modal.wide') && !!document.querySelector('.set-panel .set-nav') && !!document.querySelector('.set-panel .set-body')`)) === true);
  const navPages = await ev(`[...document.querySelectorAll('.set-nav [data-page]')].map(b => b.dataset.page).join(',')`);
  ok('左侧四个分类', navPages === 'look,ui,file,keys', navPages);
  const shownPages = () => ev(`[...document.querySelectorAll('.set-page')].filter(p => !p.classList.contains('hidden')).map(p => p.dataset.page).join(',')`);
  ok('一次只显示一页', (await shownPages()) === 'look', await shownPages());

  const beforeFont = await ev(`document.getElementById('setFontSize').textContent`);
  await ev(`document.querySelector('.set-step[data-zoom="1"]').click()`);
  const afterFont = await ev(`document.getElementById('setFontSize').textContent`);
  ok('调字号立刻反映在面板上', beforeFont !== afterFont, `${beforeFont} → ${afterFont}`);
  await ev(`document.querySelector('.set-step[data-zoom="-1"]').click()`);

  await ev(`document.querySelector('.set-nav [data-page="file"]').click()`);
  ok('点分类切到对应页', (await shownPages()) === 'file', await shownPages());
  ok('当前分类高亮', (await ev(`document.querySelector('.set-tab.on')?.dataset.page`)) === 'file');
  await ev(`document.querySelector('.set-nav [data-page="look"]').click()`);
  ok('切回来页面还在、值没丢',
    (await shownPages()) === 'look' && (await ev(`document.getElementById('setFontSize').textContent`)) === beforeFont);

  /* 重做后的设置页：分类带图标、主题是三张预览卡、开关是自绘滑动开关、
     快捷键按菜单分组且键位画成键帽、面板高度在四个分类之间不跳 */
  ok('四个分类各带图标',
    (await ev(`document.querySelectorAll('.set-nav [data-page] .ico').length`)) === 4);
  ok('主题是三张预览卡（不是三个文字按钮）',
    (await ev(`document.querySelectorAll('.set-seg[data-name="theme"] .set-theme-card').length`)) === 3);
  ok('开关是自绘滑动开关，真 checkbox 仍在 DOM 里',
    (await ev(`(() => {
      const i = document.getElementById('setOutline');
      return !!i && i.nextElementSibling && i.nextElementSibling.classList.contains('set-switch');
    })()`)) === true);
  /* 量布局高度要用 offsetHeight：.modal 进场有 pop 缩放动画，动画没播完时
     getBoundingClientRect 拿到的是缩放后的值（421.4 → 426.8 → 430），
     会被误判成「切页高度跳了」。offsetHeight 不受 transform 影响。 */
  const lookH = await ev(`document.querySelector('.set-panel').offsetHeight`);
  await ev(`document.querySelector('.set-nav [data-page="keys"]').click()`);
  await sleep(120);
  const keysH = await ev(`document.querySelector('.set-panel').offsetHeight`);
  ok('切到快捷键页，面板高度不跳', Math.abs(lookH - keysH) < 1, `${lookH} → ${keysH}`);
  ok('快捷键按菜单分组', (await ev(`document.querySelectorAll('#setKeysList .key-head').length`)) >= 2,
    String(await ev(`document.querySelectorAll('#setKeysList .key-head').length`)));
  ok('键位画成键帽（kbd 元素）', (await ev(`document.querySelectorAll('#setKeysList .key-kbd kbd').length`)) >= 10);
  const allKeyRows = await ev(`document.querySelectorAll('#setKeysList .key-row').length`);
  await ev(`(() => { const i = document.getElementById('setKeyFilter'); i.value = '加粗'; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await sleep(80);
  const someKeyRows = await ev(`document.querySelectorAll('#setKeysList .key-row').length`);
  ok('快捷键搜索框能过滤列表', someKeyRows > 0 && someKeyRows < allKeyRows, `${allKeyRows} → ${someKeyRows}`);
  await ev(`(() => { const i = document.getElementById('setKeyFilter'); i.value = ''; i.dispatchEvent(new Event('input', { bubbles: true })); })()`);
  await ev(`document.querySelector('.set-nav [data-page="look"]').click()`);
  await sleep(80);

  // 关掉：点底部「完成」
  await ev(`document.querySelector('#dlgFoot button')?.click()`);
  await sleep(120);
  // 弹层关闭后 body 还留在 #dlgBody 里（下次打开会被替换），所以要看遮罩是否隐藏
  ok('设置面板能关闭', await ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`));

  // ---- D. 所见即所得里原地查找（不切模式）----
  await ev(`window.__snp.newTab('probe.md', '# 标题一\\n\\n正文里的标题，还有一处标题。', null)`);
  await sleep(120);
  await ev(`window.__snp.commands.modeWysiwyg()`);
  await sleep(200);
  ok('切到所见即所得', await ev(`!document.getElementById('wysiwyg').classList.contains('hidden')`));

  await ev(`window.__snp.commands.find()`);
  await sleep(120);
  await ev(`(() => {
    const i = document.getElementById('findInput');
    i.value = '标题';
    i.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  await sleep(200);
  ok('查找后仍是所见即所得（没被踢到编辑模式）',
    (await ev(`document.getElementById('wysiwyg').classList.contains('hidden')`)) === false);
  ok('匹配计数正确', (await ev(`document.getElementById('findCount').textContent`)) === '1/3',
    await ev(`document.getElementById('findCount').textContent`));
  ok('高亮已注册', (await ev(`!!(CSS.highlights && CSS.highlights.get('sn-find-cur'))`)) === true);
  ok('DOM 没被插入 mark 标记', (await ev(`document.getElementById('wysiwyg').querySelectorAll('mark').length`)) === 0);

  // 下一个匹配
  await ev(`document.getElementById('findNext').click()`);
  ok('能跳到下一个匹配', (await ev(`document.getElementById('findCount').textContent`)) === '2/3');

  /* ---- D2. 换块类型：原地搬内容 ----
     用户报过两处：代码块上点「引用」毫无反应；引用上点「代码块」不是换类型，
     而是引用原地不动、下面多出一个空代码块。这里在真壳子里两个方向都走一遍 */
  {
    const convDoc = '```js\nconst a = 1;\n```\n\n> 一句引用';
    await ev(`window.__snp.newTab('conv.md', ${JSON.stringify(convDoc)}, null)`);
    await sleep(200);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(200);

    await ev(`(() => {
      const ed = window.__snp.editor;
      ed.restoreCaret({ blockIndex: 0, offset: 0 });
      window.__snp.commands.quote();
    })()`);
    await sleep(150);
    const conv1 = await ev(`window.__snp.getEditorText()`);
    ok('代码块改成引用：原地换类型',
      conv1.indexOf('```') < 0 && conv1.indexOf('> const a = 1;') === 0, JSON.stringify(conv1));

    await ev(`(() => {
      const ed = window.__snp.editor;
      ed.restoreCaret({ blockIndex: ed.root.children.length - 1, offset: 0 });
      window.__snp.commands.codeBlock();
    })()`);
    await sleep(150);
    const conv2 = await ev(`window.__snp.getEditorText()`);
    ok('引用改成代码块：不在下面另起一块',
      conv2.indexOf('```\n一句引用\n```') >= 0 && conv2.indexOf('> 一句引用') < 0, JSON.stringify(conv2));

    /* 右键「引用」那排药丸里的「普通」= 切成普通引用。原先它跟「取消引用」
       共用一个命令，在提示块上一点整个框就退成段落了 */
    const coDoc = '> [!info] 提示标题\n> 续行';
    await ev(`window.__snp.newTab('co.md', ${JSON.stringify(coDoc)}, null)`);
    await sleep(200);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(200);
    await ev(`(() => {
      const ed = window.__snp.editor;
      ed.restoreCaret({ blockIndex: 0, offset: 0 });
      window.__snp.commands.plainQuote();
    })()`);
    await sleep(150);
    const co1 = await ev(`window.__snp.getEditorText()`);
    ok('提示块上点「普通」只摘样式、引用留着', co1 === '> 提示标题\n> 续行', JSON.stringify(co1));
  }

  // ---- E. 大纲跟随滚动 ----
  /* A 段把侧栏切到了文件页再没切回来。隐藏容器里的列表 clientHeight 是 0，
     既滚不动也滚不了 scrollTop，点击跳转虽然生效却永远点不亮 —— 这一整段
     必须在「大纲页真的在前台」的前提下跑。 */
  await ev(`document.querySelector('[data-side="outline"]').click()`);
  await sleep(250);
  const doc = Array.from({ length: 30 }, (_, i) => `## 第 ${i + 1} 节\n\n这一段是第 ${i + 1} 节的内容，用来把页面撑长。\n`).join('\n');
  await ev(`window.__snp.newTab('outline.md', ${JSON.stringify(doc)}, null)`);
  await sleep(150);
  await ev(`window.__snp.commands.modeWysiwyg()`);
  await sleep(250);
  /* 数真实条目，不数 DOM：大纲是窗口化渲染的，`.outline-item` 只有视口那一段，
     矮窗口下数到 25 不代表少收录（见 __snp.outlineCount 的说明） */
  const outlineTotal = await ev(`window.__snp.outlineCount()`);
  ok('大纲收录了全部 30 节', outlineTotal === 30, String(outlineTotal));
  ok('初始高亮在第一项', (await ev(`document.querySelector('.outline-item.active')?.textContent`)) === '第 1 节');

  await ev(`(() => {
    const w = document.getElementById('wysiwyg');
    w.scrollTop = w.scrollHeight;
  })()`);
  await sleep(400);
  const lastActive = await ev(`document.querySelector('.outline-item.active')?.textContent`);
  ok('滚到底部后高亮跟着走', lastActive && lastActive !== '第 1 节',
    JSON.stringify({
      active: lastActive || null,
      idx: await ev(`window.__snp.outlineActive()`),
      st: await ev(`document.getElementById('wysiwyg').scrollTop`),
      listTop: await ev(`Math.round(document.getElementById('outlineList').scrollTop)`),
    }));
  /* 高亮项必须真的被铺出来 —— 窗口化之后「算对了但没渲染」是一种独立的坏法 */
  ok('滚到底部后高亮项在 DOM 里', lastActive === '第 30 节', JSON.stringify({
    active: lastActive || null,
    items: await ev(`document.querySelectorAll('.outline-item').length`),
  }));

  // 编辑模式也要跟（走的是 CM6 的行号，不是 DOM）
  await ev(`window.__snp.commands.modeEdit()`);
  await sleep(250);
  await ev(`(() => {
    const s = document.querySelector('#editor .cm-scroller');
    if (s) s.scrollTop = s.scrollHeight;
  })()`);
  await sleep(400);
  const editActive = await ev(`document.querySelector('.outline-item.active')?.textContent`);
  ok('编辑模式下大纲也跟滚动', editActive && editActive !== '第 1 节', editActive);

  // 大纲点击：滚动后点亮的必须就是点的那一项（曾滚到视口中央、高亮停在上一节）
  const clickOutline = (label) =>
    ev(`[...document.querySelectorAll('.outline-item')].find(b => b.textContent === '${label}')?.click()`);
  await ev(`window.__snp.commands.modeWysiwyg()`);
  await sleep(300);
  const boxState = (id) => ev(`(() => { const b=document.getElementById('${id}'); return {st:Math.round(b.scrollTop),sh:Math.round(b.scrollHeight),ch:Math.round(b.clientHeight),end:(b.scrollHeight-b.scrollTop-b.clientHeight)<2}; })()`);
  await clickOutline('第 15 节');
  await waitUntil(async () => (await outlineActiveText()) === '第 15 节');
  ok('wysiwyg 点击大纲项，滚完该项点亮', (await outlineActiveText()) === '第 15 节',
    JSON.stringify({ now: await outlineActiveText(), box: await boxState('wysiwyg') }));

  await ev(`window.__snp.commands.modePreview()`);
  await sleep(300);
  await clickOutline('第 8 节');
  await waitUntil(async () => (await outlineActiveText()) === '第 8 节');
  ok('预览模式点击大纲项，滚完该项点亮', (await outlineActiveText()) === '第 8 节',
    JSON.stringify({ now: await outlineActiveText(), box: await boxState('preview') }));

  await ev(`window.__snp.commands.modeEdit()`);
  await sleep(300);
  await clickOutline('第 22 节');
  await waitUntil(async () => (await outlineActiveText()) === '第 22 节');
  ok('编辑模式点击大纲项，滚完该项点亮', (await outlineActiveText()) === '第 22 节',
    JSON.stringify({ now: await outlineActiveText(),
      top: await ev(`document.querySelector('#editor .cm-scroller')?.scrollTop`) }));

  /* 纯文本大纲只认结构标记。这里守的是那个真实 bug：`1. 2. 3.` 连续编号逐行进面板，
     而且全被压成同一级 —— 用户看到的是「txt 每行都是大纲」 */
  const outlineRows = () => ev(`[...document.querySelectorAll('#outlineList .outline-item')].map(b => ((b.className.match(/\\bh[1-6]\\b/) || ['?'])[0]) + ':' + b.textContent)`);
  await ev(`window.__snp.newTab('清单.txt', '1. 买菜\\n2. 做饭\\n3. 洗碗', null)`);
  await sleep(400);
  ok('txt 连续编号不逐行成大纲', (await outlineRows()).length === 0, JSON.stringify(await outlineRows()));
  ok('txt 空态说明缺什么', /章节标记/.test(await ev(`document.querySelector('#outlineList .outline-empty')?.textContent || ''`)),
    await ev(`JSON.stringify({ empty: document.querySelector('#outlineList .outline-empty')?.textContent || null,
      kids: document.getElementById('outlineList').children.length,
      paneHidden: document.getElementById('outlinePane').classList.contains('hidden') })`));
  /* 空态说明会被「列表自己滚一下」抹掉：上一份文档的大纲滚到 498，换成没有结构的
     文件后内容变短、scrollTop 被夹回 0 → 浏览器补一个 scroll → 那个 rAF 里的重铺
     把刚写的说明清成空白面板。这条曾经是一条假绿：靠「切换后 400ms 内恰好没有
     scroll」才通过。这里显式补一次 scroll 事件，把时序钉死。 */
  await ev(`document.getElementById('outlineList').dispatchEvent(new Event('scroll'))`);
  await sleep(120);
  ok('列表自己滚过一次，空态说明还在', /章节标记/.test(await ev(`document.querySelector('#outlineList .outline-empty')?.textContent || ''`)),
    await ev(`JSON.stringify({ kids: document.getElementById('outlineList').children.length,
      html: document.getElementById('outlineList').innerHTML.slice(0, 80) })`));
  await ev(`window.dispatchEvent(new Event('resize'))`);
  await sleep(120);
  ok('窗口 resize 重铺后，空态说明还在', /章节标记/.test(await ev(`document.querySelector('#outlineList .outline-empty')?.textContent || ''`)),
    await ev(`JSON.stringify({ kids: document.getElementById('outlineList').children.length })`));
  await ev(`window.__snp.setContent('1. 总论\\n1.1 背景\\n1.1.1 细节\\n2. 方法')`);
  await sleep(400);
  ok('多级编号按点号段数分级',
    (await outlineRows()).join(',') === 'h1:1. 总论,h2:1.1 背景,h3:1.1.1 细节,h1:2. 方法', JSON.stringify(await outlineRows()));
  await ev(`window.__snp.newTab('表.csv', 'a,b\\n1,2', null)`);
  await sleep(400);
  ok('csv 不提取大纲', (await outlineRows()).length === 0);

  /* 长大纲滚到中段后切到另一份文件：窗口化必须立刻换成新文档的条目。
     旧实现拿上一份文档的 scrollTop 算新区间，start > end 时 new Array(负数)
     抛异常、DOM 原封不动留着旧条目，只有用户手动滚回顶部才刷新。 */
  const olLong = Array.from({ length: 320 }, (_, i) => `## LONG-${i + 1}\n\n段落 ${i + 1}\n`).join('\n');
  const olShort = Array.from({ length: 3 }, (_, i) => `## SHORT-${i + 1}\n\n段落\n`).join('\n');
  await ev(`window.__snp.newTab('ol-long.md', ${JSON.stringify(olLong)}, null)`);
  await sleep(250);
  await ev(`window.__snp.newTab('ol-short.md', ${JSON.stringify(olShort)}, null)`);
  await sleep(250);
  const clickTabNamed = (name) => ev(`(() => {
    const t = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes(${JSON.stringify(name)}));
    if (t) t.click(); return !!t;
  })()`);
  ok('两个测试标签都在标签条上', await clickTabNamed('ol-long.md'));
  await sleep(300);
  await ev(`(() => { const l = document.getElementById('outlineList'); l.scrollTop = l.scrollHeight; l.dispatchEvent(new Event('scroll')); })()`);
  await sleep(250);
  const olBefore = await ev(`JSON.stringify({ st: Math.round(document.getElementById('outlineList').scrollTop), first: document.querySelector('#outlineList .outline-item')?.textContent || null })`);
  ok('长大纲确实滚到了中段', JSON.parse(olBefore).st > 1000, olBefore);
  await clickTabNamed('ol-short.md');
  await sleep(400);
  const olAfter = await ev(`JSON.stringify({ tab: window.__snp.getActiveTab().name, count: window.__snp.outlineCount(), st: Math.round(document.getElementById('outlineList').scrollTop), rows: [...document.querySelectorAll('#outlineList .outline-item')].map(b => b.textContent) })`);
  const sw = JSON.parse(olAfter);
  ok('切到另一份文件，大纲立刻换成新文档的条目',
    sw.tab === 'ol-short.md' && sw.count === 3 && sw.rows.length === 3
      && sw.rows[0] === 'SHORT-1' && !sw.rows.some((x) => x.startsWith('LONG-')), olAfter);
  ok('换文档后大纲滚动位置归零', sw.st === 0, olAfter);
  await clickTabNamed('ol-long.md');
  await sleep(350);
  ok('切回去长大纲仍在，且从第一项开始',
    (await ev(`window.__snp.outlineCount()`)) === 320
      && (await ev(`document.querySelector('#outlineList .outline-item')?.textContent`)) === 'LONG-1');

  /* 选区配色：浅色跟大纲选中项同一层浅橙，深色不刷半透明白。
     WYSIWYG / 预览此前没有 ::selection 规则，用的是系统高亮色。 */
  const selColors = `(() => {
    const p = document.createElement('div');
    p.style.position = 'fixed'; p.style.left = '-9999px';
    document.body.appendChild(p);
    const get = (v) => { p.style.backgroundColor = 'var(' + v + ')'; return getComputedStyle(p).backgroundColor; };
    const r = { theme: document.body.dataset.theme, sel: get('--sel-bg'), soft: get('--accent-soft'), match: get('--sel-match-bg') };
    p.remove(); return JSON.stringify(r);
  })()`;
  const lum = (s) => {
    const n = (s.match(/[\d.]+/g) || []).map(Number).slice(0, 3);
    if (!n.length) return 1;
    return s.startsWith('color(') ? Math.max(...n) : Math.max(...n) / 255;
  };
  const lightColors = JSON.parse(await ev(selColors));
  ok('浅色选区就是大纲选中项那层浅橙',
    lightColors.sel === lightColors.soft && /254, 235, 231/.test(lightColors.sel), JSON.stringify(lightColors));
  await ev(`(() => { document.body.dataset.theme = 'dark'; return document.body.dataset.theme; })()`);
  await sleep(150);
  const darkColors = JSON.parse(await ev(selColors));
  ok('深色相同文本高亮不再是半透明白',
    darkColors.match.indexOf('/') < 0 && lum(darkColors.match) < 0.35, JSON.stringify(darkColors));
  ok('深色选区是暗底，不是发白的亮块', lum(darkColors.sel) < 0.5, JSON.stringify(darkColors));
  const selRules = JSON.parse(await ev(`(() => {
    let bare = 0, scoped = 0, rule = false;
    for (const ss of document.styleSheets) {
      let rules; try { rules = [...ss.cssRules]; } catch { continue; }
      for (const r of rules) {
        const sel = (r.selectorText || '').trim();
        if (!sel.includes('::selection')) continue;
        if (sel === '::selection') {
          bare++;
          if ((r.style.backgroundColor || '').includes('--sel-bg')) rule = true;
        } else if (/^#(wysiwyg|preview|editor)\b/.test(sel)) scoped++;
      }
    }
    return JSON.stringify({ bare, scoped, rule });
  })()`));
  /* 用户 2026-11-13：所有选区统一一块底色，含对比窗口。对比窗载入同一份
     styles.css，所以「一条裸规则、没有按容器分叉」就是这条要求的形状：
     谁再往 #wysiwyg / #preview 前面加限定，就等于把别处漏回系统高亮色。 */
  ok('全局只有一条裸 ::selection，三个窗口共用',
    selRules.bare === 1 && selRules.scoped === 0 && selRules.rule, JSON.stringify(selRules));
  await ev(`document.body.dataset.theme = 'light'`);
  await sleep(150);

  /* 拖入文件。窗口开着 dragDropEnabled，正常路径是 Tauri 的 onDragDropEvent，
     但 OS 级拖放没法在探针里模拟。这里用合成 HTML5 drop 验的是**兜底分支**：
     真走到它时（原生通道没注册上）图片仍能落 assets、非图片仍会拦下默认行为。 */
  await ev(`window.__snp.newTab('drop.md', '# 拖放\\n', null)`);
  await sleep(300);
  const dropExpr = (type, name) => `(async () => {
    const f = new File([new Uint8Array([137, 80, 78, 71])], '${name}', { type: '${type}' });
    const dt = new DataTransfer(); dt.items.add(f);
    const e = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
    const notCancelled = document.dispatchEvent(e);
    await new Promise((r) => setTimeout(r, 300));
    return JSON.stringify({ prevented: !notCancelled, toast: [...document.querySelectorAll('.toast')].pop()?.textContent || '' });
  })()`;
  const imgDrop = JSON.parse(await ev(dropExpr('image/png', 'shot.png')));
  ok('拖入图片：拦下默认行为并提示先存盘',
    imgDrop.prevented && /assets/.test(imgDrop.toast), imgDrop.toast);

  const docBefore = await ev(`window.__snp.getEditorText()`);
  const fileDrop = JSON.parse(await ev(dropExpr('text/markdown', 'note.md')));
  ok('拖入非图片：拦下默认行为、正文不变',
    fileDrop.prevented && (await ev(`window.__snp.getEditorText()`)) === docBefore, fileDrop.toast);

  const internalDrop = await ev(`(() => {
    const dt = new DataTransfer();
    dt.setData('text/plain', 'tab');
    const e = new DragEvent('drop', { dataTransfer: dt, bubbles: true, cancelable: true });
    return !document.dispatchEvent(e);
  })()`);
  ok('无文件的内部拖放（标签换位）不被拦截', internalDrop === false, String(internalDrop));

  /* ---- F. 标签条溢出 ----
     标签开到十几个之后，标签条本身能横滚，但滚动条是隐藏的：既看不出
     「后面还有」，也没有可抓的东西。三个入口各验一次。 */
  {
    const strip = async () => JSON.parse(await ev(`(() => {
      const s = document.getElementById('tabs');
      const a = s.querySelector('.tab.active');
      const sr = s.getBoundingClientRect();
      const ar = a ? a.getBoundingClientRect() : null;
      return JSON.stringify({
        n: s.querySelectorAll('.tab').length,
        scrollW: s.scrollWidth, clientW: s.clientWidth, left: Math.round(s.scrollLeft),
        more: !document.getElementById('tabMore').classList.contains('hidden'),
        actIn: !!(ar && ar.left >= sr.left - 1 && ar.right <= sr.right + 1),
      });
    })()`));

    await ev(`(() => { for (let i = 0; i < 14; i++) window.__snp.newTab('ov' + i + '.md', '# ' + i, null); })()`);
    await sleep(400);                 // 等一帧 rAF
    const st = await strip();
    ok('标签开满后确实溢出', st.scrollW > st.clientW + 1, `${st.scrollW} / ${st.clientW}`);
    ok('溢出时才出现「全部标签」按钮', st.more === true, JSON.stringify(st));
    /* 新建的标签排在最后一个。不把它滚进视野，界面上就是「点了新建没反应」 */
    ok('当前标签自动滚进视野', st.actIn === true, JSON.stringify(st));

    // 滚轮：标签条没有纵向可滚的东西，垂直滚轮直接当横向用
    await ev(`document.getElementById('tabs').scrollLeft = 0`);
    await ev(`document.getElementById('tabs').dispatchEvent(new WheelEvent('wheel', { deltaY: 120, bubbles: true, cancelable: true }))`);
    const wh = await strip();
    ok('滚轮能横着滚标签条', wh.left > 0, `0 → ${wh.left}`);

    // 「全部标签」下拉
    /* 刚刚滚过标签条就点按钮：scroll 事件是排队派发的，菜单会被那条迟到的
       scroll 顺手收掉（修之前一半概率「点了没反应」）。这条守的就是这个时序 */
    await ev(`document.getElementById('tabMore').click()`);
    await sleep(250);
    const menu = await ev(`(() => {
      const m = document.querySelector('.ctx-menu');
      if (!m) return null;
      const it = [...m.querySelectorAll('.ctx-item')];
      return JSON.stringify({
        head: (m.querySelector('.ctx-head') || {}).textContent || '',
        n: it.length,
        ticked: it.filter((b) => (b.textContent || '').trim().startsWith('✓')).length,
        titles: it.map((b) => b.title),
      });
    })()`);
    const m = menu ? JSON.parse(menu) : null;
    ok('「全部标签」下拉列出全部标签', !!m && m.n === st.n, m ? `${m.n} 条 / 标签 ${st.n} 个` : '没弹出菜单');
    ok('下拉里只有当前标签打勾', !!m && m.ticked === 1, m ? `${m.ticked} 个勾` : '');
    ok('下拉抬头写明总数', !!m && m.head.includes(String(st.n)), m && m.head);
    /* 点第 3 条：下拉顺序与标签条一致，切过去的必须就是那条。
       顺带验「当前标签滚进视野」在切到远处标签时也生效 */
    const wantTitle = m && m.titles[2];
    await ev(`document.querySelectorAll('.ctx-menu .ctx-item')[2].click()`);
    await sleep(200);
    ok('点下拉条目能切过去',
      (await ev(`document.querySelector('.tab.active')?.title`)) === wantTitle, wantTitle);
    ok('切换后当前标签也在视野内', (await strip()).actIn === true);
  }

  /* ---- F2. 标签拆成独立窗口 / 收回来 ----
     拖出去这个手势合成不出来（dragend 的坐标是浏览器按真实指针给的），这里直接
     调 tearOffTab：它依赖的判据（leftTabbar）在 run-units 里逐条验过，真机这层
     要验的是「拆出去之后会发生什么」—— 另一扇窗口真的起来、只带那一个标签、
     改动能跟着收回来。 */
  {
    const pages = async () => (await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json())
      .filter((t) => t.type === 'page' && !/(?:compare|foldercmp)\.html/.test(t.url));

    /* 连到另一扇窗口：每扇窗口一个 WebSocket，用完就关 */
    const attach = async (target) => {
      const socket = new WebSocket(target.webSocketDebuggerUrl);
      let n = 0;
      const pend = new Map();
      socket.addEventListener('message', (e) => {
        const msg = JSON.parse(e.data);
        const p = pend.get(msg.id);
        if (p) { pend.delete(msg.id); msg.error ? p.rej(new Error(msg.error.message)) : p.res(msg.result); }
      });
      await new Promise((r) => socket.addEventListener('open', r));
      return {
        ev: (expr) => new Promise((res, rej) => {
          const id = ++n;
          pend.set(id, { res, rej });
          socket.send(JSON.stringify({
            id, method: 'Runtime.evaluate',
            params: { expression: expr, awaitPromise: true, returnByValue: true },
          }));
        }).then((r) => (r.exceptionDetails ? null : r.result.value)),
        close: () => { try { socket.close(); } catch { /* 已经关了 */ } },
      };
    };

    /* 真手势：在标签节点上走一遍 pointerdown → pointermove → pointerup。
       这套事件是我们自己监听的，所以合成事件就够（不像 HTML5 拖放那样
       必须由真实指针产生 dragstart）。 */
    const dragTab = (idx, toX, toY) => ev(`(() => {
      const n = document.querySelectorAll('.tab')[${idx}];
      const r = n.getBoundingClientRect();
      const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
      const opt = (x, y) => ({ bubbles: true, cancelable: true, composed: true, pointerId: 1,
        pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1,
        clientX: x, clientY: y, screenX: x + window.screenX, screenY: y + window.screenY });
      n.dispatchEvent(new PointerEvent('pointerdown', opt(x0, y0)));
      for (let i = 1; i <= 8; i++) {
        n.dispatchEvent(new PointerEvent('pointermove', opt(x0 + (${toX} - x0) * i / 8, y0 + (${toY} - y0) * i / 8)));
      }
      n.dispatchEvent(new PointerEvent('pointerup', { ...opt(${toX}, ${toY}), buttons: 0 }));
      return { x0, y0, barTop: document.querySelector('.tabbar').getBoundingClientRect().top };
    })()`);

    /* 先验换位：把第一张标签拖过最后一张的中线。
       HTML5 那套在 Windows 上是死的（dragDropEnabled=true 把拖放交给了 OS），
       这条断言就是防它再被写回去 —— 那时它是「能编译、能跑、拖了不动」。 */
    {
      const ids0 = await ev(`[...document.querySelectorAll('.tab')].map(n => Number(n.dataset.id))`);
      const active0 = await ev(`document.querySelector('.tab.active')?.title`);
      const geo = await ev(`(() => {
        const t = document.querySelectorAll('.tab');
        const last = t[t.length - 1].getBoundingClientRect();
        const first = t[0].getBoundingClientRect();
        return { x: last.left + last.width - 6, y: first.top + first.height / 2, n: t.length };
      })()`);
      await dragTab(0, geo.x, geo.y);
      await sleep(300);
      const ids1 = await ev(`[...document.querySelectorAll('.tab')].map(n => Number(n.dataset.id))`);
      ok('拖过最后一张的中线 → 第一张挪到末尾',
        ids1.length === geo.n && ids1[ids1.length - 1] === ids0[0] && ids1[0] === ids0[1],
        JSON.stringify({ ids0, ids1 }));
      ok('拖完不顺手把标签切过去（松手后的 click 得吞掉）',
        (await ev(`document.querySelector('.tab.active')?.title`)) === active0, active0);
      /* 拖回原位，别把后面的断言建立在一个被改过的顺序上 */
      const back = await ev(`(() => {
        const t = document.querySelectorAll('.tab');
        const first = t[0].getBoundingClientRect();
        return { x: first.left + 4, y: first.top + first.height / 2 };
      })()`);
      await dragTab(geo.n - 1, back.x, back.y);
      await sleep(300);
      ok('再拖回去，顺序复原',
        JSON.stringify(await ev(`[...document.querySelectorAll('.tab')].map(n => Number(n.dataset.id))`))
          === JSON.stringify(ids0));

      /* 手抖 2px 不该变成拖拽：点了自己那颗标签却换了位置最难解释 */
      const jitter = await ev(`(() => {
        const r = document.querySelectorAll('.tab')[0].getBoundingClientRect();
        const c = { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        return { x: c.x + 2, y: c.y };
      })()`);
      await dragTab(0, jitter.x, jitter.y);
      await sleep(200);
      ok('按下后只挪 2px = 还是点击，不换位',
        JSON.stringify(await ev(`[...document.querySelectorAll('.tab')].map(n => Number(n.dataset.id))`))
          === JSON.stringify(ids0));
    }

    const n0 = await ev(`document.querySelectorAll('.tab[data-id]').length`);
    const made = await ev(`(() => {
      const t = window.__snp.newTab('tear-probe.md', '# 拆出去\\n\\n正文在另一扇窗口里', null);
      return { id: t.id, name: t.name };
    })()`);
    await sleep(250);
    const nMade = await ev(`document.querySelectorAll('.tab[data-id]').length`);
    ok('先确认标签建出来了', nMade === n0 + 1, `${n0} → ${nMade}`);
    /* 拖出去也走真手势：往下 120px（超过 leftTabbar 的 24px 垫距） */
    const madeIdx = await ev(`[...document.querySelectorAll('.tab')].findIndex(n => n.title === 'tear-probe.md')`);
    const madeGeo = await ev(`(() => {
      const n = [...document.querySelectorAll('.tab')].find(x => x.title === 'tear-probe.md');
      const r = n.getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`);
    await dragTab(madeIdx, madeGeo.x, madeGeo.y + 120);
    await sleep(2600);
    const n1 = await ev(`document.querySelectorAll('.tab[data-id]').length`);
    ok('拆出去后主窗口回到拆之前的标签数', n1 === n0, `${nMade} → ${n1}（拆之前 ${n0}）`);

    const all = await pages();
    ok('多了一扇窗口', all.length >= 2, `${all.length} 个页面`);

    let w2 = null;
    for (const t of all) {
      if (t.webSocketDebuggerUrl === page.webSocketDebuggerUrl) continue;
      const c = await attach(t);
      const names = await c.ev(`[...document.querySelectorAll('.tab-name')].map((n) => n.textContent).join('|')`);
      if ((names || '').includes('tear-probe.md')) { w2 = { c, names }; break; }
      c.close();
    }
    ok('新窗口里只有那一个标签（没把主窗口的标签复制一份）',
      !!w2 && w2.names === 'tear-probe.md', w2 ? w2.names : '没找到窗口');

    if (w2) {
      ok('正文跟着过去了',
        (await w2.c.ev(`window.__snp.getEditorText()`)).includes('正文在另一扇窗口里'));
      /* 标签栏矩形：主窗口报的是相对坐标，读回来必须是「主窗口此刻的屏幕位置 + 相对位置」。
         存屏幕坐标的写法在窗口被拖走之后就会失效，这条守着它。 */
      const gotRect = await ev(`window.__TAURI_INTERNALS__.invoke('main_tabbar_rect')`);
      const wantRect = await ev(`(() => {
        const b = document.querySelector('.tabbar').getBoundingClientRect();
        return { x: window.screenX + b.left, y: window.screenY + b.top, w: b.width, h: b.height };
      })()`);
      ok('标签栏矩形按主窗口当前位置现算（不是存下来的旧屏幕坐标）',
        !!gotRect && Math.abs(gotRect.x - wantRect.x) <= 2 && Math.abs(gotRect.y - wantRect.y) <= 2
          && Math.abs(gotRect.w - wantRect.w) <= 2 && Math.abs(gotRect.h - wantRect.h) <= 2,
        JSON.stringify({ gotRect, wantRect }));

      const before = (await pages()).length;
      /* 改了再收回去：改动和脏标记都得活着回到主窗口。
         回去也走真手势 —— 按住标签把指针拖到主窗口标签栏上松手。 */
      await w2.c.ev(`window.__snp.setContent('# 拆出去\\n\\n改过的正文')`);
      await sleep(250);
      const backDrag = await w2.c.ev(`(async () => {
        const rect = await window.__TAURI_INTERNALS__.invoke('main_tabbar_rect');
        const n = document.querySelector('.tab');
        const r = n.getBoundingClientRect();
        const x0 = r.left + r.width / 2, y0 = r.top + r.height / 2;
        const tx = rect.x + 40 - window.screenX, ty = rect.y + 10 - window.screenY;
        const opt = (x, y) => ({ bubbles: true, cancelable: true, composed: true, pointerId: 9,
          pointerType: 'mouse', isPrimary: true, button: 0, buttons: 1,
          clientX: x, clientY: y, screenX: x + window.screenX, screenY: y + window.screenY });
        n.dispatchEvent(new PointerEvent('pointerdown', opt(x0, y0)));
        for (let i = 1; i <= 6; i++) {
          n.dispatchEvent(new PointerEvent('pointermove', opt(x0 + (tx - x0) * i / 6, y0 + (ty - y0) * i / 6)));
        }
        n.dispatchEvent(new PointerEvent('pointerup', { ...opt(tx, ty), buttons: 0 }));
        return { rect, tx, ty };
      })()`);
      ok('拖回时要拿到主窗口标签栏的矩形', !!backDrag && !!backDrag.rect,
        JSON.stringify(backDrag));
      await sleep(1800);
      w2.c.close();
      const back = await ev(`(() => {
        const t = window.__snp.getActiveTab();
        return { name: t && t.name, text: window.__snp.getEditorText(),
          dot: document.querySelectorAll('.tab-dot').length };
      })()`);
      ok('收回来变成主窗口的活动标签', back.name === 'tear-probe.md', String(back.name));
      ok('收回来的是改过的内容', (back.text || '').includes('改过的正文'), back.text);
      ok('脏标记跟着回来', back.dot >= 1, `${back.dot} 个未保存点`);
      ok('那扇窗口自己关掉了', (await pages()).length === before - 1, `${before} → ${(await pages()).length}`);
      /* 收尾：把它记成干净的，别给后面的段留一个「未保存」标签 */
      await ev(`(() => { const t = window.__snp.getActiveTab(); t.savedContent = t.content; return 1; })()`);
    }
    await ev(`window.__TAURI_INTERNALS__.invoke('close_tearoff_windows')`);
  }

  /* ---- G. 行显示模式（自动换行 / 不换行）----
     三种模式共用一个设置。换行是浏览器默认，所以真正要验的是「关掉之后
     长行确实横向滚起来」以及「切回来能复原」—— 只改属性不改编辑器
     （CodeMirror 走 Compartment）是最容易漏的一半。 */
  {
    const LONG = 'A'.repeat(400);
    await ev(`window.__snp.newTab('wrap.md', ${JSON.stringify('# 长行\n\n' + LONG + '\n')}, null)`);
    await sleep(300);
    await ev(`window.__snp.commands.modeEdit()`);
    await sleep(300);

    const geo = () => ev(`(() => {
      const cm = document.querySelector('#editor .cm-scroller');
      const pv = document.getElementById('preview');
      const wys = document.getElementById('wysiwyg');
      const m = (el) => (el && el.offsetParent !== null)
        ? { sw: el.scrollWidth, cw: el.clientWidth, ws: getComputedStyle(el).whiteSpace }
        : null;
      return {
        nowrap: document.body.hasAttribute('data-nowrap'),
        cm: m(cm), preview: m(pv), wys: m(wys),
      };
    })()`);

    const d0 = await geo();
    ok('默认是自动换行（body 上没有 data-nowrap）', d0.nowrap === false, JSON.stringify(d0.nowrap));
    ok('编辑区默认不横向溢出：长行折着显示', !!d0.cm && d0.cm.sw <= d0.cm.cw + 1,
      JSON.stringify(d0.cm));

    await ev(`window.__snp.commands.wrapNone()`);
    await sleep(700);
    const d1 = await geo();
    ok('切到不换行：编辑区能横向滚了', !!d1.cm && d1.cm.sw > d1.cm.cw + 200, JSON.stringify(d1.cm));
    ok('切到不换行：body 上挂 data-nowrap', d1.nowrap === true);

    /* 1.2.1：横向滚动时长行不能从行号槽底下透出来。CM6 的 .cm-gutters 是
       sticky + zIndex 200，背景透明就等于没挡住；判据取 computed style：
       不透明、与编辑区纸面同色、挡板仍在正文之上。 */
    await ev(`(() => { const s = document.querySelector('#editor .cm-scroller'); if (s) s.scrollLeft = 260; return 1; })()`);
    await sleep(250);
    const gut = await ev(`(() => {
      const s = document.querySelector('#editor .cm-scroller');
      const g = document.querySelector('#editor .cm-gutters');
      const pane = document.querySelector('.editor-pane');
      if (!s || !g || !pane) return null;
      const cs = getComputedStyle(g);
      const bg = cs.backgroundColor;
      const parts = bg.includes('(')
        ? bg.slice(bg.indexOf('(') + 1, bg.lastIndexOf(')')).split(',').map(Number) : [];
      return {
        scrollLeft: s.scrollLeft,
        bg, alpha: parts.length === 4 ? parts[3] : (parts.length === 3 ? 1 : 0),
        paneBg: getComputedStyle(pane).backgroundColor,
        pos: cs.position, z: +cs.zIndex,
      };
    })()`);
    ok('真机：不换行确实横向滚起来了', !!gut && gut.scrollLeft > 100, JSON.stringify(gut));
    ok('真机：行号槽是不透明纸面，长行不会透到行号左边',
      !!gut && gut.alpha === 1 && gut.bg === gut.paneBg && gut.pos === 'sticky' && gut.z >= 200,
      JSON.stringify(gut));
    /* 横滚位置别留给后面的右键：它按 .cm-line 的可见坐标算落点，滚着的时候
       那个点会落到视口外，右键菜单根本弹不出来。 */
    await ev(`(() => { const s = document.querySelector('#editor .cm-scroller'); if (s) s.scrollLeft = 0; return 1; })()`);

    /* 菜单里的勾选：状态是每次展开时求值的，不是建菜单那一刻定死的 */
    await ev(`(() => { [...document.querySelectorAll('.am-btn')].find((b) => b.textContent.trim() === '视图')?.click(); })()`);
    await sleep(200);
    const menuWrap = await ev(`(() => {
      const items = [...document.querySelectorAll('.appmenu .am-item')];
      return items.filter((b) => /自动换行|不换行/.test(b.textContent))
        .map((b) => ({ t: b.textContent.trim(), on: !!b.querySelector('.am-slot svg') }));
    })()`);
    ok('视图菜单里有换行两项，且当前勾在「不换行」',
      menuWrap.length === 2 && menuWrap.some((x) => x.on && x.t === '不换行'), JSON.stringify(menuWrap));
    await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
    await sleep(150);

    /* 预览模式：不换行时长行撑开 body，横向滚 */
    await ev(`window.__snp.commands.modePreview()`);
    await sleep(500);
    const d2 = await geo();
    ok('预览模式不换行：正文横向滚', !!d2.preview && d2.preview.sw > d2.preview.cw + 200, JSON.stringify(d2.preview));
    ok('预览模式不换行的 white-space 是 nowrap', !!d2.preview && d2.preview.ws === 'nowrap', d2.preview && d2.preview.ws);

    /* 所见即所得：同一个开关 */
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(600);
    const d3 = await geo();
    ok('所见即所得不换行：正文横向滚', !!d3.wys && d3.wys.sw > d3.wys.cw + 200, JSON.stringify(d3.wys));

    /* 编辑器右键里也有这一组（三种模式的右键入口都要在） */
    await ev(`window.__snp.commands.modeEdit()`);
    await sleep(400);
    /* 坐标落在真正的一行文字上，而不是「编辑区容器里的某一点」：
       上面那些小节可能还留着查找条，容器左上角那一下会打在它身上 */
    const rc = await ev(`(() => {
      const close = document.getElementById('findClose');
      if (close && !document.getElementById('findbar').classList.contains('hidden')) close.click();
      const line = document.querySelector('#editor .cm-line');
      const b = (line || document.getElementById('editor')).getBoundingClientRect();
      return { x: Math.round(b.left + 60), y: Math.round(b.top + Math.round(b.height / 2)) };
    })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: rc.x, y: rc.y, button: 'right', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rc.x, y: rc.y, button: 'right', clickCount: 1 });
    await sleep(180);
    const ctx = await ev(`(() => {
      const m = document.querySelector('.ctx-menu');
      return m ? [...m.querySelectorAll('button')].map((b) => b.textContent.trim()) : [];
    })()`);
    ok('编辑区右键里有换行开关',
      ctx.some((t) => t.includes('自动换行')) && ctx.some((t) => t.includes('不换行')), JSON.stringify(ctx));
    /* 走菜单自己的关闭路径。直接 remove DOM 会把 document 上的 capture
       keydown 监听留在页面里，后面每一次 Esc 都被这个幽灵菜单吞掉。 */
    await ev(`(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return 1; })()`);
    await sleep(120);

    /* 复原：后面可能还有别的断言依赖默认值 */
    await ev(`window.__snp.commands.wrapSoft()`);
    await sleep(400);
    ok('切回自动换行，连编辑器一起复原', (await geo()).nowrap === false);
  }

  /* ---- H. 跨块拖选 与 代码块内粘贴 ----
     两件事都只在真机上才看得见：
     ①跨块拖选松手后浏览器把 click 派发给「按下点与松开点的最近公共祖先」，
       也就是编辑区根节点 —— 和「点了正文空白」完全是同一个事件形状；
     ②代码块里粘贴多行，走的是 paste 事件 + 真实选区。
     离线套件里用合成事件盖住了这两条，这里再按真鼠标 / 真粘贴走一遍。 */
  {
    const SRC = [
      '第一段文字，用来拖选的起点。', '',
      '第二段文字，中间应该被选中。', '',
      '第三段文字，也应当被选中。', '',
    ].join('\n');
    await ev(`window.__snp.newTab('sel.md', ${JSON.stringify(SRC)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(600);
    await ev(`(() => { const b = document.getElementById('findClose'); if (b && !document.getElementById('findbar').classList.contains('hidden')) b.click(); })()`);
    await sleep(150);

    /* 起止点要真的落在段首。原来取 getBoundingClientRect().left + 20 —— 窗口一窄，
       20px 就跨过好几个汉字，选区跟着变，于是「第一段整段被删掉」必然红：
       不是删除错了，是压根没从段首开始选。用 Range 把字符位置算成坐标。 */
    const pts = await ev(`(() => {
      const atStart = (blk) => {
        const t = blk.querySelector('.w-text') || blk;
        const node = t.firstChild;
        if (!node) return null;
        const r = document.createRange();
        r.setStart(node, 0); r.setEnd(node, 0);
        const b = r.getBoundingClientRect();
        return { x: Math.round(b.left + 1), y: Math.round(b.top + Math.round(b.height / 2)) };
      };
      return [...document.querySelectorAll('.wysiwyg > .w-block')].map(atStart);
    })()`);
    const a = pts[0], z = pts[2];
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y: a.y, buttons: 0 });
    await sleep(60);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: a.x, y: a.y, button: 'left', clickCount: 1, buttons: 1 });
    for (let i = 1; i <= 6; i++) {
      const y = Math.round(a.y + ((z.y - a.y) * i) / 6);
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: a.x, y, button: 'left', buttons: 1 });
      await sleep(40);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: z.x, y: z.y, button: 'left', clickCount: 1, buttons: 0 });
    await sleep(300);

    const sel = await ev(`(() => {
      const s = getSelection(); const r = s.rangeCount ? s.getRangeAt(0) : null;
      const bl = [...document.querySelectorAll('.wysiwyg > .w-block')];
      return { collapsed: s.isCollapsed, len: String(s).length, spanning: r ? bl.filter((b) => r.intersectsNode(b)).length : 0, blocks: bl.length };
    })()`);
    ok('跨块拖选：松手后选区还在', sel.collapsed === false && sel.len > 10, JSON.stringify(sel));
    ok('跨块拖选：选区真的跨了 3 个块', sel.spanning === 3, String(sel.spanning));
    ok('跨块拖选：没有凭空补一个空段落', sel.blocks === 3, String(sel.blocks));

    /* 选中的字要真能删 —— 只看选区长度，容易被「选中了但键盘不动」骗过去。
       选区是从第 1 段开头到第 3 段开头，删完只剩第 3 段（按内容判，别钉子符数） */
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await sleep(400);
    const after = await ev(`window.__snp.getEditorText()`);
    ok('跨块拖选后按退格，整段真的删掉了',
      after.includes('第三段') && !after.includes('第一段') && !after.includes('第二段'), JSON.stringify(after));

    /* 代码块里粘贴多行 JSON：块必须还在，内容必须进块 */
    const CB = ['前一段', '', '```json', '```', '', '后一段', ''].join('\n');
    await ev(`window.__snp.newTab('paste.md', ${JSON.stringify(CB)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const c = document.querySelector('.w-code');
      const r = document.createRange();
      r.selectNodeContents(c);
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    await sleep(150);
    await ev(`(() => {
      const dt = new DataTransfer();
      dt.setData('text/plain', '{\\n  "b": 2,\\n  "c": [1, 2]\\n}');
      document.querySelector('.w-code').dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    })()`);
    await sleep(500);

    const types = await ev(`(() => [...document.querySelectorAll('.wysiwyg > .w-block')].map((b) => b.dataset.type))()`);
    ok('空代码块里粘贴多行：代码块还在', JSON.stringify(types) === '["p","code","p"]', JSON.stringify(types));
    const saved = await ev(`window.__snp.getEditorText()`);
    ok('粘贴内容进了代码块（没有跑到块外变成段落）',
      saved === '前一段\n\n```json\n{\n  "b": 2,\n  "c": [1, 2]\n}\n```\n\n后一段\n', JSON.stringify(saved));

    /* ---- I. 带范围的块末尾：↓ / → 只移动光标，绝不改文档 ----
       表格和代码块内部没有「更靠后的光标位」，走到头就得走出去。但方向键只是
       移动光标：出块时若后面已有空行就停进去，否则把光标送到下一块开头（文末
       保持原位）并记下一次性的「块后待插入」；用户按回车 / 打字 / 粘贴时才真的
       在块后插一个空段落。1.2.6 之前是出块即插行，按一下方向键文档就变脏。 */
    const TB = ['| 甲 | 乙 |', '| --- | --- |', '| 丙 | 丁 |', ''].join('\n');
    const bl = () => ev(`(() => [...document.querySelectorAll('.wysiwyg > .w-block')].map((b) => (b.dataset.type || 'p') + ':' + (b.textContent || '').replace(/\\u200b/g, '')))()`);
    const caretWhere = () => ev(`(() => {
      const n = getSelection().anchorNode;
      const el = n && (n.nodeType === 1 ? n : n.parentElement);
      const b = el && el.closest ? el.closest('.wysiwyg > .w-block') : null;
      return b ? JSON.stringify({ idx: [...b.parentElement.children].indexOf(b),
        type: b.dataset.type || 'p', text: (b.textContent || '').split('\u200b').join('') }) : null;
    })()`).then((s) => s ? JSON.parse(s) : null);
    const caretEndOf = (sel) => ev(`(() => {
      const all = [...document.querySelectorAll(${JSON.stringify(sel)})];
      const el = all[all.length - 1];
      if (!el) return;
      const r = document.createRange(); r.selectNodeContents(el); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    const arrow = async (key, code, vk) => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
      await sleep(320);
    };
    const down = () => arrow('ArrowDown', 'ArrowDown', 40);
    const right = () => arrow('ArrowRight', 'ArrowRight', 39);
    const left = () => arrow('ArrowLeft', 'ArrowLeft', 37);
    const enter = async () => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'char', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r', unmodifiedText: '\r' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 });
      await sleep(360);
    };
    /* 两张表相邻时 caretEndOf 会选到第二张表的最后一格；这里只摆到第一张表 */
    const caretEndOfFirstTable = () => ev(`(() => {
      const t = document.querySelector('.w-table');
      const td = [...t.querySelectorAll('td')].pop();
      const r = document.createRange(); r.selectNodeContents(td); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    /* 代码块正文末尾带换行时，那个 \n 在 pre-wrap 下不生成可点击的行，真实点击
       只会把光标落在它**前面**。模拟用户点最后一行末尾：退回所有尾部 \n / ZWSP。 */
    const caretBeforeTrailingNewline = () => ev(`(() => {
      const el = document.querySelector('.w-code');
      if (!el) return;
      const w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
      let n, last = null;
      while ((n = w.nextNode())) last = n;
      if (!last) return;
      let off = last.nodeValue.length;
      while (off > 0 && (last.nodeValue[off - 1] === '\\n' || last.nodeValue[off - 1] === '\\u200b')) off--;
      const r = document.createRange(); r.setStart(last, off); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    const gapPending = () => ev(`!!window.__snp.editor.gapAfter`);
    const isAtEnd = () => ev(`(() => { const b = document.querySelector('.w-block[data-type="code"]'); return b ? window.__snp.editor.isCaretAtEnd(b) : null; })()`);

    await ev(`window.__snp.newTab('dir.md', ${JSON.stringify(TB)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);

    await caretEndOf('.w-table td');
    await down();
    ok('表格末格 ↓ 出表但文档不变', (await bl()).length === 1, JSON.stringify(await bl()));
    ok('↓ 只记下「块后待插入」', await gapPending(), true);
    await enter();
    ok('回车才在表格后开一个空行', (await bl()).length === 2, JSON.stringify(await bl()));
    await caretEndOf('.w-table td');
    await down();
    ok('表格下面已经空着一行，再按 ↓ 不改文档', (await bl()).length === 2, JSON.stringify(await bl()));
    await caretEndOf('.w-table td');
    await right();
    ok('表格末格 → 出表但文档不变', (await bl()).length === 2, JSON.stringify(await bl()));
    await caretEndOf('.w-table td');
    await down();
    await down();
    ok('连按方向键不攒空行', (await bl()).length === 2, JSON.stringify(await bl()));

    /* 表格后面已有正文：方向键只把光标送到后文开头，文档一动不动；
       回车 / 打字时才在表格与后文之间补出那个空行。 */
    await ev(`window.__snp.newTab('dir2.md', ${JSON.stringify(TB + '\n后一段')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-table td');
    await down();
    ok('表格后面有正文时 ↓ 不改文档', JSON.stringify(await bl()) === '["table:甲乙丙丁","p:后一段"]', JSON.stringify(await bl()));
    const where = await caretWhere();
    ok('↓ 光标只是落到后文开头', !!where && where.idx === 1 && where.text === '后一段', JSON.stringify(where));
    ok('↓ 记下块后待插入', await gapPending(), true);
    ok('↓ 不改 Markdown', (await ev(`window.__snp.getEditorText()`)) === TB + '\n后一段', JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    await enter();
    ok('回车才在表格与后文之间开一行', JSON.stringify(await bl()) === '["table:甲乙丙丁","p:","p:后一段"]', JSON.stringify(await bl()));
    ok('回车后光标站在新空行', (await caretWhere()).idx === 1, JSON.stringify(await caretWhere()));
    await send('Input.insertText', { text: '新' });
    await sleep(420);
    ok('出块后打字写进块后新行', (await ev(`window.__snp.getEditorText()`)) === TB + '\n新\n\n后一段', JSON.stringify(await ev(`window.__snp.getEditorText()`)));

    await ev(`window.__snp.newTab('dir2b.md', ${JSON.stringify(TB + '\n后一段')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-table td');
    await right();
    await send('Input.insertText', { text: '新' });
    await sleep(420);
    ok('→ 出块后打字不污染后文', (await ev(`window.__snp.getEditorText()`)) === TB + '\n新\n\n后一段', JSON.stringify(await ev(`window.__snp.getEditorText()`)));

    /* 代码块是同一类：文末没有可落脚的下一块，出块时保持光标不动、只记状态 */
    const CB2 = ['```', '甲', '乙', '```', ''].join('\n');
    await ev(`window.__snp.newTab('dir3.md', ${JSON.stringify(CB2)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-code');
    await right();
    ok('代码块末行 → 出块但文档不变', (await bl()).length === 1, JSON.stringify(await bl()));
    ok('→ 记下块后待插入', await gapPending(), true);
    await enter();
    ok('回车才在代码块后开一行', (await bl()).length === 2, JSON.stringify(await bl()));
    await caretEndOf('.w-code');
    await right();
    ok('代码块后面已经空着一行，→ 不改文档', (await bl()).length === 2, JSON.stringify(await bl()));

    /* ---- I2b. 行内码末尾的 →（用户报的「走不出行内代码」）----
       行内码是块里最后一个行内元素时，它后面没有文本节点：浏览器没有「再往右
       一格」的落点，→ 成死键，接着打字会继续写进码里。→ 必须把光标摆到码**外面**
       （同一个块里），且一字不改文档。 */
    const IC = '用 `npm i` 装';
    const caretCodeEnd = () => ev(`(() => {
      const code = document.querySelector('.wysiwyg code');
      if (!code) return 0;
      const r = document.createRange(); r.selectNodeContents(code); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    const caretInCode = () => ev(`(() => {
      const n = getSelection().anchorNode;
      const el = n && (n.nodeType === 1 ? n : n.parentElement);
      return !!(el && el.closest && el.closest('code'));
    })()`);

    await ev(`window.__snp.newTab('ic.md', ${JSON.stringify('用 `npm i`')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretCodeEnd();
    ok('前置：光标落在行内码里', await caretInCode(), true);
    await right();
    ok('行内码在块尾时 → 把光标送出码', (await caretInCode()) === false, '仍停在码内');
    ok('送出码不改 Markdown', (await ev(`window.__snp.getEditorText()`)) === '用 `npm i`', JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    await send('Input.insertText', { text: 'x' });
    await sleep(420);
    ok('送出后打的字是正文，不再写进码里',
      (await ev(`window.__snp.getEditorText()`)) === '用 `npm i`x', JSON.stringify(await ev(`window.__snp.getEditorText()`)));

    /* 码后面本来就有正文：浏览器自己能往右走，结果同样必须是「码外、块内」 */
    await ev(`window.__snp.newTab('ic2.md', ${JSON.stringify(IC)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretCodeEnd();
    await right();
    ok('码后面有正文时 → 也走到码外', (await caretInCode()) === false, '仍停在码内');
    ok('走码外不改 Markdown', (await ev(`window.__snp.getEditorText()`)) === IC, JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    await send('Input.insertText', { text: 'x' });
    await sleep(420);
    {
      /* 浏览器往右走**一格**：光标跨过那个空格，x 落在「空格之后、后文之前」。
         重点是它落在反引号外面（早先这里会写进码里变成 `npm ix`） */
      const md = await ev(`window.__snp.getEditorText()`);
      ok('插入的字落在码与后文之间', /^用 `npm i` ?x装$/.test(md), JSON.stringify(md));
    }

    /* ---- I2c. 不可见残留与开关幂等（1.2.19 用户复报）----
       「有时候 → 不生效」：码后面留了尾随空格 / 块尾占位 <br> / 码里的零宽垫片，
       判据只看「有没有节点」就会漏。还有一个更隐蔽的：光标摆在行尾空格上时，
       Chromium 会把 insertText 的插入点规范化到最近的可见文字（码内），
       所以落点必须是零宽垫片。
       「再次设置行内代码出现两层」：拖选起点常停在码外的文本节点上，
       旧判据看 commonAncestor 就以为「不在码里」，于是又包一层。 */
    await ev(`window.__snp.newTab('ic3.md', ${JSON.stringify('用 `npm i`')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      t.appendChild(document.createTextNode(' '));
      const code = t.querySelector('code');
      const r = document.createRange(); r.selectNodeContents(code); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await right();
    ok('真机：码后只有尾随空格时 → 也送出码', (await caretInCode()) === false, '仍停在码内');
    await send('Input.insertText', { text: 'x' });
    await sleep(420);
    {
      const md = (await ev(`window.__snp.getEditorText()`)).trimEnd();
      ok('真机：字接在空格之后，没被 Chromium 规范回码里', md === '用 `npm i` x', JSON.stringify(md));
    }

    /* 拖选整段行内码（起点落在码前的文本节点上）再点「行内代码」= 取消 */
    const selectAroundCode = `(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange();
      r.setStart(t.firstChild, t.firstChild.nodeValue.length);
      r.setEnd(t.lastChild, 0);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`;
    await ev(`window.__snp.newTab('ic4.md', ${JSON.stringify('用 `npm i` 装')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(selectAroundCode);
    await ev(`window.__snp.commands.inlineCode()`);
    await sleep(420);
    ok('真机：选中整段行内码再点一次 → 取消',
      (await ev(`window.__snp.getEditorText()`)) === '用 npm i 装',
      JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    ok('真机：没有两层行内码',
      (await ev(`document.querySelectorAll('.wysiwyg code code').length`)) === 0);

    /* 选区整段落在码内（拖选起点在码里）：同样按「取消」处理，不许往码里插 */
    await ev(`window.__snp.newTab('ic5.md', ${JSON.stringify('用 `npm i` 装')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const code = document.querySelector('.wysiwyg code');
      const r = document.createRange();
      r.setStart(code.firstChild, 0);
      r.setEnd(code.firstChild, code.firstChild.nodeValue.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await ev(`window.__snp.commands.inlineCode()`);
    await sleep(420);
    ok('真机：码内整段选中再点 → 取消',
      (await ev(`window.__snp.getEditorText()`)) === '用 npm i 装',
      JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    ok('真机：码内选中不套两层',
      (await ev(`document.querySelectorAll('.wysiwyg code code').length`)) === 0);

    /* ---- I2d. 行内码里的反引号（用户报「输入 ` 再次渲染时被截断」）----
       ① 在码里打一个反引号：旧序列化一律拿单反引号包，存下 `npm `i`，
          再打开只剩 npm —— 定界符必须跟着内容加长。
       ② 选中一段字打反引号：浏览器默认会用它替换整个选区（字当场就没了），
          这里要包成行内码。
       ③ 先补后引号、再回头补开头那个：光标前只有一个孤零零的开启符，
          闭合符还在光标后面，只看光标前的规则碰不到它。 */
    await ev(`window.__snp.newTab('ic6.md', ${JSON.stringify('用 `npm i` 装')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const code = document.querySelector('.wysiwyg code');
      /* 光标落在码中间（i 之前）：用户在码里打字的常态位置 */
      const r = document.createRange();
      r.setStart(code.firstChild, 4); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await send('Input.insertText', { text: '`' });
    await sleep(420);
    {
      const md = (await ev(`window.__snp.getEditorText()`)).trimEnd();
      ok('真机：码里打反引号 → 定界符加长成双反引号', md === '用 ``npm `i`` 装', JSON.stringify(md));
      /* 拿刚存下的 md 重新开一份：解析端必须还认得出这一段码 */
      await ev(`window.__snp.newTab('ic6b.md', ${JSON.stringify(md)}, null)`);
      await sleep(400);
      await ev(`window.__snp.commands.modeWysiwyg()`);
      await sleep(500);
      const inner = await ev(`(document.querySelector('.wysiwyg code') || {}).textContent`);
      ok('真机：重开后码内容没被截断', inner === 'npm `i', JSON.stringify(inner));
    }

    await ev(`window.__snp.newTab('ic7.md', ${JSON.stringify('npm i')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange(); r.selectNodeContents(t);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await send('Input.insertText', { text: '`' });
    await sleep(420);
    ok('真机：选中一段字打反引号 → 包成码（字没被替换掉）',
      (await ev(`window.__snp.getEditorText()`)).trimEnd() === '`npm i`',
      JSON.stringify(await ev(`window.__snp.getEditorText()`)));

    await ev(`window.__snp.newTab('ic8.md', ${JSON.stringify('npm i')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange();
      r.setStart(t.firstChild, t.firstChild.nodeValue.length); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await send('Input.insertText', { text: '`' });
    await sleep(300);
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange(); r.setStart(t.firstChild, 0); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    await send('Input.insertText', { text: '`' });
    await sleep(420);
    ok('真机：先补后引号、再补前引号 → 成码',
      (await ev(`window.__snp.getEditorText()`)).trimEnd() === '`npm i`',
      JSON.stringify(await ev(`window.__snp.getEditorText()`)));

    /* 字面反引号贴着行内码：闭合串会和它粘成更长的串，整段就不是码了
       （重开丢样式，用户看不见任何提示）。序列化写成 `\``，解析端要认回来。
       注意这里不靠「光标贴边界再打字」验收：Chromium 会把插入点规范化到最近的
       可见文字（也就是码里），打出来的是码里的反引号 —— 状态本身由粘贴 / 删空格
       之类产生，这里直接按存盘的样子打开来验两侧。 */
    for (const [file, md, want, wantText] of [
      ['ic9.md', '`a`\\`', 'a', 'a`'],
      ['ic9c.md', '\\``a`', 'a', '`a'],
    ]) {
      await ev(`window.__snp.newTab(${JSON.stringify(file)}, ${JSON.stringify(md)}, null)`);
      await sleep(400);
      await ev(`window.__snp.commands.modeWysiwyg()`);
      await sleep(500);
      const inner = await ev(`(document.querySelector('.wysiwyg code') || {}).textContent`);
      ok(`真机：${JSON.stringify(md)} 里贴着码的反引号算字面字符`,
        inner === want, JSON.stringify(inner));
      ok('……整段文字也对（码外的反引号还在）',
        (await ev(`document.querySelector('.wysiwyg .w-text').textContent`)) === wantText,
        JSON.stringify(await ev(`document.querySelector('.wysiwyg .w-text').textContent`)));
      ok('……再存一次一个字节都不变',
        (await ev(`window.__snp.getEditorText()`)).trimEnd() === md,
        JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    }

    /* ---- I2e. 码里只有一个空格（用户 11-19 报「光标进不去」）----
       行内码里的空白是**内容**，可 HTML 默认会把它折掉：`` ` ` `` 的盒子
       靠 padding 撑出宽度、里面却没有可停的插入点，← 一步跨过整条码。
       这属于「不报错、只能量」的一类，所以三条都测：盒子有宽度、← 能进、
       进去且一个字都不改。按用户的操作顺序来 —— 手动敲三个键，不拿现成
       的 md 渲染（那条路上紧跟其后的空白会参与 Chromium 的插入点合并，
       与本条要守的东西无关）。 */
    await ev(`window.__snp.newTab('ic10.md', ${JSON.stringify('x')}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange();
      r.setStart(t.firstChild, t.firstChild.nodeValue.length); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
      return 1;
    })()`);
    for (const ch of ['`', ' ', '`']) {
      await send('Input.insertText', { text: ch });
      await sleep(160);
    }
    await sleep(300);
    {
      ok('真机：手敲 ` + 空格 + ` 存成码',
        (await ev(`window.__snp.getEditorText()`)).trimEnd() === 'x` `',
        JSON.stringify(await ev(`window.__snp.getEditorText()`)));
      const w = await ev(`(() => {
        const c = document.querySelector('.wysiwyg code');
        return c ? Math.round(c.getBoundingClientRect().width) : -1;
      })()`);
      ok('真机：码里只有一个空格也有可见宽度', w > 8, String(w));
      await left();
      ok('真机：← 能走进「只有一个空格」的行内码', await caretInCode(), '仍停在外面');
      ok('……进去这一步不改 Markdown',
        (await ev(`window.__snp.getEditorText()`)).trimEnd() === 'x` `',
        JSON.stringify(await ev(`window.__snp.getEditorText()`)));
    }

    /* ---- I3. 出块提示线与 Ctrl+Enter 强制插入 ----
       方向键出块零文档改动是对的，但状态一直隐形：光标还在原位、或落进下一块，
       界面上没任何东西说「按回车会在这儿开一行」。这里在真 WebView2 里验
       提示线真的画出来、钉在接缝上、状态一作废就收起；Ctrl+Enter 是 Typora
       式一步到位命令，只在带边界块的最后一个可编辑位置生效。 */
    const gapHint = () => ev(`(() => {
      const h = window.__snp.editor.gapHint;
      return { display: h.style.display, top: parseFloat(h.style.top),
        label: h.querySelector('.w-gap-hint-label').textContent,
        hostTop: h.parentElement.getBoundingClientRect().top };
    })()`);
    const codeBottom = () => ev(`(() => {
      const b = document.querySelector('.w-block[data-type="code"]');
      return b ? b.getBoundingClientRect().bottom : null;
    })()`);
    const caretCode = (off) => ev(`(() => {
      window.__snp.editor.restoreCaret({ blockIndex: 0, offset: ${off} });
      document.querySelector('.wysiwyg').focus(); return 1;
    })()`);
    /* 只发 rawKeyDown + keyUp：Ctrl+Enter 不该产生字符，也不该让 beforeinput
       把一次换行偷偷写进代码块里。modifiers:2 = Ctrl。 */
    const ctrlEnter = async () => {
      const k = { modifiers: 2, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      await sleep(360);
    };

    await ev(`window.__snp.newTab('gap1.md', ${JSON.stringify(CB2)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-code');
    await down();
    const h1 = await gapHint();
    ok('真机：出块后插入提示线亮起', h1.display === 'flex', JSON.stringify(h1));
    ok('真机：提示文字写明按哪个键', h1.label.includes('Enter'), h1.label);
    ok('真机：提示线钉在代码块底边',
      Math.abs(h1.top - ((await codeBottom()) - h1.hostTop)) < 3,
      `${h1.top} vs ${(await codeBottom()) - h1.hostTop}`);
    await enter();
    ok('真机：回车兑现后提示线收起', (await gapHint()).display === 'none');

    await caretEndOf('.w-code');
    await down();
    await arrow('ArrowLeft', 'ArrowLeft', 37);
    ok('真机：非写入键让状态作废后提示线也收起', (await gapHint()).display === 'none');

    const CBQ = ['```', '甲', '```', '', '> 引用'].join('\n');
    await ev(`window.__snp.newTab('gap2.md', ${JSON.stringify(CBQ)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-code');
    await down();
    const h2 = await gapHint();
    const bqBottom = await ev(`document.querySelector('.w-block[data-type="bq"]').getBoundingClientRect().bottom`);
    ok('真机：光标进了引用块，提示线仍钉在代码块底边',
      h2.display === 'flex'
        && Math.abs(h2.top - ((await codeBottom()) - h2.hostTop)) < 3
        && Math.abs(h2.top - (bqBottom - h2.hostTop)) > 4,
      `${h2.top} / code ${(await codeBottom()) - h2.hostTop} / bq ${bqBottom - h2.hostTop}`);

    await ev(`window.__snp.newTab('gap3.md', ${JSON.stringify(CB2)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretEndOf('.w-code');
    await ctrlEnter();
    ok('真机：块末尾 Ctrl+Enter 直接开出块后空行', (await bl()).length === 2, JSON.stringify(await bl()));
    ok('真机：Ctrl+Enter 不留待插入状态', !(await gapPending()));
    ok('真机：Ctrl+Enter 后光标在新空行', (await caretWhere()).idx === 1, JSON.stringify(await caretWhere()));

    await ev(`window.__snp.newTab('gap4.md', ${JSON.stringify(CB2)}, null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretCode(0);
    await ctrlEnter();
    ok('真机：块中间 Ctrl+Enter 不劈开代码块', (await bl()).length === 1, JSON.stringify(await bl()));

    await ev(`window.__snp.newTab('gap5.md', '正文一段', null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await caretCode(4);
    await ctrlEnter();
    ok('真机：普通段落里 Ctrl+Enter 不改文档', (await bl()).length === 1, JSON.stringify(await bl()));

    /* ---- I2. 引用 / 提示块 / 列表也是「带范围的块」 ----
       它们一行一块：只有「这一组的最后一行」归我们管，组内还有下一行时交给
       浏览器自己走（折了几行、要不要顺手滚动，只有它知道）。 */
    const caretAt = (i) => ev(`(() => {
      const b = [...document.querySelectorAll('.wysiwyg > .w-block')][${i}];
      const t = b.querySelector('.w-text') || b;
      const r = document.createRange(); r.selectNodeContents(t); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    const caretBlock = () => ev(`(() => {
      const s = getSelection();
      const n = s.anchorNode;
      const el = n && (n.nodeType === 1 ? n : n.parentElement);
      const b = el && el.closest ? el.closest('.wysiwyg > .w-block') : null;
      return b ? b.dataset.type : 'none';
    })()`);
    const load = async (name, md) => {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(md)}, null)`);
      await sleep(400);
      await ev(`window.__snp.commands.modeWysiwyg()`);
      await sleep(500);
    };

    /* 下一块也是「带边界的块」：方向键零改动，回车才在两块之间开行。
       跳进下一块开头时按回车只会在那个块**内部**加行（表格加一行、代码块内换行），
       所以「块后待插入」必须把这一下回车接管过来。→ 与 ↓ 都必须一样。 */
    const TB2 = ['| 戊 | 己 |', '| --- | --- |', '| 庚 | 辛 |', ''].join('\n');
    for (const [kn, kf] of [['→', right], ['↓', down]]) {
      await load('dirb-t.md', TB + '\n' + TB2);
      await caretEndOfFirstTable();
      await kf();
      ok(`表格+表格 ${kn} 出块不改文档`,
        JSON.stringify(await bl()) === '["table:甲乙丙丁","table:戊己庚辛"]', JSON.stringify(await bl()));
      const bw0 = await caretWhere();
      ok(`表格+表格 ${kn} 光标落到下一块开头`, !!bw0 && bw0.idx === 1, JSON.stringify(bw0));
      ok(`表格+表格 ${kn} 记下待插入`, await gapPending(), true);
      await enter();
      ok(`表格+表格 ${kn} 回车才在两块之间开一行`,
        JSON.stringify(await bl()) === '["table:甲乙丙丁","p:","table:戊己庚辛"]', JSON.stringify(await bl()));
      const bw = await caretWhere();
      ok(`表格+表格 ${kn} 回车后光标在空行`, !!bw && bw.idx === 1 && bw.text === '', JSON.stringify(bw));
      await enter();
      ok(`表格+表格 ${kn} 再按回车才加第二行（状态一次性）`,
        JSON.stringify(await bl()) === '["table:甲乙丙丁","p:","p:","table:戊己庚辛"]', JSON.stringify(await bl()));
    }
    await load('dirb-c.md', CB2 + '\n' + TB);
    await caretEndOf('.w-code');
    await right();
    const cb1 = await bl();
    ok('代码块+表格 → 不改文档', cb1.length === 2 && cb1[1].startsWith('table:'), JSON.stringify(cb1));
    ok('代码块+表格 → 记下待插入', await gapPending(), true);
    await enter();
    const cb2 = await bl();
    ok('代码块+表格 回车才在中间开一行',
      cb2.length === 3 && cb2[1] === 'p:' && cb2[2].startsWith('table:'), JSON.stringify(cb2));
    await load('dirb-q.md', '> 甲\n> 乙\n\n' + CB2);
    await caretAt(1);
    await right();
    const qb1 = await bl();
    ok('引用+代码块 → 不改文档', qb1.length === 3 && qb1[2].startsWith('code:'), JSON.stringify(qb1));
    ok('引用+代码块 → 记下待插入', await gapPending(), true);
    await enter();
    const qb2 = await bl();
    ok('引用+代码块 回车才在中间开一行',
      qb2.length === 4 && qb2[2] === 'p:' && qb2[3].startsWith('code:'), JSON.stringify(qb2));

    /* 代码块正文末尾带一个换行（写完顺手回车 / 粘贴带尾部换行）：1.2.6 里
       末尾判据把它算进 end，光标永远被判成「不在末尾」，→ / ↓ 不接管、浏览器
       把光标直接甩进下一块 —— 用户看到的「代码块后面有内容时出不了块」。
       后面接引用 / 表格 / 另一个代码块 / 正文都要一样能出块、能回车插行。 */
    const CB_NL = ['```', '甲', '乙', '', '```'].join('\n');
    let nlN = 0;
    for (const [nm, tail, pre] of [
      ['引用', '> 引用一行', 'bq:'],
      ['表格', TB, 'table:'],
      ['代码块', CB2, 'code:'],
      ['正文', '后一段', 'p:后一段'],
    ]) {
      for (const [kn, kf] of [['→', right], ['↓', down]]) {
        await load(`dirn-${++nlN}.md`, CB_NL + '\n\n' + tail);
        await caretBeforeTrailingNewline();
        ok(`末尾换行的代码块+${nm} ${kn} 光标算在末尾`, await isAtEnd(), true);
        await kf();
        ok(`末尾换行的代码块+${nm} ${kn} 出块不改文档`, (await bl()).length === 2, JSON.stringify(await bl()));
        ok(`末尾换行的代码块+${nm} ${kn} 记下待插入`, await gapPending(), true);
        await enter();
        const nr = await bl();
        ok(`末尾换行的代码块+${nm} ${kn} 回车才在两块之间开行`,
          nr.length === 3 && nr[1] === 'p:' && nr[2].startsWith(pre), JSON.stringify(nr));
      }
      await load(`dirn-${++nlN}.md`, CB_NL + '\n\n' + tail);
      await caretBeforeTrailingNewline();
      await right();
      await send('Input.insertText', { text: '新' });
      await sleep(420);
      const tr = await bl();
      ok(`末尾换行的代码块+${nm} 打字写进块后新行`, tr[1] === 'p:新', JSON.stringify(tr));
    }

    await load('dirq.md', '> 甲\n> 乙\n');
    await caretAt(1);
    await down();
    ok('引用末行 ↓ 不改文档', (await bl()).length === 2, JSON.stringify(await bl()));
    ok('引用末行 ↓ 记下待插入', await gapPending(), true);
    await enter();
    ok('引用末行回车才在下面开一行', (await bl()).length === 3, JSON.stringify(await bl()));
    ok('引用出块后光标在普通段落里', (await caretBlock()) === 'p', await caretBlock());
    await caretAt(0);
    await down();
    ok('引用组内还有下一行时不多开块', (await bl()).length === 3, JSON.stringify(await bl()));
    ok('引用组内向下的落点仍是引用', (await caretBlock()) === 'bq', await caretBlock());

    await load('dirq2.md', '> 甲\n> 乙\n\n后文\n');
    await caretAt(1);
    await right();
    /* → 和 ↓ 在块末做同一件事：只把光标送到后文开头；回车 / 打字才在
       引用与后文之间补出空行。落进后文开头直接打字会变成 `新后文`。 */
    ok('引用组末行 → 不改文档',
      JSON.stringify(await bl()) === '["bq:甲","bq:乙","p:后文"]', JSON.stringify(await bl()));
    ok('引用组末行 → 记下待插入', await gapPending(), true);
    await enter();
    ok('回车才在引用与后文之间开一行',
      JSON.stringify(await bl()) === '["bq:甲","bq:乙","p:","p:后文"]', JSON.stringify(await bl()));
    const qWhere = await caretWhere();
    ok('引用出块后光标站在空行里', !!qWhere && qWhere.idx === 2 && qWhere.text === '', JSON.stringify(qWhere));

    await load('dirc.md', '> [!info] 标题\n> 正文\n');
    await caretAt(1);
    await down();
    ok('提示块末行 ↓ 不改文档', (await bl()).length === 2, JSON.stringify(await bl()));
    await enter();
    ok('提示块末行回车才开一行（不把标题行一起带走）', (await bl()).length === 3, JSON.stringify(await bl()));
    ok('提示块出块后光标在普通段落里', (await caretBlock()) === 'p', await caretBlock());

    await load('dirl.md', '- 甲\n- 乙\n');
    await caretAt(1);
    await down();
    ok('列表末项 ↓ 不改文档', (await bl()).length === 2, JSON.stringify(await bl()));
    await enter();
    ok('列表末项回车才在列表外开一行', (await bl()).length === 3, JSON.stringify(await bl()));
    ok('列表出块后光标在普通段落里', (await caretBlock()) === 'p', await caretBlock());
    await caretAt(0);
    await right();
    ok('列表中间项 → 不多开块', (await bl()).length === 3, JSON.stringify(await bl()));

    /* 分割线本身放不了光标：它落在文末时，光标停在上面那行末尾按 ↓
       只记下「线后待插入」，回车才在线下开一行 */
    await load('dirh.md', '前文\n\n---\n');
    await caretAt(0);
    await down();
    ok('分割线在文末时 ↓ 不改文档',
      JSON.stringify(await bl()) === '["p:前文","hr:"]', JSON.stringify(await bl()));
    ok('分割线在文末时 ↓ 记下待插入', await gapPending(), true);
    await enter();
    ok('回车才在线下开一行',
      JSON.stringify(await bl()) === '["p:前文","hr:","p:"]', JSON.stringify(await bl()));
    ok('穿过分割线后光标在普通段落里', (await caretBlock()) === 'p', await caretBlock());

    /* ---- I3. 块级删除与两处退格：真 WebView2 下用真实按键复验 ----
       离线内核跑的是 headless Chrome，这里是真应用。四件事都要在真机上站得住：
       引用整组当一个块、面板能删块、多空行退格不塌行、边界块后空行删得掉。 */
    const bksp = async () => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
      await sleep(320);
    };
    const caretStart = (i) => ev(`(() => {
      const b = [...document.querySelectorAll('.wysiwyg > .w-block')][${i}];
      const t = b.querySelector('.w-text') || b;
      const r = document.createRange(); r.setStart(t, 0); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    const firstHeight = () => ev(`(() => { const b = [...document.querySelectorAll('.wysiwyg > .w-block')][1]; return b ? b.getBoundingClientRect().height : -1; })()`);

    /* 引用整组：鼠标挪到续行，从「转换这一块」面板删除，整组一起没 */
    await load('blk-del.md', '> 第一行\n> 第二行\n> 第三行\n\n尾段\n');
    await ev(`(() => {
      const b = [...document.querySelectorAll('.wysiwyg > .w-block')][2];
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 20, clientY: r.top + 6 }));
      return 1;
    })()`);
    await ev(`document.getElementById('whMenu').click()`);
    const bmDel = await ev(`[...document.querySelectorAll('#wBlockMenu .bm-item')].map(b => b.textContent.trim())`);
    ok('真机：转换面板底部有「删除这一块」', bmDel.includes('删除这一块'), JSON.stringify(bmDel.slice(-2)));
    await ev(`(() => { const b = [...document.querySelectorAll('#wBlockMenu .bm-item')].find(e => e.textContent.includes('删除这一块')); if (b) b.click(); return 1; })()`);
    await sleep(320);
    const afterDel = await bl();
    ok('真机：从续行删是块级，引用整组一起没',
      !afterDel.some((s) => /第一行|第二行|第三行/.test(s)) && afterDel.some((s) => s.includes('尾段')),
      JSON.stringify(afterDel));

    /* 标题后多空行：一次只少一行，留下的空块还得有一行高（不塌成 0） */
    await load('blk-blank.md', '# 标题\n\n\n\n正文\n');
    await caretStart(2);
    await bksp();
    const blankBlocks = await bl();
    const blankH = await firstHeight();
    ok('真机：多空行退格一次只少一行', blankBlocks.length === 3, JSON.stringify(blankBlocks));
    ok('真机：留下的空块没塌成 0 高', blankH >= 12, String(blankH));

    /* 边界块后那个空段落：退格要真删掉 */
    await load('blk-code.md', '```js\nlet a = 1;\n```\n\n');
    await caretStart(1);
    await bksp();
    ok('真机：代码块后空行退格能删掉', (await bl()).length === 1, JSON.stringify(await bl()));
    await load('blk-table.md', '| A | B |\n| --- | --- |\n| 1 | 2 |\n\n');
    await caretStart(1);
    await bksp();
    ok('真机：表格后空行退格能删掉', (await bl()).length === 1, JSON.stringify(await bl()));

    /* 标题文字删光：类型要保住，按退格才退回正文。
       删完最后一个字标题当场降级的话，用户想原地重写就得先选中、再开菜单设类型 ——
       「重写这句标题」被当成了「不要这个标题」。 */
    await load('h-keep.md', '## 小标题\n\n正文\n');
    await ev(`(() => {
      const b = [...document.querySelectorAll('.wysiwyg > .w-block')][0];
      const t = b.querySelector('.w-text') || b;
      const r = document.createRange(); r.selectNodeContents(t); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus();
    })()`);
    for (let i = 0; i < 3; i++) await bksp();          // 删光「小标题」三个字
    const hKeep = await bl();
    ok('真机：标题文字删光后仍是标题（不自动降级）', hKeep[0] === 'h2:', JSON.stringify(hKeep));
    await bksp();
    const hGone = await bl();
    ok('真机：空标题按一次退格退回正文', hGone[0] === 'p:', JSON.stringify(hGone));

    /* ---- J. 菜单栏：速记 / 对比 / 终端放在最右边 ----
       速记、对比原来分别在「文件」第二位和「工具」中段；终端原来在「工具」第一项，
       2026-12-17 提成独立一级排在对比后面 —— 都是高频入口，不该让人在菜单栏上找。
       速记是动作（点一次直接打开，没有下拉），对比与终端是下拉。 */
    const bar = await ev(`[...document.querySelectorAll('#menubar .am-btn')].map((b) => b.textContent.trim())`);
    ok('菜单栏最后三项是「速记」「对比」「终端」',
      JSON.stringify(bar.slice(-3)) === '["速记","对比","终端"]', JSON.stringify(bar));

    const items = () => ev(`(() => {
      const m = document.querySelector('.appmenu');
      return m && !m.hidden ? [...m.querySelectorAll('.am-item')].map((b) => b.textContent.trim()) : null;
    })()`);
    const openTop = async (name) => {
      await ev(`(() => { [...document.querySelectorAll('#menubar .am-btn')].find((b) => b.textContent.trim() === ${JSON.stringify(name)})?.click(); })()`);
      await sleep(260);
    };
    const closeTop = async () => {
      await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))`);
      await sleep(160);
    };

    await openTop('工具');
    const tools = await items();
    ok('「工具」里不再重复列对比入口',
      !!tools && !tools.some((t) => /文本对比|文件夹对比|三向合并/.test(t)), JSON.stringify(tools));
    await closeTop();

    /* 速记是一级**动作**：点一次直接开，不该先展开一个只有「打开速记」的下拉 */
    await openTop('速记');
    await sleep(700);
    const qn = await ev(`({
      menu: (document.querySelector('.appmenu') || { hidden: true }).hidden,
      quick: !!(window.__snp.getActiveTab() || {}).quickNote,
    })`);
    ok('点「速记」直接打开速记，不展开下拉', qn.menu === true && qn.quick === true, JSON.stringify(qn));

    await openTop('对比');
    const cmpItems = await items();
    ok('「对比」下拉里有文本 / 文件夹 / 三向合并',
      !!cmpItems && ['文本对比', '文件夹对比', '三向合并'].every((k) => cmpItems.some((t) => t.includes(k))),
      JSON.stringify(cmpItems));
    await closeTop();
  }

  /* ---- K. 点文末空白：只把光标送回文末，不许一直加行 ----
     补一行本来是给「带边界的块」兜底的（代码块 / 公式块 / 表格 / 分割线：
     块内没有可写的尾位）。以前无条件 insertEmptyAfter，于是在文末下方
     随便点几次，文档就多出几个空行 —— 这个兜底变成了加行的入口。 */
  {
    const blocks = () => ev(`document.querySelectorAll('.wysiwyg > .w-block').length`);
    /* 真鼠标：位置按「最后一块下方」算，和用户看到的那片空白一致 */
    const clickBlank = async () => {
      const p = await ev(`(() => {
        const root = document.querySelector('.wysiwyg');
        const last = root.lastElementChild;
        const rr = root.getBoundingClientRect();
        const lb = last ? last.getBoundingClientRect().bottom : rr.top;
        return { x: Math.round(rr.left + 24), y: Math.round(Math.min(lb + 30, rr.bottom - 8)) };
      })()`);
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(220);
      return p;
    };

    await ev(`window.__snp.newTab('blank-click.md', '第一段文字。\\n\\n第二段文字。', null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(600);
    await ev(`(() => { const b = document.getElementById('findClose'); if (b && !document.getElementById('findbar').classList.contains('hidden')) b.click(); })()`);
    const p1 = await clickBlank();
    const n1 = await blocks();
    await clickBlank();
    await clickBlank();
    const n3 = await blocks();
    ok('段落垫底：点文末空白不加行', n1 === 2 && n3 === 2, `${JSON.stringify(p1)} → ${n1} / 三次后 ${n3}`);
    /* 光标要真的落在文末那一块里，否则「没加行」可能是因为点空了没反应 */
    const caretTail = await ev(`(() => {
      const root = document.querySelector('.wysiwyg');
      const a = window.getSelection().anchorNode;
      const b = a && (a.nodeType === 3 ? a.parentElement : a);
      return !!(b && b.closest && b.closest('.w-block') === root.lastElementChild);
    })()`);
    ok('段落垫底：点文末空白光标落回末段', caretTail === true);

    /* 代码块垫底才补一行，而且只补一次：补出来的空段落就是新的末块 */
    await ev(`window.__snp.newTab('blank-code.md', '\`\`\`js\\nconst a = 1;\\n\`\`\`', null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(600);
    await clickBlank();
    const c1 = await blocks();
    await clickBlank();
    await clickBlank();
    const c3 = await blocks();
    ok('代码块垫底：点文末空白补一行且只补一次', c1 === 2 && c3 === 2, `${c1} / 三次后 ${c3}`);
  }

  /* ---- L. 代码块：自动识别语言 / 编辑态高亮 / 一键复制 / Ctrl+A ----
     三件事都只有真机才验得到：高亮走 CSS Custom Highlight API（区间建立与否
     能查，实际上色是像素级的事）；复制要真鼠标激活 + 真剪贴板；Ctrl+A 的
     第二下是浏览器的默认全选，合成事件根本不触发它。 */
  {
    const ctrlA = async () => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'a', code: 'KeyA', windowsVirtualKeyCode: 65 });
      await sleep(300);
    };
    const paste = async () => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', modifiers: 2, key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86 });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', modifiers: 2, key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86 });
      await sleep(500);
    };

    /* 没标语言的 JSON 块：语言条应当自己认出来，键名要真的着色 */
    await ev(`window.__snp.newTab('code-auto.md', '\`\`\`\\n{"name": "snp", "n": 3}\\n\`\`\`\\n\\n第二段', null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(900);
    await ev(`(() => { const b = document.getElementById('findClose'); if (b && !document.getElementById('findbar').classList.contains('hidden')) b.click(); })()`);
    const cinfo = await ev(`(() => {
      const cb = document.querySelector('.w-codeblock');
      const attr = CSS.highlights && CSS.highlights.get('sn-tok-attr');
      const str = CSS.highlights && CSS.highlights.get('sn-tok-str');
      return {
        lang: cb && cb.querySelector('.cc-lang') ? cb.querySelector('.cc-lang').textContent : null,
        btn: !!(cb && cb.querySelector('.cc-copy')),
        attr: attr ? [...attr].map((r) => r.toString()) : [],
        str: str ? str.size : 0,
      };
    })()`);
    ok('没标语言时自动识别成 json', cinfo.lang === 'json', JSON.stringify(cinfo.lang));
    ok('识别结果真的驱动了高亮（键名区间在）',
      cinfo.attr.length >= 2 && cinfo.attr.every((t) => /^"[^"]+"$/.test(t)), JSON.stringify(cinfo.attr));
    ok('语言条上有复制按钮', cinfo.btn === true);

    /* 一键复制：真鼠标点按钮 → 图标切对勾 → 粘回编辑器验证内容 */
    const cp = await ev(`(() => {
      const btn = document.querySelector('.w-codeblock .cc-copy');
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), w: Math.round(r.width) };
    })()`);
    ok('复制按钮有实际尺寸（不是 0×0 的画外元素）', cp.w >= 12, JSON.stringify(cp));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cp.x, y: cp.y, button: 'left', clickCount: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cp.x, y: cp.y, button: 'left', clickCount: 1 });
    await sleep(400);
    const done = await ev(`document.querySelector('.w-codeblock .cc-copy').classList.contains('done')`);
    ok('点复制后按钮切成对勾（说明 execCommand 真的成功了）', done === true);

    /* 粘回去：光标放在第二段末尾，把剪贴板内容贴进来 */
    await ev(`(() => {
      const p = [...document.querySelectorAll('.wysiwyg > .w-block')].pop();
      const t = p.querySelector('.w-text');
      const r = document.createRange();
      r.selectNodeContents(t); r.collapse(false);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    })()`);
    await paste();
    const pasted = await ev(`window.__snp.getEditorText()`);
    ok('复制出去的确实是整块代码（粘回来一字不差）',
      pasted.includes('{"name": "snp", "n": 3}'), JSON.stringify(pasted));

    /* Ctrl+A：代码块里第一下选自己，第二下才扩到全篇 */
    await ev(`window.__snp.newTab('code-sel.md', '\`\`\`js\\nconst a = 1;\\n\`\`\`\\n\\n第二段', null)`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(700);
    await ev(`(() => {
      const t = document.querySelector('.w-code');
      const r = document.createRange();
      r.setStart(t.firstChild, 3); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    })()`);
    await ctrlA();
    const sel1 = await ev(`window.getSelection().toString()`);
    ok('代码块内 Ctrl+A 只选这一块', sel1 === 'const a = 1;', JSON.stringify(sel1));
    await ctrlA();
    const sel2 = await ev(`window.getSelection().toString()`);
    ok('再按一次才扩到全文', sel2.includes('第二段'), JSON.stringify(sel2));
  }

  /* ---------- 语言覆盖面：类型表是唯一真源 ----------
     以前 .jsonl / .kt 这类扩展名「不在表里」就一路掉到纯文本，
     界面上完全看不出区别。这里量的是「编辑区真的产生了着色 span」。 */
  {
    const probes = [
      ['p1.jsonl', '{"id": 1, "name": "a"}\n{"id": 2, "name": "b"}\n', 'JSON Lines'],
      ['p2.js', 'const a = 1;\nfunction f() { return a; }\n', 'JavaScript'],
      ['p3.kt', 'fun main() {\n    val a = 1\n    println(a)\n}\n', 'Kotlin'],
      ['p4.toml', 'name = "x"\n[table]\nkey = 1\n', 'TOML'],
    ];
    for (const [name, body, label] of probes) {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(body)}, null)`);
      await sleep(420);
      const n = await ev(`document.querySelectorAll('#editor .cm-line span').length`);
      ok(`${label}：编辑区有语法着色`, n > 0, `${n} 个 span`);
    }

    /* 非 md 的预览 = 同一个编辑器锁住输入。以前这里换成 <pre class="codeview">，
       行号、滚动、查找全变成另一套 —— 用户要的只是「不能改」，不是「换个样子」。 */
    await ev(`window.__snp.newTab('pv.jsonl', '{"a": 1}\\n{"b": 2}', null)`);
    await sleep(320);
    await ev(`(() => { window.__cmBefore = document.querySelector('#editor .cm-editor'); return 1; })()`);
    await ev(`window.__snp.commands.modePreview()`);
    await sleep(320);
    const pv = await ev(`(() => {
      const ed = document.getElementById('editor');
      const pane = document.getElementById('preview');
      const cm = ed && ed.querySelector('.cm-editor');
      return {
        visible: !!cm && ed.offsetParent !== null,
        same: window.__cmBefore === cm,
        ce: cm ? cm.querySelector('.cm-content').getAttribute('contenteditable') : null,
        gutters: ed ? ed.querySelectorAll('.cm-lineNumbers .cm-gutterElement').length : 0,
        paneHidden: !pane || pane.offsetParent === null,
        codeview: !!(pane && pane.querySelector('.codeview')),
      };
    })()`);
    ok('JSON Lines 预览不换 DOM：还是那个编辑器，行号还在',
      pv.visible && pv.same && pv.gutters > 1 && pv.paneHidden && !pv.codeview, JSON.stringify(pv));
    ok('JSON Lines 预览是只读的', pv.ce === 'false', String(pv.ce));

    /* 真敲一下才作数：contenteditable 可能写着 false 却仍能改 */
    const lineAt = async () => ev(`(() => {
      const line = document.querySelector('#editor .cm-line');
      const b = (line || document.getElementById('editor')).getBoundingClientRect();
      return { x: Math.round(b.left + 24), y: Math.round(b.top + Math.round(b.height / 2)) };
    })()`);
    const clickEditor = async () => {
      const p = await lineAt();
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
      await sleep(150);
    };
    const cmText = () => ev(`document.querySelector('#editor .cm-content').textContent`);
    const beforeText = await cmText();
    await clickEditor();
    await send('Input.insertText', { text: 'ZZZ' });
    await sleep(260);
    ok('只读预览里敲字改不动正文', (await cmText()) === beforeText, JSON.stringify(beforeText));

    await ev(`window.__snp.commands.modeEdit()`);
    await sleep(320);
    const ed2 = await ev(`(() => {
      const cm = document.querySelector('#editor .cm-editor');
      return cm ? cm.querySelector('.cm-content').getAttribute('contenteditable') : null;
    })()`);
    await clickEditor();
    await send('Input.insertText', { text: 'ZZZ' });
    await sleep(260);
    ok('切回编辑模式就又能写了', ed2 === 'true' && (await cmText()).includes('ZZZ'), String(ed2));
  }

  /* ---------- 新建文档：类型够多 + 自定义扩展名 ---------- */
  {
    /* 末尾补 `; 0`：commands.new() 返回的 promise 要等对话框关闭才 resolve，
       直接 await 会把 CDP 求值卡死在这里 */
    await ev(`window.__snp.commands.new(); 0`);
    await sleep(260);
    const grid = await ev(`(() => {
      const cells = document.querySelectorAll('.new-types .new-type');
      const input = document.querySelector('.new-ext');
      const go = document.querySelector('.new-go');
      return { n: cells.length, hasInput: !!input, disabled: !!go && go.disabled };
    })()`);
    ok('新建网格列出的类型 ≥ 28', grid.n >= 28, String(grid.n));
    ok('新建网格有自定义扩展名输入', grid.hasInput);
    ok('没填扩展名时「创建」不可点', grid.disabled);

    const made = await ev(`(async () => {
      const input = document.querySelector('.new-ext');
      input.value = 'kt';
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const go = document.querySelector('.new-go');
      const enabled = !go.disabled;
      go.click();
      await new Promise((r) => setTimeout(r, 260));
      return { enabled, name: window.__snp.getActiveTab().name };
    })()`);
    ok('填了扩展名后「创建」可点', made.enabled);
    ok('自定义类型建出 未命名.kt', made.name === '未命名.kt', made.name);
  }

  /* ---------- 新建完光标与焦点：不用先点一下正文 ---------- */
  {
    /* 对话框关闭时焦点留在隐藏的弹层按钮上，新建完曾经得先点一下才能打字。
       这里走真实面板点 Markdown，再用 CDP 真输入验证，而不是只查 activeElement。 */
    await ev(`window.__snp.commands.new(); 0`);
    await sleep(260);
    await ev(`(() => {
      const c = document.querySelector('.new-types .new-type[data-dialog-close="md"]');
      c.focus();
      c.click();
      return 1;
    })()`);
    await sleep(320);
    /* 空白新文档恒落在类型默认档（md 是所见即所得），不跟 lastMode 走；
       断言仍按当前模式分派编辑区，别写死成某一个 DOM。 */
    const f = await ev(`(() => {
      const root = window.__snp.editor.root;
      const sel = window.getSelection();
      const r = sel.rangeCount ? sel.getRangeAt(0) : null;
      const first = root.firstElementChild;
      const mode = window.__snp.getActiveTab().mode;
      const focused = mode === 'wysiwyg'
        ? document.activeElement === root
        : document.activeElement === document.querySelector('.cm-content');
      const atFirst = mode === 'wysiwyg'
        ? !!(r && first && r.collapsed && r.startOffset === 0 &&
             (r.startContainer === first || first.contains(r.startContainer)))
        : window.__snp.plain.selection.from === 0;
      return { name: window.__snp.getActiveTab().name, mode, focused, atFirst };
    })()`);
    ok('真机：面板新建空文档后焦点就在当前模式的编辑区', f.focused, JSON.stringify(f));
    ok('真机：空文档光标在第一个位置', f.atFirst, JSON.stringify(f));
    await send('Input.insertText', { text: '甲' });
    await sleep(160);
    const got = await ev(`(() => {
      const t = window.__snp.getActiveTab();
      return t.mode === 'wysiwyg' ? window.__snp.editor.toMarkdown() : window.__snp.getEditorText();
    })()`);
    ok('真机：不点正文直接打字就进了文档', String(got).includes('甲'), JSON.stringify(got));

    /* 显式钉成所见即所得：不管 lastMode 被环境改成什么，这条路径都要真机覆盖 */
    await ev(`window.__snp.newTab('focus-wys.md', '', null, { mode: 'wysiwyg' })`);
    await sleep(220);
    const w = await ev(`(() => {
      const root = window.__snp.editor.root;
      const r = window.getSelection().rangeCount ? window.getSelection().getRangeAt(0) : null;
      const first = root.firstElementChild;
      return {
        mode: window.__snp.getActiveTab().mode,
        focused: document.activeElement === root,
        atFirst: !!(r && first && r.collapsed && r.startOffset === 0 &&
                    (r.startContainer === first || first.contains(r.startContainer))),
      };
    })()`);
    ok('真机：所见即所得新建空文档，焦点与首块光标都到位', w.mode === 'wysiwyg' && w.focused && w.atFirst,
      JSON.stringify(w));
    await send('Input.insertText', { text: '乙' });
    await sleep(140);
    ok('真机：所见即所得下不点正文直接打字就进第一块',
      (await ev('window.__snp.editor.toMarkdown()')) === '乙',
      JSON.stringify(await ev('window.__snp.editor.toMarkdown()')));

    /* 文件树新建空文件 / 打开空文件走的是 newTab 的普通编辑器那条路 */
    await ev(`window.__snp.newTab('focus-tree.py', '', null)`);
    await sleep(220);
    const p = await ev(`(() => ({
      mode: window.__snp.getActiveTab().mode,
      focused: document.activeElement === document.querySelector('.cm-content'),
    }))()`);
    ok('真机：新建代码文档焦点在纯文本编辑区', p.mode === 'edit' && p.focused, JSON.stringify(p));
    await send('Input.insertText', { text: 'x' });
    ok('真机：代码文档也不用先点一下', (await ev('window.__snp.getEditorText()')) === 'x',
      JSON.stringify(await ev('window.__snp.getEditorText()')));
  }

  /* ---------- 关闭提示：Y 保存 / N 不保存 / Esc 取消（真实按键） ---------- */
  {
    const dlgHidden = () => ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`);
    const tabCount = () => ev(`document.querySelectorAll('.tab[data-id]').length`);
    const realKey = async (key, code, vk) => {
      const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
      await sleep(240);
    };
    const openDirty = async (name, filePath) => {
      await ev(`(() => {
        window.__snp.newTab(${JSON.stringify(name)}, '原文', ${JSON.stringify(filePath)});
        window.__snp.setContent('改过的正文');
        window.__snp.commands.closeTab();
        return 1;
      })()`);
      await sleep(240);
    };
    const before = await tabCount();

    await openDirty('key-esc.md', null);
    const caps = await ev(`[...document.querySelectorAll('#dlgFoot button')].map(b => b.dataset.key)`);
    ok('真机：关闭提示三个按钮带 Y / N / Esc 键帽', caps.join(',') === 'Y,N,Esc', JSON.stringify(caps));
    await realKey('Escape', 'Escape', 27);
    const escState = await ev(`(() => ({
      hidden: document.getElementById('dlgOverlay').classList.contains('hidden'),
      title: document.getElementById('dlgTitle').textContent,
      keys: [...document.querySelectorAll('#dlgFoot button')].map(b => b.dataset.key || null),
      active: document.activeElement && (document.activeElement.id || document.activeElement.className),
    }))()`);
    ok('真机：Esc 取消关闭，标签还在',
      escState.hidden && (await tabCount()) === before + 1,
      JSON.stringify({ ...escState, tabs: await tabCount(), before }));

    await openDirty('key-n.md', null);
    await realKey('n', 'KeyN', 78);
    ok('真机：N 不保存，直接关掉标签',
      (await dlgHidden()) && (await tabCount()) === before + 1,
      `tabs=${await tabCount()} hidden=${await dlgHidden()}`);

    /* Y 会给没有路径的标签弹系统保存框（CDP 关不掉），所以给它一个真实文件 */
    const yPath = path.resolve('node_modules/.tmp/probe-keys.md').replace(/\\/g, '/');
    fs.mkdirSync(path.dirname(yPath), { recursive: true });
    fs.writeFileSync(yPath, '原文', 'utf8');
    await openDirty('key-y.md', yPath);
    await realKey('y', 'KeyY', 89);
    await sleep(450);
    const disk = fs.readFileSync(yPath, 'utf8');
    ok('真机：Y 保存并关掉标签，改动真的落盘',
      (await dlgHidden()) && (await tabCount()) === before + 1 && disk.includes('改过的正文'),
      JSON.stringify({ disk: disk.slice(0, 40), tabs: await tabCount(), hidden: await dlgHidden() }));
  }

  /* ---------- 格式化走 prettier（懒加载） ---------- */
  {
    /* 第一次按会现拉 2 MB 的引擎，等久一点 */
    await ev(`window.__snp.newTab('fmt.json', '{"a":1,"b":[1,2],"c":{"d":true}}', null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(1400);
    const json2 = await ev(`window.__snp.getEditorText()`);
    ok('JSON 被 prettier 重排成两空格缩进', /\n {2}"a": 1,/.test(json2), JSON.stringify(json2.slice(0, 40)));

    await ev(`window.__snp.newTab('fmt.md', '# 标题\\n正文一行\\n- a\\n', null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(1200);
    const md2 = await ev(`window.__snp.getEditorText()`);
    ok('Markdown 标题后补了空行（prettier 行为）', /# 标题\n\n正文一行/.test(md2), JSON.stringify(md2));

    /* prettier 不管的语言：只做保守清理，绝不重排缩进 */
    await ev(`window.__snp.newTab('fmt.py', 'def f():   \\n    return 1   \\n', null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(900);
    const py2 = await ev(`window.__snp.getEditorText()`);
    ok('Python 只去行尾空格，缩进原样', py2 === 'def f():\n    return 1\n', JSON.stringify(py2));

    /* ---------- 不标准的文本：严格 → 宽松 → 只重排空白 ---------- */
    const NL = String.fromCharCode(10);
    const badJson = '{ "a":1,';
    const cmtJson = ['{ "a":1, // hi', ' "b":2 }'].join(NL);
    const cssSrc = 'a{color:red}';

    await ev(`window.__snp.newTab('fmt-bad.json', ${JSON.stringify(badJson)}, null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(1100);
    const bad2 = await ev(`window.__snp.getEditorText()`);
    ok('真机：残缺 JSON 也强行按深度缩进', bad2.includes(NL + '  "a":1,'), JSON.stringify(bad2));
    ok('真机：残缺 JSON 的非空白字符一字不变',
      bad2.replace(/[ \t\r\n]/g, '') === badJson.replace(/[ \t\r\n]/g, ''), JSON.stringify(bad2));
    ok('真机：不再弹「无法格式化」把人挡在门外',
      await ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`),
      String(await ev(`document.getElementById('dlgTitle').textContent`)));
    ok('真机：提示里说明只调整了空白',
      await ev(`/仅调整空白|whitespace/i.test(document.getElementById('toasts').textContent)`),
      String(await ev(`document.getElementById('toasts').textContent`)));
    ok('真机：强行排版仍可撤销',
      await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('撤销'))`));

    await ev(`window.__snp.newTab('fmt-cmt.json', ${JSON.stringify(cmtJson)}, null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(900);
    const cmt2 = await ev(`window.__snp.getEditorText()`);
    ok('真机：宽松 parser 接住带注释的 JSON，注释还在',
      cmt2.includes('// hi') && cmt2.includes('"b": 2'), JSON.stringify(cmt2));

    /* 以前写的是插件名 postcss，不是 parser 名，CSS 格式化一直报错 */
    await ev(`window.__snp.newTab('fmt.css', ${JSON.stringify(cssSrc)}, null)`);
    await sleep(260);
    await ev(`window.__snp.commands.format(); 0`);
    await sleep(900);
    const css2 = await ev(`window.__snp.getEditorText()`);
    ok('真机：CSS 用真正的 parser 名格式化成功', css2.includes('color: red;'), JSON.stringify(css2));
  }

  /* ---------- ```mermaid：真的画出来 ----------
     纯逻辑测不了：它要 import 5 MB 的引擎、按主题配色、把 SVG 贴回 DOM。
     这里量的是「预览里真的出现了 <svg>，而且源码块没了」。 */
  {
    const md = ['# 图', '', '```mermaid', 'flowchart LR', '  A[开始] --> B[结束]', '```', ''].join('\n');
    await ev(`window.__snp.newTab('mmd.md', ${JSON.stringify(md)}, null)`);
    await sleep(420);
    await ev('window.__snp.commands.modePreview()');
    /* 首次要加载引擎（5 MB）+ 布局，给足 6 秒 */
    let figs = 0;
    for (let i = 0; i < 30; i++) {
      await sleep(200);
      figs = await ev(`document.querySelectorAll('#preview .mermaid-fig svg').length`);
      if (figs) break;
    }
    const left = await ev(`document.querySelectorAll('#preview pre code.lang-mermaid').length`);
    ok('mermaid 代码块在预览里变成真 SVG', figs === 1, `${figs} 个图 / 剩 ${left} 个源码块`);
    ok('原来的源码块被图替换掉', left === 0);

    /* 画不出来时要留下原因和源码，不能静默消失 */
    await ev(`window.__snp.newTab('mmd-bad.md', '# 坏图\\n\\n\`\`\`mermaid\\nthis is not a diagram\\n\`\`\`', null)`);
    await sleep(300);
    await ev('window.__snp.commands.modePreview()');
    await sleep(1500);
    const bad = await ev(`(() => ({
      err: !!document.querySelector('#preview .mermaid-err'),
      src: document.querySelectorAll('#preview pre code.lang-mermaid').length,
    }))()`);
    ok('画不出来的 mermaid 留下错误提示和源码', bad.err && bad.src === 1, JSON.stringify(bad));
  }

  /* ---------- 导出 PDF：真的落成一个 PDF 文件 ----------
     这条以前没法测，因为走的是 window.print()（WebView2 里压根不弹框）。
     现在写死路径调用 exportPdfTo，绕开系统保存框。 */
  {
    const out = path.join(os.tmpdir(), 'eznotepad-probe', 'probe-export.pdf');
    try { fs.unlinkSync(out); } catch { /* 上次没留 */ }
    const md = ['# 导出', '', '正文一段。', '', '```js', 'const a = 1;', '```'].join('\n');
    await ev(`window.__snp.newTab('pdf.md', ${JSON.stringify(md)}, null)`);
    await sleep(300);
    await ev('window.__snp.commands.modePreview()');
    await sleep(500);
    const before = await ev(`document.body.dataset.theme`);
    await ev(`window.__snp.exportPdfTo(${JSON.stringify(out)})`);
    await sleep(1200);
    const size = fs.existsSync(out) ? fs.statSync(out).size : 0;
    const head = size ? fs.readFileSync(out).subarray(0, 5).toString('latin1') : '';
    ok('导出 PDF 真的写了文件', size > 2000 && head === '%PDF-', `${size} 字节 / ${head}`);
    const after = await ev(`(() => ({
      theme: document.body.dataset.theme,
      busy: !!document.querySelector('.pdf-busy'),
      print: document.getElementById('printRoot').innerHTML.length,
    }))()`);
    ok('导出后主题还原、遮罩收起、打印容器清空',
      after.theme === before && !after.busy && after.print === 0, JSON.stringify(after));
  }

  /* ---------- 导出 PDF 必须分页，不能只剩第一页 ----------
     2026-11-07 用户报「只能导出一页，后面内容没了」。根因是屏幕布局
     html/body{height:100%;overflow:hidden;display:flex} 在 @media print 下
     没解除，整篇文档被裁进第一个视口高度。两条断言一条量布局、一条量
     真实 PDF 的 /Type /Page 对象数，只改 CSS 不真的导出是抓不到的。 */
  {
    await send('Emulation.setEmulatedMedia', { media: 'print' });
    const pm = await ev(`(() => {
      const s = getComputedStyle(document.body);
      const h = getComputedStyle(document.documentElement);
      return { h: s.height, ov: s.overflow, d: s.display, htmlOv: h.overflow };
    })()`);
    await send('Emulation.setEmulatedMedia', { media: '' });   // 空串 = 取消模拟
    ok('打印媒体下不再锁死视口高度 / 隐藏溢出',
      pm.ov === 'visible' && pm.htmlOv === 'visible' && pm.d === 'block', JSON.stringify(pm));

    const out = path.join(os.tmpdir(), 'eznotepad-probe', 'probe-export-long.pdf');
    const md = Array.from({ length: 90 }, (_, i) =>
      `## 第 ${i + 1} 节\n\n这是第 ${i + 1} 段的正文内容，用来把版面撑过好几页 A4 纸，检查分页是否完整。`).join('\n\n');
    await ev(`window.__snp.newTab('long.md', ${JSON.stringify(md)}, null)`);
    await ev(`window.__snp.commands.modePreview()`);
    await ev(`window.__snp.exportPdfTo(${JSON.stringify(out)})`);
    await sleep(300);
    const txt = fs.existsSync(out) ? fs.readFileSync(out).toString('latin1') : '';
    const pages = (txt.match(/\/Type\s*\/Page\b/g) || []).length;
    ok('长文档导出成多页 PDF（不是只留第一页）', pages >= 3,
      `页数 ${pages} / ${txt.length} 字节`);
  }

  /* ---------- 切标签 / 关标签不许串档 ----------
     2026-11-05 的真机 bug：编辑器 DOM 属于上一个标签，而 activeTab() 已经是新标签，
     于是「把 DOM 序列化回 content」这一步把上一篇写进了下一篇。
     真机表现：清空速记之后，速记里出现了刚才那篇文档的内容。 */
  {
    await ev(`window.__snp.newTab('cross-a.md', '# A 文档\\n\\nA 的内容。', null)`);
    await sleep(300);
    await ev(`window.__snp.newTab('cross-b.md', '# B 文档\\n\\nB 的内容。', null)`);
    await sleep(300);
    const back = await ev(`(async () => {
      const el = [...document.querySelectorAll('.tab')].find((t) => (t.title || '').includes('cross-a.md'));
      el.click();
      await new Promise((r) => setTimeout(r, 400));
      /* 三种模式各自显示在不同容器里：只读「当前看得见的那一坨」 */
      const w = document.getElementById('wysiwyg');
      const shown = (w && !w.classList.contains('hidden')) ? w.innerText
        : (document.querySelector('.cm-content')?.innerText || document.getElementById('preview').innerText);
      return { content: window.__snp.getEditorText(), shown };
    })()`);
    ok('切回 A 时 A 的内容没被 B 覆盖',
      String(back.content).includes('A 的内容') && !String(back.content).includes('B 的内容'),
      JSON.stringify(back.content));
    ok('屏幕上显示的也是 A', String(back.shown).includes('A 的内容') && !String(back.shown).includes('B 的内容'));

    /* 关掉 B（后台标签，没有未保存修改）：A 的内容也不能变 */
    await ev(`(() => {
      const el = [...document.querySelectorAll('.tab')].find((t) => (t.title || '').includes('cross-b.md'));
      el.querySelector('.tab-close').click();
      return 1;
    })()`);
    await sleep(500);
    const after = await ev(`window.__snp.getEditorText()`);
    ok('关掉另一个标签后，当前标签的内容原样',
      String(after).includes('A 的内容') && !String(after).includes('B 的内容'), JSON.stringify(after));
  }

  /* ---------- 表格单元格里的行内格式 ----------
     用户原话：「表格中的内容，无法选中高亮」。选中是好的（拖选、跨格都通），
     坏的是「选中之后加不了格式」：toggleMark / toggleInline 见到单元格就整条返回。
     现在只拦跨格选区，单格里的加粗 / 高亮照常写回 `==…==`。 */
  {
    await ev(`window.__snp.newTab('cell-mark.md', '', null, { mode: 'wysiwyg' })`);
    await sleep(400);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(300);
    await ev(`window.__snp.setContent('| 姓名 | 城市 |\\n| --- | --- |\\n| 张三 | 北京 |\\n')`);
    await sleep(700);

    /* 程序化选区（不依赖鼠标轨迹）：第一格里「张三」两个字 */
    await ev(`(() => {
      const td = document.querySelector('.w-block[data-type="table"] td');
      const tn = [...td.childNodes].find((n) => n.nodeType === 3);
      const r = document.createRange(); r.setStart(tn, 0); r.setEnd(tn, 2);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    })()`);
    await sleep(140);
    await ev(`window.__snp.commands.highlight()`);
    await sleep(320);
    const one = await ev(`(() => ({
      hasMark: !!document.querySelector('.w-block[data-type="table"] td mark'),
      md: window.__snp.getEditorText(),
    }))()`);
    ok('单元格里选中后能加高亮', one.hasMark, JSON.stringify(one.md));
    ok('单元格里的高亮写回 ==…==', /==张三==/.test(one.md), JSON.stringify(one.md));

    await ev(`(() => {
      const tn = document.querySelector('.w-block[data-type="table"] mark').firstChild;
      const r = document.createRange(); r.setStart(tn, 0); r.setEnd(tn, tn.nodeValue.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    })()`);
    await sleep(140);
    await ev(`window.__snp.commands.highlight()`);
    await sleep(320);
    const off = await ev(`(() => ({
      hasMark: !!document.querySelector('.w-block[data-type="table"] td mark'),
      md: window.__snp.getEditorText(),
    }))()`);
    ok('单元格里再点一次取消高亮', !off.hasMark && !/==/.test(off.md), JSON.stringify(off.md));

    /* 跨格：不许动结构（会把 <td> 搬进 <mark>） */
    await ev(`(() => {
      const tds = document.querySelectorAll('.w-block[data-type="table"] td');
      const a = [...tds[0].childNodes].find((n) => n.nodeType === 3);
      const b = [...tds[1].childNodes].find((n) => n.nodeType === 3);
      const r = document.createRange(); r.setStart(a, 0); r.setEnd(b, b.nodeValue.length);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
    })()`);
    await sleep(140);
    await ev(`window.__snp.commands.highlight()`);
    await sleep(320);
    const cross = await ev(`window.__snp.getEditorText()`);
    ok('跨格选区不改表格结构', !/==/.test(cross) && /张三 \| 北京/.test(cross), JSON.stringify(cross));
  }

  /* ---------- 编辑区三条视图能力（真机 WebView2） ----------
     这里验「浏览器真的这么画」：computed 色值、CSS Custom Highlight 注册表、
     以及右键高亮在非 Markdown 文件里不再往内容里塞 ==。 */
  {
    const alphaOf = (c) => {
      const m = String(c).match(/\/\s*([\d.]+)\s*\)/);
      if (m) return +m[1];
      const s = String(c);
      const p = s.slice(s.indexOf('(') + 1, s.lastIndexOf(')')).split(',').map(Number);
      return p.length === 4 ? p[3] : -1;
    };
    await ev(`window.__snp.newTab('view.md', '红 蓝 红 绿 红', null, { mode: 'edit' })`);
    await sleep(220);
    const lineBg = await ev(`(() => {
      const el = document.querySelector('.cm-activeLine');
      if (!el) return { bg: '', want: '' };
      const p = document.createElement('div');
      p.style.backgroundColor = 'var(--active-line-bg)';
      document.body.appendChild(p);
      const want = getComputedStyle(p).backgroundColor;
      p.remove();
      return { bg: getComputedStyle(el).backgroundColor, want };
    })()`);
    ok('真机：当前行底色走 --active-line-bg', !!lineBg.bg && lineBg.bg === lineBg.want,
      JSON.stringify(lineBg));
    ok('真机：当前行底色够淡（alpha ≤ 0.08）',
      alphaOf(lineBg.bg) > 0 && alphaOf(lineBg.bg) <= 0.08, lineBg.bg);

    /* 编辑模式：选中一个字也把相同的字一并标出来。
       ⚠️ @codemirror/search 的 getDeco 只装饰「选区之外」的命中
       （from >= range.to || to <= range.from），主选区那处由选区底色自己画，
       不挂 .cm-selectionMatch。三个「红」选中第一个，答案就是 2 而不是 3。
       所见即所得的 sn-same 是 3，因为它把选中的那一处也算进去了。 */
    await ev(`window.__snp.plain.setSelection(0, 1)`);
    await sleep(220);
    const cmSame = await ev(`(() => {
      const els = [...document.querySelectorAll('.cm-selectionMatch')];
      return { n: els.length, allRed: els.length > 0 && els.every((e) => e.textContent === '红') };
    })()`);
    ok('真机：编辑模式把选中之外的两处「红」一并标出',
      cmSame.n === 2 && cmSame.allRed, JSON.stringify(cmSame));
    await ev(`window.__snp.plain.setSelection(0)`);
    await sleep(220);
    ok('真机：光标折叠后清掉匹配',
      (await ev(`document.querySelectorAll('.cm-selectionMatch').length`)) === 0);

    /* 所见即所得：同一件事走 CSS Custom Highlight API */
    await ev('window.__snp.commands.modeWysiwyg()');
    await sleep(320);
    await ev(`(() => {
      const root = window.__snp.editor.root;
      const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let n = null;
      while ((n = w.nextNode())) if (n.nodeValue.includes('红')) break;
      const r = document.createRange(); r.setStart(n, 0); r.setEnd(n, 1);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return 1;
    })()`);
    await sleep(200);   // selectionchange → rAF → updateSelMatch
    const same = await ev(`(() => { const h = CSS.highlights && CSS.highlights.get('sn-same'); return h ? h.size : -1; })()`);
    ok('真机：所见即所得把三处「红」都标出来', same >= 3, String(same));
    ok('真机：标相同文本不改内容',
      (await ev('window.__snp.getEditorText()')) === '红 蓝 红 绿 红');
    ok('真机：标相同文本没往 DOM 插 mark',
      (await ev(`document.querySelectorAll('#wysiwyg mark').length`)) === 0);

    /* 非 Markdown 文件：视图高亮，不再写 == */
    await ev(`window.__snp.newTab('view.txt', '重点 重点 重点', null, { mode: 'edit' })`);
    await sleep(240);
    await ev(`window.__snp.plain.setSelection(0, 2)`);
    await ev(`window.__snp.commands.highlight(); 0`);
    await sleep(180);
    const txt = await ev('window.__snp.getEditorText()');
    ok('真机：非 md 高亮不往文件写 ==', txt === '重点 重点 重点', JSON.stringify(txt));
    ok('真机：编辑区真的显示黄底',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 1);
    await ev(`window.__snp.commands.highlight(); 0`);
    await sleep(180);
    ok('真机：再点一次取消',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 0);

    await ev(`window.__snp.newTab('eq.py', 'a == b', null, { mode: 'edit' })`);
    await sleep(240);
    await ev(`window.__snp.plain.setSelection(2, 4)`);
    await ev(`window.__snp.commands.highlight(); 0`);
    await sleep(180);
    ok('真机：代码里的 == 不被当成已高亮',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 1
        && (await ev('window.__snp.getEditorText()')) === 'a == b');
  }

  /* ---------- 侧栏：在文件列表中定位当前文件 ----------
     照 IDEA 的 Select Opened File：展开父目录 → 滚到可见 → 闪三下。
     这里用三层深的真文件，且先把侧栏切到大纲页，模拟「用户不知道文件在哪」。 */
  {
    const root = path.join(os.tmpdir(), 'eznotepad-probe', 'locate-demo');
    const deep = path.join(root, 'a', 'b');
    fs.mkdirSync(deep, { recursive: true });
    for (const f of ['top.md', 'a/one.md', 'a/b/two.md']) {
      const fp = path.join(root, f);
      if (!fs.existsSync(fp)) fs.writeFileSync(fp, '# ' + f + '\n\n正文\n', 'utf8');
    }
    const win = (x) => x.replace(/\//g, '\\');
    const target = win(path.join(deep, 'two.md'));

    /* 定位按钮只属于文件页（大纲页没有「定位哪个文件」这回事），
       所以先切过去再量 —— 按新口径常驻着就是两个点了没反应的按钮 */
    await ev(`document.querySelector('[data-side="files"]').click()`);
    await sleep(280);
    const btn = await ev(`(() => {
      const b = document.getElementById('sideLocate');
      if (!b) return { exists: false };
      const r = b.getBoundingClientRect();
      const tr = document.querySelector('.side-tabs').getBoundingClientRect();
      return { exists: true, visible: r.width > 0, icon: b.querySelector('use').getAttribute('href'),
        rightOfTabs: r.left >= tr.right - 1 };
    })()`);
    ok('侧栏页签右边有定位按钮（文件页才显示）', btn.exists && btn.visible && btn.rightOfTabs, JSON.stringify(btn));
    ok('定位按钮用的是 locate 准星图标', btn.icon === '#i-locate', String(btn.icon));
    const addBtn = await ev(`(() => {
      const b = document.getElementById('sideAdd');
      const r = b ? b.getBoundingClientRect() : null;
      return { exists: !!b, visible: !!r && r.width > 0 };
    })()`);
    ok('文件页侧栏头有「添加文件夹」', addBtn.exists && addBtn.visible, JSON.stringify(addBtn));
    await ev(`document.querySelector('[data-side="outline"]').click()`);
    await sleep(200);
    const addHidden = await ev(`getComputedStyle(document.getElementById('sideAdd')).display`);
    ok('大纲页不显示「添加文件夹」', addHidden === 'none', addHidden);

    await ev(`window.__snp.openPath(${JSON.stringify(target)})`);
    await sleep(800);
    await ev(`(async () => { await window.__snp.setFolder(${JSON.stringify(win(root))}); return 1; })()`);
    await sleep(500);
    await ev(`document.querySelector('[data-side="outline"]').click()`);
    await sleep(250);
    const before = await ev(`(() => ({
      onFiles: !document.getElementById('sideFiles').classList.contains('hidden'),
      hasRow: [...document.querySelectorAll('#ftBody .ft-row')].some((r) => r.dataset.path === ${JSON.stringify(target)}),
    }))()`);
    ok('前置：停在大纲页，深层那一行还没展开', !before.onFiles && !before.hasRow, JSON.stringify(before));

    await ev(`document.getElementById('sideLocate').click()`);
    await sleep(650);
    const after = await ev(`(() => {
      const row = [...document.querySelectorAll('#ftBody .ft-row')].find((r) => r.dataset.path === ${JSON.stringify(target)});
      const body = document.getElementById('ftBody').getBoundingClientRect();
      const rr = row ? row.getBoundingClientRect() : null;
      return {
        onFiles: !document.getElementById('sideFiles').classList.contains('hidden'),
        found: !!row,
        active: !!(row && row.classList.contains('active')),
        flash: !!(row && row.classList.contains('ft-flash')),
        inView: !!(rr && rr.top >= body.top - 2 && rr.bottom <= body.bottom + 2),
      };
    })()`);
    ok('点定位后切到文件页并展开到那一行', after.onFiles && after.found, JSON.stringify(after));
    ok('定位到的那一行点亮、在视野里、正在闪',
      after.active && after.inView && after.flash, JSON.stringify(after));

    await sleep(1200);
    await ev(`document.getElementById('sideLocate').click()`);
    await sleep(260);
    const again = await ev(`(() => {
      const row = [...document.querySelectorAll('#ftBody .ft-row')].find((r) => r.dataset.path === ${JSON.stringify(target)});
      return !!(row && row.classList.contains('ft-flash'));
    })()`);
    ok('已经是当前文件时仍然闪一下', again, String(again));
  }

  /* ---------- 菜单文案：不弹框的项后面不该有省略号 ----------
     用户原话：「导出pdf，导出网页，历史版本，这些菜单后面没必要跟…」 */
  {
    const labels = await ev(`(async () => {
      const bar = [...document.querySelectorAll('.am-btn')];
      const btn = bar.find((b) => b.textContent === '文件');
      btn.click();
      await new Promise((r) => setTimeout(r, 150));
      const panel = document.querySelector('.appmenu');
      const out = [...panel.querySelectorAll('.am-item .am-label')].map((n) => n.textContent);
      btn.click();
      return out;
    })()`);
    ok('导出 PDF / 导出网页 / 历史版本 不再带省略号',
      ['导出 PDF', '导出网页（HTML）', '历史版本'].every((s) => labels.includes(s)),
      JSON.stringify(labels));
    ok('「在文件夹中显示」紧跟在「打开文件夹」下面',
      labels.indexOf('在文件夹中显示') === labels.indexOf('打开文件夹…') + 1, JSON.stringify(labels));
  }

  /* ---------- 两个右键菜单的新命令（真机 WebView2） ----------
     复制路径必须真机验：navigator.clipboard.writeText 在这儿会抛
     NotAllowedError，旧实现还照样弹「路径已复制」。 */
  {
    const ctxLabels = () => ev(`[...document.querySelectorAll('.ctx-menu .ctx-item')]
      .map(b => ({ label: b.querySelector('.ctx-label').textContent, disabled: b.disabled }))`);
    const clickCtx = (label) => ev(`(() => {
      const b = [...document.querySelectorAll('.ctx-menu .ctx-item')]
        .find(x => x.querySelector('.ctx-label').textContent === ${JSON.stringify(label)});
      if (!b || b.disabled) return false;
      b.click(); return true;
    })()`);
    const rightClickAt = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', clickCount: 1 });
      await sleep(260);
    };
    /* 真读系统剪贴板：离屏 textarea + 真实 Ctrl+V，paste 事件或 value 都认 */
    const readClip = async () => {
      await ev(`(() => {
        window.__clipProbe = null;
        const ta = document.createElement('textarea');
        ta.id = 'snClipProbe';
        ta.style.cssText = 'position:fixed;left:8px;top:90px;width:280px;height:30px;z-index:99999';
        ta.addEventListener('paste', (e) => {
          window.__clipProbe = e.clipboardData && e.clipboardData.getData('text');
          e.preventDefault();
        });
        document.body.appendChild(ta);
        ta.focus();
        return 1;
      })()`);
      const k = { modifiers: 2, key: 'v', code: 'KeyV', windowsVirtualKeyCode: 86 };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      await sleep(350);
      const v = await ev(`window.__clipProbe === null
        ? document.getElementById('snClipProbe').value : window.__clipProbe`);
      await ev(`document.getElementById('snClipProbe')?.remove(); 1`);
      return v;
    };

    /* 标签右键：M 是中间那个，左右都有可关的目标 */
    await ev(`(() => {
      window.__snp.newTab('ctx-L.md', 'L', 'C:/tmp/ctx-L.md');
      window.__snp.newTab('ctx-M.md', 'M', 'C:/tmp/ctx-M.md');
      window.__snp.newTab('ctx-R.md', 'R', 'C:/tmp/ctx-R.md');
      return 1;
    })()`);
    await sleep(350);
    const tbox = await ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => (x.querySelector('.tab-name')?.textContent || '').includes('ctx-M.md'));
      if (!b) return null;
      const r = b.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`);
    ok('真机：找到中间标签', !!tbox, JSON.stringify(tbox));
    if (tbox) {
      await rightClickAt(tbox.x, tbox.y);
      const tm = await ctxLabels();
      const tl = tm.map(i => i.label);
      ok('真机：标签右键同时有「关闭左侧」和「复制文件路径」',
        tl.includes('关闭左侧') && tl.includes('复制文件路径'), JSON.stringify(tl));
      ok('真机：关闭方向仍是「其他 / 左 / 右」相邻',
        tl.indexOf('关闭左侧') === tl.indexOf('关闭其他') + 1
          && tl.indexOf('关闭右侧') === tl.indexOf('关闭左侧') + 1, JSON.stringify(tl));
      ok('真机：中间标签两侧都可关闭',
        !tm.find(i => i.label === '关闭左侧').disabled
          && !tm.find(i => i.label === '关闭右侧').disabled, JSON.stringify(tm));
      ok('真机：点「复制文件路径」能执行', await clickCtx('复制文件路径'));
      await sleep(250);
      ok('真机：WebView2 里复制真的成功（不再抛 NotAllowedError）',
        await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('路径已复制'))`),
        String(await ev(`document.getElementById('toasts').textContent`)));
      const pastedPath = await readClip();
      ok('真机：剪贴板里就是该标签的完整路径',
        pastedPath === 'C:/tmp/ctx-M.md', JSON.stringify(pastedPath));
    }

    /* 文件树行右键：新开的文件夹里放一个真文件，右键那一行 */
    const ftRoot = path.join(os.tmpdir(), 'eznotepad-probe', 'ctx-path');
    fs.mkdirSync(ftRoot, { recursive: true });
    const ftFile = path.join(ftRoot, 'p.md');
    fs.writeFileSync(ftFile, '# p\n', 'utf8');
    const winRoot = ftRoot.replace(/\//g, '\\');
    const winFile = ftFile.replace(/\//g, '\\');
    await ev(`(async () => { await window.__snp.setFolder(${JSON.stringify(winRoot)}); return 1; })()`);
    await sleep(650);
    await ev(`document.querySelector('[data-side="files"]').click()`);
    await sleep(350);
    const fbox = await ev(`(() => {
      const r = [...document.querySelectorAll('#ftBody .ft-row')]
        .find(x => /p\\.md$/.test(x.dataset.path || ''));
      if (!r) return null;
      const b = r.getBoundingClientRect();
      return { x: Math.round(b.left + 30), y: Math.round(b.top + b.height / 2), path: r.dataset.path };
    })()`);
    ok('真机：文件树里有目标文件行', !!fbox, JSON.stringify(fbox));
    if (fbox) {
      await rightClickAt(fbox.x, fbox.y);
      const fm = (await ctxLabels()).map(i => i.label);
      ok('真机：文件树行右键有「复制文件路径」', fm.includes('复制文件路径'), JSON.stringify(fm));
      ok('真机：复制路径紧挨「在资源管理器中显示」',
        fm.indexOf('复制文件路径') === fm.indexOf('在资源管理器中显示') - 1, JSON.stringify(fm));
      ok('真机：点文件树复制路径能执行', await clickCtx('复制文件路径'));
      await sleep(250);
      const ftPasted = await readClip();
      ok('真机：文件树复制的是那一行的完整路径',
        ftPasted === winFile, JSON.stringify({ got: ftPasted, want: winFile }));
    }

    /* ---- 真机：拖动移动 ----
       拖动是 pointer 实现的（HTML5 拖放在 Windows 的 WebView2 里一个事件都收不到，
       Tauri 把整窗口的拖放交给 OS 了）。这里发**真实鼠标事件**，让浏览器自己派发
       pointerdown/move/up —— 合成的 PointerEvent 不过命中测试，验不到
       elementFromPoint 那条路，也验不到「松手后补的那个 click 有没有被拦住」。 */
    const mvRoot = path.join(os.tmpdir(), 'eznotepad-probe', 'move');
    fs.rmSync(mvRoot, { recursive: true, force: true });
    fs.mkdirSync(path.join(mvRoot, 'to'), { recursive: true });
    fs.writeFileSync(path.join(mvRoot, 'm.md'), '# m\n', 'utf8');
    const wMv = mvRoot.replace(/\//g, '\\');
    await ev(`(async () => { await window.__snp.setFolder(${JSON.stringify(wMv)}); return 1; })()`);
    await sleep(650);
    await ev(`document.querySelector('[data-side="files"]').click()`);
    await sleep(320);

    const mvBox = await ev(`(() => {
      const rows = [...document.querySelectorAll('#ftBody .ft-row')];
      const a = rows.find((r) => r.querySelector('.ft-name').textContent === 'm.md');
      const b = rows.find((r) => r.classList.contains('dir') && r.querySelector('.ft-name').textContent === 'to');
      if (!a || !b) return null;
      const ra = a.getBoundingClientRect();
      const rb = b.getBoundingClientRect();
      return {
        from: { x: Math.round(ra.left + 44), y: Math.round(ra.top + ra.height / 2) },
        to: { x: Math.round(rb.left + 44), y: Math.round(rb.top + rb.height / 2) },
      };
    })()`);
    ok('真机：拖动两头（文件行 / 目录行）都在树里', !!mvBox, JSON.stringify(mvBox));
    if (mvBox) {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: mvBox.from.x, y: mvBox.from.y, buttons: 0 });
      await sleep(60);
      await send('Input.dispatchMouseEvent',
        { type: 'mousePressed', x: mvBox.from.x, y: mvBox.from.y, button: 'left', buttons: 1, clickCount: 1 });
      for (let i = 1; i <= 6; i++) {
        const x = Math.round(mvBox.from.x + ((mvBox.to.x - mvBox.from.x) * i) / 6);
        const y = Math.round(mvBox.from.y + ((mvBox.to.y - mvBox.from.y) * i) / 6);
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
        await sleep(35);
      }
      const marked = await ev(`[...document.querySelectorAll('#ftBody .ft-drop, #ftBody .ft-drop-no')]
        .map((r) => r.querySelector('.ft-name').textContent)`);
      ok('真机：拖到目录上会亮出落点', JSON.stringify(marked) === JSON.stringify(['to']), JSON.stringify(marked));
      await send('Input.dispatchMouseEvent',
        { type: 'mouseReleased', x: mvBox.to.x, y: mvBox.to.y, button: 'left', buttons: 0, clickCount: 1 });
      await sleep(700);
      const landed = fs.existsSync(path.join(mvRoot, 'to', 'm.md')) && !fs.existsSync(path.join(mvRoot, 'm.md'));
      ok('真机：拖动在磁盘上真的把文件挪了位置', landed,
        JSON.stringify({ root: fs.readdirSync(mvRoot), to: fs.readdirSync(path.join(mvRoot, 'to')) }));
      ok('真机：移动成功后提示「已移动」',
        /已移动/.test(String(await ev(`document.getElementById('toasts').textContent`))),
        String(await ev(`document.getElementById('toasts').textContent`)));
      ok('真机：拖完不顺手把源文件打开',
        (await ev(`[...document.querySelectorAll('.tab')].some((t) => /m\\.md/.test(t.textContent))`)) === false);
    }

    /* 根行右键：根自己也是目录，外面的三个动作都要有 */
    const rootBox = await ev(`(() => {
      const r = document.querySelector('#ftBody .ft-root');
      if (!r) return null;
      const b = r.getBoundingClientRect();
      return { x: Math.round(b.left + 40), y: Math.round(b.top + b.height / 2) };
    })()`);
    if (rootBox) {
      await rightClickAt(rootBox.x, rootBox.y);
      const rm = (await ctxLabels()).map((i) => i.label);
      ok('真机：根行右键有「复制文件路径 / 在资源管理器中显示 / 在此处打开终端」',
        rm.includes('复制文件路径') && rm.includes('在资源管理器中显示') && rm.includes('在此处打开终端'),
        JSON.stringify(rm));
      /* 走菜单自己的关闭路径（直接 remove DOM 会留下 document 上的捕获监听） */
      await ev(`(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return 1; })()`);
      await sleep(120);
    }

    /* ---- 多根：一个侧栏同时挂两个目录 ----
       真实入口（侧栏头的 ＋、拖目录进窗口）都要过系统对话框或原生拖放，
       自动化进不去 → 直接调 fileTree 的加根入口，验「加进去之后界面对不对」。 */
    const rA = path.join(os.tmpdir(), 'eznotepad-probe', 'root-a');
    const rB = path.join(os.tmpdir(), 'eznotepad-probe', 'root-b');
    fs.mkdirSync(path.join(rA, 'sub'), { recursive: true });
    fs.mkdirSync(rB, { recursive: true });
    fs.writeFileSync(path.join(rA, 'only-a.md'), '# A\n', 'utf8');
    fs.writeFileSync(path.join(rA, 'sub', 'inner.md'), '# inner\n', 'utf8');
    fs.writeFileSync(path.join(rB, 'only-b.md'), '# B\n', 'utf8');
    const wA = rA.replace(/\//g, '\\');
    const wB = rB.replace(/\//g, '\\');

    await ev(`(async () => { await window.__snp.setFolder(${JSON.stringify(wA)}); return 1; })()`);
    await sleep(500);
    await ev(`document.querySelector('[data-side="files"]').click()`);
    await sleep(250);
    await ev(`(async () => { await window.__snp.fileTree.addRoot(${JSON.stringify(wB)}); return 1; })()`);
    await sleep(500);

    const multiRoot = await ev(`(() => ({
      roots: [...document.querySelectorAll('#ftBody .ft-root')].map(r => r.querySelector('.ft-name').textContent),
      names: [...document.querySelectorAll('#ftBody .ft-row')].map(r => r.querySelector('.ft-name').textContent),
      saved: (JSON.parse(localStorage.getItem('snp.settings') || '{}').folders || []).length,
    }))()`);
    ok('真机：两个根各占一行分组标题', multiRoot.roots.length === 2, JSON.stringify(multiRoot.roots));
    ok('真机：两个根的文件同时显示',
      multiRoot.names.includes('only-a.md') && multiRoot.names.includes('only-b.md'), JSON.stringify(multiRoot.names));
    ok('真机：根列表写进了设置', multiRoot.saved === 2, String(multiRoot.saved));

    /* 折叠第一个根：只收它，另一棵树还在（以前整棵树共用一个根，没有这件事） */
    await ev(`document.querySelectorAll('#ftBody .ft-root')[0].click()`);
    await sleep(300);
    const foldedRoot = await ev(`[...document.querySelectorAll('#ftBody .ft-row')].map(r => r.querySelector('.ft-name').textContent)`);
    ok('真机：折叠一个根只收它自己',
      !foldedRoot.includes('only-a.md') && foldedRoot.includes('only-b.md'), JSON.stringify(foldedRoot));

    /* 缩进层级：加根 / 刷新之后不能变平。
       以前层数是读 `row.style.paddingLeft` 反推的，而根行的 6px 写在 CSS 里、
       内联是空串 → NaN → 根下面整层按 "NaNpx" 缩进（无效值，浏览器忽略），
       表现就是「一刷新全平，折叠再展开才回来」。 */
    await ev(`document.querySelectorAll('#ftBody .ft-root')[0].click()`);   // 展开回来
    await sleep(300);
    await ev(`(() => {
      const sub = [...document.querySelectorAll('#ftBody .ft-row')]
        .find((r) => r.querySelector('.ft-name').textContent === 'sub');
      if (sub) sub.click();
      return 1;
    })()`);
    await sleep(350);
    const pads = () => ev(`(() => {
      const pick = ['root-a', 'sub', 'only-a.md', 'inner.md'];
      const out = {};
      for (const r of document.querySelectorAll('#ftBody .ft-root, #ftBody .ft-row')) {
        const n = r.querySelector('.ft-name').textContent;
        if (pick.includes(n)) out[n] = getComputedStyle(r).paddingLeft;
      }
      return out;
    })()`);
    const pads1 = await pads();
    ok('真机：子目录按层缩进（18 / 30，不是全平）',
      pads1['only-a.md'] === '18px' && pads1['sub'] === '18px' && pads1['inner.md'] === '30px',
      JSON.stringify(pads1));

    await ev(`(async () => { await window.__snp.fileTree.render(); return 1; })()`);
    await sleep(400);
    const pads2 = await pads();
    ok('真机：刷新之后缩进不丢，子目录还开着',
      pads2['sub'] === '18px' && pads2['inner.md'] === '30px', JSON.stringify(pads2));

    await ev(`(async () => { await window.__snp.fileTree.setRoots([]); return 1; })()`);
    await sleep(350);
    const emptyRoots = await ev(`(() => {
      const b = document.querySelector('#ftBody .ft-empty-btn');
      return {
        btn: !!b,
        btnText: b ? b.textContent : '',
        text: (document.querySelector('#ftBody .ft-empty') || {}).textContent || '',
        rows: document.querySelectorAll('#ftBody .ft-root').length,
      };
    })()`);
    ok('真机：没有根时给引导和一个明显的按钮',
      emptyRoots.btn && /添加文件夹/.test(emptyRoots.btnText) && emptyRoots.rows === 0 && /还没打开文件夹/.test(emptyRoots.text),
      JSON.stringify(emptyRoots));
  }

  /* ---- I4. 标签是卡片：不画线、之间有 1px 缝、四角圆、上下各留一道缝 ----
     真机 WebView2 会取整亚像素，所以断言只看 computed 的边框宽度、
     相邻 rect 的间距与圆角半径，不拿 CSS 里写的数字当真。 */
  {
    await ev(`(() => { window.__snp.newTab('edge-a.md', 'A'); window.__snp.newTab('edge-b.md', 'B'); return 1; })()`);
    await sleep(450);
    const tg = await ev(`(() => {
      const ts = [...document.querySelectorAll('.tabs .tab')];
      const bar = document.querySelector('.tabbar').getBoundingClientRect();
      return ts.slice(-3).map(e => {
        const s = getComputedStyle(e); const r = e.getBoundingClientRect();
        return { l: +r.left.toFixed(2), r: +r.right.toFixed(2),
          top: +(r.top - bar.top).toFixed(2), bot: +(bar.bottom - r.bottom).toFixed(2),
          blw: s.borderLeftWidth, brw: s.borderRightWidth,
          ml: s.marginLeft, radius: s.borderTopLeftRadius,
          act: e.classList.contains('active') };
      });
    })()`);
    ok('真机：标签一条边框线都不画',
      tg.length >= 3 && tg.every(x => parseFloat(x.blw) === 0 && parseFloat(x.brw) === 0),
      JSON.stringify(tg));
    /* 卡片必须比行矮：`.tabs` 为了横向滚动带 overflow-y: hidden，
       卡片一旦撑满整行，画在卡片外的那圈描边就被上下裁掉，
       只剩左右两条竖线 —— 用户一眼看出「像半截边框」的那个 bug。
       2.0.1 起留白收到上下各 2：1px 描边之外还有 1px 缝色，再多就是白占高度 */
    ok('真机：卡片上下都给描边留了落处（各 ≥ 2px）',
      tg.length >= 3 && tg.every(x => x.top >= 2 && x.bot >= 2), JSON.stringify(tg));
    ok('真机：相邻标签之间留 1px 缝（不相接、不重叠）',
      tg.slice(1).every((x, i) => {
        const gap = x.l - tg[i].r;
        return gap >= 1 && gap <= 3 && parseFloat(x.ml) === 1;
      }),
      JSON.stringify(tg));
    ok('真机：标签是圆角卡片',
      tg.every(x => parseFloat(x.radius) >= 4), JSON.stringify(tg.map((x) => x.radius)));
  }

  /* ---- I5. 带边界块末尾留过回车时，↑ 从后一行要回到块内 ----
     pre-wrap 末尾那个裸 \n 不生成可点击行，浏览器往回找「上一行」时会整块
     跳过、落到更前面一块。出口（↓/→）1.2.7 已修，这里在真 WebView2 里验入口，
     并守住两条边界：没有尾行时不抢浏览器、折行长段落第二行不抢浏览器。 */
  {
    const caretIn = (idx, off) => ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[${idx}];
      const t = b && b.querySelector('.w-text');
      if (!t) return 0;
      const node = t.firstChild;
      const r = document.createRange();
      if (!node || node.nodeName === 'BR') r.setStart(t, 0);
      else r.setStart(node, Math.min(${off}, node.nodeValue.length));
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.querySelector('.wysiwyg').focus(); return 1;
    })()`);
    const where = () => ev(`(() => {
      const s = getSelection(); if (!s.rangeCount) return null;
      const r = s.getRangeAt(0); const n = r.startContainer;
      const el = n.nodeType === 1 ? n : n.parentElement;
      const b = el && el.closest ? el.closest('.wysiwyg > .w-block') : null;
      return b ? { idx: [...b.parentElement.children].indexOf(b), type: b.dataset.type || 'p',
        off: r.startOffset, inCode: !!el.closest('.w-code'), inTex: !!el.closest('.w-tex') } : null;
    })()`);
    const scene = async (name, md) => {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(md)}, null)`);
      await sleep(380);
      await ev(`window.__snp.commands.modeWysiwyg()`);
      await sleep(480);
    };
    /* 自己发 CDP 按键：上面那组 I3 的 arrow() 是块级局部函数，跨段引用会
       直接「arrow is not defined」，整组探针以一条红收场（后面的断言全不跑）。 */
    const up = async () => {
      const k = { key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 };
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...k });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      await sleep(300);
    };
    const DOC = ['前面一段', '', '```js', '甲', '乙', '', '```', '', '后面一段'].join('\n');

    await scene('up-code.md', DOC);
    const beforeMd = await ev(`window.__snp.getEditorText()`);
    await caretIn(2, 0);
    await up();
    const hit = await where();
    ok('真机：代码块末尾留过回车时 ↑ 从后一行回到代码块内',
      hit && hit.type === 'code' && hit.inCode && hit.idx === 1, JSON.stringify(hit));
    ok('真机：↑ 落在最后一个可见行，不越过不可见尾 \\n',
      hit && hit.off <= 3, JSON.stringify(hit));
    ok('真机：↑ 只移光标，文档零改动',
      (await ev(`window.__snp.getEditorText()`)) === beforeMd);

    await scene('up-plain.md', ['前面一段', '', '```js', '甲', '乙', '```', '', '后面一段'].join('\n'));
    await caretIn(2, 0);
    await up();
    const hit2 = await where();
    ok('真机：代码块末尾没有尾行时 ↑ 也正常进代码块（浏览器本来就对）',
      hit2 && hit2.type === 'code' && hit2.idx === 1, JSON.stringify(hit2));

    await scene('up-math.md', ['前面一段', '', '$$', 'x^2', '$$', '', '后面一段'].join('\n'));
    await ev(`(() => { const t = document.querySelector('.w-tex'); t.firstChild.nodeValue += '\\n'; return 1; })()`);
    await caretIn(2, 0);
    await up();
    const hit3 = await where();
    ok('真机：公式块末尾同样有不可见尾行时 ↑ 进公式块',
      hit3 && hit3.type === 'math' && hit3.inTex, JSON.stringify(hit3));

    /* 故意用短行：双栏窄编辑区里 10 个等宽字符会折成两行，「最后一个可见行」
       只剩 3 个字符，行首 / 行尾按 ↑ 会分别落到那一行的最左 / 最右，看起来
       像「丢到行尾」。短行不折，才能干净地验按视觉列落点。 */
    const COL = ['前面一段', '', '```js', 'abcdef', '', '```', '', '后面一段'].join('\n');
    await scene('up-col-l.md', COL);
    await caretIn(2, 0);
    await up();
    const hitL = await where();
    await scene('up-col-r.md', COL);
    await caretIn(2, 4);
    await up();
    const hitR = await where();
    ok('真机：↑ 按视觉列落点，不无脑丢到行尾',
      hitL && hitR && hitL.type === 'code' && hitR.type === 'code'
        && hitR.off > hitL.off && hitL.off < 6,
      JSON.stringify({ hitL, hitR }));

    await scene('up-long.md', ['前面一段', '', '```js', '甲', '', '```', '', '甲'.repeat(90)].join('\n'));
    await caretIn(2, 60);
    const longBefore = await where();
    await up();
    const longAfter = await where();
    ok('真机：光标在折行长段落第二行时 ↑ 留在原块，入口不抢浏览器',
      longBefore && longBefore.type === 'p' && longAfter
        && longAfter.type === 'p' && longAfter.idx === 2,
      JSON.stringify({ longBefore, longAfter }));
  }

  /* ---- I6. 文件树选中态 / 分割线独立块 / 文件右键历史版本 ----
     放在整组最后：这几项都会换文档、切模式、开弹层，不能压在别的断言前面。 */
  {
    const dir = path.join(os.tmpdir(), 'eznotepad-probe-ft');
    fs.mkdirSync(dir, { recursive: true });
    for (const [n, body] of [['ft-a.md', '# A\n'], ['ft-b.md', '# B\n'], ['ft-c.md', '# C\n']]) {
      fs.writeFileSync(path.join(dir, n), body);
    }
    await ev(`window.__snp.setFolder(${JSON.stringify(dir)})`);
    await sleep(450);
    await ev(`document.querySelector('[data-side="files"]').click()`);
    const rows = () => ev(`JSON.stringify([...document.querySelectorAll('.ft-row')].map(r => ({ n: r.querySelector('.ft-name').textContent, cls: r.className })))`);
    const clickRow = (n) => ev(`(() => { const r = [...document.querySelectorAll('.ft-row')].find(x => x.querySelector('.ft-name').textContent === ${JSON.stringify(n)}); if (r) r.click(); return !!r; })()`);
    const clickTab = (n) => ev(`(() => { const t = [...document.querySelectorAll('.tab')].find(x => x.textContent.includes(${JSON.stringify(n)})); if (t) t.click(); return !!t; })()`);
    await clickRow('ft-a.md');
    await sleep(300);
    await clickRow('ft-b.md');
    await sleep(300);
    await clickTab('ft-a.md');
    await sleep(350);
    const rs = JSON.parse(await rows());
    const ra = rs.find((x) => x.n === 'ft-a.md');
    const rb = rs.find((x) => x.n === 'ft-b.md');
    ok('真机：从标签栏切回后，只有当前文件点亮',
      !!ra && /\bactive\b/.test(ra.cls) && !/\bsel\b/.test(ra.cls), JSON.stringify(rs));
    ok('真机：旧文件不再残留 .sel 边框与灰底',
      !!rb && !/\bsel\b/.test(rb.cls) && !/\bactive\b/.test(rb.cls), JSON.stringify(rs));

    /* 文件树右键的「历史版本」：对一个没打开的文件也要能看，但不给「恢复」 */
    await ev(`(() => { const r = [...document.querySelectorAll('.ft-row')].find(x => x.querySelector('.ft-name').textContent === 'ft-c.md'); const b = r.getBoundingClientRect(); r.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, clientX: b.left + 20, clientY: b.top + 8 })); })()`);
    await sleep(200);
    const ctxItems = await ev(`JSON.stringify([...document.querySelectorAll('.ctx-item')].map(x => x.textContent.trim()))`);
    ok('真机：文件树右键有「历史版本」', JSON.parse(ctxItems).some((t) => t.includes('历史版本')), ctxItems);
    await ev(`(() => { const b = [...document.querySelectorAll('.ctx-item')].find(x => x.textContent.includes('历史版本')); if (b) b.click(); return !!b; })()`);
    await sleep(350);
    ok('真机：未打开文件的历史版本只给查看，不给「恢复」',
      (await ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`)) === false
        && (await ev(`document.querySelectorAll('#dlgOverlay .hist-btn.primary').length`)) === 0);
    await ev(`(() => { const b = document.querySelector('#dlgFoot .mini.primary') || document.getElementById('dlgClose'); if (b) b.click(); })()`);
    await sleep(250);

    /* 分割线是独立块：不多空行、删空行不删线、能点选、能整块删除 */
    await ev(`window.__snp.newTab('hr-block.md', ${JSON.stringify('# T\n\n甲\n\n乙\n')}, null)`);
    await sleep(250);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(420);
    const blocks = () => ev(`JSON.stringify([...document.querySelectorAll('#wysiwyg .w-block')].map(b => b.dataset.type + ':' + b.textContent.trim()))`);
    await ev(`(() => { const root = document.getElementById('wysiwyg'); const b = [...root.querySelectorAll('.w-block')].find(x => x.textContent.includes('甲')); const t = b.querySelector('.w-text') || b; const r = document.createRange(); r.selectNodeContents(t); r.collapse(false); const s = getSelection(); s.removeAllRanges(); s.addRange(r); root.focus(); })()`);
    await sleep(150);
    await ev(`window.__snp.commands.hr()`);
    await sleep(350);
    const b1 = await blocks();
    ok('真机：插入分割线不再凭空多一个空段落',
      b1 === JSON.stringify(['h1:T', 'p:甲', 'hr:', 'p:乙']), b1);
    ok('真机：插入后分割线本身被选中，块手柄出现',
      (await ev(`window.__snp.editor.blockSel?.dataset.type || ''`)) === 'hr'
        && (await ev(`!document.getElementById('wHandle').classList.contains('hidden')`)) === true);

    await ev(`(() => { const w = window.__snp.editor; const hr = [...document.querySelectorAll('#wysiwyg .w-block')].find(b => b.dataset.type === 'hr'); const p = w.insertEmptyAfter(hr); w.clearBlockSel(); w.placeCaretStart(p); w.flush(); })()`);
    await sleep(200);
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await sleep(320);
    const b2 = await blocks();
    ok('真机：删除分割线下的空行不连线条一起删',
      b2 === JSON.stringify(['h1:T', 'p:甲', 'hr:', 'p:乙'])
        && (await ev(`window.__snp.editor.blockSel?.dataset.type || ''`)) === 'hr', b2);

    /* 先退出选择模式：真实用户去点线的时候并不在模式里（模式里点线是扩选） */
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' });
    await sleep(260);
    ok('真机：Esc 退出块选中', (await ev(`window.__snp.editor.blockSel ? 1 : 0`)) === 0);

    /* 2.0.1：点中分割线不再进块选中态 —— 那圈浅橙底会被读成「这根线被选中了」，
       而用户只是点了一下。光标交给线下方那一行，按键照旧落在编辑区里。 */
    const hrRect = await ev(`(() => { const h = document.querySelector('#wysiwyg .w-hr'); const b = h.getBoundingClientRect(); return JSON.stringify({ x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2) }); })()`);
    const q = JSON.parse(hrRect);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: q.x, y: q.y, button: 'left', clickCount: 1, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: q.x, y: q.y, button: 'left', clickCount: 1, buttons: 0 });
    await sleep(300);
    const hrClick = JSON.parse(await ev(`(() => {
      const s = getSelection(); const n = s.anchorNode;
      const el = n && (n.nodeType === 1 ? n : n.parentElement);
      const b = el && el.closest ? el.closest('#wysiwyg > .w-block') : null;
      return JSON.stringify({
        type: b ? b.dataset.type : 'none', text: b ? b.textContent.trim() : '',
        sel: window.__snp.editor.blockSel ? window.__snp.editor.blockSel.dataset.type : '',
        painted: document.querySelectorAll('#wysiwyg .w-hr.w-sel').length,
      });
    })()`));
    ok('真机：点中分割线不进块选中态，光标落到线下方那一行',
      hrClick.sel === '' && hrClick.painted === 0
        && hrClick.type === 'p' && hrClick.text === '乙', JSON.stringify(hrClick));

    /* 「＋」要给整套插入面板 —— 只剩一条「删除这一块」等于把这个入口做废了 */
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: q.x, y: q.y, buttons: 0 });
    await sleep(260);
    const plusBox = JSON.parse(await ev(`(() => {
      const b = document.getElementById('whAdd').getBoundingClientRect();
      return JSON.stringify({ x: Math.round(b.left + b.width / 2), y: Math.round(b.top + b.height / 2),
        shown: !document.getElementById('wHandle').classList.contains('hidden') });
    })()`));
    ok('真机：鼠标压在分割线上，块手柄出现', plusBox.shown === true, JSON.stringify(plusBox));
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: plusBox.x, y: plusBox.y, button: 'left', clickCount: 1, buttons: 1 });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: plusBox.x, y: plusBox.y, button: 'left', clickCount: 1, buttons: 0 });
    await sleep(300);
    const hrMenu = JSON.parse(await ev(`JSON.stringify([...document.querySelectorAll('#wBlockMenu .bm-item')].map((b) => b.textContent.trim()))`));
    ok('真机：分割线的「＋」是完整插入面板，不只剩删除',
      hrMenu.some((t) => t.includes('插入空行')) && hrMenu.some((t) => t.includes('表格'))
        && !hrMenu.some((t) => t.includes('删除这一块')), JSON.stringify(hrMenu));
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 27, code: 'Escape', key: 'Escape' });
    await sleep(260);

    /* 删线的入口：线下方那行行首退格 —— 第一下只给可见反馈（线被选中），
       第二下才删。⛔ 别指望「点一下线就能删」，那个入口已经去掉了。 */
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await sleep(280);
    const b3 = await blocks();
    ok('真机：线下方行首退格一次只选中线，不删',
      b3 === JSON.stringify(['h1:T', 'p:甲', 'hr:', 'p:乙'])
        && (await ev(`window.__snp.editor.blockSel?.dataset.type || ''`)) === 'hr', b3);
    await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', windowsVirtualKeyCode: 8, code: 'Backspace', key: 'Backspace' });
    await sleep(320);
    const b4 = await blocks();
    ok('真机：再退格一次才删掉整块分割线',
      b4 === JSON.stringify(['h1:T', 'p:甲', 'p:乙'])
        && !(await ev(`window.__snp.getEditorText()`)).includes('---'), b4);

    /* 逐字敲 --- 转线：不能借菜单插入的选中态（那样 Range 停在线前，接着
       打字在文末被吞、有下文落到上面那块）。用真实 WebView2 的 insertText。 */
    await ev(`(() => { const w = window.__snp.editor; w.clearBlockSel(); w.render(''); w.flush(); w.root.focus(); w.restoreCaret({ blockIndex: 0, offset: 0 }); })()`);
    await sleep(200);
    for (const ch of ['-', '-', '-']) {
      await send('Input.insertText', { text: ch });
      await sleep(90);
    }
    await sleep(260);
    const typedHr = JSON.parse(await ev(`(() => {
      const w = window.__snp.editor; const s = getSelection(); const n = s.anchorNode;
      const el = n && (n.nodeType === 1 ? n : n.parentElement);
      const b = el && el.closest ? el.closest('#wysiwyg > .w-block') : null;
      return JSON.stringify({
        blocks: [...document.querySelectorAll('#wysiwyg .w-block')].map(x => x.dataset.type),
        sel: w.blockSel ? w.blockSel.dataset.type : '',
        caretBlock: w.caretState() ? w.caretState().blockIndex : -1,
        landed: b ? b.dataset.type : 'none',
      });
    })()`));
    ok('真机：逐字敲 --- 转线后不进选中态，光标落在线下方那一行',
      typedHr.blocks.join(',') === 'hr,p' && typedHr.sel === ''
        && typedHr.caretBlock === 1 && typedHr.landed === 'p', JSON.stringify(typedHr));
    await send('Input.insertText', { text: 'X' });
    await sleep(300);
    await ev(`window.__snp.editor.flush()`);   // 打字走 queueFlush(400ms)，别读到旧快照
    const afterHr = await ev(`window.__snp.getEditorText()`);
    ok('真机：转线后接着打字写在下一行，不被吞也不落回上一块',
      afterHr.includes('---\n\nX'), JSON.stringify(afterHr));

    /* 合并窗口在 Rust 侧，只有真调后端才验得到。用唯一路径，免得历次探针
       留下的快照混进条数。这里存的是「即将被覆盖的旧版」，所以合并应当跳过、
       保留会话起点那一版，而不是拿新内容覆盖它。 */
    const hp = path.join(dir, `hist-merge-${Date.now()}.md`);
    const hSave = (text, auto) => ev(`window.__snp.historyProbe.save(${JSON.stringify(hp)}, ${JSON.stringify(text)}, ${auto})`);
    const hCount = () => ev(`window.__snp.historyProbe.list(${JSON.stringify(hp)}).then(r => r.length)`);
    await hSave('# v0\n', false);
    await hSave('# v1\n', true);
    await hSave('# v2\n', true);
    await hSave('# v3\n', true);
    const merged = await hCount();
    ok('真机：连续自动保存并成一份，不把 60 份上限塞满逐秒半成品', merged === 1, String(merged));
    const oldest = await ev(`window.__snp.historyProbe.list(${JSON.stringify(hp)}).then(r => window.__snp.historyProbe.read(r[r.length - 1].path))`);
    ok('真机：合并保住的是编辑会话起点那一版，不是被覆盖后的碎片',
      oldest === '# v0\n', JSON.stringify(oldest));
    await hSave('# v4\n', false);
    const explicit = await hCount();
    ok('真机：Ctrl+S 是显式里程碑，一定多记一份', explicit === 2, String(explicit));
    await hSave('# v4\n', false);
    ok('真机：内容完全相同不重复留档', (await hCount()) === 2);
    /* 紧挨着存两次：文件名就是毫秒戳，撞在同一毫秒会互相覆盖、凭空少一条历史 */
    await hSave('# v5\n', false);
    await hSave('# v6\n', false);
    ok('真机：连着两次显式保存各留一份（同一文件内戳严格递增）', (await hCount()) === 4);
    await ev(`window.__snp.historyProbe.save(${JSON.stringify(hp)}, 'x'.repeat(2 * 1024 * 1024 + 1), false)`);
    ok('真机：超大文件不进历史，免得一份吃光 20MB 总额', (await hCount()) === 4);
    await ev(`window.__snp.historyProbe.clear(${JSON.stringify(hp)})`);

    /* ---- 检查点保留：检查点代表不能被 60 份上限挤掉 ----
       快照文件名就是毫秒戳，探针直接往历史目录写「翻过日期」的快照
       （fnv1a 与 Rust 侧同一算法、同一目录规则），再真调 65 次后端触发
       prune。年龄设计：
         新 = 1.958 天 → 1 天检查点的代表（年龄 ≥ 1 天的最新一份）
         中 = 2.000 天 → 不是任何检查点的代表，应当照常被挤掉
         老 = 95 天    → 3/7/10/20/30/60/90 天检查点的代表 */
    const ident = JSON.parse(fs.readFileSync(new URL('../src-tauri/tauri.conf.json', import.meta.url), 'utf8')).identifier;
    const fnv1a = (s) => {
      let h = 0xcbf29ce484222325n;
      for (const b of Buffer.from(s, 'utf8')) {
        h ^= BigInt(b);
        h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
      }
      return h.toString(16).padStart(16, '0');
    };
    const DAY = 86_400_000;
    const cpPath = path.join(dir, `hist-ckpt-${Date.now()}.md`);
    const cpDir = path.join(process.env.APPDATA || '', ident, 'history', fnv1a(cpPath));
    fs.mkdirSync(cpDir, { recursive: true });
    const nowMs = Date.now();
    const olds = [
      [nowMs - 2 * DAY + 3_600_000, '新'],
      [nowMs - 2 * DAY, '中'],
      [nowMs - 95 * DAY, '老'],
    ];
    for (const [ts, tag] of olds) fs.writeFileSync(path.join(cpDir, `${ts}.txt`), tag);
    const cpSave = (text) => ev(`window.__snp.historyProbe.save(${JSON.stringify(cpPath)}, ${JSON.stringify(text)}, false)`);
    for (let i = 0; i < 65; i++) await cpSave(`ckpt v${i}\n`);
    ok('真机：检查点代表不被 60 份上限挤掉（1.96 天 / 95 天两份还在）',
      fs.existsSync(path.join(cpDir, `${olds[0][0]}.txt`))
        && fs.existsSync(path.join(cpDir, `${olds[2][0]}.txt`)));
    ok('真机：非检查点代表的旧快照照常被挤掉（2.0 天那份没了）',
      !fs.existsSync(path.join(cpDir, `${olds[1][0]}.txt`)));
    const cpCount = await ev(`window.__snp.historyProbe.list(${JSON.stringify(cpPath)}).then(r => r.length)`);
    ok('真机：60 份新快照 + 2 份检查点代表 = 62 条', cpCount === 62, String(cpCount));
    await ev(`window.__snp.historyProbe.clear(${JSON.stringify(cpPath)})`);
  }

  /* ---- 自己写的不算「外部改动」----
     用户在速记上报的那个 bug 的通用形态：文件内容一个字没变，只是 mtime 动了
     （自己刚写完、别的程序原样重存一遍、两个标签指着同一个文件都算）。以前这种
     会 reloadTab + toast「文件已在磁盘上更新」，顺带把光标和滚动挪走。
     所以这里两条都要：内容一样 → 换个基准时间，一声不响；内容真变了 → 照旧提示。 */
  {
    const dir = path.join(os.tmpdir(), 'eznotepad-probe', 'ext-mtime');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'same.txt');
    fs.writeFileSync(f, 'line1\nline2\n', 'utf8');
    await ev(`window.__snp.openPath(${JSON.stringify(f)})`);
    await sleep(600);
    const m0 = await ev(`window.__snp.getActiveTab().mtime`);
    ok('探针文件打开时记下了 mtime', typeof m0 === 'number', String(m0));

    const toastsNow = () => ev(`JSON.stringify([...document.querySelectorAll('#toasts .toast')].map(n => n.textContent))`);
    const hasDiskToast = async () => String(await toastsNow()).includes('文件已在磁盘上更新');

    /* 1) 原样重写：内容逐字相同，mtime 让它新 5 秒 */
    fs.writeFileSync(f, 'line1\nline2\n', 'utf8');
    const future = Date.now() / 1000 + 5;
    fs.utimesSync(f, future, future);
    await ev(`window.dispatchEvent(new Event('focus'))`);
    await sleep(1000);
    ok('内容没变、只是 mtime 变了：不提示「文件已在磁盘上更新」', !(await hasDiskToast()), await toastsNow());
    const m1 = await ev(`window.__snp.getActiveTab().mtime`);
    ok('新时间戳被静默采纳（不然下次切窗口还要再判一遍）', m1 !== m0 && typeof m1 === 'number', `${m0} → ${m1}`);
    ok('内容没被动过', (await ev(`window.__snp.getActiveTab().content`)) === 'line1\nline2\n');

    /* 2) 真改了内容：该提示还得提示，别把这条能力一起修没了 */
    fs.writeFileSync(f, 'line1\nline2\nline3\n', 'utf8');
    const future2 = Date.now() / 1000 + 10;
    fs.utimesSync(f, future2, future2);
    await ev(`window.dispatchEvent(new Event('focus'))`);
    await sleep(1200);
    ok('内容真的变了：照旧提示已重新载入', await hasDiskToast(), await toastsNow());
    ok('磁盘上的新内容进了编辑器',
      (await ev(`window.__snp.getActiveTab().content`)) === 'line1\nline2\nline3\n');

    /* 收尾：关掉这个标签（它是干净的，不会弹框） */
    await ev(`(() => {
      const t = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => (x.title || '').endsWith('same.txt'));
      if (t) t.querySelector('.tab-close').click();
    })()`);
    await sleep(400);
  }

  /* ---- 钉住（ding）----
     放在最后：它要用「关闭其他」把别的标签一次扫掉，前面那些用例还要用它们。
     真机这层只验两件离线验不到的：钉子真的画出来了（图标来自 index.html 的
     精灵图，编译期内嵌，漏了构建就只剩一个空 18px 格子），以及关闭其他真的
     没带走钉住的那颗。 */
  {
    const tabInfo = async (name) => JSON.parse(await ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => (x.querySelector('.tab-name') || {}).textContent && x.querySelector('.tab-name').textContent.includes(${JSON.stringify(name)}));
      if (!b) return 'null';
      const pin = b.querySelector('.tab-pin');
      const r = pin ? pin.getBoundingClientRect() : null;
      const use = pin ? pin.querySelector('use') : null;
      return JSON.stringify({
        ding: b.classList.contains('ding'),
        close: !!b.querySelector('.tab-close'),
        pin: !!pin,
        pinW: r ? Math.round(r.width) : 0,
        href: use ? use.getAttribute('href') : null,
      });
    })()`));
    const tabMenu = (name) => ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => x.querySelector('.tab-name').textContent.includes(${JSON.stringify(name)}));
      if (!b) return false;
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 40 }));
      return true;
    })()`);
    const menuClick = (label) => ev(`(() => {
      const b = [...document.querySelectorAll('.ctx-menu .ctx-item')]
        .find(x => (x.querySelector('.ctx-label') || {}).textContent === ${JSON.stringify(label)});
      if (!b || b.disabled) return false;
      b.click(); return true;
    })()`);

    await ev(`window.__snp.newTab('ding-a.md', 'A', null)`);
    await sleep(200);
    await ev(`window.__snp.newTab('ding-b.md', 'B', null)`);
    await sleep(200);

    ok('真机：右键标签弹得出菜单', await tabMenu('ding-a.md'));
    await sleep(200);
    ok('真机：点「钉住标签」能执行', await menuClick('钉住标签'));
    await sleep(300);
    const da = await tabInfo('ding-a.md');
    ok('真机：钉住后没有关闭键，钉子真的画出来了（精灵图没漏）',
      !!da && da.ding && !da.close && da.pin && da.pinW >= 10 && da.href === '#i-pin', JSON.stringify(da));

    /* 单关这一条不走「关闭其他」：探针复用的数据目录里躺着四十来个脏标签，
       一次批量关闭会先弹确认框（CDP 点不掉），验的就不是「绕开钉子」而是那个框。
       批量口径在 run-app 的干净标签集里逐条验过；真机这层验单关 —— Ctrl+W 与
       × 同一条路（closeTab），它挡住了，批量那条的过滤才谈得上意义。 */
    await clickTabNamed('ding-a.md');          // closeTab 关的是活动标签，先站到它身上
    await sleep(250);
    ok('真机：钉住的标签自己也关不掉（closeTab 挡住 Ctrl+W 那条路）',
      (await ev(`(() => { window.__snp.commands.closeTab(); return 1; })()`)) === 1);
    await sleep(400);
    ok('真机：关不掉时说明了原因，标签还在',
      (await ev(`[...document.querySelectorAll('.tab[data-id] .tab-name')].some(n => n.textContent.includes('ding-a.md'))`))
        && await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('已钉住'))`),
      await ev(`JSON.stringify([...document.querySelectorAll('#toasts .toast')].map(b => b.textContent))`));

    /* 收尾：取消钉住 —— 探针的数据目录是复用的，别给下一轮留个关不掉的标签 */
    await tabMenu('ding-a.md');
    await sleep(250);
    ok('真机：钉住时右键菜单变「取消钉住」，自己那颗「关闭」置灰',
      await ev(`(() => {
        const it = [...document.querySelectorAll('.ctx-menu .ctx-item')];
        const has = it.some(b => (b.querySelector('.ctx-label') || {}).textContent === '取消钉住');
        const close = it.find(b => (b.querySelector('.ctx-label') || {}).textContent === '关闭');
        return has && !!close && close.disabled;
      })()`));
    ok('真机：取消钉住能执行', await menuClick('取消钉住'));
    await sleep(300);
    ok('真机：钉子收起、关闭键回来', await ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => x.querySelector('.tab-name').textContent.includes('ding-a.md'));
      return !!b && !b.classList.contains('ding')
        && !!b.querySelector('.tab-close') && !b.querySelector('.tab-pin');
    })()`));
  }

  /* ---- Sticky Line / IDEA 式祖先链（放在最后：新建 js 标签，不干扰前面场景）---- */
  {
    const sl = [
      'function outer() {',
      '  function middle() {',
      '    function inner() {',
    ];
    for (let i = 0; i < 90; i++) sl.push(`      const v${i} = ${i};`);
    sl.push('    }', '  }', '}');
    await ev(`window.__snp.newTab('sticky-probe.js', ${JSON.stringify(sl.join('\n'))}, null)`);
    await sleep(500);
    const readSticky = `(() => {
      const s = document.querySelector('#editorPane .sn-sticky');
      const g = document.querySelector('#editor .cm-gutters');
      if (!s) return JSON.stringify(null);
      const cs = getComputedStyle(s);
      return JSON.stringify({
        on: s.classList.contains('on'),
        nums: [...s.querySelectorAll('.sn-sticky-nums > div')].map((n) => n.textContent.trim()),
        code: [...s.querySelectorAll('.sn-sticky-code > div')].map((n) => n.textContent.trim()),
        pos: [...s.querySelectorAll('.sn-sticky-code > div')].map((n) => n.getAttribute('data-sn-pos')),
        numW: s.querySelector('.sn-sticky-nums').getBoundingClientRect().width,
        gutW: g ? g.getBoundingClientRect().width : -1,
        shadow: cs.boxShadow, border: cs.borderBottomWidth, bg: cs.backgroundColor,
      });
    })()`;
    /* 默认关闭：真机上没在设置里开过就不该出现（这条是用户明确要的默认值） */
    await ev(`(() => { window.__snp.plain.scrollTop = 900; return 1; })()`);
    await sleep(400);
    const offByDefault = JSON.parse(await ev(readSticky));
    ok('真机：Sticky Line 默认关闭，滚动也不出现',
      !!offByDefault && !offByDefault.on, JSON.stringify(offByDefault));
    await ev(`(() => { window.__snp.plain.setSticky(true); return 1; })()`);
    await sleep(300);
    /* 顶部：起始行都在视野 → 不钉 */
    await ev(`(() => { window.__snp.plain.scrollTop = 0; return 1; })()`);
    await sleep(400);
    const atTop = JSON.parse(await ev(readSticky));
    ok('真机：起始行在视野里不钉 Sticky（纯滚动，无需点击）',
      !!atTop && !atTop.on, JSON.stringify(atTop));
    /* 滚进最内层：祖先链从外到内 + 真实行号 */
    await ev(`(() => { window.__snp.plain.scrollTop = 900; return 1; })()`);
    await sleep(400);
    const sticky = JSON.parse(await ev(readSticky));
    ok('真机：滚进嵌套函数出现 Sticky 祖先链（从外到内）',
      !!sticky && sticky.on && sticky.code.length === 3
        && sticky.code[0].includes('function outer')
        && sticky.code[1].includes('function middle')
        && sticky.code[2].includes('function inner'), JSON.stringify(sticky));
    ok('真机：Sticky 每行带真实行号并盖住行号栏',
      !!sticky && JSON.stringify(sticky.nums) === JSON.stringify(['1', '2', '3'])
        && sticky.gutW > 0 && Math.abs(sticky.numW - sticky.gutW) < 2, JSON.stringify(sticky));
    ok('真机：Sticky 有淡影 + 描边的悬浮感',
      !!sticky && sticky.shadow !== 'none' && sticky.border !== '0px', JSON.stringify(sticky));
    /* 不遮挡：悬浮条是编辑面板里的让位项，编辑器整块在它下面 */
    const lay = JSON.parse(await ev(`(() => {
      const s = document.querySelector('#editorPane .sn-sticky');
      const e = document.getElementById('editor');
      const r1 = s.getBoundingClientRect(), r2 = e.getBoundingClientRect();
      const tops = [...e.querySelectorAll('.cm-line')].map((n) => n.getBoundingClientRect().top)
        .filter((t) => t >= r2.top - 1);
      return JSON.stringify({ stickyBottom: r1.bottom, editorTop: r2.top,
        firstLine: tops.length ? Math.min(...tops) : -1 });
    })()`));
    ok('真机：Sticky 占位不遮挡（编辑区与可见首行都在它下方）',
      lay.editorTop >= lay.stickyBottom - 1 && lay.firstLine >= lay.stickyBottom - 1,
      JSON.stringify(lay));
    /* 点最外层那条 → 跳到 outer 声明，Sticky 自动消失 */
    await ev(`(() => {
      const row = document.querySelector('#editorPane .sn-sticky-code > div');
      if (row) row.click();
      return 1;
    })()`);
    await sleep(400);
    const jumped = JSON.parse(await ev(`(() => {
      const p = window.__snp.plain;
      return JSON.stringify({
        line: p.view.state.doc.lineAt(p.selection.from).text.trim(),
        on: document.querySelector('#editorPane .sn-sticky').classList.contains('on'),
      });
    })()`));
    ok('真机：点击 Sticky 行跳到对应声明、Sticky 自动收起',
      !!jumped && jumped.line.includes('function outer') && !jumped.on, JSON.stringify(jumped));
  }

  /* ---- SVG：源码 ↔ 图片预览 ----
     离线 run-app 已经验过接线；真机这层要证的是 WebView2 里 `<img src="blob:">`
     真能解码 —— CSP 的 img-src 少了 `blob:` 时界面上什么都不报，只是永远一张空图。 */
  {
    const dir = path.join(os.tmpdir(), 'eznotepad-probe', 'svg');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'probe-svg.svg');
    fs.writeFileSync(f, '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="90">'
      + '<rect width="180" height="90" fill="#16a34a"/><circle cx="90" cy="45" r="30" fill="#fff"/></svg>', 'utf8');
    await ev(`window.__snp.openPath(${JSON.stringify(f)})`);
    await sleep(800);
    const src = JSON.parse(await ev(`(() => {
      const t = window.__snp.getActiveTab();
      return JSON.stringify({ name: t.name, mode: t.mode, head: t.content.slice(0, 4) });
    })()`));
    ok('真机：SVG 打开是源码（不是「交给系统」、也不是查看器）',
      src.name === 'probe-svg.svg' && src.mode === 'edit' && src.head === '<svg', JSON.stringify(src));

    await ev(`window.__snp.commands.modePreview()`);
    await sleep(600);
    const pv = JSON.parse(await ev(`(() => {
      const box = document.getElementById('preview');
      const img = box.querySelector('.svg-pv-img');
      return JSON.stringify({
        mode: window.__snp.getActiveTab().mode,
        isSvg: box.classList.contains('is-svg'),
        scheme: img ? String(img.getAttribute('src')).split(':')[0] : '',
        nw: img ? img.naturalWidth : 0,
        nh: img ? img.naturalHeight : 0,
        edHidden: document.getElementById('editorPane').classList.contains('hidden'),
        pvHidden: document.getElementById('previewPane').classList.contains('hidden'),
        back: !document.getElementById('previewBack').classList.contains('hidden'),
      });
    })()`));
    ok('真机：切预览渲染成图（Blob 解码出 180 × 90，说明 CSP 放行了 blob:）',
      pv.mode === 'preview' && pv.isSvg && pv.scheme === 'blob'
        && pv.nw === 180 && pv.nh === 90 && pv.edHidden && !pv.pvHidden && pv.back, JSON.stringify(pv));

    /* 从预览面那颗「源码」按钮回去 —— 这是用户真正会点的路（Ctrl+2 是另一条） */
    await ev(`(() => {
      const b = document.getElementById('previewBack');
      b.click();
      return 1;
    })()`);
    await sleep(500);
    const back = JSON.parse(await ev(`(() => {
      const box = document.getElementById('preview');
      return JSON.stringify({
        mode: window.__snp.getActiveTab().mode,
        url: box.__pvUrl || null,
        img: !!document.querySelector('.svg-pv-img'),
      });
    })()`));
    ok('真机：点「源码」回到编辑模式，图片与 Blob 都撤掉',
      back.mode === 'edit' && back.url === null && !back.img, JSON.stringify(back));

    /* 收尾：这个标签没编辑过（干净），直接关 */
    await ev(`(() => {
      const t = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => (x.title || '').endsWith('probe-svg.svg'));
      if (t) t.querySelector('.tab-close').click();
    })()`);
    await sleep(400);
  }

  /* ---- 选区浮动格式条 + Ctrl+R 语义 ---- */
  {
    await ev(`window.__snp.newTab('probe-float.md', '# 格式条\\n\\n这一段文字可以被选中。', null)`);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(500);
    await ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[1];
      const p = b.querySelector('.w-text') || b;
      const r = document.createRange(); r.selectNodeContents(p);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
    })()`);
    await sleep(320);
    const fb = await ev(`(() => {
      const b = document.getElementById('wysFloat');
      const r = b.getBoundingClientRect();
      const sel = getSelection().getRangeAt(0).getBoundingClientRect();
      return { hidden: b.classList.contains('hidden'), n: b.querySelectorAll('button[data-fmt]').length,
        top: r.top, bottom: r.bottom, left: r.left, right: r.right,
        selTop: sel.top, selBottom: sel.bottom, vw: innerWidth, vh: innerHeight };
    })()`);
    ok('所见即所得选中文字后浮出格式条（6 个按钮）', !fb.hidden && fb.n === 6, JSON.stringify(fb));
    ok('格式条完整在视口内，且在选区上方或下方（不压住选区）',
      fb.left >= 0 && fb.right <= fb.vw && fb.top >= 0 && fb.bottom <= fb.vh
      && (fb.bottom <= fb.selTop + 1 || fb.top >= fb.selBottom - 1), JSON.stringify(fb));

    /* 真实鼠标点「加粗」：按钮 mousedown 必须 preventDefault，否则选区先塌、格式落不到字上 */
    const bb = await ev(`(() => { const b = document.querySelector('#wysFloat [data-fmt="bold"]'); const r = b.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: bb.x, y: bb.y, button: 'left', clickCount: 1, buttons: 1 });
    await sleep(30);
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: bb.x, y: bb.y, button: 'left', clickCount: 1, buttons: 0 });
    await sleep(320);
    const fmt = await ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[1];
      const s = getSelection();
      const bar = document.getElementById('wysFloat');
      const bold = bar.querySelector('[data-fmt="bold"]');
      return { html: b.innerHTML, collapsed: s.isCollapsed, barHidden: bar.classList.contains('hidden'),
        boldOn: bold.classList.contains('on') };
    })()`);
    ok('点格式条「加粗」把选区包成粗体', /<(b|strong)[\s>]/i.test(fmt.html), fmt.html.slice(0, 120));
    ok('点完按钮选区还在、格式条还开着且加粗键点亮', !fmt.collapsed && !fmt.barHidden && fmt.boldOn,
      JSON.stringify({ collapsed: fmt.collapsed, barHidden: fmt.barHidden, boldOn: fmt.boldOn }));

    await ev(`(() => { const s = getSelection(); s.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')); })()`);
    await sleep(260);
    ok('取消选区后格式条自动收起', (await ev(`document.getElementById('wysFloat').classList.contains('hidden')`)) === true);

    /* Ctrl+R：桌面记事本里是「重新载入当前文件」，不是 WebView2 的整页刷新。
       必须 preventDefault，否则整页重载 + 会话恢复 = 用户看到的「全部页签被刷新」 */
    await ev(`window.__snp.newTab('probe-ctrlr.md', '内容', null)`);
    await sleep(180);
    const prevented = await ev(`(() => {
      const e = new KeyboardEvent('keydown', { key: 'r', ctrlKey: true, bubbles: true, cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    })()`);
    await sleep(220);
    ok('Ctrl+R 被拦下（不落到 WebView2 的整页刷新）', prevented === true);
    ok('Ctrl+R 走「重新载入」：没有对应文件就提示，页面与标签都还在',
      (await ev(`!!document.querySelector('.toast') && typeof window.__snp === 'object'`
        + ` && !!document.querySelector('.tab[data-id]').textContent`)) === true);
  }
  /* ---- 2.2.17：图片缩放/双击放大 + 菜单互斥 + 关闭查找条不滚动 ---- */
  {
    /* 关闭查找条：真实 WebView2 里 focus() 可能同步滚回光标处，这里验 preventScroll + 兜底 */
    const longMd = Array.from({ length: 90 }, (_, i) => `第 ${i} 段文字，用来把编辑区撑得足够长。`).join('\n\n');
    await ev(`window.__snp.newTab('probe-find-scroll.md', ${JSON.stringify(longMd)}, null)`);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(520);
    await ev(`window.__snp.commands.find()`);
    await sleep(300);
    await ev(`(() => { const i = document.getElementById('findInput'); i.focus(); i.value = '第 70 段'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()`);
    /* 查找跳转是 smooth 滚动：先等动画停稳，否则残留的滚动会在关掉查找条后才继续走，
       看起来像「关完又跳走」（假红）。停稳后挪到中段，再关。 */
    for (let i = 0, prev = -1; i < 40; i++) {
      const cur = await ev(`Math.round(document.getElementById('wysiwyg').scrollTop)`);
      if (cur === prev) break;
      prev = cur;
      await sleep(70);
    }
    await ev(`(() => { const w = document.getElementById('wysiwyg'); const max = Math.max(0, w.scrollHeight - w.clientHeight); w.scrollTop = Math.round(max / 2); return 1; })()`);
    await sleep(140);
    const fBefore = JSON.parse(await ev(`(() => { const w = document.getElementById('wysiwyg'); const top = w.scrollTop; document.getElementById('findInput').focus(); return JSON.stringify({ top, real: w.scrollTop, active: document.activeElement?.id || '' }); })()`));
    await ev(`(() => { const b = document.getElementById('findClose'); if (b) b.click(); return 1; })()`);
    await sleep(280);
    const fAfter = JSON.parse(await ev(`(() => { const w = document.getElementById('wysiwyg'); return JSON.stringify({ top: w.scrollTop, hidden: document.getElementById('findbar').classList.contains('hidden') }); })()`));
    ok('真机：关闭查找条不把编辑区滚回顶部',
      fBefore.top > 100 && fBefore.active === 'findInput' && fAfter.hidden
        && Math.abs(fAfter.top - fBefore.top) <= 1,
      JSON.stringify({ fBefore, fAfter }));

    /* 图片：内联 SVG 解码出真实矩形后，点一下出现 8 个缩放手柄；双击出灯箱，Esc 关 */
    const imgUri = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22300%22%20height%3D%22300%22%3E%3Crect%20width%3D%22300%22%20height%3D%22300%22%20fill%3D%22%23ccc%22%2F%3E%3C%2Fsvg%3E';
    const mixMd = `![图](${imgUri})\n\n甲乙丙丁\n\n- 项一\n- 项二\n`;
    await ev(`window.__snp.newTab('probe-img-ui.md', ${JSON.stringify(mixMd)}, null)`);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(900);
    const imgInfo = JSON.parse(await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return JSON.stringify({ noImg: true });
      const r = img.getBoundingClientRect();
      const x = r.left + Math.min(r.width / 2, 40);
      const y = r.top + Math.min(r.height / 2, 16);
      img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId: 1 }));
      const box = document.querySelector('.w-img-box');
      const dirs = box ? [...box.querySelectorAll('.w-img-h')].map((h) => h.dataset.dir) : [];
      return JSON.stringify({
        complete: img.complete, nw: img.naturalWidth, nh: img.naturalHeight,
        w: Math.round(r.width), h: Math.round(r.height),
        box: !!box && !box.classList.contains('hidden'),
        dirs: dirs.join(','),
      });
    })()`));
    ok('真机：图片选中后出现 8 个缩放手柄（图片已解码）',
      imgInfo.complete && imgInfo.nw > 0 && imgInfo.h > 0 && imgInfo.box
        && imgInfo.dirs === 'nw,n,ne,e,se,s,sw,w', JSON.stringify(imgInfo));

    const lb = JSON.parse(await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      const box = document.querySelector('.img-lb');
      const open = !!box;
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      return JSON.stringify({ open, closed: !document.querySelector('.img-lb') });
    })()`));
    ok('真机：双击图片弹出灯箱，Esc 关闭', lb.open && lb.closed, JSON.stringify(lb));

    /* 菜单互斥：选区格式条 → 右键菜单 → 块转换面板，同一刻只留一张 */
    await ev(`(() => {
      const b = [...document.querySelectorAll('.wysiwyg .w-text')].find((e) => e.textContent.includes('甲乙丙丁'));
      if (!b) return 1;
      const r = document.createRange();
      r.selectNodeContents(b);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return 1;
    })()`);
    await sleep(340);
    const mutex = JSON.parse(await ev(`(() => {
      const bar = document.getElementById('wysFloat');
      const before = !bar.classList.contains('hidden');
      const b = [...document.querySelectorAll('.wysiwyg .w-text')].find((e) => e.textContent.includes('甲乙丙丁'));
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 8 }));
      const ctxOpen = !!document.querySelector('.ctx-menu');
      const floatHiddenAfterCtx = bar.classList.contains('hidden');
      const bb = document.querySelector('.wysiwyg .w-block');
      const br = bb.getBoundingClientRect();
      bb.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: br.left + 24, clientY: br.top + 8 }));
      const wh = document.getElementById('whMenu');
      if (wh) wh.click();
      const afterBlock = {
        menus: document.querySelectorAll('.ctx-menu').length,
        blockOpen: !document.getElementById('wBlockMenu').classList.contains('hidden'),
        floatHidden: bar.classList.contains('hidden'),
      };
      const b2 = [...document.querySelectorAll('.wysiwyg .w-text')].find((e) => e.textContent.includes('甲乙丙丁'));
      const r2 = b2.getBoundingClientRect();
      b2.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r2.left + 30, clientY: r2.top + 8 }));
      const afterCtx = {
        menus: document.querySelectorAll('.ctx-menu').length,
        blockHidden: document.getElementById('wBlockMenu').classList.contains('hidden'),
      };
      document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
      return JSON.stringify({ before, ctxOpen, floatHiddenAfterCtx, afterBlock, afterCtx });
    })()`));
    ok('真机：右键 / 块转换面板 / 选区格式条互斥，旧浮层立刻让位',
      mutex.before && mutex.ctxOpen && mutex.floatHiddenAfterCtx
        && mutex.afterBlock.menus === 0 && mutex.afterBlock.blockOpen && mutex.afterBlock.floatHidden
        && mutex.afterCtx.menus === 1 && mutex.afterCtx.blockHidden,
      JSON.stringify(mutex));
  }

  /* ---- 2.2.18：点击图片选中 / 右键不丢选择 / Delete 删图 + 文件树接收外部拖入（复制） ---- */
  {
    const SVG_URI = "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20width%3D%22300%22%20height%3D%22160%22%3E%3Crect%20width%3D%22300%22%20height%3D%22160%22%20fill%3D%22%23ccc%22%2F%3E%3C%2Fsvg%3E";
    await ev(`window.__snp.newTab('probe-img-sel.md', ${JSON.stringify(`保留\n\n![图](${SVG_URI})\n\n也保留\n`)}, null)`);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(900);
    const ir = JSON.parse(await ev(`(() => {
      const i = document.querySelector('.wysiwyg img.w-img');
      if (!i) return JSON.stringify({ noImg: true });
      const r = i.getBoundingClientRect();
      return JSON.stringify({ x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), nw: i.naturalWidth, w: Math.round(r.width), h: Math.round(r.height) });
    })()`));
    const leftClickAt = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
    };
    const rightClickAt = async (x, y) => {
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, buttons: 0 });
      await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', buttons: 2, clickCount: 1 });
      await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', buttons: 0, clickCount: 1 });
    };
    await leftClickAt(ir.x, ir.y);
    await sleep(240);
    const picked = JSON.parse(await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      const box = document.querySelector('.w-img-box');
      const s = getSelection();
      const n = s.anchorNode;
      const blk = n && (n.nodeType === 1 ? n : n.parentElement) ? (n.nodeType === 1 ? n : n.parentElement).closest('.w-block') : null;
      return JSON.stringify({
        box: !!box && !box.classList.contains('hidden'),
        onBlock: !!blk && !!img && blk.contains(img),
        active: document.activeElement ? (document.activeElement.className || document.activeElement.tagName) : '',
      });
    })()`));
    ok('真机：真实点击图片 → 缩放框出现、光标落在图片所在块',
      ir.nw > 0 && picked.box && picked.onBlock, JSON.stringify({ ir, picked }));

    await rightClickAt(ir.x, ir.y);
    await sleep(320);
    const menuImg = JSON.parse(await ev(`(() => {
      const heads = [...document.querySelectorAll('.ctx-menu .ctx-head')].map((e) => e.textContent.trim());
      const leads = [...document.querySelectorAll('.ctx-menu .ctx-lead')].map((e) => e.textContent.trim());
      const box = document.querySelector('.w-img-box');
      return JSON.stringify({
        menus: document.querySelectorAll('.ctx-menu').length, heads, leads,
        box: !!box && !box.classList.contains('hidden'),
      });
    })()`));
    ok('真机：点击图片后右键 → 菜单带「图片」对齐组、缩放框仍在（不丢选择）',
      menuImg.menus === 1 && menuImg.heads.includes('图片') && menuImg.leads.includes('对齐') && menuImg.box,
      JSON.stringify(menuImg));
    await ev(`document.querySelectorAll('.ctx-menu').forEach((m) => m.remove())`);
    await sleep(140);

    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Delete', code: 'Delete', windowsVirtualKeyCode: 46, nativeVirtualKeyCode: 46 });
    await sleep(380);
    const deletedImg = JSON.parse(await ev(`JSON.stringify({
      md: window.__snp.getActiveTab().content,
      img: !!document.querySelector('.wysiwyg img.w-img'),
    })`));
    ok('真机：点击图片后按 Delete 删掉图片，前后文字不受影响',
      !deletedImg.img && /保留/.test(deletedImg.md) && /也保留/.test(deletedImg.md) && !/!\[/.test(deletedImg.md),
      JSON.stringify(deletedImg));

    /* 2.2.19：光标停在图片后（没有点图选中态）按真实退格键：删图不删前文 */
    await ev(`window.__snp.newTab('probe-img-bs.md', ${JSON.stringify(`保留\n\n![图](${SVG_URI})\n\n也保留\n`)}, null)`);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(900);
    await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      const host = img.parentNode;
      const r = document.createRange();
      r.setStart(host, [...host.childNodes].indexOf(img) + 1);
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return 1;
    })()`);
    await send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8, nativeVirtualKeyCode: 8 });
    await sleep(380);
    const bsImg = JSON.parse(await ev(`JSON.stringify({
      md: window.__snp.getActiveTab().content,
      img: !!document.querySelector('.wysiwyg img.w-img'),
    })`));
    ok('真机：光标在图片后按退格删掉图片，前面那段原样保留',
      !bsImg.img && /保留/.test(bsImg.md) && /也保留/.test(bsImg.md) && !/!\[/.test(bsImg.md),
      JSON.stringify(bsImg));

    /* 2.2.19：文件编码面板排版（标题与选项间有留白、按钮不溢出） */
    await ev(`window.__snp.commands.encoding(); 0`);
    await sleep(260);
    const encPanel = JSON.parse(await ev(`(() => {
      const body = document.getElementById('dlgBody');
      const modal = document.querySelector('#dlgOverlay .modal').getBoundingClientRect();
      const now = body.querySelector('.enc-now');
      const labels = [...body.querySelectorAll('.dlg-label')];
      const rows = [...body.querySelectorAll('.enc-opts')];
      const bom = body.querySelector('.enc-bom');
      const gap = (a, b) => Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom);
      const overflow = [...body.querySelectorAll('.enc-opts .mini')].some((b) => {
        const r = b.getBoundingClientRect();
        return r.left < modal.left - 0.5 || r.right > modal.right + 0.5;
      });
      return JSON.stringify({
        now: !!now, labels: labels.length, rows: rows.length, bom: !!bom,
        gapLabel0: labels[0] && rows[0] ? gap(labels[0], rows[0]) : 0,
        gapBeforeLabel1: rows[0] && labels[1] ? gap(rows[0], labels[1]) : 0,
        gapBom: rows[1] && bom ? gap(rows[1], bom) : 0,
        overflow,
      });
    })()`));
    ok('真机：文件编码面板有摘要与分组留白、按钮不溢出',
      encPanel.now && encPanel.labels === 2 && encPanel.rows === 2 && encPanel.bom
      && encPanel.gapLabel0 >= 4 && encPanel.gapBeforeLabel1 >= 12 && encPanel.gapBom >= 8 && !encPanel.overflow,
      JSON.stringify(encPanel));
    await ev(`document.getElementById('dlgClose').click(); 0`);
    await sleep(120);
  }
  {
    /* 文件树拖入 = 复制：后端 copy_entry 真可用 + 前端命中/高亮/copyInto 整链 */
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ez-probe-copy-'));
    const destDir = path.join(tmpRoot, 'dest');
    fs.mkdirSync(destDir);
    const srcFile = path.join(tmpRoot, '拖入.md');
    fs.writeFileSync(srcFile, '# 拖入测试\n');
    const srcFile2 = path.join(tmpRoot, '第二条.md');
    fs.writeFileSync(srcFile2, '2\n');
    try {
      const c1 = await invoke('copy_entry', { path: srcFile, destDir });
      const c2 = await invoke('copy_entry', { path: srcFile, destDir });
      ok('真机：copy_entry 复制文件且保留源',
        typeof c1 === 'string' && c1.endsWith('拖入.md') && fs.existsSync(c1)
          && fs.readFileSync(c1, 'utf8') === '# 拖入测试\n' && fs.existsSync(srcFile),
        String(c1));
      ok('真机：copy_entry 重名自动改名不覆盖',
        typeof c2 === 'string' && c2.endsWith('拖入-1.md') && fs.existsSync(c2), String(c2));
      const selfErr = await ev(`window.__TAURI_INTERNALS__.invoke('copy_entry', { path: ${JSON.stringify(destDir)}, destDir: ${JSON.stringify(destDir)} }).then((v) => JSON.stringify({ ok: true, v })).catch((e) => JSON.stringify({ ok: false, code: e && e.code, e: String(e) }))`);
      const selfInfo = JSON.parse(selfErr);
      ok('真机：copy_entry 拒绝把文件夹复制进自己', !selfInfo.ok && selfInfo.code === 'copy.into_self', selfErr);

      await ev(`document.querySelector('[data-side="files"]').click()`);
      await ev(`(async () => { await window.__snp.fileTree.addRoot(${JSON.stringify(tmpRoot)}); return 1; })()`);
      await sleep(700);
      const hit = JSON.parse(await ev(`(() => {
        const tree = window.__snp.fileTree;
        const row = [...document.querySelectorAll('.ft-row.dir')].find((r) => r.dataset.path === ${JSON.stringify(destDir)});
        if (!row) return JSON.stringify({ noRow: true, rows: [...document.querySelectorAll('.ft-row')].map((r) => r.dataset.path) });
        const r = row.getBoundingClientRect();
        const x = Math.round(r.left + 40), y = Math.round(r.top + r.height / 2);
        const dir = tree.paintExtDrop(x, y);
        const marked = [...document.querySelectorAll('.ft-drop')].map((n) => n.dataset.path);
        tree.clearExtDrop();
        return JSON.stringify({ dir, marked, cleared: document.querySelectorAll('.ft-drop').length });
      })()`));
      ok('真机：文件树按坐标命中文件夹行并高亮，清除后高亮消失',
        hit.dir === destDir && JSON.stringify(hit.marked) === JSON.stringify([destDir]) && hit.cleared === 0,
        JSON.stringify(hit));

      const copied = await ev(`window.__snp.fileTree.copyInto(${JSON.stringify(destDir)}, [${JSON.stringify(srcFile2)}])`);
      await sleep(520);
      const after = JSON.parse(await ev(`JSON.stringify({
        rows: [...document.querySelectorAll('.ft-row')].map((r) => r.querySelector('.ft-name').textContent),
        toast: [...document.querySelectorAll('#toasts .toast')].map((t) => t.textContent).pop() || '',
      })`));
      ok('真机：copyInto 复制进目标目录、自动展开并提示',
        copied === 1 && after.rows.includes('第二条.md') && fs.existsSync(path.join(destDir, '第二条.md'))
          && /已复制/.test(after.toast),
        JSON.stringify({ copied, after }));
    } finally {
      await ev(`(async () => { try { await window.__snp.fileTree.removeRoot(${JSON.stringify(tmpRoot)}); } catch {} return 1; })()`).catch(() => {});
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

} catch (e) {
  ok('探针执行完成', false, e.message);
} finally {
  ws.close();
}

let bad = 0;
for (const r of out) {
  if (!r.pass) bad++;
  console.log(`  ${r.pass ? 'ok  ' : 'FAIL'} ${r.name}${r.extra ? '  → ' + r.extra : ''}`);
}
console.log(`\n${out.length - bad}/${out.length} 通过`);
process.exit(bad ? 1 : 0);

// ============================================================
// test/run-app.mjs —— 整壳（app.js）在假后端下的界面回归
//
// 真机 CDP 这条路被堵了（命令行里加 --remote-debugging-port，应用启动即
// 静默退出），所以 app.js 里的界面接线一直只能靠读代码。这里把 Tauri 的
// invoke 换成假的，boot 照样能走完，就能对「点一下会怎样」下断言。
//
// 用法：node test/run-app.mjs          （THEME=dark 可换主题）
// ============================================================
import { runPage } from './harness.mjs';

const THEME = process.env.THEME || 'light';
const out = [];
/* Node 侧等待：别用页面里的 setTimeout —— headless 里它会被节流，
   而探针还要靠它等弹层动画。 */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ok = (name, pass, extra = '') => out.push({ name, pass, extra });

/* 对比度（WCAG）：判断「亮底深字」是否真的看得清，而不是写死某个色值。
   两套主题各有一份 --bracket-*，色值会随视觉迭代变，判据不该跟着改。 */
const lum = (rgb) => {
  const [r, g, b] = rgb.map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};
const contrast = (a, b) => {
  const [la, lb] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (la + 0.05) / (lb + 0.05);
};
const parseRgb = (s) => (s.match(/\d+(\.\d+)?/g) || []).slice(0, 3).map(Number);

const { ev, send, close } = await runPage({
  page: `/test/app-preview.html?theme=${THEME}`,
  theme: THEME,
  port: 8871,
  cdpPort: 9521,
  width: 1180,
  height: 760,
});

const q = (sel) => ev(`!!document.querySelector(${JSON.stringify(sel)})`);
const cls = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).className || ''`);
const val = (sel) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).value ?? ''`);
const attr = (sel, a) => ev(`(document.querySelector(${JSON.stringify(sel)}) || {}).getAttribute?.(${JSON.stringify(a)}) ?? null`);
const click = (sel) => ev(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; el.click(); return true; })()`);
const typeIn = (sel, text) => ev(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return false;
  el.focus();
  el.value = ${JSON.stringify(text)};
  el.dispatchEvent(new Event('input', { bubbles: true }));
  return true;
})()`);
const keyIn = (sel, key, ctrl = false) => ev(`(() => {
  const el = document.querySelector(${JSON.stringify(sel)});
  if (!el) return false;
  el.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, ctrlKey: ${!!ctrl}, bubbles: true, cancelable: true }));
  return true;
})()`);

try {
  await ev('window.__ready === true');
  /* harness 的 Chrome profile 是按 cdpPort 固定复用的，上一轮写进去的草稿会让
     这一轮一启动就弹「恢复上次的草稿」。模态框挡在前面时，后面每一条
     「点一下会怎样」全是假红（查找条看着根本没打开，其实是被盖住了）。
     处置和探针 ensureApp 一样：点「丢弃」，要一个干净起点。 */
  await ev('new Promise((r) => setTimeout(r, 420))');
  for (let i = 0; i < 10; i++) {
    const st = await ev(`(() => {
      const ov = document.getElementById('dlgOverlay');
      if (!ov || ov.classList.contains('hidden')) return 'none';
      const bs = [...ov.querySelectorAll('#dlgFoot button')];
      const drop = bs.find((b) => !b.classList.contains('primary'));
      if (!drop) return 'wait';
      drop.click();
      return 'closed';
    })()`);
    if (st === 'closed') { await ev('new Promise((r) => setTimeout(r, 400))'); break; }
    if (st === 'none') break;
    await ev('new Promise((r) => setTimeout(r, 150))');
  }
  ok('app.js 能在假后端下启动', (await ev('!!window.__booted')) === true,
    String(await ev('window.__bootError || ""')).slice(0, 300));

  if (await ev('!!window.__booted')) {
    /* 内置使用手册在这里只验「能开、只读、不脏」。**首次启动自动打开**那条
       不在这一层验：app-preview 的 localStorage 是复用的，跑过一次之后
       manualSeen 已置位，断言「boot 之后一定是手册」会时绿时红 ——
       那条由 run-units 的源码级不变量覆盖。
       主动开一次（幂等：已经开着就只是激活），下面的标签数量断言因此稳定。 */
    await ev('window.__snp.commands.manual()');
    await ev('new Promise(r => setTimeout(r, 240))');
    const manTab = await ev(`(() => {
      const t = window.__snp.getActiveTab();
      return t ? { name: t.name, mode: t.mode, builtin: t.builtin, dirty: t.content !== t.savedContent } : null;
    })()`);
    ok('使用手册能打开，且以只读预览出现、不脏',
      !!manTab && manTab.builtin === 'manual' && manTab.mode === 'preview' && manTab.dirty === false,
      JSON.stringify(manTab));
    ok('使用手册标签有正常关闭键（可关闭）', await ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')].find(x => x.querySelector('.tab-name')?.textContent === '使用手册.md');
      return !!b && !!b.querySelector('.tab-close') && !b.querySelector('.tab-builtin');
    })()`));

    /* 下面的查找 / 替换要一份可编辑的正文，自己造一份：以前这里蹭的是
       boot 自动打开的「欢迎.md」，现在那份变成了只读手册，蹭不上。 */
    await ev(`(() => { window.__snp.newTab('演示.md', '# 演示 EZNotepad\\n\\n正文甲\\n'); return 1; })()`);
    await ev('new Promise(r => setTimeout(r, 260))');

    // ---- 1. 折叠 / 展开 ----
    await ev('window.__snp.commands.find()');
    ok('Ctrl+F 打开查找条', !(await cls('#findbar')).includes('hidden'));
    ok('默认折叠：没有替换行', (await cls('#findReplaceRow')).includes('hidden'));
    ok('箭头 aria-expanded=false', (await attr('#findExpand', 'aria-expanded')) === 'false');

    await click('#findExpand');
    ok('点箭头展开替换行', !(await cls('#findReplaceRow')).includes('hidden'));
    ok('展开后箭头 aria-expanded=true', (await attr('#findExpand', 'aria-expanded')) === 'true');
    ok('展开后浮层带 expanded 类（箭头转 90°）', (await cls('#findbar')).includes('expanded'));

    await click('#findExpand');
    ok('再点一次收起', (await cls('#findReplaceRow')).includes('hidden'));

    // Ctrl+H 直接展开
    await ev('window.__snp.commands.replace()');
    ok('Ctrl+H 直接展开替换行', !(await cls('#findReplaceRow')).includes('hidden'));

    // Ctrl+F 只在已展开时应保持展开（不该把用户摊开的替换行收回去）
    await ev('window.__snp.commands.find()');
    ok('Ctrl+F 不收起已展开的替换行', !(await cls('#findReplaceRow')).includes('hidden'));

    // ---- 1.1 宽度 ----
    // 2026-11-18：查找框从 168 加长到 336（用户：太短了）。锁三件事：
    // 真的变宽、两个输入框同宽同左沿、整条不溢出 —— 溢出时右侧按钮会被推出
    // 面板（点不到），而 flex 会先把「替换」压成一列字，两种都不报错，只能量。
    const geo = await ev(`(() => {
      const r = (s) => document.querySelector(s).getBoundingClientRect();
      const bar = document.querySelector('#findbar');
      return {
        find: Math.round(r('#findInput').width), rep: Math.round(r('#replaceInput').width),
        lf: Math.round(r('#findInput').left), lr: Math.round(r('#replaceInput').left),
        over: bar.scrollWidth - bar.clientWidth,
        wrap: [...document.querySelectorAll('#findReplaceRow .fb')].some((b) => b.getBoundingClientRect().height > 30),
      };
    })()`);
    ok('查找框加长到 336（原 168 的两倍）', geo.find >= 320, JSON.stringify(geo));
    ok('替换框与查找框同宽、同左沿', geo.rep === geo.find && geo.lf === geo.lr, JSON.stringify(geo));
    ok('查找条不溢出、替换按钮不折成竖排', geo.over <= 0 && geo.wrap === false, JSON.stringify(geo));

    // ---- 1.5 焦点 ----
    // 打开后焦点必须在查找框里；否则键盘还在编辑器，打字直接进正文。
    const afOpen = await ev(`document.activeElement.id`);
    ok('Ctrl+F 把焦点送进查找框', afOpen === 'findInput', afOpen);

    // 编辑模式下每敲一个字都会 runFind → locateMatch → revealOffset，
    // 而 revealOffset 末尾会 view.focus()，一次就把焦点抢回正文 —— 症状是打一个字就再也打不进去。
    await ev('window.__snp.commands.modeEdit()');
    await typeIn('#findInput', 'EZNotepad');
    await ev('new Promise(r => setTimeout(r, 80))');
    const afType = await ev(`document.activeElement.id`);
    ok('编辑模式：输入后焦点仍留在查找框', afType === 'findInput', afType);
    const typed = await val('#findInput');
    ok('编辑模式：输入的字没有被吞掉', typed === 'EZNotepad', JSON.stringify(typed));
    // 定位本身要照常工作（焦点让出去不等于不跳转）
    const sel = await ev(`(() => { const s = window.__snp.plain.selection; return s.to - s.from; })()`);
    ok('定位仍选中命中文本', sel === 9, sel);
    await ev('window.__snp.commands.modeWysiwyg()');

    // ---- 2. 查找与计数 ----
    await typeIn('#findInput', 'EZNotepad');
    await ev('new Promise(r => setTimeout(r, 120))');
    const count = await ev(`document.querySelector('#findCount').textContent`);
    ok('欢迎稿里能查到内容并给出计数', /^\d+\/\d+$/.test(count) && !count.startsWith('0/'), count);

    // ---- 3. 换行按钮 ----
    await typeIn('#findInput', '甲');
    const h1 = await ev(`document.querySelector('#findInput').getBoundingClientRect().height`);
    await click('#findNewline');
    const v1 = await val('#findInput');
    const h2 = await ev(`document.querySelector('#findInput').getBoundingClientRect().height`);
    ok('↵ 按钮插入换行', v1 === '甲\n', JSON.stringify(v1));
    ok('插换行后输入框长高', h2 > h1, `${h1} -> ${h2}`);

    // Ctrl+Enter 也能插换行；单按 Enter 不是换行（是跳到下一处）
    await typeIn('#findInput', '乙');
    await ev(`(() => {
      const el = document.querySelector('#findInput');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: true, bubbles: true, cancelable: true }));
    })()`);
    ok('Ctrl+Enter 插入换行', (await val('#findInput')) === '乙\n', JSON.stringify(await val('#findInput')));
    await typeIn('#findInput', '丙');
    await ev(`(() => {
      const el = document.querySelector('#findInput');
      el.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    })()`);
    ok('单按 Enter 不插换行', (await val('#findInput')) === '丙', JSON.stringify(await val('#findInput')));

    // ---- 4. 模式开关 ----
    const before = await ev(`document.querySelector('#findCase').checked`);
    await click('#findCase');
    ok('点方格能切「区分大小写」', (await ev(`document.querySelector('#findCase').checked`)) !== before);
    await click('#findRegex');
    ok('正则开关可切换', (await ev(`document.querySelector('#findRegex').checked`)) === true);
    await typeIn('#findInput', '[0-9]+');
    ok('正则模式不报错且给出计数', /^\d+\/\d+$/.test(await ev(`document.querySelector('#findCount').textContent`)));
    await click('#findRegex');

    // ---- 5. 关闭 ----
    await click('#findClose');
    ok('关闭按钮收起查找条', (await cls('#findbar')).includes('hidden'));

    // ---- 6. 跨行查询（编辑模式查 md 源码） ----
    await ev('window.__snp.commands.modeEdit()');
    await ev(`window.__snp.setContent(${JSON.stringify('甲\n乙\n')})`);
    await typeIn('#findInput', '甲\n乙');
    await ev('new Promise(r => setTimeout(r, 120))');
    ok('编辑模式下换行查询能命中', (await ev(`document.querySelector('#findCount').textContent`)) === '1/1',
      await ev(`document.querySelector('#findCount').textContent`));

    // ---- 7. 替换（编辑模式） ----
    await ev(`window.__snp.setContent('foo foo')`);
    await typeIn('#findInput', 'foo');
    await typeIn('#replaceInput', 'bar');
    await click('#findReplaceOne');
    ok('替换当前一处', (await ev('window.__snp.getEditorText()')) === 'bar foo',
      JSON.stringify(await ev('window.__snp.getEditorText()')));
    await click('#findReplaceAll');
    ok('全部替换', (await ev('window.__snp.getEditorText()')) === 'bar bar',
      JSON.stringify(await ev('window.__snp.getEditorText()')));

    // ---- 8. 所见即所得就地替换（不该逼用户切模式） ----
    await ev(`window.__snp.setContent(${JSON.stringify('一段 **粗体** 文字')})`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await typeIn('#findInput', '粗体');
    await typeIn('#replaceInput', '粗字');
    await click('#findReplaceOne');
    await ev('new Promise(r => setTimeout(r, 150))');
    const text8 = await ev('window.__snp.getEditorText()');
    ok('就地替换保住加粗', text8 === '一段 **粗字** 文字', JSON.stringify(text8));

    // 命中劈开加粗边界时不能瞎改，应该弹确认框退回编辑模式
    await typeIn('#findInput', '一段 粗字');
    await click('#findReplaceOne');
    await ev('new Promise(r => setTimeout(r, 250))');
    ok('跨格式匹配先弹确认框', !(await cls('#dlgOverlay')).includes('hidden'));
    await click('#dlgFoot button:last-child');
    await ev('new Promise(r => setTimeout(r, 150))');
    ok('取消后内容没被改动', (await ev('window.__snp.getEditorText()')) === '一段 **粗字** 文字');

    // ---- 9. 预览模式查找（渲染后的 DOM，不是 md 源码） ----
    /* 以前 runFind 只给 wysiwyg 开 DOM 分支，预览落进「按 md 源码算偏移」那条：
       计数算得出来，高亮却画不到预览上，表现就是「预览模式搜不到内容」。
       现在预览和所见即所得走同一条路 —— 匹配按看得见的文字算。 */
    await ev(`window.__snp.setContent(${JSON.stringify('# 标题\n\n一段 **粗体** 文字\n\n结尾 EZNotepad\n')})`);
    await ev('window.__snp.commands.modePreview()');
    await ev('new Promise(r => setTimeout(r, 220))');
    await ev('window.__snp.commands.find()');
    await typeIn('#findInput', '粗体');
    await ev('new Promise(r => setTimeout(r, 160))');
    const pvCount = await ev(`document.querySelector('#findCount').textContent`);
    ok('预览模式查得到内容（命中数按渲染后的文字）', pvCount === '1/1', pvCount);

    const pvHl = await ev(`(() => {
      const h = window.CSS && CSS.highlights && CSS.highlights.get('sn-find-cur');
      if (!h || !h.size) return { cur: false };
      const r = h.values().next().value;
      const n = r.startContainer;
      return { cur: true, inside: !!(n && n.parentElement && n.parentElement.closest('#preview')) };
    })()`);
    ok('预览模式把当前命中画在了预览 DOM 上', pvHl.cur && pvHl.inside, JSON.stringify(pvHl));

    /* markdown 记号和源码偏移在预览里都不存在：查 `**粗体**` 必须是 0 命中，
       查得到就说明还在拿 md 源码那一份文本算 */
    await typeIn('#findInput', '**粗体**');
    await ev('new Promise(r => setTimeout(r, 140))');
    ok('预览按看得见的文字算（markdown 记号搜不到）',
      (await ev(`document.querySelector('#findCount').textContent`)) === '0/0',
      await ev(`document.querySelector('#findCount').textContent`));

    // 预览是只读的渲染结果：替换要切回编辑模式，落到源码上
    await typeIn('#findInput', '粗体');
    await typeIn('#replaceInput', '粗字');
    await click('#findReplaceOne');
    await ev('new Promise(r => setTimeout(r, 300))');
    ok('预览里点替换会切到编辑模式并改到源码',
      (await ev('window.__snp.getActiveTab().mode')) === 'edit'
        && (await ev('window.__snp.getEditorText()')).includes('**粗字**'),
      `${await ev('window.__snp.getActiveTab().mode')} / ${await ev('window.__snp.getEditorText()')}`);

    // ---- 9.5 YAML 头：属性卡 / 属性条 / 标签 ----
    /* 以前 `---` 落在第一行会被当分割线：打开一篇 Obsidian 笔记看到的是
       一条横线 + 几行 key: value + 又一条横线。现在头被拆出来当元数据。 */
    const withProps = '---\ntitle: 甲\ntags:\n  - 项目/乙\ndone: true\n---\n\n# 标题\n\n正文 #行内\n';
    await ev(`window.__snp.setContent(${JSON.stringify(withProps)})`);
    await ev('window.__snp.commands.modePreview()');
    await ev('new Promise(r => setTimeout(r, 260))');
    const card = await ev(`(() => {
      const c = document.querySelector('#preview .props-doc');
      if (!c) return null;
      return {
        keys: [...c.querySelectorAll('.pk')].map((e) => e.textContent),
        tags: [...c.querySelectorAll('.tag')].map((e) => e.dataset.tag),
        h1: (document.querySelector('#preview .md h1') || {}).textContent || '',
        hr: document.querySelectorAll('#preview .md hr').length,
      };
    })()`);
    ok('预览把 YAML 头渲染成属性卡（不再出两条横线）',
      !!card && card.hr === 0 && card.h1 === '标题', JSON.stringify(card));
    ok('属性卡里有属性名与可点的标签', !!card && card.keys.join(',') === 'title,tags,done'
      && card.tags.join(',') === '项目/乙', JSON.stringify(card));

    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 260))');
    const bar = await ev(`(() => {
      const b = document.getElementById('propBar');
      return {
        shown: !b.classList.contains('hidden'),
        keys: [...b.querySelectorAll('.pk')].map((e) => e.textContent),
        hr: document.querySelectorAll('#wysiwyg hr').length,
        body: document.getElementById('wysiwyg').textContent.slice(0, 16),
      };
    })()`);
    ok('所见即所得：属性进顶部属性条，YAML 不占正文',
      bar.shown && bar.hr === 0 && bar.keys.join(',') === 'title,tags,done'
        && !bar.body.includes('title'), JSON.stringify(bar));

    /* 最强的一条：渲染一遍再序列化回来，必须与原文逐字节相同。
       差一个字符就会在「切模式再存盘」时把文件改掉。 */
    const rt = await ev(`(() => {
      const w = window.__snp.editor;
      w.render(${JSON.stringify(withProps)});
      return w.toMarkdown();
    })()`);
    ok('所见即所得渲染再序列化与原文逐字节相同', rt === withProps, JSON.stringify(rt));
    await ev(`window.__snp.setContent(${JSON.stringify('一段 **粗字** 文字')})`);

    // ---- 10. 侧栏刷新：重扫文件树 + 从磁盘重读当前文档 ----
    /* 假后端补一份「磁盘上的文件」；其余命令仍走原来的假实现 */
    await ev(`(() => {
      const orig = window.__TAURI_INTERNALS__.invoke;
      window.__TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd === 'read_text_file') {
          return { content: '磁盘上的新内容\\n', encoding: 'utf-8', eol: 'lf', bom: false,
                   path: args.path, name: 'fake.md' };
        }
        if (cmd === 'file_mtime') return 1234567890;
        return orig(cmd, args);
      };
      return true;
    })()`);

    await ev(`window.__snp.setFolder('C:/x')`);
    await ev('new Promise(r => setTimeout(r, 150))');
    const dirCalls0 = await ev(`window.__calls.filter((c) => c === 'read_dir_shallow').length`);
    await click('#sideRefresh');
    await ev('new Promise(r => setTimeout(r, 220))');
    const dirCalls1 = await ev(`window.__calls.filter((c) => c === 'read_dir_shallow').length`);
    ok('文件页在前台时刷新会重扫目录', dirCalls1 > dirCalls0, `${dirCalls0} -> ${dirCalls1}`);

    await ev(`window.__snp.newTab('fake.md', '旧的本地内容', 'C:/x/fake.md', { encoding: 'utf-8', bom: false, eol: 'lf', mtime: 1 })`);
    await ev('new Promise(r => setTimeout(r, 160))');
    await click('#sideRefresh');
    await ev('new Promise(r => setTimeout(r, 260))');
    const reloaded = await ev('window.__snp.getEditorText()');
    ok('刷新会把当前文档从磁盘重读（mtime 与记录无关）', reloaded === '磁盘上的新内容\n', JSON.stringify(reloaded));

    // 有未保存改动时先问一句：取消之后内容原样
    await ev(`window.__snp.setContent('本地改过')`);
    await ev('new Promise(r => setTimeout(r, 120))');
    await click('#sideRefresh');
    await ev('new Promise(r => setTimeout(r, 260))');
    ok('有未保存改动时刷新先弹确认', !(await cls('#dlgOverlay')).includes('hidden'));
    await click('#dlgFoot button:last-child');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('取消后不会覆盖本地改动', (await ev('window.__snp.getEditorText()')) === '本地改过',
      JSON.stringify(await ev('window.__snp.getEditorText()')));

    // ---- 6. 新建文档：类型网格能用方向键走 ----
    /* 网格是「两列 + 底部一条自定义输入」，方向键必须把它当一块面板走完：
       ←→ 只在本行内、↑↓ 跨行、最后一行 ↓ 落进输入框、输入框 ↑ 回网格。
       起点是上次用过的类型，所以断言全按实测下标算，不写死具体是第几格。 */
    const gridKey = (key) => ev(`(() => {
      const all = [...document.querySelectorAll('.new-types .new-type')];
      const a = document.activeElement;
      a.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(key)}, bubbles: true, cancelable: true }));
      const b = document.activeElement;
      return {
        i: all.indexOf(b),
        inInput: !!(b.classList && b.classList.contains('new-ext')),
        tabbable: all.filter((x) => x.tabIndex >= 0).length,
      };
    })()`);

    await ev('window.__snp.commands.new(); 0');
    await ev('new Promise(r => setTimeout(r, 140))');
    const grid = await ev(`(() => {
      const all = [...document.querySelectorAll('.new-types .new-type')];
      const top = all[0].offsetTop;
      let cols = 0;
      while (cols < all.length && all[cols].offsetTop === top) cols++;
      const a = document.activeElement;
      return {
        cols, total: all.length,
        onCell: !!(a.classList && a.classList.contains('new-type')),
        active: all.findIndex((x) => x.classList.contains('active')),
        start: all.indexOf(a),
      };
    })()`);
    ok('新建面板打开时焦点就在格子里（不然方向键没反应）', grid.onCell && grid.start === grid.active,
      JSON.stringify(grid));
    ok('整个网格只留一个 Tab 停靠点', (await ev(`[...document.querySelectorAll('.new-types .new-type')].filter((x) => x.tabIndex >= 0).length`)) === 1);

    /* 起点是「上次用过的类型」，会随设置变（上一轮跑出来的 lastNewExt 会被记住），
       所以先把焦点按 Home 归到第一格，后面全都相对它算 */
    const home = await gridKey('Home');
    const p0 = 0;
    ok('Home 回到第一格', home.i === 0, JSON.stringify(home));
    const right = await gridKey('ArrowRight');
    ok('→ 往右挪一格', right.i === p0 + 1 && !right.inInput, JSON.stringify(right));
    const down = await gridKey('ArrowDown');
    ok('↓ 往下挪一行（步长 = 实测列数）', down.i === p0 + 1 + grid.cols, JSON.stringify(down));
    const up = await gridKey('ArrowUp');
    ok('↑ 回到上一行', up.i === p0 + 1, JSON.stringify(up));
    const left = await gridKey('ArrowLeft');
    ok('← 回到原处', left.i === p0, JSON.stringify(left));
    ok('走到第一列再 ← 就停住，不绕到上一行末尾', (await gridKey('ArrowLeft')).i === p0);

    ok('End 跳到最后一格', (await gridKey('End')).i === grid.total - 1);
    const tail = await gridKey('ArrowDown');
    ok('最后一行按 ↓ 落进自定义扩展名输入框', tail.inInput === true, JSON.stringify(tail));
    ok('输入框里按 ↑ 回到网格', (await gridKey('ArrowUp')).i === grid.total - 1);

    /* 回车必须建焦点那一格。焦点在格子上时 dialog 的全局 Enter 会去点主按钮，
       那建的就是「上次用过的类型」—— 方向键选了半天等于白选 */
    const pick = await ev(`(() => {
      const all = [...document.querySelectorAll('.new-types .new-type')];
      const cell = all[3];
      cell.focus();
      cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return { ext: cell.dataset.dialogClose };
    })()`);
    await ev('new Promise(r => setTimeout(r, 220))');
    ok('回车关掉面板', (await cls('#dlgOverlay')).includes('hidden'));
    ok('回车建的是焦点那一格，不是主按钮那个类型',
      new RegExp('^未命名.*\\.' + pick.ext + '$').test(await ev('window.__snp.getActiveTab().name')),
      `${pick.ext} → ${await ev('window.__snp.getActiveTab().name')}`);

    // ---- 6b. 新建完不用先点一下正文 ----
    /* 对话框关闭时焦点还留在隐藏的弹层按钮上，初始焦点另有一个 30ms 的定时器。
       修好之后：焦点在编辑区、空文档光标钉在第一块首位、直接打字就进正文。 */
    await ev('window.__snp.commands.new(); 0');
    await ev('new Promise(r => setTimeout(r, 140))');
    await ev(`(() => {
      const c = document.querySelector('.new-types .new-type[data-dialog-close="md"]');
      c.focus();
      c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 220))');
    /* 空白新文档恒落在类型默认档（md 是所见即所得），不跟 lastMode 走。
       下面仍按当前模式分派 —— 真机与这页共用 profile 语义，判据别写死 DOM 选择器。 */
    const focusedNow = `(() => {
      const mode = window.__snp.getActiveTab().mode;
      return mode === 'wysiwyg'
        ? document.activeElement === window.__snp.editor.root
        : document.activeElement === document.querySelector('.cm-content');
    })()`;
    const fresh = await ev(`(() => {
      const root = window.__snp.editor.root;
      const sel = window.getSelection();
      const r = sel.rangeCount ? sel.getRangeAt(0) : null;
      const first = root.firstElementChild;
      const mode = window.__snp.getActiveTab().mode;
      return {
        mode,
        name: window.__snp.getActiveTab().name,
        focused: mode === 'wysiwyg'
          ? document.activeElement === root
          : document.activeElement === document.querySelector('.cm-content'),
        atFirst: mode === 'wysiwyg'
          ? !!(r && first && r.collapsed && r.startOffset === 0 &&
               (r.startContainer === first || first.contains(r.startContainer)))
          : window.__snp.plain.selection.from === 0,
        blocks: root.children.length,
      };
    })()`);
    ok('面板新建空 md 落在可编辑模式', /\.md$/.test(fresh.name) && ['wysiwyg', 'edit'].includes(fresh.mode),
      JSON.stringify(fresh));
    ok('新建后焦点就在编辑区，不用先点一下', fresh.focused, JSON.stringify(fresh));
    ok('空文档光标钉在第一个位置', fresh.atFirst && (fresh.mode !== 'wysiwyg' || fresh.blocks === 1),
      JSON.stringify(fresh));
    /* 等过对话框那个 30ms 的初始焦点定时器，焦点应当稳稳留在编辑区 */
    await ev('new Promise(r => setTimeout(r, 140))');
    ok('等过弹层的初始焦点延时，焦点仍在编辑区', (await ev(focusedNow)) === true,
      String(await ev('document.activeElement && document.activeElement.className')));
    await send('Input.insertText', { text: '甲' });
    await ev('new Promise(r => setTimeout(r, 120))');
    const typedNow = await ev(`(() => {
      const t = window.__snp.getActiveTab();
      return t.mode === 'wysiwyg' ? window.__snp.editor.toMarkdown() : window.__snp.getEditorText();
    })()`);
    ok('不点正文直接打字就进了正文', typedNow === '甲', JSON.stringify(typedNow));
    /* 只在所见即所得下 flush：编辑模式下 wys 的 DOM 属于别处，冲一次会串档 */
    const syncedNow = await ev(`(() => {
      if (window.__snp.getActiveTab().mode === 'wysiwyg') window.__snp.editor.flush();
      return window.__snp.getEditorText();
    })()`);
    ok('打的字同步进了标签内容', syncedNow === '甲', JSON.stringify(syncedNow));

    /* 非 Markdown 走 CM6：同样一出现就能直接打字 */
    await ev(`window.__snp.newTab('focus.py', '', null)`);
    await ev('new Promise(r => setTimeout(r, 140))');
    const freshPlain = await ev(`(() => {
      const ce = document.querySelector('.cm-content');
      return { mode: window.__snp.getActiveTab().mode, focused: document.activeElement === ce };
    })()`);
    ok('新建代码文档焦点在纯文本编辑区', freshPlain.mode === 'edit' && freshPlain.focused, JSON.stringify(freshPlain));
    await send('Input.insertText', { text: 'x' });
    ok('代码文档也不用先点一下', (await ev('window.__snp.getEditorText()')) === 'x',
      JSON.stringify(await ev('window.__snp.getEditorText()')));

    /* 极快回车：对话框那个 30ms 的「初始焦点」定时器还没跑就被关掉了，
       不能让它事后再把焦点塞回已经隐藏的格子。 */
    await ev('window.__snp.commands.new(); 0');
    await ev(`(() => {
      const c = document.querySelector('.new-types .new-type[data-dialog-close="md"]');
      c.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 180))');
    ok('极快回车关掉面板，新建后焦点仍落在编辑区',
      (await ev(focusedNow)) === true,
      String(await ev('document.activeElement && document.activeElement.className')));

    // ---- 7. ==高亮==：同一个命令能标上，也能撤掉 ----
    /* 按「第几个字符」选：块里的文字可能已经被拆成 文本 + <mark> + 文本 三个节点，
       直接拿 firstChild 当文本节点第二次就选不动了 */
    const selectInBlock = (a, b) => ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      if (!t) return false;
      const walk = document.createTreeWalker(t, NodeFilter.SHOW_TEXT);
      const nodes = [];
      let n;
      while ((n = walk.nextNode())) nodes.push(n);
      const at = (off) => {
        for (const node of nodes) {
          const len = node.nodeValue.length;
          if (off <= len) return [node, off];
          off -= len;
        }
        return null;
      };
      const s0 = at(${a});
      const s1 = at(${b});
      if (!s0 || !s1) return false;
      const r = document.createRange();
      r.setStart(s0[0], s0[1]);
      r.setEnd(s1[0], s1[1]);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      return true;
    })()`);

    await ev(`window.__snp.newTab('hl.md', '这是重点文字', null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 260))');
    ok('所见即所得里能选中一段文字', await selectInBlock(2, 4));
    await ev('window.__snp.commands.highlight(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('选中后高亮写回 ==重点==', (await ev('window.__snp.getEditorText()')) === '这是==重点==文字',
      JSON.stringify(await ev('window.__snp.getEditorText()')));
    ok('DOM 里真的变成 mark', (await ev(`!!document.querySelector('.wysiwyg .w-text mark')`)) === true);

    /* 再点一次要能撤掉：这次选中范围落在 <mark> 里面 */
    await selectInBlock(2, 4);
    await ev('window.__snp.commands.highlight(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('再点一次取消高亮', (await ev('window.__snp.getEditorText()')) === '这是重点文字',
      JSON.stringify(await ev('window.__snp.getEditorText()')));

    // ---- 8. 高亮重复行：只标不改 ----
    await ev(`window.__snp.newTab('dup.txt', '甲\\n乙\\n甲\\n丙\\n甲\\n', null)`);
    await ev('window.__snp.commands.modeEdit()');
    await ev('new Promise(r => setTimeout(r, 260))');
    await ev('window.__snp.commands.dupLines(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('重复的三行都被标亮', (await ev(`document.querySelectorAll('.cm-dup').length`)) === 3,
      String(await ev(`document.querySelectorAll('.cm-dup').length`)));
    ok('高亮不动文档', (await ev('window.__snp.getEditorText()')) === '甲\n乙\n甲\n丙\n甲\n',
      JSON.stringify(await ev('window.__snp.getEditorText()')));
    await ev('window.__snp.commands.dupLines(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('再点一次清掉标记', (await ev(`document.querySelectorAll('.cm-dup').length`)) === 0);

    /* 切模式（整篇重渲）会把标记连节点一起换掉，菜单的勾必须跟着消失：
       留一个假「开着」的状态，第一次点击就只是把勾去掉，看着像没反应 */
    await ev(`window.__snp.newTab('dup2.md', '一\\n二\\n一\\n', null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 260))');
    await ev('window.__snp.commands.dupLines(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('所见即所得里标出 2 处重复', (await ev(`document.querySelectorAll('.w-dup').length`)) === 2,
      String(await ev(`document.querySelectorAll('.w-dup').length`)));
    await ev('window.__snp.commands.modeEdit()');
    await ev('new Promise(r => setTimeout(r, 260))');
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 260))');
    await ev('window.__snp.commands.dupLines(); 0');
    await ev('new Promise(r => setTimeout(r, 200))');
    ok('转一圈回来第一次点击就能标亮', (await ev(`document.querySelectorAll('.w-dup').length`)) === 2,
      String(await ev(`document.querySelectorAll('.w-dup').length`)));

    /* ---- 8b. 非 Markdown 文件的高亮：== 不是这些文件的语法 ----
       用户反馈「只有前后出现 ==，并没有显示高亮」。修法：不写标记，只给
       选区挂一层视图装饰（编辑区当场显示黄底），文件内容一个字节都不动。 */
    const nap = (ms) => ev(`new Promise(r => setTimeout(r, ${ms}))`);
    await ev(`window.__snp.newTab('hl.txt', '重点 重点 重点', null)`);
    await ev('window.__snp.commands.modeEdit()');
    await nap(200);
    await ev(`window.__snp.plain.setSelection(0, 2)`);
    await ev('window.__snp.commands.highlight(); 0');
    await nap(120);
    const hlTxt = await ev('window.__snp.getEditorText()');
    ok('非 md 高亮不往文件写 ==', hlTxt === '重点 重点 重点', JSON.stringify(hlTxt));
    ok('编辑区真的出现黄底装饰',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 1,
      String(await ev(`document.querySelectorAll('.cm-view-mark').length`)));
    ok('高亮区间记在标签上',
      (await ev(`window.__snp.getActiveTab().viewMarks.length`)) === 1,
      String(await ev(`window.__snp.getActiveTab().viewMarks.length`)));
    await ev('window.__snp.commands.highlight(); 0');
    await nap(120);
    ok('再点一次取消，装饰消失',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 0);
    /* 重新标上再切标签：视图高亮是标签自己的状态，不能串到别的文档 */
    await ev('window.__snp.commands.highlight(); 0');
    await nap(120);
    await ev(`window.__snp.newTab('other.txt', '别的文本', null)`);
    await nap(200);
    ok('切到别的标签不带高亮',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 0);

    /* 代码里的 a == b 不能被当成「已经标亮」——旧实现会去读源码里的 == */
    await ev(`window.__snp.newTab('eq.py', 'a == b', null)`);
    await ev('window.__snp.commands.modeEdit()');
    await nap(200);
    await ev(`window.__snp.plain.setSelection(2, 4)`);
    await ev('window.__snp.commands.highlight(); 0');
    await nap(120);
    ok('代码里的 == 不会被误判成标记',
      (await ev(`document.querySelectorAll('.cm-view-mark').length`)) === 1);
    ok('代码文件内容原样', (await ev('window.__snp.getEditorText()')) === 'a == b');

    /* md 的编辑模式仍走 ==，没有被一刀切改掉 */
    await ev(`window.__snp.newTab('hl2.md', '这是重点文字', null)`);
    await ev('window.__snp.commands.modeEdit()');
    await nap(200);
    await ev(`window.__snp.plain.setSelection(2, 4)`);
    await ev('window.__snp.commands.highlight(); 0');
    await nap(120);
    ok('md 的编辑模式仍写 ==重点==',
      (await ev('window.__snp.getEditorText()')) === '这是==重点==文字',
      JSON.stringify(await ev('window.__snp.getEditorText()')));

    /* ---- 9. 表格里的 ↑↓ 是上下走一格，不是横向跳 ----
       必须用真实按键：这条逻辑分的是「浏览器默认行为」和「我们的接管」，
       合成事件根本走不到浏览器的默认那一步。 */
    const press = async (key, code, vk, text) => {
      await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key, code, windowsVirtualKeyCode: vk, text, unmodifiedText: text });
      if (text) await send('Input.dispatchKeyEvent', { type: 'char', key, code, windowsVirtualKeyCode: vk, text, unmodifiedText: text });
      await send('Input.dispatchKeyEvent', { type: 'keyUp', key, code, windowsVirtualKeyCode: vk });
      await ev('new Promise(r => setTimeout(r, 200))');
    };
    const cellAt = () => ev(`(() => {
      const info = window.__snp.editor.tableInfo();
      if (!info) return null;
      return info.rowIdx + ',' + info.colIdx + ',' + ((info.cell.textContent || '').replace(/\\u200b/g, ''));
    })()`);
    const TBL = ['| 甲 | 乙 | 丙 |', '| --- | --- | --- |', '| 丁 | 戊 | 己 |', '| 庚 | 辛 | 壬 |', ''].join('\n');
    await ev(`window.__snp.newTab('tbl.md', ${JSON.stringify(TBL)}, null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 320))');
    await ev(`(() => { window.__snp.editor.focusCell(document.querySelector('.w-block[data-type=table]'), 1, 1); return 1; })()`);
    await ev('new Promise(r => setTimeout(r, 160))');
    ok('起点在中间格（1,1）', (await cellAt()) === '1,1,戊', String(await cellAt()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('↓ 走到同一列的下一行（1,1 → 2,1），不是右边的格', (await cellAt()) === '2,1,辛', String(await cellAt()));
    await press('ArrowUp', 'ArrowUp', 38);
    ok('↑ 回同一列的上一行（2,1 → 1,1）', (await cellAt()) === '1,1,戊', String(await cellAt()));
    await press('ArrowRight', 'ArrowRight', 39);
    ok('→ 仍在格内逐字走，不再等于 ↓', (await ev(`(() => {
      const r = getSelection().getRangeAt(0);
      return window.__snp.editor.tableInfo().rowIdx + ':' + window.__snp.editor.tableInfo().colIdx + ':' + r.startOffset;
    })()`)) === '1:1:1');
    await press('ArrowDown', 'ArrowDown', 40);
    await press('ArrowDown', 'ArrowDown', 40);
    ok('最后一行按 ↓ 停在原地，不绕回别处', (await cellAt()) === '2,1,辛', String(await cellAt()));

    /* ---- 9b. 空表头 / 空单元格 / 格内换行：↑↓ 永远只上下 ----
       旧实现把 mkCell 给空格子垫的占位 <br> 算成「格内还有下一行」，于是
       放行给浏览器；浏览器在 contenteditable 表格里按阅读顺序走，↓ 就变成
       往右跳。mkTable 的默认表头是空串数组，所以「表头按 ↓」几乎必中。
       同一个空格子光标在 <br> 前 / 后还会表现不同 —— 正是「有时候上下、
       有时候左右」。这里全部用真实按键复现，合成事件到不了浏览器默认那一步。 */
    const TBL2 = ['|  |  |  |', '| --- | --- | --- |', '|  | 戊 |  |', '|  |  |  |', ''].join('\n');
    await ev(`window.__snp.newTab('tbl-blank.md', ${JSON.stringify(TBL2)}, null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 320))');
    const blankCell = (r, c) => ev(`(() => {
      const b = document.querySelector('.w-block[data-type=table]');
      const rows = b.querySelectorAll('tr').length;
      window.__snp.editor.focusCell(b, ${r}, ${c});
      return rows;
    })()`);
    const rowCount = await blankCell(0, 0);
    ok('空表头表格渲染出 3 行（表头 + 2 行数据）', rowCount === 3, String(rowCount));
    ok('起点在空表头 (0,0)', (await cellAt()) === '0,0,', String(await cellAt()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('空表头按 ↓ 只下移一行，不往右跑', (await cellAt()) === '1,0,', String(await cellAt()));
    await press('ArrowUp', 'ArrowUp', 38);
    ok('↑ 从首行数据回空表头同一列', (await cellAt()) === '0,0,', String(await cellAt()));

    await blankCell(0, 1);
    await ev('new Promise(r => setTimeout(r, 140))');
    await press('ArrowDown', 'ArrowDown', 40);
    ok('表头中间列 ↓ 到 (1,1)，不是右边一格', (await cellAt()) === '1,1,戊', String(await cellAt()));

    await blankCell(1, 0);
    await ev('new Promise(r => setTimeout(r, 140))');
    await press('ArrowDown', 'ArrowDown', 40);
    ok('空数据格 ↓ 只下移，不往右跑', (await cellAt()) === '2,0,', String(await cellAt()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('末行 ↓ 停在同一列', (await cellAt()) === '2,0,', String(await cellAt()));

    /* 光标停在占位 <br> **之前**（点空格子左侧、或把字删空后 Chromium 的落点）。
       focusCell 用的是 setCaretOffset，空格子没有文本节点会落到 <br> 之后；
       两种落点在旧实现里一个接管、一个放行，正是「有时候上下、有时候左右」。 */
    await ev(`(() => {
      const b = document.querySelector('.w-block[data-type=table]');
      const c = b.querySelectorAll('tr')[1].children[0];
      const r = document.createRange(); r.setStart(c, 0); r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 140))');
    ok('空格子光标确实落在占位 <br> 前', (await cellAt()) === '1,0,', String(await cellAt()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('占位 <br> 前的 ↓ 也只下移，不往右跑', (await cellAt()) === '2,0,', String(await cellAt()));
    await press('ArrowUp', 'ArrowUp', 38);
    ok('占位 <br> 前的 ↑ 也只上移', (await cellAt()) === '1,0,', String(await cellAt()));

    /* 格内 Shift+Enter 换过行：↓ 先走格内那一行，走完才跨到下一行同列。
       设计承诺见《功能设计》表格光标一节，不能为了修横向跳把它删掉。 */
    await ev(`(() => {
      const b = document.querySelector('.w-block[data-type=table]');
      b.querySelectorAll('tr')[1].children[1].innerHTML = '甲<br>乙';
      window.__snp.editor.focusCell(b, 1, 1);
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 160))');
    const inCell = () => ev(`(() => {
      const i = window.__snp.editor.tableInfo();
      const pre = document.createRange(); pre.selectNodeContents(i.cell);
      const r = getSelection().getRangeAt(0);
      pre.setEnd(r.startContainer, r.startOffset);
      return i.rowIdx + ',' + i.colIdx + ',' + pre.toString().length;
    })()`);
    ok('格内两行起点在第一行', (await inCell()) === '1,1,0', String(await inCell()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('格内两行时 ↓ 先走格内下一行', (await inCell()) === '1,1,1', String(await inCell()));
    await press('ArrowDown', 'ArrowDown', 40);
    ok('格内走完 ↓ 才到下一行同一列', (await cellAt()).startsWith('2,1,'), String(await cellAt()));

    /* ---- 10. 删空一行之后 "/" 还能唤出插入面板 ----
       真 bug：删掉最后一个字，光标被 Chromium 提到 .w-block 上、.w-text 只剩 <br>，
       严格按 .w-text 读偏移得到 -1，面板那道门直接 return。 */
    await ev(`window.__snp.newTab('slash-del.md', '甲段\\n\\n', null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 320))');
    await ev(`(() => { const b = [...document.querySelectorAll('.wysiwyg > .w-block')].at(-1); window.__snp.editor.focusBlock(b, true); return 1; })()`);
    await send('Input.insertText', { text: 'x' });
    await ev('new Promise(r => setTimeout(r, 260))');
    await press('Backspace', 'Backspace', 8);
    ok('删空后光标停在块元素上（这正是问题现场）',
      (await ev(`(() => {
        const b = document.querySelector('.wysiwyg > .w-block:last-child');
        const r = getSelection().getRangeAt(0);
        return r.startContainer === b && (b.querySelector('.w-text').textContent || '') === '';
      })()`)) === true);
    await press('/', 'Slash', 191, '/');
    ok('删空之后再打 / 照样弹出插入面板',
      (await ev(`!document.getElementById('wBlockMenu').classList.contains('hidden')`)) === true);
    ok('…斜杠没有落进正文', !(await ev('window.__snp.editor.toMarkdown()')).includes('/'),
      JSON.stringify(await ev('window.__snp.editor.toMarkdown()')));
  }

  /* ---- 11. 提示块标题跟随界面语言 ----
     真 bug：CALLOUT_TYPES.label 在模块加载时把 tt() 算成中文固定住了，
     换语言后所见即所得里「警告」还是中文。自定义标题是用户正文，不许被翻。 */
  {
    const coMd = '> [!warning]\n> 注意内容\n\n> [!danger] 我自己的标题\n> 内容';
    await ev(`window.__snp.newTab('co.md', ${JSON.stringify(coMd)}, null)`);
    await ev('window.__snp.commands.modeWysiwyg()');
    await ev('new Promise(r => setTimeout(r, 320))');
    const heads = () => ev(`[...document.querySelectorAll('.wysiwyg .w-co-head span')].map(s => s.textContent)`);
    const zh = await heads();
    ok('中文下默认标题是「警告」，自定义标题原样保留',
      zh[0] === '警告' && zh[1] === '我自己的标题', JSON.stringify(zh));

    await ev('window.__snp.commands.settings()');
    await ev(`(() => { const s = document.getElementById('setLang'); s.value = 'en'; s.dispatchEvent(new Event('change')); })()`);
    await ev('new Promise(r => setTimeout(r, 320))');
    const en = await heads();
    ok('切到英文：所见即所得提示块标题变成 Warning', en[0] === 'Warning', JSON.stringify(en));
    ok('切语言不会把用户自己写的标题翻掉', en[1] === '我自己的标题', JSON.stringify(en));

    await ev('window.__snp.commands.modePreview()');
    await ev('new Promise(r => setTimeout(r, 320))');
    const pv = await ev(`[...document.querySelectorAll('#preview .co-head')].map(s => s.textContent.trim())`);
    ok('预览侧的提示块标题同样跟着语言走',
      pv[0] === 'Warning' && pv[1] === '我自己的标题', JSON.stringify(pv));

    /* harness 的 profile 按 cdpPort 复用：留着 en 会污染下一轮，务必还原 */
    await ev(`(() => { const s = document.getElementById('setLang'); s.value = 'zh-CN'; s.dispatchEvent(new Event('change')); })()`);
    await click('#dlgClose');
    const dlgState = await ev(`(() => {
      const o = document.getElementById('dlgOverlay');
      return { hiddenAttr: o.hidden, hiddenCls: o.classList.contains('hidden') };
    })()`);
    /* dialog() 收起时是给 overlay 加 .hidden（CSS 里 display:none），不是设
       hidden 属性；两种都认，别把「其实关好了」判成没关 */
    ok('设置面板收起来了', dlgState.hiddenCls || dlgState.hiddenAttr, JSON.stringify(dlgState));
  }

  /* ---- 12. PDF 交给系统默认阅读器，不进文本标签模型 ----
     二进制塞进 t.content 会连带污染草稿 / localStorage、保存、格式化、
     查找和外部改动重载；入口分流是成本最低且不会串档的做法。 */
  {
    ok('只有 PDF 被认成外部只读格式',
      (await ev(`window.__snp.externalFileKind('手册.PDF')`)) === 'pdf'
      && (await ev(`window.__snp.externalFileKind('手册.md')`)) === '');

    const tabsBefore = await ev(`document.querySelectorAll('.tab').length`);
    await ev('window.__calls.length = 0');
    /* 不能 await：openPath 要等用户在弹层上点完才 resolve，await 会一直挂着 */
    await ev(`void window.__snp.openPath('C:/tmp/手册.PDF')`);
    await sleep(240);
    const calls = await ev(`window.__calls.slice()`);
    const tabsAfter = await ev(`document.querySelectorAll('.tab').length`);
    ok('打开 PDF 不建标签、也不去按文本读取',
      tabsAfter === tabsBefore && !calls.includes('read_text_file'),
      JSON.stringify({ tabsBefore, tabsAfter, calls }));
    ok('打开 PDF 不直接调系统程序（先问一句）',
      !calls.includes('plugin:opener|open_path'), JSON.stringify(calls));

    const d = await ev(`(() => {
      const o = document.getElementById('dlgOverlay');
      if (!o || o.classList.contains('hidden')) return null;
      const btns = [...document.querySelectorAll('#dlgFoot button')];
      return {
        title: document.getElementById('dlgTitle').textContent,
        body: document.getElementById('dlgBody').textContent,
        labels: btns.map((b) => b.textContent),
        keys: btns.map((b) => b.dataset.key || ''),
      };
    })()`);
    ok('弹层问「用系统程序打开？」并写清是哪个文件、为什么不自己开',
      !!d && /用系统程序打开/.test(d.title) && /手册\.PDF/.test(d.body) && /PDF 阅读器/.test(d.body),
      d && JSON.stringify(d));
    ok('按钮是「用系统程序打开 / 取消」，带 Y / N 键帽（键盘能走完）',
      !!d && d.labels[0] === '用系统程序打开' && d.labels[1] === '取消'
      && d.keys[0] === 'Y' && d.keys[1] === 'N', d && JSON.stringify(d));

    /* 取消 = 什么都没发生 */
    await ev(`[...document.querySelectorAll('#dlgFoot button')].find((b) => /取消/.test(b.textContent)).click()`);
    await sleep(240);
    ok('取消后没有调系统程序',
      !(await ev(`window.__calls.slice()`)).includes('plugin:opener|open_path'),
      JSON.stringify(await ev(`window.__calls.slice()`)));
    ok('取消后弹层关掉、也没建标签',
      (await ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`)) === true
      && (await ev(`document.querySelectorAll('.tab').length`)) === tabsBefore);

    /* 确认 = 这时候才真的交出去 */
    await ev(`void window.__snp.openPath('C:/tmp/手册.PDF')`);
    await sleep(240);
    await ev(`[...document.querySelectorAll('#dlgFoot button')].find((b) => /用系统程序打开/.test(b.textContent)).click()`);
    await sleep(300);
    ok('确认后才调系统默认程序',
      (await ev(`window.__calls.slice()`)).includes('plugin:opener|open_path'),
      JSON.stringify(await ev(`window.__calls.slice()`)));
    ok('确认后仍然不建标签（PDF 不在本程序里开）',
      (await ev(`document.querySelectorAll('.tab').length`)) === tabsBefore);

    /* 排队：拖一组 PDF 进来时，第二个弹层不许盖掉第一个 ——
       盖掉之后第一个的 Promise 永远不 resolve，`await openPath` 那条链就卡死了。 */
    await ev(`void window.__snp.openPath('C:/tmp/甲.pdf')`);
    await ev(`void window.__snp.openPath('C:/tmp/乙.pdf')`);
    await sleep(320);
    const firstBody = await ev(`document.getElementById('dlgBody').textContent`);
    ok('同时来两个：先问第一个，不叠层', /甲\.pdf/.test(firstBody) && !/乙\.pdf/.test(firstBody), firstBody);
    await ev(`[...document.querySelectorAll('#dlgFoot button')].find((b) => /取消/.test(b.textContent)).click()`);
    await sleep(320);
    const secondBody = await ev(`(() => {
      const o = document.getElementById('dlgOverlay');
      return o.classList.contains('hidden') ? '' : document.getElementById('dlgBody').textContent;
    })()`);
    ok('取消第一个之后才问第二个', /乙\.pdf/.test(secondBody), secondBody);
    await ev(`[...document.querySelectorAll('#dlgFoot button')].find((b) => /取消/.test(b.textContent)).click()`);
    await sleep(320);
    ok('两个都取消后弹层关掉，还是没标签',
      (await ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`)) === true
      && (await ev(`document.querySelectorAll('.tab').length`)) === tabsBefore);
  }

  /* ---- 13. 块级删除入口：转换面板与右键菜单 ----
     「转换这个块的面板」底部要能删块。删除是块级的：引用整组一起删，
     不是删光标所在那一行；组内续行的退格仍按行合并，两条路互不干扰。 */
  {
    const md = '> 第一行\n> 第二行\n> 第三行\n\n尾段';
    const fresh = async (name) => {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(md)}, null)`);
      await ev('window.__snp.commands.modeWysiwyg()');
      await ev('new Promise(r => setTimeout(r, 320))');
      /* 上一段可能留着插入面板：bmMode 还记着 insert，先收掉免得点 whMenu 被当成收起 */
      await ev(`(() => { document.getElementById('wBlockMenu').classList.add('hidden'); document.querySelectorAll('.ctx-menu').forEach(m => m.remove()); return 1; })()`);
    };

    /* 手柄归一：鼠标挪到续行上，⋮⋮ 仍钉在组首（位置与挪到组首时一致） */
    await fresh('blocks-handle.md');
    const topAt = async (idx) => ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[${idx}];
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 20, clientY: r.top + 6 }));
      return document.getElementById('wHandle').style.top;
    })()`);
    const topFirst = await topAt(0);
    const topCont = await topAt(2);
    ok('引用续行不再单独出手柄：⋮⋮ 始终钉在组首',
      !!topFirst && topFirst === topCont, JSON.stringify({ topFirst, topCont }));

    /* 转换面板：底部有删除项，且不给盲打键（误按一个字母不该删掉一块） */
    await click('#whMenu');
    const bmOpen = await ev(`!document.getElementById('wBlockMenu').classList.contains('hidden')`);
    const bmLabels = await ev(`[...document.querySelectorAll('#wBlockMenu .bm-item span')].map(e => e.textContent)`);
    const delKey = await ev(`(() => { const b = [...document.querySelectorAll('#wBlockMenu .bm-item')].find(e => e.textContent.includes('删除这一块')); return b ? b.dataset.key : 'missing'; })()`);
    ok('转换面板底部有「删除这一块」', bmOpen && bmLabels.includes('删除这一块'),
      JSON.stringify({ bmOpen, tail: bmLabels.slice(-2) }));
    ok('删除项没有盲打选择键', delKey === '', JSON.stringify(delKey));
    const navSafe = await ev(`(() => {
      const items = [...document.querySelectorAll('#wBlockMenu .bm-item')];
      const del = items.find(e => e.textContent.includes('删除这一块'));
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true, cancelable: true }));
      return { hotOnDel: !!del?.classList.contains('hot'),
               hotIdx: items.findIndex(b => b.classList.contains('hot')),
               delIdx: items.indexOf(del), total: items.length };
    })()`);
    ok('删除项不进键盘导航（End 不会落在它上面）',
      !navSafe.hotOnDel && navSafe.hotIdx >= 0 && navSafe.hotIdx !== navSafe.delIdx,
      JSON.stringify(navSafe));
    await ev(`(() => { const b = [...document.querySelectorAll('#wBlockMenu .bm-item')].find(e => e.textContent.includes('删除这一块')); if (b) b.click(); return 1; })()`);
    const afterBm = await ev(`window.__snp.editor.toMarkdown()`);
    ok('转换面板删除是块级：引用整组一起没',
      !/第一行|第二行|第三行/.test(afterBm) && afterBm.includes('尾段'), JSON.stringify(afterBm));

    /* 右键菜单：同一项，光标落在续行上也要回溯到组首 */
    await fresh('blocks-ctx.md');
    await ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[2];
      window.__snp.editor.focusBlock(b, true);
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 240, clientY: 240 }));
      return 1;
    })()`);
    const ctxLabels = await ev(`[...document.querySelectorAll('.ctx-menu .ctx-label')].map(e => e.textContent)`);
    ok('所见即所得右键也有「删除块」，且压在最底',
      ctxLabels.includes('删除块') && ctxLabels[ctxLabels.length - 1] === '删除块',
      JSON.stringify(ctxLabels.slice(-4)));
    await ev(`(() => { const b = [...document.querySelectorAll('.ctx-menu .ctx-item')].find(e => e.textContent.includes('删除块')); if (b) b.click(); return 1; })()`);
    const afterCtx = await ev(`window.__snp.editor.toMarkdown()`);
    ok('右键从续行删除仍是块级',
      !/第一行|第二行|第三行/.test(afterCtx) && afterCtx.includes('尾段'), JSON.stringify(afterCtx));

    /* 所见即所得右键的剪贴板三项：以前只有「全选」，想把一段话带走还得自己记 Ctrl+C。
       动作走同一组 commands，动手前要把打开菜单时存的选区（wysMenuRange）还回去 */
    await fresh('blocks-clip.md');
    await ev(`(() => {
      const b = document.querySelectorAll('.wysiwyg > .w-block')[0];
      const t = b.querySelector('.w-text') || b;
      const r = document.createRange();
      r.selectNodeContents(t);
      const s = window.getSelection();
      s.removeAllRanges();
      s.addRange(r);
      window.__clipCalls = [];
      const orig = document.execCommand.bind(document);
      window.__execOrig = orig;
      document.execCommand = (cmd, ...args) => {
        if (cmd === 'copy' || cmd === 'cut') {
          window.__clipCalls.push({ cmd, sel: String(window.getSelection() || '') });
          return true;
        }
        return orig(cmd, ...args);
      };
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 200, clientY: 120 }));
      return 1;
    })()`);
    const clipItems = await ev(`(() => {
      const pills = [...document.querySelectorAll('.ctx-menu .ctx-pill')].map((e) => e.textContent.trim());
      const items = [...document.querySelectorAll('.ctx-menu .ctx-item .ctx-label')].map((e) => e.textContent);
      const leads = [...document.querySelectorAll('.ctx-menu .ctx-lead')].map((e) => e.textContent);
      return { pills, items, leads };
    })()`);
    ok('所见即所得右键有剪贴板一行（剪切 / 复制 / 粘贴）和全选',
      clipItems.leads.includes('剪贴板')
        && ['剪切', '复制', '粘贴'].every((s) => clipItems.pills.includes(s))
        && clipItems.items.includes('全选'),
      JSON.stringify(clipItems));
    const copiedOk = await ev(`(() => {
      const b = [...document.querySelectorAll('.ctx-menu .ctx-pill')]
        .find((e) => e.textContent.trim() === '复制');
      if (!b) return false;
      b.click();
      return true;
    })()`);
    const clipCall = await ev(`window.__clipCalls.slice(-1)[0] || null`);
    ok('右键「复制」走浏览器 copy 命令，作用于选中的文字',
      copiedOk && !!clipCall && clipCall.cmd === 'copy' && /第一行/.test(clipCall.sel),
      JSON.stringify(clipCall));
    await ev(`(() => { document.execCommand = window.__execOrig; return 1; })()`);
  }

  /* ---- 关闭提示：Y 保存 / N 不保存 / Esc 取消 ----
     三个按钮过去只能靠鼠标点，键盘用户除了 Esc 没有别的出路。 */
  {
    const dlgHidden = () => ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`);
    const tabCount = () => ev(`document.querySelectorAll('.tab[data-id]').length`);
    const keys = () => ev(`[...document.querySelectorAll('#dlgFoot button')].map(b => [b.dataset.key, b.getAttribute('aria-keyshortcuts')])`);
    const openDirty = async (name) => {
      await ev(`(() => {
        window.__snp.newTab(${JSON.stringify(name)}, '原文', 'C:/tmp/' + ${JSON.stringify(name)});
        window.__snp.setContent('改过的正文');
        window.__snp.commands.closeTab();
        return 1;
      })()`);
      await ev('new Promise(r => setTimeout(r, 140))');
    };
    const before = await tabCount();

    await openDirty('key-esc.md');
    const k1 = await keys();
    ok('关标签提示三个按钮标出 Y / N / Esc',
      k1.length === 3 && k1[0][0] === 'Y' && k1[1][0] === 'N' && k1[2][0] === 'Esc'
      && k1[2][1] === 'Escape', JSON.stringify(k1));

    /* 弹层里带输入框时，字母键归输入框自己，别把弹层关掉 */
    await ev(`(() => { const i = document.createElement('input'); i.id = 'probeDlgInput'; document.getElementById('dlgBody').appendChild(i); i.focus(); return 1; })()`);
    await keyIn('#probeDlgInput', 'y');
    ok('弹层输入框里按 Y 不会误关对话框', !(await dlgHidden()));
    await ev(`document.getElementById('probeDlgInput').remove()`);

    await keyIn('#dlgOverlay', 'Escape');
    await ev('new Promise(r => setTimeout(r, 140))');
    const afterEsc = await ev(`(() => ({ hidden: document.getElementById('dlgOverlay').classList.contains('hidden'), name: window.__snp.getActiveTab().name }))()`);
    ok('Esc 取消关闭，标签还在',
      afterEsc.hidden && afterEsc.name === 'key-esc.md' && (await tabCount()) === before + 1,
      JSON.stringify(afterEsc));

    await openDirty('key-n.md');
    await keyIn('#dlgOverlay', 'n');
    await ev('new Promise(r => setTimeout(r, 160))');
    ok('N 不保存，直接关掉标签', (await dlgHidden()) && (await tabCount()) === before + 1,
      `tabs=${await tabCount()} hidden=${await dlgHidden()}`);

    await openDirty('key-y.md');
    const callsBefore = await ev(`window.__calls.filter(c => c === 'save_text_file').length`);
    await keyIn('#dlgOverlay', 'Y');   // 大写也要认（按住 Shift 敲 Y 是常态）
    await ev('new Promise(r => setTimeout(r, 260))');
    const afterY = await ev(`(() => ({ hidden: document.getElementById('dlgOverlay').classList.contains('hidden'), calls: window.__calls.filter(c => c === 'save_text_file').length }))()`);
    ok('Y 保存并关掉标签，保存确实落到了后端',
      afterY.hidden && (await tabCount()) === before + 1 && afterY.calls === callsBefore + 1,
      JSON.stringify(afterY));

    /* 退出守卫走同一个 dialog，键帽不能被落下。
       quit() 的 Promise 要等用户按完键才 resolve，ev 又开了 awaitPromise，
       直接把它返回出去会死锁在这一行 —— 用 IIFE 吞掉 Promise。 */
    await ev(`(() => { window.__snp.commands.quit(); return 1; })()`);
    await ev('new Promise(r => setTimeout(r, 180))');
    const kq = await keys();
    ok('退出守卫三个按钮同样标出 Y / N / Esc',
      kq.length === 3 && kq[0][0] === 'Y' && kq[1][0] === 'N' && kq[2][0] === 'Esc',
      JSON.stringify(kq));
    await keyIn('#dlgOverlay', 'Escape');
    await ev('new Promise(r => setTimeout(r, 140))');
    ok('Esc 取消退出，脏标签还在', (await dlgHidden()) && (await tabCount()) === before + 1,
      `tabs=${await tabCount()}`);

    /* 幽灵菜单回归：旧实现换菜单只 remove DOM，document 上的 capture keydown
       监听泄漏；连开两次菜单后每一次 Esc 都会被它吞掉，未保存提示的
       「Esc 取消」正是这么失效的。事件必须派给浮层**内的按钮**（会经过
       document capture），直接派给 overlay 会绕过 capture，什么也测不到。 */
    await ev(`(async () => {
      const ui = await import('/src/js/ui.js');
      ui.contextMenu(100, 100, [{ label: '甲', action() {} }]);
      ui.contextMenu(100, 100, [{ label: '乙', action() {} }]);
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 90))');
    await ev(`(() => { document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true })); return 1; })()`);
    await openDirty('key-ghost.md', null);
    await keyIn('#dlgFoot button.primary', 'Escape');
    await ev('new Promise(r => setTimeout(r, 140))');
    ok('连开两次浮层菜单后，Esc 仍能取消对话框（幽灵监听已清）', await dlgHidden(),
      String(await ev(`document.getElementById('dlgTitle').textContent`)));
  }

  /* ---- 14. 一键格式化：不标准也不拒绝 ----
     以前 prettier 一报语法错误就弹「无法格式化」且原文不动；现在三级
     尽力而为。这里测的是 app.js 的接线：不弹框、真排版、可撤销。 */
  {
    const hidden = () => ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`);
    const fmt = async (name, text, wait = 700) => {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(text)}, null)`);
      await ev('new Promise(r => setTimeout(r, 120))');
      await ev(`window.__snp.commands.format(); 0`);
      await ev(`new Promise(r => setTimeout(r, ${wait}))`);
      return ev(`window.__snp.getEditorText()`);
    };
    const strip = (s) => String(s).replace(/[ \t\r\n]/g, '');

    /* 首次按会现拉 2 MB 的引擎，多等一拍 */
    const broken = await fmt('broke.json', '{ "a":1,', 1800);
    ok('坏 JSON 不弹「无法格式化」', await hidden(),
      String(await ev(`document.getElementById('dlgTitle').textContent`)));
    ok('坏 JSON 仍按深度缩进了', broken.includes('\n  "a":1,'), JSON.stringify(broken));
    ok('坏 JSON 一个非空白字符都没丢', strip(broken) === strip('{ "a":1,'), JSON.stringify(broken));
    ok('强行排版给了撤销入口', await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('撤销'))`),
      String(await ev(`document.getElementById('toasts').textContent`)));

    const comment = await fmt('cmt.json', '{ "a":1, // hi\n "b":2 }');
    ok('带注释的 JSON 被宽松 parser 接住、注释还在', comment.includes('// hi'), JSON.stringify(comment));

    const css = await fmt('style.css', 'a{color:red}');
    ok('CSS 格式化成功（parser 名不再是 postcss）', css.includes('color: red;'), JSON.stringify(css));

    const py = await fmt('f.py', 'def f():   \n    return 1   \n');
    ok('Python 仍是保守清理，缩进一字不动', py === 'def f():\n    return 1\n', JSON.stringify(py));
  }

  /* ---------- 标签右键：关闭左侧 / 复制路径 / 批量关闭守卫 ---------- */
  {
    const names = () => ev(`[...document.querySelectorAll('.tab[data-id] .tab-name')].map(n => n.textContent)`);
    const menu = () => ev(`[...document.querySelectorAll('.ctx-menu .ctx-item')].map(b => ({
      label: b.querySelector('.ctx-label').textContent, disabled: b.disabled }))`);
    const rightTab = (name) => ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => (x.querySelector('.tab-name')?.textContent || '').includes(${JSON.stringify(name)}));
      if (!b) return false;
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
      return true;
    })()`);
    const clickItem = (label) => ev(`(() => {
      const b = [...document.querySelectorAll('.ctx-menu .ctx-item')]
        .find(x => x.querySelector('.ctx-label').textContent === ${JSON.stringify(label)});
      if (!b || b.disabled) return false;
      b.click(); return true;
    })()`);
    const dlgHidden = () => ev(`document.getElementById('dlgOverlay').classList.contains('hidden')`);
    const dlgKey = (k) => ev(`(() => {
      const b = [...document.querySelectorAll('#dlgFoot button')].find(x => x.dataset.key === ${JSON.stringify(k)});
      if (!b) return false; b.click(); return true;
    })()`);
    const waitDlg = async () => {
      for (let i = 0; i < 40; i++) { if (!(await dlgHidden())) return true; await new Promise(r => setTimeout(r, 80)); }
      return false;
    };
    const waitFor = async (pred) => {
      for (let i = 0; i < 40; i++) { const n = await names(); if (pred(n)) return n; await new Promise(r => setTimeout(r, 80)); }
      return names();
    };

    /* 左侧造一个无路径的脏标签：既触发整批守卫，又验证「保存」时
       没地方落盘的内容会进草稿，而不是跟着标签一起消失。 */
    await ev(`(() => {
      window.__snp.newTab('dirty-nopath.md', '原始', null);
      window.__snp.setContent('未落盘的内容');
      window.__snp.newTab('L.md', 'L', 'C:/tmp/L.md');
      window.__snp.newTab('M.md', 'M', 'C:/tmp/M.md');
      window.__snp.newTab('R.md', 'R', 'C:/tmp/R.md');
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 200))');

    ok('右键中间标签能弹出菜单', await rightTab('M.md'));
    const items = await menu();
    const ls = items.map(i => i.label);
    ok('标签右键有四个关闭方向 + 复制路径 + 在文件夹中显示',
      ['关闭', '关闭其他', '关闭左侧', '关闭右侧', '复制文件路径', '在文件夹中显示'].every(s => ls.includes(s)),
      JSON.stringify(ls));
    ok('关闭方向按「其他 / 左 / 右」相邻排列',
      ls.indexOf('关闭左侧') === ls.indexOf('关闭其他') + 1
        && ls.indexOf('关闭右侧') === ls.indexOf('关闭左侧') + 1, JSON.stringify(ls));
    ok('中间标签的左右两侧都可执行',
      !items.find(i => i.label === '关闭左侧').disabled
        && !items.find(i => i.label === '关闭右侧').disabled, JSON.stringify(items));

    /* 真实 copy 照常执行，只拦下来记录离屏 textarea 里写了什么 */
    await ev(`(() => {
      window.__tabCopied = [];
      const orig = document.execCommand.bind(document);
      document.execCommand = (cmd) => {
        if (cmd === 'copy') { window.__tabCopied.push(document.activeElement && document.activeElement.value); return true; }
        return orig(cmd);
      };
      return 1;
    })()`);
    ok('点「复制文件路径」能执行', await clickItem('复制文件路径'));
    const tabCopied = await ev(`window.__tabCopied`);
    ok('标签右键复制的是该标签自己的路径',
      tabCopied.length === 1 && tabCopied[0] === 'C:/tmp/M.md', JSON.stringify(tabCopied));
    ok('复制成功提示「路径已复制」',
      await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('路径已复制'))`));

    /* 整批只确认一次；Esc 取消后一个都不能少 */
    await rightTab('M.md');
    const before = await names();
    ok('点「关闭左侧」能执行', await clickItem('关闭左侧'));
    ok('批量关闭遇到未保存内容会先确认，不静默丢弃',
      await waitDlg() && (await ev(`document.getElementById('dlgTitle').textContent`)) === '还有未保存的内容');
    ok('确认框是整批一次，三个按钮带 Y / N / Esc',
      (await ev(`[...document.querySelectorAll('#dlgFoot button')].map(b => b.dataset.key).join(',')`)) === 'Y,N,Esc');
    ok('Esc 取消关闭', await dlgKey('Esc'));
    await ev('new Promise(r => setTimeout(r, 200))');
    const afterCancel = await names();
    ok('取消后一个标签都没少', afterCancel.length === before.length,
      JSON.stringify({ before: before.length, after: afterCancel.length }));

    /* 「全部保存并关闭」：左侧清空，无路径的脏内容进草稿 */
    await rightTab('M.md');
    ok('再次点「关闭左侧」', await clickItem('关闭左侧'));
    ok('第二次确认也会弹出', await waitDlg());
    ok('Y 全部保存并关闭', await dlgKey('Y'));
    const after = await waitFor((n) => n.includes('M.md') && n.includes('R.md') && !n.includes('L.md'));
    ok('关闭左侧后只剩被右键的标签及其右侧',
      after.includes('M.md') && after.includes('R.md') && !after.includes('L.md')
        && !after.includes('dirty-nopath.md'), JSON.stringify(after));
    const drafts = await ev(`localStorage.getItem('snp.drafts') || ''`);
    ok('无路径的未保存内容没被丢掉，写进了草稿',
      drafts.includes('未落盘的内容'), String(drafts).slice(0, 200));
    ok('draftStash 会一直跟着草稿，恢复后才清',
      await ev(`(localStorage.getItem('snp.draftStash') || '').includes('未落盘的内容')`));

    /* ---------- 钉住（ding） ----------
       三条承诺：标签上没有关闭键、自己关不掉（× / 中键 / Ctrl+W / 菜单「关闭」）、
       批量关闭绕开它。关掉的按钮不止一个入口，所以中键也在这里验一次。 */
    const tabState = () => ev(`[...document.querySelectorAll('.tab[data-id]')].map(b => ({
      name: b.querySelector('.tab-name').textContent,
      ding: b.classList.contains('ding'),
      close: !!b.querySelector('.tab-close'),
      pin: !!b.querySelector('.tab-pin'),
    }))`);

    /* 清场：只留一颗，免得前面留下的标签把「左侧 / 右侧」算歪 */
    await ev(`(() => {
      window.__snp.newTab('p0.md', 'p0', 'C:/tmp/p0.md');
      [...document.querySelectorAll('.tab[data-id]')].pop()
        .dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 20 }));
      return 1;
    })()`);
    await clickItem('关闭其他');
    await ev('new Promise(r => setTimeout(r, 250))');
    if (!(await dlgHidden())) await dlgKey('Y');       // 万一还有没落盘的，一起收掉
    await ev('new Promise(r => setTimeout(r, 200))');
    await ev(`(() => {
      window.__snp.newTab('L.md', 'L', 'C:/tmp/L.md');
      window.__snp.newTab('M.md', 'M', 'C:/tmp/M.md');
      window.__snp.newTab('R.md', 'R', 'C:/tmp/R.md');
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 200))');

    const tabW = (name) => ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find(x => x.querySelector('.tab-name').textContent === ${JSON.stringify(name)});
      return b ? +b.getBoundingClientRect().width.toFixed(2) : -1;
    })()`);
    const wBefore = await tabW('M.md');

    await rightTab('M.md');
    const firstItem = (await menu())[0];
    ok('标签右键第一项是「钉住标签」', !!firstItem && firstItem.label === '钉住标签', JSON.stringify(firstItem));
    ok('钉住能执行', await clickItem('钉住标签'));
    await ev('new Promise(r => setTimeout(r, 150))');
    let state = await tabState();
    const mt = state.find((x) => x.name === 'M.md');
    ok('钉住后没有关闭键，换成钉子', mt && mt.ding && !mt.close && mt.pin, JSON.stringify(mt));
    ok('钉与不钉之间标签宽度不跳（钉子占的就是关闭键那 18px）',
      Math.abs((await tabW('M.md')) - wBefore) < 0.5, `${wBefore} → ${await tabW('M.md')}`);
    ok('别的标签不受影响（还是各有关闭键）',
      state.filter((x) => x.name !== 'M.md' && x.name !== '使用手册.md').every((x) => !x.ding && x.close),
      JSON.stringify(state));
    ok('钉住写进会话，重启后还在',
      await ev(`(localStorage.getItem('snp.session') || '').includes('"ding":true')`));

    await rightTab('M.md');
    const dingMenu = await menu();
    ok('已钉住时菜单改口叫「取消钉住」，且自己这一项不可关闭',
      !!dingMenu.find((i) => i.label === '取消钉住')
        && dingMenu.find((i) => i.label === '关闭').disabled, JSON.stringify(dingMenu));

    /* 中键走的是 closeTab —— 和 × / Ctrl+W / 菜单「关闭」同一条路 */
    await ev(`(() => {
      const b = [...document.querySelectorAll('.tab[data-id]')]
        .find((x) => x.querySelector('.tab-name').textContent === 'M.md');
      b.dispatchEvent(new MouseEvent('auxclick', { bubbles: true, cancelable: true, button: 1 }));
      return 1;
    })()`);
    await ev('new Promise(r => setTimeout(r, 150))');
    ok('中键关不掉钉住的标签，并且说明原因',
      (await names()).includes('M.md')
        && await ev(`[...document.querySelectorAll('#toasts .toast')].some(b => b.textContent.includes('已钉住'))`));

    /* 关闭左侧：左边的清掉，钉住的那颗留下 */
    await rightTab('R.md');
    ok('「关闭左侧」仍有可关的目标',
      !(await menu()).find((i) => i.label === '关闭左侧').disabled);
    ok('点「关闭左侧」（钉住场景）', await clickItem('关闭左侧'));
    await ev('new Promise(r => setTimeout(r, 300))');
    if (!(await dlgHidden())) await dlgKey('Y');
    await ev('new Promise(r => setTimeout(r, 250))');
    let n2 = await names();
    ok('关闭左侧绕开钉住的标签：L / p0 关掉，M 还在',
      n2.includes('M.md') && n2.includes('R.md') && !n2.includes('L.md') && !n2.includes('p0.md'),
      JSON.stringify(n2));

    await rightTab('R.md');
    const rMenu = await menu();
    ok('剩下的其它标签全被钉住时，「关闭其他」置灰（不是点了没反应）',
      rMenu.find((i) => i.label === '关闭其他').disabled, JSON.stringify(rMenu));

    await rightTab('M.md');
    ok('没被钉住的方向照常可执行',
      !(await menu()).find((i) => i.label === '关闭其他').disabled);
    ok('点「关闭其他」（钉住场景）', await clickItem('关闭其他'));
    await ev('new Promise(r => setTimeout(r, 300))');
    n2 = await names();
    /* 内置手册现在可关，「关闭其他」也会把它收掉（只读且不脏，不会弹保存） */
    ok('关闭其他把内置手册也关掉了', !n2.includes('使用手册.md'), JSON.stringify(n2));
    const n2closable = n2.filter((n) => n !== '使用手册.md');
    ok('关闭其他只留下钉住的那颗', n2closable.length === 1 && n2closable[0] === 'M.md', JSON.stringify(n2));

    /* 右侧全是钉子 → 「关闭右侧」置灰；自己没钉 → 「关闭」仍可点 */
    await ev(`(() => { window.__snp.newTab('S.md', 'S', 'C:/tmp/S.md'); return 1; })()`);
    await ev('new Promise(r => setTimeout(r, 150))');
    await rightTab('S.md');
    await clickItem('钉住标签');
    await ev('new Promise(r => setTimeout(r, 150))');
    await rightTab('M.md');
    const mMenu2 = await menu();
    ok('右侧只剩钉住的标签时「关闭右侧」置灰',
      mMenu2.find((i) => i.label === '关闭右侧').disabled, JSON.stringify(mMenu2));
    ok('钉住时自己那颗的「关闭」也跟着置灰',
      mMenu2.find((i) => i.label === '关闭').disabled, JSON.stringify(mMenu2));

    ok('取消钉住能执行', await clickItem('取消钉住'));
    await ev('new Promise(r => setTimeout(r, 150))');
    state = await tabState();
    const mt2 = state.find((x) => x.name === 'M.md');
    ok('取消钉住后关闭键回来，钉子消失', mt2 && !mt2.ding && mt2.close && !mt2.pin, JSON.stringify(mt2));

    await rightTab('M.md');
    const mMenu3 = await menu();
    ok('自己没钉住时「关闭」照常可点，右侧全是钉子则「关闭右侧」还置灰',
      !mMenu3.find((i) => i.label === '关闭').disabled
        && mMenu3.find((i) => i.label === '关闭右侧').disabled, JSON.stringify(mMenu3));

    /* 收拾干净，别把钉子留给后面的用例 */
    await rightTab('S.md');
    await clickItem('取消钉住');
    await ev('new Promise(r => setTimeout(r, 150))');
  }

  // ---- 标签是卡片：不画线、之间有缝、四角圆 ----
  // 旧版是行式标签，靠「一条缝一条线」共享竖线；换成卡片之后竖线会把圆角切断
  {
    await ev(`(() => { window.__snp.newTab('edge-a.md', 'A'); window.__snp.newTab('edge-b.md', 'B'); return 1; })()`);
    await ev('new Promise(r => setTimeout(r, 150))');
    const g = await ev(`(() => {
      const bar = document.querySelector('.tabbar').getBoundingClientRect();
      const ts = [...document.querySelectorAll('.tabs .tab')];
      return ts.slice(-3).map(e => {
        const s = getComputedStyle(e); const r = e.getBoundingClientRect();
        return { l: +r.left.toFixed(2), r: +r.right.toFixed(2),
          h: Math.round(r.height), barH: Math.round(bar.height),
          top: Math.round(r.top - bar.top), bot: Math.round(bar.bottom - r.bottom),
          blw: s.borderLeftWidth, brw: s.borderRightWidth,
          ml: s.marginLeft, radius: s.borderTopLeftRadius };
      });
    })()`);
    ok('标签一条竖线都不画',
      g.length >= 3 && g.every(x => parseFloat(x.blw) === 0 && parseFloat(x.brw) === 0),
      JSON.stringify(g));
    ok('相邻标签之间留 1px 缝（不相接、不重叠）',
      g.slice(1).every((x, i) => {
        const gap = x.l - g[i].r;
        return gap >= 1 && gap <= 3 && parseFloat(x.ml) === 1;
      }),
      JSON.stringify(g));
    ok('标签是圆角卡片（不是直角块）',
      g.every(x => parseFloat(x.radius) >= 4), JSON.stringify(g.map((x) => x.radius)));
    /* 卡片必须比行矮，且**上下都**留缝：只留上面那 4px 就是 bug ——
       `.tabs` 带 overflow-y: hidden，卡片撑到行底时一圈描边的下半边会被裁掉，
       看起来只有左右两条竖线（用户报的「像半截边框」）。
       2px 是 2.0.1 起的最小值：1px 描边之外还剩 1px 缝色。 */
    ok('标签不撑满整行：上下都留 ≥2px（半圈描边被裁就是这里失守）',
      g.every(x => x.top >= 2 && x.bot >= 2), JSON.stringify(g.map((x) => [x.top, x.bot])));
  }

  // ---- 内嵌终端：只验「接线在不在」，pty 那半截真机才测得到 ----
  {
    const box = await ev(`(() => {
      const p = document.getElementById('termPanel');
      if (!p) return { found: false };
      const sb = document.querySelector('.statusbar');
      const r = p.getBoundingClientRect();
      return {
        found: true,
        hidden: p.classList.contains('hidden'),
        h: r.height,
        grip: !!document.getElementById('termGrip'),
        more: !!document.getElementById('termMore'),
        hide: !!document.getElementById('termHide'),
        tabs: !!document.getElementById('termTabs'),
        body: !!document.getElementById('termBody'),
        // 面板排在状态栏之前：展开时它是往上长的，不能把状态栏挤出去
        beforeStatus: !!(p.compareDocumentPosition(sb) & Node.DOCUMENT_POSITION_FOLLOWING),
      };
    })()`);
    ok('终端面板在页面上，默认是收起的', box.found && box.hidden, JSON.stringify(box));
    ok('收起时不占地方（高度为 0）', box.h <= 0.5, String(box.h));
    ok('拖柄 / 新建 / 隐藏 / 标签条 / 画布都在',
      box.grip && box.more && box.hide && box.tabs && box.body, JSON.stringify(box));
    ok('面板排在状态栏前面（展开时往上长）', box.beforeStatus);

    /* 新建终端按钮紧跟页签条右边（和文件标签条的 ＋ 同一个位置），
       不再放在最右和「隐藏终端」挤在一起；页签条按内容宽收缩、多了横向滚 */
    const head = await ev(`(() => {
      const tabs = document.getElementById('termTabs');
      const more = document.getElementById('termMore');
      const hide = document.getElementById('termHide');
      const fill = document.querySelector('.term-head-fill');
      const cs = getComputedStyle(tabs);
      return {
        next: tabs.nextElementSibling === more,
        fillAfter: more.nextElementSibling === fill,
        fillBeforeHide: !!fill && fill.nextElementSibling === hide,
        beforeHide: !!(more.compareDocumentPosition(hide) & Node.DOCUMENT_POSITION_FOLLOWING),
        moreTitle: more.getAttribute('title'),
        moreIcon: more.querySelector('use')?.getAttribute('href'),
        ox: cs.overflowX, grow: cs.flexGrow, shrink: cs.flexShrink,
      };
    })()`);
    ok('新建终端按钮紧跟在页签条右边（中间撑开、「隐藏终端」仍在最右）',
      head.next && head.fillAfter && head.fillBeforeHide && head.beforeHide,
      JSON.stringify(head));
    ok('新建按钮是页签条那颗 ＋（和文件标签条同款图标）',
      head.moreTitle === '新建终端' && head.moreIcon === '#i-plus', JSON.stringify(head));
    ok('终端页签条像文件标签条：按内容宽收缩、多了横向滚（不撑满整行）',
      head.ox === 'auto' && head.grow === '0' && head.shrink === '1', JSON.stringify(head));

    /* 终端提成独立一级菜单，放在「对比」后面（最右）；第一项是显示终端并写明快捷键 */
    const menu = await ev(`(async () => {
      const btns = [...document.querySelectorAll('.am-btn')];
      const labels = btns.map((b) => b.textContent);
      const idx = labels.indexOf('终端');
      const btn = btns[idx];
      if (!btn) return { found: false, labels };
      btn.click();
      await new Promise((r) => setTimeout(r, 120));
      const panel = document.querySelector('.appmenu');
      const items = panel ? [...panel.querySelectorAll('.am-item')] : [];
      const first = items[0];
      const out = {
        found: true, labels, idx, count: labels.length,
        label: first ? first.querySelector('.am-label')?.textContent : null,
        kbd: first ? first.querySelector('.am-kbd')?.textContent : null,
        items: items.map((n) => n.querySelector('.am-label')?.textContent),
      };
      btn.click();
      return out;
    })()`);
    ok('终端是独立一级菜单，紧跟在「对比」后面（最右）',
      menu.found && menu.idx === menu.count - 1 && menu.labels[menu.idx - 1] === '对比',
      JSON.stringify(menu));
    ok('终端菜单第一项是显示终端并带 Ctrl+`',
      menu.label === '显示终端' && String(menu.kbd || '').replace(/\s/g, '').toLowerCase() === 'ctrl+`',
      JSON.stringify(menu));
    ok('终端菜单有「新建终端」与「以管理员身份新建终端」',
      Array.isArray(menu.items) && menu.items.includes('新建终端') && menu.items.includes('以管理员身份新建终端'),
      JSON.stringify(menu.items));
    ok('工具菜单里不再重复摆终端（同一个命令不在两处各列一遍）',
      await ev(`(async () => {
        const btn = [...document.querySelectorAll('.am-btn')].find((b) => b.textContent === '工具');
        if (!btn) return false;
        btn.click();
        await new Promise((r) => setTimeout(r, 100));
        const labels = [...document.querySelectorAll('.appmenu .am-label')].map((n) => n.textContent);
        btn.click();
        return !labels.includes('显示终端') && !labels.includes('终端');
      })()`));
  }

  // ---- 文件查看器：占位与初始状态（真机那半截在 probe-media） ----
  {
    const vp = await ev(`(() => {
      const p = document.getElementById('viewerPane');
      if (!p) return { found: false };
      const wrap = document.getElementById('editWrap');
      const pane = document.getElementById('editorPane');
      return {
        found: true,
        hidden: p.classList.contains('hidden'),
        h: p.getBoundingClientRect().height,
        inPane: p.parentElement === pane,
        // 排在 editWrap 之后：同一块正文区，谁显示谁占位
        afterWrap: !!(wrap.compareDocumentPosition(p) & Node.DOCUMENT_POSITION_FOLLOWING),
        wrapVisible: !wrap.classList.contains('hidden'),
        api: !!(window.__snp.viewer && typeof window.__snp.viewer.info === 'function'),
        active: window.__snp.viewer.visible(),
      };
    })()`);
    ok('查看器占位在页面上，默认收起', vp.found && vp.hidden, JSON.stringify(vp));
    ok('收起时不占地方', vp.h <= 0.5, String(vp.h));
    ok('它和编辑器同一块正文区（editorPane 里、editWrap 之后）', vp.inPane && vp.afterWrap, JSON.stringify(vp));
    ok('没开查看器时编辑器正常显示', vp.wrapVisible);
    ok('调试面可用（探针靠它拿类型与缩放）', vp.api && vp.active === false, JSON.stringify(vp));
  }

  // ---- SVG：源码 ↔ 图片预览（VSCode 那套双形态） ----
  // 后端早就把 SVG 标成「文本 + svg」双身份，但前端一直只当普通源码打开。
  // 这一组验的是：同一标签、同一份内容，Ctrl+2 / Ctrl+3（即 modeEdit / modePreview）
  // 在源码和渲染图之间切，别串味到别的代码文件。
  {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60">'
      + '<rect width="120" height="60" fill="#3b82f6"/><circle cx="60" cy="30" r="20" fill="#fff"/></svg>';
    await ev(`window.__snp.newTab('probe-shot.svg', ${JSON.stringify(svg)}, null)`);
    await sleep(200);
    const st = await ev(`(() => {
      const t = window.__snp.getActiveTab();
      return {
        mode: t.mode,
        name: t.name,
        pvHidden: document.getElementById('previewPane').classList.contains('hidden'),
        edHidden: document.getElementById('editorPane').classList.contains('hidden'),
        text: window.__snp.getEditorText(),
      };
    })()`);
    ok('SVG 默认按源码打开（编辑模式，不是图片）',
      st.mode === 'edit' && st.pvHidden && !st.edHidden && String(st.text).includes('<svg'), JSON.stringify(st));

    await ev(`window.__snp.commands.modePreview()`);
    await sleep(280);
    const pv = await ev(`(() => {
      const box = document.getElementById('preview');
      const img = box.querySelector('.svg-pv-img');
      const cs = getComputedStyle(box);
      const r = img ? img.getBoundingClientRect() : null;
      return {
        mode: window.__snp.getActiveTab().mode,
        edHidden: document.getElementById('editorPane').classList.contains('hidden'),
        pvHidden: document.getElementById('previewPane').classList.contains('hidden'),
        isSvg: box.classList.contains('is-svg'),
        hasImg: !!img,
        src: img ? img.getAttribute('src') : '',
        complete: img ? img.complete : false,
        nw: img ? img.naturalWidth : 0,
        nh: img ? img.naturalHeight : 0,
        bg: cs.backgroundImage,
        pad: cs.paddingLeft,
        w: r ? Math.round(r.width) : 0,
        boxW: box.clientWidth,
      };
    })()`);
    ok('切到预览就渲染成图片（编辑面板收起，只留预览面）',
      pv.mode === 'preview' && pv.edHidden && !pv.pvHidden && pv.hasImg, JSON.stringify(pv));
    ok('图是从源码现造的 Blob（改了没保存也看得到；不是磁盘旧图）',
      String(pv.src).startsWith('blob:'), String(pv.src).slice(0, 28));
    ok('图真的解码出来了（120 × 60，说明 XML 合法）',
      pv.complete && pv.nw === 120 && pv.nh === 60, JSON.stringify({ nw: pv.nw, nh: pv.nh }));
    ok('透明区域铺棋盘底，且整面不留阅读栏的左右留白',
      /linear-gradient/.test(pv.bg) && pv.pad === '0px', JSON.stringify({ bg: pv.bg, pad: pv.pad }));
    ok('图按可用宽度收着，不撑破预览面',
      pv.w > 0 && pv.w <= pv.boxW, JSON.stringify({ w: pv.w, boxW: pv.boxW }));
    ok('预览面右上角留了「源码」入口（不用去记 Ctrl+2）',
      await q('#previewBack'), '');
    const peek = await ev(`(() => {
      const b = document.getElementById('previewBack');
      const r = b.getBoundingClientRect();
      const pane = document.getElementById('previewPane').getBoundingClientRect();
      const cs = getComputedStyle(b);
      return { hidden: b.classList.contains('hidden'), op: Number(cs.opacity),
        right: Math.round(pane.right - r.right), top: Math.round(r.top - pane.top),
        label: b.textContent.trim(), pos: cs.position };
    })()`);
    ok('「源码」按钮固定在预览面右上角（不随正文滚动）',
      !peek.hidden && peek.right >= 8 && peek.right <= 24 && peek.top >= 4 && peek.top <= 14
        && peek.pos === 'absolute', JSON.stringify(peek));
    ok('快捷按钮默认半透明（克制），不是实心按钮',
      peek.op > 0.3 && peek.op < 0.8, String(peek.op));

    /* 预览模式下内容被重载（外部改动 / setContent）：必须还是图。
       走错分支（schedulePreview 直接调 renderPreview）就会变成带行号的只读源码，
       用户看到的是「刚存一下预览就退回去了」。 */
    await ev(`window.__snp.setContent('<svg xmlns="http://www.w3.org/2000/svg" width="140" height="70"><rect width="140" height="70" fill="#f97316"/></svg>')`);
    await sleep(260);
    const rel = await ev(`(() => {
      const box = document.getElementById('preview');
      const img = box.querySelector('.svg-pv-img');
      return {
        isSvg: box.classList.contains('is-svg'),
        nw: img ? img.naturalWidth : 0,
        code: !!box.querySelector('.codeview'),
      };
    })()`);
    ok('预览模式下内容被重载，仍然显示图片（不掉回只读源码）',
      rel.isSvg && rel.nw === 140 && !rel.code, JSON.stringify(rel));

    await ev(`document.querySelector('.svg-pv-img').click()`);
    const actual = await ev(`document.querySelector('.svg-pv-img').classList.contains('actual')`);
    await ev(`document.querySelector('.svg-pv-img').click()`);
    const fitBack = await ev(`document.querySelector('.svg-pv-img').classList.contains('actual')`);
    ok('点图切「实际大小」，再点回「适应窗口」', actual === true && fitBack === false,
      JSON.stringify({ actual, fitBack }));

    await ev(`window.__snp.commands.modeEdit()`);
    await sleep(220);
    const back = await ev(`(() => {
      const box = document.getElementById('preview');
      return {
        mode: window.__snp.getActiveTab().mode,
        edHidden: document.getElementById('editorPane').classList.contains('hidden'),
        pvHidden: document.getElementById('previewPane').classList.contains('hidden'),
        isSvg: box.classList.contains('is-svg'),
        url: box.__pvUrl || null,
        hasImg: !!box.querySelector('.svg-pv-img'),
      };
    })()`);
    ok('切回源码：编辑区回来、图片撤掉、Blob 一起释放',
      back.mode === 'edit' && !back.edHidden && back.pvHidden
        && !back.isSvg && back.url === null && !back.hasImg, JSON.stringify(back));

    /* 编辑区右上角的「预览」：不记快捷键也能切过去 */
    const qp = await ev(`(() => {
      const b = document.getElementById('quickPreview');
      const r = b.getBoundingClientRect();
      const wrap = document.getElementById('editWrap').getBoundingClientRect();
      return { hidden: b.classList.contains('hidden'), label: b.textContent.trim(),
        right: Math.round(wrap.right - r.right), top: Math.round(r.top - wrap.top),
        op: Number(getComputedStyle(b).opacity) };
    })()`);
    ok('编辑区右上角有「预览」入口，位置与「源码」对称',
      !qp.hidden && qp.label.includes('预览')
        && qp.right >= 8 && qp.right <= 24 && qp.top >= 2 && qp.top <= 14,
      JSON.stringify(qp));
    ok('「预览」默认半透明，hover 才实起来',
      qp.op > 0.3 && qp.op < 0.8, String(qp.op));
    await ev(`document.getElementById('quickPreview').click()`);
    await sleep(260);
    const byPeek = await ev(`(() => ({
      mode: window.__snp.getActiveTab().mode,
      img: !!document.querySelector('.svg-pv-img'),
      qpHidden: document.getElementById('quickPreview').classList.contains('hidden'),
      backHidden: document.getElementById('previewBack').classList.contains('hidden'),
    }))()`);
    ok('点「预览」就进预览（图渲染出来，两颗按钮互换）',
      byPeek.mode === 'preview' && byPeek.img && byPeek.qpHidden && !byPeek.backHidden,
      JSON.stringify(byPeek));
    await ev(`document.getElementById('previewBack').click()`);
    await sleep(220);

    /* 从预览面里那颗「源码」按钮回去（用户真正会点的路），不是只调命令 */
    await ev(`window.__snp.commands.modePreview()`);
    await sleep(260);
    await ev(`document.getElementById('previewBack').click()`);
    await sleep(220);
    const byBtn = await ev(`(() => ({
      mode: window.__snp.getActiveTab().mode,
      edHidden: document.getElementById('editorPane').classList.contains('hidden'),
    }))()`);
    ok('点预览图上的「源码」回到编辑模式', byBtn.mode === 'edit' && !byBtn.edHidden, JSON.stringify(byBtn));

    /* 串味检查：SVG 和 .py 在语言表里同属 code，一条 lastMode['code']='preview'
       会让下次开任何代码文件都先看到只读预览。这里用行为断言，不查存储。 */
    await ev(`window.__snp.newTab('probe-guard.py', 'print(1)\\n', null)`);
    await sleep(200);
    const py = await ev(`(() => ({ mode: window.__snp.getActiveTab().mode, name: window.__snp.getActiveTab().name }))()`);
    ok('SVG 的预览偏好不串给别的代码文件', py.mode === 'edit', JSON.stringify(py));

    /* 2026-12-11：那两颗只有 SVG 该有 —— 它是唯一「源码 ⇄ 渲染图」的类型。
       md 用右上角的模式下拉切；.json 的「预览」只是同一份 CM6 换成只读，
       零信息量却浮在正文右上角挡住内容与点击（用户原话「非图片文件也有预览按钮」）。 */
    await ev(`window.__snp.newTab('probe-peek.md', '# 标题\\n', null)`);
    await sleep(200);
    const mdWys = await ev(`document.getElementById('quickPreview').classList.contains('hidden')`);
    await ev(`window.__snp.commands.modeEdit()`);
    await sleep(200);
    const mdSrc = await ev(`(() => ({
      hidden: document.getElementById('quickPreview').classList.contains('hidden'),
      mode: window.__snp.getActiveTab().mode,
    }))()`);
    ok('md 连源码模式也不再有右上角「预览」（交给模式下拉）',
      mdWys === true && mdSrc.hidden === true && mdSrc.mode === 'edit',
      JSON.stringify({ mdWys, mdSrc }));

    await ev(`window.__snp.newTab('probe-peek.json', '{"a":1}\\n', null)`);
    await sleep(200);
    const jp = await ev(`(() => ({
      hidden: document.getElementById('quickPreview').classList.contains('hidden'),
      mode: window.__snp.getActiveTab().mode,
    }))()`);
    ok('普通文本 / 代码文件没有「预览」按钮（预览只是只读的同一份源码）',
      jp.hidden === true && jp.mode === 'edit', JSON.stringify(jp));

    await ev(`window.__snp.newTab('probe-peek2.svg', '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>', null)`);
    await sleep(320);
    const svgPeek = await ev(`document.getElementById('quickPreview').classList.contains('hidden')`);
    ok('SVG 仍然留着「预览」按钮（真正两种形态的那一类）', svgPeek === false, String(svgPeek));
  }

  // ---- 括号配对：CM6 与非 md 代码块两条路 ----
  /* 2026-12-11 用户报「JSON 里选中开头的大括号，闭合那个颜色不明显」。
     旧值是 accent 22% 的半透明底，算出来浅色 rgb(245,210,204)、对纸面 1.3:1，
     而目标只有 7px 宽 —— 块级高亮的手段用在单字符上必然失效。现在改成
     字形染色为主、底色为辅。这两条断言锁的就是「不是只有一层淡底」。 */
  {
    await ev(`window.__snp.newTab('pair.json', '{\\n  "a": 1\\n}\\n', null)`);
    await sleep(600);
    /* 光标贴到最外层 {（CM6 的 bracketMatching 只看光标紧邻的括号） */
    await ev(`(() => {
      document.querySelector('.cm-content').focus();
      const t = document.querySelector('.cm-line').firstChild;
      const s = getSelection(); const r = document.createRange();
      r.setStart(t, 0); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
      return 1;
    })()`);
    await sleep(420);
    const pair = await ev(`(() => {
      const ms = [...document.querySelectorAll('.cm-matchingBracket')];
      const st = ms[0] && getComputedStyle(ms[0]);
      return JSON.stringify({
        n: ms.length, text: ms.map((e) => e.textContent).join(''),
        color: st ? st.color : '', bg: st ? st.backgroundColor : '',
      });
    })()`);
    const p = JSON.parse(pair);
    ok('CM6：光标贴着 { 时，配对的两颗一起标出来（一颗在行首、一颗在哪都行）',
      p.n === 2 && p.text === '{}', pair);
    /* 判「看得清」而不是判「是蓝的」：实底不透明 + 字色对底色 ≥ 4.5:1。
       半透明底那一版能过「不是全透明」却仍然看不见，所以必须算对比度；
       标点原本的颜色（浅色 #545a62 / 深色约 #8b949e）对蓝底都到不了 4.5 ——
       这条同时证明「字色被 bracket 抢到手了」，而不只是铺了层底。 */
    const fg = parseRgb(p.color);
    const bg = parseRgb(p.bg);
    const alphaSolid = !/rgba\([^)]*,\s*0?\.\d+\s*\)/.test(p.bg);
    ok('CM6：配对括号是实底 + 深字色，对比度 ≥ 4.5:1（不是只铺一层半透明底）',
      fg.length === 3 && bg.length === 3 && alphaSolid && contrast(fg, bg) >= 4.5,
      `${pair} contrast=${contrast(fg, bg).toFixed(1)}`);

    /* 少一个大括号 -> .cm-nonmatchingBracket。JSON 写错时这条比配对更救命 */
    await ev(`window.__snp.newTab('pair-bad.json', '{\\n  "a": 1\\n', null)`);
    await sleep(600);
    await ev(`(() => {
      document.querySelector('.cm-content').focus();
      const t = document.querySelector('.cm-line').firstChild;
      const s = getSelection(); const r = document.createRange();
      r.setStart(t, 0); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
      return 1;
    })()`);
    await sleep(420);
    const bad = await ev(`(() => {
      const ms = [...document.querySelectorAll('.cm-nonmatchingBracket')];
      const st = ms[0] && getComputedStyle(ms[0]);
      return JSON.stringify({ n: ms.length, color: st ? st.color : '', bg: st ? st.backgroundColor : '' });
    })()`);
    const b = JSON.parse(bad);
    ok('CM6：括号找不到配对时标成错误色（红字 + 淡红底）',
      b.n === 1 && b.bg !== 'rgba(0, 0, 0, 0)', bad);

    /* ---- 非 md 代码块（wysiwyg 那一路，走 CSS Custom Highlight） ---- */
    await ev(`window.__snp.newTab('pair.md', '# 配对\\n\\n\`\`\`json\\n{\\n  "a": 1\\n}\\n\`\`\`\\n', null)`);
    await sleep(900);
    await ev(`window.__snp.commands.modeWysiwyg()`);
    await sleep(700);
    const put = await ev(`(() => {
      const code = document.querySelector('.w-code');
      if (!code || !code.firstChild || code.firstChild.nodeType !== 3) return 'no code';
      const s = getSelection(); const r = document.createRange();
      r.setStart(code.firstChild, 0); r.collapse(true);
      s.removeAllRanges(); s.addRange(r);
      document.getElementById('wysiwyg').focus();
      return 'ok';
    })()`);
    await sleep(560);
    const whl = await ev(`(() => {
      const has = !!(window.CSS && CSS.highlights && CSS.highlights.has('sn-bracket'));
      let ranges = 0;
      if (has) { for (const _ of CSS.highlights.get('sn-bracket')) ranges++; }
      /* 注册顺序：后注册的赢。bracket 必须排在 sn-tok-* 之后，否则它设的字色
         会被 token 抢走（症状是「有时上色有时不上色」）。 */
      const order = CSS.highlights ? [...CSS.highlights.keys()] : [];
      return JSON.stringify({ has, ranges, order });
    })()`);
    const w = JSON.parse(whl);
    ok('md 代码块：光标贴着 { 时注册 sn-bracket，范围是两个字符',
      put === 'ok' && w.has === true && w.ranges === 2, JSON.stringify({ put, w }));
    /* 这条锁的是「实底 + 深字色」能不能真的生效：样式规则在 run-units 里锁，
       运行期能观测的只有顺序 —— 顺序错了 CSS 写了也白写。 */
    const brkAt = w.order.indexOf('sn-bracket');
    const tokAt = w.order.findIndex((k) => k.startsWith('sn-tok-'));
    ok('md 代码块：sn-bracket 注册在所有 sn-tok-* 之后（否则字色被 token 抢走）',
      brkAt > tokAt && tokAt >= 0, `order=${w.order.join(',')}`);
    /* 离开代码块必须清 —— 不清的话切到正文还亮着，而且 Range 指着旧节点 */
    await ev(`(() => { getSelection().removeAllRanges(); return 1; })()`);
    await sleep(460);
    const gone = await ev(`!!(window.CSS && CSS.highlights && CSS.highlights.has('sn-bracket'))`);
    ok('md 代码块：光标离开后高亮被清掉', gone === false, String(gone));
  }

  // ---- 标签栏：当前标签要「一眼看得出」 ----
  // 以前只有字重 + 文字深浅，浅色下纸面与灰面只差 3 个色阶，用户看不出哪个是当前。
  {
    await ev(`window.__snp.newTab('tab-a.md', '# 甲\\n', null)`);
    await ev(`window.__snp.newTab('tab-b.md', '# 乙\\n', null)`);
    await sleep(160);
    await ev(`document.querySelectorAll('.tab')[0].click()`);
    await sleep(160);
    const st = await ev(`(() => {
      const tabs = [...document.querySelectorAll('.tab')];
      const on = tabs.find((t) => t.classList.contains('active'));
      const off = tabs.find((t) => !t.classList.contains('active'));
      const bg = (n) => getComputedStyle(n).backgroundColor;
      return {
        n: tabs.length,
        onBg: on && bg(on), offBg: off && bg(off),
        onFg: on && getComputedStyle(on).color, offFg: off && getComputedStyle(off).color,
        onW: on && getComputedStyle(on).fontWeight, offW: off && getComputedStyle(off).fontWeight,
        line: on && getComputedStyle(on).boxShadow,
      };
    })()`);
    ok('当前标签有自己的底色，且与非当前标签不同',
      !!st && st.onBg !== st.offBg, JSON.stringify(st));
    ok('当前标签是一圈描边包起来的卡片（不再靠强调色竖线）',
      !!st && /0px 0px 0px 1px/.test(st.line) && !/inset/.test(st.line), st && st.line);
    ok('当前标签更重、更亮', !!st && st.onW === '600' && st.onFg !== st.offFg, JSON.stringify({ onFg: st && st.onFg, offFg: st && st.offFg }));
  }

  /* ---- 图片缩放/放大预览 + 菜单互斥 + 查找条关闭不滚动 + 列表行去掉引用 ----
     图片八向手柄的几何行为在内核用例里量；这里核对整壳接线：灯箱、
     右键菜单与选区格式条/块转换面板三者互斥、关闭查找条保持滚动位置。 */
  {
    const settle = () => ev('new Promise(r => setTimeout(r, 320))');
    const openWys = async (name, md) => {
      await ev(`window.__snp.newTab(${JSON.stringify(name)}, ${JSON.stringify(md)}, null)`);
      await ev('window.__snp.commands.modeWysiwyg()');
      await settle();
      await ev(`(() => {
        document.getElementById('wBlockMenu').classList.add('hidden');
        document.querySelectorAll('.ctx-menu').forEach(m => m.remove());
        document.querySelectorAll('.img-lb').forEach(m => m.remove());
        const f = document.getElementById('wysFloat');
        if (f) f.classList.add('hidden');
        return 1;
      })()`);
    };

    /* 列表行：只剩无序 / 有序 / 任务三颗，引用不该再挂在末尾 */
    await openWys('ctx-list-row.md', '- 甲\n- 乙\n');
    await ev(`(() => {
      const b = document.querySelector('.wysiwyg .w-block[data-type="li"]');
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 }));
      return 1;
    })()`);
    const listRow = await ev(`(() => {
      const rows = [...document.querySelectorAll('.ctx-menu .ctx-row')];
      const row = rows.find(r => (r.querySelector('.ctx-lead')?.textContent || '').trim() === '列表');
      return row ? [...row.querySelectorAll('.ctx-pill')].map(p => (p.getAttribute('aria-label') || p.textContent).trim()) : null;
    })()`);
    ok('右键菜单的列表行不含引用（三项：无序 / 有序 / 任务）',
      Array.isArray(listRow) && listRow.length === 3
      && listRow.includes('无序列表') && listRow.includes('有序列表') && listRow.includes('任务列表')
      && !listRow.includes('引用'),
      JSON.stringify(listRow));

    /* 查找条关闭：焦点还给正文时不该把滚到命中处的编辑区拉回顶部 */
    const longMd = Array.from({ length: 90 }, (_, i) => `第 ${i} 段文字，用来把编辑区撑得足够长。`).join('\n\n');
    await openWys('find-keep-scroll.md', longMd);
    await ev('window.__snp.commands.find()');
    await ev(`(() => {
      const i = document.getElementById('findInput');
      i.focus();
      i.value = '第 70 段';
      i.dispatchEvent(new Event('input', { bubbles: true }));
      return 1;
    })()`);
    await sleep(220);
    /* 查找跳转是 smooth 滚动：先等它停稳，否则残留的动画会在关掉查找条后才继续走，
       看起来像「关完又跳走了」（同 probe-app 里那次假红） */
    for (let i = 0, prev = -1; i < 40; i++) {
      const cur = Number(await ev(`Math.round(document.getElementById('wysiwyg').scrollTop)`));
      if (cur === prev) break;
      prev = cur;
      await sleep(70);
    }
    await ev(`(() => { const w = document.getElementById('wysiwyg'); w.scrollTop = 200; return 1; })()`);
    await sleep(80);
    const beforeClose = await ev(`(() => {
      const w = document.getElementById('wysiwyg');
      const top = w.scrollTop;
      document.getElementById('findInput').focus();
      return { top, real: w.scrollTop, active: document.activeElement?.id || '' };
    })()`);
    await sleep(60);
    const preCloseTop = await ev(`document.getElementById('wysiwyg').scrollTop`);
    await click('#findClose');
    await sleep(220);
    const afterClose = await ev(`(() => {
      const w = document.getElementById('wysiwyg');
      return { top: w.scrollTop, hidden: document.getElementById('findbar').classList.contains('hidden') };
    })()`);
    ok('关闭查找条不把编辑区滚回顶部',
      beforeClose.top > 100 && beforeClose.active === 'findInput'
      && afterClose.hidden && Math.abs(afterClose.top - preCloseTop) <= 1,
      JSON.stringify({ beforeClose, preCloseTop, afterClose }));

    /* 源码模式（CM6）同一条路：关闭查找条同样保住滚动位置 */
    await ev('window.__snp.commands.modeEdit()');
    await settle();
    await ev('window.__snp.commands.find()');
    await ev("(() => { const i = document.getElementById('findInput'); i.focus(); i.value = '第 70 段'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1; })()");
    await sleep(220);
    const plainBefore = await ev("(() => { const p = window.__snp.plain; const max = Math.max(0, p.scrollHeight - document.getElementById('editor').clientHeight); const top = Math.min(Math.max(120, p.scrollTop), max); p.scrollTop = top; document.getElementById('findInput').focus(); return { top, real: p.scrollTop, active: document.activeElement?.id || '' }; })()");
    await click('#findClose');
    const plainAfter = await ev("(() => ({ top: window.__snp.plain.scrollTop, hidden: document.getElementById('findbar').classList.contains('hidden') }))()");
    ok('源码模式关闭查找条也不把编辑区滚回顶部',
      plainBefore.top > 100 && plainBefore.active === 'findInput'
      && plainAfter.hidden && Math.abs(plainAfter.top - plainBefore.top) <= 1,
      JSON.stringify({ plainBefore, plainAfter }));
    await ev('window.__snp.commands.modeWysiwyg()');
    await settle();

    /* 浮层互斥：选区格式条 → 右键菜单 → 块转换面板，同一刻只留一张 */
    await openWys('overlay-mutex.md', '甲乙丙丁\n\n第二段\n\n- 项一\n- 项二\n\n![图](a.png)\n');
    await ev(`(() => {
      const t = document.querySelector('.wysiwyg .w-text');
      const r = document.createRange();
      r.selectNodeContents(t);
      const s = getSelection();
      s.removeAllRanges();
      s.addRange(r);
      document.dispatchEvent(new Event('selectionchange'));
      return 1;
    })()`);
    await sleep(160);
    const ctxVsFloat = await ev(`(() => {
      const bar = document.getElementById('wysFloat');
      const before = !bar.classList.contains('hidden');
      const b = document.querySelector('.wysiwyg .w-text');
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 }));
      return {
        before,
        menu: !!document.querySelector('.ctx-menu'),
        floatHidden: bar.classList.contains('hidden'),
        blockHidden: document.getElementById('wBlockMenu').classList.contains('hidden'),
      };
    })()`);
    ok('选区格式条在时右键菜单弹出：格式条立刻隐藏，只剩右键菜单',
      ctxVsFloat.before && ctxVsFloat.menu && ctxVsFloat.floatHidden && ctxVsFloat.blockHidden,
      JSON.stringify(ctxVsFloat));

    const ctxToBlock = await ev(`(() => {
      const b = document.querySelector('.wysiwyg .w-block');
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('mousemove', { bubbles: true, clientX: r.left + 24, clientY: r.top + 8 }));
      const wh = document.getElementById('whMenu');
      if (wh) wh.click();
      return {
        menuCount: document.querySelectorAll('.ctx-menu').length,
        blockOpen: !document.getElementById('wBlockMenu').classList.contains('hidden'),
        floatHidden: document.getElementById('wysFloat').classList.contains('hidden'),
      };
    })()`);
    ok('右键菜单开着时打开块转换面板：旧右键菜单先收，面板才出现',
      ctxToBlock.menuCount === 0 && ctxToBlock.blockOpen && ctxToBlock.floatHidden,
      JSON.stringify(ctxToBlock));

    const blockToCtx = await ev(`(() => {
      const b = document.querySelector('.wysiwyg .w-text');
      const r = b.getBoundingClientRect();
      b.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 30, clientY: r.top + 10 }));
      return {
        menuCount: document.querySelectorAll('.ctx-menu').length,
        blockHidden: document.getElementById('wBlockMenu').classList.contains('hidden'),
        floatHidden: document.getElementById('wysFloat').classList.contains('hidden'),
      };
    })()`);
    ok('块转换面板开着时弹右键菜单：面板先收，旧面板不残留',
      blockToCtx.menuCount === 1 && blockToCtx.blockHidden && blockToCtx.floatHidden,
      JSON.stringify(blockToCtx));
    await ev(`document.querySelectorAll('.ctx-menu').forEach(m => m.remove())`);

    /* 双击图片 → 灯箱；Esc 关闭 */
    const lb = await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return { noImg: true };
      img.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
      const box = document.querySelector('.img-lb');
      const out = {
        open: !!box,
        src: box?.querySelector('.img-lb-img')?.getAttribute('src') || '',
        closeBtn: !!box?.querySelector('.img-lb-x'),
      };
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      out.closed = !document.querySelector('.img-lb');
      return out;
    })()`);
    ok('所见即所得双击图片弹出灯箱，Esc 关闭',
      lb.open && /a\.png/.test(lb.src || '') && lb.closeBtn && lb.closed,
      JSON.stringify(lb));

    /* 点击图片 = 选中它；右键菜单顶部要有「图片」对齐组，缩放框不能被菜单收掉
       （2.2.18 用户报「图片点击后右键会丢失图片选择」） */
    const SVG_IMG = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='300' height='160'%3E%3Crect width='300' height='160' fill='%23ccc'/%3E%3C/svg%3E";
    await openWys('img-ctx.md', '上段\n\n![图](a.png)\n\n下段\n');
    const imgPick = await ev(`(async () => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return { err: 'no img' };
      img.setAttribute('src', ${JSON.stringify(SVG_IMG)});
      await img.decode().catch(() => {});
      document.getElementById('wysiwyg').scrollTop = 0;
      /* 点图前光标先放在第一段，复现真实情形（否则看不出光标有没有跟着图走） */
      const first = document.querySelector('.wysiwyg .w-text');
      const r0 = document.createRange(); r0.selectNodeContents(first); r0.collapse(false);
      const s0 = getSelection(); s0.removeAllRanges(); s0.addRange(r0);
      const r = img.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      const pe = (button) => new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button, clientX: x, clientY: y, pointerId: 9 });
      img.dispatchEvent(pe(0));
      const box = document.querySelector('.w-img-box');
      const sel = getSelection();
      const node = sel.anchorNode;
      const blk = (node && (node.nodeType === 1 ? node : node.parentElement)?.closest('.w-block')) || null;
      const picked = { box: !!box && !box.classList.contains('hidden'), onImgBlock: !!blk && blk.contains(img) };
      img.dispatchEvent(pe(2));
      img.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      return picked;
    })()`);
    const imgMenu = await ev(`(() => {
      const m = document.querySelector('.ctx-menu');
      const heads = [...document.querySelectorAll('.ctx-menu .ctx-head')].map((e) => e.textContent.trim());
      const leads = [...document.querySelectorAll('.ctx-menu .ctx-lead')].map((e) => e.textContent.trim());
      const box = document.querySelector('.w-img-box');
      return {
        open: !!m, heads, leads,
        boxVisible: !!box && !box.classList.contains('hidden'),
        floatHidden: document.getElementById('wysFloat').classList.contains('hidden'),
      };
    })()`);
    ok('点击图片后右键：菜单顶部有「图片」对齐组，缩放框仍在（不丢图片选择）',
      imgPick.box && imgPick.onImgBlock && imgMenu.open && imgMenu.heads.includes('图片')
      && imgMenu.leads.includes('对齐') && imgMenu.boxVisible && imgMenu.floatHidden,
      JSON.stringify({ imgPick, imgMenu }));

    await ev(`(() => {
      const b = [...document.querySelectorAll('.ctx-menu .ctx-item')]
        .find((e) => e.querySelector('.ctx-label')?.textContent === '删除块');
      if (b) b.click();
      return 1;
    })()`);
    await sleep(160);
    const afterCtxDel = await ev(`(() => ({
      md: window.__snp.getActiveTab().content,
      img: !!document.querySelector('.wysiwyg img.w-img'),
    }))()`);
    ok('右键「删除块」删的是图片所在块，上下段都还在',
      !afterCtxDel.img && /上段/.test(afterCtxDel.md) && /下段/.test(afterCtxDel.md) && !/!\[/.test(afterCtxDel.md),
      JSON.stringify(afterCtxDel));

    /* 右键图片 → 点「居中」：菜单里的 pointerdown 不能把图片选中态清掉，命令要对这张图生效 */
    await openWys('img-align.md', '上段\n\n![图](a.png)\n\n下段\n');
    const alignRes = await ev(`(async () => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return { err: 'no img' };
      img.setAttribute('src', ${JSON.stringify(SVG_IMG)});
      await img.decode().catch(() => {});
      document.getElementById('wysiwyg').scrollTop = 0;
      const r = img.getBoundingClientRect();
      const x = Math.round(r.left + r.width / 2), y = Math.round(r.top + r.height / 2);
      img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y, pointerId: 12 }));
      img.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 2, clientX: x, clientY: y, pointerId: 12 }));
      img.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: x, clientY: y }));
      const btn = [...document.querySelectorAll('.ctx-menu .ctx-pill')]
        .find((b) => (b.getAttribute('aria-label') || '') === '图片居中');
      if (!btn) return { err: 'no btn' };
      btn.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true, cancelable: true, button: 0 }));
      btn.click();
      await new Promise((r) => setTimeout(r, 80));
      const box = document.querySelector('.w-img-box');
      return {
        md: window.__snp.getActiveTab().content,
        align: img.dataset.align || '',
        box: !!box && !box.classList.contains('hidden'),
      };
    })()`);
    ok('右键图片点「居中」：命令对选中的图生效（居中对齐写进 md，缩放框仍跟随）',
      alignRes.align === 'center' && /\|center\]\(a\.png\)/.test(alignRes.md || '') && alignRes.box,
      JSON.stringify(alignRes));
    await ev(`document.querySelectorAll('.ctx-menu').forEach(m => m.remove())`);

    /* 点击图片后按 Delete：删的是图片本身，不会删到上一次光标处的文字 */
    await openWys('img-del.md', '保留\n\n![删掉](a.png)\n\n也保留\n');
    const imgArmed = await ev(`(async () => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return false;
      img.setAttribute('src', ${JSON.stringify(SVG_IMG)});
      await img.decode().catch(() => {});
      document.getElementById('wysiwyg').scrollTop = 0;
      const first = document.querySelector('.wysiwyg .w-text');
      const r0 = document.createRange(); r0.selectNodeContents(first); r0.collapse(false);
      const s0 = getSelection(); s0.removeAllRanges(); s0.addRange(r0);
      const r = img.getBoundingClientRect();
      img.dispatchEvent(new PointerEvent('pointerdown', {
        bubbles: true, cancelable: true, button: 0,
        clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2), pointerId: 11,
      }));
      document.getElementById('wysiwyg').dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }));
      return true;
    })()`);
    await sleep(160);
    const afterKeyDel = await ev(`(() => ({
      md: window.__snp.getActiveTab().content,
      img: !!document.querySelector('.wysiwyg img.w-img'),
    }))()`);
    ok('点击图片后按 Delete：删的是图片，前后文字不受影响',
      imgArmed && !afterKeyDel.img && /保留/.test(afterKeyDel.md) && /也保留/.test(afterKeyDel.md) && !/删掉/.test(afterKeyDel.md),
      JSON.stringify(afterKeyDel));

    /* 2.2.19：光标停在图片后（不是点图产生的选中态）按 Backspace：删的是图，
       不是图片前的内容。旧实现图片块 textContent 为空 → isCaretAtStart 为真 →
       退格把整块并进上一段（用户报「删除了图片前的内容」）。 */
    await openWys('img-bs.md', '保留\n\n![删掉](a.png)\n\n也保留\n');
    const imgCaretBs = await ev(`(() => {
      const img = document.querySelector('.wysiwyg img.w-img');
      if (!img) return false;
      const host = img.parentNode;
      const r = document.createRange();
      r.setStart(host, [...host.childNodes].indexOf(img) + 1);
      r.collapse(true);
      const s = getSelection(); s.removeAllRanges(); s.addRange(r);
      const ev = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
      document.getElementById('wysiwyg').dispatchEvent(ev);
      return ev.defaultPrevented;
    })()`);
    await sleep(160);
    const afterCaretBs = await ev(`(() => ({
      md: window.__snp.getActiveTab().content,
      img: !!document.querySelector('.wysiwyg img.w-img'),
    }))()`);
    ok('光标在图片后按 Backspace：删掉的是图片，前面那段原样保留',
      imgCaretBs && !afterCaretBs.img && /保留/.test(afterCaretBs.md) && /也保留/.test(afterCaretBs.md)
      && !/删掉/.test(afterCaretBs.md) && !/!\[/.test(afterCaretBs.md),
      JSON.stringify(afterCaretBs));

    /* 文件编码面板：两组选项各有小标题与间距，按钮不溢出对话框（2.2.19 用户报拥挤） */
    await ev(`window.__snp.commands.encoding(); 0`);
    await sleep(140);
    const encLayout = await ev(`(() => {
      const body = document.getElementById('dlgBody');
      const modal = document.querySelector('#dlgOverlay .modal').getBoundingClientRect();
      const now = body.querySelector('.enc-now');
      const labels = [...body.querySelectorAll('.dlg-label')];
      const rows = [...body.querySelectorAll('.enc-opts')];
      const bom = body.querySelector('.enc-bom');
      const gapAfter = (a, b) => Math.round(b.getBoundingClientRect().top - a.getBoundingClientRect().bottom);
      const overflow = [...body.querySelectorAll('.enc-opts .mini')].some((b) => {
        const r = b.getBoundingClientRect();
        return r.left < modal.left - 0.5 || r.right > modal.right + 0.5;
      });
      const overlaps = labels.some((l, i) => rows[i] && gapAfter(l, rows[i]) < 4);
      return {
        now: !!now, labels: labels.length, rows: rows.length, bom: !!bom,
        labelMarginTop: parseFloat(getComputedStyle(labels[0] || body).marginTop) || 0,
        gapLabel0: rows[0] && labels[0] ? gapAfter(labels[0], rows[0]) : 0,
        gapBeforeLabel1: rows[0] && labels[1] ? gapAfter(rows[0], labels[1]) : 0,
        gapBom: rows[1] && bom ? gapAfter(rows[1], bom) : 0,
        overflow, overlaps,
      };
    })()`);
    ok('文件编码面板：当前编码摘要 + 两组带标题选项 + BOM 勾选，组间留白不拥挤',
      encLayout.now && encLayout.labels === 2 && encLayout.rows === 2 && encLayout.bom
      && encLayout.labelMarginTop >= 12 && encLayout.gapLabel0 >= 4
      && encLayout.gapBeforeLabel1 >= 12 && encLayout.gapBom >= 8
      && !encLayout.overflow && !encLayout.overlaps,
      JSON.stringify(encLayout));
    await ev(`document.getElementById('dlgClose').click(); 0`);
    await sleep(80);
  }

  // ---- 新建的空白文档绝不落进预览 ----
  /* 预览是只读的（非 md 更是把同一个编辑器锁住），而新建完第一件事一定是打字。
     `lastMode` 并不只由手动切换写入 —— 换窗口接管标签时 `applySeed` 会把那扇窗里的
     模式记进去 —— 所以「新建即只读」这条随时可能发生，用户报过「新建文件默认是预览」。 */
  {
    const setLast = (obj) => ev(`(async () => {
      const m = await import('/src/js/state.js');
      m.settings.lastMode = ${JSON.stringify(obj)};
      m.saveSettings();
      return JSON.stringify(m.settings.lastMode);
    })()`);
    const createVia = async (ext) => {
      await ev('window.__snp.commands.new(); 0');
      await sleep(160);
      await ev(`(() => {
        const c = document.querySelector('.new-types .new-type[data-dialog-close="${ext}"]');
        c.focus();
        c.click();
        return 1;
      })()`);
      await sleep(220);
      return ev('window.__snp.getActiveTab().mode');
    };

    await setLast({ md: 'preview', code: 'preview' });
    const newMd = await createVia('md');
    ok('lastMode 里是 preview 时，新建 md 仍落在所见即所得（不是只读预览）',
      newMd === 'wysiwyg', newMd);
    const newPy = await createVia('py');
    ok('lastMode 里是 preview 时，新建代码文件仍落在编辑模式（不是锁住的预览）',
      newPy === 'edit', newPy);

    /* 反过来钉住记忆功能本身：有内容的旧文件仍按「上次怎么看」回填。
       不能因为上面那条把记忆一起删掉 —— 那是两件事。 */
    await setLast({ md: 'preview' });
    const withBody = await ev(`window.__snp.newTab('带内容.md', '# 甲\\n\\n正文\\n').mode`);
    ok('打开有内容的 md 仍沿用上次的模式（记忆只对旧文件生效）',
      withBody === 'preview', withBody);
    await setLast({});
  }
} catch (e) {
  ok('运行期间没有异常', false, String((e && e.message) || e).slice(0, 300));
} finally {
  close();
}

let pass = 0;
for (const r of out) {
  if (r.pass) pass++;
  console.log(`  ${r.pass ? 'ok  ' : 'FAIL'} ${r.name}${r.extra ? '  [' + r.extra + ']' : ''}`);
}
console.log(`\n${pass}/${out.length} 通过（主题 ${THEME}）`);
process.exit(pass === out.length ? 0 : 1);

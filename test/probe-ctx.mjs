// ============================================================
// test/probe-ctx.mjs —— 表格右键菜单的真机验证（CDP）
//
// 端口没开就自动拉起应用，跑完随进程退出收掉；已有实例直接复用。
//   node test/probe-ctx.mjs
//
// 验证三件事：
//   1. 菜单按「文字 / 段落 / 表格」分组、同族动作横排（不再是 23 项竖长条）
//   2. 定位四边夹取：靠上、靠下右键都完整在窗口内（旧实现用 items*30 估高度，
//      表格菜单估成 710px，窗口一矮 top 直接算成负数，上半截看不见）
//   3. 对齐药丸点亮当前列，点击生效；滚动 / Esc 能关
// 右键用 Input.dispatchMouseEvent button:'right' 按真实轨迹触发，
// 合成 contextmenu 事件测不出 e.target.closest 这条路径。
// ============================================================
import { ensureApp } from './lib/appctl.mjs';

const PORT = process.env.CDP_PORT || 9333;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await ensureApp(PORT);

async function connect() {
  const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = list.find((t) => t.type === 'page' && !/(?:compare|foldercmp)\.html/.test(t.url));
  if (!page) throw new Error('没有找到页面目标');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  let seq = 0;
  const pending = new Map();
  ws.addEventListener('message', (e) => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) { pending.delete(m.id); m.error ? p.rej(new Error(m.error.message)) : p.res(m.result); }
  });
  await new Promise((r, j) => { ws.addEventListener('open', r); ws.addEventListener('error', j); });
  const call = (method, params = {}) => new Promise((res, rej) => {
    const id = ++seq;
    pending.set(id, { res, rej });
    ws.send(JSON.stringify({ id, method, params }));
  });
  const ev = (expr) => call('Runtime.evaluate', {
    expression: expr, awaitPromise: true, returnByValue: true,
  }).then((r) => {
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || 'eval 异常');
    return r.result.value;
  });
  const rightClick = async (x, y) => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'right', clickCount: 1, buttons: 2 });
    await sleep(30);
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'right', clickCount: 1, buttons: 0 });
    await sleep(280);
  };
  const click = async (x, y) => {
    await call('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1, buttons: 1 });
    await sleep(35);
    await call('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1, buttons: 0 });
  };
  return { ws, ev, call, rightClick, click };
}

const out = [];
const ok = (name, pass, extra = '') => out.push({ name, pass: !!pass, extra });

const DOC = `# 表格右键测试

${Array.from({ length: 12 }, (_, i) => `第 ${i + 1} 段。这一行把表格往下推，让编辑区一定可以滚动。`).join('\n\n')}

| 名称 | 数量 | 备注 |
| --- | :-: | --: |
| 苹果 | 3 | 新鲜 |
| 香蕉 | 5 |  |

表格后面的段落。
`;

const { ws, ev, rightClick, click } = await connect();

/** 启动时可能弹「恢复草稿」，遮罩会吃掉所有真实点击 —— 先点掉 */
async function dismissOverlay() {
  return ev(`(() => {
    const ov = document.getElementById('dlgOverlay');
    if (!ov || ov.hidden) return 'none';
    const b = [...document.querySelectorAll('#dlgFoot button')].find((x) => /丢弃/.test(x.textContent))
           || document.querySelector('#dlgFoot button');
    if (b) { b.click(); return 'clicked:' + b.textContent.trim(); }
    return 'no-button';
  })()`);
}

/** 当前右键菜单的完整状态（null = 没开） */
const menu = () => ev(`(() => {
  const m = document.querySelector('.ctx-menu');
  if (!m) return null;
  const r = m.getBoundingClientRect();
  return {
    heads: [...m.querySelectorAll('.ctx-head')].map((h) => h.textContent),
    /* 每个分组标题上面有没有一条分隔线（第一个标题在最顶上，不该有） */
    headLines: [...m.querySelectorAll('.ctx-head')].map((h) => !!(h.previousElementSibling
      && h.previousElementSibling.classList.contains('ctx-sep'))),
    leads: [...m.querySelectorAll('.ctx-lead')].map((l) => l.textContent),
    arias: [...m.querySelectorAll('.ctx-pill')].map((p) => p.getAttribute('aria-label')),
    pillsText: [...m.querySelectorAll('.ctx-pill')].map((p) => p.textContent.trim()),
    pills: m.querySelectorAll('.ctx-pill').length,
    dangerPills: m.querySelectorAll('.ctx-pill.danger').length,
    items: m.querySelectorAll('.ctx-item').length,
    itemLabels: [...m.querySelectorAll('.ctx-item .ctx-label')].map((x) => x.textContent),
    onPills: m.querySelectorAll('.ctx-pill.on').length,
    h: r.height, top: r.top, bottom: r.bottom, left: r.left, right: r.right,
    vh: window.innerHeight, vw: window.innerWidth,
  };
})()`);

const inside = (m) => m && m.top >= 7 && m.bottom <= m.vh - 7 && m.left >= 7 && m.right <= m.vw - 7;

/** 某个格子（含表头）的中心坐标 */
const cellCenter = (idx = 0) => ev(`(() => {
  const c = document.querySelectorAll('.wysiwyg td, .wysiwyg th')[${idx}];
  if (!c) return null;
  const r = c.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2, top: r.top };
})()`);

/** 把滚动容器滚到让第一个 td 贴近视口 targetY 处 */
const scrollCellTo = async (targetY) => {
  const r = await ev(`(() => {
    const cell = document.querySelector('.wysiwyg td, .wysiwyg th');
    let n = cell.parentElement, scroller = null;
    while (n && n !== document.body) {
      if (n.scrollHeight > n.clientHeight + 4) { scroller = n; break; }
      n = n.parentElement;
    }
    if (!scroller) return 'no-scroller';
    const rect = cell.getBoundingClientRect();
    scroller.scrollTop += rect.top - ${targetY};
    return 'ok';
  })()`);
  await sleep(320);
  return r;
};

const escClose = async () => {
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`);
  await sleep(220);
  return (await menu()) === null;
};

/* ---------- 准备 ---------- */
await sleep(900);
const ov = await dismissOverlay();
if (ov !== 'none') console.log('  （已关闭启动弹窗：' + ov + '）');

await ev(`window.__snp.newTab('表格右键测试.md', ${JSON.stringify(DOC)})`);
await ev(`window.__snp.commands.modeWysiwyg()`);
await sleep(650);
await dismissOverlay();
await sleep(220);

/* 表格在长文档的下面，先滚到它能看见的位置 */
await scrollCellTo(320);

/* ---------- 1. 表格里右键：分组结构 ---------- */
const c0 = await cellCenter(1);           // 第二列表头「数量」
ok('表格里右键能弹出菜单', !!(await rightClick(c0.x, c0.y), await menu()));
let m = await menu();
if (!m) {
  console.log('  菜单没打开，后续断言无意义，提前退出');
  try { ws.close(); } catch {}
  process.exit(1);
}

ok('分组标题是 文字 / 段落 / 表格', JSON.stringify(m.heads) === JSON.stringify(['文字', '段落', '表格']), JSON.stringify(m.heads));
/* 单元格里也能改颜色 / 字号（存进 md 仍然是 span，表格序列化走 inlineToMd） */
ok('表格里也有颜色 / 字号两行（单元格内的行内格式）',
  m.leads.includes('颜色') && m.leads.includes('字号'), JSON.stringify(m.leads));
/* 去掉文字格式那五行（样式 / 颜色 / 字号 / 级别 / 列表）与剪贴板行之后，表格组本身还是
   插入 / 对齐 / 删除 + 换行 */
const tblLeads = m.leads.filter((l) => !['样式', '颜色', '字号', '级别', '列表', '剪贴板'].includes(l));
ok('表格组是 插入 / 对齐 / 删除 三行小按钮，末尾跟一行换行开关',
  JSON.stringify(tblLeads) === JSON.stringify(['插入', '对齐', '删除', '换行']), JSON.stringify(m.leads));
ok('删除行三个按钮带 danger 样式', m.dangerPills === 3, `${m.dangerPills} 个`);
ok('底部保留 全选 / 查找替换', m.items === 2, `${m.items} 项`);
/* 剪贴板三项横排成一行（lead「剪贴板」+ 三颗药丸），不占用竖排 .ctx-item —— 竖排三行
   会把菜单撑到 512px，超过下面的 480 上限。它们不是「底部保留」那两项的一部分 */
ok('剪贴板一行横排（剪切 / 复制 / 粘贴），不额外占竖排项',
  m.leads.includes('剪贴板') && ['剪切', '复制', '粘贴'].every((s) => m.pillsText && m.pillsText.includes(s)),
  JSON.stringify({ leads: m.leads, pills: m.pills, items: m.items }));
/* 高度上限防的是「菜单变成一根竖长条」，原来写死 460。2.2.0 给「文字」组添了
   颜色 / 字号两行紧凑行（表格里也一样摆），实测 465px —— 那两行是功能本身，不是
   又塞了东西，所以门槛改成跟视口挂钩：小窗口里仍然不许长到占掉大半个屏幕。 */
const hCap = Math.min(480, Math.round(m.vh * 0.62));
ok('菜单位过组织（高度 < 480 且不到视口的 62%）', m.h < hCap, `${Math.round(m.h)}px / 上限 ${hCap}px`);

/* ---------- 2. 位置：四边都要夹在窗口里 ---------- */
ok('常规位置：菜单完整在窗口内', inside(m),
  `top=${Math.round(m.top)} bottom=${Math.round(m.bottom)} vh=${m.vh}`);

/* 靠上：把表格滚到贴近窗口顶部再右键 —— 旧实现这里 top 会算成负数 */
await escClose();
await scrollCellTo(46);
const cTop = await cellCenter(1);
await rightClick(cTop.x, cTop.y);
m = await menu();
ok('靠上右键：菜单完整在窗口内', inside(m),
  m ? `top=${Math.round(m.top)} bottom=${Math.round(m.bottom)} vh=${m.vh}` : '菜单没开');
ok('靠上右键：菜单没有超出上沿', m && m.top >= 8, m ? `top=${Math.round(m.top)}` : '-');
await escClose();

/* 靠下：翻到鼠标上方，同样不许出界 */
await scrollCellTo(m ? m.vh - 160 : 300);
const cBot = await cellCenter(1);
await rightClick(cBot.x, cBot.y);
m = await menu();
ok('靠下右键：菜单自动上翻且完整在窗口内', inside(m),
  m ? `top=${Math.round(m.top)} bottom=${Math.round(m.bottom)} vh=${m.vh}` : '菜单没开');
await escClose();

/* ---------- 3. 对齐药丸：点亮当前列 + 点击生效 ---------- */
await scrollCellTo(120);
const cAlign = await cellCenter(4);       // 第一行第二列的 td（Markdown 里 :-: 居中）
await rightClick(cAlign.x, cAlign.y);
m = await menu();
ok('当前列的居中对齐被点亮', m && m.onPills >= 1, m ? `${m.onPills} 个点亮` : '-');

/* 点「默认」（取消对齐）—— 菜单里还有颜色 / 字号的两颗「默认」，
   所以按完整说法「本列取消对齐」的 aria-label 定位 */
const pill = await ev(`(() => {
  const p = [...document.querySelectorAll('.ctx-menu .ctx-pill')].find((x) => x.getAttribute('aria-label') === '本列取消对齐');
  if (!p) return null;
  const r = p.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
})()`);
await click(pill.x, pill.y);
await sleep(380);
const aligned = await ev(`(() => {
  const t = document.querySelector('.wysiwyg table');
  const td = t && t.querySelectorAll('tr')[1] && t.querySelectorAll('tr')[1].children[1];
  return td ? (td.style.textAlign || '(空)') : 'no-cell';
})()`);
ok('点「默认」后本列取消对齐、菜单关闭', aligned === '(空)' && (await menu()) === null, `textAlign=${aligned}`);

/* ---------- 4. 滚动关闭 ---------- */
const c1 = await cellCenter(1);
await rightClick(c1.x, c1.y);
/* 前面的测试可能已经把滚动推到底，往回滚保证这次滚动一定真的发生 */
await ev(`(() => {
  const cell = document.querySelector('.wysiwyg td, .wysiwyg th');
  let n = cell.parentElement;
  while (n && n !== document.body) {
    if (n.scrollHeight > n.clientHeight + 4) {
      n.scrollTop = n.scrollTop > 40 ? n.scrollTop - 60 : n.scrollTop + 60;
      return n.scrollTop;
    }
    n = n.parentElement;
  }
})()`);
await sleep(280);
ok('滚动时右键菜单自动关闭', (await menu()) === null);

/* ---------- 5. Esc 关闭 ---------- */
await rightClick(c1.x, c1.y);
ok('Esc 能关掉右键菜单', await escClose());

/* ---------- 6. 非表格右键：没有表格组 ---------- */
/* 取视口内可见的段落：文档很长，第一段可能滚出视口上方，坐标是负数就点不到了 */
const para = await ev(`(() => {
  const vh = window.innerHeight;
  const b = [...document.querySelectorAll('.w-block')]
    .find((n) => n.dataset.type === 'p' && n.getBoundingClientRect().top > 80 && n.getBoundingClientRect().bottom < vh - 40);
  if (!b) return null;
  const r = b.getBoundingClientRect();
  return { x: r.left + 60, y: r.top + r.height / 2 };
})()`);
await rightClick(para.x, para.y);
m = await menu();
/* 正文里会多一行「引用」（普通 / 信息 / 警告 / 危险 / 成功），表格里的三行则一个都不该有 */
ok('正文右键没有表格组，插入组回来了',
  m && !m.heads.includes('表格') && m.heads.includes('插入')
    && !m.leads.some((l) => ['插入', '删除'].includes(l)),
  m ? `heads=${JSON.stringify(m.heads)} leads=${JSON.stringify(m.leads)}` : '-');
/* 分组之间拉线：标题字号只比正文小一号，光靠留白分不出「换段了」 */
ok('每个分组标题（第一个除外）上面都有一条分隔线',
  m && JSON.stringify(m.headLines) === JSON.stringify([false, true, true]), JSON.stringify(m.headLines));
/* 两种「对齐」同名不同义：正文是「这一段」，表格里是「本列」。
   文案靠 aria-label 区分开，读屏与探针都不会点错 */
ok('正文的对齐是「这一段」，不是表格的「本列」',
  m && m.arias.includes('这一段居中') && !m.arias.some((a) => /^本列/.test(a || '')),
  m ? JSON.stringify(m.arias.filter((a) => /对齐|居中/.test(a || ''))) : '-');
/* 每一行参数都要有自己的 lead —— 少了它，菜单就从「标题 → 行名 → 控件」
   退化成「标题 → 一墙按钮」（2.2.1 用户报的就是文字组、段落组首行没标题） */
ok('每一行参数都有 lead（样式 / 颜色 / 字号 / 级别 / 对齐 / 列表 / 提示块）',
  m && ['样式', '颜色', '字号', '级别', '对齐', '列表', '提示块'].every((x) => m.leads.includes(x)),
  m ? JSON.stringify(m.leads) : '-');
/* 破坏性动作独立压在菜单最底（macOS 的「移到废纸篓」也在末位）：
   它不该混进格式组，也不该占一个 lead 位 —— 那是参数行的语法 */
ok('「删除块」独立压在菜单最底',
  m && m.itemLabels[m.itemLabels.length - 1] === '删除块' && !m.leads.includes('删除'),
  m ? JSON.stringify(m.itemLabels.slice(-2)) : '-');
await escClose();

/* ---------- 7. 键盘操作：↑↓ 走条目、←→ 换行内药丸、Home/End ---------- */
await rightClick(para.x, para.y);
const sendKey = (k) => ev(`document.dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }))`);
const hotInfo = () => ev(`(() => {
  const h = document.querySelector('.ctx-menu .hot');
  if (!h) return null;
  return { label: h.getAttribute('aria-label') || h.textContent.trim(), item: h.classList.contains('ctx-item') };
})()`);
ok('右键菜单刚打开时没有高亮项（鼠标还没划过）', (await hotInfo()) === null);
await sendKey('ArrowDown');
await sleep(90);
let hot = await hotInfo();
ok('↓ 落在第一行第一颗（加粗）', hot && hot.label === '加粗', JSON.stringify(hot));
await sendKey('ArrowRight');
await sleep(90);
hot = await hotInfo();
ok('→ 在同一行里换到下一颗（斜体）', hot && hot.label === '斜体', JSON.stringify(hot));
await sendKey('End');
await sleep(90);
hot = await hotInfo();
ok('End 跳到最后一项（整行条目）', hot && hot.item === true, JSON.stringify(hot));
await sendKey('Home');
await sleep(90);
hot = await hotInfo();
ok('Home 跳回第一项', hot && hot.label === '加粗', JSON.stringify(hot));
/* 步进器的 −/＋ 是复合控件里的按钮，不算菜单项；菜单项（整行条目 + 药丸）都得有 role */
ok('菜单项都带 role=menuitem',
  (await ev(`[...document.querySelectorAll('.ctx-menu .ctx-item, .ctx-menu .ctx-pill')].every((b) => b.getAttribute('role') === 'menuitem')`)) === true);
ok('键盘操作期间菜单仍然开着', (await menu()) !== null);
await escClose();

/* ---------- 汇总 ---------- */
console.log('');
let bad = 0;
for (const r of out) {
  if (!r.pass) bad++;
  console.log(`${r.pass ? '  ok ' : '  FAIL'}  ${r.name}${r.extra ? '   [' + r.extra + ']' : ''}`);
}
console.log(`\n${out.length - bad}/${out.length} 通过`);
try { ws.close(); } catch {}
process.exit(bad ? 1 : 0);

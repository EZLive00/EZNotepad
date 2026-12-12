// ============================================================
// test/lib/appctl.mjs —— CDP 探针的应用启动与收尾
//
// 以前开调试端口要临时改两处（tauri.conf.json 的 additionalBrowserArgs
// 和 lib.rs::spawn_compare_window），测完再撤掉重打 —— 一轮就是两次全量重编。
// 现在改成启动时注入 `EZNOTEPAD_BROWSER_ARGS`，由 lib.rs::app_context 追加到
// 窗口的 additionalBrowserArgs 后面：零改动、零重编，发布包里也不会带调试端口。
//
// ⚠️ 不能用 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS：窗口配置里一旦写了
// additionalBrowserArgs（本仓库为 --disable-gpu-sandbox 必须写），WebView2
// 就整条忽略那个环境变量（实测 157.0.4341.46）。表现是应用能起、CDP 端口
// 永远不开，探针 30s 后报「端口仍未就绪」—— 看起来像应用起不来，其实是参数丢了。
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

const CONF_ARGS = '--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection --disable-gpu-sandbox';

/* 探针用**自己的** WebView2 用户数据目录（固定在 %TEMP% 下，复用、永不删除）。
   不沿用 %LOCALAPPDATA%\com.simple.notepad\EBWebView，有两个理由：

   1) 那是用户的真实配置目录。探针在里面写 localStorage/settings，残留状态会让
      断言假红 —— probe-app 的「默认停在大纲页」就是这么红的，改成断言真实契约
      才算治本；但探针本来就不该动用户数据。
   2) Chromium 每次会话结束都要重建 Session Storage（LOCK/CURRENT/MANIFEST/LOG）
      和 Code Cache 索引，本机的深信服 SGuard 会把这类删除重定向进回收站，
      一次 10 条。而 SGuard 对 %TEMP% 下的删除不做重定向：同一个数据目录连续
      启动 4 次，实测 0 条。

   曾经试过 --disable-application-cache / --disk-cache-size=1 / --media-cache-size=1
   来"少写缓存"，对上面这些删除一概无效（测下来还是 10 条），已移除，
   别再加回来。 */
const PROBE_PROFILE = process.env.APP_PROFILE || path.join(os.tmpdir(), 'eznotepad-probe');

/* 速记固定在「应用数据目录」里 —— 那是用户真正的笔记。探针会往速记里打字，
   所以必须把路径整体指到 %TEMP%：`EZNOTEPAD_QUICKNOTE` 是后端留的那个口子
   （见 src-tauri/src/lib.rs::quick_note_path）。
   路径固定、复用，不删除：本机删除全部进回收站。 */
export const PROBE_QUICKNOTE = process.env.APP_QUICKNOTE
  || path.join(os.tmpdir(), 'eznotepad-probe-note', 'quicknote.md');

const EXE_CANDIDATES = [
  process.env.APP_EXE,
  'src-tauri/target/debug/EZNotepad.exe',
  'src-tauri/target/release/EZNotepad.exe',
].filter(Boolean);

function findExe() {
  return EXE_CANDIDATES.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
}

export async function cdpReady(port, ms = 1200) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(ms) });
    return r.ok;
  } catch { return false; }
}

/* 先礼后兵地收掉应用。
   直接 /F 硬杀会让 WebView2 留下脏状态，下次启动要清理一遍缓存目录 ——
   本机删除全部进回收站，实测一次硬杀 + 下一次启动会往里塞几十条。
   所以先发 WM_CLOSE 让它自己关，等 1.2s 再兜底强杀。
   exit 钩子里只能同步操作，用 Atomics.wait 睡。 */
function killTree(proc) {
  if (!proc || proc.killed) return;
  try { spawnSync('taskkill', ['/PID', String(proc.pid)], { stdio: 'ignore', timeout: 4000 }); } catch {}
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1200); } catch {}
  try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore', timeout: 5000 }); } catch {
    try { proc.kill(); } catch {}
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 护栏：速记必须落在探针自己的临时目录里。
 *
 * 速记面板**会直接写这个文件**。探针复用一个别人起的实例时（`NO_LAUNCH=1` 是常态），
 * 那个实例如果没设 `EZNOTEPAD_QUICKNOTE`，速记就是用户真正的笔记 ——
 * 2026-12-12 真的这么干过一次：把我 64 B 的速记覆盖成了 `WYSBACK`，
 * 而它小到常驻 MFT、没有独立簇，NTFS 原地更新 → **无法恢复**。
 *
 * 所以宁可让整轮探针失败停在门口，也不许在真实路径上打字。
 */
/**
 * 纯判据：这个路径是不是落在探针自己的临时目录里。
 *
 * 单独抽出来是为了能被单测（`test/run-units.mjs`）直接调 —— 护栏本身没人测过
 * 就等于不知道它在不在岗：判据写成 `startsWith('/tmp')` 这种，会连
 * `%TEMP%\..\Users\x` 和 `C:\tmpfoo` 一起放行，而它守的是一条**不可恢复**的路。
 */
export function isProbeSandboxPath(p, tmpRoot = os.tmpdir()) {
  if (typeof p !== 'string' || p === '') return false;
  const root = path.resolve(tmpRoot);
  /* 必须带分隔符：`C:\tmpfoo\a.md` 不该因为前缀是 `C:\tmp` 就算过关 */
  return path.resolve(p).startsWith(root + path.sep);
}

async function assertProbeSandbox(page) {
  const qp = await evalIn(page.webSocketDebuggerUrl, 'window.__snp.quickNoteFile()', 5000, true);
  if (!isProbeSandboxPath(qp)) {
    throw new Error(
      `拒绝跑探针：应用的速记指向 ${qp || '(拿不到)'}\n` +
        `  探针只许在临时目录里打字，期望落在 ${PROBE_QUICKNOTE} 之下。\n` +
        `  用外部 .cmd 起应用时，务必一并 set EZNOTEPAD_QUICKNOTE —— 参考 .workbuddy/memory/notes/core-rules.md。`,
    );
  }
}

/* 连上去算一个表达式的值，用完就断 —— 只用于就绪判定与护栏自检 */
function evalIn(url, expression, timeout = 3000, awaitPromise = false) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => { try { ws.close(); } catch {} reject(new Error('未响应')); }, timeout);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise },
      }));
    });
    ws.addEventListener('message', (e) => {
      const m = JSON.parse(e.data);
      if (m.id !== 1) return;
      clearTimeout(timer);
      try { ws.close(); } catch {}
      resolve(m.result && m.result.result ? m.result.result.value : undefined);
    });
    ws.addEventListener('error', () => { clearTimeout(timer); reject(new Error('连接失败')); });
  });
}

/**
 * 等主窗口真正可用：端口通了只代表 WebView2 起来了，前端脚本可能还没跑。
 * 就绪判据是 document 加载完且 app.js 已经挂上调试面 —— 否则探针会拿 undefined 开打。
 */
export async function waitForMainPage(port, { timeout = 25000 } = {}) {
  const deadline = Date.now() + timeout;
  let last = null;
  while (Date.now() < deadline) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
      if (process.env.PROBE_DIAG === '1' && !list.some((t) => t.type === 'page')) {
        last = 'list=' + JSON.stringify(list.map((t) => ({ t: t.type, url: String(t.url).slice(0, 90), title: t.title })));
      }
      const page = list.find((t) => t.type === 'page' && !/(?:compare|foldercmp)\.html/.test(t.url));
      if (page) {
        const ready = await evalIn(page.webSocketDebuggerUrl, "document.readyState === 'complete' && !!window.__snp");
        if (ready) { await sleep(250); return page; }
        /* PROBE_DIAG=1：白屏时给出足够定位的一行。默认不打印 —— 正常路径下
           每 200ms 探一次会把控制台刷满。 */
        if (process.env.PROBE_DIAG === '1') {
          last = await evalIn(page.webSocketDebuggerUrl, `JSON.stringify({
            url: location.href, rs: document.readyState,
            snp: typeof window.__snp, title: document.title,
            scripts: [...document.scripts].map((s) => s.src.split('/').pop()).slice(0, 4),
            body: document.body ? document.body.className : '(no body)',
            kids: document.body ? document.body.children.length : -1,
          })`).catch((e) => 'diag 失败: ' + e.message);
        }
      }
    } catch {}
    await sleep(200);
  }
  throw new Error('主窗口没有在预期时间内就绪（前端脚本没跑起来？）' + (last ? '\n  诊断: ' + last : ''));
}

/**
 * 点掉启动时的「恢复草稿」对话框。
 *
 * 探针的 WebView2 profile 是固定复用的（见上面的 PROBE_PROFILE），上一次跑
 * 留下的未保存内容会让主窗口一启动就弹这个模态框。它不是可忽略的装饰：
 * boot 会停在上面，`app.js` 里 `open-files` 的监听把推进来的路径先攒着
 * （earlyOpen），要等对话框关掉才真正打开。表现是工具窗「在主窗口打开」
 * 点了没反应 —— 而这条路径的大部分断言都会因此假红。
 *
 * 选「丢弃」而不是「恢复」：探针要的是干净起点，恢复出来的内容会把标签
 * 数量和当前文件名一起改掉。
 */
async function dismissDraftPrompt(page, { timeout = 4000 } = {}) {
  /* 就绪判据只看 window.__snp，它比草稿对话框挂得早 —— 先留一点时间让它弹出来 */
  await sleep(400);
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    let state;
    try {
      state = await evalIn(page.webSocketDebuggerUrl, `(() => {
        const ov = document.getElementById('dlgOverlay');
        if (!ov || ov.classList.contains('hidden')) return 'none';
        const btns = [...ov.querySelectorAll('button')];
        if (!btns.length) return 'wait';
        const b = btns.find((x) => /丢弃|Discard/i.test(x.textContent)) || btns[btns.length - 1];
        b.click();
        return 'dismissed';
      })()`);
    } catch { state = 'error'; }
    if (state === 'none') return state;
    if (state === 'dismissed') {
      /* 关掉之后 boot 才会把攒下的路径真正打开，给这一段留出时间 */
      await sleep(400);
      return state;
    }
    await sleep(150);
  }
  return 'timeout';
}

/**
 * 端口上已经有应用就直接复用；否则起一个，并登记退出时收掉。
 * 探针末尾的 process.exit() 也会触发 exit 钩子，所以调用方不需要善后。
 */
export async function ensureApp(port = Number(process.env.CDP_PORT || 9333), { timeout = 30000 } = {}) {
  if (await cdpReady(port)) {
    const page = await waitForMainPage(port, { timeout });
    await dismissDraftPrompt(page);
    await assertProbeSandbox(page);
    return { reused: true };
  }

  const exe = findExe();
  if (!exe) throw new Error('找不到应用产物：先 cargo build（或 tauri build）');
  if (process.env.NO_LAUNCH === '1') throw new Error(`端口 ${port} 上没有应用，且已禁止自动启动`);

  const proc = spawn(path.resolve(exe), [], {
    stdio: 'ignore',
    env: {
      ...process.env,
      WEBVIEW2_USER_DATA_FOLDER: PROBE_PROFILE,
      /* ⛔ 不要用 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS：窗口配置里既然写了
         additionalBrowserArgs（为 --disable-gpu-sandbox 必须写），WebView2 就
         整条忽略那个环境变量，调试端口永远开不起来（表现为「端口仍未就绪」）。
         应用启动时读 EZNOTEPAD_BROWSER_ARGS 追加到窗口参数后面，见 lib.rs::app_context。 */
      EZNOTEPAD_BROWSER_ARGS: `${CONF_ARGS} --remote-debugging-port=${port}`,
      EZNOTEPAD_QUICKNOTE: PROBE_QUICKNOTE,
    },
  });
  proc.on('error', () => {});
  process.on('exit', () => killTree(proc));

  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await cdpReady(port)) {
      const page = await waitForMainPage(port, { timeout: Math.max(5000, deadline - Date.now()) });
      await dismissDraftPrompt(page);
      await assertProbeSandbox(page);
      return { reused: false, pid: proc.pid };
    }
    await sleep(200);
  }
  killTree(proc);
  throw new Error(`等了 ${timeout}ms，端口 ${port} 仍未就绪`);
}

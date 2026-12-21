// ============================================================
// ui.js —— 通用 UI 组件：提示条、确认框、通用对话框
// ============================================================
import { iconHTML } from './icons.js';
import { tt } from './i18n.js';

export function toast(msg, ms = 2200) {
  const wrap = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateY(6px)';
    setTimeout(() => el.remove(), 260);
  }, ms);
}

/**
 * 通用对话框：返回 Promise<{ok:boolean}>
 *
 * `focus`：初始焦点元素。不给就落在主按钮上（回车即确认，是大多数对话框
 * 想要的手感）；给了就落在它身上 —— 「新建文档」的类型网格要靠方向键走，
 * 焦点一开始就得在格子里，否则方向键按下去没有任何反应。
 */
export function dialog({ title = tt('提示'), body = '', buttons = [{ id: 'ok', label: tt('确定'), primary: true }], wide = false, focus = null } = {}) {
  return new Promise((resolve) => {
    const overlay = document.getElementById('dlgOverlay');
    const titleEl = document.getElementById('dlgTitle');
    const bodyEl = document.getElementById('dlgBody');
    const footEl = document.getElementById('dlgFoot');
    /* 宽版：设置这种「左分类 + 右内容」的面板需要横向空间，
       默认 620px 会被挤成两条窄柱子 */
    overlay.querySelector('.modal').classList.toggle('wide', !!wide);
    titleEl.textContent = title;
    if (typeof body === 'string') bodyEl.innerHTML = `<div class="dlg-text">${body}</div>`;
    else { bodyEl.innerHTML = ''; bodyEl.appendChild(body); }
    footEl.innerHTML = '';
    /* 初始焦点是延时设的。对话框可能在 30ms 内就被回车关掉（新建文档走键盘
       时正是这条路径），那时定时器还没跑 —— 关窗一并作废，别让已关闭的弹层
       再回头动焦点：对隐藏元素调 focus 的结果各版本并不一致。 */
    let focusTimer = 0;
    const close = (val) => { clearTimeout(focusTimer); overlay.classList.add('hidden'); resolve(val); };
    /* 按钮可以声明单键快捷键（b.key：'Y' / 'N' / 'Esc'）。键帽直接画在按钮上，
       不用猜；「未保存」那类三选一对话框靠它才能全程键盘走完。 */
    const keyMap = new Map();
    buttons.forEach((b) => {
      const btn = document.createElement('button');
      btn.className = 'mini' + (b.primary ? ' primary' : ' ghost');
      btn.textContent = b.label;
      if (b.key) {
        const k = String(b.key).toLowerCase();
        const isEsc = k === 'esc' || k === 'escape';
        keyMap.set(isEsc ? 'escape' : k, b.id);
        btn.dataset.key = isEsc ? 'Esc' : b.key;
        btn.classList.add('btn-key');
        btn.setAttribute('aria-keyshortcuts', isEsc ? 'Escape' : b.key);
      }
      btn.onclick = () => close(b.id);
      footEl.appendChild(btn);
    });
    // 初始焦点只设一次：给了 focus 就听它的，否则落在主按钮（没有主按钮时落最后一个）
    const first = focus || footEl.querySelector('.primary') || footEl.lastElementChild;
    if (first) focusTimer = setTimeout(() => first.focus(), 30);
    // body 里带 data-dialog-close 的元素点一下就关闭并把它的值交回去
    // （「新建文档」的类型网格用这个，省得自建一套弹层）
    bodyEl.onclick = (e) => {
      const hit = e.target.closest && e.target.closest('[data-dialog-close]');
      if (!hit) return;
      e.preventDefault();
      close(hit.dataset.dialogClose);
    };
    document.getElementById('dlgClose').onclick = () => close('cancel');
    overlay.classList.remove('hidden');
    overlay.onkeydown = (e) => {
      const k = (e.key || '').toLowerCase();
      const hit = keyMap.get(k);
      /* 字母键归输入框自己：弹层里带输入框时敲 y 不该把弹层关掉。组字中、
         带 Ctrl/Alt/Meta 的键也不接管；Escape 例外，它本来就是取消。 */
      const typing = !!(e.target && (e.target.isContentEditable
        || /^(INPUT|TEXTAREA|SELECT)$/.test(e.target.tagName || '')));
      if (hit && !e.isComposing && !e.ctrlKey && !e.altKey && !e.metaKey
          && (k === 'escape' || !typing)) {
        e.preventDefault();
        e.stopPropagation();
        close(hit);
        return;
      }
      if (e.key === 'Escape') { e.stopPropagation(); close('cancel'); }
      if (e.key === 'Enter') {
        /* 焦点停在「点了会返回某个值」的元素上（新建文档的类型格子），
           回车认的是它，不是主按钮 —— 否则方向键选了半天，回车还是建上次那个类型。
           这里必须 preventDefault：回车在按钮上的默认动作就是 click，
           不拦住会先 click 一次再走下面，同一格被确认两遍。 */
        const hit = e.target && e.target.closest && e.target.closest('[data-dialog-close]');
        if (hit) { e.preventDefault(); close(hit.dataset.dialogClose); return; }
        const p = buttons.find((b) => b.primary);
        if (p) { e.preventDefault(); close(p.id); }
      }
    };
    overlay.focus();
  });
}

export const confirmBox = (title, text, okLabel = tt('确定'), cancelLabel = tt('取消')) =>
  dialog({ title, body: text, buttons: [{ id: 'ok', label: okLabel, primary: true }, { id: 'cancel', label: cancelLabel }] }).then((r) => r === 'ok');

/**
 * 模拟原生菜单：基于定位的浮层菜单
 *
 * items 里每一项可以是：
 *   { label, shortcut?, icon?, action, disabled?, danger? }   普通项
 *   { head: '分组名' }                                         分组小标题
 *   { sep: true }                                              分隔线
 *   { row: [...], lead?: '插入行', danger?: true }              一行多个药丸
 *     药丸项在普通项基础上多两个字段：checked?（点亮当前项）、iconOnly（只画图标）
 *
 * 定位一律以实测尺寸为准，四边都夹在窗口内；菜单比窗口还高时限高并允许滚动。
 *
 * 第四个参数 `{ stayOnScroll }`：锚点是固定控件（不随内容滚动而移动）时传 true，
 * 否则页面里任何一处滚动都会把菜单收掉。
 */
/* 当前浮层菜单的关闭函数。换菜单时必须走它自己的 close()：
   Escape / mousedown 的监听挂在 document 的 capture 上，不跟着 DOM 一起消失，
   只 remove 节点会留下「幽灵菜单」，把之后每一次 Esc 都吞掉 —— 未保存提示的
   「Esc 取消」就是这么失效的。 */
let openMenuClose = null;

/** 关掉当前打开的浮层菜单（幂等）。块菜单等其它浮层要弹之前先收掉这份，
    否则会出现「右键菜单还在、转换面板又开出来」，同一屏叠两三张菜单。 */
export function closeContextMenu() {
  if (openMenuClose) openMenuClose();
}

export function contextMenu(x, y, items, { stayOnScroll = false } = {}) {
  if (openMenuClose) openMenuClose();
  document.querySelectorAll('.ctx-menu').forEach((m) => m.remove());
  /* 菜单一弹，页面里的其它浮层（选区格式条、块面板、图片框）都得让位：
     只靠各自的事件收不齐 —— 右键不改选区，格式条就留在原地跟菜单叠着。 */
  document.dispatchEvent(new CustomEvent('ez-menu-open'));
  const menu = document.createElement('div');
  menu.className = 'ctx-menu';
  menu.setAttribute('role', 'menu');

  const run = (it) => {
    close();
    if (typeof it.action === 'function') it.action();
  };

  const mkBtn = (cls, it) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = cls + (it.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    if (it.disabled) { b.disabled = true; b.setAttribute('aria-disabled', 'true'); }
    // 菜单项文字少，光看「删行」猜不出上下文，靠 title 补一句完整说法
    b.title = (it.hint || it.label) + (it.shortcut ? `　${it.shortcut}` : '');
    /* aria-label 默认取可见文字，但像「默认」这种会在一张菜单里出现两次
       （颜色、字号各一颗），读屏听不出区别 —— 需要更完整说法的项目自己带 aria */
    if (it.label) b.setAttribute('aria-label', it.aria || it.label);
    // 保住编辑区焦点与选区，否则「加粗」这类命令会找不到目标
    b.addEventListener('mousedown', (e) => e.preventDefault());
    b.onclick = () => run(it);
    return b;
  };

  /**
   * 数字步进器：− [17] ＋。给「预设之外的值」用 —— 四档字号是快选，
   * 17px 这种不在档上的就敲进来。
   * 提交时机只有 Enter 与点 ±：失焦不提交（点菜单外面多半是想关掉，
   * 这时偷偷改格式最讨人厌），Esc 交给菜单自己的键盘处理去关。
   * 值在提交前夹到 [min, max]，越界的东西不进 DOM，也不进文件。
   */
  const mkStepper = (s) => {
    const box = document.createElement('span');
    box.className = 'ctx-step';
    const clamp = (n) => Math.min(s.max, Math.max(s.min, Math.round(n)));
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'ctx-step-i';
    input.inputMode = 'numeric';
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.value = s.value ? String(s.value) : '';
    input.placeholder = s.placeholder || '';
    input.title = s.hint || '';
    if (s.aria) input.setAttribute('aria-label', s.aria);
    const commit = (raw) => {
      const digits = String(raw == null ? '' : raw).replace(/[^\d]/g, '');
      // 空着 = 回到正文大小；数字就夹进来。两条都只走 onCommit 一条路
      if (!digits) { input.value = ''; s.onCommit(0); return; }
      const v = clamp(Number(digits));
      input.value = String(v);
      s.onCommit(v);
    };
    const bump = (d) => {
      const cur = Number(String(input.value).replace(/[^\d]/g, '')) || s.base || s.min;
      const v = clamp(cur + d);
      input.value = String(v);
      s.onCommit(v);
    };
    const mkSide = (d, icon, label) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'ctx-step-b';
      b.title = label;
      b.setAttribute('aria-label', label);
      b.innerHTML = iconHTML(icon);
      // 保住输入框的焦点（连带保住编辑区里那份选区）
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.onclick = () => bump(d);
      return b;
    };
    box.appendChild(mkSide(-1, 'minus', s.decLabel || '−'));
    box.appendChild(input);
    box.appendChild(mkSide(1, 'plus', s.incLabel || '+'));
    // 点进去就全选：想改成 20 直接敲，不用先删掉原来的 17。
    // 真鼠标点进来时浏览器会把光标落回点击位置（覆盖掉 focus 里的全选），
    // 所以 click 里再选一次 —— 这个框只有一两位数字，全选永远是对的
    input.addEventListener('focus', () => input.select());
    input.addEventListener('click', () => input.select());
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(input.value); return; }
      // ↑↓ 与 -/+ 都当步进：手不离键盘也能调，比去点按钮快
      if (e.key === 'ArrowUp') { e.preventDefault(); bump(1); return; }
      if (e.key === 'ArrowDown') { e.preventDefault(); bump(-1); return; }
      if (e.key === '-' || e.key === '_') { e.preventDefault(); bump(-1); return; }
      if (e.key === '+' || e.key === '=') { e.preventDefault(); bump(1); return; }
    });
    return box;
  };

  items.forEach((it) => {
    if (it.sep) {
      const s = document.createElement('div');
      s.className = 'ctx-sep';
      menu.appendChild(s);
      return;
    }

    // 分组小标题：和主菜单共用一套样式，长菜单才有「段落感」
    if (it.head) {
      const h = document.createElement('div');
      h.className = 'ctx-head';
      h.textContent = it.head;
      menu.appendChild(h);
      return;
    }

    // 一行多个：成组的动作（加粗/斜体/…、对齐、色板、档位）横排，
    // 比竖着排省掉一大半高度，也不会让人以为它们各管一摊
    if (Array.isArray(it.row)) {
      const wrap = document.createElement('div');
      /* 四种行型，视觉语言不同，不能都用「均分铺满」那一套：
         bar 图标工具条（28px 见方紧排）、sw 色板（圆点不套方框）、
         num 数字档位（等宽）、其余是文字按钮。均分只在文字行里有意义 */
      wrap.className = 'ctx-row'
        + (it.bar ? ' ctx-row-bar' : '')
        + (it.sw ? ' ctx-row-sw' : '')
        + (it.num ? ' ctx-row-num' : '')
        + (it.seg ? ' ctx-row-seg' : '');
      if (it.lead) {
        const l = document.createElement('span');
        l.className = 'ctx-lead';
        l.textContent = it.lead;
        wrap.appendChild(l);
      }
      /* 分段控件：互斥选项包进一个连体容器，比并排几个独立按钮更像「一组参数」 */
      let host = wrap;
      if (it.seg) {
        host = document.createElement('div');
        host.className = 'ctx-seg';
        wrap.appendChild(host);
      }
      let count = 0;
      it.row.forEach((p) => {
        if (p.hidden && p.hidden()) return;
        if (p.stepper) { host.appendChild(mkStepper(p.stepper)); count++; return; }
        // danger 可以标在整行上（「删除」一组的三个动作都危险），也可以标在单个药丸上
        const b = mkBtn('ctx-pill' + (it.danger || p.danger ? ' danger' : ''), p);
        if (p.checked && p.checked()) b.classList.add('on');
        /* 色板药丸：只画一个色点。色值来自 app.js 里写死的表，不走用户输入；
           即便如此也过一道白名单，免得哪天有人从文档里取色传进来 */
        const sw = p.swatch && /^#[0-9a-f]{6}$/i.test(p.swatch)
          ? `<i class="ctx-sw" style="background:${p.swatch}"></i>`
          : '';
        if (sw) b.dataset.sw = '1';
        /* 复位类（「默认」）钉在行尾：它和前面那几个值不是同一类动作，
           混在一起会被当成第 10 个色点 / 第 5 档字号 */
        if (p.reset) b.dataset.reset = '1';
        b.innerHTML = sw + (p.icon ? iconHTML(p.icon) : '') + (p.iconOnly ? '' : `<span>${p.label}</span>`);
        host.appendChild(b);
        count++;
      });
      if (count) menu.appendChild(wrap);
      return;
    }

    const b = mkBtn('ctx-item', it);
    b.innerHTML = '<span class="ctx-label"></span>';
    b.firstChild.textContent = it.label;
    /* 勾选态：开关型菜单项（区分大小写 / 正则匹配）要能看出当前是开还是关。
       文字后面补一个 ✓ 而不是另开一列 —— 另开一列会把所有菜单的左边距都撑宽 */
    const on = typeof it.checked === 'function' ? it.checked() : !!it.checked;
    if (on) b.classList.add('on');
    if (it.shortcut) {
      const k = document.createElement('span');
      k.className = 'ctx-kbd';
      k.textContent = it.shortcut;
      b.appendChild(k);
    }
    menu.appendChild(b);
  });

  /* 先隐形挂上去量真实尺寸，再决定放哪儿。
     以前用 items.length * 30 估高度，表格菜单 23 项估成 710px，
     小窗口下 top 直接被算成负数 —— 菜单上半截跑到窗口外面去了 */
  menu.style.visibility = 'hidden';
  document.body.appendChild(menu);

  const pad = 8;
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const w = menu.offsetWidth;
  let h = menu.offsetHeight;

  // 菜单比窗口还高：限高 + 滚动，否则无论怎么夹都有一截看不见
  const maxH = vh - pad * 2;
  if (h > maxH) {
    menu.style.maxHeight = maxH + 'px';
    h = maxH;
  }

  let left = Math.min(x, vw - pad - w);
  if (left < pad) left = pad;

  let top = y;
  if (top + h > vh - pad) top = y - h;      // 下方放不下 → 翻到鼠标上方
  if (top < pad) top = pad;                 // 上方也放不下 → 贴顶

  menu.style.left = Math.round(left) + 'px';
  menu.style.top = Math.round(top) + 'px';
  menu.style.visibility = '';

  /* ---------- 键盘操作 ----------
     菜单是鼠标唤起的，但一旦浮上来就得能全键盘走完：↑↓ 在条目之间，
     ←→ 在横排的一行里换颗药丸（图标条 / 色板 / 档位 / 分段），
     Home / End 跳首尾，Enter 执行，Esc 关。跳过的只有 disabled 与空行。
     鼠标划过同样写 .hot —— 两套操作共享同一个「当前项」，不会各走各的。 */
  const stops = [];
  Array.from(menu.children).forEach((child) => {
    if (child.matches('button.ctx-item')) stops.push({ type: 'btn', el: child });
    else if (child.classList.contains('ctx-row')) {
      const btns = Array.from(child.querySelectorAll('button.ctx-step-b, button.ctx-pill'));
      if (btns.length) stops.push({ type: 'row', el: child, btns });
    }
  });
  const enabledOf = (s) => (s.type === 'btn' ? (s.el.disabled ? [] : [s.el]) : s.btns.filter((b) => !b.disabled));
  const usable = stops.filter((s) => enabledOf(s).length);
  let hotEl = null;
  let hotStop = -1;
  const clearHot = () => {
    menu.querySelectorAll('.hot').forEach((n) => n.classList.remove('hot'));
    hotEl = null;
  };
  const setHot = (el) => {
    if (!el) { clearHot(); hotStop = -1; return; }
    if (hotEl === el) return;
    clearHot();
    hotEl = el;
    el.classList.add('hot');
    hotStop = usable.findIndex((s) => (s.type === 'btn' ? s.el === el : s.btns.includes(el)));
    /* 菜单限高后可以滚动：走到视口外的那一项要滚进来。block:'nearest' 让
       已经可见的项一动不动，免得每按一下整列都跳 */
    el.scrollIntoView({ block: 'nearest' });
  };
  const moveTo = (idx, prefer = 0) => {
    const list = enabledOf(usable[idx]);
    setHot(list[Math.min(prefer, list.length - 1)]);
  };
  const stepStop = (dir) => {
    if (!usable.length) return;
    if (hotStop < 0) { moveTo(dir > 0 ? 0 : usable.length - 1); return; }
    const next = Math.max(0, Math.min(usable.length - 1, hotStop + dir));
    if (next !== hotStop) moveTo(next);
  };
  const stepInRow = (dir) => {
    if (hotStop < 0) return;
    const s = usable[hotStop];
    if (s.type !== 'row') return;
    const list = enabledOf(s);
    const next = list[list.indexOf(hotEl) + dir];
    if (next) setHot(next);
  };
  menu.addEventListener('mouseover', (e) => {
    const b = e.target.closest && e.target.closest('button.ctx-step-b, button.ctx-pill, button.ctx-item');
    if (b && !b.disabled) setHot(b);
  });

  /* 别拿 menu.isConnected 当「已经关过了」：外部（或下一份菜单）直接摘掉
     DOM 时它同样为 false，那时监听还得清。用显式标志，且重复调用是安全的。 */
  let closed = false;
  function close() {
    if (closed) return;
    closed = true;
    document.removeEventListener('mousedown', off, true);
    document.removeEventListener('keydown', onKey, true);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
    window.removeEventListener('blur', close);
    menu.remove();
    if (openMenuClose === close) openMenuClose = null;
  }
  openMenuClose = close;

  const off = (e) => { if (!menu.contains(e.target)) close(); };
  /* 菜单自己滚（限高时）不算「底下的内容动了」—— 否则键盘把项滚进来、
     或用户滚轮翻长菜单，菜单会在第一次滚动时自己关掉 */
  const onScroll = (e) => {
    if (e.target && e.target.nodeType === 1 && menu.contains(e.target)) return;
    close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); return; }
    /* 步进器的输入框自己吃方向键与 Enter（提交数值），别在半路抢走 */
    if (e.target && e.target.closest && e.target.closest('.ctx-step')) return;
    const stop = (fn) => { e.preventDefault(); e.stopPropagation(); fn(); };
    if (e.key === 'ArrowDown') return stop(() => stepStop(1));
    if (e.key === 'ArrowUp') return stop(() => stepStop(-1));
    if (e.key === 'ArrowLeft') return stop(() => stepInRow(-1));
    if (e.key === 'ArrowRight') return stop(() => stepInRow(1));
    if (e.key === 'Home') return stop(() => { if (usable.length) moveTo(0); });
    if (e.key === 'End') return stop(() => { if (usable.length) moveTo(usable.length - 1); });
    /* Enter 只在已经用键盘 / 鼠标「指到」某项时才算确认：菜单刚弹出还
       没指向任何一项时，回车多半是想在正文里换行，别替他执行第一项 */
    if (e.key === 'Enter' && hotEl) return stop(() => hotEl.click());
  };

  setTimeout(() => {
    /* 菜单可能在注册监听之前就被下一份菜单顶掉了（同一帧里连开两次）。
       那时 close() 已经跑过，别再把已关菜单的监听挂回 document。 */
    if (closed) return;
    document.addEventListener('mousedown', off, true);
    document.addEventListener('keydown', onKey, true);
    /* 滚动会让菜单和它指向的那个格子错位，直接收掉。
       但锚在**固定控件**上的菜单（标签条右侧那颗「全部标签」）不跟内容走：
       滚动事件是排队派发的 —— 标签条刚被滚过（切换标签时 syncTabOverflow
       也会滚），紧接着点按钮，菜单会在一帧后被那条迟到的 scroll 收掉，
       表现成「点了没反应」。这种菜单传 stayOnScroll。 */
    if (!stayOnScroll) {
      window.addEventListener('scroll', onScroll, true);
      window.addEventListener('resize', close);
    }
    window.addEventListener('blur', close);
  }, 0);
}

export const fmtBytes = (n) => {
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
};

export const fmtTime = (ms) => {
  const d = new Date(ms);
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

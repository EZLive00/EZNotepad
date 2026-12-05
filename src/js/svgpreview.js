// ============================================================
// svgpreview.js —— SVG 的渲染预览（「源码 ↔ 图片」里图片的那一半）
//
// 和其他代码文件不一样：它们的「预览」是同一份文字的只读视图，而 SVG 有
// 第二种真实形态 —— 渲染出来的矢量图。VSCode 里也是这么分的（Image Preview /
// 以文本编辑器打开），两种视图看的是同一份源码。
//
// 用 Blob URL 而不是 asset:// 有两个原因：
//   ① 离线测试页（没有 Tauri 的 convertFileSrc）也能跑；
//   ② 编辑器里改过、还没保存的 SVG 也能立刻看到效果，而不是磁盘上的旧图。
// 代价是 SVG 里用相对路径引用的外部图片/样式解析不到（Blob 没有目录基准）——
// 那类文件用「用系统程序打开」看，或者在编辑器里把资源改成绝对路径。
//
// 安全：<img> 上下文里 SVG 的脚本不会执行，外层 CSP 的 script-src 也不需要放宽。
// ⛔ 别改成把源码塞进 innerHTML —— 那是把用户文件里的 <script> 当本站脚本跑。
// ============================================================
import { tt } from './i18n.js';

/** 文件名是不是 SVG（大小写无关；`a.svg` / `A.SVG` 都算） */
export function isSvgName(name) {
  return /\.svg$/i.test(String(name || ''));
}

function notice(title, sub) {
  const box = document.createElement('div');
  box.className = 'svg-pv-empty';
  const t = document.createElement('div');
  t.className = 'svg-pv-empty-t';
  t.textContent = title;
  const s = document.createElement('div');
  s.className = 'svg-pv-empty-s';
  s.textContent = sub;
  box.append(t, s);
  return box;
}

/** 撤销上一张图的 Blob，并把容器上的预览签名/标记清掉。
 *  换内容、切模式、关标签都要走这里：Blob 不脏，但它是**引用计数**的，
 *  一篇文章里切几十次预览就会把几十份 SVG 文本钉在内存里。 */
export function releaseSvgPreview(target) {
  if (!target) return;
  if (target.__pvUrl) {
    try { URL.revokeObjectURL(target.__pvUrl); } catch { /* 已经被浏览器回收 */ }
    target.__pvUrl = null;
  }
  target.classList.remove('is-svg');
  target.__pvText = null;
  target.__pvKind = null;
}

/**
 * 把一份 SVG 源码渲染到预览容器里。
 *
 * 幂等签名和 preview.js 共用（`__pvText` / `__pvKind`）：切主题、拖分栏、
 * 切标签都会再调一次，同一份内容重造一个 Blob 只会白白闪一下。
 *
 * opts.onSource：预览面右上角的「源码」按钮（VSCode 的图片预览里也有一个
 * 等价入口）。不传就不画 —— 这个模块不认识 setMode，也不想反向依赖 app.js。
 */
export function renderSvgPreview(text, target, opts = {}) {
  const src = String(text || '');
  if (target.__pvText === src && target.__pvKind === 'svg') return;

  releaseSvgPreview(target);
  target.__pvText = src;
  target.__pvKind = 'svg';
  target.__pvLang = '';
  target.__pvDir = '';
  target.classList.add('is-svg');
  target.innerHTML = '';

  const box = document.createElement('div');
  box.className = 'svg-pv';
  target.appendChild(box);

  if (!src.trim()) {
    box.appendChild(notice(tt('这个 SVG 是空的'), tt('源码里还没有内容。')));
    return;
  }

  /* 「源码」按钮：只在不传 onSource 时不画。错误态不清 box，所以它一直在 */
  if (opts.onSource) {
    const back = document.createElement('button');
    back.type = 'button';
    back.className = 'svg-pv-back';
    back.textContent = tt('源码');
    back.title = tt('回到源码（Ctrl+2）');
    back.addEventListener('click', (e) => { e.stopPropagation(); opts.onSource(); });
    box.appendChild(back);
  }

  const img = new Image();
  img.className = 'svg-pv-img';
  img.alt = '';
  img.draggable = false;
  img.title = tt('点击切换「适应窗口」与「实际大小」');
  const url = URL.createObjectURL(new Blob([src], { type: 'image/svg+xml' }));
  target.__pvUrl = url;

  img.addEventListener('load', () => {
    if (target.__pvUrl !== url) return;      // 内容已经换了一份，别往旧盒子加标签
    if (!img.naturalWidth || !img.naturalHeight) return;
    const size = document.createElement('div');
    size.className = 'svg-pv-size';
    size.textContent = img.naturalWidth + ' × ' + img.naturalHeight;
    box.appendChild(size);
  });
  img.addEventListener('error', () => {
    if (target.__pvUrl !== url) return;
    /* 只换图片，别清 box —— 「源码」按钮得留着，出错时正是最需要回源码的时候 */
    img.remove();
    box.appendChild(notice(
      tt('这张图渲染不了'),
      tt('源码可能不是合法的 XML，或者用到了浏览器不支持的写法。回到源码看看。')
    ));
  });
  /* 适应窗口 ⇄ 实际大小。大图（比如整页 SVG）按 1:1 看得清细节，
     小图标放大到实际大小也方便对齐 —— 和图片查看器里那两个动作同义，
     只是这里只有一个可点的画布，不再单独占一条工具条。 */
  img.addEventListener('click', () => img.classList.toggle('actual'));

  img.src = url;
  box.appendChild(img);
}

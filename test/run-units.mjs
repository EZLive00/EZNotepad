// ============================================================
// test/run-units.mjs —— 纯逻辑单测（不开浏览器，几毫秒跑完）
//
//   node test/run-units.mjs
//
// 只放「输入数据、输出数据」的东西：不需要 DOM、不需要 Tauri 的模块。
// 浏览器相关的行为归 run.mjs（md 引擎）、run-editor.mjs（编辑区）、
// run-menu.mjs（菜单）。
// ============================================================
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isProbeSandboxPath } from './lib/appctl.mjs';
import { freeUntitledName, moveById } from '../src/js/taborder.js';
import { slugify, headingSlugs, inline, renderMarkdown, codeSpanMd, splitCodeSpans, splitImgAlt, sanitizeSpanStyle, wrapInlineSpans, splitBlockAlign, outlineFromMarkdown, darkVariant } from '../src/js/markdown.js';
import { extractOutline } from '../src/js/preview.js';
import { diffLines, buildSideBySide, diffStats } from '../src/js/diff.js';
import { blockItems, arrange, rangeText } from '../src/js/difflist.js';
import { sortLines, sortKey, isSorted } from '../src/js/linesort.js';
import { detectLang } from '../src/js/highlight.js';
import { normalizeLang, langForFile, newDocTypes } from '../src/js/langs.js';
import { formatLoose } from '../src/js/format-loose.js';
import { formatByKind } from '../src/js/format.js';
import { appIconSvg, brandSprite } from '../scripts/app-icon.mjs';
import { splitFrontmatter, parseFrontmatter, inlineTags, allTags } from '../src/js/frontmatter.js';
import { isTearoffLabel, leftTabbar, hitsRect, tabSeed } from '../src/js/tearoff.js';
import { inBarBand, planDrop } from '../src/js/tabdrag.js';
import { sizeText, hexDump, visibleEntries, crumbsOf, canBrowseArchive } from '../src/js/viewer.js';
import { isSvgName } from '../src/js/svgpreview.js';

const out = [];
const eq = (name, got, want) => out.push({ name, ok: JSON.stringify(got) === JSON.stringify(want), got, want });
const ok = (name, v) => out.push({ name, ok: !!v, got: v, want: true });

/* ---------- 未命名自动编号 ---------- */
eq('第一个未命名', freeUntitledName([], 'md'), '未命名.md');
eq('第二个加序号', freeUntitledName(['未命名.md'], 'md'), '未命名 2.md');
eq('第三个接着排', freeUntitledName(['未命名.md', '未命名 2.md'], 'md'), '未命名 3.md');
eq('中间空出来的先补上', freeUntitledName(['未命名.md', '未命名 3.md'], 'md'), '未命名 2.md');
eq('不挡别的扩展名', freeUntitledName(['未命名.md'], 'txt'), '未命名.txt');
eq('已保存的文件不参与编号', freeUntitledName(['笔记.md'], 'md'), '未命名.md');

/* ---------- 标签拖拽排序 ---------- */
const ids = (l) => l.map((t) => t.id);
const L = [{ id: 1 }, { id: 2 }, { id: 3 }];
eq('拖到最前面', ids(moveById(L, 3, 1, false)), [3, 1, 2]);
// 1 拖到 2 的左半边 = 本来就该在的位置，顺序不变（不是 bug，是落点恰好是原位）
eq('落在自己的原位', ids(moveById(L, 1, 2, false)), [1, 2, 3]);
eq('落在右侧才换位', ids(moveById(L, 1, 2, true)), [2, 1, 3]);
eq('向前插一格', ids(moveById(L, 3, 2, false)), [1, 3, 2]);
eq('拖到最后一个之后', ids(moveById(L, 1, 3, true)), [2, 3, 1]);
eq('原地不动', ids(moveById(L, 2, 2, false)), [1, 2, 3]);
eq('拖到不存在的目标 → 落到末尾', ids(moveById(L, 1, 99, false)), [2, 3, 1]);
eq('源不存在 → 原样返回', moveById(L, 99, 1, false), L);
eq('不改原数组', (moveById(L, 3, 1, false), ids(L)), [1, 2, 3]);

/* ---------- 标题锚点（目录靠它跳转，改规则等于让旧目录里的链接失效） ---------- */
eq('中文标题原样保留', slugify('快速开始'), '快速开始');
eq('空格变连字符', slugify('Quick Start'), 'quick-start');
eq('去掉标点', slugify('Hello, World!'), 'hello-world');
eq('去掉强调标记', slugify('**加粗**的标题'), '加粗的标题');
eq('链接只取文字', slugify('[文档](https://a.com)'), '文档');
eq('同名标题依次编号', headingSlugs(['说明', '说明', '说明']), ['说明', '说明-1', '说明-2']);
eq('全是符号时兜底', slugify('***'), 'section');

/* ---------- 公式保护：_ 和 * 是下标与乘号，不是斜体 ---------- */
ok('公式里的下划线不当斜体', !inline('$x_1 * y$').includes('<em>'));
ok('公式原样留给 KaTeX', inline('$x_1$').includes('$x_1$'));
ok('公式里的 < 转成实体，DOM 文本仍是原文', inline('$a<b$').includes('$a&lt;b$'));
ok('块级公式两端保留', inline('$$\\frac{a}{b}$$').includes('$$\\frac{a}{b}$$'));

/* ---------- ==高亮==：中文紧贴也认，行内代码里的不算 ---------- */
eq('==文字== 变成 mark', inline('==重点=='), '<mark>重点</mark>');
eq('紧贴中文也认', inline('记住==重点==就好'), '记住<mark>重点</mark>就好');
eq('行内代码里的 == 原样', inline('`a == b`'), '<code>a == b</code>');
eq('没成对的不动', inline('a == b'), 'a == b');

/* ---------- 行内码里带反引号：预览 / 导出与编辑视图共用一套定界符规则 ----------
   CommonMark：定界符是任意长度的反引号串，闭合必须等长。只认单反引号的写法
   会把「码里有反引号」的那段从中间切开 —— 编辑视图存下 ``npm `i``，预览里
   只剩 npm。这里是用户报的「再次渲染时被截断」的另一半。 */
eq('双反引号包着的码，内容里的反引号是内容',
  inline('``npm `i``'), '<code>npm `i</code>');
eq('单反引号仍是普通的码', inline('`npm i`'), '<code>npm i</code>');
eq('内容以反引号收尾（定界符更长）', inline('`` a` ``'), '<code>a`</code>');
eq('三段反引号包着的双反引号',
  inline('```a``b```'), '<code>a``b</code>');
eq('没闭合的定界符原样留着', inline('``npm i'), '``npm i');
eq('空码不生成 <code>', inline('``'), '``');
for (const t of ['npm `i`', '`a', 'a`', 'a``b', ' x ', 'npm i']) {
  eq(`序列化与解析对称：${JSON.stringify(t)}`, inline(codeSpanMd(t)), `<code>${t}</code>`);
}

/* 字面反引号紧贴行内码：闭合串会和它粘成更长的串（开串 1、后面这串 2），
   CommonMark 认不成一对 —— 整段就不是码了。序列化端因此要写 `\``。 */
eq('码后面贴一个字面反引号 → 转义写出', inline('`a`\\`'), '<code>a</code>`');
eq('码前面贴一个字面反引号 → 同理', inline('\\``a`'), '`<code>a</code>');
eq('码后面贴两个 → 两个都转义', inline('`a`\\`\\`b'), '<code>a</code>``b');
eq('……切成「码 + 文本」两段',
  JSON.stringify(splitCodeSpans('`a`\\`')), JSON.stringify([{ code: true, text: 'a' }, { code: false, text: '`' }]));
eq('普通文本里的转义反引号读回字面反引号', inline('a\\`b'), 'a`b');
eq('不挨着行内码的两个反引号仍是纯文本', JSON.stringify(splitCodeSpans('a``b')), JSON.stringify([{ code: false, text: 'a``b' }]));

/* ---------- 整篇渲染：标题 id 用 slug、块级公式跨越成 div ---------- */
const html = renderMarkdown('# 快速开始\n\n行内 $x_1$ 结束\n\n$$\na + b\n$$\n');
ok('标题用 slug 当 id', html.includes('id="快速开始"'));
ok('块级公式独占一行渲染', html.includes('<div class="math-block">$$a + b$$</div>'));
ok('行内公式原样留着', html.includes('$x_1$'));
const dupHtml = renderMarkdown('## 说明\n\n## 说明\n');
ok('重复标题各自有 id', dupHtml.includes('id="说明"') && dupHtml.includes('id="说明-1"'));

/* ---------- 提示块（callout）：> [!info] 的预览渲染 ---------- */
const co = renderMarkdown('> [!warning] 注意事项\n> 正文一行\n');
ok('提示块带类型 class', /md-callout md-callout-warning/.test(co));
ok('提示块标题行渲染自定义标题', co.includes('注意事项'));
ok('提示块图标走精灵图', co.includes('#i-triangle-alert'));
ok('提示块正文照常渲染', co.includes('正文一行'));
ok('标记本身不进正文', !co.includes('[!warning]'));
ok('无标题用默认中文标签', renderMarkdown('> [!danger]').includes('危险'));
ok('无正文不产生空标签', !/<p>\s*<\/p>/.test(renderMarkdown('> [!info]')));
ok('GitHub 别名归一（NOTE → info）', /md-callout md-callout-info/.test(renderMarkdown('> [!NOTE] 一点说明')));
ok('别名显示成功标签（tip → success）', renderMarkdown('> [!tip]').includes('成功'));
ok('未知标记保持普通引用', !/md-callout/.test(renderMarkdown('> [!foo] 未知')));
ok('普通引用不受影响', !/md-callout/.test(renderMarkdown('> 普通引用')));
ok('标记行必须顶格在引用内', !/md-callout/.test(renderMarkdown('正文里的 [!info] 标记')));

/* ---------- 大纲提取：纯文本不能把每一行都当标题 ----------
   老实现把 `1.` `2.` `3.` 逐行收进来、且全是同一级，于是随手一份清单的效果是
   「每行都是大纲」；`====` 这类分隔线自己还会变成一条空标题。 */
const ol = (kind, md) => extractOutline(kind, md).map((x) => `${x.level}:${x.text}`);
eq('散文不产生大纲', ol('txt', '今天开会。\n讨论了三个问题。\n明天再议。'), []);
eq('连续编号是列表，不是章节', ol('txt', '1. 买菜\n2. 做饭\n3. 洗碗'), []);
eq('空行分隔的编号算章节', ol('txt', '1. 引言\n\n正文\n\n2. 方法'), ['1:1. 引言', '1:2. 方法']);
eq('多级编号按深度展开', ol('txt', '1. 总论\n1.1 背景\n1.1.1 细节\n2. 方法'), ['1:1. 总论', '2:1.1 背景', '3:1.1.1 细节', '1:2. 方法']);
eq('分隔线取上一行当标题', ol('txt', '第一章\n=====\n正文\n\n第二章\n-----'), ['1:第一章', '1:第二章']);
eq('分隔线自身不当标题', ol('txt', '=====\n-----\n正文'), []);
eq('【】标题保留原文', ol('txt', '【一】概述\n内容'), ['1:【一】概述']);
eq('中文章节三级', ol('txt', '第一章 总论\n第一节 背景\n第一条 目的'), ['1:第一章 总论', '2:第一节 背景', '3:第一条 目的']);
eq('把 txt 当 Markdown 写也认', ol('txt', '# 一\n## 一点一'), ['1:一', '2:一点一']);
eq('csv 不提取大纲', ol('data', 'name,age\nTom,3'), []);
eq('跨级编号压平到不跳级', extractOutline('txt', '1.1.1 深').map((x) => x.level), [1]);

/* ---------- JSON 大纲：按括号真实嵌套层级，不按缩进空格 ----------
   旧实现按「前导空格 / 2 + 1」估层级，还截到 3 层：4 空格缩进全是第 2 层，
   再深一层也照样第 2/3 层，深层 key 在侧栏里全挤在一起。 */
const jo = (json) => extractOutline('json', json).map((x) => `${x.level}:${x.text}`);
eq('JSON 大纲按真实嵌套层级',
  jo('{\n  "a": 1,\n  "b": {\n    "c": 2,\n    "d": {\n      "e": 3\n    }\n  }\n}'),
  ['1:a', '1:b', '2:c', '2:d', '3:e']);
eq('JSON 缩进风格不影响层级', jo('{"a":{"b":{"c":1}}}'), ['1:a', '2:b', '3:c']);
eq('JSON 数组里的对象也占一层', jo('{\n "list": [\n  {"name": "x"}\n ]\n}'), ['1:list', '3:name']);
eq('字符串里的括号不算容器',
  jo('{\n  "a": "{ not a container",\n  "b": {\n    "c": "[ neither"\n  }\n}'),
  ['1:a', '1:b', '2:c']);
eq('超过三层的 key 继续展开', jo('{"a":{"b":{"c":{"d":{"e":1}}}}}'),
  ['1:a', '2:b', '3:c', '4:d', '5:e']);
eq('键与冒号跨行时记键所在行',
  extractOutline('json', '{\n  "a"\n  : 1\n}').map((x) => [x.level, x.text, x.line]), [[1, 'a', 1]]);

/* ---------- 行级差异：大文件不许退化成「假相同」 ----------
   旧实现在 n*m > 4M 时走一条「无公共行」的捷径，把不匹配的行标成 same 且 b=-1：
   两个 2000 行的文件一比较，右栏整页空白、所有新增堆到文末。下面几条盯住它。 */
const bigA = Array.from({ length: 2100 }, (_, i) => `第 ${i} 行的正文内容`);
const bigB = bigA.slice();
for (const i of [10, 210, 777, 1200, 1999]) bigB[i] = `第 ${i} 行改过的正文内容`;
bigB.splice(1500, 0, '插入的第一行', '插入的第二行');
const rowsBig = buildSideBySide(bigA, bigB, { ignoreWS: true }).rows;
const stBig = diffStats(rowsBig);
ok('大文件：没有空文本行（旧实现的 b=-1）', rowsBig.every((r) => r.l && r.r ? r.l.text !== undefined && r.r.text !== undefined : true));
ok('大文件：行号都落在文件范围内', rowsBig.every((r) => (!r.l || (r.l.no >= 1 && r.l.no <= bigA.length))
  && (!r.r || (r.r.no >= 1 && r.r.no <= bigB.length))));
eq('大文件：五处修改成对成行', stBig.chg, 5);
eq('大文件：两行插入各自成行', stBig.add, 2);
eq('大文件：没有多余删除', stBig.del, 0);

/* 大文件 + 纯空白：默认忽略，关掉开关才报 */
const wsA = Array.from({ length: 2050 }, (_, i) => `行 ${i}`);
const wsB = wsA.map((s, i) => ([7, 800, 1600].includes(i) ? '   ' + s : s));
eq('大文件：忽略空白时缩进变化不算差异', diffStats(buildSideBySide(wsA, wsB, { ignoreWS: true }).rows).chg, 0);
eq('大文件：关掉忽略空白后缩进变化报三处', diffStats(buildSideBySide(wsA, wsB, { ignoreWS: false }).rows).chg, 3);

/* 完全无关的两份大文件：宁可整段替换，也不许冒出「相同」 */
const unA = Array.from({ length: 2100 }, (_, i) => `甲 ${i} ${(i * 13) % 997}`);
const unB = Array.from({ length: 2100 }, (_, i) => `乙 ${i} ${(i * 17) % 991}`);
const stUn = diffStats(buildSideBySide(unA, unB, { ignoreWS: true }).rows);
eq('大文件：完全无关时不产生相同行', stUn.same, 0);
eq('大文件：完全无关时整段替换', stUn.chg, 2100);

/* 小文件保持原样：仍然是 del 后接 add */
eq('小文件：修改拆成删除加新增', diffLines(['a', 'b', 'c'], ['a', 'x', 'c']).map((o) => o.type), ['same', 'del', 'add', 'same']);

/* ---------- 差异清单：折行、排序、筛选 ---------- */
/* 三段刻意隔开：b→B 是修改、e f 是纯删除、末尾 x y z 是纯新增 */
const listA = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'];
const listB = ['a', 'B', 'c', 'd', 'g', 'h', 'x', 'y', 'z'];
const built = buildSideBySide(listA, listB, { ignoreWS: true });
const items = blockItems(built.rows, built.blocks);

eq('清单：差异块数量与 blocks 一致', items.length, built.blocks.length);
eq('清单：三块分别是修改 / 仅左 / 仅右', items.map((i) => i.kind), ['chg', 'del', 'add']);
eq('清单：第一处两侧都有行号', [items[0].lFrom, items[0].rFrom], [2, 2]);
eq('清单：整块删除的行号区间', [items[1].lFrom, items[1].lTo], [5, 6]);
eq('清单：整块新增的行号区间', [items[2].rFrom, items[2].rTo], [7, 9]);
ok('清单：块尾不会吞掉后面的相同行', built.rows[items[1].end + 1].kind === 'same');
eq('清单：行数统计含两侧', [items[0].lines, items[1].lines, items[2].lines], [2, 2, 3]);

/* 排序：位置可升可降；类型优先、同类型内按位置升序；行数只作主键 */
eq('排序：位置升序', arrange(items, { sort: 'pos', dir: 1 }).map((i) => i.index), [0, 1, 2]);
eq('排序：位置降序', arrange(items, { sort: 'pos', dir: -1 }).map((i) => i.index), [2, 1, 0]);
eq('排序：类型升序（修改→仅左→仅右）', arrange(items, { sort: 'kind', dir: 1 }).map((i) => i.kind), ['chg', 'del', 'add']);
eq('排序：类型降序', arrange(items, { sort: 'kind', dir: -1 }).map((i) => i.kind), ['add', 'del', 'chg']);
eq('排序：按行数降序，同尺寸仍按位置', arrange(items, { sort: 'size', dir: -1 }).map((i) => i.index), [2, 0, 1]);
eq('筛选：只看仅右', arrange(items, { filter: 'add' }).map((i) => i.kind), ['add']);
eq('筛选：只看仅左', arrange(items, { filter: 'del' }).map((i) => i.kind), ['del']);
ok('排序不改原数组', items.map((i) => i.index).join(',') === '0,1,2');

eq('行号区间：单行', rangeText(5, 5), '5');
eq('行号区间：多行', rangeText(5, 9), '5–9');
eq('行号区间：缺失', rangeText(0, 0), '');

/* 空对比不炸 */
eq('清单：空对比得到空清单', blockItems([], []), []);

/* ---------- 按字典序排序 ---------- */
eq('排序：中文按拼音', sortLines(['张三', '李四', '王五', '赵六']), ['李四', '王五', '张三', '赵六']);
eq('排序：带编号的按数值', sortLines(['a10', 'a9', 'a1']), ['a1', 'a9', 'a10']);
eq('排序：空行沉到末尾', sortLines(['b', '', 'a', '', 'c']), ['a', 'b', 'c', '', '']);
eq('排序：全是空行就原样', sortLines(['', '  ']), ['', '  ']);
eq('排序：同键保持原顺序', sortLines(['b1', 'a', 'b2', 'a']), ['a', 'a', 'b1', 'b2']);
eq('排序：是置换，行数不变', sortLines(['c', 'a', 'b']).length, 3);
eq('排序：不改原数组', (() => { const x = ['b', 'a']; sortLines(x); return x; })(), ['b', 'a']);
eq('排序：默认忽略行首空白', sortLines([' b', 'a']), ['a', ' b']);
eq('排序：关掉忽略空白按原始字符', sortLines([' b', 'a'], { ignoreWS: false }), [' b', 'a']);
eq('排序：空数组不炸', sortLines([]), []);
eq('排序键：去首尾空白', sortKey('  Ab '), 'Ab');
eq('排序键：去空白并转小写', sortKey('  Ab ', { ignoreCase: true }), 'ab');
ok('已经是字典序时 isSorted 为真', isSorted(['a', 'b', 'c']));
ok('乱序时 isSorted 为假', !isSorted(['b', 'a']));

/* ---------- 代码块语言自动识别 ----------
   没标语言的代码块（``` 后面空着）靠它决定怎么上色，底层是 highlight.js 的
   highlightAuto。判据两条：**真代码要认出来**、**不够长就老实不认**
   —— 短片段按关键字打分本来就不可靠，涂错颜色比不上色难查得多。 */
eq('识别：JSON', detectLang('{"a": 1, "b": [2, 3]}'), 'json');
eq('识别：python', detectLang('import os\nimport json\nfrom typing import Any\n\ndef load(path: str) -> dict[str, Any]:\n    if not os.path.exists(path):\n        raise FileNotFoundError(path)\n    with open(path, encoding="utf-8") as f:\n        data = json.load(f)\n    return data\n'), 'py');
eq('识别：js', detectLang('import fs from "node:fs";\n\nconst cache = new Map();\n\nexport function read(key) {\n  if (cache.has(key)) {\n    return cache.get(key);\n  }\n  const value = fs.readFileSync(key, "utf8");\n  cache.set(key, value);\n  return value;\n}\n'), 'js');
eq('识别：go', detectLang('package main\n\nimport (\n\t"fmt"\n\t"os"\n)\n\nfunc main() {\n\tf, err := os.Open("a.txt")\n\tif err != nil {\n\t\tfmt.Println(err)\n\t\treturn\n\t}\n\tdefer f.Close()\n\tfmt.Println(f.Name())\n}\n'), 'go');
eq('识别：rust', detectLang('use std::collections::HashMap;\n\npub fn count(m: &HashMap<String, u32>) -> u32 {\n    let mut n = 0;\n    for v in m.values() {\n        n += v;\n    }\n    n\n}\n'), 'rs');
eq('识别：html', detectLang('<!doctype html>\n<html>\n  <body>\n    <div class="a">hi</div>\n    <p>text</p>\n  </body>\n</html>'), 'html');
eq('识别：shell 脚本', detectLang('set -e\nfor f in *.txt; do\n  echo "processing $f"\n  grep -v "^#" "$f" >> out.txt\ndone\necho done'), 'sh');
eq('识别：cpp 不会被 c 抢走', detectLang('#include <iostream>\n#include <vector>\n\nint main() {\n    std::vector<int> v{1, 2, 3};\n    for (auto x : v) std::cout << x;\n    return 0;\n}'), 'cpp');
eq('识别：短片段宁可不认（打分不可靠）', detectLang('interface Foo {\n  a: string;\n}'), '');
eq('识别：散文保持原样', detectLang('这是一段普通的中文说明，没有任何代码。'), '');
eq('识别：空白串不猜', detectLang('   \n  '), '');
eq('识别：坏的 JSON 不硬认成 json', detectLang('{ 这不是 json'), '');

/* ---------- 语言注册表是唯一真源 ---------- */
eq('语言表：jsonl 有名字', normalizeLang('jsonl'), 'jsonl');
eq('语言表：按扩展名认', langForFile('a.kt'), 'kt');
eq('语言表：无扩展名按整名认', langForFile('Dockerfile'), 'docker');
eq('语言表：认不出返回空', langForFile('a.zzz'), '');
ok('语言表：新建类型够多', newDocTypes().length >= 24);

/* ---------- boot 顺序：外面推进来的文件，监听必须比恢复流程先挂 ----------
   恢复草稿是个模态框（「是否恢复」），用户不点，boot 就停在 await 上。
   `open-files` 要是注册在这之后，这段时间从第二个实例 / 工具窗推进来的路径
   就被丢掉，界面表现成「点了没反应」—— 而且只在真攒着未保存内容的那次出现，
   手工测根本碰不到。这条守的就是那个顺序，改回去就红。 */
{
  const APP = fs.readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8');
  const at = (needle) => {
    const i = APP.indexOf(needle);
    return i < 0 ? Infinity : i;
  };
  const iListen = at("listen('open-files'");
  const iRestore = at('await restoreDrafts()');
  ok('open-files 的监听注册在恢复草稿之前', iListen < iRestore, { iListen, iRestore });
  ok('启动期收到的文件先排队，不直接开',
    at('earlyOpen.push') < iRestore && APP.includes('for (const p of earlyOpen) openPath(p)'));
}

/* ---------- 大纲空态：只有 updateOutline 有权写，重铺不许清 ----------
   `replaceChildren()` 曾经写在 renderOutlineWindow 的空分支里。切到一个没有结构的
   文件时，列表内容变短、scrollTop 从 498 被夹回 0，浏览器补一个 scroll，那个 rAF
   里的重铺把刚写好的「未发现章节标记」当场抹掉 —— 面板剩一块空白。真机探针只能
   靠「切换后恰好有 scroll」撞上它，所以这里再钉一条源码级的不变量。 */
{
  const APP = fs.readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8');
  const at = APP.indexOf('function renderOutlineWindow(force)');
  const emptyBranch = at < 0 ? '' : APP.slice(at, APP.indexOf('if (!outlineViewH)', at))
    .replace(/\/\*[\s\S]*?\*\//g, '');   // 注释里提到了旧写法，判据只看真代码
  ok('大纲空态不会被重铺清掉', at >= 0 && emptyBranch.length > 0 && !emptyBranch.includes('replaceChildren'),
    { at, branchLen: emptyBranch.length, hasReplaceChildren: emptyBranch.includes('replaceChildren') });
}

/* ---------- 图标 sprite：重新生成不许把还在用的图标弄丢 ----------
   sprite 整段由 scripts/build-icons.mjs 按 vendor 目录重写。曾经 undo/redo 两个
   symbol 只存在于手改过的 index.html 里，加一个新图标重新生成后它们凭空消失，
   工具栏两颗按钮变成空白 —— 截图里几乎看不出来。这里双向钉死：引用必须有 symbol，
   vendored 原文必须都进 sprite（唯一例外是项目自己画的品牌标 i-brand）。 */
{
  const HTML = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  const iconDir = new URL('../src/vendor/icons/lucide/', import.meta.url);
  const vendored = fs.readdirSync(iconDir).filter((f) => f.endsWith('.svg'))
    .map((f) => 'i-' + f.slice(0, -4));
  const defined = [...HTML.matchAll(/<symbol id="(i-[\w-]+)"/g)].map((m) => m[1]);
  const used = [...new Set([
    ...[...HTML.matchAll(/href="#(i-[\w-]+)"/g)].map((m) => m[1]),
    ...fs.readdirSync(new URL('../src/js/', import.meta.url))
      .filter((f) => f.endsWith('.js'))
      .flatMap((f) => [...fs.readFileSync(new URL('../src/js/' + f, import.meta.url), 'utf8')
        .matchAll(/["'`]#?(i-[a-z][\w-]*)["'`]/g)].map((m) => m[1])),
  ])];
  const missing = used.filter((id) => !defined.includes(id));
  const notVendored = defined.filter((id) => id !== 'i-brand' && !vendored.includes(id));
  const notBuilt = vendored.filter((id) => !defined.includes(id));
  ok('引用的图标都在 sprite 里', missing.length === 0, missing);
  ok('sprite 里除品牌标外每个图标都有 vendored 原文', notVendored.length === 0, notVendored);
  ok('每个 vendored 图标都进了 sprite', notBuilt.length === 0, notBuilt);
}

/* ---------- 编辑区三条视图约定（源码级不变量） ----------
   色值、装饰、语言分流这些，运行时断言容易被主题 / 窗口尺寸 / API 可用性
   影响；这里把「以后别改回去」的约束钉在源码上。 */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  const theme = read('src/js/editor/theme.js');
  const css = read('src/styles.css');
  const entry = read('src/js/editor/cm6-entry.js');
  const plain = read('src/js/editor/plain-editor.js');
  const app = read('src/js/app.js');
  const selmatch = read('src/js/selmatch.js');

  const activeLine = (theme.match(/'\.cm-activeLine'\s*:\s*\{[^}]*\}/) || [''])[0];
  ok('当前行不再用强调色染底',
    activeLine.includes('--active-line-bg') && !activeLine.includes('--accent'), activeLine);
  ok('选中相同文本：CM6 与所见即所得共用一个选中态令牌（带 & 前缀盖过官方两级类）',
    theme.includes("'& .cm-selectionMatch'") && theme.includes('--sel-match-bg')
      && css.includes('::highlight(sn-same)') && css.includes('--sel-match-bg'));
  ok('CM6 选区底色按默认主题的完整深度覆盖（五级类；写浅了官方淡紫 #d7d4f0 会漏出）',
    theme.includes('&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground')
      && theme.includes('& > .cm-scroller > .cm-selectionLayer .cm-selectionBackground')
      && theme.includes('& .cm-content ::selection'));
  /* 选区配色：浅色跟大纲选中项同一层浅橙，深色不刷半透明白。
     WYSIWYG / 预览此前没有 ::selection 规则，交给系统高亮色（深下白、浅下蓝）。 */
  const lightCss = css.slice(css.indexOf('body[data-theme="light"]'), css.indexOf('body[data-theme="dark"]'));
  ok('浅色选区直接用 --accent-soft（和大纲选中项同色）',
    /--sel-bg:\s*var\(--accent-soft\)/.test(lightCss)
      && /\.outline-item\.active\s*\{[^}]*--accent-soft/.test(css));
  ok('两套主题的相同文本高亮都不再拿 --fg 刷半透明白',
    (css.match(/--sel-match-bg:/g) || []).length === 2
      && !/--sel-match-bg:\s*color-mix\(in srgb, var\(--fg\)/.test(css));
  /* 全局 ::selection：三个窗口都载入 styles.css，一条裸规则全覆盖
     （用户 2026-11-13 要求所有选区统一，含对比窗口与输入框，不再有系统高亮色）。 */
  ok('全局 ::selection 统一所有选区（含对比窗口），不再交给系统高亮色',
    /^::selection\s*\{[^}]*--sel-bg/m.test(css)
      && !css.includes('#wysiwyg ::selection') && !css.includes('#preview ::selection'));
  /* 大纲窗口化：换文档必须归零滚动位置与游标，窗口区间按 n 收口。 */
  ok('换标签时大纲滚动位置、窗口游标与签名一起归零',
    app.includes('outlineTabId !== t.id') && app.includes('el.outlineList.scrollTop = 0')
      && app.includes('outlineStart = outlineEnd = 0') && app.includes("outlineSig = ''"));
  ok('窗口区间按条目数收口，end 不会落到 start 前面',
    app.includes('const maxTop = Math.max(0, n * OUTLINE_ROW - h)')
      && app.includes('list.scrollTop > maxTop')
      && app.includes('Math.max(start, Math.ceil'));
  /* 缓存的可视高度必须跟着盒子走：开 / 关终端、拖终端上边缘都只改侧栏高度，
     window.resize 一次都不发。缓存不失效时铺出来的那一段短于真实视口 ——
     底部空白，往下滚也补不上（每次滚动仍按旧高度重算）。 */
  ok('大纲视口高度跟着侧栏盒子走（不止窗口 resize）',
    app.includes('new ResizeObserver')
      && app.includes('outlineRO.observe(el.outlineList)')
      && app.includes('Math.abs(h - outlineViewH) < 2'));
  ok('明暗两套主题都定义了当前行底与匹配底',
    (css.match(/--active-line-bg:/g) || []).length === 2
      && (css.match(/--sel-match-bg:/g) || []).length === 2);
  ok('编辑模式接了选区匹配扩展，但不引查找面板快捷键',
    entry.includes('highlightSelectionMatches') && !entry.includes('searchKeymap')
      && plain.includes('minSelectionLength: 1') && plain.includes('maxMatches: 300'));
  ok('非 md 的视图高亮是 CM6 装饰、随文档映射，不写内容',
    plain.includes('viewMarksField') && plain.includes('deco.map(tr.changes)')
      && theme.includes('cm-view-mark'));
  ok('高亮按文件类型分流：非 md 走视图，md 仍写 ==',
    app.includes("detectKind(t.name) !== 'md'") && app.includes('plain.toggleViewMark')
      && app.includes('t.viewMarks = plain.viewMarks')
      && app.includes("'==' + sel + '=='") && app.includes('wys.toggleMark()'));
  ok('相同文本高亮有总量上限且绝不改 DOM',
    selmatch.includes('MAX_TEXT') && selmatch.includes('MAX_HITS')
      && !/insertNode|appendChild|innerHTML|replaceChildren/.test(selmatch));
  ok('大小写折叠变长时 hay 与 key 一起退回原文，偏移不会错位',
    selmatch.includes('lowAll.length === all.length')
      && selmatch.includes('lowKey.length === needle.length')
      && selmatch.includes('const fold =') && selmatch.includes('hay.indexOf(key, at)'));
  ok('Sticky Line 按语法折叠区间找括号，不自己数缩进',
    entry.includes('foldable') && plain.includes('class StickyLine')
      && plain.includes('foldable(st, line.from, line.to)'));
  ok('Sticky 纯滚动触发（IDEA 式），不靠点击激活、无 target 状态机',
    !plain.includes('addEventListener(\'pointerdown\'')
    && !plain.includes('this.target =')
    && plain.includes("addEventListener('scroll', this.onScroll")
    && plain.includes('const chain = []'));
  ok('Sticky 收整条祖先链，起始行滚出视野才钉，短块不钉',
    plain.includes('chain.push(r)')
    && plain.includes('startBlock.bottom < docY')
    && plain.includes('chain.sort((a, b) => a.from - b.from)')
    && !plain.includes('STICKY_TAIL_LINES')
    && plain.includes('lines >= STICKY_MIN_LINES'));
  ok('Sticky 行可点击跳转（IDEA 的 click to navigate）',
    plain.includes('jumpTo(e)')
    && plain.includes('closest(\'[data-sn-pos]\')')
    && plain.includes('EditorView.scrollIntoView(pos, { y: \'start\' })')
    && css.includes('cursor: pointer'));
  ok('Sticky 悬浮感：淡影 + 底边描边 + 纸面实底（通栏，不再做浮窗圆角）',
    css.includes('box-shadow: var(--shadow-float)')
    && css.includes('border-bottom: var(--bw) solid var(--line-strong)')
    && css.includes('background: var(--bg-panel)'));
  ok('换文档重算 Sticky（祖先链偏移已失效）',
    plain.includes('this.sticky.schedule();')
    && plain.includes('祖先链偏移已全部失效'));
  ok('Sticky Line 悬浮条涵盖行号栏并显示真实行号',
    css.includes('.sn-sticky-nums') && css.includes('--sn-sticky-gutter-w')
      && plain.includes('num.textContent = String(lineNo)')
      && plain.includes('--sn-sticky-gutter-w'));
  ok('Sticky 用面板让位而不是补偿 scrollTop（补偿 = 便签压住第一行）',
    plain.includes('this.host.insertBefore(this.el, this.host.firstChild)')
      && !plain.includes('sc.scrollTop += h')
      && !plain.includes('scrollDOM.scrollTop -= this.height'));
  ok('Sticky 判据用实时 padding 解耦悬浮条状态，不掺 this.height / documentTop',
    plain.includes('getComputedStyle(view.contentDOM).paddingTop')
      && plain.includes('sc.scrollTop - pad + 1')
      && !plain.includes('this.height + 1 - view.documentTop'));
  ok('折叠标记是自绘圆角 chevron，不再是尖角字形',
    plain.includes('foldMarkerDOM') && plain.includes("stroke-linecap', 'round'")
      && plain.includes("stroke-linejoin', 'round'") && !entry.includes('openText'));
}

/* ---------- 语法错误时的兜底排版：只增删空白，一个字符都不能丢 ---------- */
{
  const strip = (s) => String(s).replace(/[ \t\r\n]/g, '');
  const samples = [
    ['残缺 JSON', '{ "a":1,'],
    ['缺右括号', '{"a":1,"b":[2,3'],
    ['JS 截断', 'function f( { return 1'],
    ['TS 残缺', 'const a: = 1'],
    ['中文键值', '{ "名字":"张三", "列表":[1,2'],
    ['字符串里有括号', 'const s = "a{b}c [d]"; const o = {x:1'],
    ['字符串里有连续空格', 'const s = "a   b  "; const o = {x:1'],
    ['转义引号', 'const s = "he said \\"hi\\" {"; const o = {x:1'],
    ['行注释', 'const a = 1; // 这里有 { 括号\n const o = {x:1'],
    ['块注释', '/* 注释 { [ ] */ const o = {x:1'],
    ['模板串跨行', 'const s = `第一行\n  第二行 {x}`; const o = {a:1'],
    ['URL 里的双斜线', 'const u = "http://a.com/b?c=1"; const o = {x:1'],
    ['全角空格是内容', 'const s = "中文　全角"; const o = {x:1'],
    ['CRLF', '{\r\n "a":1,\r\n "b":2'],
    ['代理对 emoji', 'const s = "😀 {x}"; const o = {a:1'],
    ['多余空行', 'const a = 1;\n\n\n\nconst b = 2;'],
    ['函数参数不拆行', 'function f(a, b, c) { return a + b; }'],
  ];
  for (const [name, src] of samples) {
    ok(`兜底排版保住全部非空白字符：${name}`, strip(formatLoose(src)) === strip(src));
  }

  eq('残缺 JSON 按括号深度缩进', formatLoose('{ "a":1,'), '{\n  "a":1,\n');
  eq('未闭合数组逐项换行', formatLoose('{"b":[2,3'), '{\n  "b":[\n    2,\n    3\n');
  eq('CRLF 不冒空行', formatLoose('{\r\n "a":1,\r\n "b":2'), '{\n  "a":1,\n  "b":2\n');
  eq('右括号前不冒空行', formatLoose('f(a, b) { return a; }'), 'f(a, b) {\n  return a;\n}\n');
  ok('字符串内部空格一字不动', formatLoose('const s = "a   b  ";').includes('"a   b  "'));
  ok('模板串内部换行与缩进原样', formatLoose('const s = `第一行\n  第二行`;').includes('`第一行\n  第二行`'));
  ok('字符串里的括号不参与深度计数',
    formatLoose('const s = "a{b}c"; const o = {x:1').startsWith('const s = "a{b}c";\nconst o = {'));
  ok('注释里的括号不参与深度计数',
    formatLoose('const a = 1; // {\nconst o = {x:1').startsWith('const a = 1;\n// {\nconst o = {'));
  ok('行注释之后的代码行仍按深度缩进',
    formatLoose(['{', '// c', '"a":1', '}'].join(String.fromCharCode(10)))
      .includes(String.fromCharCode(10) + '  "a":1'));
  eq('超大文本不排版、原样返回', formatLoose('a'.repeat(300001)), 'a'.repeat(300001));
  eq('空输入原样返回', formatLoose(''), '');
  ok('兜底排版器带硬校验与长度上限',
    /stripWs\(out\) === stripWs\(src\) \? out : src/.test(fs.readFileSync('src/js/format-loose.js', 'utf8'))
      && /MAX_LEN/.test(fs.readFileSync('src/js/format-loose.js', 'utf8')));
}

/* ---------- 一键格式化：严格 → 宽松 → 只重排空白（真实调用整条链） ---------- */
{
  const NL = String.fromCharCode(10);
  const strip = (s) => String(s).replace(/[ \t\r\n]/g, '');

  const strictJson = await formatByKind('json', '{"a":1,"b":[2,3]}', 'a.json');
  eq('标准 JSON 走严格 parser', strictJson.loose, false);
  eq('标准 JSON 重排成两空格缩进', strictJson.text,
    ['{', '  "a": 1,', '  "b": [', '    2,', '    3', '  ]', '}', ''].join(NL));
  eq('标准 JSON 不带提示', strictJson.notes, []);

  const commentJson = await formatByKind('json', ['{ "a":1, // hi', ' "b":2 }'].join(NL), 'a.json');
  eq('带注释的 JSON 由宽松 parser 接住', commentJson.loose, true);
  ok('宽松路径保留了注释', commentJson.text.includes('// hi'));
  ok('宽松路径在提示里说明', commentJson.notes.includes('已按宽松规则'));

  const oddJson = await formatByKind('json', "{a:1, b:'x',}", 'a.json');
  eq('单引号 / 尾逗号 / 无引号键仍走严格 parser', oddJson.loose, false);
  ok('非标准写法被规范化成合法 JSON', oddJson.text.includes('"a": 1') && oddJson.text.includes('"b": "x"'));

  const brokenJson = await formatByKind('json', '{ "a":1,', 'a.json');
  eq('残缺 JSON 落到空白兜底', brokenJson.forced, true);
  eq('残缺 JSON 仍按深度缩进了', brokenJson.text, ['{', '  "a":1,', ''].join(NL));
  ok('残缺 JSON 一个非空白字符都没丢', strip(brokenJson.text) === strip('{ "a":1,'));
  ok('语法错误行列仍带回来给用户看', brokenJson.error && brokenJson.error.line > 0 && brokenJson.error.col > 0);
  ok('兜底路径不再抛错、不再弹框', !brokenJson.error.message.includes('保持原样'));

  const jsBroken = await formatByKind('code', 'function f( { return 1', 'a.js');
  eq('截断的 JS 也强行排版', jsBroken.forced, true);
  ok('截断的 JS 非空白字符不变', strip(jsBroken.text) === strip('function f( { return 1'));

  /* CSS 类文件以前写的是插件名而不是 parser 名，格式化一直弹「无法格式化」 */
  for (const [file, src, want] of [
    ['a.css', 'a{color:red}', 'a {' + NL + '  color: red;' + NL + '}' + NL],
    ['a.scss', '$c:red;a{color:$c}', '$c: red;' + NL + 'a {' + NL + '  color: $c;' + NL + '}' + NL],
    ['a.less', '@c:red;a{color:@c}', '@c: red;' + NL + 'a {' + NL + '  color: @c;' + NL + '}' + NL],
  ]) {
    const r = await formatByKind('code', src, file);
    eq(`${file} 用真正的 parser 名格式化`, r.text, want);
    eq(`${file} 不再落进兜底`, r.forced, false);
  }

  const yamlBad = await formatByKind('code', ['a:', '    b: 1', ' c: 2'].join(NL), 'a.yaml');
  eq('缩进敏感的 YAML 也走兜底（不拒绝）', yamlBad.forced, true);
  ok('YAML 兜底不重排缩进（缩进就是语义）',
    yamlBad.text.split(NL).some((l) => l.startsWith('    b: 1'))
      && yamlBad.text.split(NL).some((l) => l.startsWith(' c: 2')));

  const py = await formatByKind('code', ['def f():   ', '    return 1   '].join(NL), 'a.py');
  eq('没有格式化器的语言仍是保守清理', py.forced, undefined);
  eq('Python 缩进一字不动', py.text, ['def f():', '    return 1', ''].join(NL));

  const md = await formatByKind('md', ['# 标题', '正文一行', ''].join(NL), 'a.md');
  eq('Markdown 走严格 parser', md.loose, false);
  ok('Markdown 标题后补空行', md.text.includes('# 标题' + NL + NL + '正文一行'));

  /* 源码级不变量：防止以后又把插件名当 parser 名、或把「语法错误」改回弹框 */
  const langs = fs.readFileSync('src/js/langs.js', 'utf8');
  const entry = fs.readFileSync('src/js/vendor-entry/prettier.js', 'utf8');
  const fmt = fs.readFileSync('src/js/format.js', 'utf8');
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  ok('语言表不再写 postcss 这个不存在的 parser',
    !/fmt: 'postcss'/.test(langs) && /fmt: 'css'/.test(langs)
      && /fmt: 'scss'/.test(langs) && /fmt: 'less'/.test(langs));
  ok('预打包入口登记了全部严格 / 宽松 parser',
    /\bcss: \[postcss\]/.test(entry) && /\bless: \[postcss\]/.test(entry)
      && /\bscss: \[postcss\]/.test(entry) && /jsonc:/.test(entry)
      && /json5:/.test(entry) && /'babel-ts':/.test(entry));
  ok('三级回退链与缩进敏感白名单都在',
    fmt.includes('LOOSE_CHAIN') && fmt.includes('INDENT_SENSITIVE') && fmt.includes('formatLoose('));
  ok('app.js 不再拿语法错误弹框拦人',
    !app.includes('文件中存在语法错误') && app.includes('r.forced')
      && app.includes('r.error && r.error.line'));
}

/* ---------- 文件树 / 标签右键两条新命令（源码级不变量） ----------
   这两处都曾经「能跑但不对」：标签右键的复制路径在 WebView2 里抛
   NotAllowedError 却照样报成功；批量关闭直接 removeTab，静默丢未保存内容。 */
{
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  const tree = fs.readFileSync('src/js/filetree.js', 'utf8');
  const clip = fs.readFileSync('src/js/clipboard.js', 'utf8');
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const badWrite = /\bnavigator\.clipboard\.writeText\s*\(/;

  ok('写剪贴板只有一份实现，走 WebView2 里确定能用的 execCommand',
    clip.includes("document.execCommand('copy')") && !badWrite.test(clip)
      && !/function writeClipboard\(/.test(wys) && wys.includes("from './clipboard.js'")
      && app.includes("from './clipboard.js'") && tree.includes("from './clipboard.js'"));
  ok('两个右键菜单都不再直接调 clipboard.writeText',
    !badWrite.test(app) && !badWrite.test(tree));
  ok('复制失败说失败，不无条件报「已复制」',
    app.includes("toast(writeClipboard(p) ? tt('路径已复制') : tt('无法复制路径'))")
      && tree.includes("writeClipboard(path) ? tt('路径已复制') : tt('无法复制路径')"));
  ok('文件树行右键有复制路径，且紧挨在「在资源管理器中显示」之前',
    tree.includes("label: tt('复制文件路径')") && tree.includes('this._copyPath(entry.path)')
      && tree.indexOf("label: tt('复制文件路径')") < tree.indexOf("label: tt('在资源管理器中显示')"));

  ok('标签右键四个关闭方向齐全，没有目标的项置灰',
    ["tt('关闭')", "tt('关闭其他')", "tt('关闭左侧')", "tt('关闭右侧')"].every((s) => app.includes(s))
      && app.includes('disabled: t.ding')
      && app.includes('disabled: !tabs.some((x) => x.id !== t.id && closableByBatch(x))')
      && app.includes('disabled: !tabs.slice(0, idx).some(closableByBatch)')
      && app.includes('disabled: !tabs.slice(idx + 1).some(closableByBatch)'));
  ok('三个批量关闭统一走 closeMany 守卫，不再直接 removeTab 丢数据',
    ['closeOthers', 'closeLeft', 'closeRight'].every((n) => app.includes(`function ${n}(id)`))
      && app.includes('async function closeMany(')
      && app.includes('tabs.filter((t) => set.has(t.id) && isDirty(t))')
      && app.includes('await saveAllQuiet(dirty)') && app.includes('dirty.filter(isDirty).map(')
      && !/function closeRight\(id\)[\s\S]{0,240}removeTab/.test(app));
  ok('速记先 flush，无路径的脏标签持久化进草稿（不被下一轮 saveDraft 覆盖）',
    app.includes('set.has(t.id) && t.quickNote') && app.includes("LS.set('draftStash'")
      && app.includes("...LS.get('draftStash', [])") && app.includes("LS.del('draftStash')")
      && app.includes('activate(keepId)'));
}

/* ---------- 出块提示线与 Ctrl+Enter 强制插入（源码级不变量） ----------
   出块本身零文档改动是对的，但状态一直是隐形的：光标还在原位、或落进下一块，
   界面上没有任何东西说「按回车会在这儿开一行」。这里钉住三件事：状态只有
   一个写入口、提示线与状态同生共死、Ctrl+Enter 只在块末尾生效。 */
{
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const dictSrc = fs.readFileSync('src/js/i18n-dict-src.js', 'utf8');
  const dict = fs.readFileSync('src/js/i18n-dict.js', 'utf8');

  ok('gapAfter 只剩构造与 setGapAfter 两处赋值，禁止再散落清状态',
    (wys.match(/this\.gapAfter\s*=/g) || []).length === 2
      && !wys.includes('this.gapAfter = { block }')
      && wys.includes('setGapAfter(block) {') && wys.includes('clearGapAfter() { this.setGapAfter(null); }'));
  ok('所有清零点都走 clearGapAfter，提示线跟着一起收',
    (wys.match(/this\.clearGapAfter\(\)/g) || []).length >= 9
      && wys.includes('render(md, restore) {\n    this.clearGapAfter();')
      && wys.includes("root.addEventListener('blur'")
      && wys.includes("this.clearGapAfter();      // 鼠标重新摆了光标"));
  ok('常驻提示线与 hover 插入线是两个元素，鼠标移动擦不掉它',
    wys.includes("this.insertLine.className = 'w-insert-line'")
      && wys.includes("this.gapHint.className = 'w-gap-hint'")
      && wys.includes("hintLine.className = 'w-gap-hint-line'")
      && wys.includes("hintLabel.className = 'w-gap-hint-label'")
      && css.includes('.w-gap-hint-line') && css.includes('.w-gap-hint-label')
      && css.includes('pointer-events: none'));
  ok('窄栏时文字标签不会把插入线挤没（线弹性占满 + 容器撑到标签宽 + 24）',
    css.includes('flex: 1 1 auto') && css.includes('min-width: 16px')
      && wys.includes('Math.max(r.width, labelW + 24)')
      && wys.includes("hint.style.display = 'flex'"));
  ok('提示线钉在出块那一块底边，块被重铺掉就隐藏，滚动时跟着走',
    wys.includes('syncGapHint() {') && wys.includes('block.isConnected')
      && wys.includes('block.parentElement !== this.root')
      && wys.includes("hint.style.top = (r.bottom - h.top) + 'px'")
      && wys.includes("this._onVirtualScroll(); this.syncGapHint();")
      && wys.includes("tt('按 Enter 在此插入一行')"));
  ok('Ctrl+Enter 只在带边界块的最后一个可编辑位置生效',
    wys.includes("if (k === 'enter')") && wys.includes('this.insertLineBelow();')
      && wys.includes('insertLineBelow() {')
      && wys.includes('!this.endsBounded(block) || !this.isCaretAtEnd(block)')
      && wys.includes('!this.atTableExit(info)')
      && wys.includes('forceGapAfter(block) {')
      && !/insertLineBelow\(\)[\s\S]{0,400}insertEmptyAfter\(block\)[\s\S]{0,200}this\.endsBounded/.test(wys));
  ok('强制插入复用已有空行，不连开两行；不依赖 gapAfter 状态',
    wys.includes('this.isEmptyBlock(next)') && wys.includes('this.placeCaretStart(next);\n      return true;')
      && wys.includes('this.clearGapAfter();\n    this.placeCaretStart(p);\n    this.flush();'));
  ok('块手柄「+」面板有插入空行，且不走 slash 面板的空块复用',
    app.includes("id: 'blank', label: tt('插入空行')")
      && app.includes("if (id === 'blank')") && app.includes('wys.insertEmptyAfter(block)')
      && app.includes('wys.focusBlock(nb)') && app.includes('wys.flush()'));
  ok('两个新词条都进了源字典与 8 语产物',
    ["'插入空行'", "'按 Enter 在此插入一行'"].every((k) => dictSrc.includes(k) && dict.includes(k)));
}

/* ---------- 行内码末尾的 →（源码级不变量 106） ----------
   `<code>` 顶到块尾时后面没有文本节点，浏览器就没有「再往右一格」的落点：
   → 成死键，接着打字继续写进码里（用户报的「走不出行内代码」）。三条一起钉：
   ① 判据排在 handleArrow 的单元格分支**之前**（晚一步就一路走到 tableExit，
   把人送出整张表）；② 只认 code，代码块/公式块正文排除；③ 落地只用零宽空格
   垫脚，方向键不许改文档。 */
{
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const at = wys.indexOf('  handleArrow(e, block, cell) {');
  const callAt = wys.indexOf('this.exitInlineCodeTail(e)', at);
  const cellAt = wys.indexOf('if (cell) {', at);
  const body = wys.slice(wys.indexOf('  exitInlineCodeTail(e) {'),
    wys.indexOf('  /**\n   * 带边界的块的方向键出口'));

  ok('行内码的 → 出口排在 handleArrow 的单元格分支之前',
    at > 0 && callAt > at && cellAt > callAt && body.length > 0);
  ok('只认行内码：代码块 / 公式块正文用 .w-code / .w-tex 排除在外',
    body.includes("from.closest('code')") && body.includes("code.closest('.w-code, .w-tex')")
      && !body.includes("closest('strong')"));
  ok('判据：光标在码末尾 + 码之后没有**可写内容**（逐层往上到正文宿主）',
    body.includes("rest.toString().replace(/\\u200b/g, '') !== ''")
      && body.includes('hasWritableAfter(tail)')
      && body.includes("code.closest('td, th') || textEl(block)"));
  ok('不可见残留不算内容：尾随空格 / 块尾 <br> / 零宽垫片',
    wys.includes("if (n.nodeType === 1 && n.tagName === 'BR') continue;")
      && wys.includes('if (hasVisibleText(n.nodeValue)) return true;'));
  ok('落地用零宽空格垫片，不拿尾随空格当锚点（Chromium 会把插入点规范回码内）',
    body.includes('document.createTextNode(ZWSP)') && body.includes('placeCaret(land, land.nodeValue.length)')
      && body.includes('n.nodeValue === ZWSP')
      && !body.includes('this.flush(') && !body.includes('insertEmptyAfter'));
  ok('modifier 组合与扩选区一律不接管',
    body.includes('e.shiftKey || e.ctrlKey || e.metaKey || e.altKey'));
}

/* ---------- 行内码的开关（源码级不变量 107） ----------
   选中一行已经带码的文字再点「行内代码」，旧实现看 commonAncestor 是不是
   code：拖选时起点常停在前一个文本节点上，判断为「不在码里」→ 再包一层，
   变成 <code><code>…，序列化成双反引号，再打开满屏反引号。
   现在的切法是「取出来 → 剥壳 → 决定重包还是取消」，并且端点落在码里时
   先把边界抬到码外（否则 Range.insertNode 会把新元素插进 <code> 里面）。 */
{
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const at = wys.indexOf('  toggleInline(kind) {');
  const body = wys.slice(at, wys.indexOf('  /** 高亮：<mark>'));

  ok('行内码开关：先剥 code 外壳再决定重包 / 取消',
    at > 0 && body.length > 0 && body.includes('extractContents()')
      && body.includes("frag.querySelectorAll('code')")
      && body.includes('textOutsideCodes(frag)'));
  ok('不用 commonAncestorContainer 判「已在码里」（拖选起点会在码外）',
    !body.includes('commonAncestorContainer.nodeType'));
  ok('选区端点落在码里时先把边界抬到码外',
    body.includes('range.setStart(ls.node, ls.offset)') && body.includes('range.setEnd(le.node, le.offset)'));
  ok('空码不进文件（只剩零宽垫片的 <code> 输出空串）',
    wys.includes("n.textContent.replace(/\\u200b/g, '')"));
}

/* ---------- 行内码里的反引号（源码级不变量 109）
   定界符必须跟着内容加长（CommonMark：闭合串长度与开启串相同），解析端也要
   按同一套规则扫。两头只要有一头偷懒，用户就会看到「在行内码里打一个反引号，
   存盘再打开少了一截」。预览 / 导出与编辑视图必须共用一份实现。 */
{
  const md = fs.readFileSync('src/js/markdown.js', 'utf8');
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const inlineAt = md.indexOf('export function inline(');
  const inlineBody = md.slice(inlineAt, md.indexOf('/** 行内元素渲染', inlineAt + 10));

  ok('预览的行内码也按等长定界符扫，不再只认单反引号',
    md.includes('export function splitCodeSpans(')
      && inlineBody.includes('splitCodeSpans(text)')
      && !inlineBody.includes('/`([^`]+)`/'));
  ok('序列化按内容里最长的反引号串加长定界符',
    md.includes('export function codeSpanMd(') && md.includes("'`'.repeat(max + 1)"));
  ok('首尾是反引号 / 空白时垫一个空格（解析端会剥掉）',
    md.includes("(/^ .* $/.test(t) && t.trim())"));
  ok('编辑视图复用同一份切分与序列化，不各写一套',
    wys.includes('splitCodeSpans(String(src))') && wys.includes('codeSpanMd(t)')
      && !wys.includes('function extractCodeSpans'));
  ok('空码不进文件：只剩垫片的 <code> 不输出',
    wys.includes("n.textContent.replace(/\\u200b/g, '')") && wys.includes('if (t) { s += codeSpanMd(t); afterCode = true; }'));

  /* 字面反引号贴着行内码：闭合串会和它粘成更长的串，整段就不再是码（实测丢过
     样式）。序列化端转义成 `\``，解析端读回字面反引号 —— 两头缺一不可。 */
  ok('字面反引号贴着行内码时转义写出',
    wys.includes('function escTicks(') && wys.includes('escTicks(t, afterCode, nextCode)')
      && wys.includes('function codeFollows('));
  ok('解析端把 `\\`` 读成字面反引号、不当定界符',
    md.includes('const escaped = (j) =>') && md.includes('tickFrom(')
      && md.includes("replace(/\\\\`/g, '`')"));
  ok('相邻两条行内码并成一条（Markdown 表达不了两条紧挨的）',
    wys.includes("prev.nodeName === 'CODE'") && wys.includes("'STRIKE', 'CODE'"));

  /* 跨光标闭合：先把收尾符打在段末、再回头补开头那个，光标前只有一个开启符，
     闭合符还在光标后面。放行条件必须苛刻，否则会把后面一大截吞成码。 */
  const at = wys.indexOf('  applyInlineRule() {');
  const ruleBody = wys.slice(at, wys.indexOf('  placeInlineAt('));
  ok('跨光标闭合：关闭符在光标后面也能成码',
    ruleBody.includes("rest.indexOf('`')") && ruleBody.includes('this.placeInlineAt('));
  ok('……但光标前已经有反引号就不接管（防吞后文）',
    ruleBody.includes("lead.indexOf('`') < 0"));
  ok('……只认行内码，不在码里重复套',
    ruleBody.includes("!parent.closest('code')"));

  /* 选中文字后打反引号：浏览器会用 ` 替换选区，字就没了 */
  const bi = wys.indexOf('  onBeforeInput(e) {');
  const biBody = wys.slice(bi, wys.indexOf('  onCopy(e, isCut) {'));
  ok('选中后打反引号 → 包成行内码，不让浏览器替换掉选区',
    biBody.includes("e.data === '`'") && biBody.includes('!sel.isCollapsed')
      && biBody.includes("this.toggleInline('code')"));
  ok('……代码块 / 公式块里不接管（那儿反引号是普通字符）',
    biBody.includes("ty !== 'code' && ty !== 'math'"));
}

/* ---------- 增量序列化的块签名（源码级不变量 108） ----------
   只数标签个数会撞：`用 <code>npm i</code> 装` 与 `<code>用 npm i 装</code>`
   的 textContent 和 CODE 计数一模一样，缓存当它没改 → 点了按钮 DOM 变了、
   存盘还是旧的（用户看到「点了没反应」）。签名必须带**标签顺序**。 */
{
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  ok('块签名编进行内标签的顺序，而不只是个数',
    wys.includes("struct += '\\u0002' + c.tagName") && !wys.includes('SIG_TAGS'));
}

/* ---------- 品牌标 / 应用图标：只有一份几何，别再各写各的 ----------
   曾经标题栏 #i-brand（纯色橙底、白纸小、留白多）和 app-icon.svg（渐变橙底、
   白纸大、圆角小）是两份手写几何；改色时只重建了后者，于是任务栏和窗口
   左上角显示两枚不同的图标。现在两边都从 scripts/app-icon.mjs 出，
   这里把「源 = 产物」、配色口径和位图配套关系一起钉死。 */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const HTML = read('src/index.html');
  const SVG = read('src-tauri/icons/app-icon.svg');
  const CSS = read('src/styles.css');
  const CONF = read('src-tauri/tauri.conf.json');
  const PKG = read('package.json');
  const SRC = read('scripts/app-icon.mjs');
  const BUILD_RS = read('src-tauri/build.rs');

  ok('app-icon.svg 就是单一源生成的那份（等价 icons:app --check）', SVG === appIconSvg());
  ok('index.html 的 #i-brand 就是单一源生成的那份', HTML.includes(brandSprite()));
  ok('#i-brand 只存在于生成区，不许再手写一份',
    (HTML.match(/<symbol id="i-brand"/g) || []).length === 1
      && HTML.includes('brand-sprite:start') && HTML.includes('brand-sprite:end')
      && !HTML.includes('手写，不在生成区里'));
  ok('应用图标用 transform 复用同一组 path，没有另抄坐标',
    SVG.includes('<g transform="translate(') && SRC.includes('function brandBody')
      && (SVG.match(/<path d=/g) || []).length === 2
      && (brandSprite().match(/<path d=/g) || []).length === 2);
  ok('图标底色 = 标题栏底块色 = #e54d2e，亮/暗两主题同值',
    SRC.includes("bg: '#e54d2e'") && SVG.includes('fill="#e54d2e"')
      && /\.brand-mark\s*\{[^}]*background:\s*var\(--accent-solid\)/.test(CSS)
      && (CSS.match(/--tm-9: #e54d2e;/g) || []).length === 2);
  ok('完全照搬左上角：没有渐变、没有旧的蓝底或渐变橙',
    !SVG.includes('linearGradient') && !SVG.includes('#2a5cf0') && !SVG.includes('#ff7d45'));
  ok('bundle.icon 里有 icon.ico（任务栏 / 快捷方式走的就是它）',
    /"icon"\s*:\s*\[[\s\S]*?"icons\/icon\.ico"/.test(CONF));
  ok('package.json 提供 icons:app 重建入口',
    PKG.includes('"icons:app"') && PKG.includes('scripts/app-icon.mjs'));
  ok('build.rs 把 icons/ 声明为 rerun-if-changed，否则增量构建的 exe 仍是旧图标',
    BUILD_RS.includes('cargo:rerun-if-changed=icons')
      && BUILD_RS.includes('tauri_build::build()'));

  const iconDir = new URL('../src-tauri/icons/', import.meta.url);
  const bitmaps = fs.readdirSync(iconDir).filter((f) => /\.(png|ico|icns)$/.test(f));
  ok('17 份桌面图标产物齐全（tauri icon 白名单）', bitmaps.length === 17, bitmaps.length);
  const ico = fs.readFileSync(new URL('../src-tauri/icons/icon.ico', import.meta.url));
  const big = fs.readFileSync(new URL('../src-tauri/icons/128x128@2x.png', import.meta.url));
  ok('ico 内嵌的 256 帧与同批生成的 128x128@2x.png 一致', ico.includes(big));
}

/* ---------- 标签是卡片：不画线、之间有缝、四角圆 ----------
   旧版是行式标签，靠「一条缝只许有一条线」共享竖线（WebView2 把 0.5px 取整成
   1px，两道叠一起就是 1.5px 粗线）。换成卡片之后那套机制整体撤掉：
   竖线会把圆角切断，而且卡片之间本来就有缝。 */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const CSS = read('src/styles.css');
  const tabRule = (CSS.match(/\n\.tab \{([\s\S]*?)\n\}/) || [])[1] || '';
  const clean = tabRule.replace(/\/\*[\s\S]*?\*\//g, '');

  ok('标签一条边框线都不画',
    !/border-left|border-right/.test(clean));
  ok('标签是圆角卡片',
    /border-radius:\s*6px/.test(clean));
  ok('卡片之间靠 1px 外边距留缝（不靠边框、也不用负 margin）',
    /margin:\s*0 1px/.test(clean)
      && !CSS.includes('.tab + .tab { margin-left: calc(var(--bw) * -1); }'));
  ok('旧的「共享竖线」机制整套撤掉（没有 first/last-child 收口规则）',
    !CSS.includes('.tabs .tab:last-child') && !CSS.includes('.tabs .tab:first-child'));
  ok('当前标签靠底色 + 描边 + 字重区分，不靠强调色竖线',
    /\.tab\.active \{[\s\S]*?background: var\(--bg-tab\)/.test(CSS)
      && /\.tab\.active \{[\s\S]*?box-shadow: 0 0 0 1px/.test(CSS)
      && !/\.tab\.active \{[^}]*inset/.test(CSS));
}

/* ---------- 带边界块的 ↑ 入口：与 ↓/→ 出口共用一份「可见末尾」判据 ----------
   code / math 的 pre-wrap 正文末尾若留过一次回车，那个裸 \n 不生成可点击行。
   1.2.7 修了出口（isCaretAtEnd 剥掉它），但 ↑ 从块后一行往回进块时，浏览器
   找不到「上一行」落点，会整块跳过落到更前面一块。入口与出口必须读同一份
   判据，否则两个方向各写一份剥尾逻辑，迟早又漂移。 */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const WYS = read('src/js/wysiwyg.js');

  ok('可见末尾只有一份定义，isCaretAtEnd 复用 visibleEnd',
    WYS.includes('visibleEnd(block) {')
      && WYS.includes('const { host, end } = this.visibleEnd(block);')
      && (WYS.match(/while \(end > 0 && raw\[end - 1\] === ZWSP\)/g) || []).length === 1);
  ok('尾随换行只剥一个，且把「有不可见尾行」显式报给入口',
    WYS.includes('const invisibleNL = (type === \'code\' || type === \'math\')')
      && WYS.includes('if (invisibleNL) end--;')
      && !/raw\.replace\(\/\\n\+\$\//.test(WYS));
  ok('↑ 入口只在无修饰键时触发（Shift 扩选区、Ctrl/Cmd/Alt 各有含义）',
    /if \(e\.key === 'ArrowUp' && !e\.shiftKey && !e\.ctrlKey && !e\.metaKey && !e\.altKey\)/.test(WYS)
      && WYS.includes('this.arrowIntoBlock(e, block);'));
  ok('入口判据是「前一块 code/math + 不可见尾行 + 光标在第一视觉行」',
    WYS.includes("prev.dataset.type !== 'code' && prev.dataset.type !== 'math'")
      && WYS.includes('if (!invisibleNL || !this.onFirstVisualLine(block)) return false;'));
  ok('入口按视觉 x 落点，不是无脑丢到行尾',
    WYS.includes('document.caretRangeFromPoint(x, cr.top + cr.height / 2)')
      && WYS.includes('this.caretX(block)')
      && WYS.includes('host.contains(r.startContainer)'));
  ok('入口只 preventDefault + 摆光标，不 flush / 不插块 / 不改文档',
    (() => {
      const m = WYS.match(/arrowIntoBlock\(e, block\) \{[\s\S]*?\n  \}/);
      return m && m[0].includes('e.preventDefault()')
        && !m[0].includes('flush(') && !m[0].includes('insertEmptyAfter')
        && !m[0].includes('setGapAfter');
    })());
  ok('字符偏移换算只有一份 caretPoint，setCaretOffset 复用它',
    (() => {
      const setter = (WYS.match(/function setCaretOffset\(el, offset\) \{[\s\S]*?\n\}/) || [])[0] || '';
      return WYS.includes('function caretPoint(el, offset) {')
        && setter.includes('const p = caretPoint(el, offset);')
        && !setter.includes('createTreeWalker');
    })());
  ok('表格格内的 ↑ 仍走 arrowInCell，不被入口抢走',
    /if \(e\.key === 'ArrowUp' \|\| e\.key === 'ArrowDown'\) return this\.arrowInCell\(e, info\);/.test(WYS));
}

/* ---------- 文件树选中态 / 分割线独立块 / 文件右键历史版本 ---------- */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  const tree = read('src/js/filetree.js');
  const wys = read('src/js/wysiwyg.js');
  const app = read('src/js/app.js');
  const css = read('src/styles.css');
  const hist = read('src/js/history.js');

  ok('树里的单选跟着编辑区换文件走，显式多选不被打断',
    tree.includes('if (this.sel.size <= 1)') && tree.includes('this.sel.add(this.activePath)')
      && tree.includes('this.anchor = this.activePath'));
  ok('当前文件不再叠一圈 .sel（否则和悬浮灰底分不清）',
    tree.includes('r.dataset.path !== this.activePath'));
  ok('文件树右键补了历史版本，且传的是被右键那一行',
    tree.includes("label: tt('历史版本')") && tree.includes('this.onHistory(entry.path, entry.name)'));
  ok('历史版本面板按 path 取快照，只有当前文件能「恢复」',
    app.includes('function showHistoryForPath(path, name)')
      && app.includes('allowApply: !!cur && cur.path === path')
      && hist.includes('if (o.allowApply !== false)'));
  ok('菜单插入分割线仍选中它；逐字输入 --- 则在线下留落脚行、不进选中态',
    wys.includes('this.selectBlock(hr)')
      && wys.includes("(next.dataset.type || 'p') === 'p' && this.isEmptyBlock(next)")
      && wys.includes('? next : this.insertEmptyAfter(hr);')
      && wys.includes('this.placeCaretStart(p);'));
  ok('退格 / Delete 不再直接把分割线删掉',
    !wys.includes("prev.dataset.type === 'hr') { prev.remove()")
      && !wys.includes("next.dataset.type === 'hr') { next.remove()")
      && wys.includes('this.selectBlock(prev)') && wys.includes('this.selectBlock(next)'));
  ok('块选中支持单选与范围（Shift 扩展），currentBlock 优先认锚块',
    wys.includes('this.blockSelSet = new Set()') && wys.includes('selectBlock(block, opt = {})')
      && wys.includes('selectBlockRange(to)') && wys.includes('this.blockSelSet.add(block)')
      && wys.includes('if (this.blockSel && this.blockSel.isConnected && this.root.contains(this.blockSel)) return this.blockSel;'));
  ok('块选中的批量操作只走一份展开逻辑（引用整组算一块）',
    wys.includes('selectedBlocks()') && wys.includes('for (const x of this.bqGroupOf(b)) want.add(x)')
      && wys.includes('deleteSelection()') && wys.includes('moveSelection(dir)'));
  ok('Ctrl+Shift+↑/↓ 既能搬选中的组，也能搬光标所在的那一块',
    wys.includes('moveCurrentBlock(dir)') && wys.includes("e.key === 'ArrowUp' || e.key === 'ArrowDown'")
      && wys.includes("this.moveSelection(e.key === 'ArrowUp' ? -1 : 1)"));
  ok('标题折叠是视图状态：隐藏块只加类，序列化不滤任何块',
    wys.includes("b.classList.add('w-fold-hide')") && css.includes('.w-block.w-fold-hide { display: none; }')
      && !wys.includes("classList.contains('w-fold-hide')) continue;"));
  ok('折叠按「级别+标题文字」记，不按块下标',
    wys.includes('foldKey(block)') && wys.includes("return lv + '|' + t;") && wys.includes('applyFolds(keys)'));
  ok('折叠隐藏的块不会被方向键 / 点空白走进去',
    wys.includes('siblingVisible(el, dir)') && wys.includes('lastVisible()')
      && wys.includes('const last = this.lastVisible();'));
  ok('块选中态的按键由 document 捕获层接管，不赌焦点在哪',
    wys.includes('handleBlockSelKey(e)') && wys.includes("document.addEventListener('keydown'")
      && wys.includes('e.stopPropagation()'));
  ok('点别处取消块选中，但手柄与块菜单豁免',
    wys.includes("document.addEventListener('pointerdown'")
      /* ⛔ 别写成 `!wys.includes("t.closest('.w-block[data-type=\"hr\"]')")`：
         `e.target.closest(...)` 的结尾刚好也是 `t.closest(...)`，那条判据永远为假 */
      && !wys.includes("if (t && t.closest && t.closest('.w-block[data-type=\"hr\"]')) return;")
      && wys.includes("t.closest('.w-handle') || t.closest('.w-bmenu')"));
  ok('点中分割线不进块选中态，光标交给紧邻正文',
    wys.includes('if (!this.caretAcrossHr(hr))')
      && wys.includes('if (!this.caretAcrossHr(hrHit))')
      && !wys.includes('this.selectBlock(hrHit)'));
  ok('点击分割线的落点：先线下方开头，文末才退回上一块末尾',
    /caretAcrossHr\(block\) \{[\s\S]*?siblingVisible\(block, 1\)[\s\S]*?siblingVisible\(block, -1\)/.test(wys));
  ok('分割线有块手柄，「＋」仍是完整插入面板，只有转换面板收成删除',
    !app.includes("if (block.dataset.type === 'hr') return hideHandle();")
      && app.includes("if (handleBlock.dataset.type === 'hr' && mode !== 'insert')"));
  ok('整批重渲染 / 清视图时块选中态作废',
    wys.includes('旧块已被整批换掉') && app.includes('wys.clearBlockSel();'));
  ok('分割线有真实可点高度与独立选中态',
    css.includes('padding: .9em 0') && css.includes('.wysiwyg .w-hr.w-sel'));

  /* 自动保存 1.2s 一次，不合并就会把 60 份上限很快塞满逐秒的半成品 */
  const rust = read('src-tauri/src/lib.rs');
  const beJs = read('src/js/backend.js');
  ok('自动保存写历史时带 auto 标记，且不与 silent 混用',
    app.includes("{ silent: true, auto: true }")
      && app.includes('be.saveHistory(t.path, t.savedContent, !!opts.auto)')
      && beJs.includes('auto = false'));
  ok('合并窗口只收自动保存，Ctrl+S 仍是显式里程碑',
    rust.includes('const HISTORY_MERGE_WINDOW_MS: u64 = 10 * 60 * 1000;')
      && rust.includes('if auto {') && rust.includes('auto.unwrap_or(false)'));
  ok('合并是「跳过」而不是「覆盖」，保住编辑会话开始那一版',
    /if stamp\.saturating_sub\(\*ts\) < HISTORY_MERGE_WINDOW_MS \{\s*return Ok\(\(\)\);/.test(rust)
      && rust.includes('覆盖会把这段编辑'));
  ok('超大文件不进历史，免得一份吃掉整个 20MB 总额',
    rust.includes('const HISTORY_MAX_FILE_BYTES: usize = 2 * 1024 * 1024;')
      && rust.includes('content.len() > HISTORY_MAX_FILE_BYTES'));
  ok('内容去重与 60 份 / 20MB 上限仍在',
    rust.includes('if prev == content') && rust.includes('i >= 60')
      && rust.includes('20 * 1024 * 1024'));
  ok('同一文件内毫秒戳严格递增，同毫秒两次保存不互相覆盖',
    rust.includes('let mut stamp = now_millis();')
      && rust.includes('stamp = ts.saturating_add(1)'));
  ok('历史检查点：1/3/7/10/20/30/60/90/120/360 天各保一份',
    rust.includes('const HISTORY_CHECKPOINT_DAYS: [u64; 10] = [1, 3, 7, 10, 20, 30, 60, 90, 120, 360];'));
  ok('检查点取「年龄 ≥ 检查点」的最新一份（旧侧代表，按天算）',
    rust.includes('now.saturating_sub(*ts) >= target')
      && rust.includes('d.saturating_mul(86_400_000)'));
  ok('60 份 / 20MB 上限删文件前先放行检查点代表',
    rust.includes('!keepers.contains(ts)')
      && rust.includes('history_keepers(&meta, now_millis())'));
  ok('检查点保护有 cargo 单测（边界含等于 / 年轻文件不生效 / 单份去重）',
    read('src-tauri/src/lib.rs').includes('fn history_keepers_pick_one_per_checkpoint'));
  ok('真机探针有真实后端钩子可用，不另造测试实现',
    app.includes('historyProbe: {') && app.includes('list: (p) => be.listHistory(p)'));
}

/* ---------- 预览模式查找 + 侧栏刷新 ---------- */
{
  const read = (p) => fs.readFileSync(new URL('../' + p, import.meta.url), 'utf8');
  const app = read('src/js/app.js');
  const dom = read('src/js/domfind.js');
  const html = read('src/index.html');

  /* 预览的查找必须按渲染后的 DOM 算：以前只给 wysiwyg 开这条 DOM 路径，
     预览落进「按 md 源码算偏移」的分支 —— 计数算得出来、高亮画不到预览上，
     用户看到的就是「预览模式搜不到内容」。 */
  ok('查找把预览也当 DOM 视图（匹配按看得见的文字算）',
    app.includes("if (view === 'wys' || view === 'preview')")
      && app.includes("domfind.findInDom(view === 'wys' ? el.wysiwyg : el.preview, re)"));
  ok('跳转的滚动容器跟着模式走（预览滚 #preview）',
    app.includes("domfind.scrollTo(find.matches[find.index], t.mode === 'wysiwyg' ? el.wysiwyg : el.preview)"));
  ok('换模式后重算匹配（DOM 整套换了，旧偏移全部作废）',
    app.includes("if (!el.findbar.classList.contains('hidden')) {"));
  ok('块发现不再只认 .w-block：预览取 .md 的子元素、代码预览取 .codeline',
    dom.includes('function blocksOf(root)') && dom.includes("classList.contains('md')")
      && dom.includes("querySelectorAll('.codeline')"));
  ok('代码预览的行号、JSON 横幅、KaTeX 隐藏 MathML 不参与查找',
    dom.includes('.ln, .json-err, .katex-mathml'));
  ok('块比视口高时按匹配矩形滚动（纯文本预览整篇就是一个 <pre>）',
    dom.includes('br.height > box.height * 0.9') && dom.includes('scroller.scrollTo({ top:'));
  ok('预览里替换先切回编辑模式（渲染结果写不回正文）',
    app.includes("if (t.mode === 'preview') {") && app.includes("toast(tt('替换需要编辑模式'))"));
  ok('「选区内」只在源码编辑时可勾（DOM 模式没有源码偏移可套）',
    app.includes("const sel = viewKindOf(t) === 'editor' ? plain.selectedText : '';"));

  /* 侧栏刷新：放在「在文件列表中定位」左边，文件页在前台时重扫树 */
  ok('刷新按钮在「在文件列表中定位」左边',
    html.indexOf('id="sideRefresh"') > 0 && html.indexOf('id="sideRefresh"') < html.indexOf('id="sideLocate"'));
  ok('刷新会重扫文件树、并重读当前文档（不比对 mtime）',
    app.includes('async function refreshFromDisk()') && app.includes('await tree.render()')
      && app.includes('await tree.search(q)') && app.includes('await reloadTab(t, m)'));
  ok('有未保存改动时刷新先问一句',
    app.includes('当前有未保存的修改，重新载入会丢弃它们。继续？'));

  /* 自己写的不算「外部改动」：内容逐字相同就只换基准时间，不重载、不提示。
     这条是用户在速记上报的那个 bug 的总闸 —— 速记每一笔都是自己写的，
     以前切窗口回来就弹「文件已在磁盘上更新」，还顺带把光标挪走。 */
  ok('速记整条不参与外部改动比对（自己写的不能提醒自己）',
    /if \(!t \|\| !t\.path \|\| t\.mtime == null[\s\S]{0,600}?if \(t\.quickNote\) return;/.test(app));
  ok('时间戳变了但内容逐字相同 → 静默采纳新基准，不重载不提示',
    /const r = await be\.readText\(t\.path\)[\s\S]{0,220}?if \(r && toLF\(r\.content\) === t\.content\) \{[\s\S]{0,180}?t\.mtime = m;/
      .test(app));
  ok('批量保存取「写完之后」的 mtime（拿写之前的当基准会埋一个假信号）',
    app.includes('t.mtime = await be.fileMtime(t.path).catch(() => cur);'));
  ok('切走记光标、回来还回去（WebView2 回焦点只到 body）',
    app.includes('window.addEventListener(\'blur\', () => { setBlur(true); rememberCaret(); });')
      && /window\.addEventListener\('focus', \(\) => setTimeout\(\(\) => \{[\s\S]{0,220}?restoreEditorFocus\(\);/.test(app));
  ok('只还「窗口失焦」丢掉的那次焦点（页面内部挪焦点不许抢回来）',
    app.includes('let caretLostByBlur = false;')
      && /function restoreEditorFocus\(\) \{\n  if \(!caretLostByBlur\) return;/.test(app));
  ok('只在焦点掉在空处时才抢，对话框开着不抢',
    /const idle = !ae \|\| ae === document\.body \|\| ae === document\.documentElement;[\s\S]{0,200}?dlg\.classList\.contains\('hidden'\)/.test(app));
  ok('刷新按钮已接线', app.includes('el.sideRefresh.onclick = refreshFromDisk;'));
}

/* ---------- 非 md 的「预览」= 同一个编辑器锁住输入 ----------
   用户的原话：除了 md，其他文件的预览只是不能编辑，不要改变显示形态
   （滚动、行号都得是原来那套）。所以判据是「谁被显示出来」，不是 mode。
   SVG 是唯一例外（它真有第二种形态：矢量图），所以这里的判据要额外带上
   `!svgPreview` —— 否则改了 svgPreview 却没同步这条，等于把例外悄悄扩成全部。 */
{
  const app = fs.readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8');
  ok('非 md 的预览复用编辑器，不换成渲染视图（SVG 除外）',
    app.includes("const svgPreview = mode === 'preview' && isSvgName(t.name);")
      && app.includes("const inlinePreview = mode === 'preview' && kind !== 'md' && !svgPreview;")
      && app.includes("const showEditor = mode !== 'preview' || inlinePreview;")
      && app.includes("const showPreview = !inlinePreview && (split || mode === 'preview');"));
  ok('只读标记在 load 之前设（load 会按 this.readOnly 重建 state）',
    /plain\.setReadOnly\(inlinePreview\);[\s\S]{0,900}?plain\.load\(/.test(app));
  ok('视图形态由 viewKindOf 判：只有 md 与 SVG 的预览算渲染视图',
    app.includes("function viewKindOf(t = activeTab())")
      && app.includes("if (t.mode === 'preview' && (detectKind(t.name) === 'md' || isSvgName(t.name))) return 'preview';"));
  /* SVG 有三个入口会重画预览：切模式、输入/外部改动后的防抖刷新。走同一个
     函数才能保证「源码」按钮与 Blob 的释放不会在某条路径上漏掉 */
  const svgSrc = fs.readFileSync(new URL('../src/js/svgpreview.js', import.meta.url), 'utf8');
  ok('SVG 预览的两个重画入口都走 paintSvgPreview',
    app.includes('if (svgPreview) paintSvgPreview(t, el.preview);')
      && app.includes('if (isSvgName(t.name)) paintSvgPreview(t, el.preview);')
      && app.includes('function paintSvgPreview(t, target)')
      /* 「回到源码」不再由 svgpreview 画回调，而是预览面板层的 #previewBack */
      && !svgSrc.includes('svg-pv-back')
      && app.includes("on('previewBack', () => setMode('edit'))"));
  ok('SVG 预览用 Blob 现造（改了没保存也能看，离线可测），不是 asset 读盘',
    svgSrc.includes("new Blob([src], { type: 'image/svg+xml' })"));
  /* ---------- Sticky Line：默认关闭 + 让位式 + 短块不钉 ----------
     2026-12-05 用户口径：① 一屏能看完的块不显示；② 不许盖住顶部正文；
     ③ 设置里默认关闭。三者都写成了源码不变量 —— 任何一条被"顺手优化"掉，
     都会退回用户当初抱怨的那个界面。 */
  const editorSrc = fs.readFileSync(new URL('../src/js/editor/plain-editor.js', import.meta.url), 'utf8');
  const stateSrc = fs.readFileSync(new URL('../src/js/state.js', import.meta.url), 'utf8');
  const cssSrc = fs.readFileSync(new URL('../src/styles.css', import.meta.url), 'utf8');
  const themeSrc = fs.readFileSync(new URL('../src/js/editor/theme.js', import.meta.url), 'utf8');
  const stickyCss = cssSrc.slice(cssSrc.indexOf('.sn-sticky {'), cssSrc.indexOf('.sn-sticky.on'));
  ok('Sticky Line 默认关闭（DEFAULTS.stickyLine = false）',
    /stickyLine:\s*false/.test(stateSrc));
  ok('Sticky 是面板里的纵向让位项，不是覆盖在正文上的浮层',
    stickyCss.includes('flex: none') && !stickyCss.includes('position: absolute')
      && editorSrc.includes('this.host.insertBefore(this.el, this.host.firstChild)'));
  ok('不再用 padding + scrollTop 补偿（那正是"挡住顶部正文"的来源）',
    !themeSrc.includes('.cm-hasSticky') && !editorSrc.includes('sc.scrollTop +=')
      && !editorSrc.includes('scrollTop -='));
  ok('短块不钉：行数下限 + 视口占比下限',
    editorSrc.includes('const STICKY_MIN_LINES = 10;')
      && editorSrc.includes('const STICKY_MIN_VIEW_RATIO = 0.8;')
      && editorSrc.includes('lines >= STICKY_MIN_LINES')
      && editorSrc.includes('spanPx >= sc.clientHeight * STICKY_MIN_VIEW_RATIO'));
  ok('设置页有开关，改了立刻生效',
    app.includes("toggle('setStickyLine'") && app.includes("box.querySelector('#setStickyLine').onchange")
      && app.includes('plain.setSticky(settings.stickyLine)')
      && editorSrc.includes('setSticky(on) { this.sticky.setEnabled(on); }'));

  /* ---------- 编辑 ⇄ 预览的右上角快捷按钮 ---------- */
  const html = fs.readFileSync(new URL('../src/index.html', import.meta.url), 'utf8');
  ok('编辑区与预览区各有一颗快捷按钮（同一位置配对）',
    html.includes('id="quickPreview"') && html.includes('id="previewBack"'));
  ok('两颗按钮走同一个 setMode（不另起一套逻辑）',
    app.includes("on('quickPreview', () => setMode('preview'))")
      && app.includes("on('previewBack', () => setMode('edit'))"));
  const peekCss = cssSrc.slice(cssSrc.indexOf('.pane-peek {'), cssSrc.indexOf('.pane-peek .ico'));
  ok('快捷按钮默认半透明、hover 才实起来（清晰但克制）',
    /opacity:\s*\.6\d/.test(peekCss) && cssSrc.includes('.pane-peek:hover')
      && /\.pane-peek:hover\s*\{[^}]*opacity:\s*1/s.test(cssSrc));

  ok('大纲跟着视图走：只读预览按行号高亮，不去空的预览容器里找标题',
    /const view = viewKindOf\(t\);[\s\S]{0,1500}?plain\.lineAtViewportY/.test(app));
  ok('保存视图状态认只读预览（否则切走再回来跳回顶部）',
    app.includes("} else if (view === 'editor') {"));
  ok('同标签同内容不重建编辑器（CM6 的 measure 会把滚动量挤走）',
    app.includes('if (cameFromOtherTab || prevView !== \'editor\' || plain.value !== t.content) {'));
  ok('恢复光标/滚动按「编辑器刚换了没有」判，不按 fromActivate',
    app.includes("if ((cameFromOtherTab || prevView !== 'editor') && showEditor"));
  ok('双栏只对 Markdown 生效（非 md 单栏，切模式宽度不变）',
    app.includes("const split = settings.layout === 'split' && kind === 'md';"));
}

/* ---------- YAML 头（属性区）与标签 ---------- */
{
  const doc = [
    '---',
    'title: 甲',
    'tags:',
    '  - 项目/乙',
    '  - 笔记',
    'done: true',
    'n: 3',
    'due: 2026-11-14',
    'list: [a, b]',
    '---',
    '',
    '正文 #行内 与 `#代码` 还有 C# 和 #1984',
    '',
    '```',
    '#围栏里不算',
    '```',
  ].join('\n');
  const fm = splitFrontmatter(doc);
  eq('第一行的 --- 被认成属性头', fm.has, true);
  eq('头 + 正文与原文件逐字节相同（切模式不改字）', fm.raw + fm.body, doc);

  const p = parseFrontmatter(fm.yaml);
  eq('属性名按出现顺序取出', p.entries.map((e) => e.key), ['title', 'tags', 'done', 'n', 'due', 'list']);
  eq('布尔值判成 checkbox', p.entries[2].kind, 'checkbox');
  eq('数字判成 number', p.entries[3].kind, 'number');
  eq('ISO 日期判成 date', p.entries[4].kind, 'date');
  eq('块列表取到每一项', p.entries[1].items, ['项目/乙', '笔记']);
  eq('内联列表也能拆', p.entries[5].items, ['a', 'b']);

  eq('行内标签跳过行内代码、围栏、C#、纯数字',
    inlineTags(fm.body), ['行内']);
  eq('正文 + 属性区的标签合并去重',
    allTags(doc, p.entries), ['项目/乙', '笔记', '行内']);

  eq('散文里的两个 --- 不当属性头（否则正文会消失）',
    splitFrontmatter('---\n这是一段散文\n---\n').has, false);
  eq('没有闭合行不当属性头', splitFrontmatter('---\ntitle: 甲\n').has, false);
  eq('空属性区合法', splitFrontmatter('---\n---\n正文').has, true);

  /* 接线：两处都要真的把 YAML 当元数据处理，不能留给 Markdown 渲染成两条横线 */
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  ok('所见即所得在进块模型前拆掉 YAML 头',
    wys.includes('const fm = splitFrontmatter(md);') && wys.includes('this.front = fm.has ? fm : null;'));
  ok('序列化把 YAML 头原样接回去（raw 自带换行）',
    wys.includes("return (this.front?.raw || '') + body;"));
  const pv = fs.readFileSync('src/js/preview.js', 'utf8');
  ok('预览先拆头再渲染，并在正文顶部补属性卡',
    pv.includes('const fm = splitFrontmatter(text);') && pv.includes('propsHtml(parseFrontmatter(fm.yaml).entries, { doc: true'));

  const appJs = fs.readFileSync('src/js/app.js', 'utf8');
  ok('属性条只在所见即所得下出现（源码模式里 YAML 本来就在正文中）',
    appJs.includes("if (!t || t.mode !== 'wysiwyg' || detectKind(t.name) !== 'md') {")
      && appJs.includes('function syncPropBar()'));
  ok('切模式后刷新属性条', appJs.includes('syncPropBar();\n}'));
  ok('点标签走一次普通的文件夹搜索，不自建索引',
    appJs.includes('el.ftQuery.value = \'#\' + t;') && appJs.includes("await tree.search('#' + t);"));
  ok('标签点击在 document 上代理（属性条与预览共用一套 .tag）',
    appJs.includes('bindTagClicks()') && appJs.includes("closest?.('.tag[data-tag]')"));

  const css = fs.readFileSync('src/styles.css', 'utf8');
  ok('属性条贴灰面、属性卡只画线不铺底（正文不上灰面）',
    /\.propbar\s*\{[^}]*background:\s*var\(--bg-side\)/.test(css)
      && /\.props-doc\s*\{[^}]*border:\s*var\(--bw\) solid var\(--line\)/.test(css));
}

/* ---------- 标签条：四个方向的留白都有上限 ----------
   用户的原话是「每个标签页的上下左右都有挺大的空间可以压缩，尤其是左边」。
   这些数字不是审美，是三个物理量的余量：字行盒 16px、关闭键 18px、标签行的高度。
   改任何一格都要重新量，所以这里钉上限而不是钉具体像素值。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const bar = /\.tabbar\s*\{([^}]*)\}/.exec(css);
  const tab = /^\.tab\s*\{([^}]*)\}/m.exec(css);
  const num = (s, re) => {
    const m = re.exec(strip(s));
    return m ? Number(m[1]) : NaN;
  };
  const barH = num(bar[1], /height:\s*(\d+)px/);
  const tabH = num(tab[1], /height:\s*(\d+)px/);
  const pad = /padding:\s*0 (\d+)px 0 (\d+)px/.exec(strip(tab[1]));
  /* 卡片必须比行矮：`.tabs` 为了横向滚动带 `overflow-y: hidden`，
     卡片一旦撑满整行（height: 100% / 靠 stretch），画在卡片外的那圈 1px
     描边就被上下裁掉，只剩左右两条竖线 —— 2026-11-30 用户报的「半截边框」。
     所以这里钉两件事：行高封顶 34、不高于 30（2.0.1 起上下各留 2：1px 描边
     之外还剩 1px 缝色，再多就是白占正文高度），卡片比行至少矮 4。
     ⛔ 3 是曾经的写法（行 34 / 卡 26 上下各 4）。改小留白时别把它当成
        「描边要 3px 才画得出来」—— 描边只有 1px，2px 就够，留 1px 余量。 */
  ok('标签行 28–34，卡片比行至少矮 4（上下各 ≥2，描边才不被 overflow 裁掉）',
    barH <= 34 && barH >= 28 && tabH > 0 && tabH <= barH - 4, `${barH} / ${tabH}`);
  ok('标签栏纵向不写内边距、左右对称 6（留白靠卡片居中，不靠栏 padding）',
    /padding:\s*0 6px;/.test(strip(bar[1])));
  ok('标签条纵向居中（卡片自己被摆中间，而不是被 padding 顶到某一侧）',
    /\.tabs\s*\{[^}]*align-items:\s*center/.test(css));
  ok('标签内边距左 ≤ 8、右 ≤ 5（左边只有字，右边有 18px 关闭键撑边界）',
    !!pad && Number(pad[2]) <= 8 && Number(pad[1]) <= 5, pad ? pad[0] : '缺 padding');
  ok('关闭键仍有 18×18（缩它就是缩热区，别为了宽度动它）',
    /\.tab-close\s*\{[^}]*width:\s*18px;\s*height:\s*18px/.test(css));
  ok('文件名最大宽与内边距自洽：133 − 8 − 5 − 18 − 5 − 0.5 ≈ 96',
    /\.tab-name\s*\{[^}]*max-width:\s*96px/.test(css));
}

/* ---------- 阅读排版：出厂即最舒服，不靠加设置项（2026-12-16） ----------
   用户口径：「不需要有太多调节项，做到最舒服的地步就行了。」
   所以只钉默认值本身，不钉「有没有行高/字体选项」—— 那三处就是全部答案。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const read = /--font-read:\s*([^;]+);/.exec(css);
  ok('阅读字体西文优先：Segoe UI 排在 Microsoft YaHei 之前（否则英文数字走雅黑的西文）',
    !!read && read[1].indexOf('Segoe UI') >= 0 && read[1].indexOf('Segoe UI') < read[1].indexOf('Microsoft YaHei'),
    read ? read[1].trim().slice(0, 60) : '缺 --font-read');
  const lh = (sel) => {
    const m = new RegExp('^\\' + sel + '\\s*\\{([^}]*)\\}', 'm').exec(css);
    const v = m ? /line-height:\s*([\d.]+)/.exec(strip(m[1])) : null;
    return v ? Number(v[1]) : NaN;
  };
  ok('所见即所得与预览行高同为 1.8（切模式不跳行）',
    lh('.wysiwyg') === 1.8 && lh('.preview-body') === 1.8, `${lh('.wysiwyg')} / ${lh('.preview-body')}`);
  const rwCss = Number((/--rw:\s*(\d+)px/.exec(css) || [])[1]);
  const st = fs.readFileSync('src/js/state.js', 'utf8');
  const rwDef = Number((/readWidth:\s*(\d+)/.exec(st) || [])[1]);
  ok('默认正文栏宽 CSS 与 DEFAULTS 一致且为 720（15px 下约 48 汉字/行）',
    rwCss === 720 && rwDef === 720, `${rwCss} / ${rwDef}`);
  ok('v5→v6 迁移只把仍停在旧默认 800 的栏宽改成新默认（用户调过的保留）',
    /from < 6 && Number\(settings\.readWidth\) === 800\) settings\.readWidth = DEFAULTS\.readWidth/.test(st));
}

/* ---------- 终端面板：岛内也是「块 + 缝」，不画线 ----------
   用户原话：「终端的样式优化一下，不要分割线了，块状显示就能分开了」。
   判据落在两处：头部不许有 border-bottom，终端自己必须是一块（凹底 + 圆角 +
   半像素轮廓）；滚动条要和全站同一套（11px 轨道 + 2.5px 透明边 = 6px 视觉宽），
   ⛔ 别再写 8px 的实心滑块 —— 那比正文里的滚动条粗一圈，在终端里特别显眼。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const head = /^\.term-head\s*\{([^}]*)\}/m.exec(css);
  const body = /^\.term-body\s*\{([^}]*)\}/m.exec(css);
  ok('终端头部不画分隔线（和终端那块之间留 4px 缝）',
    !!head && !/border-bottom/.test(strip(head[1])));
  ok('终端自己是一块：凹底 + 圆角 + 半像素轮廓',
    !!body && /background:\s*var\(--bg-well\)/.test(strip(body[1]))
      && /border-radius/.test(strip(body[1])) && /box-shadow/.test(strip(body[1])));
  /* ⚠️ 这个 xterm 用的是 VS Code 那套自绘滚动条（`.scrollbar > .slider`），
     ::-webkit-scrollbar 那组只是兜底。真正在屏幕上的是 6px 的滑块 */
  ok('终端滚动条与全站同口径（自绘滑块 6px + --scroll）',
    /\.scrollbar\.vertical > \.slider\s*\{[^}]*width:\s*6px !important/.test(css)
      && /\.scrollbar\.vertical > \.slider\s*\{[^}]*background:\s*var\(--scroll\)/.test(css)
      && /\.xterm-viewport::-webkit-scrollbar\s*\{[^}]*width:\s*11px/.test(css));
  /* 起不来时不能留一块空白面板：pty_open 失败要把原因写进 .term-err */
  ok('终端启动失败把原因写在面板里（不留空白）',
    /\.term-err\s*\{/.test(css) && /showTermError\(e, cwd\)/.test(fs.readFileSync('src/js/term.js', 'utf8')));
  /* 终端页签条和文件标签条同一套行为：按内容宽度收缩 + 横向滚动；
     ⛔ 不能 flex: 1（会把新建按钮推到最右边和隐藏按钮挤在一起） */
  const tabsRule = (/^\.term-tabs\s*\{([^}]*)\}/m.exec(css) || [])[1] || '';
  const ts = fs.readFileSync('src/js/term.js', 'utf8');
  ok('终端页签条像文件标签条：按内容宽收缩、多了横向滚（滚轮可滚、当前页签滚进视野）',
    /flex:\s*0 1 auto/.test(strip(tabsRule)) && /overflow-x:\s*auto/.test(strip(tabsRule))
      && /termTabsWheel/.test(ts) && /revealTermTab\(v\.tab\)/.test(ts));
}

/* ---------- 表格：指向感与聚焦只画框，不铺底色 ----------
   用户 2026-11-30 报「鼠标放在表格上整张表发灰」。根因两条：
   ① .w-block:hover 那层 4% 前景淡底铺到了 .w-table 上（表格 min-width:100%，
      铺满一整块，于是「整张表被染色」）；
   ② 行悬停再叠一条 --bg-soft 55% 的灰带，整行染灰。
   两处都改成描边：单元格 1px 中性色 hover、1.5px 强调色 focus，都不填底色。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  ok('整块悬停淡底排除表格与引用块（表格一染整张发灰；引用走整组悬停）',
    /\.wysiwyg \.w-block:hover:not\(\.w-table\):not\(\.w-bq\)\s*\{[^}]*color-mix/.test(strip(css)));
  /* 引用/提示块整组悬停：JS 给同组所有行打 data-bq-hover，底色叠在本色上
     （提示块保持四色 —— 不能再盖一层不含底色的透明灰，也不靠单行 :hover） */
  ok('引用组悬停底色叠在本色上（普通引用用 --bg-soft，提示块保持四色）',
    /\.wysiwyg \.w-bq\[data-bq-hover\]\s*\{[^}]*color-mix\(in srgb, var\(--fg\) 4%, var\(--co-bg, var\(--bg-soft\)\)\)/.test(strip(css))
      && !/\.wysiwyg \.w-bq:hover\s*\{/.test(strip(css))
      && /hoverBqGroup\(e\)/.test(wys) && /dataset\.bqHover = '1'/.test(wys));
  ok('表格行悬停不再整行铺灰',
    !/\.w-table tbody tr:hover td\s*\{/.test(strip(css)));
  const cellHover = (/\.w-table td:hover,\s*\.wysiwyg \.w-table th:hover\s*\{([^}]*)\}/.exec(css) || [])[1] || '';
  ok('单元格 hover 只画 1px 中性描边（用 --fg-faint：--line-strong 和格线差一档，看不见）',
    /box-shadow:\s*inset 0 0 0 1px var\(--fg-faint\)/.test(strip(cellHover))
      && !/background/.test(strip(cellHover)));
  /* ⛔ td 没有 tabindex，焦点永远在 root 上 —— `td:focus` 是从不命中的死规则。
     当前格改由 syncCellRing() 打 .w-cell-on，样式跟着走。 */
  ok('当前格靠 class 画强调色描边，不再指望 td:focus',
    /\.wysiwyg \.w-table td\.w-cell-on[\s\S]{0,60}box-shadow:\s*inset 0 0 0 1\.5px var\(--accent\)/.test(strip(css))
      && !/\.w-table td:focus/.test(strip(css))
      && /syncCellRing\(\)/.test(wys) && wys.includes('w-cell-on'));
}

/* ---------- 查找高亮：两层都写实底，当前匹配的字色不跟主题翻 ----------
   用户 2026-11-30 报「查找时，匹配到内容，高亮颜色很浅，看不清」。两条原因：
   ① 全部匹配是 30%（深色 20%）半透明琥珀，叠在纸面上只剩一层奶油色；
   ② 当前匹配的底色是实黄，字色却取 var(--gray-12) —— 深色主题下那是近白，
      黄底配白字几乎读不出来。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const all = (/::highlight\(sn-find\)\s*\{([^}]*)\}/.exec(css) || [])[1] || '';
  const cur = (/::highlight\(sn-find-cur\)\s*\{([^}]*)\}/.exec(css) || [])[1] || '';
  ok('全部匹配用实底 + 字色，不再半透明叠色',
    /background-color:\s*var\(--find-bg\)/.test(strip(all))
      && /color:\s*var\(--find-fg\)/.test(strip(all))
      && !/color-mix/.test(strip(all)));
  ok('当前匹配的字色固定（深色下 --gray-12 是近白，黄底配白字看不见）',
    /background-color:\s*var\(--find-cur-bg\)/.test(strip(cur))
      && /color:\s*var\(--find-cur-fg\)/.test(strip(cur))
      && !/--gray-12/.test(strip(cur)));
  ok('深浅各一套：浅色明黄底、深色金黄亮底（都不用暗底）',
    (css.match(/--find-bg:\s*#ffe066/g) || []).length === 1
      && (css.match(/--find-bg:\s*#c99a1f/g) || []).length === 1
      /* ⛔ 深色下别再用「暗琥珀实底 + 浅字」：#6b5210 在 #18191b 上几乎看不出边界 */
      /* ⛔ 深色下别再用「暗琥珀实底 + 浅字」：#6b5210 在 #18191b 上几乎看不出边界。
         注释里留着这个值当反面例子，所以只查令牌定义本身 */
      && !/--find-bg:\s*#6b5210/.test(css));
  /* 查找命中不复用 ==高亮== 的 --mark-bg：两者语义不同（一个是临时状态，
     一个是正文内容），共用一个令牌会让以后调其中一边时误伤另一边 */
  ok('查找命中不复用 --mark-bg 令牌',
    !/--find-bg:\s*var\(--mark-bg\)/.test(css)
      && !/--find-bg:\s*var\(--amber-4\)/.test(css));

  /* 源码编辑模式也要标出**全部**匹配：原来只有当前一处置成选区，
     一屏十几个命中里一个带颜色，看着就像没高亮。 */
  const plainSrc = fs.readFileSync('src/js/editor/plain-editor.js', 'utf8');
  const appSrc = fs.readFileSync('src/js/app.js', 'utf8');
  ok('源码模式有「全部匹配」装饰，不再只有当前一处',
    /'cm-find-hit'/.test(plainSrc)
      && /'cm-find-cur'/.test(plainSrc)
      && /Decoration\.mark\(\{ class: cls \}\)/.test(plainSrc)
      && /plain\.setFindHits\(/.test(appSrc)
      && /\.cm-editor \.cm-find-hit\s*\{[^}]*background-color:\s*var\(--find-bg\)/.test(strip(css)));
  /* ⛔ 只靠选区表示「当前命中」：--sel-bg 在浅色下是 --accent-soft（一层极淡的粉），
     深色下是 tm-5 —— 铺在正文上都很弱，用户说的「很浅」就是它。 */
  ok('查找期间把 CM6 选区层换成实底（否则当前命中还是淡选区色）',
    /body\[data-find="1"\][\s\S]{0,240}cm-selectionBackground[\s\S]{0,140}background-color:\s*var\(--find-cur-bg\)\s*!important/.test(strip(css))
      && /document\.body\.dataset\.find = '1'/.test(appSrc)
      && /delete document\.body\.dataset\.find/.test(appSrc));
}

/* ---------- 括号配对：亮底 + 写死深字色，且注册顺序被钉住 ----------
   用户报过两次「看不见」：accent 22%（1.3:1）和 blue-9 13%（一层蓝雾）。
   第二轮定的方案是实底 + 深字色，代价是**必须抢 color** —— 而 sn-tok-* 也是
   ::highlight，同一段文字后注册的赢。所以这里锁两件事：
   ① 样式是实底（不许 color-mix 半透明）且同时设了 color；
   ② codehilite 的 refreshCode 结尾补调 updateBracketMatch，让 bracket 永远最后注册。
   ⛔ 只锁 ① 不锁 ② 的话，字色会被 token 抢走，症状是「有时上色有时不上色」。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const strip = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (/::highlight\(sn-bracket\)\s*\{([^}]*)\}/.exec(css) || [])[1] || '';
  ok('括号配对同时设了背景与字色，且底色是实底（半透明那版就是「很浅」）',
    /background-color:\s*var\(--bracket-bg\)/.test(strip(rule))
      && /color:\s*var\(--bracket-fg\)/.test(strip(rule))
      && !/color-mix/.test(strip(rule)));
  ok('深浅两套都是实色，不是半透明叠加',
    (css.match(/--bracket-bg:\s*#[0-9a-f]{6}/gi) || []).length === 2
      && !/--bracket-bg:\s*color-mix/.test(css));
  /* 深字色：两套主题都必须是那个近黑的固定值 —— 深色下一旦取 --gray-12 就是近白，
     蓝底配白字反而读不出来（查找高亮踩过同一个坑）。 */
  ok('括号字色在两套主题里都是固定深色（不跟 --gray-12 走）',
    (css.match(/--bracket-fg:\s*#1c2024/g) || []).length === 2);

  const chi = fs.readFileSync('src/js/codehilite.js', 'utf8');
  ok('refreshCode 结尾补调 updateBracketMatch（否则 token 抢走字色）',
    /for \(const cls of CLS\)[\s\S]{0,900}?updateBracketMatch\(root/.test(chi)
      && /import \{ updateBracketMatch \} from '\.\/bracket\.js'/.test(chi));
}

/* ---------- 三条「改回去也没人发现」的静默回归 ----------
   共同特征：出错时**不报错**，只是某条功能悄悄不好使 / 某个探针悄悄写用户文件。
   2.2.3 与 2.2.4 的三次事故分别落在下面三条上。 */
{
  const cap = JSON.parse(fs.readFileSync('src-tauri/capabilities/default.json', 'utf8'));
  const perm = (id) => (cap.permissions || [])
    .map((p) => (typeof p === 'string' ? { identifier: p } : p))
    .find((p) => p.identifier === id);
  /* ① 交系统打开：裸写 `opener:allow-open-path` 只开命令、scope 为空 = 全拒，
     而且拒绝是运行时错误，离线套件用的是假后端（`run-app` 只验「调了 open_path」），
     永远看不见。2.2.3 七个类型全失败就是这条。 */
  const open = perm('opener:allow-open-path');
  const reveal = perm('opener:allow-reveal-item-in-dir');
  ok('交系统打开的两条 opener 权限都带 `path: **` 的 allow（空 scope = 全拒）',
    !!open && JSON.stringify(open.allow) === JSON.stringify([{ path: '**' }])
      && !!reveal && JSON.stringify(reveal.allow) === JSON.stringify([{ path: '**' }]));

  /* ② 前端是编译期内嵌的：新增 / 删除一个 .js 会改父目录 mtime，但**改内容**不会。
     build.rs 不递归声明 `../src` 的话，新增文件不重编 → 内嵌清单定死 → import 404
     → `window.__snp` 挂不上 → 启动白屏。2.2.3 排查了半天就是这个。 */
  const build = fs.readFileSync('src-tauri/build.rs', 'utf8');
  ok('build.rs 递归监视整个 ../src（只盯 icons/ 不够，新增前端文件不重编就白屏）',
    /watch_dir\(std::path::Path::new\("\.\.\/src"\)\)/.test(build)
      && /fn watch_dir[\s\S]{0,300}read_dir/.test(build)
      && /p\.is_dir\(\)[\s\S]{0,60}watch_dir\(&p\)/.test(build));

  /* ③ 探针护栏本身：2026-12-12 探针写掉了用户真实速记（不可恢复）。
     `assertProbeSandbox` 因此存在，但没人验过它到底会不会拦。 */
  const tmp = os.tmpdir();
  ok('探针护栏：临时目录下的速记放行',
    isProbeSandboxPath(path.join(tmp, 'eznotepad-probe-note', 'quicknote.md'), tmp));
  ok('探针护栏：应用数据目录（用户真实速记）必须拒绝',
    !isProbeSandboxPath(path.join(os.homedir(), 'AppData', 'Roaming', 'com.simple.notepad', 'quicknote.md'), tmp));
  ok('探针护栏：只有前缀相同的兄弟目录不算过关',
    !isProbeSandboxPath(path.resolve(tmp) + 'foo/quicknote.md', tmp));
  ok('探针护栏：拿不到路径时拒绝（宁可不跑）',
    !isProbeSandboxPath('', tmp) && !isProbeSandboxPath(null, tmp));
}

/* ---------- 两个产品的代码边界（《架构设计》§1.1）----------
   知识库专属代码只许待在 src/js/kb/，方向恒为 kb/ → 内核。内核一旦反向引用，
   那个提交就不能 cherry-pick 回 main 了 —— 反哺通道当场断掉，而且是静默断掉。
   现在 kb/ 还不存在，这条守卫是给 P0.5 之后的每一行 kb 代码准备的。 */
{
  const dir = 'src/js';
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
    .flatMap((e) => (e.isDirectory() ? walk(`${d}/${e.name}`) : [`${d}/${e.name}`]));
  const sources = walk(dir).filter((f) => /\.(js|mjs)$/.test(f));
  const core = sources.filter((f) => !f.startsWith(`${dir}/kb/`));
  const leaks = core.filter((f) =>
    /(?:from|import)\s*\(?\s*['"][^'"]*\bkb\/[^'"]*['"]/.test(fs.readFileSync(f, 'utf8')));
  eq('内核不反向引用 src/js/kb/', leaks, []);
  ok('前端只有一个模块入口（两个产品共用一份 index.html）',
    (fs.readFileSync('src/index.html', 'utf8').match(/<script type="module"/g) || []).length === 1);
}

/* ---------- 标签拖拽：换位落点 ----------
   四张标签，每张 100px 宽，从 x=0 排到 400。中线分别是 50 / 150 / 250 / 350。 */
{
  const items = [
    { id: 1, left: 0, width: 100 },
    { id: 2, left: 100, width: 100 },
    { id: 3, left: 200, width: 100 },
    { id: 4, left: 300, width: 100 },
  ];
  eq('往右拖过第三张中线 → 插到它后面', planDrop(items, 1, 260), { toId: 3, after: true });
  /* 落点优先报左边那张（插它后面）：边界 2 与「第三张前面」是同一个位置 */
eq('往右拖过第三张左半边 → 插到第二张后面（= 第三张前面）', planDrop(items, 1, 210), { toId: 2, after: true });
  eq('往右拖过第四张中线 → 插到最后', planDrop(items, 1, 360), { toId: 4, after: true });
  eq('往左拖到最前 → 插到第一张前面', planDrop(items, 4, 10), { toId: 1, after: false });
  eq('往左拖过第二张中线 → 插到第二张前面（= 第一张后面）', planDrop(items, 4, 110), { toId: 1, after: true });
  eq('拖到自己左半边 = 原地不动', planDrop(items, 2, 110), null);
  eq('拖到自己右半边 = 原地不动', planDrop(items, 2, 190), null);
  eq('只开一个标签时没处可换', planDrop([{ id: 7, left: 0, width: 100 }], 7, 50), null);
  eq('没有标签时不炸', planDrop([], 1, 10), null);

  /* 换位后的落点还得喂得进 moveById（两边是同一套语义，别各说一套） */
  const order = ['a', 'b', 'c', 'd'].map((k, i) => ({ id: i + 1 }));
  const slot = planDrop(items, 1, 260);
  eq('算出「插到 3 后面」之后，moveById 真的把 1 挪过去了',
    moveById(order, 1, slot.toId, slot.after).map((t) => t.id), [2, 3, 1, 4]);

  const BAR2 = { top: 30, bottom: 60 };
  ok('指针在标签条带子里 = 换位', inBarBand(BAR2, { x: 10, y: 45 }));
  ok('上下晃 10px 还算换位（手不会那么稳）', inBarBand(BAR2, { x: 10, y: 70 }));
  ok('进了正文区就算出去了', !inBarBand(BAR2, { x: 10, y: 76 }));
  ok('带子外但没到 leftTabbar 的垫距 = 什么也不做',
    !inBarBand(BAR2, { x: 10, y: 75 }) && !leftTabbar(BAR2, { x: 10, y: 75 }));
}

/* ---------- 标签拖出成独立窗口 / 拖回合并 ----------
   手势本身（鼠标轨迹）在真机上由 probe-app 验后果，这里只验判据：
   什么时候算「离开标签栏」、什么时候算「落在标签栏上」。 */

ok('tearoff 窗口 label 认得出', isTearoffLabel('tearoff-1') && isTearoffLabel('tearoff-12'));
ok('主窗口 / 工具窗口不算 tearoff',
  !isTearoffLabel('main') && !isTearoffLabel('compare') && !isTearoffLabel('foldercmp'));
ok('光秃秃的 tearoff- 不算', !isTearoffLabel('tearoff-') && !isTearoffLabel(''));
ok('空值不算', !isTearoffLabel(null) && !isTearoffLabel(undefined));

const BAR = { top: 30, bottom: 60, left: 0, right: 800 };
ok('指针在标签条里 = 换位，不是拖出', !leftTabbar(BAR, { x: 100, y: 45 }));
ok('刚出下沿 10px 也不算（排序时手会晃）', !leftTabbar(BAR, { x: 100, y: 70 }));
ok('拖进正文区才算拖出', leftTabbar(BAR, { x: 100, y: 90 }));
ok('甩出左边界算拖出', leftTabbar(BAR, { x: -30, y: 45 }));
ok('甩出右边界算拖出', leftTabbar(BAR, { x: 830, y: 45 }));
ok('拿不到坐标就不动手', !leftTabbar(BAR, null) && !leftTabbar(null, { x: 1, y: 1 }));

const RECT = { x: 100, y: 50, w: 400, h: 30 };
ok('松手落在主窗口标签栏里 = 合并回去', hitsRect(RECT, 300, 65));
ok('差一点也认（20px 容差）', hitsRect(RECT, 300, 95) && hitsRect(RECT, 85, 65));
ok('隔远了不认', !hitsRect(RECT, 300, 140) && !hitsRect(RECT, 40, 65));
ok('主窗口没报过矩形就不合并', !hitsRect(null, 300, 65));

eq('干净的有路径标签带路径与模式',
  tabSeed({ name: 'a.md', content: 'x', path: '/a.md', mode: 'edit' }, false),
  { name: 'a.md', content: 'x', path: '/a.md', mode: 'edit', dirty: false, ding: false });
ok('钉住跟着标签走（换扇窗口看不该把锁抖掉）',
  tabSeed({ name: 'a.md', content: 'x', path: '/a.md', ding: true }, false).ding === true);
eq('未命名标签没有 path', tabSeed({ name: '未命名.md', content: 'x', mode: 'edit' }, true).path, null);
ok('脏标记跟着走（新窗口靠它保住未保存的内容）',
  tabSeed({ name: 'a.md', content: 'x', path: '/a.md' }, true).dirty === true);
eq('没有标签给 null', tabSeed(null, false), null);

/* 接线守卫：这三处任何一处被改掉，拖出去的内容就会丢或者被复制一份 */
{
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  ok('松手时判「离开标签栏」才拆窗口',
    /if \(leftTabbar\(bar[\s\S]{0,140}tearOffTab\(/.test(app));
  /* Windows 上 dragDropEnabled=true 会把窗口拖放交给 OS，页面里的 HTML5 拖拽
     一个事件都收不到（不报错，拖了就是不动）。标签拖拽必须走 pointer 事件。 */
  ok('标签拖拽不用 HTML5 拖放（Windows 上它是死的）',
    !/b\.draggable\s*=/.test(app) && !/b\.addEventListener\('drag/.test(app));
  /* 按标签循环内部找，不再拿「renderTabs 之后 2000 字符」当窗口 ——
     往 renderTabs 里加东西（比如钉住的钉子）会把这个窗口挤破 */
  ok('标签节点接上 pointer 拖拽管线', /for \(const t of tabs\) \{[\s\S]*?attachTabDrag\(b, t\);/.test(app));
  ok('拆出去的窗口不写会话/草稿（那两份是主窗口的）',
    /function saveDraft\(\)\s*\{[\s\S]{0,240}if \(IS_TEAROFF\) return;/.test(app));
  ok('关掉拆出去的窗口是把标签交回去，不是丢掉',
    /if \(IS_TEAROFF\)\s*\{\s*await mergeAllToMain\(\);/.test(app));
  ok('主窗口退出时收掉拆出去的窗口', /closeTearoffWindows/.test(app));
  const rust = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');
  ok('新窗口的 label 必须进 capabilities（否则窗口 API 静默失败）',
    /"tearoff-\*"/.test(fs.readFileSync('src-tauri/capabilities/default.json', 'utf8')));
  ok('文件监听按窗口取并集，别让后调的顶掉先调的', /by_window/.test(rust));
  ok('探针的调试端口走 EZNOTEPAD_BROWSER_ARGS（WebView2 会忽略那个环境变量）',
    rust.includes('EZNOTEPAD_BROWSER_ARGS') && /fn app_context\(\)/.test(rust)
      && fs.readFileSync(new URL('../test/lib/appctl.mjs', import.meta.url), 'utf8').includes('EZNOTEPAD_BROWSER_ARGS'));
}

/* ---------- 钉住（ding）：关闭键让位、批量关闭绕开 ----------
   用户要的三条：「ding 住后就不显示关闭按钮」「关闭其他 / 左侧 / 右侧都不关
   ding 的标签」「本标签右键菜单只有非 ding 状态才能关闭自己」。

   麻烦在于「关闭」不止一个入口：× 按钮、中键、Ctrl+W、菜单「文件→关闭」最后
   全落到 closeTab 上，而批量关有三个方向。少挡一条，用户看到的就是「钉住了
   还是没了」。所以这里钉的是**口径只有一处**：closeTab 挡单关、closeMany 在
   入口滤掉、右键菜单的禁用态与 closeMany 用同一个判断。 */
{
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  const state = fs.readFileSync('src/js/state.js', 'utf8');
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const dictSrc = fs.readFileSync('src/js/i18n-dict-src.js', 'utf8');
  const dict = fs.readFileSync('src/js/i18n-dict.js', 'utf8');
  const rust = fs.readFileSync('src-tauri/src/lib.rs', 'utf8');

  ok('标签模型带 ding 字段，新建默认不钉',
    /quickNote: false,[\s\S]{0,420}ding: false,/.test(state));
  ok('钉住只有一个写入口，写完重画并落进会话',
    /function setDing\(id, on\) \{\n[\s\S]{0,240}t\.ding = !!on;\n  renderTabs\(\);\n  saveDraft\(\);/.test(app));
  ok('渲染签名带上钉住状态（少了它取消钉住不重画）',
    app.includes('${t.ding ? 1 : 0}') && app.includes("b.classList.add('ding')"));
  ok('钉住的标签不画关闭键，改画常驻的钉子',
    /if \(t\.ding\) \{\n\s*const pin[\s\S]{0,180}iconHTML\('pin'\)[\s\S]{0,620}\} else \{/.test(app));
  ok('closeTab 自己就挡住钉住的（中键 / Ctrl+W / 菜单「关闭」都走它）',
    /async function closeTab\(id\) \{[\s\S]{0,400}if \(t\.ding\) \{\n\s*toast\(tt\('「\{name\}」已钉住/.test(app));
  ok('批量关闭在入口处滤掉钉住的，内置手册照常可关',
    /const set = new Set\(ids\.filter[\s\S]{0,220}return t && !t\.ding;/.test(app));
  /* 滤了不照着用等于没滤：第一版就是这么过掉的（钉住了，点「关闭左侧」照样没） */
  ok('批量关闭遍历的是滤过的名单，不是原始 ids',
    app.includes('for (const id of set) removeTab(id)')
      && !app.includes('for (const id of ids) removeTab(id)'));
  ok('右键菜单的禁用态与 closeMany 同一口径（按 close-able 算，不按标签个数）',
    app.includes('const closableByBatch = (t) => !t.ding;')
      && app.includes('disabled: t.ding')
      && app.includes('disabled: !tabs.some((x) => x.id !== t.id && closableByBatch(x))')
      && app.includes('disabled: !tabs.slice(0, idx).some(closableByBatch)')
      && app.includes('disabled: !tabs.slice(idx + 1).some(closableByBatch)'));
  ok('文件菜单的「关闭标签」对钉住的也置灰（菜单里点了没反应最难受）',
    /const canCloseActive = \(\) => !!activeTab\(\) && !activeTab\(\)\.ding;/.test(app)
      && app.includes("disabled: () => !canCloseActive()"));
  ok('钉住进会话，重启后还在',
    app.includes('ding: !!t.ding,') && app.includes('t.ding = !!s.ding;'));
  ok('钉子与关闭键同宽，钉与不钉之间标签不跳',
    /\.tab-pin \{[^}]*width: 18px; height: 18px/.test(css)
      && /\.tab-close\s*\{[^}]*width:\s*18px;\s*height:\s*18px/.test(css));
  ok('钉子常驻显示（它要解释「为什么关不掉」，不能在悬停时才出现）',
    !/\.tab-pin[^,{]*\{[^}]*opacity: 0/.test(css) && css.includes('.tab-pin .ico'));
  ok('拖出成窗口时钉住跟着走',
    /ding: !!tab\.ding/.test(fs.readFileSync('src/js/tearoff.js', 'utf8'))
      && /#\[serde\(default\)\]\n\s*ding: bool,/.test(rust));
  ok('四条新词条都进了源字典与 8 语产物',
    ["'钉住标签'", "'取消钉住'", "'已钉住，右键可取消'", "'「{name}」已钉住，先取消钉住才能关闭'"]
      .every((k) => dictSrc.includes(k) && dict.includes(k)));
}

/* ---------- 内置使用手册 ----------
   一份随程序走的手册：没有磁盘路径，所以既不能「保存」，也不该进会话；
   只能在预览模式下读，但可以关闭，关掉后从「帮助」再开。 */
{
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  const state = fs.readFileSync('src/js/state.js', 'utf8');
  const manual = fs.readFileSync('src/js/manual.js', 'utf8');
  const dictSrc = fs.readFileSync('src/js/i18n-dict-src.js', 'utf8');
  const css = fs.readFileSync('src/styles.css', 'utf8');

  ok('标签模型有 builtin 字段，默认不是内置文档',
    /quickNote: false,[\s\S]{0,420}builtin: null,/.test(state));
  ok('内置文档的判定只有一处（字符串标记，不是布尔量）',
    app.includes('const isBuiltin = (t) => !!(t && t.builtin);')
      && app.includes("tabs.find((x) => x.builtin === 'manual')"));
  ok('手册以预览模式打开，并当场记成「不脏」',
    /newTab\(tt\('使用手册\.md'\), manualDoc\(getLang\(\)\), null, \{ builtin: 'manual', mode: 'preview' \}\)/.test(app)
      && app.includes('t.savedContent = t.content;'));
  ok('内置手册切不到编辑模式（能改就必然要问「存到哪儿」）',
    app.includes("if (isBuiltin(t) && mode !== 'preview')")
      /* ⛔ 提示必须无条件发：手册本身就是预览模式，一旦把 toast 塞进
         「t.mode !== 'preview'」的条件里就恒不触发，点了没反应也没解释。 */
      && !app.includes("if (t.mode !== 'preview') toast(tt('内置手册是只读的'))")
      && /if \(isBuiltin\(t\) && mode !== 'preview'\) \{\n\s*toast\(tt\('内置手册是只读的'\)\);/.test(app));
  ok('内置手册的模式下拉只有「预览」可点，另两项置灰并写明原因',
    app.includes('const ro = isBuiltin(t);')
      && app.includes("b.classList.toggle('disabled', ro ? m !== 'preview' : !allowed.includes(m));")
      && app.includes("if (ro && m !== 'preview') b.dataset.ro = '1';")
      && app.includes("if (b.dataset.ro) { toast(tt('内置手册是只读的')); return; }"));
  ok('可关闭：标签画正常 ×，closeTab / 批量关闭都不再拦手册',
    !app.includes("mark.className = 'tab-builtin'")
      && !css.includes('.tab-builtin')
      && !app.includes("toast(tt('内置手册不能关闭'))")
      && app.includes('return t && !t.ding;')
      && app.includes('const closableByBatch = (t) => !t.ding;'));
  ok('不进会话（没有路径，恢复时也认不出来）',
    app.includes('tabs.filter((t) => !t.quickNote && !isBuiltin(t))'));
  ok('首次开机自动开一次，之后只能从帮助菜单进',
    app.includes("if (!LS.get('manualSeen', false)) {")
      && app.includes("LS.set('manualSeen', true);")
      && app.includes('manual: openManual,')
      && app.includes("tt('使用手册')"));
  ok('九种语言都有手册正文',
    ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'fr', 'de', 'es', 'pt']
      .every((l) => new RegExp('^  \'?' + l + '\'?: `', 'm').test(manual)));
  ok('旧的欢迎文档已并入手册，不再有两份「首次启动」文案',
    !app.includes('welcomeDoc') && !fs.existsSync('src/js/welcome.js'));
  ok('手册的三条词条进了源字典（「不能关闭」已随可关闭一起删掉）',
    ["'使用手册'", "'使用手册.md'", "'内置手册是只读的'"]
      .every((k) => dictSrc.includes(k))
      && !dictSrc.includes("'内置手册不能关闭'"));
}

/* ---------- 文件查看器：纯逻辑 ---------- */
/* 体积格式化：不到 1 KB 按整数 B，之后一位小数；过 100 之后不再要小数
   （「1024.0 MB」那位小数没有任何信息量） */
eq('体积 0', sizeText(0), '0 B');
eq('体积 1023 字节', sizeText(1023), '1023 B');
eq('体积 1 KB', sizeText(1024), '1.0 KB');
eq('体积 1.5 KB', sizeText(1536), '1.5 KB');
eq('体积 1 MB', sizeText(1024 * 1024), '1.0 MB');
eq('体积过 100 收成整数', sizeText(150 * 1024 * 1024), '150 MB');
eq('体积 1 GB', sizeText(1024 ** 3), '1.0 GB');
eq('体积空值当 0', sizeText(null), '0 B');

/* 十六进制：一行 16 字节，地址 8 位大写十六进制，ASCII 侧栏不可见字符打点 */
{
  const bytes = new Uint8Array(18);
  bytes[0] = 0x4d; bytes[1] = 0x5a; bytes[15] = 0x90; bytes[16] = 0x41; bytes[17] = 0x00;
  const lines = hexDump(bytes).split('\n');
  eq('十六进制行数（18 字节 → 2 行）', lines.length, 2);
  ok('第一行地址是 00000000', lines[0].startsWith('00000000  '));
  ok('第一行含 MZ 的十六进制', lines[0].includes('4d 5a'));
  ok('第一行 ASCII 侧栏显示 MZ', lines[0].includes('|MZ'));
  ok('不可见字节（0x90）在 ASCII 栏打点', lines[0].includes('.') && lines[0].includes('|MZ'));
  ok('第二行地址是 00000010', lines[1].startsWith('00000010  '));
  eq('空输入不出行', hexDump(new Uint8Array(0)), '');
}

/* 归档列表分层：只显示当前这一层的直接子项，目录去重、目录排前面 */
{
  const entries = [
    { name: 'a.txt', size: 10, packed: 8, mtime: 0 },
    { name: 'sub/b.json', size: 20, packed: 12, mtime: 0 },
    { name: 'sub/deep/c.md', size: 30, packed: 15, mtime: 0 },
    { name: 'z.png', size: 40, packed: 40, mtime: 0 },
  ];
  eq('根层只出现 a.txt、sub/、z.png，且目录在最前',
    visibleEntries(entries, '', '').map((e) => e.name),
    ['sub/', 'a.txt', 'z.png']);
  eq('进 sub 后只出现 deep/ 与 b.json',
    visibleEntries(entries, 'sub/', '').map((e) => e.name),
    ['sub/deep/', 'sub/b.json']);
  eq('进 deep 后只有 c.md',
    visibleEntries(entries, 'sub/deep/', '').map((e) => e.name),
    ['sub/deep/c.md']);
  eq('筛选只看这一层', visibleEntries(entries, '', 'z').map((e) => e.name), ['z.png']);
  eq('筛选大小写不敏感', visibleEntries(entries, '', 'A.TXT').map((e) => e.name), ['a.txt']);
  eq('没有匹配就是空', visibleEntries(entries, '', 'nope').length, 0);
  eq('前缀不匹配的条目被丢掉', visibleEntries(entries, 'other/', '').length, 0);
}

/* 面包屑：每段带着累积前缀，点哪一段都能回去 */
eq('面包屑三段', crumbsOf('a/b/c.txt'), [
  { label: 'a', prefix: 'a/' },
  { label: 'b', prefix: 'a/b/' },
  { label: 'c.txt', prefix: 'a/b/c.txt/' },
]);
eq('面包屑空路径', crumbsOf(''), []);

/* 哪些压缩格式能在程序里浏览。这份白名单同时决定 openPath 是「直接开」还是
   「先问一句要不要交系统」，所以只认 media.rs 真能解的那三种。 */
ok('zip 能浏览', canBrowseArchive({ kind: 'archive', format: 'zip' }));
ok('tar 能浏览', canBrowseArchive({ kind: 'archive', format: 'tar' }));
ok('tar.gz（探测成 gz）能浏览', canBrowseArchive({ kind: 'archive', format: 'gz' }));
ok('格式大小写不敏感', canBrowseArchive({ kind: 'archive', format: 'ZIP' }));
ok('7z 不能浏览（要走「问一句」）', !canBrowseArchive({ kind: 'archive', format: '7z' }));
ok('rar 不能浏览', !canBrowseArchive({ kind: 'archive', format: 'rar' }));
ok('图片不是压缩包', !canBrowseArchive({ kind: 'image', format: 'zip' }));
ok('没有探测结果时不能浏览', !canBrowseArchive(null));

/* ---------- 查看器的边界：只内嵌「打开只为看」的两类 ----------
   用户口径：音视频 / 字体 / 二进制不用内嵌，交系统程序（先提示再打开）。
   这条边界是产品决定，落在一处 if 上，坏了不会有任何报错 —— 所以在这里钉住。
   留着的两类各有理由：图片要即时的缩放与棋盘透明底；压缩包要「不落盘先看一眼」。 */
{
  const app = fs.readFileSync(new URL('../src/js/app.js', import.meta.url), 'utf8');
  const viewerSrc = fs.readFileSync(new URL('../src/js/viewer.js', import.meta.url), 'utf8');
  ok('音视频先问一句再交系统',
    app.includes("if (kind === 'audio' || kind === 'video') return askSystemOpen(path, 'media').then(() => null);"));
  ok('字体先问一句再交系统',
    app.includes("if (kind === 'font') return askSystemOpen(path, 'font').then(() => null);"));
  ok('PDF（哪怕是改过扩展名、靠魔数认出来的）也走 PDF 那条文案',
    app.includes("if (kind === 'pdf') return askSystemOpen(path, 'pdf').then(() => null);"));
  ok('其余非文本（二进制）先问一句，不建空查看器',
    app.includes("if (info && !info.text) return askSystemOpen(path, 'binary').then(() => null);"));
  ok('图片仍然进内置查看器',
    app.includes("if (kind === 'image') return newViewerTab(info);"));
  ok('压缩包仍是「能解就开、解不了先问」',
    app.includes("return viewer.canBrowseArchive(info) ? newViewerTab(info) : askSystemOpen(path, 'archive').then(() => null);"));
  ok('查看器里只剩图片与压缩包两条画法',
    !/paintMedia|paintFont|paintBinary/.test(viewerSrc)
      && viewerSrc.includes('function paintImage(') && viewerSrc.includes('function paintArchive('));
  ok('把交系统当默认值的那一刻不存在（别把图片也顺手交出去）',
    !app.includes("if (info && !info.text) return newViewerTab(info);"));
  ok('三条新文案都进了源字典',
    ["'本程序不内置音视频播放器。'", "'本程序不内置字体预览。'", "'本程序不显示二进制文件的内容。'"]
      .every((k) => fs.readFileSync('src/js/i18n-dict-src.js', 'utf8').includes(k)));
}

/* SVG 的双身份判定（「源码 ↔ 图片」靠它分流）。
   ⛔ 不能用 detectKind/kind 判：svg 和 xml 同属语言表里那一条，kind 都是 code，
   拿 kind 判会把每个 .xml 都当 SVG 渲染成图。 */
ok('小写 .svg 认得出', isSvgName('a.svg'));
ok('大写 .SVG 也认得出', isSvgName('LOGO.SVG'));
ok('带点带空格的文件名', isSvgName('my icon.v2.svg'));
ok('xml 不是 svg', !isSvgName('a.xml'));
ok('.svgz 不是 .svg（压缩过的要另走一条路）', !isSvgName('a.svgz'));
ok('svg 在中间不算', !isSvgName('a.svg.bak'));
ok('没有文件名', !isSvgName(''));
ok('null 不炸', !isSvgName(null));

/* ---------- 文档排版：块对齐 / 图片对齐 / 行内颜色与字号 ----------
   这三样都不是标准 Markdown，是「在别的编辑器里尽量少留残渣」的扩展。
   测试守两件事：
     ① 语法能往返（写进文件 → 读出来还是同一个意思）；
     ② 白名单不能被人从文档绕过（一篇来路不明的 .md 不该能往 DOM 里塞东西）。 */

/* 块尾属性：标题与段落各一条，锚点必须不含属性 */
const hc = renderMarkdown('## 居中的标题 {.center}');
ok('标题带 {.center} 渲染成居中', hc.includes('style="text-align:center"'));
ok('属性不进标题文字', hc.includes('>居中的标题</h2>'));
ok('锚点也不含属性', hc.includes('id="居中的标题"'));
ok('段落块尾属性', renderMarkdown('一段话 {.right}').includes('<p style="text-align:right">一段话</p>'));
ok('只有最后一行才算属性', renderMarkdown('第一行 {.center}\n第二行').includes('{.center}'));
eq('splitBlockAlign 摘属性', splitBlockAlign('标题 {.center}').text, '标题');
eq('splitBlockAlign 无属性', splitBlockAlign('标题').align, '');

/* 图片：尺寸与对齐共用 alt 后缀，对齐排在尺寸后面 */
eq('图片尺寸（回归）', splitImgAlt('图|300x200').width, 300);
eq('图片对齐单独写', splitImgAlt('图|center').align, 'center');
eq('图片尺寸 + 对齐', [splitImgAlt('图|300|center').width, splitImgAlt('图|300|center').align].join(','), '300,center');
eq('对齐关键词大小写不敏感', splitImgAlt('图|CENTER').align, 'center');
ok('居中图片用自动外边距（不用 text-align）',
  renderMarkdown('![图|300|center](a.png)').includes('display:block;margin-left:auto;margin-right:auto'));

/* 行内颜色 / 字号：白名单 */
eq('颜色放行', sanitizeSpanStyle('color:#ce2c31'), 'color:#ce2c31');
eq('字号放行', sanitizeSpanStyle('font-size:17px'), 'font-size:17px');
eq('两样一起', sanitizeSpanStyle('color:#ce2c31;font-size:17px'), 'color:#ce2c31;font-size:17px');
eq('不认识的属性丢掉', sanitizeSpanStyle('color:red;background:url(x)'), 'color:red');
eq('!important 整条拒绝', sanitizeSpanStyle('color:red !important'), '');
eq('字号非 px 拒绝', sanitizeSpanStyle('font-size:2em'), '');
eq('字号越界拒绝', sanitizeSpanStyle('font-size:200px'), '');
ok('渲染出真 span', /<span style="color:#ce2c31[^"]*">红<\/span>/.test(renderMarkdown('<span style="color:#ce2c31">红</span>')));
ok('span 里的粗体照常解析', renderMarkdown('<span style="color:#ce2c31">**红粗**</span>').includes('<strong>红粗</strong>'));
eq('非白名单值不还原成标签', wrapInlineSpans('&lt;span style=&quot;font-size:2em&quot;&gt;x&lt;/span&gt;'),
  '&lt;span style=&quot;font-size:2em&quot;&gt;x&lt;/span&gt;');

/* 安全：来路不明的文档不能变成 DOM */
ok('script 原样转义', !/<script/i.test(renderMarkdown('<script>alert(1)</script>')));
ok('iframe 原样转义', !/<iframe/i.test(renderMarkdown('<iframe src="x"></iframe>')));
ok('事件属性不生效', !/<img[^>]+onerror/i.test(renderMarkdown('<img src=x onerror=alert(1)>')));
ok('未闭合 span 整段降级', !/<span style/.test(renderMarkdown('<span style="color:red">后面的文字')));
ok('被拒的开标签不带出孤立闭标签', !/<\/span>/.test(renderMarkdown('<span style="font-size:200px">x</span>')));

/* 大纲：带对齐的标题，锚点文字要和对齐无关 */
eq('大纲不含对齐属性', outlineFromMarkdown('## 标题 {.center}').map((x) => x.text).join('|'), '标题');

/* 深色主题的提亮版：同色相、只抬亮度，且抬到深色纸面上够看 */
const dkRed = darkVariant('#ce2c31');
ok('深色版是合法 hex', /^#[0-9a-f]{6}$/.test(dkRed), dkRed);
ok('深色版比原色亮', parseInt(dkRed.slice(1), 16) > parseInt('ce2c31', 16), dkRed);
eq('同一原色只算一次（缓存）', darkVariant('#ce2c31'), dkRed);
eq('命名色也能提亮', /^#[0-9a-f]{6}$/.test(darkVariant('#ff0000')), true);
ok('渲染时带 --dk', /--dk:#[0-9a-f]{6}/.test(renderMarkdown('<span style="color:#ce2c31">x</span>')));
ok('--dk 不进文件（白名单不认它）', sanitizeSpanStyle('color:#ce2c31;--dk:#ff4249') === 'color:#ce2c31');

/* ---------- 空文档提示（源码级不变量 111） ----------
   新建 md 后那一行「输入 / 唤起块菜单，或直接开始写」原来只在 flush() 里摘：
   打字路径走 queueFlush（停手 400ms 才落账），连续打字时计时器被一路重置，
   提示跟正在打的字叠在一起好几秒。现在每次 input 先同步一次 syncEmptyHint()，
   并且它不能因「空状态没变」提前返回（块被规则换成新元素时 data-ph 要补上）。 */
{
  const wys = fs.readFileSync('src/js/wysiwyg.js', 'utf8');
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const inAt = wys.indexOf('  onInput() {');
  const inBody = wys.slice(inAt, wys.indexOf('  /**\n   * 输入路径的 flush', inAt));
  const syncAt = inBody.indexOf('this.syncEmptyHint();');
  const compAt = inBody.indexOf('if (this.composing) return;');
  ok('onInput 在 composing 早退之前就同步空文档提示（每键即时退场）',
    inAt > 0 && syncAt > 0 && compAt > syncAt);
  const sbAt = wys.indexOf('  syncEmptyHint() {');
  const sb = wys.slice(sbAt, wys.indexOf('  /* ---------------- DOM 规范化', sbAt));
  ok('syncEmptyHint 不因「空状态没变」提前返回，data-ph 与当前块保持自洽',
    sbAt > 0 && !sb.includes('if (empty === had) return;')
      && sb.includes('if (only.dataset.ph !== ph) only.dataset.ph = ph;'));
  ok('提示层仍是 attr(data-ph) 的 ::before，摘掉 class 就消失',
    css.includes('content: attr(data-ph);') && css.includes('.wysiwyg.w-empty-doc > .w-block::before'));
}

/* ---------- 对比窗口：只看差异空态 / 编辑补行（源码级不变量 111、112） ----------
   用户报的两个现象：① 全选粘贴后左边上面几行不显示，滚一下又出现；
   ② 两侧内容完全一致时勾「只看差异」，正文没有消失。 */
{
  const cmp = fs.readFileSync('src/js/compare.js', 'utf8');
  const cmpHtml = fs.readFileSync('src/compare.html', 'utf8');
  const cmpCss = fs.readFileSync('src/css/compare.css', 'utf8');

  /* ① 编辑态光标行仍在视口内时不许直接 return：视口滚到未渲染区要 growRows 补行 */
  const activeAt = cmp.indexOf('const active = document.activeElement;');
  const activeBlock = cmp.slice(activeAt, cmp.indexOf('S.sig[side] = sig;', activeAt));
  ok('renderRows 编辑态不再早退：缺行时用 growRows 补齐',
    activeAt > 0 && !/if \(ai >= first && ai <= last\) return;/.test(activeBlock)
      && /if \(ai >= first && ai <= last\) \{/.test(activeBlock)
      && /growRows\(side, first, last\);/.test(activeBlock));

  /* ② buildView：去掉「没有差异块就铺回全文」的短路；空白起点/单行空文件豁免 */
  const bvAt = cmp.indexOf('function buildView() {');
  const bv = cmp.slice(bvAt, cmp.indexOf('/** 模型行下标 → 屏幕行位', bvAt));
  ok('buildView 不再因「没有差异块」把全文铺回来',
    bvAt > 0 && !bv.includes('!S.blocks.length)') && !/blocks\.length[\s\S]{0,30}new Array/.test(bv));
  ok('buildView 只在仍有差异块时钉住光标行', bv.includes('S.edit && S.blocks.length && S.pin >= 0'));
  ok('buildView 豁免空白起点/单行空文件，留住编辑入口',
    bv.includes("isBlankSide('l') && isBlankSide('r')") && bv.includes('total <= 1'));
  ok('buildView 把查找命中连同上下文露出', /S\.find\.on && c[\s\S]{0,80}markAround\(c\.mi\)/.test(bv));

  /* 空态提示 DOM 与开关 */
  ok('compare.html 有空态提示与「显示全部内容」按钮',
    /id="emptyState"[^>]*hidden/.test(cmpHtml) && cmpHtml.includes('id="emptyShowAll"')
      && cmpHtml.includes('data-i18n="两侧内容完全一致"'));
  ok('render 按「视图为空且模型非空」开关空态提示',
    /emptyEl\.hidden = !\(S\.view\.length === 0 && S\.rows\.length > 0\)/.test(cmp));
  ok('空态按钮关掉只看差异并聚焦左侧第一行',
    /emptyShowAll\.onclick = \(\) => \{[\s\S]{0,260}S\.opt\.collapse = false[\s\S]{0,260}focusAt\('l', 1, 0\)/.test(cmp));
  ok('空态下全选仍能展开：不拿「有差异块」或「视图非空」当前提',
    /function selectAllSide\(side\) \{[\s\S]*?if \(!side \|\| !S\.rows\.length\) return;[\s\S]*?if \(S\.opt\.collapse\) \{/.test(cmp));
  ok('空态样式只盖正文、按钮仍可点',
    /\.cmp-empty \{[\s\S]{0,320}pointer-events: none;/.test(cmpCss)
      && /\.cmp-empty\[hidden\] \{ display: none; \}/.test(cmpCss)
      && /\.cmp-empty \.cmp-btn \{[^}]*pointer-events: auto;/.test(cmpCss));

  /* ③ 制表符按 4 列制表位算（与 CSS tab-size 配套） */
  ok('制表符按 4 列制表位算（unitsOf）',
    /const TAB_UNITS = 4;/.test(cmp) && /c === 9/.test(cmp));
  ok('.cmp-tx 的 tab-size 与 TAB_UNITS 一致', /\.cmp-tx \{[^}]*tab-size: 4;/.test(cmpCss));

  /* ④ IME 组字期间不重建宿主、不吃结构键 / 全局快捷键 */
  ok('组字期间 onInput 只记 pending 不排防抖', /if \(composing \|\| e\.isComposing\) return;/.test(cmp));
  ok('组字开始/结束事件成对绑定，结束兜底提交',
    /compositionstart[\s\S]{0,160}compositionend[\s\S]{0,220}commitPending\(\)/.test(cmp));
  ok('onKey 与全局快捷键都不吃组字中的按键',
    /function onKey\(e\) \{[\s\S]{0,260}if \(e\.isComposing \|\| e\.keyCode === 229\) return;/.test(cmp)
      && /tag === 'INPUT' \|\| tag === 'TEXTAREA'\) return;[\s\S]{0,160}if \(e\.isComposing\) return;/.test(cmp));

  /* ⑤ 右键菜单：右键不破坏跨行选区；粘贴不靠 execCommand('paste') */
  ok('右键按下不恢复 contenteditable（保住跨行选区）',
    /cv\.addEventListener\('mousedown', \(e\) => \{[\s\S]{0,320}if \(e\.button !== 0\) return;/.test(cmp));
  ok('右键「粘贴」走异步剪贴板带超时兜底，失败明确提示 Ctrl+V',
    /navigator\.clipboard\.readText\(\)/.test(cmp) && /toast\(tt\('请按 Ctrl\+V 粘贴'\)\)/.test(cmp)
      && !/clip\('paste'\)/.test(cmp));
  ok('Shift+Tab 反缩进一级', /if \(e\.shiftKey\) unindent\(side, p\.line - 1, p\.col\);/.test(cmp));
  ok('空态标题与状态栏同一口径（忽略空白/大小写时不说逐字一致）',
    /const emptyT = document\.querySelector\('#emptyState \.cmp-empty-t'\);[\s\S]{0,160}emptyT\.textContent = same && hidden \? verdict/.test(cmp));
}

/* ---------- 列表子内容块 lc 的对齐（源码级不变量） ----------
   用户反馈：子内容正文对齐到了列表行头，而不是「序号后面的正文」。
   lc 的 padding-left 必须 = .w-li 的层缩进（1.15em + indent*1.55em）
   + 标记列（min-width 1.15em × 字号 .96em）+ 间隙 8px。 */
{
  const css = fs.readFileSync('src/styles.css', 'utf8');
  const lcRule = (css.match(/\.wysiwyg \.w-lc \{[^}]*\}/) || [''])[0];
  ok('lc 正文缩进含标记列与间隙（对齐序号后的正文，不是行头）',
    /padding-left:\s*calc\(\s*1\.15em \+ 1\.15em \* \.96 \+ 8px \+ var\(--li-indent, 0\) \* 1\.55em\s*\)/.test(lcRule));
  ok('lc 的对齐公式与 .w-li / .w-li-marker 的实际尺寸一致',
    /\.wysiwyg \.w-li \{[^}]*padding-left:\s*calc\(1\.15em \+ var\(--li-indent, 0\) \* 1\.55em\)/.test(css)
      && /\.wysiwyg \.w-li-marker \{[^}]*min-width:\s*1\.15em[^}]*font-size:\s*\.96em/.test(css)
      && /\.wysiwyg \.w-li \{[^}]*gap:\s*8px/.test(css));
}

/* ---------- 对比窗口：大文件上限与减负（源码级不变量） ----------
   用户反馈「限制文件大小 10MB 不太合理」。上限从 8MB / 5 万行提到 128MB / 100 万行
   （Beyond Compare 文本比较官方上限 500MB），并顺手把撑不住的大文件热点减负。 */
{
  const cmp = fs.readFileSync('src/js/compare.js', 'utf8');
  const diff = fs.readFileSync('src/js/diff.js', 'utf8');
  ok('对比上限：单文件 128MB / 100 万行',
    /const MAX_BYTES = 128 \* 1024 \* 1024;/.test(cmp) && /const MAX_LINES = 1_000_000;/.test(cmp));
  ok('对比上限：超限仍是先问大小不读 + 行数超限不加载',
    cmp.includes('if (size > MAX_BYTES)') && cmp.includes('if (lines.length > MAX_LINES)'));
  ok('行号索引是 Int32Array（不再用 Map）',
    /lineRow: \{ l: new Int32Array\(0\), r: new Int32Array\(0\) \}/.test(cmp)
      && /lrL\[row\.l\.no\] = i;/.test(cmp) && !/S\.lineRow\[side\]\.get/.test(cmp));
  ok('严格比对在 recompute 里算一次，updateStats 不再重算',
    /S\.strictDiff = 0;/.test(cmp)
      && /if \(!sameRaw\) \{[\s\S]{0,120}S\.strictDiff = raw\.add \+ raw\.del \+ raw\.chg;/.test(cmp)
      && !/diffStats\(buildSideBySide\(S\.sides\.l\.lines/.test(cmp));
  ok('撤销快照按引用预算收紧大文档步数（小文档仍 120）',
    /8_000_000/.test(cmp) && /Math\.min\(120,/.test(cmp) && /st\.undo\.length > maxSteps/.test(cmp));
  ok('diff：行驻留整数 id + 锚点计数表 TypedArray 复用',
    /const ids = new Map\(\);/.test(diff) && /new Int32Array\(next\)/.test(diff) && /touchedA/.test(diff));
  ok('diff：大段追加不用 push(...arr)（几十万条会 RangeError）',
    /function appendOps\(dst, src\)/.test(diff) && !/ops\.push\(\.\.\.lcsOps/.test(diff));
  ok('unitsOf 纯 ASCII 快路径（50MB 文件宽度计算从数秒降到一次扫描）',
    /const ASCII_FAST = \/\^\[\\x20-\\x7e\]\*\$\/;/.test(cmp) && /if \(ASCII_FAST\.test\(s\)\) return s\.length;/.test(cmp));
}
{
  const A = ['头', '尾'];
  const B = ['头', ...Array.from({ length: 150000 }, (_, i) => `插 ${i}`), '尾'];
  const ops = diffLines(A, B, { ignoreWS: true });
  eq('大插入（15 万行）不触发参数上限', ops.filter((o) => o.type === 'add').length, 150000);
  eq('大插入两侧公共行保留', ops.filter((o) => o.type === 'same').length, 2);
}

/* ---------- 2.2.15：右键剪贴板 / 文件树展开记忆 / 对比关窗不提示（源码级不变量） ---------- */
{
  const app = fs.readFileSync('src/js/app.js', 'utf8');
  const ft = fs.readFileSync('src/js/filetree.js', 'utf8');
  const st = fs.readFileSync('src/js/state.js', 'utf8');
  const cmp = fs.readFileSync('src/js/compare.js', 'utf8');
  const cmpHtml = fs.readFileSync('src/compare.html', 'utf8');
  const cmpCss = fs.readFileSync('src/css/compare.css', 'utf8');
  ok('所见即所得右键菜单有剪贴板一行（剪切 / 复制 / 粘贴，走 commands，先还原菜单保存的选区）',
    /\{ lead: tt\('剪贴板'\), row: \[[\s\S]{0,300}\{ label: tt\('剪切'\), shortcut: 'Ctrl\+X', action: clip\('cut'\) \}[\s\S]{0,200}\{ label: tt\('复制'\), shortcut: 'Ctrl\+C', action: clip\('copy'\) \}[\s\S]{0,200}\{ label: tt\('粘贴'\), shortcut: 'Ctrl\+V', action: clip\('paste'\) \}/.test(app)
      && /const clip = \(cmd\) => \(\) => \{[\s\S]{0,180}restoreRange\(wysMenuRange\)[\s\S]{0,80}commands\[cmd\]\(\)/.test(app));
  ok('文件树展开状态存进设置；没有记录时整棵树默认折叠（根不再一律展开）',
    /treeExpanded: \[\]/.test(st)
      && /onExpandedChanged: \(paths\) => \{[\s\S]{0,120}settings\.treeExpanded = paths\.slice\(\);/.test(app)
      && /tree\.setExpanded\(settings\.treeExpanded \|\| \[\]\);/.test(app)
      && /tree\.setRoots\(settings\.folders \|\| \[\], \{ expandRoots: false \}\)/.test(app)
      && /if \(expandRoots\) for \(const s of next\) this\.expanded\.add\(s\);/.test(ft));
  ok('对比窗口关闭不提示保存（确认条 DOM / 样式 / onCloseRequested 守卫全部移除）',
    !/onCloseRequested|forceClosing|dirtySides|showCloseConfirm|confirmSave/.test(cmp)
      && !/cmp-confirm|id="confirm|confirmSave|confirmDrop/.test(cmpHtml)
      && !/\.cmp-confirm/.test(cmpCss)
      && /\$\('wclose'\)\.onclick = \(\) => w\.close\(\);/.test(cmp));
}

/* ---------- 汇总 ---------- */
const fail = out.filter((r) => !r.ok);
out.forEach((r) => {
  if (r.ok) console.log('  ok   ' + r.name);
  else console.log('  FAIL ' + r.name + '\n         实际: ' + JSON.stringify(r.got) + '\n         期望: ' + JSON.stringify(r.want));
});
console.log(`\n${out.length - fail.length}/${out.length} 通过`);
process.exit(fail.length ? 1 : 0);

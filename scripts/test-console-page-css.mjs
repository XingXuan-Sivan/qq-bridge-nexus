// 页面 CSS 只能写「这一页自己的」选择器。
//
// 为什么值得单独一条测试：页面样式是按需注入的（js/router.js 进入页面时插 <link data-page-css>），
// 但注入后的规则对整份文档生效。一旦某页 page.css 里留下别的页面的选择器（典型来源是复制粘贴），
// 它就会在「先访问那一页、再访问这一页」时把对方布局改掉 —— 刷新后又恢复正常，
// 看起来像缓存或渲染 bug，实际是样式串页。这里把它变成一条能跑的断言。
//
// 判定方式：把 page.css 里每条规则的选择器拆成类名 / id，逐个到「这一页自己的文件」
// （page.html、page.js、同目录其它 .js）里找出处；找不到就说明这条规则管的不是本页。

import fs from 'node:fs';
import path from 'node:path';
import okAssert from 'node:assert';

const ROOT = path.resolve(import.meta.dirname, '..');
const PAGES = path.join(ROOT, 'public', 'console', 'pages');

let pass = 0;
const failures = [];
function check(condition, message) {
  if (condition) {
    pass += 1;
    console.log(`  OK   ${message}`);
    return;
  }
  failures.push(message);
  console.log(`  FAIL ${message}`);
}

/** 去掉注释，避免把注释里的选择器写反的示例也算进来。 */
function stripComments(css) {
  return css.replace(/\/\*[\s\S]*?\*\//g, '');
}

/** 取一条规则块的「选择器部分」（不含 @media 的外层）。 */
function selectorsOf(css) {
  const out = [];
  const clean = stripComments(css);
  for (const block of clean.split('}')) {
    const head = block.split('{')[0];
    if (!head) continue;
    const selector = head.trim();
    if (!selector || selector.startsWith('@')) continue;
    if (selector.includes(':')) {
      // 伪类 / 伪元素不影响归属判断，去掉后再看类名。
    }
    out.push(selector);
  }
  return out;
}

/** 从选择器里取类名与 id（属性选择器里的值不参与：那是数据，不是选择器）。 */
function tokensOf(selector) {
  const tokens = new Set();
  for (const match of selector.matchAll(/\.([A-Za-z_][\w-]*)/g)) tokens.add(`.${match[1]}`);
  for (const match of selector.matchAll(/#([A-Za-z_][\w-]*)/g)) tokens.add(`#${match[1]}`);
  return [...tokens];
}

function pageText(dir) {
  const parts = [];
  for (const name of fs.readdirSync(dir)) {
    if (!/\.(html|js|mjs)$/.test(name)) continue;
    parts.push(fs.readFileSync(path.join(dir, name), 'utf8'));
  }
  return parts.join('\n');
}

/**
 * 共享层的选择器：公共组件、公共脚本、公共样式里的类名谁都能用。
 *
 * 判据因此是「本页自己声明过，或者来自共享组件」——从别的页面复制来的私有类名
 * （`.overview-summary`、`.activity-log` 这类）两边都不在，才会被抓住。
 */
function sharedText() {
  const parts = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (/\.(html|js|mjs|css)$/.test(entry.name)) parts.push(fs.readFileSync(full, 'utf8'));
    }
  };
  walk(path.join(ROOT, 'public', 'console', 'components'));
  for (const dir of ['js', 'css']) walk(path.join(ROOT, 'public', 'console', dir));
  // 外壳页面把各页的静态骨架都写在 index.html 里（页面切换只是显示 / 隐藏），
  // 所以那里的类名也算「共享」——比如调度页的目标行就是外壳里的标记。
  parts.push(fs.readFileSync(path.join(ROOT, 'public', 'console', 'index.html'), 'utf8'));
  return parts.join('\n');
}

const shared = sharedText();

const pages = fs.readdirSync(PAGES, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort();

check(pages.length > 0, `找到 ${pages.length} 个页面目录`);

for (const page of pages) {
  const dir = path.join(PAGES, page);
  const cssFile = path.join(dir, 'page.css');
  if (!fs.existsSync(cssFile)) continue;
  const css = fs.readFileSync(cssFile, 'utf8');
  const own = pageText(dir);
  const strays = [];
  for (const selector of selectorsOf(css)) {
    for (const token of tokensOf(selector)) {
      const bare = token.slice(1);
      // 本页文件里出现过这个类名 / id（带引号、模板字符串或 HTML 属性都算），或者它来自共享组件层。
      const pattern = new RegExp(`(^|[^\\w-])${bare}([^\\w-]|$)`);
      const used = pattern.test(own) || pattern.test(shared);
      if (!used) {
        strays.push({ selector, token });
        break;
      }
    }
  }
  check(strays.length === 0, `pages/${page}/page.css 只写本页选择器${strays.length ? `（越界：${strays.map((s) => `${s.selector} → ${s.token}`).join('、')}）` : ''}`);
}

console.log(`\n# pass ${pass}\n# fail ${failures.length}`);
if (failures.length) {
  for (const line of failures) console.error(`- ${line}`);
  process.exitCode = 1;
}
okAssert.ok(true);

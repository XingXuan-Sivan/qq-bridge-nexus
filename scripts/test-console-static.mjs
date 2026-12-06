// 控制台静态校验：在无法跑 Playwright 的环境里，替代性地检查 HTML/JS 结构契约。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
// 独立发语音工具在仓库上一级（不在本仓库里）：位置解析与"不在时怎么跳过"走共享口径。
import { hasVoiceTool, skipVoiceTool, voiceToolPath } from './voice-tool-locator.mjs';

import { consolePageDirs, readConsoleSource } from './console-source.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = readConsoleSource(ROOT);

let bad = 0;
const ok = (cond, name, extra = '') => {
  if (cond) console.log(`  OK   ${name}${extra ? ' — ' + extra : ''}`);
  else { bad++; console.log(`  FAIL ${name}${extra ? ' — ' + extra : ''}`); }
};

console.log('## 元素 ID');
const ids = [...html.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
ok(dups.length === 0, 'ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);

console.log('## 视图 / 页面契约');
// 侧栏导航现在只有一份数据源 js/nav.js 的 BUILTIN_NAV（插件项在它之后按 ui.menus 追加），
// index.html 里不再有静态按钮，所以断言改读 nav.js 的字面量。
const navSource = fs.readFileSync(path.join(ROOT, 'public', 'console', 'js', 'nav.js'), 'utf8');
const navStart = navSource.indexOf('export const BUILTIN_NAV = [');
const navLiteral = navSource.slice(navStart, navSource.indexOf('\n];', navStart));
const navItems = [...navLiteral.matchAll(
  /\{\s*view:\s*'([a-z0-9-]+)',\s*group:\s*'([a-z]+)',\s*label:\s*'[^']*',\s*icon:\s*'[^']*',\s*order:\s*(\d+)/g,
)].map((m) => ({ view: m[1], group: m[2], order: Number(m[3]) }));
ok(navItems.length === 12, '导航数据源可解析', `读到 ${navItems.length} 项`);
const views = navItems.map((item) => item.view).sort();
const pages = [...new Set([...html.matchAll(/data-page="([a-z0-9-]+)"/g)].map((m) => m[1]))].sort();
// 插件页的容器由 app.js 按 /api/plugins 运行时注册，静态页面里没有它们。
ok(JSON.stringify(views) === JSON.stringify(pages),
  '每个静态导航都有同名页面（插件页由运行时注册）',
  `导航 ${views.length} 个 / 页面 ${pages.length} 个`);
const groupOrder = [...new Set(navItems.map((item) => item.group))];
const groupLabels = groupOrder.map((key) => ({ admin: '管理', chat: '聊天行为', ext: '扩展' })[key]);
ok(JSON.stringify(groupLabels) === JSON.stringify(['管理', '聊天行为', '扩展']),
  '导航按三组排列', groupLabels.join(' → '));
ok(JSON.stringify(navItems.map((item) => item.view)) === JSON.stringify([
  'overview', 'sessions', 'config', 'platforms', 'operations',
  'prompt-blocks', 'persona', 'scheduler',
  'plugins', 'skills', 'mcp', 'commands'
]), '导航顺序固定（12 项）', navItems.map((item) => item.view).join(', '));
// 组内 order 必须严格递增，插件项才能稳定地落在系统项之间或之后。
const orderOk = groupOrder.every((group) => {
  const orders = navItems.filter((item) => item.group === group).map((item) => item.order);
  return orders.every((value, index) => index === 0 || value > orders[index - 1]);
});
ok(orderOk, '组内 order 递增（插件项按 order 插入）');
ok(!/nav-group/.test(html), '导航不再用折叠分组');
ok(!/data-view="actions"/.test(html) && !/data-page="actions"/.test(html), '导航与容器都不再有动作页');

console.log('## JS 语法');
// 控制台脚本已全部外置为 ES 模块，index 里不再有内联 <script>，
// 所以这里直接把每个模块复制成 .mjs 后交给 node --check 解析（import/export 用 new Function 解析不了）。
{
  const jsDir = path.join(ROOT, 'public', 'console', 'js');
  const moduleFiles = [];
  const collect = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) collect(full);
      else if (entry.name.endsWith('.js')) moduleFiles.push(full);
    }
  };
  collect(jsDir);
  collect(path.join(ROOT, 'public', 'console', 'gate')); // 门页 gate.js（整页文档的普通脚本）
  let failing = '';
  for (const file of moduleFiles) {
    const temp = path.join(os.tmpdir(), `console-check-${path.basename(file, '.js')}-${process.pid}.mjs`);
    fs.copyFileSync(file, temp);
    const result = spawnSync(process.execPath, ['--check', temp], { encoding: 'utf8' });
    fs.rmSync(temp, { force: true });
    if (result.status !== 0) failing ||= `${path.relative(ROOT, file)}: ${(result.stderr || '').split('\n').slice(0, 2).join(' ')}`;
  }
  ok(!failing, '全部控制台模块语法可解析', failing || `${moduleFiles.length} 个文件`);
}

console.log('## 人格列表：工具栏 + 行内操作（P3）');
ok(/id="roleToolbar"/.test(html), '列表卡顶部挂了工具栏宿主');
ok(/tableToolbarHtml\(/.test(html) && /id: 'roleSearch'/.test(html) && /id: 'roleFilter'/.test(html) && /id="roleNew"/.test(html), '工具栏由表格组件生成（搜索 / 筛选 / 新建）');
ok(/data-act="default"/.test(html) && /data-act="restore"/.test(html) && /data-act="delete"/.test(html), '行内操作：设为默认 / 重置 / 删除');
ok(/function renderRoleList\(\)/.test(html), 'renderRoleList 已定义');
ok(/roleFilter === 'local'/.test(html) && /roleFilter === 'provider'/.test(html) && /roleFilter === 'cached'/.test(html), '筛选区分内部 / 外部 / 缓存');
ok(/roleQuery = e\.target\.value/.test(html), '搜索输入实时过滤');
ok(!/id="roleInput"/.test(html) && !/roleSuggest/.test(html), '旧的人格切换输入框与候选下拉已移除');
ok(!/roleDefaultsList/.test(html), '「恢复默认人格」独立面板已移除（并入列表行）');

console.log('## 语音图形界面的音量控件');
if (!hasVoiceTool()) {
  // 这一整段查的是独立工具自己的页面（voice.html），仓库里没有它。
  skipVoiceTool('voice.html 的音量控件断言（volRange/volLabel/volReset/normBox/loudnessSel/previewBtn、滑块范围、事件绑定、前端 JS 可解析）');
} else {
  const voice = fs.readFileSync(voiceToolPath('public', 'voice.html'), 'utf8');
  const ids = [...voice.matchAll(/\sid="([A-Za-z0-9_-]+)"/g)].map((m) => m[1]);
  const dups = [...new Set(ids.filter((v, i) => ids.indexOf(v) !== i))];
  ok(dups.length === 0, 'voice.html ID 唯一', dups.length ? `重复：${dups.join(', ')}` : `共 ${ids.length} 个`);
  for (const id of ['volRange', 'volLabel', 'volReset', 'normBox', 'loudnessSel', 'previewBtn']) {
    ok(ids.includes(id), `音量控件 ${id}`);
  }
  ok(/id="volRange"[^>]*min="10"[^>]*max="400"/.test(voice), '滑块范围 10%~400%');
  ok(/volRange'\)\.addEventListener\('input'/.test(voice), '滑块 input 事件已绑定');
  ok(/previewBtn'\)\.addEventListener/.test(voice), '试听按钮已绑定');
  ok(/api\/preview/.test(voice), '试听调 /api/preview（听处理后的效果）');
  ok(/body\.normalize = true/.test(voice) && /body\.volume = volValue\(\)/.test(voice), '发送时带上音量设置');
  const scripts = [...voice.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  try { new Function(scripts[0]); ok(true, 'voice.html 前端 JS 可解析'); }
  catch (e) { ok(false, 'voice.html 前端 JS 可解析', e.message); }
}

console.log('## fixture mock 覆盖');
const fixture = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui-fixture.mjs'), 'utf8');
ok(fixture.includes("case '/api/socialV2/voices'"), 'fixture mock 了 /api/socialV2/voices');
ok(fixture.includes("case '/api/voice/send'"), 'fixture mock 了 /api/voice/send');

console.log('## 路由与面包屑（B1–B3）');
ok(/PAGE_STORAGE_KEY/.test(html) && /sessionStorage\.getItem\(PAGE_STORAGE_KEY\)/.test(html) && /sessionStorage\.setItem\(PAGE_STORAGE_KEY/.test(html), '当前页写入 sessionStorage（刷新兜底）');
ok(/parsePageHash\(location\.hash\)/.test(html) && /readStoredPage\(\)/.test(html) && /normalizePageHash\(rawPage\)/.test(html), '首屏三层恢复：hash → sessionStorage → overview（旧 hash 先归一）');
ok(/export function parsePageHash\(hash\)/.test(html) && /export function onPageRoute\(page, fn\)/.test(html), '页面子路由：parsePageHash 与 onPageRoute 由路由器导出');
// 删页只允许「一次性重定向」：别名表就是全部兼容面，不允许长成第二套页面表。
ok(/const PAGE_ALIASES = Object\.freeze\(\{[\s\S]{0,300}?\}\)/.test(html) && !/behavior: 'platforms'/.test(html), '旧页面 id 的别名表里不再有 behavior → platforms');
const aliasBlock = html.match(/const PAGE_ALIASES = Object\.freeze\(\{([\s\S]*?)\}\);/)?.[1] ?? '';
const aliasTargets = [...aliasBlock.matchAll(/:\s*'([a-z0-9-]+)'/g)].map((m) => m[1]);
ok(aliasTargets.length > 0 && aliasTargets.every((id) => views.includes(id)), '别名表只登记已删页，目标都是现行页面', aliasTargets.join(' / ') || '没有别名');
ok(!views.includes('plans'), '运行方案页已退役（#plans 只走一次性别名）');
ok(/addEventListener\('hashchange'/.test(html) && /addEventListener\('popstate'/.test(html), 'hashchange 与 popstate 都监听');
ok(/function renderBreadcrumb\(page\)/.test(html) && /class="crumb-link"/.test(html) && /href="#overview"/.test(html), '面包屑父级是可点的链接');
ok(!/id="breadcrumbPage"/.test(html), '旧的纯文本面包屑 id 已移除');
ok(/function positionConsoleSearch\(\)/.test(html) && /document\.body\.appendChild\(searchResults\)/.test(html), '搜索候选挂到 body（脱离 page-heading 层叠上下文）');
ok(/\.search-results \{[\s\S]{0,240}?position:fixed/.test(html), '搜索候选改为 fixed 定位');

console.log('## 页面片段（运行总览 / 技能 / MCP / 管理行为 / 访问 / 二代仿真 / 一代仿真 / 定时任务 / 用量与花费 / 人格与角色 / 调试与运维 / 会话与审批）');
const pageDirs = consolePageDirs(ROOT);
const pilotIds = ['plugins', 'skills', 'mcp', 'commands', 'config', 'scheduler', 'persona', 'operations', 'sessions', 'overview', 'prompt-blocks', 'platforms'];
for (const id of pilotIds) {
  const page = pageDirs.find((entry) => entry.id === id);
  ok(!!page && !!page.html && !!page.css && !!page.js, `pages/${id}/ 有 page.html + page.css + page.js`);
  const fragment = page?.html ? fs.readFileSync(page.html, 'utf8') : '';
  const module = page?.js ? fs.readFileSync(page.js, 'utf8') : '';
  // 卡片已改为 JS 生成（cardHtml）：标题可以来自 page.js；两条满足其一即可。
  ok(/<h2[\s>]/.test(fragment) || /cardHtml\(/.test(module), `pages/${id}/page.html 或 page.js 提供卡片标题`);
  ok(/export function init\(/.test(module), `pages/${id}/page.js 导出 init()`);
  // 页面片段的根只有一个：布局由 main 的纵向流负责，片段不再参与任何隐式网格。
  ok(/^<!--[\s\S]*?-->\s*<div class="page">/.test(fragment.trimStart()) || /^<div class="page">/.test(fragment.trimStart()),
    `pages/${id}/page.html 以单根 .page 开头`);
  ok((fragment.match(/<div class="page">/g) ?? []).length === 1, `pages/${id}/page.html 只有一个 .page 根`);
  ok(!/page-stack|span-all|class="grid"/.test(fragment), `pages/${id}/page.html 不再使用 page-stack / span-all / grid`);
  // 静态内容卡允许手写 section.card（单卡片页面），但不允许附加任何栅格类。
  const handCards = [...fragment.matchAll(/class="(card[^"]*)"/g)].map((m) => m[1]);
  ok(handCards.every((value) => value === 'card'), `pages/${id}/page.html 手写卡片不带 span-all / 附加类（${handCards.join(' / ') || '无'}）`);
}

console.log('## 页面布局契约：section 是宿主，卡片在页面根里');
const layoutCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'css', 'layout.css'), 'utf8');
ok(!/class="grid"/.test(html), 'index.html 不再有历史遗留的 .grid 包裹层');
ok(/main > section\[data-page\] \{[\s\S]{0,120}?display:\s*flex/.test(layoutCss), 'main 下每个页面 section 是纵向 flex 宿主');
ok(/\.page,\s*\.stack-page \{[\s\S]{0,120}?display:\s*flex/.test(layoutCss), '.page / .stack-page 是纵向 flex 容器');
const layoutDecls = layoutCss.replace(/\/\*[\s\S]*?\*\//g, '');
ok(!/page-stack/.test(layoutDecls) && !/span-all/.test(layoutCss), 'layout.css 不再出现 page-stack / span-all');
ok(!/display:\s*contents/.test(layoutCss), 'layout.css 不再用 display:contents 让片段参与外壳栅格');
const embedRule = /body\.console-embed\s*\{([^}]*)\}/.exec(layoutDecls)?.[1] ?? '';
ok(embedRule && !/display:\s*grid/.test(embedRule) && !/grid-template/.test(embedRule) && !/\bgap\s*:/.test(embedRule),
  'console-embed 是零布局容器：不复用外壳栅格、不设间距');
ok(!/body\.console-embed\s*>\s*\*/.test(layoutDecls), 'console-embed 不规定插件页子元素布局');
const cardJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'card', 'card.js'), 'utf8');
const formJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'form', 'form.js'), 'utf8');
ok(!/span-all/.test(cardJs) && !/span-all/.test(formJs), 'card.js / form.js 不再输出 span-all');
const configPageCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'config', 'page.css'), 'utf8');
ok(!/grid-column:\s*1\s*\/\s*-1/.test(configPageCss), 'config/page.css 不再用 grid-column 兜底（页面根已不参与网格）');

// CSS 顶层不允许出现孤立声明：它们会被解析成下一条选择器的前缀，静默吞掉整条规则。
const orphanCss = [];
for (const file of fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'), { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => path.join('public', 'console', 'pages', entry.name, 'page.css'))) {
  const cssPath = path.join(ROOT, file);
  if (!fs.existsSync(cssPath)) continue;
  const lines = fs.readFileSync(cssPath, 'utf8').split('\n');
  let depth = 0;
  lines.forEach((line, index) => {
    const trimmed = line.trim();
    if (depth === 0 && /^[a-z-]+\s*:\s*[^;{}]+;/.test(trimmed) && !trimmed.startsWith('/*')) orphanCss.push(`${file}:${index + 1}: ${trimmed}`);
    for (const char of line.replace(/\/\*[\s\S]*?\*\//g, '')) {
      if (char === '{') depth += 1;
      else if (char === '}') depth = Math.max(0, depth - 1);
    }
  });
}
ok(orphanCss.length === 0, '没有页面 CSS 顶层孤立声明（会吞掉下一条规则）', orphanCss.slice(0, 3).join(' | ') || '无');

console.log('## index.html 的页面宿主：清空、无栅格类');
for (const id of pilotIds) {
  ok(new RegExp(`id="section-${id}" data-page="${id}"[^>]*>\\s*(?:<!--[\\s\\S]*?-->\\s*)?<\\/section>`).test(html), `index.html 的 #section-${id} 已清空（只留容器）`);
}

console.log('## 页面切入动画：只由壳层的路由表面驱动');
const routerSource = fs.readFileSync(path.join(ROOT, 'public', 'console', 'js', 'router.js'), 'utf8');
// 宿主是块级盒子后，动画可以挂在 section 上；页面自己仍然不许写 animation。
ok(/#mainContent\.is-entering > \.page-heading,[\s\S]{0,100}#mainContent\.is-entering > section\[data-page\]:not\(\[hidden\]\) \{[\s\S]{0,80}animation:pageIn/.test(layoutCss),
  '切入动画只有一个来源：#mainContent.is-entering 的页头 + section 宿主');
ok(!/\.page-heading\s*\{[^}]*animation/.test(layoutCss), '页头不自带动画，跟随路由表面');
ok(/classList\.remove\('is-entering'\)[\s\S]{0,160}?void surface\.offsetWidth[\s\S]{0,160}?classList\.add\('is-entering'\)/.test(routerSource),
  '切页时移除 → 回流 → 重新加上，动画才会重放');
ok(/if \(page !== previousPage\) \{[\s\S]{0,220}?classList\.add\('is-entering'\)/.test(routerSource),
  '只有真正换页面才重放动画（同页的分段 / 标签切换不闪整页）');
for (const page of pageDirs) {
  const pageCss = page.css ? fs.readFileSync(page.css, 'utf8') : '';
  ok(!/@keyframes/.test(pageCss) && !/(^|[\s;}])animation\s*:/.test(pageCss),
    `pages/${page.id}/page.css 不自带入场动画（壳层已统一）`);
}

console.log('## C7：界面 IA（平台页）');
ok(!pageDirs.some((entry) => entry.id === 'behavior'), 'pages/behavior/ 已删除（四标签拆成平台页）');
ok(!pageDirs.some((entry) => entry.id === 'runtime'), 'pages/runtime/ 已删除（配置搬进平台详情）');
ok(!pageDirs.some((entry) => entry.id === 'plans'), 'pages/plans/ 已删除（能力档在平台详情里选，会话只选用哪套）');
ok(!fs.existsSync(path.join(ROOT, 'public', 'console', 'components', 'platform-panel')), 'components/platform-panel/ 已删除（清单并入平台页）');
// 「平台清单」只能有一个数据源：页面不再自己打 /api/platforms/registry（口径在 js/registry.js）。
// 只认真实的 api(...) 调用——注释里提到端点是解释，不是第二份实现。
const registryCallers = [];
for (const page of pageDirs) {
  for (const file of page.scripts ?? []) {
    if (/api\(['"]\/api\/platforms\/registry/.test(fs.readFileSync(file, 'utf8'))) registryCallers.push(path.relative(ROOT, file));
  }
}
ok(registryCallers.length === 0, '页面源码里没有第二处平台注册表请求（口径只在 js/registry.js）', registryCallers.join(', ') || '没有绕过');
{
  const platformsPage = pageDirs.find((entry) => entry.id === 'platforms');
  const platformsJs = platformsPage?.js ? fs.readFileSync(platformsPage.js, 'utf8') : '';
  ok(/SIDE_ORDER = \['user', 'agent'\]/.test(platformsJs), '平台页把用户平台与 Agent 平台两组卡片都列出来');
  ok(/platform-detail\.js/.test(platformsJs) && /mountPlatformDetail\(/.test(platformsJs), '平台二级页走 platform-detail.js');
  ok(/cardHtml\(/.test(platformsJs) && /collapseHtml\(/.test(platformsJs) && /tileHtml\(/.test(platformsJs),
    '平台清单用卡片 + 折叠分组 + 卡片网格（不用主从分栏）');
  ok(!/splitViewHtml|splitItemHtml/.test(platformsJs), '平台页不再用 split-view 组件');
  const detailPath = path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'platform-detail.js');
  const detailJs = fs.existsSync(detailPath) ? fs.readFileSync(detailPath, 'utf8') : '';
  // 标签固定（不按资产增减）：概览 / 配置 / 能力，用户平台多「调度机制」与「行为表现」。
  // 资产只决定「能力」与这两页里要不要挂面板 —— 没有「高级」这个筐。
  ok(/TABS_COMMON = Object\.freeze\(\[[\s\S]{0,160}?id: 'overview'[\s\S]{0,160}?id: 'config'[\s\S]{0,160}?id: 'capabilities'/.test(detailJs)
    && /TAB_SCHEDULING = Object\.freeze\(\{ id: 'scheduling'/.test(detailJs)
    && /TAB_BEHAVIOR = Object\.freeze\(\{ id: 'behavior'/.test(detailJs)
    && /side === 'user' \? \[\.\.\.TABS_COMMON, TAB_SCHEDULING, TAB_BEHAVIOR\] : TABS_COMMON/.test(detailJs),
    '平台详情固定三页，用户平台多调度机制与行为表现两页');
  ok(!/advancedHtml|id: 'advanced'/.test(detailJs), '不再有「高级」标签：资产各自落在能力与机制里');
  ok(/\(item\.assets\?\.actions\?\.supports \?\? \[\]\)\.length/.test(detailJs)
    && /\(item\.assets\?\.tools \?\? \[\]\)\.length/.test(detailJs)
    && /mountBehaviorPanel\(host, \{ platformId: item\.id \}\)/.test(detailJs),
    '动作能力按用户平台声明计数，执行体模块按 Agent 侧计数；行为面板按平台挂载');
  // 调度页的字段同样由后端下发（GET /api/platforms/:id/scheduling 的 spec），页面不自带字段表。
  const schedulingPanelPath = path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'scheduling-panel.js');
  const schedulingPanelJs = fs.existsSync(schedulingPanelPath) ? fs.readFileSync(schedulingPanelPath, 'utf8') : '';
  ok(/\/api\/platforms\/\$\{encodeURIComponent\(platformId\)\}\/scheduling/.test(schedulingPanelJs),
    '调度面板读写 /api/platforms/:id/scheduling（平台子资源）');
  ok(/spec/.test(schedulingPanelJs) && /renderFields\(/.test(schedulingPanelJs),
    '调度字段规格由后端下发（spec），页面不另存一份字段定义');
  ok(/effectivePreset/.test(schedulingPanelJs) && /preset/.test(schedulingPanelJs),
    '调度页显示当前生效档位，并允许按预设整表填值');
  // 后端给调度页的 spec 是数组（section 与字段平铺）；只认 `{ fields }` 会渲染出一张空表单。
  ok(/function specItemsOf\(spec\)/.test(schedulingPanelJs) && /Array\.isArray\(spec\)/.test(schedulingPanelJs)
    && /specItemsOf\(state\.spec\)/.test(schedulingPanelJs),
    '调度面板接受数组型 spec（后端给的是平铺数组，不是 { fields }）');
  ok(/mountSchedulingPanel\(host, \{ platformId: item\.id \}\)/.test(detailJs), '调度面板挂在平台的「调度机制」页');
  // 概览第二段是「运行事实」：会话按用户平台组织，Agent 侧没有这个事实，所以两侧卡片不同。
  // 也不能出现常量卡（「按平台配置」只是把标签页名字复述一遍）。
  ok(/title: '运行事实'/.test(detailJs) && /function factsCardsHtml\(item\)/.test(detailJs),
    '概览第二段是运行事实（factsCardsHtml）');
  ok(/item\.side === 'user'/.test(detailJs) && /title: '承载会话'/.test(detailJs) && /title: '最近活动'/.test(detailJs)
    && /item\.side === 'agent'/.test(detailJs) && /title: '能力条目'/.test(detailJs),
    '承载会话与最近活动只在用户平台出现，能力条目只在 Agent 平台出现');
  ok(!/按平台配置/.test(detailJs), '不再有「按平台配置」这类常量卡');
  ok(!/id === 'qq'|id === 'dsh'/.test(detailJs), '详情不按平台 id 分支');
  // 行为档案（预设）层已随统一会话模型删除：行为回到平台自己的 behavior 段 + style.md。
  // 覆盖点转移到本文件下面「/api/platforms/:id/behavior」那几条，以及 test-behavior.mjs / test-platform.mjs。
  const behaviorPanelPath = path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'behavior-panel.js');
  const behaviorPanelJs = fs.existsSync(behaviorPanelPath) ? fs.readFileSync(behaviorPanelPath, 'utf8') : '';
  ok(/\/api\/platforms\/\$\{encodeURIComponent\(platformId\)\}\/behavior/.test(behaviorPanelJs),
    '行为面板读写 /api/platforms/:id/behavior（平台子资源，不再有行为档案 CRUD）');
  ok(/spec/.test(behaviorPanelJs) && /renderFields\(/.test(behaviorPanelJs),
    '行为字段规格由后端下发（spec），页面不另存一份字段定义');
  // 触发面（SPEC §3.2）挂在行为页：存储仍在 scheduling 段，页面按后端给的 trigger.spec 渲染。
  ok(/triggerFields/.test(behaviorPanelJs) && /state\.trigger/.test(behaviorPanelJs),
    '行为页把触发面并进同一张表单（规格来自 trigger.spec，值来自 trigger.values）');
  ok(/scheduling/.test(behaviorPanelJs) && !/pacing\.|presence\.runMs/.test(behaviorPanelJs),
    '触发面与话术分两包提交，节拍类字段不出现在这一页');
  // trigger.spec 也是数组：只认 `{ fields }` 会让「触发面」那张卡一个字段都没有。
  ok(/specItemsOf\(state\.trigger\?\.spec\)/.test(behaviorPanelJs),
    '行为页的触发面接受数组型 spec（与调度接口同一种形状）');
  // 行为页顺序：行为（含语感提示词）在前，平台机制说明在后。
  const behaviorPageStart = detailJs.indexOf('function behaviorPageHtml()');
  const behaviorPageEnd = detailJs.indexOf('function promptSectionsNote(', behaviorPageStart);
  const behaviorPage = detailJs.slice(behaviorPageStart, behaviorPageEnd);
  ok(behaviorPageStart > 0
    && behaviorPage.indexOf('platformBehaviorsHost') >= 0
    && behaviorPage.indexOf('platformBehaviorsHost') < behaviorPage.indexOf('platformPromptCard'),
    '行为表现页把平台机制说明排在语感提示词（行为面板）之后');

}
console.log('## P5：能力位只列声明，权限条目由执行体解释');
{
  const detailText = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'platform-detail.js'), 'utf8');
  ok(/capabilityMatrix\(item\)/.test(detailText)
    && !/promptChannels|peerPermissions|capabilityProfiles/.test(detailText),
    '平台详情的能力页只列声明的动作能力与动作快照，不再有注入通道 / 对端权限档 / 能力档');
  ok(!/catalog\.platform|catalog\.groups|\/api\/runtime\/tool-catalog/.test(detailText),
    '平台详情不再读已删除的工具目录接口，也不引用 catalog 的平台 / 分组');
  ok(/\/api\/actions/.test(detailText) && /dataTableHtml\(/.test(detailText),
    '平台详情的动作卡是只读表，快照来自 /api/actions');
  const sessionsText = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'sessions', 'page.js'), 'utf8');
  // 执行体与对端权限档只在「平台 › 该 Agent 平台 › 能力」里读：会话详情不再复述一份只读卡。
  ok(!/detailAgentFields|promptChannelHtml/.test(sessionsText), '会话详情不再渲染执行体与对端权限卡（正文在平台 › 能力）');
  ok(/instanceForeign === true/.test(sessionsText) && /data-detail-agent-reopen/.test(sessionsText),
    '会话仍读 instanceForeign：换过 Agent 平台才在危险操作里给「在新平台上重开」');
  ok(/name: 'detailAgentPreset'/.test(sessionsText) && /使用 Agent 默认预设/.test(sessionsText),
    '预设轴在会话详情里就是一个开关：桥接预设 / 执行体默认预设');
  ok(!/data-detail-agent-revert|data-detail-form="agent"/.test(sessionsText), '没有「改回」按钮，预设轴只由开关表达');
  ok(/formHost\('wakeAccess'\)/.test(sessionsText) && !/data-open-global-access/.test(sessionsText),
    '唤醒与准入共用一张表单栅格，卡底不再挂「调整全局准入」跳转');
  const configText = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'config', 'page.js'), 'utf8');
  const configFields = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'config', 'fields.js'), 'utf8');
  ok(/section-agent/.test(configText) && /agentDefaultSelect/.test(configText) && !/agentRunningReadout/.test(configText),
    '全局配置有「Agent 平台」卡：只留默认平台选择，不再单占一行「当前运行」');
  const modelCardText = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'agent-model', 'agent-model.js'), 'utf8');
  ok(/hasModels/.test(detailText) && /mountAgentModel\(/.test(detailText),
    '平台详情按该平台声明的 models 能力位决定要不要挂模型卡');
  ok(/mountAgentModel\(/.test(configText) && /capabilities \?\? \[\]\)\.includes\('models'\)/.test(configText),
    '全局配置的模型卡跟着选中的 Agent 平台走，同样按 models 能力位门控（不写死平台）');
  ok(/export function mountAgentModel\(/.test(modelCardText) && /loadModelCatalog/.test(modelCardText)
    && /\/api\/platforms\/registry\/agent\/\$\{encodeURIComponent\(id\)\}\/config/.test(modelCardText),
    '模型卡只有一份实现：选项来自平台模型目录读口，写走平台配置写口');
  ok(!/applyAgentGates|dshModelUnsupported/.test(configText), '全局配置页不再有平台专用的模型门控');
  ok(/agentDefaultSelect/.test(configFields) && /id: 'agentRefresh'/.test(configFields)
    && /id: 'agentProbe'/.test(configFields) && /id: 'agentSave'/.test(configFields)
    && /label: '探活'/.test(configFields),
    'Agent 平台字段走 fields 规格：动作是刷新 / 探活 / 保存');
  ok(/\$\('agentProbe'\)\?\.addEventListener\('click'/.test(configText)
    && /registry\/agent\/\$\{encodeURIComponent\(wanted\)\}\/probe/.test(configText),
    '「探活」按钮复用平台详情的同一个探活写口，只写结论、不改配置');
  ok(!/section-agent-model/.test(configText) && /id="agentModelMount"/.test(configText),
    '模型控件与默认平台同住一张卡（不再拆第二张卡）');
  ok(/fixtureSessionAgent\(/.test(fixture) && /instanceForeign/.test(fixture), '离线夹具实现会话 /agent（带换过平台的实例标记）');
  ok(!fs.existsSync(path.join(ROOT, 'public', 'console', 'js', 'permission-levels.js')), '控制台不再自带权限等级表');
  ok(/\/api\/config\/permission/.test(configText) && /permission\.options/.test(sessionsText),
    '权限条目下拉的选项与显示名都来自执行体下发的目录（/api/config/permission）');
}
console.log('## S6：平台详情按三问三标签（结论由接口下发）');
{
  const detailJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'platform-detail.js'), 'utf8');
  ok(/const TABS_COMMON = Object\.freeze\(\[[\s\S]{0,160}?\{ id: 'overview', label: '概览' \}[\s\S]{0,160}?\{ id: 'config', label: '配置' \}[\s\S]{0,160}?\{ id: 'capabilities', label: '能力' \},?\s*\]\)/.test(detailJs)
    && /const TAB_SCHEDULING = Object\.freeze\(\{ id: 'scheduling', label: '调度机制' \}\)/.test(detailJs)
    && /const TAB_BEHAVIOR = Object\.freeze\(\{ id: 'behavior', label: '行为表现' \}\)/.test(detailJs),
    '平台详情按概览 / 配置 / 能力三页（两侧同构），用户平台多调度机制与行为表现');
  ok(/item\.promise\?\.text/.test(detailJs) && !/能收能发|只能发不能收/.test(detailJs), '一句话结论由注册表下发（前端不拼「能收能发」）');
  ok(/promise\?\.groups/.test(detailJs), '能力标签的清单用注册表下发的分组（前端不重算支持面）');
  ok(/rawDeclarationHtml\(/.test(detailJs) && /capabilityMatrix\(item\)/.test(detailJs), '原始声明降级到「能力 › 原始声明」');
  ok(/collapseHtml\(\{[\s\S]{0,200}?title: '原始声明'/.test(detailJs), '原始声明默认折叠（不默认展开）');
  const registryJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'js', 'registry.js'), 'utf8');
  ok(!/CAPABILITY_LABEL = Object\.freeze/.test(registryJs), '控制台不再维护第二张能力位中文表');
  ok(/meta\.labels/.test(registryJs) && /export function registryLabel/.test(registryJs), '中文名从注册表快照的 labels 读');
  const sessionsJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'sessions', 'page.js'), 'utf8');
  ok(!/session-tools|这个会话能用的工具|toolsCardHtml/.test(sessionsJs), '会话工具卡已删除，动作能力只在平台 › 能力页');
  ok(!/data\.tools/.test(sessionsJs), '会话详情不再读已移除的 tools 字段');
  ok(!/platformToolAllowedAt|declaredToolFlags/.test(sessionsJs), '页面不重复判定工具可用性');
  ok(!fs.existsSync(path.join(ROOT, 'src', 'session', 'tools.mjs')), '会话工具求交模块已删除');
}
console.log('## S7：会话详情三张常驻卡与 /profile 读口收口');
{
  const sessionsJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'sessions', 'page.js'), 'utf8');
  // 结论行与「行为」只读行都已删除：四条值各自在卡里，行为入口只在平台页。
  ok(!/runConclusion\(/.test(sessionsJs) && !/detail-conclusion/.test(sessionsJs)
    && !/detailBehaviorReadonly/.test(sessionsJs), '运行卡不再拼结论行，也不再展示行为行');
  ok(/hosts\.map\(\(host\) =>/.test(sessionsJs), 'card() 的第三参是宿主数组（一张卡可挂多个表单区）');
  ok(/\['persona', 'prompt'\]/.test(sessionsJs) && /\['wakeAccess'\]/.test(sessionsJs),
    '人格 + 提示合成一张卡，唤醒 + 准入共用一张表单栅格');
  ok(!/detailDisplayName/.test(sessionsJs), '显示名不再有表单字段（改走列表行的重命名弹窗）');
  ok(/data-rename-key/.test(sessionsJs) && /\/api\/session\/rename/.test(sessionsJs), '列表行提供唯一的改名入口');
  ok(/collapseHtml\(\{[\s\S]{0,200}?id: 'session-links'/.test(sessionsJs), '关联（记忆 · 定时任务）降级成折叠卡');
  ok(/collapseHtml\(\{[\s\S]{0,200}?id: 'session-danger'[\s\S]{0,120}?className: 'detail-danger'/.test(sessionsJs),
    '危险操作默认收起，并带自己的样式钩子');
  ok(/agentHealthTag\(data\.health/.test(sessionsJs) && /agentHealthTag\(entry\.health, entry\.sessionId\)/.test(sessionsJs)
    && !/detailDshLabel|dshCell|function healthCell/.test(sessionsJs),
    '健康度统一叫 health，列表行与详情头部共用 agentHealthTag');
  ok(!/data-detail-form="agent"/.test(sessionsJs) && !/对端权限|peerPermission|capabilityMatrix/.test(sessionsJs),
    '会话详情不再复述对端权限与能力档：正文在平台的「能力」里');

  const bridgeJs = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(/health: getDshHealth\(key, sessionId\)/.test(bridgeJs) && !/dsh: getDshHealth/.test(bridgeJs),
    '/profile 与列表下发 health');
  ok(!/presets: dshPresetIds\.slice\(\)/.test(bridgeJs), '读口不再下发 presets');
  ok(/const AGENT_PRESET_OPTIONS = Object\.freeze\(\[/.test(bridgeJs) && /value: 'agent-default'/.test(bridgeJs),
    '预设轴只有两态：桥接预设与执行体默认预设');
  ok(/effectiveModel: profileModelOf\(key\) \?\? platformModelView\(\)/.test(bridgeJs)
    && /const platformModelView = \(\) =>/.test(bridgeJs), '生效模型：会话值 → 平台配置 → null');
  ok(/warnings\.push\('模型未校验：目录不可用'\)/.test(bridgeJs), '模型目录不可用时按原值保存并带 warning');

  const fixture = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui-fixture.mjs'), 'utf8');
  ok(!/dsh: \{ label: 'DSH 已连接' \}/.test(fixture) && /health: \{ key, status: 'online'/.test(fixture),
    '离线夹具的会话档案只给 health');
}
console.log('## S9：模型目录不可用时按声明面兜底');
{
  // 模型卡只有一份实现（components/agent-model）：平台详情与全局配置都只是挂载它。
  const modelCardJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'agent-model', 'agent-model.js'), 'utf8');
  ok(/const declaredModels = \(\) => \(catalog\?\.declared\?\.models \?\? \[\]\)/.test(modelCardJs),
    '声明面的模型清单单独成函数：目录读不到时它是唯一选项来源');
  ok(!/模型与档位暂时改不了/.test(modelCardJs), '不再写「暂时改不了」：模型与档位确实能改');
  ok(/按平台的声明清单铺/.test(modelCardJs) && /保存时不校验/.test(modelCardJs),
    '提示条说明选项来自声明清单、保存不校验');
  ok(/effortEntries\(declaredCatalog\?\.efforts\)\.length/.test(modelCardJs) && /effortEntries\(declaredCatalog\?\.effortFallback\)/.test(modelCardJs),
    '档位下拉：模型声明的档位 → 声明全集 → 内置档依次回落');
  ok(!/modelSelect\.disabled = !providers\.length/.test(modelCardJs), '模型下拉不再因为读不到实时目录而置灰');
  ok(/providerSelect\.disabled = !providers\.length/.test(modelCardJs), '提供方是实时目录的概念：读不到时保持原值并置灰');
  const detailJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'platform-detail.js'), 'utf8');
  ok(/platformModel/.test(detailJs) && !/declaredModelCatalog/.test(detailJs),
    '平台详情不再自带模型卡实现：只给挂载点与 id 前缀');

  const bridgeJs = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  ok(/registry, \.\.\.\(warnings\.length \? \{ warnings \} : \{\}\)/.test(bridgeJs),
    '平台配置写口把模型未校验的 warning 随响应下发');
  ok(/\['provider', 'model', 'reasoningEffort'\]\.some\(\(key\) => key in fields\)/.test(bridgeJs),
    '只改看图能力不报「模型未校验」');

  const fixtureJs = fs.readFileSync(path.join(ROOT, 'scripts', 'console-ui-fixture.mjs'), 'utf8');
  ok(/\/__fixture\/model-catalog/.test(fixtureJs) && /state\.modelCatalogDown/.test(fixtureJs),
    '离线夹具可演「实时目录读不到」（与真实现同一条 200 + error 口径）');
}
// C7 起没有「静态页 / 片段页」两种渲染方式：每页的 DOM 都在 pages/<id>/page.html，
// 由路由器按需注入。所以这里断言的是「没有任何页面被登记成静态页」。
ok(!/PAGE_FRAGMENTS/.test(html), '路由器不再区分静态页与片段页（PAGE_FRAGMENTS 已删除）');
ok(/pages\/\$\{page\}\/page\.html/.test(html), '每页片段都从 pages/<id>/page.html 注入');
ok(/function hydratePage\(page\)/.test(html) && /void hydratePage\(page\)/.test(html), '切页时注入片段');
ok(/document\.querySelectorAll\('section\[data-page\]'\)[\s\S]{0,400}?if \(!heading\) return;/.test(html), '搜索索引跳过空 section（片段未注入时不报错）');
ok(/for \(const \[page, meta\] of Object\.entries\(consolePages\)\)/.test(html), '未注入的片段页仍可按标题搜到');
// 整块搬迁用「哨兵」占位是最容易漏的方式：脚本替换完忘了回填，页面就会多出裸文本。
ok(!/@@[A-Z][A-Z0-9_]*@@/.test(html), '控制台源码没有残留占位哨兵（@@SLOT@@ 之类）');

console.log('## 样式分层（tokens / base / layout / components / page）');
const cssDir = path.join(ROOT, 'public', 'console', 'css');
const tokensPath = path.join(cssDir, 'tokens.css');
ok(fs.existsSync(tokensPath), 'tokens.css 存在（设计令牌单独成层）');
const tokens = fs.existsSync(tokensPath) ? fs.readFileSync(tokensPath, 'utf8') : '';
ok(/^\/\* 设计令牌/.test(tokens.trim()) && /:root \{/.test(tokens), 'tokens.css 声明 :root 令牌');
ok(/\[data-theme="dark"\] \{/.test(tokens), 'tokens.css 收口深色主题覆盖');
const layers = ['base.css', 'layout.css'];
const layerText = {};
for (const name of layers) {
  const file = path.join(cssDir, name);
  ok(fs.existsSync(file), `样式分层文件存在：css/${name}`);
  // 归一换行：`.gitattributes` 只按扩展名钉了 .js/.mjs/.json/.md/.yml/.html，
  // .css 在 core.autocrlf=true 的 Windows 上会以 CRLF 检出，而下面有几条断言用了
  // 带 `\n` 的锚点正则（如 `/^\* \{\n/`）。断言看的是**内容**，不是行尾。
  layerText[name] = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
}
ok(!fs.existsSync(path.join(cssDir, 'app.css')), 'app.css 已删除（拆成 base/layout 两层）');
ok(!fs.existsSync(path.join(cssDir, 'components.css')), '旧的 css/components.css 已彻底删除（跨组件规则并入 base/layout，组件规则住进组件目录）');
const componentDir = path.join(ROOT, 'public', 'console', 'components');
const pagesDir = path.join(ROOT, 'public', 'console', 'pages');
const cssTextOf = (rel) => {
  const file = path.join(ROOT, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n') : '';
};
const componentCss = (name) => cssTextOf(`public/console/components/${name}/${name}.css`);
const pageCss = (name) => cssTextOf(`public/console/pages/${name}/page.css`);
const componentCssAll = fs.readdirSync(componentDir)
  .filter((name) => fs.existsSync(path.join(componentDir, name, `${name}.css`)))
  .map((name) => componentCss(name)).join('\n');
const pageCssAll = fs.readdirSync(pagesDir)
  .filter((name) => fs.existsSync(path.join(pagesDir, name, 'page.css')))
  .map((name) => pageCss(name)).join('\n');
const sharedCssAll = [layerText['base.css'], layerText['layout.css'], componentCssAll, pageCssAll].join('\n');
// 组件样式与 js 同住在 components/<name>/；同一外观只允许出现在一个文件里。
const modalCss = componentCss('modal');
ok(/\.modal-overlay \{/.test(modalCss) && (sharedCssAll.match(/\.modal-overlay \{/g) ?? []).length === 1,
  'modal 样式只在 components/modal/modal.css，其他层不再重复');
ok(!/\[data-theme="dark"\] \{/.test(layerText['base.css'] + layerText['layout.css'])
  && !/^:root \{/m.test(layerText['base.css'] + layerText['layout.css'] + componentCssAll + pageCssAll),
'分层与组件/页面样式都不持有设计令牌（令牌只在 tokens.css）');
// 控制中心与控制台共用同一套令牌：它不再自带 :root，也不按系统媒体查询切主题。
const ccDir = path.join(ROOT, 'public', 'control-center');
const ccCss = fs.readFileSync(path.join(ccDir, 'app.css'), 'utf8');
const ccIndex = fs.readFileSync(path.join(ccDir, 'index.html'), 'utf8');
ok(!/:root\s*\{/.test(ccCss), '控制中心不再自带 :root 色板（令牌只在 tokens.css）');
ok(!/prefers-color-scheme/.test(ccCss), '控制中心主题走 data-theme，不再用系统媒体查询');
ok(ccIndex.indexOf('/shared/tokens.css') >= 0 && ccIndex.indexOf('/shared/tokens.css') < ccIndex.indexOf('/control-center/app.css'),
  '控制中心先加载共享 tokens，再加载自己的 app.css');
ok(ccIndex.includes('/shared/theme-boot.js'), '控制中心复用控制台的主题引导脚本');
// launcher 的 CSP 也已收紧：页面不能再靠内联 style / 内联事件处理器。
ok(!/\sstyle\s*=/.test(ccIndex) && !/<style[\s>]/i.test(ccIndex), '控制中心页面没有内联样式（CSP 已无 unsafe-inline）');
ok(!/\son[a-z]+\s*=/i.test(ccIndex), '控制中心页面没有内联事件处理器');
const ccJs = fs.readFileSync(path.join(ccDir, 'app.js'), 'utf8');
ok(!/\sstyle\s*=/.test(ccJs), '控制中心脚本不再拼接内联 style');
const launcherSrc = fs.readFileSync(path.join(ROOT, 'src', 'launcher', 'control-center.mjs'), 'utf8');
ok(!/unsafe-inline/.test(launcherSrc), '控制中心 CSP 不再放 unsafe-inline');
ok(!/#0f1216|#161b22|#1c232c|#2a333e|#e6edf3|#8b98a5|#4c9aff|#3fb950|#d29922|#f85149|#212a35/i.test(ccCss),
  '控制中心不再残留旧的硬编码色值');
const ccUsed = [...new Set([...ccCss.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]))];
const ccMissing = ccUsed.filter((name) => !tokens.includes(`--${name}:`));
ok(ccMissing.length === 0, `控制中心引用的 ${ccUsed.length} 个令牌都在 tokens.css 里${ccMissing.length ? `（缺 ${ccMissing.join(', ')}）` : ''}`);
ok(/^\* \{\n\s+box-sizing:border-box/m.test(layerText['base.css']) && /^html \{/m.test(layerText['base.css']),
  'base.css 承载盒模型重置与 html/body 基线');
ok(/\.sidebar \{/.test(layerText['layout.css']) && /\.workspace \{/.test(layerText['layout.css']), 'layout.css 承载三容器外壳');
ok(/\.card \{/.test(componentCss('card')) && /\.modal-overlay \{/.test(modalCss), 'card.css 承载卡片，弹窗样式同住在 components/modal/');
const linkOrder = ['tokens.css', 'base.css', 'layout.css', 'grid.css',
  'components/card/card.css', 'components/tabs/tabs.css', 'utilities.css']
  .map((name) => html.indexOf(`<link rel="stylesheet" href="/console/${name.includes('/') ? name : `css/${name}`}">`));
ok(linkOrder.every((at) => at >= 0) && linkOrder.every((at, i) => i === 0 || at > linkOrder[i - 1]),
  'index.html 按 tokens → base → layout → grid → 组件 → utilities 的顺序加载样式');
const utilitiesPath = path.join(cssDir, 'utilities.css');
ok(fs.existsSync(utilitiesPath), 'utilities.css 存在（内联样式的收口层）');
const utilities = fs.existsSync(utilitiesPath) ? fs.readFileSync(utilitiesPath, 'utf8') : '';
ok(/\.u-flex-1 \{/.test(utilities) && /\.u-w-80 \{/.test(utilities) && /\.u-mt-8 \{/.test(utilities),
  'utilities.css 提供 flex / 宽度 / 外边距三类工具类');
// CSP 已去掉 'unsafe-inline'：HTML 与页面模块里都不允许再出现 style 属性（动态尺寸走 CSSOM）。
const inlineFiles = [path.join(ROOT, 'public', 'console', 'index.html'), path.join(ROOT, 'public', 'console', 'gate', 'index.html')];
for (const id of fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'))) {
  const dir = path.join(ROOT, 'public', 'console', 'pages', id);
  for (const name of ['page.html', 'page.js']) {
    const file = path.join(dir, name);
    if (fs.existsSync(file)) inlineFiles.push(file);
  }
}
const inlineTotal = inlineFiles.reduce((n, file) => n + (fs.readFileSync(file, 'utf8').match(/\sstyle="/g)?.length ?? 0), 0);
ok(inlineTotal === 0, `HTML / 页面模块里没有内联 style（剩 ${inlineTotal} 处）`);
// 401 门页与 index 同一套 CSP：脚本/样式必须外链，否则无令牌时只剩白屏。
// 门页是整页文档（不是 console 片段），所以单独放 public/console/gate/，不并入 pages/。
const gateDir = path.join(ROOT, 'public', 'console', 'gate');
const gateHtml = fs.readFileSync(path.join(gateDir, 'index.html'), 'utf8');
ok(/^<!doctype html>/i.test(gateHtml.trim()), '401 门页是完整文档（不是控制台片段）');
ok(!/<script(?![^>]*\bsrc=)[^>]*>/.test(gateHtml), '401 门页没有内联脚本');
ok(/href="\/console\/css\/tokens\.css"/.test(gateHtml) && /src="\/console\/gate\/gate\.js"/.test(gateHtml)
  && /href="\/console\/gate\/gate\.css"/.test(gateHtml),
  '401 门页复用 tokens.css，私有样式与脚本同目录外链');
const inlineWidthInHtml = (() => {
  const files = [path.join(ROOT, 'public', 'console', 'index.html')];
  for (const id of fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'))) {
    const file = path.join(ROOT, 'public', 'console', 'pages', id, 'page.html');
    if (fs.existsSync(file)) files.push(file);
  }
  return files.reduce((n, file) => n + (fs.readFileSync(file, 'utf8').match(/style="[^"]*\bwidth:\d+px/g)?.length ?? 0), 0);
})();
ok(inlineWidthInHtml === 0, `HTML 里不再用内联 style 写固定宽度（剩 ${inlineWidthInHtml} 处）`);
const overviewPageCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'overview', 'page.css'), 'utf8');
ok(
  /\.overview-summary\s*\{[^}]*margin-bottom:\s*0/.test(overviewPageCss)
    && !/\.overview-summary\s*\{[^}]*grid-template-columns/.test(overviewPageCss)
    && /grid-template-columns:repeat\(auto-fit,minmax\(160px,1fr\)\)/.test(layerText['layout.css']),
  '概览页私有规则只补外边距；指标带列数由 layout.css 的 auto-fit 统一决定（页面不再写死列数与断点）');
const usagePageCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'overview', 'usage.css'), 'utf8');
ok(/#section-usage \.usage-chart/.test(usagePageCss) && !/#section-usage/.test(componentCssAll + layerText['base.css'] + layerText['layout.css']),
  '令牌与花费的私有规则在 pages/overview/usage.css，组件层与全局层不再含页面选择器');

console.log('## 浏览器标签图标');
const faviconPath = path.join(ROOT, 'public', 'console', 'img', 'favicon.svg');
ok(/<link rel="icon" href="\/console\/img\/favicon\.svg" type="image\/svg\+xml">/.test(html), '控制台声明了 SVG favicon');
ok(fs.existsSync(faviconPath), 'favicon 文件存在（public/console/img/favicon.svg）');
const favicon = fs.existsSync(faviconPath) ? fs.readFileSync(faviconPath, 'utf8') : '';
ok(/^<svg [^>]*viewBox="0 0 32 32"/.test(favicon.trim()) && /aria-label="QQ Bridge"/.test(favicon), 'favicon 是可访问的 32×32 SVG');
ok(!/<script/i.test(favicon) && !/on\w+=/i.test(favicon), 'favicon 不含脚本（可安全内联为图标）');
// 图标必须与侧栏品牌标记同形（q + ↗ 两个字形），且不能画背景块——否则深色/浅色主题下会糊成一块。
ok(/<text[^>]*>q<\/text>/.test(favicon) && /<text[^>]*>↗<\/text>/.test(favicon), 'favicon 复用侧栏品牌标记的字形（q 与 ↗）');
ok(!/<rect|<circle|<path/i.test(favicon), 'favicon 只有字形、没有背景块或自绘图形');
ok(/prefers-color-scheme/.test(favicon), 'favicon 跟随系统深浅色切换颜色');
const ccFavicon = fs.readFileSync(path.join(ROOT, 'public', 'control-center', 'favicon.svg'), 'utf8');
ok(ccFavicon === favicon, '控制中心与桥接控制台用同一个图标文件');

console.log('## 插件二级页');
const pluginsPageJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'plugins', 'page.js'), 'utf8');
const pluginDetailJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'plugins', 'plugin-detail.js'), 'utf8');
ok(/plugin-detail\.js/.test(pluginsPageJs) && /mountPluginDetail\(/.test(pluginsPageJs), '插件二级页走 plugin-detail.js');
ok(!/pluginDetailOverlay|wireModal|document\.body\.appendChild/.test(pluginsPageJs + pluginDetailJs),
  '插件详情不再是弹窗（没有遮罩，也不往 body 搬节点）');
ok(/onPageRoute\('plugins'/.test(pluginsPageJs) && /setConsolePage\('plugins', \{ sub:/.test(pluginsPageJs),
  '插件详情由子路由 #plugins/<id> 驱动（返回写空 sub）');
ok(/interactive: true/.test(pluginsPageJs), '清单卡片整卡可点进详情');
ok(/detailPanelHtml\(/.test(pluginDetailJs) && /detailSectionHtml\(/.test(pluginDetailJs) && /detailCardsHtml\(/.test(pluginDetailJs)
  && /keyValueHtml\(/.test(pluginDetailJs) && /detailHeadHtml\(/.test(pluginDetailJs),
  '详情页是一张大卡：卡内按分区排，计数与短字段走小卡 / 键值网格，页头用 detail-head');
ok(/function tabsFor\(item\)/.test(pluginDetailJs)
  && /id: 'overview'/.test(pluginDetailJs) && /id: 'config'/.test(pluginDetailJs)
  && /id: 'detail'/.test(pluginDetailJs) && /id: 'console'/.test(pluginDetailJs)
  && /id: 'audit'/.test(pluginDetailJs) && !/id: 'advanced'/.test(pluginDetailJs),
  '插件详情按概览 / 配置 / 说明 / 界面 / 审计排（后两个按插件能力出现，没有「高级」）');
const pluginFieldsJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'plugins', 'fields.js'), 'utf8');
ok(!/pluginPersist|PERSIST_FIELDS/.test(pluginDetailJs + pluginFieldsJs)
  && !/api\/plugins\/settings/.test(pluginDetailJs),
  '插件配置页不再有单独的「启用状态」区块（启停本身就是配置态，自动落盘）');
const cardActions = pluginsPageJs.slice(pluginsPageJs.indexOf('const actions = ['), pluginsPageJs.indexOf("].join('')"));
ok(cardActions.indexOf('data-plugin-console=') > -1
  && cardActions.indexOf('data-plugin-console=') < cardActions.indexOf('data-plugin-config=')
  && cardActions.indexOf('data-plugin-config=') < cardActions.indexOf('toggle,')
  && /class="btn small danger" data-plugin-action="uninstall"/.test(pluginsPageJs),
  '清单卡片动作依次是 界面 / 配置 / 启停 / 重载 / 卸载，卸载用项目自带的红边危险按钮');
ok(/openPlugin\(configButton\.dataset\.pluginConfig, 'config'\)/.test(pluginsPageJs),
  '卡片上的「配置」直接落到详情页的配置标签');
ok(/data-plugin-state="disable"/.test(pluginDetailJs) && /data-plugin-state="reload"/.test(pluginDetailJs)
  && /class="btn small danger" type="button" data-plugin-state="uninstall"/.test(pluginDetailJs),
  '详情页头带完整的插件状态动作（停用 / 启用、重载、卸载）');
ok(!/badges: \[pluginStatusTag/.test(pluginDetailJs),
  '插件详情页头不再重复状态 / 版本徽标（基本信息里已有）');
const detailHeadModule = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'detail-head', 'detail-head.js'), 'utf8');
ok(/actions = ''/.test(detailHeadModule) && /detail-head-aside/.test(detailHeadModule),
  'detail-head 提供可选的 actions 槽（不传时页头不变）');
const detailHeadCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'detail-head', 'detail-head.css'), 'utf8');
ok(/detail-head-aside--solo/.test(detailHeadModule) && /\.detail-head-aside--solo[\s\S]{0,80}?padding-top/.test(detailHeadCss),
  '只有动作、没有徽标时动作行留在标题那一行，不跟着页头行上移');

console.log('## 插件市场');
const marketTabJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'plugins', 'market-tab.js'), 'utf8');
const pluginSettingsJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'plugins', 'settings.js'), 'utf8');
ok(/market-tab\.js/.test(pluginsPageJs) && /mountMarket\(/.test(pluginsPageJs), '插件页的市场面板走 market-tab.js');
ok(/tabsHtml\(/.test(pluginsPageJs) && /initTabs\(/.test(pluginsPageJs) && /data-plugins-panel="market"/.test(pluginsPageJs),
  '已安装 / 市场是页内两个标签，不是两条路由');
ok(!/CATEGORIES|'memory'\s*,\s*'persona'|全部类别'[^\n]{0,80}'工具'/.test(marketTabJs),
  '市场不写死分类枚举：分类来自索引里的实际取值');
ok(!/item\.style\.display/.test(fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'tile', 'tile.js'), 'utf8')),
  '标签折叠用 hidden 属性：内联样式会被控制台的 CSP 拦掉');
ok(/pagerHtml\(/.test(marketTabJs) && /tableToolbarHtml\(/.test(marketTabJs) && !/class="table-toolbar"|marketPrev|marketNext/.test(marketTabJs),
  '市场分页复用 pagerHtml、工具栏复用 tableToolbarHtml（不手写分页与工具栏标记）');
ok(/data-market-sources/.test(marketTabJs) && /data-market-source-add/.test(marketTabJs),
  '索引源在工具栏按钮 + 弹窗里增删，标题由索引自己给出');
ok(/activeSource \|\| sources\[0\]\.url/.test(marketTabJs),
  '市场默认打开配置里的生效源，不是永远第一条');
ok(/openPluginSettings\(/.test(pluginsPageJs) && /openPluginSettings/.test(pluginSettingsJs)
  && !/安装插件|install-' \+ 'zip|data-plugin-zip/.test(pluginsPageJs),
  '插件页不再有「安装插件」卡片：运行设置与市场工具都在插件设置弹窗里');

console.log('## 组件层（3.2）');
for (const name of ['message', 'table', 'modal', 'search-box', 'form']) {
  ok(fs.existsSync(path.join(componentDir, name, `${name}.js`)), `组件 ${name}.js 在 components/${name}/`);
  ok(fs.existsSync(path.join(componentDir, name, `${name}.css`)), `组件 ${name}.css 与 js 同住 components/${name}/`);
}
const messageModule = fs.readFileSync(path.join(componentDir, 'message', 'message.js'), 'utf8');
ok(/export function setMsg\(target, text, kind = 'info'\)/.test(messageModule), 'setMsg 收口「文案 + 配色」');
const modalModule = fs.readFileSync(path.join(componentDir, 'modal', 'modal.js'), 'utf8');
for (const fn of ['openModal', 'closeModal', 'isModalOpen', 'wireModal']) {
  ok(new RegExp(`export function ${fn}\\(`).test(modalModule), `modal.js 导出 ${fn}`);
}
const componentApis = {
  'tag/tag.js': ['tag'],
  'alert/alert.js': ['alertHtml', 'mountAlert', 'hydrateAlerts', 'dismissAlert', 'resetAlert'],
  'message/message.js': ['toast', 'setMsg', 'clearMsg'],
  'collapse/collapse.js': ['collapseHtml'],
  'card/card.js': ['cardHtml', 'mountCard'],
  'tile/tile.js': ['tileHtml'],
  'message-box/message-box.js': ['confirmBox', 'alertBox'],
};
for (const [file, exportsList] of Object.entries(componentApis)) {
  const source = fs.readFileSync(path.join(componentDir, file), 'utf8');
  for (const name of exportsList) {
    ok(new RegExp(`export function ${name}\\(`).test(source), `${file} 导出 ${name}`);
  }
}
const ownedCss = [
  ['tag', '.tag {'], ['tag', '.tag--danger'], ['alert', '.alert {'], ['alert', '.alert--boxed'],
  ['message', '.message-stack {'], ['card', '.card-foot {'], ['modal', '.modal--sm'],
];
for (const [component, selector] of ownedCss) {
  ok(componentCss(component).includes(selector), `components/${component}/${component}.css 定义 ${selector}`);
}
ok(!/^\.pill\b/m.test(layerText['base.css'] + layerText['layout.css'] + componentCssAll + pageCssAll),
  '样式里不再定义 .pill（已彻底改名 .tag）');
ok(!/class="pill\b/.test([...fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'))]
  .map((id) => path.join(ROOT, 'public', 'console', 'pages', id, 'page.html'))
  .filter((file) => fs.existsSync(file))
  .map((file) => fs.readFileSync(file, 'utf8')).join('\n')), '页面 html 不再手写 .pill');
const agentModelModule = fs.readFileSync(path.join(componentDir, 'agent-model', 'agent-model.js'), 'utf8');
const configPageSource = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'config', 'page.js'), 'utf8');
ok(/noticesHost = null/.test(agentModelModule)
  && /FIELDS\.unshift\(\{ name: `\$\{prefix\}ModelNotices`/.test(agentModelModule)
  && /mountAgentModel\(host, \{[\s\S]{0,300}?noticesHost: \$\('agentNoticeMount'\)/.test(configPageSource),
  '模型卡的提示条在表单上方：默认铺在字段表首位，全局配置传到整张卡最上面');
const noticeCalls = (agentModelModule.match(/mountAlert\(noticesEl, /g) ?? []).length;
const boxedCalls = (agentModelModule.match(/boxed: true/g) ?? []).length;
ok(noticeCalls > 0 && boxedCalls === noticeCalls, '模型卡的提示条全部用带框变体（boxed）');
const uiModule = fs.readFileSync(path.join(ROOT, 'public', 'console', 'js', 'ui.js'), 'utf8');
ok(!/function (simpleTable|renderTable)\(/.test(uiModule), 'ui.js 不再自带表格生成器（已搬到 components/table.js）');
// 搜索框：外观只有一处（components/search-box），页面里每个搜索输入都必须写明 type="search"。
const searchBoxCss = fs.readFileSync(path.join(componentDir, 'search-box', 'search-box.css'), 'utf8');
ok(/input\.search-box \{/.test(searchBoxCss), 'search-box.css 用 input.search-box 定义外观（不依赖 type 属性选择器）');
ok(!/\.search-wrap input\s*,?/.test(layerText['base.css'] + layerText['layout.css']) && !/input\.search-box \{/.test(layerText['base.css'] + layerText['layout.css']),
  '全局层不再重复定义搜索框外观');
const searchInputs = [];
for (const id of fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'))) {
  const file = path.join(ROOT, 'public', 'console', 'pages', id, 'page.html');
  if (!fs.existsSync(file)) continue;
  for (const m of fs.readFileSync(file, 'utf8').matchAll(/<input[^>]*search-box[^>]*>/g)) searchInputs.push({ id, tag: m[0] });
}
ok(searchInputs.length === 0, `页面级搜索框已全部进组件/字段规格，page.html 里不再手写搜索框（实际 ${searchInputs.length}）`);
ok(searchInputs.every(({ tag }) => /type="search"/.test(tag)), `页面内搜索框都写明 type="search"（${searchInputs.filter(({ tag }) => !/type="search"/.test(tag)).map(({ id }) => id).join(', ') || '全部正确'}）`);
ok(/class="[^"]*search-box/.test(html.match(/<input id="consoleSearch"[^>]*>/)?.[0] ?? ''), '全局搜索框也走 search-box 组件类');
for (const id of ['skills', 'commands']) {
  const module = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', id, 'page.js'), 'utf8');
  ok(/from '\.\.\/\.\.\/components\/table\/table\.js'/.test(module) && /tableHtml\(|dataTableHtml\(|groupedTableHtml\(/.test(module), `${id} 页改用 components/table/table.js 的表格组件`);
}
// MCP 页是主从布局（server 列表 → 详情），复用 split-view 组件而不是表格；
// 工具栏进左栏的槽，右栏是两节卡（属性 / 工具）。
const mcpModule = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'mcp', 'page.js'), 'utf8');
ok(
  /from '\.\.\/\.\.\/components\/split-view\/split-view\.js'/.test(mcpModule)
  && /splitViewHtml\(|splitItemHtml\(/.test(mcpModule),
  'mcp 页改用 components/split-view 的主从布局组件',
);
ok(/splitViewHtml\(\{[\s\S]{0,200}?toolbar: toolbarMarkup\(/.test(mcpModule), 'MCP 工具栏下沉到左栏（split-view 的工具栏槽）');
ok(/cardHtml\(/.test(mcpModule) && !/mcp-detail-head|mcp-tool-list|class="tag tag--/.test(mcpModule),
  'MCP 右栏是分节卡，徽标与工具栏一律走组件');
const mcpCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'mcp', 'page.css'), 'utf8');
ok(!/\.mcp-tool-list|\.mcp-tool(\.|\s|\{)| \.mcp-detail\b/.test(mcpCss), 'MCP 页不再自带第二套表格与详情样式');
// 表单组件：16 个工厂 + createForm 内核 + 字段注解，缺一个都会让页面迁移时踩空。
const formModule = fs.readFileSync(path.join(componentDir, 'form', 'form.js'), 'utf8');
for (const fn of ['textField', 'numberField', 'passwordField', 'textareaField', 'selectField', 'radioGroup', 'checkboxGroup', 'checkboxField', 'switchField', 'fileField', 'dateField', 'timeField', 'datetimeField', 'timeRangeField', 'readonlyField', 'formActions', 'formCallout', 'customField', 'checkListField', 'checkTableField', 'statusBadge', 'inlineActions', 'createForm', 'renderFields']) {
  ok(new RegExp(`export function ${fn}\\(`).test(formModule), `form.js 导出 ${fn}`);
}
ok(/type === 'section'/.test(formModule), 'renderFields 支持 section 分组');
ok(/form-cols/.test(formModule), 'renderFields 输出走 12 列栅格');
const formCss = fs.readFileSync(path.join(componentDir, 'form', 'form.css'), 'utf8');
ok(/.field-error {/.test(formCss) && /.form-actions {/.test(formCss), 'form.css 自带字段错误行与动作区样式');
ok(/.field-row {/.test(formCss), 'form.css 定义行原语 .field-row');
ok(/.field-block > .field-notes {/.test(formCss), '注解区在行外的 .field-notes 里');
ok(!/\.field-row > \.field-label \{[^}]*\b(min-)?height:/.test(formCss), '标签列不许自己写 height/min-height（高度由行决定）');
ok(/\.field-row > \.field-label \{[^}]*margin: 0 !important/.test(formCss), '标签列必须清空继承来的 margin');
ok(/\.field-block--switch/.test(formCss) && /field-block--switch/.test(formModule), '开关行走 .field-block--switch（仅页头工具条收成紧凑 auto/auto）');
ok(!/\bstyle=\"/.test(formModule), '表单组件不用内联 style（CSP style-src \'self\'）');

const msgUsers = ['public/console/js/app.js', 'public/console/pages/config/page.js', 'public/console/pages/overview/page.js', 'public/console/pages/overview/usage.js', 'public/console/pages/persona/page.js'];
const rawMsg = msgUsers.filter((rel) => /className = 'meta (ok|err)'/.test(fs.readFileSync(path.join(ROOT, rel), 'utf8')));
ok(rawMsg.length === 0, `没有页面再手写 className='meta ok|err'（${rawMsg.join(', ') || '全部走 setMsg'}）`);

// 基础层（CONSOLE_UI_REWORK.md §3）：栅格顺序、输入外观不按 type 属性、语义令牌齐全。
const gridIndex = html.indexOf('/console/css/grid.css');
ok(gridIndex > 0, 'index.html 引入 css/grid.css');
ok(gridIndex < html.indexOf('/console/components/card/card.css'), 'grid.css 在组件样式之前加载（栅格先于组件）');
const tokensCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'css', 'tokens.css'), 'utf8');
for (const token of ['--space-4', '--radius-md', '--color-surface', '--bp-sm']) {
  ok(new RegExp(`${token}\\s*:`).test(tokensCss), `tokens.css 定义 ${token}`);
}
const gridCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'css', 'grid.css'), 'utf8');
ok(/\.cols \{/.test(gridCss) && /\.col-6 \{/.test(gridCss), 'grid.css 提供 12 列栅格（.cols/.col-*）');
ok(/@media \(min-width:760px\)/.test(gridCss) && /@media \(min-width:1180px\)/.test(gridCss), 'grid.css 带 sm/lg 两个响应式断点');
const strictInputRules = [...layerText['base.css'].replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/input\[type=(text|search|password|number)\][^{]*\{[^}]*background:/g)].map((m) => m[0]);
ok(strictInputRules.length === 0, `基础输入外观不再按 type 属性匹配（残留 ${strictInputRules.length} 处）`);
ok(/:where\(input:not\(\[type=checkbox\]\)/.test(layerText['base.css']), '基础输入外观改为元素级 :where() 选择器');
const barePageInputs = [];
for (const id of fs.readdirSync(path.join(ROOT, 'public', 'console', 'pages'))) {
  const file = path.join(ROOT, 'public', 'console', 'pages', id, 'page.html');
  if (!fs.existsSync(file)) continue;
  for (const m of fs.readFileSync(file, 'utf8').matchAll(/<input\b[^>]*>/g)) {
    if (!/\btype="/.test(m[0])) barePageInputs.push(`${id}: ${m[0].slice(0, 60)}`);
  }
}
ok(barePageInputs.length === 0, `页面里的 <input> 都写明 type（缺 ${barePageInputs.length} 处：${barePageInputs.slice(0, 3).join(' | ')}）`);

// 控件标尺与页面收口（方案 A / L4）：尺寸只能来自令牌，手写控件只降不升，页面不许拆行原语。
console.log('## 控件标尺与五类非字段控件');
for (const token of ['--control-h', '--control-h-sm', '--badge-h', '--field-label-w']) {
  ok(new RegExp(`${token}\\s*:`).test(tokensCss), `tokens.css 定义控件标尺 ${token}`);
}
const baseCssText = fs.readFileSync(path.join(ROOT, 'public', 'console', 'css', 'base.css'), 'utf8');
ok(/^\.btn \{[\s\S]*?height:\s*var\(--control-h/m.test(baseCssText), '控件按钮 .btn 高度取自 --control-h（裸 button 保持通用外观，不挂标尺）');
ok(/height:\s*var\(--control-h/.test(layerText['base.css']), '输入框/下拉框高度取自 --control-h');
ok(/\.field-switch \{[\s\S]*?height: var\(--control-h/m.test(formCss), '开关高度与控件同标尺');
ok(/\.control-row \{/.test(formCss) && /\.control-grow \{/.test(formCss), 'form.css 提供控件行原语 .control-row / .control-grow');
ok(/\.field-checklist \{/.test(formCss) && /\.field-check-item \{/.test(formCss), 'form.css 提供复核清单 .field-checklist / .field-check-item');
const tableComponentCss = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'table', 'table.css'), 'utf8');
ok(/\.table-wrap,[\s\S]*?\.tool-log-table \{/.test(tableComponentCss), '表格容器 .table-wrap / .tool-log-table 由 components/table/table.css 提供');
ok(!/\.field-table\b/.test(formCss), 'form.css 不自带表格外观（checkTable 复用表格组件）');
ok(/import \{ dataTableHtml \}/.test(formModule) && /dataTableHtml\(\{/.test(formModule), 'checkTableField 调用 components/table 的 dataTableHtml');
const tableComponentJs = fs.readFileSync(path.join(ROOT, 'public', 'console', 'components', 'table', 'table.js'), 'utf8');
ok(/export function dataTableHtml\(/.test(tableComponentJs) && /export function initDataTables\(/.test(tableComponentJs), '表格组件导出 dataTableHtml / initDataTables');
ok(/\.table-toolbar \{/.test(tableComponentCss) && /\.table-toolbar-main \{/.test(tableComponentCss), '表格工具栏 .table-toolbar 由表格组件提供');
ok(/\.table-footer \{/.test(tableComponentCss) && /\.pager \{/.test(tableComponentCss) && /\.pager-btn \{/.test(tableComponentCss), '分页 .table-footer / .pager /.pager-btn 由表格组件提供');
ok(/\.status-badge[\s\S]*?\.is-pill \{/.test(componentCss('form')), '状态徽标 .status-badge / .is-pill 只在 components/form/form.css 定义一次');
ok(!/^\.status-badge \{/m.test(layerText['layout.css'] + layerText['base.css']), '全局层不再定义状态徽标外观');

// 棘轮：social-v2 已清零，其余页面的手写控件数量只许下降；迁移一页就把基线改成该页的新值（最终全 0）。
const BARE_CONTROL_BASELINE = {
  overview: 0, plugins: 0, usage: 0,
  operations: 0, sessions: 10, behaviors: 0, mcp: 0, skills: 0,
  config: 13, scheduler: 0, persona: 0,
};
const bareByPage = {};
for (const page of consolePageDirs(ROOT)) {
  if (!page.html) continue;
  const text = fs.readFileSync(page.html, 'utf8');
  // 弹窗右上角的关闭按钮属于 modal 组件的固定结构，不算「页面手写控件」。
  const raw = (text.match(/<(input|button|select|textarea)\b/g) || []).length;
  const modalChrome = (text.match(/<button class="modal-close"/g) || []).length;
  // 分区标签是 .page-tabs 组件的固定结构，不属于「手写表单控件」。
  const tabButtons = (text.match(/<button[^>]*class="[^"]*page-tab[^"]*"/g) || []).length;
  bareByPage[page.id] = raw - modalChrome - tabButtons;
}
const bareRegressed = Object.entries(bareByPage)
  .filter(([id, count]) => count > (BARE_CONTROL_BASELINE[id] ?? 0))
  .map(([id, count]) => `${id}: ${BARE_CONTROL_BASELINE[id] ?? 0} → ${count}`);
ok(bareRegressed.length === 0, `页面手写控件只降不升（${bareRegressed.join('；') || '全部在基线内'}）`);

// 开关是 <button role="switch">，值在 aria-checked 上：页面没有 createForm 就必须自己 bindSwitches，
// 否则点击完全没反应、`.checked` 读出来是 undefined（scheduler 真踩过：开关点不动 + 保存把 enabled 写坏）。
const unboundSwitchPages = [];
for (const page of consolePageDirs(ROOT)) {
  const spec = page.fields ? fs.readFileSync(page.fields, 'utf8') : '';
  if (!/type:\s*'switch'|switchField\(/.test(spec)) continue;
  const js = page.js ? fs.readFileSync(page.js, 'utf8') : '';
  if (!/bindSwitches\(|createForm\(/.test(js)) unboundSwitchPages.push(page.id);
}
ok(unboundSwitchPages.length === 0, `用开关的页面都绑了点击委托（${unboundSwitchPages.join('、') || '全部已绑'}）`);

// 机制与风格面板的字段来自后端下发的 spec（GET /api/platforms/:id/behavior → spec.fields），
// 本地没有 fields.js，上面那条按 fields 判定的循环会把它跳过 —— 这里单独钉一次。
// 旧的「字段来自 profiles/behavior-engines/*.yml + 本地 fields.js」已随行为档案层删除。
const behaviorPanelModule = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'platforms', 'behavior-panel.js'), 'utf8');
// createForm 自带开关点击处理；面板自己再绑 bindSwitches 会双触发（点两次等于没点），
// 所以这里要求表单走 createForm 且不再单独绑开关。
ok(/spec:\s*\{ fields: \[\] \}/.test(behaviorPanelModule)
  && /createForm\(/.test(behaviorPanelModule)
  && !/bindSwitches\(/.test(behaviorPanelModule),
  '机制与风格面板绑定开关点击（createForm 接管，字段规格由 /api/platforms/:id/behavior 的 spec 下发）');
ok(/r\.spec \?\? state\.spec/.test(behaviorPanelModule), '保存后用响应里的 spec 刷新字段规格（不在前端硬编码默认值）');
ok(/function controlValue\(/.test(behaviorPanelModule) && /function flatValue\(/.test(behaviorPanelModule)
  && !/behaviorFromValues\(/.test(behaviorPanelModule) && !/\.path\b/.test(behaviorPanelModule),
  '行为表单只搬扁平值（controlValue/flatValue），不在前端解析字段路径');

// 弹窗必须挂在 body 上（片段被注入 .card，.card 的动画/滤镜会给 position:fixed 造包含块），
// 且页面脚本要用组件 API（openModal/closeModal），不能自己切 hidden。
const schedulerJs = fs.readFileSync(path.join(ROOT, 'public/console/pages/scheduler/page.js'), 'utf8');
ok(html.includes('id="schedEditorOverlay"'), '定时任务编辑器弹窗挂在骨架里（#schedEditorOverlay）');
ok(/import \{[^}]*openModal[^}]*\} from '\.\.\/\.\.\/components\/modal\/modal\.js'/.test(schedulerJs), '定时任务页用 modal 组件打开编辑器（不自己切 hidden）');
ok(!/schedEditor'\)\.hidden/.test(schedulerJs), '定时任务页不再用 .hidden 控制编辑器显隐');

// 下拉框统一由 components/select 装饰（原生箭头方向固定、贴边、无展开动画）；
// 日期用 components/date 的「文本框 + 日历按钮 + 隐藏原生 date」——
// 原生 date 三段式输入不能整段键入（20261225 会变成 202612-02-05），所以可见控件是文本框。
const selectJs = fs.readFileSync(path.join(ROOT, 'public/console/components/select/select.js'), 'utf8');
const routerJs = fs.readFileSync(path.join(ROOT, 'public/console/js/router.js'), 'utf8');
const dateJs = fs.readFileSync(path.join(ROOT, 'public/console/components/date/date.js'), 'utf8');
ok(fs.existsSync(path.join(ROOT, 'public/console/components/select/select.css')), '下拉框组件有 select.css');
ok(/export function decorateSelects/.test(selectJs) && /export function initSelects/.test(selectJs), '下拉框组件导出 decorateSelects / initSelects');
ok(/initSelects/.test(routerJs), '路由器启动时调 initSelects（动态插入的 select 也会被装饰）');
ok(html.includes('/console/components/select/select.css'), 'index.html 引入 select.css');
ok(fs.existsSync(path.join(ROOT, 'public/console/components/date/date.css')), '日期字段组件有 date.css');
ok(/export function initDateFields/.test(dateJs), '日期字段组件导出 initDateFields');
ok(/initDateFields/.test(routerJs), '路由器启动时调 initDateFields');
ok(html.includes('/console/components/date/date.css'), 'index.html 引入 date.css');
ok(
  html.includes('class="date-field-text" id="schedStartDate"') && html.includes('data-date-native="schedStartDate"'),
  '定时任务编辑器用日期字段组件（文本框 + 日历按钮 + 隐藏原生 date）',
);

// 时间同理：原生 time 是两段式，不能整段键入；免打扰合并成「时间段 00:00 ～ 07:00」一行。
const timeJs = fs.readFileSync(path.join(ROOT, 'public/console/components/time/time.js'), 'utf8');
const schedFieldsJs = fs.readFileSync(path.join(ROOT, 'public/console/pages/scheduler/fields.js'), 'utf8');
ok(fs.existsSync(path.join(ROOT, 'public/console/components/time/time.css')), '时间字段组件有 time.css');
ok(/export function initTimeFields/.test(timeJs), '时间字段组件导出 initTimeFields');
ok(/initTimeFields/.test(routerJs), '路由器启动时调 initTimeFields');
ok(html.includes('/console/components/time/time.css'), 'index.html 引入 time.css');
ok(
  schedFieldsJs.includes('id="schedQuietStart"') && schedFieldsJs.includes('data-time-native="schedQuietStart"') && schedFieldsJs.includes('class="field-unit">～'),
  '免打扰合并为「时间段 起始 ～ 结束」一行（时间字段组件）',
);

const rowHacks = [];
for (const page of consolePageDirs(ROOT)) {
  if (!page.css) continue;
  const text = fs.readFileSync(page.css, 'utf8');
  for (const rule of text.matchAll(/\.field-(row|control|block)[^{]*\{[^}]*\}/g)) {
    if (/display:\s*(flex|grid)|grid-template-columns|(min-)?height:\s*\d/.test(rule[0])) rowHacks.push(`${page.id}: ${rule[0].replace(/\s+/g, ' ').slice(0, 50)}`);
  }
}
ok(rowHacks.length === 0, `页面样式不覆盖 .field-row/.field-control 布局（${rowHacks.length} 处：${rowHacks.slice(0, 2).join(' | ')}）`);

// 页面里用到的类名必须有样式定义；3 个历史遗留（未见任何 CSS/JS 使用）先进白名单，迁移该页时删掉。
const LEGACY_UNDEFINED_CLASSES = new Set(['dsh-model-row', 'u-overflow-auto', 'role-defaults']);
const cssFilesAll = [...['tokens', 'base', 'layout', 'grid', 'utilities'].map((name) => path.join(cssDir, `${name}.css`))];
for (const name of fs.readdirSync(componentDir)) {
  const file = path.join(componentDir, name, `${name}.css`);
  if (fs.existsSync(file)) cssFilesAll.push(file);
}
for (const page of consolePageDirs(ROOT)) if (page.css) cssFilesAll.push(page.css);
const cssAllText = cssFilesAll.map((file) => fs.readFileSync(file, 'utf8')).join('\n');
const definedClasses = new Set([...cssAllText.matchAll(/\.([A-Za-z][A-Za-z0-9_-]*)/g)].map((m) => m[1]));
const undefinedClasses = [];
for (const page of consolePageDirs(ROOT)) {
  if (!page.html) continue;
  const text = fs.readFileSync(page.html, 'utf8');
  for (const m of text.matchAll(/class="([^"]+)"/g)) {
    for (const name of m[1].split(/\s+/)) {
      if (name && !definedClasses.has(name) && !LEGACY_UNDEFINED_CLASSES.has(name)) undefinedClasses.push(`${page.id}.${name}`);
    }
  }
}
ok(undefinedClasses.length === 0, `页面类名都有样式定义（未定义 ${undefinedClasses.length} 个：${[...new Set(undefinedClasses)].slice(0, 4).join(', ')}）`);

// 插件 Agent 会话：平台登记、key 形状与工作区可见性
const bridgeSrc = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
ok(bridgeSrc.includes("namespaces: { plugin: { direct: 'direct' } }"), '插件 Agent 会话登记为命名空间，不参与多平台判定');
ok(bridgeSrc.includes('function pluginSessionKey('), '插件 Agent 会话有独立的 key 构造（plugin:direct:<插件>.<用途>）');
ok(
  /function deliverWakeV2\(key, reason, promptOpts = \{\}\) \{\n(\s*\/\/.*\n)?\s*const parsed = parseKey\(key\);/.test(bridgeSrc),
  '唤醒投递按 key 的地址进上下文（多平台并存时也能组装 key）',
);
ok(
  bridgeSrc.includes('internalWorkspace(`plugin-${pluginId}`, pluginAgentLabel(pluginId, label), { hidden: false })'),
  '插件 Agent 会话的工作区对用户可见',
);

// 用量图：没有平台的消耗必须单独成图例，不能静默堆进柱子里
const usageSrc = fs.readFileSync(path.join(ROOT, 'public', 'console', 'pages', 'overview', 'usage.js'), 'utf8');
ok(usageSrc.includes("pf ? platformLabel(pf) : '未归属'"), '用量图把无平台的消耗标成「未归属」');

// 黑话插件：列表走精简字段，详情按需取，evidence 不进列表
const slangSrcPath = path.join(ROOT, 'builtin-plugins', 'slang', 'index.mjs');
const slangSrc = fs.readFileSync(slangSrcPath, 'utf8');
ok(slangSrc.includes('entries.slice(offset, offset + limit).map(liteEntry)'), '黑话列表逐条走精简字段');
ok(/const LIST_CHUNK = 200;/.test(slangSrc), '黑话列表按页下发（667 条一次全给会撞内核 256KB 上限）');
const liteStart = slangSrc.indexOf('function liteEntry(');
const liteBlock = slangSrc.slice(liteStart, slangSrc.indexOf('\n}', liteStart) + 2);
ok(liteStart >= 0 && !/evidence/.test(liteBlock), '精简字段不携带 evidence（避免列表响应撞内核 256KB 上限）');
ok(slangSrc.includes("path: '/entries'"), '黑话详情有按需取接口');

console.log(bad === 0 ? '\n全部通过' : `\n${bad} 项失败`);
if (bad > 0) process.exit(1);

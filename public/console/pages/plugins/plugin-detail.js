// 插件详情：二级页（#plugins/<id>[/<tab>]）的正文。
//
// 与平台详情同构：页头（components/detail-head）+ 标签页 + 一整张大卡（detail-panel），
// 标签回答三个问题：
//   概览  这个插件是什么（状态、版本、权限、钩子、入口）+ 调用计数 + 最近一次错误
//   配置  configSchema 生成的表单
//   审计  内核记下的安装、卸载与配置写入
// 数据来自 /api/plugins/<id>：清单只给摘要，审计与计数器只有这个接口才有。
// 页头的状态动作条（更新 / 重载 / 启停 / 卸载）与清单卡片同一组接口，操作后就地重画；
// 写配置成功后只让清单刷新，本页不重挂——重挂会把状态位文案与用户刚敲的值一起冲掉。
import { esc, fmtDateTime, showConsoleToast } from '../../js/ui.js';
import { api, apiBlob } from '../../js/api.js';
import { detailHeadHtml } from '../../components/detail-head/detail-head.js';
import { detailCardsHtml, detailPanelHtml, detailSectionHtml } from '../../components/detail-panel/detail-panel.js';
import { tileIconHtml } from '../../components/tile/tile.js';
import { alertHtml } from '../../components/alert/alert.js';
import { keyValueHtml } from '../../components/key-value/key-value.js';
import { renderMarkdown } from '../../components/markdown/markdown.js';
import { tag } from '../../components/tag/tag.js';
import { mountPluginFrame } from '../../js/plugin-frame.js';
import { initTabs, tabsHtml } from '../../components/tabs/tabs.js';
import { bindSwitches, inlineActions, renderFields } from '../../components/form/form.js';
import { readSchemaPatch, schemaFields } from '../../components/form/schema.js';
import { confirmBox } from '../../components/message-box/message-box.js';

const BACK_LABEL = '返回插件清单';
const CONFIG_MOUNT = '<div id="pluginConfigMount"></div>';
const DOC_MOUNT = '<div id="pluginDocMount"><span class="meta">读取中…</span></div>';
const STATE_LABELS = { enable: '启用', disable: '停用', reload: '重载', uninstall: '卸载', update: '更新' };

/**
 * 标签按插件能力出现：概览看「是什么」，配置改「写什么」，说明看作者写的 README，审计查「干过什么」。
 * 说明只在清单声明了 files.detail 时才有。
 */
function tabsFor(item) {
  // 说明讲「这个插件是什么」，配置讲「怎么调」——先读说明再改配置，顺序跟人的阅读习惯一致。
  const tabs = [{ id: 'overview', label: '概览' }];
  if (item?.hasDetail) tabs.push({ id: 'detail', label: '说明' });
  tabs.push({ id: 'config', label: '配置' });
  // 声明了界面就一直给标签：没启用时标签页里提示先启动，不把入口藏起来。
  if (typeof item?.console === 'string' && item.console !== '') {
    tabs.push({ id: 'console', label: '界面' });
  }
  tabs.push({ id: 'audit', label: '审计' });
  return tabs;
}

let root = null; // 详情视图容器（page.js 的 [data-plugins-view="detail"]）
let mountedId = '';
let detailTabs = null;
let plugin = null; // 当前插件（/api/plugins/<id> 的 plugin）
let schema = null; // 它的 configSchema；没有就只展示原始配置
let tab = 'overview'; // 当前标签（路由的一部分）
let loadToken = 0; // 换插件 / 离开时让在途响应作废
let onBack = null; // 返回清单：由 page.js 把 sub 写空
let onTab = null; // 切标签：由 page.js 把 tab 写进地址栏
let onChanged = null; // 写成功后的刷新回调（由 page.js 提供：重拉清单）
let marketSource = ''; // 非空表示看的是市场里没装的条目：数据改走市场接口
let entry = null; // 市场条目（marketSource 非空时才有）
let updateInfo = null; // /api/plugins/<id>/update 的结果：有新版时页头才出现「更新」

/** 一组短标记；空数组写「—」，别留空单元格。 */
function tagsOf(list) {
  const items = (list ?? []).map((name) => tag(name));
  return items.length ? items.join(' ') : '<span class="meta">—</span>';
}

/** 时间戳：ISO 字符串 → 本地 `YYYY-MM-DD HH:MM`；读不出来给空串。 */
function fmtStamp(iso) {
  const ms = Date.parse(String(iso ?? ''));
  return Number.isFinite(ms) ? fmtDateTime(ms) : '';
}

/** 只要时分：计数卡的副文案用。 */
function fmtClock(iso) {
  const ms = Date.parse(String(iso ?? ''));
  if (!Number.isFinite(ms)) return '';
  return new Date(ms).toLocaleTimeString('zh-CN', { hour12: false }).slice(0, 5);
}

/** 四张一眼卡：版本、作者、下载量、星标。缺数据写 —，卡片位置不因缺数据而增减。 */
function marketCardsHtml(item) {
  const market = entry ?? updateInfo?.entry ?? null;
  const available = updateInfo?.status === 'available';
  const missing = market ? '市场未提供' : '该插件不在索引里';
  const number = (value) => (Number.isFinite(Number(value)) ? Number(value).toLocaleString('zh-CN') : '—');
  return detailCardsHtml([
    {
      title: '版本',
      value: available ? `${item.version ?? '—'} → ${updateInfo.latest}` : `v${item.version ?? '—'}`,
      hint: available ? '落后' : updateInfo?.status === 'latest' ? '最新' : market ? '索引版本' : '该插件不在索引里',
      text: true,
    },
    { title: '作者', value: market?.author || '—', hint: market?.author ? '' : missing, text: true },
    { title: '下载量', value: number(market?.downloads), hint: 'Release 资产下载', text: true },
    { title: '星标', value: number(market?.stars), hint: '仓库星标', text: true },
  ]);
}

/** 审计页的计数卡：都是本次启动以来的进程内值，副文案给「最近一次」或规模。 */
function opsCardsHtml(item) {
  const counters = item.counters ?? {};
  return detailCardsHtml([
    {
      title: '钩子调用',
      value: String(Number(counters.hookCalls) || 0),
      hint: counters.lastHookAt ? `最近 ${fmtClock(counters.lastHookAt)}` : '',
    },
    {
      title: '调用失败',
      value: String(Number(counters.hookErrors) || 0),
      hint: counters.lastErrorAt ? `最近 ${fmtClock(counters.lastErrorAt)}` : '',
    },
    {
      title: '事件丢弃',
      value: String(Number(counters.observeDropped) || 0),
      hint: '队列满时丢掉最旧的事件',
    },
    {
      title: '热重载',
      value: String(Number(counters.reloads) || 0),
      hint: '开发时重载才累加',
    },
  ]);
}

/** 仓库：索引里的仓库地址优先，没有就回落到作者主页；只显示 owner/repo，title 给全 URL。 */
function repositoryLink(item) {
  const market = entry ?? updateInfo?.entry ?? null;
  const url = String(market?.repository?.url || market?.homepage || '');
  if (!url) return '';
  const label = url.replace(/^https?:\/\/[^/]+\//, '').replace(/\/$/, '') || url;
  return `<a href="${esc(url)}" title="${esc(url)}" target="_blank" rel="noopener noreferrer">${esc(label)}</a>`;
}

/** 版本值：当前版本，落后时跟一枚金色箭头标签（与清单卡片同一说法）。 */
function versionValue(item) {
  if (!item.version) return '<span class="meta">—</span>';
  const current = `<code>${esc(item.version)}</code>`;
  if (updateInfo?.status !== 'available') return current;
  return `${current} ${tag(`↑ v${updateInfo.latest}`, {
    type: 'warning',
    title: `有新版本：v${item.version} → v${updateInfo.latest}`,
  })}`;
}

/** 来源：市场装的说清是哪个源，内置单独说，其余一律「未知」——目录里手动放的没有来源证据。 */
function originValue(item) {
  const origin = item.origin ?? null;
  if (origin?.source === 'market') {
    const name = origin.market ? ` · <code>${esc(origin.market)}</code>` : '';
    return `市场${name}`;
  }
  return item.builtin ? '内置' : '未知';
}

/** 只读事实：一条一条列，不分组——组标题在窄栏里只会增加噪音；每条都显示，没有值写「—」。 */
function factsRows(item) {
  const market = entry ?? updateInfo?.entry ?? null;
  const dash = '<span class="meta">—</span>';
  const published = market?.publishedAt ? fmtStamp(market.publishedAt) : '';
  const platforms = item.platforms ?? [];
  const transports = item.transports ?? [];
  const agents = item.agentProviders ?? [];
  const scope = transports.length || agents.length
    ? [
      transports.length ? `传输 ${tagsOf(transports)}` : '',
      agents.length ? `Agent ${tagsOf(agents)}` : '',
    ].filter(Boolean).join('　')
    : dash;
  return [
    ['版本', versionValue(item)],
    ['作者', market?.author ? esc(market.author) : dash],
    ['发布时间', published ? `<code>${esc(published)}</code>` : dash],
    ['仓库', repositoryLink(item) || dash],
    ['分类', market?.category ? esc(market.category) : dash],
    ['标签', tagsOf(item.tags)],
    ['平台', platforms.length && !platforms.includes('all') ? tagsOf(platforms) : '<span class="meta">所有平台</span>'],
    ['桥接版本', item.coreVersion ? `<code>${esc(item.coreVersion)}</code>` : '<span class="meta">所有桥接版本</span>'],
    ['API 版本', item.apiVersion != null ? `<code>${esc(String(item.apiVersion))}</code>` : dash],
    ['传输 / Agent', scope],
  ];
}

/** 审计正文：一行一条，字段按 key=value 摊平（时间与事件名放在最前）。 */
function auditText(item) {
  const audit = Array.isArray(item.audit) ? item.audit.slice(-12) : [];
  if (!audit.length) return '暂无审计记录';
  return audit.map((entry) => {
    const fields = Object.entries(entry)
      .filter(([key]) => key !== 'ts' && key !== 'event')
      .map(([key, value]) => `${key}=${typeof value === 'string' ? value : JSON.stringify(value)}`)
      .join(' ');
    return `${entry.ts || ''} ${entry.event || ''} ${fields}`.trimEnd();
  }).join('\n');
}



function overviewHtml(item) {
  return [
    detailSectionHtml({
      title: '市场信息',
      note: '四张卡都来自插件市场的索引；不在索引里的插件显示为 —。',
      body: marketCardsHtml(item),
    }),
    detailSectionHtml({ title: '基本信息', body: keyValueHtml({ rows: factsRows(item) }) }),
  ].join('');
}

function configHtml(item) {
  const declared = Boolean(item.configSchema);
  return detailSectionHtml({
    title: '插件配置',
    note: declared
      ? '字段来自插件声明的 <code>configSchema</code>：保存后写入 <code>config.json</code> 的 <code>plugins</code> 段并重载该插件。'
      : '这个插件没有声明 <code>configSchema</code>：下面只展示它当前的原始配置。',
    body: CONFIG_MOUNT,
  });
}

function docHtml() {
  // 说明正文本身就是一份 Markdown（插件作者写的第一行通常是标题），
  // 不再叠一层「说明 + 文件来自 files.detail」的分区头，避免同一屏出现两个标题。
  return detailSectionHtml({ body: DOC_MOUNT });
}

/** 插件自带的页面：直接铺在内容区，不套卡片、不加说明——它就是插件自己的界面。 */
function consoleFrameHtml(item) {
  const rel = String(item.console || '')
    .replace(/^\/+/, '')
    .split('/')
    .filter(Boolean)
    .map(encodeURIComponent)
    .join('/');
  return `<iframe class="ext-frame" title="${esc(item.name || item.id)}" src="${esc(`/console-ext/${encodeURIComponent(item.id)}/${rel}`)}"></iframe>`;
}

/** 审计页的运行状态：装上之后才有的事实，概览里一律不出现。 */
function auditFactsRows(item) {
  const counters = item.counters ?? {};
  const dash = '<span class="meta">—</span>';
  const loadError = item.error ? `<span class="meta err" title="${esc(item.error)}">${esc(item.error)}</span>` : '';
  const hookError = counters.lastErrorAt ? `<div class="meta">钩子失败 · ${esc(fmtStamp(counters.lastErrorAt))}</div>` : '';
  const loadedAt = fmtStamp(item.updatedAt);
  const fileAt = fmtStamp(item.fileUpdatedAt);
  const dir = String(item.source?.dir ?? '');
  const main = String(item.source?.main ?? '');
  return [
    ['来源', originValue(item)],
    ['加载于', loadedAt ? `<code>${esc(loadedAt)}</code>` : dash],
    ['文件修改于', fileAt ? `<code>${esc(fileAt)}</code>` : dash],
    ['入口', dir ? `<code>${esc(dir)}</code>${main ? `<div class="meta"><code>${esc(main)}</code></div>` : ''}` : dash],
    ['权限', tagsOf(item.permissions)],
    ['钩子', tagsOf(item.hooks)],
    ['命令', tagsOf(item.commands)],
    ['动作', tagsOf(item.actions)],
    ['最近错误', loadError || hookError || '<span class="meta">没有记录</span>'],
  ];
}

function auditHtml(item) {
  return [
    detailSectionHtml({
      title: '运行状态',
      note: '装上之后才有的事实：来源、加载时间、入口，以及清单声明并注册的能力面。',
      body: keyValueHtml({ rows: auditFactsRows(item) }),
    }),
    detailSectionHtml({
      title: '计数',
      note: '计数是本次启动以来的进程内值：重启桥接后归零，不做持久化。',
      body: opsCardsHtml(item),
    }),
    detailSectionHtml({
      title: '最近审计',
      note: '内核把安装、卸载与配置写入都记在这里（最近 12 条）。',
      body: `<pre class="plugin-log-pre" id="pluginDetailLogs">${esc(auditText(item))}</pre>`,
    }),
  ].join('');
}

function paintPanel() {
  const host = root?.querySelector(`[data-plugin-section="${tab}"]`);
  if (!host || !plugin || host.childElementCount) return;
  const isConsole = tab === 'console';
  const showFrame = isConsole && plugin.status === 'active';
  if (showFrame) {
    host.innerHTML = consoleFrameHtml(plugin);
    const frame = host.querySelector('iframe.ext-frame');
    if (frame) mountPluginFrame(frame);
    return;
  }
  if (isConsole) {
    // 停用插件的页面不会被注册：在卡片里说明，不另起外层、也不另给启动按钮（页头已有「启用」）。
    host.innerHTML = alertHtml({
      type: 'info',
      title: '插件已停用',
      description: `${plugin.name || plugin.id} 停用期间不会加载它的页面。启用后切回「界面」即可打开。`,
    });
    return;
  }
  if (tab === 'overview') host.innerHTML = overviewHtml(plugin);
  else if (tab === 'config') {
    host.innerHTML = configHtml(plugin);
    mountConfig(plugin);
  } else if (tab === 'detail') {
    host.innerHTML = docHtml();
    mountDoc(plugin);
  } else if (tab === 'audit') host.innerHTML = auditHtml(plugin);
}

/** 说明正文：读到哪画到哪，包内图片换成 blob URL（接口只认请求头，<img src> 带不了令牌）。 */
async function mountDoc(item) {
  const host = root?.querySelector('#pluginDocMount');
  if (!host) return;
  const mine = loadToken;
  let data;
  try {
    data = await api(`/api/plugins/${encodeURIComponent(item.id)}/detail`);
  } catch (error) {
    host.innerHTML = `<p class="meta err">${esc(error?.message || '读取失败')}</p>`;
    return;
  }
  if (mine !== loadToken || !root) return;
  if (!data?.ok) {
    host.innerHTML = `<p class="meta err">${esc(data?.error || '没有说明文档')}</p>`;
    return;
  }
  await renderMarkdown(host, data.markdown, {
    onResolveImage: (src) => assetUrl(item.id, src, mine),
  });
}

const assetUrls = new Set();

/** 相对路径 → `/api/plugins/<id>/asset?path=` 的 blob URL；取不到就返回 null，图会被去掉。 */
async function assetUrl(id, src, mine) {
  try {
    const blob = await apiBlob(`/api/plugins/${encodeURIComponent(id)}/asset?path=${encodeURIComponent(src)}`);
    if (!blob || mine !== loadToken) return null;
    const url = URL.createObjectURL(blob);
    assetUrls.add(url);
    return url;
  } catch {
    return null;
  }
}

function releaseAssetUrls() {
  for (const url of assetUrls) URL.revokeObjectURL(url);
  assetUrls.clear();
}

/** 页头的状态动作条：与清单卡片同一组动作；内置插件是只读的，不给卸载。 */
function updateButtonHtml() {
  // 有新版时它排在最前：这是「这次进来值得做的事」，启停与重载是日常维护。
  return updateInfo?.status === 'available'
    ? '<button class="btn small primary" type="button" data-plugin-state="update" title="装上市场里的新版本">更新</button>'
    : '';
}

function stateActionsHtml(item) {
  const update = updateButtonHtml();
  const toggle = item.status === 'active'
    ? '<button class="btn small disable" type="button" data-plugin-state="disable">停用</button>'
    : '<button class="btn small enable" type="button" data-plugin-state="enable">启用</button>';
  const uninstall = item.builtin ? '' : '<button class="btn small danger" type="button" data-plugin-state="uninstall">卸载</button>';
  // 顺序：更新（有事要做）→ 重载（换实例）→ 启停（当前状态）→ 卸载（不可逆，离得最远）。
  return `${update}<button class="btn small" type="button" data-plugin-state="reload">重载</button>${toggle}${uninstall}`;
}

function shellHtml(item) {
  const frame = item.status === 'active' && tabsFor(item).some(t => t.id === 'console');
  // 一张卡装完：页头、标签条与当前标签的正文都在同一张卡里。
  // 「界面」标签的正文由插件自己的页面直接铺在内容区（见 paintPanel）。
  return `
    <div class="detail-view" data-plugin-detail>
      ${detailPanelHtml({
    className: 'plugin-detail-panel',
    body: `${detailHeadHtml({
      title: item.name || item.id,
      code: item.id,
      icon: tileIconHtml(item.icon ? { src: item.icon } : null, item.name || item.id),
      meta: esc(item.description || '这个插件没有写说明。'),
      // 状态与版本已经在「基本信息」里，页头不再重复一份徽标。
      actions: stateActionsHtml(item),
      backLabel: BACK_LABEL,
    })}
      ${tabsHtml({ compact: true, active: tab, attr: 'data-plugin-tab', label: '插件详情分段', items: tabsFor(item) })}
      <div data-plugin-panel-card data-plugin-panel-body>
        ${tabsFor(item).filter(t => !frame || t.id !== 'console').map(({ id }) =>
    `<div data-plugin-section="${id}" class="detail-body"${tab === id ? '' : ' hidden'}></div>`).join('')}
      </div>`,
  })}
      ${frame ? `<div class="plugin-surface" data-plugin-frame-host data-plugin-section="console"${tab === 'console' ? '' : ' hidden'}></div>` : ''}
    </div>`;
}

/** 配置表单：字段由 configSchema 生成；动作条（保存 / 测试）跟在字段后面。 */
function mountConfig(item) {
  const host = root?.querySelector('#pluginConfigMount');
  if (!host) return;
  schema = item.configSchema ?? null;
  if (!schema) {
    const raw = Object.keys(item.config ?? {}).length
      ? `<pre class="plugin-log-pre" id="pluginConfigRaw">${esc(JSON.stringify(item.config, null, 2))}</pre>`
      : '';
    host.innerHTML = `<div class="plugin-config-none">该插件未声明配置项。${raw ? '下面是它当前的原始配置。' : ''}</div>${raw}`;
    return;
  }
  renderFields(host, schemaFields(schema, item.config ?? {}), { columns: 1 });
  bindSwitches(host);
  for (const [key, field] of Object.entries(schema.properties)) {
    const rule = field.visibleWhen;
    if (!rule) continue;
    const group = host.querySelector(`[data-field-wrap="cfg__${key}"]`);
    const control = host.querySelector(`[data-field="cfg__${rule.field}"]`);
    if (!control || !group) continue;
    const update = () => { group.hidden = control.value !== rule.value; };
    control.addEventListener('change', update);
    update();
  }
  host.insertAdjacentHTML('beforeend', inlineActions({
    items: [
      { id: 'pluginConfigSave', label: '保存配置', variant: 'primary' },
      { id: 'pluginConfigTest', label: '测试配置' },
    ],
    status: 'pluginConfigMsg',
  }));
}

/** 状态位文字写在该卡的动作条里；卡已被重画时什么也不做。 */
function setStatus(id, text) {
  const el = root?.querySelector(`#${id}`);
  if (el) el.textContent = text;
}

async function saveConfig(testOnly) {
  if (!plugin || !schema) return;
  const mine = loadToken;
  const changed = onChanged;
  let patch;
  try {
    patch = readSchemaPatch(schema, root?.querySelector('#pluginConfigMount'));
  } catch (error) {
    setStatus('pluginConfigMsg', `配置不是合法 JSON：${error?.message || '解析失败'}`);
    return;
  }
  setStatus('pluginConfigMsg', testOnly ? '测试中…' : '保存中…');
  try {
    const data = testOnly
      ? await api(`/api/plugins/${encodeURIComponent(plugin.id)}/test`, 'POST', { config: patch })
      : await api(`/api/plugins/${encodeURIComponent(plugin.id)}/config`, 'PATCH', { config: patch });
    if (!data?.ok) throw new Error(data?.error || '未知错误');
    if (!testOnly) changed?.();
    if (mine !== loadToken) return;
    setStatus('pluginConfigMsg', testOnly ? '配置校验通过' : (data.warning || '已保存并重载'));
    showConsoleToast(testOnly ? '配置校验通过' : `${plugin.id} 配置已保存`);
  } catch (error) {
    if (mine !== loadToken) return;
    setStatus('pluginConfigMsg', `${testOnly ? '测试' : '保存'}失败：${error?.message || '未知错误'}`);
  }
}

/**
 * 启停 / 重载 / 卸载：与清单卡片同一组接口。
 * 成功后用响应里的摘要就地重画（不重拉详情、不跳路由），配置草稿与当前标签都保留。
 */
async function runStateAction(action, button) {
  if (!plugin) return;
  const mine = loadToken;
  const changed = onChanged;
  const id = plugin.id;
  const label = STATE_LABELS[action] || action;
  if (action === 'uninstall' && !(await confirmBox({ message: `卸载 ${id}？目录会移到 state/_trash，不会硬删。`, danger: true, confirmText: '卸载' }))) return;
  if (button) button.disabled = true;
  let data;
  try {
    data = action === 'uninstall'
      ? await api(`/api/plugins/${encodeURIComponent(id)}`, 'DELETE')
      : action === 'update'
        ? await api(`/api/plugins/${encodeURIComponent(id)}/update`, 'POST')
        : await api(`/api/plugins/${encodeURIComponent(id)}/${action}`, 'POST');
    if (!data?.ok) throw new Error(data?.error || '未知错误');
    showConsoleToast(action === 'update' ? `已更新到 v${data?.to || '新版本'}` : `${id} 已${label}`);
  } catch (error) {
    if (button) button.disabled = false;
    showConsoleToast(`${id} ${label}失败：${error?.message || '未知错误'}`, 'danger');
    return;
  }
  changed?.();
  if (mine !== loadToken) return;
  // 卸载后详情没有对象了，退回清单；更新换了实例，重拉一份详情；其余动作就地重画。
  if (action === 'uninstall') { onBack?.(); return; }
  if (action === 'update') { await load(id); return; }
  if (data.plugin) {
    plugin = { ...plugin, ...data.plugin };
    paint(plugin);
  } else {
    await load(id);
  }
}

/** 写口按钮与标签跳转的事件委托：页面重画后不需要重新绑定。 */
function onClick(event) {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest('[data-detail-back]')) { onBack?.(); return; }
  const stateButton = event.target.closest('[data-plugin-state]');
  if (stateButton) { void runStateAction(stateButton.dataset.pluginState, stateButton); return; }
  if (event.target.closest('[data-market-install]')) { void installFromMarket(event.target.closest('[data-market-install]')); return; }
  if (event.target.closest('#pluginConfigSave')) { void saveConfig(false); return; }
  if (event.target.closest('#pluginConfigTest')) { void saveConfig(true); return; }
}

function paint(item) {
  if (!root) return;
  // 标签可能是深链带来的：这个插件没有说明时，「说明」要退回概览。
  if (!tabsFor(item).some((entry) => entry.id === tab)) tab = 'overview';
  releaseAssetUrls();
  root.innerHTML = shellHtml(item);
  detailTabs = initTabs(root.querySelector('.tabs'), {
    attr: 'data-plugin-tab', panels: root, panelAttr: 'data-plugin-section',
    onChange: (next) => onTab?.(next),
  });
  paintPanel();
}

async function load(id) {
  if (marketSource) return loadMarket(id);
  detailTabs = null;
  updateInfo = null;
  const mine = ++loadToken;
  root.innerHTML = detailPanelHtml({
    body: detailHeadHtml({ title: id, meta: '读取中…', backLabel: BACK_LABEL }),
  });
  try {
    const data = await api(`/api/plugins/${encodeURIComponent(id)}`);
    if (mine !== loadToken || !root) return;
    if (!data?.plugin) throw new Error('插件不存在');
    plugin = data.plugin;
    paint(plugin);
    // 更新检查可能访问多个远端索引，只补市场信息，保留已挂载的表单和页头。
    void api(`/api/plugins/${encodeURIComponent(id)}/update`).then((update) => {
      if (mine !== loadToken || !root || !['available', 'latest'].includes(update?.status)) return;
      updateInfo = update;
      const overview = root.querySelector('[data-plugin-section="overview"]');
      if (overview?.childElementCount) overview.innerHTML = overviewHtml(plugin);
      if (update.status === 'available') {
        root.querySelector('.detail-head-actions').insertAdjacentHTML('afterbegin', updateButtonHtml());
      }
    }).catch(() => {});
  } catch (error) {
    if (mine !== loadToken || !root) return;
    plugin = null;
    schema = null;
    root.innerHTML = detailPanelHtml({
      body: `${detailHeadHtml({ title: id, meta: '读取失败', backLabel: BACK_LABEL })}
        ${detailSectionHtml({ title: '读取失败', body: `<p class="meta err">${esc(error?.message || '未知错误')}</p>` })}`,
    });
  }
}

/**
 * 在二级页的宿主里挂载某个插件的详情。
 * @param {HTMLElement} target 详情视图容器（page.js 的 [data-plugins-view="detail"]）
 * @param {string} id 插件 id（来自子路由）
 * @param {{tab?: string, onTab?: (tab: string) => void, onBack?: () => void, onChanged?: () => void}} [options]
 *   tab 是路由里的标签（不认识就回概览）；onTab / onBack 把标签与返回交给路由；
 *   onChanged 写成功后的清单刷新
 */
export function mountPluginDetail(target, id, options = {}) {
  if (root && root === target && mountedId === id && !marketSource) {
    tab = String(options.tab || 'overview');
    if (detailTabs) {
      if (!tabsFor(plugin).some(item => item.id === tab)) tab = 'overview';
      if (detailTabs.current() !== tab) detailTabs.select(tab, { emit: false });
      paintPanel();
    }
    return;
  }
  unmountPluginDetail();
  if (!target || !id) return;
  root = target;
  mountedId = id;
  onBack = options.onBack ?? null;
  onTab = options.onTab ?? null;
  onChanged = options.onChanged ?? null;
  tab = String(options.tab ?? '') || 'overview';
  marketSource = String(options.market ?? '');
  entry = null;
  root.addEventListener('click', onClick);
  void load(id);
}

/** 拆掉详情（回清单 / 换插件时调）：清掉在途请求、委托监听与模块级状态。 */
export function unmountPluginDetail() {
  if (!root) return;
  loadToken += 1;
  releaseAssetUrls();
  root.removeEventListener('click', onClick);
  root.innerHTML = '';
  root = null;
  mountedId = '';
  detailTabs = null;
  plugin = null;
  schema = null;
  tab = 'overview';
  marketSource = '';
  entry = null;
  updateInfo = null;
  onBack = null;
  onTab = null;
  onChanged = null;
}

// ── 市场条目 ────────────────────────────────────────────────────────────────
// 从市场点进来的条目还没装进内核，拿不到 status / hooks / 审计，数据改走市场接口；
// 页面骨架与插件详情同构（页头 + 一整张大卡），装好之后就地换回插件详情。

/** 市场条目的正文：基本信息与 README 都在索引里，不额外打请求。 */
function marketShellHtml(item) {
  const rows = [
    ['版本', esc(item.version)],
    ['作者', item.author ? esc(item.author) : '<span class="meta">—</span>'],
    ['分类', item.category ? tag(item.category, { type: 'primary' }) : '<span class="meta">没有标注</span>'],
    ['标签', tagsOf(item.tags)],
    ['下载量', Number.isFinite(item.downloads) ? String(item.downloads) : '<span class="meta">—</span>'],
    ['发布时间', item.publishedAt ? esc(String(item.publishedAt).slice(0, 10)) : '<span class="meta">—</span>'],
    ['主页', item.homepage ? `<a href="${esc(item.homepage)}" target="_blank" rel="noreferrer">${esc(item.homepage)}</a>` : '<span class="meta">—</span>'],
    ['仓库', item.repository?.url ? `<a href="${esc(item.repository.url)}" target="_blank" rel="noreferrer">${esc(item.repository.url)}</a>` : '<span class="meta">—</span>'],
  ];
  return `
    <div class="detail-view" data-plugin-detail>
      ${detailPanelHtml({
    body: detailHeadHtml({
      title: item.title || item.name,
      code: item.name,
      icon: tileIconHtml(item.icon ? { src: item.icon } : null, item.title || item.name),
      meta: esc(item.description || '这个条目没有写说明。'),
      badges: [tag(`v${item.version}`, { type: 'primary' })],
      actions: '<button class="btn small primary" type="button" data-market-install>安装</button>',
      backLabel: '返回市场',
    }),
  })}
      <section class="detail-panel">
        <div class="detail-body">
          ${detailSectionHtml({ title: '基本信息', body: keyValueHtml({ rows }) })}
          ${detailSectionHtml({ title: '说明', body: item.readme ? renderMarkdown(item.readme) : '<p class="meta">这个条目没有写说明。</p>' })}
        </div>
      </section>
    </div>`;
}

/** 先问服务端装没装：装过就直接落回插件详情，两套视图不各说各话。 */
async function loadMarket(name) {
  const mine = ++loadToken;
  updateInfo = null; // 市场条目还没装进来，没有「可更新」这回事
  root.innerHTML = detailPanelHtml({
    body: detailHeadHtml({ title: name, meta: '读取中…', backLabel: BACK_LABEL }),
  });
  try {
    const query = new URLSearchParams({ source: marketSource, name });
    const data = await api(`/api/plugins/market/detail?${query.toString()}`);
    if (mine !== loadToken || !root) return;
    if (data?.installed) {
      marketSource = '';
      entry = null;
      await load(name);
      return;
    }
    entry = data?.entry ?? null;
    if (!entry) throw new Error('条目不存在');
    root.innerHTML = marketShellHtml(entry);
  } catch (error) {
    if (mine !== loadToken || !root) return;
    entry = null;
    root.innerHTML = detailPanelHtml({
      body: `${detailHeadHtml({ title: name, meta: '读取失败', backLabel: BACK_LABEL })}
        ${detailSectionHtml({ title: '读取失败', body: `<p class="meta err">${esc(error?.message || '未知错误')}</p>` })}`,
    });
  }
}

/** 装上之后就地换成插件详情：id 以服务端返回的为准，索引里的 name 只用来定位条目。 */
async function installFromMarket(button) {
  if (!entry || !marketSource) return;
  const name = entry.name;
  const mine = loadToken;
  const changed = onChanged;
  if (button) button.disabled = true;
  try {
    const data = await api('/api/plugins/market/install', 'POST', { source: marketSource, name });
    if (!data?.ok) throw new Error(data?.error || '安装失败');
    const id = data?.plugin?.id || name;
    showConsoleToast(`已安装 ${id}`);
    changed?.();
    if (mine !== loadToken) return;
    marketSource = '';
    entry = null;
    await load(id);
  } catch (error) {
    if (button) button.disabled = false;
    showConsoleToast(`安装 ${name} 失败：${error?.message || '未知错误'}`, 'danger');
  }
}

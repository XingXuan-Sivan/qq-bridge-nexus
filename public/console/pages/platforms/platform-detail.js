// 平台详情：二级页（#platforms/<side>:<id>[/<tab>]）的正文，按标签页展开。
//
// 标签按「看什么」切，两侧基本盘一致，用户平台多两页（调度机制 / 行为表现）：
//   概览          这条实例此刻是什么状态（运行期、入站出站、探活、设为默认）+ 资产计数 + 诊断
//   配置          可写项（条目开关、configSchema 生成的表单、Agent 平台的模型与思考强度）
//   能力          能做什么（一句话结论 + 只读分组）+ 声明的动作能力 + 动作快照 + 原始声明（折叠）
//   调度机制      什么时候被叫醒、一回合多久、发言上限（scheduling 段；只有用户平台有）
//   行为表现      平台事实与语感提示词 + 表达字段（只有用户平台有）
// 页头下面那句结论由注册表下发（`entry.promise.text`）：前端不拼「能发 / 不能发」，
// 也不在这层维护第二张中文表 —— 否则接口与界面会对同一件事给出两个答案。
//
// 数据来自统一注册表的那一份快照（page.js 传进来的条目），只有需要正文的面板
// （平台机制说明、平台行为、调度字段、动作快照）才各自去请求自己的接口。
//
// 两侧的「运行期」语义不同，界面上分开说：
//   · 用户平台每一条条目就是一个实例（平台 + 账号），各有自己的入站管线：`enabled`
//     决定它装配不装配，`inboundState` 是它此刻的连接结论，`outbound` 是它发消息
//     会走的实现；`active` 只是默认实例（出站没有地址上下文时的兜底）；
//   · Agent 平台装配的是同一个单例，`active` 就是当前在跑的那个。
//
// 版面：页头（返回 + 平台名 + 徽标，components/detail-head）/ 结论行 / 标签条 / 面板；
// 面板是整页一张大卡（components/detail-panel），卡内按分区排，需要描边的小内容用小卡。
import { esc, fmtAgoMs, fmtDateTime, showConsoleToast } from '../../js/ui.js';
import { api } from '../../js/api.js';
import { collapseHtml } from '../../components/collapse/collapse.js';
import { detailHeadHtml } from '../../components/detail-head/detail-head.js';
import { detailCardsHtml, detailPanelHtml, detailSectionHtml } from '../../components/detail-panel/detail-panel.js';
import { keyValueHtml } from '../../components/key-value/key-value.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { initTabs, tabsHtml } from '../../components/tabs/tabs.js';
import { bindSwitches, getSwitch, inlineActions, renderFields } from '../../components/form/form.js';
import { hasSchemaFields, readSchemaPatch, schemaFields } from '../../components/form/schema.js';
import { mountPromptCard } from '../../components/prompt-card/prompt-card.js';
import { mountAgentModel } from '../../components/agent-model/agent-model.js';
import { capabilityLabel, conversationTypeLabel, conversationTypeTone, inboundStateLabel, inboundStateTone, outboundViaLabel } from '../../js/registry.js';
import { mountBehaviorPanel } from './behavior-panel.js';
import { mountSchedulingPanel } from './scheduling-panel.js';

const SIDE_LABEL = { user: '用户平台', agent: 'Agent 平台' };
const SOURCE_LABEL = { builtin: '内置', plugin: '插件', 'profile-only': '只有配置目录', 'config-only': '只有配置条目' };
const SOURCE_HINT = {
  builtin: '随桥接一起装配的平台适配器。',
  plugin: '由插件在运行期注册的平台，没有配置目录。',
  'profile-only': '磁盘上有配置目录，但运行期没装配：在这里改的配置不会生效。',
  'config-only': '配置里有这条实例，但没有声明目录也没有实现：它不会被装配。',
};
const LEVEL_LABEL = { error: '错误', warn: '警告' };
const LEVEL_TONE = { error: 'tag--danger', warn: 'tag--warning' };
/** 条目开关在表单里的字段名：它不是 configSchema 的字段，由页面自己读。 */
const ENABLED_FIELD = 'platformEnabled';
/** 配置表单的挂载点：两侧共用同一个 id（同一时刻只挂一个平台），字面量只写一处。 */
const CONFIG_MOUNT = '<div id="platformConfigMount"></div>';
/** 模型卡的挂载点：只有声明了 models 能力位的 Agent 平台才有这张卡。 */
const MODEL_MOUNT = '<div id="platformModelMount"></div>';

let root = null; // 详情根节点（[data-platform-view="detail"]）
let entry = null; // 当前平台条目（注册表快照里的一份）
let tab = 'connect';
let onChanged = null; // 写成功后的刷新回调（由 page.js 提供：重拉注册表并重画）
let detailTabs = null; // 切标签：由 page.js 把 sub/tab 写进地址栏
let onBack = null; // 返回清单：由 page.js 切回 #platforms
// 同一详情内复用已挂载的编辑面板。切走时保留 DOM 和正在进行的加载。
const editorPanels = new Map();

/** 标签：两侧共前三页，用户平台多「调度机制」与「行为表现」两页。 */
const TABS_COMMON = Object.freeze([
  { id: 'overview', label: '概览' },
  { id: 'config', label: '配置' },
  { id: 'capabilities', label: '能力' },
]);
const TAB_SCHEDULING = Object.freeze({ id: 'scheduling', label: '调度机制' });
const TAB_BEHAVIOR = Object.freeze({ id: 'behavior', label: '行为表现' });

function tabsOf(item) {
  return item?.side === 'user' ? [...TABS_COMMON, TAB_SCHEDULING, TAB_BEHAVIOR] : TABS_COMMON;
}

function tagsOf(list, render) {
  const items = list.filter(Boolean).map(render);
  return items.length ? items.join(' ') : '<span class="meta">—</span>';
}

// ── 连接 ────────────────────────────────────────────────────────────────────

/**
 * 原始声明矩阵：这个 Agent 平台声明了哪些能力位。
 * 它只在「能力 › 原始声明」里出现：主标签给小结论，逐条声明留给要对照 yml 的人。
 */
function capabilityMatrix(item) {
  return [['能力位', tagsOf(item.capabilities ?? [], (name) => `<span class="tag">${esc(capabilityLabel(name))}</span>`)]];
}

/** 运行期状态：「装配的是哪个」（active）与「配置面选的是哪个」（configured）是两件事。 */
function runtimeStateCell(item) {
  if (item.active) {
    return item.side === 'user'
      ? '<span class="tag tag--success">默认实例</span>'
      : '<span class="tag tag--success">当前启用</span>';
  }
  if (item.configured) return '<span class="tag tag--warning">已设为默认，重启后生效</span>';
  return '<span class="tag">非默认</span>';
}

/** 入站结论：结论本身、它的细节，以及平台能不能把事件交给业务体。 */
function inboundCell(item) {
  const state = item.inboundState ?? null;
  const tone = inboundStateTone(state?.state);
  const tag = `<span class="tag ${tone}">${esc(inboundStateLabel(state?.state))}</span>`;
  const detail = state?.detail ? `<div class="meta">${esc(state.detail)}</div>` : '';
  // 正文契约：没声明 rawEvent 的平台只能进到准入与会话映射，管线会把事件按
  // `body_unsupported` 丢弃 —— 与其让人猜「为什么收到了却没回应」，不如写出来。
  const body = item.rawEvent
    ? ''
    : '<div class="meta">未声明正文契约（rawEvent）：入站事件会在唤醒前被丢弃</div>';
  return `${tag}${detail}${body}`;
}

/** 来源：正常来源（内置 / 插件）不用解释，只有「只有一半」的两种才要一行说明。 */
function sourceCell(item) {
  const hint = SOURCE_HINT[item.source] ?? '';
  const needHint = item.source === 'profile-only' || item.source === 'config-only';
  return `<code>${esc(item.source)}</code>${needHint && hint ? `<div class="meta">${esc(hint)}</div>` : ''}`;
}

/** 出站：走哪个实现（用户平台的 connect() 与 send() 是两回事）。 */
function outboundCell(item) {
  const out = item.outbound ?? {};
  return `${esc(outboundViaLabel(out.via))}${out.owner ? `<div class="meta">插件 ${esc(out.owner)}</div>` : ''}`;
}

/** 探活结论：结论本身 + 时间与地址，与页头徽标同一个来源。 */
function probeCell(item) {
  const probe = item.probe ?? null;
  if (!probe) return '<span class="meta">本次运行里还没探活过</span>';
  if (probe.ok) {
    return `<span class="tag tag--success">通过</span><div class="meta">${esc(probe.at || '')}${probe.url ? ` · ${esc(probe.url)}` : ''}</div>`;
  }
  return `<span class="tag tag--danger">未通过</span><div class="meta">${esc(probe.error || '未响应')}</div>`;
}

/** 状态卡上的动作：探活与设为默认（两条写口都在注册表上，不新开数据源）。 */
function stateActions(item) {
  if (item.side === 'agent') {
    return [
      { id: 'platformProbe', label: '探活' },
      // 已经设为默认就不必再点一次：重启后它会变成「当前启用」。
      ...(item.configured ? [] : [{ id: 'platformSetDefault', label: '设为默认平台', variant: 'primary' }]),
    ];
  }
  return item.configured ? [] : [{ id: 'platformSetUserDefault', label: '设为默认实例', variant: 'primary' }];
}

/**
 * 概览 ›「运行状态」分区：事实用键值网格横着铺（两对一行），操作跟在下面。
 *
 * 字段按侧给：Agent 平台没有「条目开关」与「出站」这两个概念，多一条探活结论。
 */
function stateSectionHtml(item) {
  const rows = [
    ['所在侧', esc(SIDE_LABEL[item.side] ?? item.side)],
    ['来源', sourceCell(item)],
    ['运行期', runtimeStateCell(item)],
  ];
  if (item.owner) rows.push(['所有者', `<code>${esc(item.owner)}</code>`]);
  if (item.side === 'user') {
    rows.push(['条目开关', item.enabled === false
      ? '<span class="tag tag--warning">已停用</span>'
      : '<span class="tag tag--success">已启用</span>']);
    rows.push(['入站', item.inbound ? inboundCell(item) : '<span class="tag tag--warning">只出不进</span><div class="meta">平台没提供 connect()：入站消息不会进入准入与唤醒</div>']);
    rows.push(['出站', outboundCell(item)]);
  }
  if (item.side === 'agent') {
    rows.push(['上次探活', probeCell(item)]);
  }
  return detailSectionHtml({
    title: '运行状态',
    note: item.side === 'user'
      ? '默认实例只决定没有地址上下文时出站用哪个账号（<code>config.json</code> 的 <code>platforms.active.user</code>）。'
      : '默认 Agent 平台是桥接启动时装配的那个（<code>config.json</code> 的 <code>platforms.active.agent</code>）：连接层句柄在启动时就绑定了，所以换平台要重启。',
    body: `${keyValueHtml({ rows })}
      ${inlineActions({ items: stateActions(item), status: item.side === 'user' ? 'platformUserMsg' : 'platformAgentMsg' })}`,
  });
}

/**
 * 概览 ›「运行事实」分区：这条平台此刻在扛什么。
 *
 * 两侧的卡片不同 —— 会话按用户平台组织，Agent 侧没有「承载会话」这件事，硬给一格只会是 0；
 * 用户平台的资产是声明的动作能力（`platform.yml` 的 `actions`），Agent 侧是执行体模块（`tools.yml`）。
 * 能力条目是执行体自证的能力面。
 * 这里不放「配置改动时间」这类只能证明文件被碰过的信息。
 */
function factsCardsHtml(item) {
  const facts = item.facts ?? null;
  const cards = [];
  if (item.side === 'user') {
    cards.push({
      title: '承载会话',
      value: facts ? String(facts.sessions) : '—',
      hint: facts && facts.activeSessions > 0 ? `近 7 天活跃 ${facts.activeSessions} 个` : '这台桥接当前管着的会话',
    });
    cards.push({
      title: '最近活动',
      value: facts?.lastActivityAt ? `${fmtAgoMs(Date.now() - facts.lastActivityAt)}前` : '还没有',
      text: true,
      hint: facts?.lastActivityAt ? fmtDateTime(facts.lastActivityAt) : '还没有收到过消息',
    });
    cards.push({
      title: '动作能力',
      value: String((item.assets?.actions?.supports ?? []).length),
      hint: 'platform.yml 的 actions 声明',
    });
  } else {
    cards.push({
      title: '执行体模块',
      value: String((item.assets?.tools ?? []).length),
      hint: 'tools.yml 的 modules',
    });
    cards.push({ title: '能力条目', value: String((item.capabilities ?? []).length), hint: '执行体自证的能力面' });
  }
  return detailCardsHtml(cards);
}

/** 诊断列表：结论是注册表判好的，页面只按级别上色。 */
function diagnosticsHtml(item) {
  const diags = Array.isArray(item.diagnostics) ? item.diagnostics : [];
  if (!diags.length) return '';
  return dataTableHtml({
    columns: [{ label: '级别', width: '80px' }, { label: '代码', width: '180px' }, { label: '说明' }],
    rows: diags.map((diag) => ({
      cells: [
        `<span class="tag ${LEVEL_TONE[diag.level] ?? ''}">${esc(LEVEL_LABEL[diag.level] ?? diag.level)}</span>`,
        `<code>${esc(diag.code)}</code>`,
        esc(diag.message || ''),
      ],
    })),
    pageSize: 10,
    empty: '没有诊断。',
  });
}

/** 诊断分区：有问题才占地方（全部正常时概览就是「状态 + 资产」两段）。 */
function diagnosticsSectionHtml(item) {
  const body = diagnosticsHtml(item);
  return body ? detailSectionHtml({ title: '诊断', note: '注册表判好的结论：级别、代码与说明。', body }) : '';
}

/**
 * 概览：这条实例此刻是什么状态（+ 能力可做的事），后面跟资产与诊断。
 *
 * 先答「能不能用」（运行期 / 入站 / 出站 / 默认），再说「磁盘上有什么」。
 * 三段同在一张大卡里，资产段再用小卡分层：一张卡一个数字。
 */
function overviewHtml(item) {
  return [
    detailSectionHtml({
      title: '运行事实',
      note: item.side === 'user'
        ? '会话数与最近活动来自运行中的会话状态；动作能力来自 <code>platform.yml</code> 的 <code>actions</code> 声明。'
        : '执行体模块来自 <code>tools.yml</code>；能力条目由执行体自证。',
      body: factsCardsHtml(item),
    }),
    stateSectionHtml(item),
    diagnosticsSectionHtml(item),
  ].join('');
}

// ── 能力（两侧同构） ────────────────────────────────────────────────────────

/**
 * 结论 + 只读分组：每组一张小卡，卡头右上角标来源，卡里是一排「名字 + id」的药丸。
 *
 * 清单与那句结论都由注册表算好（`entry.promise`）：这里只摆版式，不做「支持不支持」的
 * 判断，也不给勾选框 —— 能不能做是平台声明的**事实**，不是控制台能改的开关；
 * 真要改，改的是平台的声明文件。
 */
function promiseCardsHtml(item) {
  const groups = item.promise?.groups ?? [];
  if (!groups.length) {
    return '<p class="meta">注册表没有给出这个平台的能力结论：先看「概览」里的诊断。</p>';
  }
  return detailCardsHtml(groups.map((group) => {
    const pills = group.items.length
      ? `<div class="cap-pill-row">${group.items.map((entryItem) => `<span class="cap-pill"><span>${esc(entryItem.label)}</span><code>${esc(entryItem.id)}</code></span>`).join('')}</div>`
      : '';
    const note = group.note ? `<p class="meta">${esc(group.note)}</p>` : '';
    return {
      title: group.label,
      // 来源放卡头：它不是内容，只是「这句话从哪来」。
      actions: `<span class="tag">${esc(group.source || '平台声明')}</span>`,
      body: pills ? `${pills}${note}` : (note || '<p class="meta">这个平台没有声明这一组。</p>'),
    };
  }), { wide: true });
}

/**
 * 用户平台的声明分区：`platform.yml` 的 `actions` 段，能力位 + 默认状态 + 可挂反应。
 *
 * 「默认」只是出厂状态，不是开关：能力位声明了就是有，`defaultOff` 只决定对应 op 的初始可用性。
 */
function declaredActionsSectionHtml(item) {
  const actions = item.assets?.actions ?? {};
  const supports = Array.isArray(actions.supports) ? actions.supports : [];
  const defaultOff = Array.isArray(actions.defaultOff) ? actions.defaultOff : [];
  const reactions = Array.isArray(actions.reactions) ? actions.reactions : [];
  const note = '能力位来自 <code>platform.yml</code> 的 <code>actions</code> 段；缺这个能力位，对应动作会被裁掉。';
  if (!supports.length) {
    return detailSectionHtml({ title: '声明的动作能力', note, body: '<p class="meta">这个平台没有声明动作能力。</p>' });
  }
  return detailSectionHtml({
    title: '声明的动作能力',
    note,
    body: `${dataTableHtml({
      columns: [{ label: '动作能力' }, { label: '说明', width: '220px' }, { label: '默认', width: '90px' }],
      rows: supports.map((cap) => ({
        cells: [
          esc(cap.label || cap.id),
          `<code>${esc(cap.id)}</code>`,
          defaultOff.includes(cap.id) ? '<span class="tag">默认关闭</span>' : '<span class="tag">默认开启</span>',
        ],
      })),
      pageSize: 10,
      search: { placeholder: '搜索动作能力…' },
      meta: `${supports.length} 个能力位`,
      empty: '没有匹配的动作能力。',
    })}<p class="meta">可挂反应：${reactions.length ? reactions.map((name) => esc(name)).join('、') : '—'}</p>`,
  });
}

/** 动作状态与来源的中文名：服务端只给 on / off / unsupported 与 core / platform。 */
const ACTION_STATE_LABEL = { on: '可用', off: '已关闭', unsupported: '缺能力位' };
const ACTION_STATE_TONE = { on: 'tag--success', off: '', unsupported: 'tag--warning' };
const ACTION_SOURCE_LABEL = { core: '核心', platform: '平台' };

/**
 * 动作分区：读 `GET /api/actions` 的快照，状态与原因都由服务端算好。
 * 被裁掉的动作照样列出来 —— 少一个 op 时能在这里看到缺的是哪个能力位。
 */
function actionsSectionHtml() {
  return detailSectionHtml({
    title: '动作',
    note: '状态与原因来自 <code>GET /api/actions</code>：可用、已关闭与缺能力位都在一张表里。',
    body: '<div id="platformActionTable"><p class="meta">读取动作快照…</p></div>',
  });
}

/** 动作快照的表体：组 / 来源 / 操作 / 状态 / 说明，末尾补一句按来源核对的总结。 */
async function mountActions() {
  const host = root?.querySelector('#platformActionTable');
  if (!host) return;
  let data = null;
  try {
    data = await api('/api/actions');
    if (!data || data.ok === false) throw new Error(data?.error || '未知错误');
  } catch (error) {
    if (host.isConnected) host.innerHTML = `<p class="meta err">读取动作快照失败：${esc(error?.message ?? error)}</p>`;
    return;
  }
  // 请求回来时可能已经切到别的标签页：节点不在文档里就不再写。
  if (!host.isConnected) return;
  const groups = Array.isArray(data.groups) ? data.groups : [];
  const declared = Array.isArray(data.declared) ? data.declared : [];
  const rows = groups.flatMap((group) => (group.ops ?? []).map((op) => ({
    cells: [
      esc(group.label || group.key),
      `<span class="tag">${esc(ACTION_SOURCE_LABEL[group.source] ?? group.source ?? '—')}</span>`,
      `${esc(op.label || op.op)}<div class="meta"><code>${esc(op.op)}</code></div>`,
      `<span class="tag ${ACTION_STATE_TONE[op.state] ?? ''}">${esc(ACTION_STATE_LABEL[op.state] ?? op.state)}</span>`,
      esc(op.why || '—'),
    ],
  })));
  if (!rows.length) {
    host.innerHTML = '<p class="meta">这个平台没有动作快照。</p>';
    return;
  }
  const stat = (source) => {
    const picked = groups.filter((group) => group.source === source);
    const ops = picked.flatMap((group) => group.ops ?? []);
    return `${picked.length} 组 ${ops.length} 个 op 中 ${ops.filter((op) => op.state === 'on').length} 个可用`;
  };
  const summary = `本平台声明 ${declared.length} 个能力位，核心 ${stat('core')}，平台 ${stat('platform')}。`;
  host.innerHTML = dataTableHtml({
    columns: [{ label: '组', width: '120px' }, { label: '来源', width: '80px' }, { label: '操作' }, { label: '状态', width: '100px' }, { label: '说明' }],
    rows,
    pageSize: 20,
    search: { placeholder: '搜索动作、状态或原因…' },
    meta: `${rows.length} 个 op`,
    empty: '没有匹配的动作。',
  }) + `<p class="meta">${esc(summary)}</p>`;
  initDataTables(host);
}

/**
 * Agent 平台的执行体模块：这层不是平台能力位，而是执行体自己的工具（`fs.read`、`shell.exec` …）。
 * 风险由 `tools.yml` 的 `modules` 声明，控制台只读。
 */
function agentModulesSectionHtml(item) {
  const modules = item.assets?.tools ?? [];
  return detailSectionHtml({
    title: '执行体模块',
    note: '模块来自 <code>tools.yml</code> 的 <code>modules</code>；权限由执行体的沙箱与审批解释，控制台只负责展示。',
    body: modules.length
      ? dataTableHtml({
        columns: [{ label: '模块' }, { label: '标识', width: '180px' }, { label: '风险', width: '90px' }, { label: '说明' }],
        rows: modules.map((module) => ({
          cells: [
            esc(module.label || module.id),
            `<code>${esc(module.id)}</code>`,
            `<span class="tag">${esc(module.risk)}</span>`,
            esc(module.desc || '—'),
          ],
        })),
        pageSize: 10,
        search: { placeholder: '搜索模块名或说明…' },
        meta: `${modules.length} 个模块`,
        empty: '没有匹配的模块。',
      })
      : '<p class="meta">这个执行体没有声明模块。</p>',
  });
}

/**
 * 原始声明：逐条能力位、会话类型与发送限制，默认折叠。
 *
 * 主标签给的是结论（能做什么），这里给的是「那句话从哪一行来的」：
 * 排查「为什么它不支持图片」时能直接对上声明文件。
 */
function rawDeclarationHtml(item) {
  const rows = capabilityMatrix(item);
  if ((item.conversationTypes ?? []).length) {
    rows.push(['会话类型', tagsOf(item.conversationTypes, (type) => `<span class="tag ${conversationTypeTone(type)}">${esc(conversationTypeLabel(type))}</span>`)]);
  }
  const limits = item.limits ?? {};
  const limitText = [
    limits.chunkChars ? `单条上限 ${limits.chunkChars} 字` : '',
    limits.markdown === true ? '允许 Markdown' : limits.markdown === false ? '只发纯文本' : '',
  ].filter(Boolean).join(' · ');
  if (limitText) rows.push(['发送限制', esc(limitText)]);
  return collapseHtml({
    id: `platform-raw-${item.side}-${item.id}`,
    title: '原始声明',
    plain: true,
    body: keyValueHtml({ rows, columns: 1 }),
  });
}

/**
 * 能力：注册表给的分组 + 用户平台的动作能力与动作快照（Agent 平台是执行体模块），
 * 最后是折叠的原始声明。
 */
function capabilityHtml(item) {
  return [
    detailSectionHtml({ title: '能力清单', body: promiseCardsHtml(item) }),
    item.side === 'user' ? declaredActionsSectionHtml(item) : agentModulesSectionHtml(item),
    item.side === 'user' ? actionsSectionHtml() : '',
    rawDeclarationHtml(item),
  ].join('');
}

// ── 配置 ────────────────────────────────────────────────────────────────────
/** 模型与思考强度只属于声明了 `models` 能力位的 Agent 平台：没声明的平台在它自己的界面里改。 */
function hasModels(item) {
  return item.side === 'agent' && (item.capabilities ?? []).includes('models');
}

/**
 * 两侧的配置页：字段都是 `configSchema` 生成的，保存只发给写口。
 *
 * 用户平台多一个「启用」开关：`enabled` 是**条目级**字段（这条实例装配不装配），不在
 * `configSchema` 里，由页面自己渲染与读取；即使平台没声明 schema，这个开关照样能改。
 * Agent 平台的模型选择（提供方 / 模型 / 档位）单独一张卡：它的选项来自模型目录，
 * 不是静态 schema 能表达的。
 */
function configHtml(item) {
  const file = item.side === 'user' ? 'profiles/platforms' : 'profiles/agent-platforms';
  const where = `<code>${file}/${esc(item.id)}/${item.side === 'user' ? 'platform.yml' : 'agent-platform.yml'}</code>`;
  const hasFields = hasSchemaFields(item.configSchema);
  const model = hasModels(item)
    ? detailSectionHtml({
      title: '模型与思考强度',
      note: '选项取自平台的模型目录（实时目录优先）；改完下一条消息生效。',
      body: MODEL_MOUNT,
    })
    : '';
  const optionsNote = !hasFields
    ? `这个平台没有声明 <code>configSchema</code>：${item.side === 'user' ? '只能改「启用」与条目字段（账号）；' : ''}参数写在 ${where}，改完重启桥接生效。`
    : `表单字段就是 <code>config.json</code> 里 <code>platforms.${item.side === 'user' ? 'users' : 'agents'}.${esc(item.id)}</code> 那一份：连接参数改完要重启才重连，其余选项下一次调用生效。`;
  // Agent 平台没有 schema 时没有可写的字段：这一节只留说明，参数在文件里。
  const options = item.side === 'agent' && !hasFields
    ? detailSectionHtml({ title: '配置', note: optionsNote })
    : detailSectionHtml({ title: '配置', note: optionsNote, body: CONFIG_MOUNT });
  return options + model;
}

/** 挂载可写表单：字段由 configSchema 生成，保存只发给写口。 */
function mountConfig(item) {
  const host = root?.querySelector('#platformConfigMount');
  if (!host) return;
  const fields = [];
  if (item.side === 'user') {
    // 停用只是「下次启动不装配它」：已经跑着的连接不会因此断开，界面上要写清楚。
    fields.push({
      type: 'switch',
      name: ENABLED_FIELD,
      label: '启用这条实例',
      hint: '停用后重启桥接就不再装配它（不再收消息）；已在运行的连接不会即时断开。',
      checked: item.enabled !== false,
      onLabel: '开',
      offLabel: '关',
    });
  }
  fields.push(...schemaFields(item.configSchema, item.config ?? {}));
  renderFields(host, fields, { columns: 1 });
  bindSwitches(host);
  // 动作条不参与取值：保存按钮与状态位跟在最后一个字段后面（与插件详情同构）。
  host.insertAdjacentHTML('beforeend', inlineActions({
    items: [{ id: 'platformConfigSave', label: '保存配置', variant: 'primary' }],
    status: 'platformConfigMsg',
  }));
}

// ── 行为表现（用户平台） ──────────────────────────────────────────────
/**
 * 行为表现：先行为（触发面 → 两组表达字段 → 语感提示词），最后才是平台机制说明。
 * 行为面板自己出两块分区，这里只给它一个分节容器，不再套一层卡。
 * 顺序有讲究：机制说明是「这个平台长什么样」的背景资料，读完语感提示词再看不迟。
 * 时间与节拍不在这里：它们归「调度机制」页（scheduling 段）。
 */
function behaviorPageHtml() {
  return `<div class="detail-sections" id="platformBehaviorsHost"></div>
    <div class="prompt-card" id="platformPromptCard"></div>
    <p class="meta" id="platformPromptSections" role="status"></p>`;
}

/**
 * 结构条：管理员要一眼看出「这份资产承诺了哪几节、哪节已经被删掉、每轮投多少」。
 * 数字与缺失项都由后端算（`sectionChars` / `tags` / `contract` / `contractMissing`），前端不重复解析。
 */
function promptSectionsNote(prompt) {
  const n = (value) => Number(value ?? 0).toLocaleString('zh-CN');
  if (!prompt) return '';
  const contract = prompt.contract ?? {};
  const present = new Set([...(prompt.tags?.resident ?? []), ...(prompt.tags?.ondemand ?? [])]);
  const marks = [];
  for (const tag of contract.required ?? []) marks.push(`${present.has(tag) ? '✓' : '⚠ 缺'} <${tag}>`);
  for (const tag of contract.recommended ?? []) {
    if ((contract.required ?? []).includes(tag)) continue;
    marks.push(`${present.has(tag) ? '✓' : '⚠ 缺'} <${tag}>（可选）`);
  }
  const problems = prompt.problems ?? [];
  const lead = problems.length
    ? `⚠️ 结构不合法：${problems.map((item) => item.message ?? item.code ?? item).join('；')}（改完保存即可恢复）`
    : `${marks.join('　')}`;
  const chars = prompt.sectionChars ?? {};
  const volume = `每轮投递 ${n(chars.resident)} 字；ondemand ${n(chars.ondemand)} 字留在磁盘上，模型用 section=ondemand 现取。`;
  return `${lead}　｜　${volume}`;
}

/** 平台机制说明：正文来自 /api/platform/prompts/<id>，保存与还原都由提示词卡自己收口。 */
async function mountMechanics(item) {
  const host = root?.querySelector('#platformPromptCard');
  if (!host) return;
  const note = root?.querySelector('#platformPromptSections');
  const renderNote = (prompt) => { if (note) note.textContent = promptSectionsNote(prompt); };
  const resp = await api(`/api/platform/prompts/${encodeURIComponent(item.id)}`);
  const doc = resp?.prompt ?? resp;
  if (!resp?.ok || !doc) throw new Error(resp?.error || '读取平台机制说明失败');
  renderNote(doc);
  const promptCard = mountPromptCard(host, {
    title: '平台机制说明',
    hint: '只写平台事实：这个地方是什么样、怎么认人、内容有哪些形态、平台上有什么限制。每节用语义标签围出（如 <platform-shape>、<identity-rule>、<content-shapes>），必填项见下面的结构条；只有 <resident> 层进唤醒提示。占位符 {platform}、{displayName}、{owner} 由适配器渲染。保存写入 mechanics.md，下一轮唤醒生效。',
    value: doc.text ?? '',
    factory: doc.factoryText ?? '',
    extraActions: [{ id: 'skeleton', label: '插入骨架' }],
    onAction: async (id) => {
      if (id !== 'skeleton') return undefined;
      const r = await api(`/api/platform/prompts/${encodeURIComponent(item.id)}?skeleton=1`);
      if (!r?.ok) throw new Error(r?.error || '取骨架失败');
      return { text: r.text ?? '' };
    },
    onSave: async () => {
      const r = await api(`/api/platform/prompts/${encodeURIComponent(item.id)}`, 'PUT', { text: promptCard.getValue() });
      if (!r?.ok) throw new Error(r?.error || '保存失败');
      showConsoleToast('平台机制说明已保存');
      if (r.prompt) renderNote(r.prompt);
      const missing = r.prompt?.contractMissing ?? [];
      if (missing.length) promptCard.setStatus(`已保存，但缺少：${missing.join(' / ')}`, { warn: true });
      return { text: r.prompt?.text ?? promptCard.getValue(), factory: r.prompt?.factoryText ?? doc.factoryText ?? '' };
    },
    onRestore: async () => {
      const r = await api(`/api/platform/prompts/${encodeURIComponent(item.id)}/restore`, 'POST', {});
      if (!r?.ok) throw new Error(r?.error || '还原失败');
      showConsoleToast('已还原出厂', 'success');
      if (r.prompt) renderNote(r.prompt);
      return { text: r.prompt?.text ?? '', factory: r.prompt?.factoryText ?? '' };
    },
  });
}

// ── 调度机制（用户平台） ──────────────────────────────────────────
function mountScheduling(item) {
  const host = root?.querySelector('#platformSchedulingHost');
  if (!host) return;
  void mountSchedulingPanel(host, { platformId: item.id }).load().catch((error) => {
    host.innerHTML = `<p class="meta err">读取平台调度失败：${esc(error?.message ?? error)}</p>`;
  });
}

// ── 行为（用户平台） ──────────────────────────────────────────────
function mountBehaviors(item) {
  const host = root?.querySelector('#platformBehaviorsHost');
  if (!host) return;
  const behaviorPanel = mountBehaviorPanel(host, { platformId: item.id });
  void behaviorPanel.load().catch((error) => {
    host.innerHTML = `<p class="meta err">读取平台行为失败：${esc(error?.message ?? error)}</p>`;
  });
}

// ── 写口（两侧共用） ───────────────────────────────────────────────────────

/** 状态位文字就写在该面板的动作条里；面板已重画时什么也不做。 */
function setStatus(id, text) {
  const el = root?.querySelector(`#${id}`);
  if (el) el.textContent = text;
}

/** 探活当前平台：结论记在服务端的 `agentProbes` 里，重拉快照就能看到。 */
async function probeCurrent() {
  if (!entry) return;
  const id = entry.id;
  setStatus('platformAgentMsg', '探活中…');
  try {
    const r = await api(`/api/platforms/registry/agent/${encodeURIComponent(id)}/probe`, 'POST', {});
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    const ok = r.probe?.ok === true;
    setStatus('platformAgentMsg', ok ? '探活通过' : `未通过：${r.probe?.error || '未响应'}`);
    showConsoleToast(ok ? `${id} 探活通过` : `${id} 探活未通过`);
  } catch (error) {
    setStatus('platformAgentMsg', `探活失败：${error?.message ?? error}`);
    return;
  }
  onChanged?.();
}

/** 设为默认 Agent 平台：先探活（服务端预检），过关才落盘；换平台要重启。 */
async function setDefaultCurrent() {
  if (!entry) return;
  const id = entry.id;
  setStatus('platformAgentMsg', '预检中…');
  try {
    const r = await api('/api/config/runtime', 'POST', { defaultAgent: id });
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    setStatus('platformAgentMsg', r.requiresRestart ? '已设为默认，重启桥接后装配' : '已经是当前 Agent 平台');
    showConsoleToast(`默认 Agent 平台已改为 ${id}${r.requiresRestart ? '，重启桥接后生效' : ''}`);
  } catch (error) {
    setStatus('platformAgentMsg', `设定失败：${error?.message ?? error}`);
    return;
  }
  onChanged?.();
}

/** 设为默认用户实例：只改 `platforms.active.user`，两侧的条目都能改，不存在「探不过不放行」。 */
async function setDefaultUserCurrent() {
  if (!entry) return;
  const id = entry.id;
  setStatus('platformUserMsg', '保存中…');
  try {
    const r = await api('/api/config/runtime', 'POST', { defaultUser: id });
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    setStatus('platformUserMsg', r.requiresRestart ? '已设为默认，重启桥接后装配' : '已经是默认实例');
    showConsoleToast(`默认实例已改为 ${id}${r.requiresRestart ? '，重启桥接后生效' : ''}`);
  } catch (error) {
    setStatus('platformUserMsg', `设定失败：${error?.message ?? error}`);
    return;
  }
  onChanged?.();
}

/** 保存配置：只发给写口，不直写 config.json。用户平台多一个条目级「启用」开关。 */
async function saveCurrentConfig() {
  if (!entry) return;
  const host = root?.querySelector('#platformConfigMount');
  let patch;
  try {
    patch = readSchemaPatch(entry.configSchema, host);
  } catch (error) {
    setStatus('platformConfigMsg', `配置不是合法 JSON：${error?.message ?? '解析失败'}`);
    return;
  }
  if (entry.side === 'user') {
    const el = host?.querySelector(`[data-field="${ENABLED_FIELD}"]`);
    if (el) patch.enabled = getSwitch(el);
  }
  setStatus('platformConfigMsg', '保存中…');
  try {
    const r = await api(`/api/platforms/registry/${entry.side}/${encodeURIComponent(entry.id)}/config`, 'PATCH', patch);
    if (!r?.ok) throw new Error(r?.error || '未知错误');
    setStatus('platformConfigMsg', r.requiresRestart ? '已保存，重启桥接后重连' : '已保存');
    showConsoleToast(r.requiresRestart ? '已保存，重启桥接后生效' : '平台配置已保存');
  } catch (error) {
    setStatus('platformConfigMsg', `保存失败：${error?.message ?? error}`);
    return;
  }
  onChanged?.();
}

/** 写口按钮的事件委托：面板重画后不需要重新绑定。 */
function onActionClick(event) {
  if (!(event.target instanceof Element)) return;
  if (event.target.closest('[data-detail-back]')) { onBack?.(); return; }
  if (event.target.closest('#platformProbe')) { void probeCurrent(); return; }
  if (event.target.closest('#platformSetDefault')) { void setDefaultCurrent(); return; }
  if (event.target.closest('#platformSetUserDefault')) { void setDefaultUserCurrent(); return; }
  if (event.target.closest('#platformConfigSave')) { void saveCurrentConfig(); return; }
  // 表格工具栏上的刷新：重画当前面板（数据源仍是注册表快照与各自的读口）。
  if (event.target.closest('[data-table-refresh]')) paintPanel();
}

/** 模型卡的事件由组件自己收口：换提供方重算模型与档位，换模型重算档位，其余只重算提示条。 */
function mountModel(item) {
  const host = root?.querySelector('#platformModelMount');
  if (!host) return;
  mountAgentModel(host, { agentId: item.id, config: item.config ?? {}, prefix: 'platform', onSaved: () => onChanged?.() });
}

// ── 挂载 / 切换 ────────────────────────────────────────────────────────────
function shell(item) {
  const tabs = tabsOf(item);
  if (!tabs.some((t) => t.id === tab)) tab = 'overview';
  // 三态与列表徽标、概览里的「运行期」行同源：配置面已改但本进程没装配，不能显示成「未启用」。
  const runningLabel = item.side === 'user' ? '默认实例' : '运行期';
  const stateTag = item.active
    ? `<span class="tag tag--success">${runningLabel}</span>`
    : item.configured
      ? '<span class="tag tag--warning">待重启</span>'
      : '<span class="tag">非默认</span>';
  // 停用是「这条不装配」，与默认实例是两回事：两个徽标可以同时出现（默认但停用）。
  const enabledTag = item.side === 'user' && item.enabled === false
    ? '<span class="tag tag--warning">已停用</span>'
    : '';
  const sourceTag = `<span class="tag">${esc(SOURCE_LABEL[item.source] ?? item.source)}</span>`;
  // 一句话结论由注册表下发：能发什么 / 能不能收 / 效果，前端不拼字符串。
  const promiseText = String(item.promise?.text ?? '').trim();
  const headMeta = [
    esc(SIDE_LABEL[item.side] ?? item.side),
    item.owner ? `所有者 ${esc(item.owner)}` : '',
    item.active ? (item.side === 'user' ? '默认实例' : '当前在跑') : '',
  ].filter(Boolean).join(' · ');
  // 整页是一张大卡：页头、结论句、标签条与面板都在卡内，卡外不留裸露的页面底色。
  return `
    <div class="platform-detail detail-view">
      ${detailPanelHtml({
      body: `${detailHeadHtml({
        title: item.label || item.id,
        code: item.id,
        meta: headMeta,
        badges: [stateTag, enabledTag, sourceTag],
        backLabel: '返回平台清单',
      })}
      ${promiseText ? `<p class="platform-promise">${esc(promiseText)}</p>` : ''}
      ${tabsHtml({ compact: true, active: tab, attr: 'data-platform-tab', label: '平台详情分段', items: tabs })}
      <div class="detail-body" data-platform-panel-body></div>`,
    })}
    </div>`;
}

function paintPanel() {
  const host = root?.querySelector('[data-platform-panel-body]');
  if (!host || !entry) return;
  const cached = editorPanels.get(tab);
  if (cached) {
    host.replaceChildren(...cached);
    return;
  }
  if (tab === 'overview') {
    host.innerHTML = overviewHtml(entry);
  } else if (tab === 'config') {
    host.innerHTML = configHtml(entry);
    mountConfig(entry);
    if (hasModels(entry)) void mountModel(entry);
  } else if (tab === 'capabilities') {
    host.innerHTML = capabilityHtml(entry);
    if (entry.side === 'user') void mountActions();
  } else if (tab === 'scheduling') {
    host.innerHTML = '<div class="detail-sections" id="platformSchedulingHost"></div>';
    mountScheduling(entry);
  } else if (tab === 'behavior') {
    host.innerHTML = behaviorPageHtml();
    const card = host.querySelector('#platformPromptCard');
    void mountMechanics(entry).catch((error) => {
      if (card) card.innerHTML = `<p class="meta err">读取平台机制说明失败：${esc(error?.message ?? error)}</p>`;
    });
    mountBehaviors(entry);
  }
  if (tab === 'scheduling' || tab === 'behavior') editorPanels.set(tab, [...host.childNodes]);
  // 面板里的表格一律交给表格组件（工具栏 / 分页 / 筛选都在组件里）。
  initDataTables(host);
}

/**
 * 在二级页的宿主里挂载某个平台的详情。
 * @param {HTMLElement} target 详情视图容器（page.js 的 [data-platform-view="detail"]）
 * @param {object} item 注册表条目（含 diagnostics 时一并展示）
 * @param {{onChanged?: () => void, onTab?: (tab: string) => void, onBack?: () => void, tab?: string}} [options]
 *   onChanged 写成功后的刷新；onTab / onBack 把标签与返回交给路由；tab 是当前路由里的标签
 */
export function mountPlatformDetail(target, item, options = {}) {
  root = target;
  entry = item;
  onChanged = options.onChanged ?? null;
  onBack = options.onBack ?? null;
  // 标签来自路由（深链里带着它）：没给或不认识就回概览。
  tab = tabsOf(item).some((entryTab) => entryTab.id === options.tab) ? options.tab : 'overview';
  editorPanels.clear();
  root.innerHTML = shell(item);
  detailTabs = initTabs(root.querySelector('.tabs'), {
    attr: 'data-platform-tab', panels: root, panelAttr: 'data-platform-panel-body',
    panelOf: () => '',
    onChange: next => {
      selectPlatformTab(next);
      options.onTab?.(next);
    },
  });
  root.addEventListener('click', onActionClick);
  paintPanel();
}

// 直接点击和浏览器前进 / 后退共用面板，保留标签焦点与外层卡片。
export function selectPlatformTab(next) {
  if (!entry || !detailTabs) return;
  const key = tabsOf(entry).some(item => item.id === next) ? next : 'overview';
  if (detailTabs.current() !== key) detailTabs.select(key, { emit: false });
  if (key === tab) return;
  tab = key;
  paintPanel();
}

/** 拆掉详情（换平台 / 回清单时调）：清掉组件状态与委托监听。 */
export function unmountPlatformDetail() {
  if (!root) return;
  root.removeEventListener('click', onActionClick);
  editorPanels.clear();
  root.innerHTML = '';
  root = null;
  entry = null;
  onChanged = null;
  detailTabs = null;
  onBack = null;
}

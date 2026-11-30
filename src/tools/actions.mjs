// 动作注册表：模型可见动作的唯一定义处（核心组）。
//
// 一个「动作组」是模型能做的一类事：`key` 是提示词与工具里的组名，`summary` 是提示词里那一句，
// `ops` 是组内可选的 op（MCP 工具里的 `op` 参数）。
//
// 这里只放**平台无关**的组。平台自己的组（拍一拍、表情包）由适配器声明到
// `src/user-side/action-groups.mjs`，本文件只负责把它们与核心组合并、排序、按能力位裁剪。
// 因此核心代码里不出现任何平台名或平台动作名。
//
// 能力位不在这里发明：`requires` 里的每一项都是平台声明（profiles/platforms/<id>/tools.yml）
// 自己列出的 flag。平台没声明的动作在生成提示词与注册工具之前就被裁掉。
//
// 这里是纯数据 + 纯函数：不发请求、不读配置、不碰会话。

/** 参数描述：type 只用于提示词与测试，真正的校验在 MCP schema 与端点里。 */
const required = (type, note) => ({ type, note, required: true });
const optional = (type, note) => ({ type, note, required: false });

/**
 * 核心组。顺序由 `CORE_ORDER_BASE + 下标 × 10` 决定，平台组的 order 从 200 起，
 * 因此核心组永远排在平台组之前。
 */
export const ACTIONS = Object.freeze([
  {
    key: 'inbox_snapshot',
    aliases: ['snapshot'],
    op: 'snapshot',
    summary: '看本回合的消息快照：since 之后的事件、连续已读水位、是否被截断。',
    params: {
      since: optional('number', '从哪个事件 seq 之后开始；省略时用会话游标'),
      limit: optional('number', '最多几条事件，默认 50，上限 100'),
      timeoutMs: optional('number', '仅 op=wait：最多等多久（毫秒），上限由平台调度配置决定'),
    },
    returns: '{ messages: [{ seq, at, kind, actor, body }], readThroughSeq, truncated, waited }',
    requires: ['inboxSnapshot'],
    maxBlockMs: 2000,
    ops: [
      { op: 'snapshot', summary: '读 since 之后的入站事件与已读水位', requires: ['inboxSnapshot'] },
      { op: 'wait', summary: '在回合里等一会儿：有新消息就带回，等到超时也没消息就返回空', requires: ['inboxSnapshot'] },
    ],
  },
  {
    key: 'say',
    aliases: ['send'],
    op: 'send',
    summary: '把要说的话发给会话：分条文本、引用、@、媒体。',
    params: {
      messages: optional('string[]', '要分条说的话，每个元素单独一条'),
      replyTo: optional('string', '要指明在回哪一句时才给；多数发言不用，私聊不带'),
      mention: optional('string', '要 @ 的 QQ 号（群聊）'),
      media: optional('{ path | url, type, name? }', 'type=image|voice|video|file'),
      reactions: optional('string[]', 'poke:<QQ号>'),
    },
    returns: '{ handle, messages, mediaPending?, quote? }',
    requires: ['say'],
    maxBlockMs: 3000,
    ops: [
      { op: 'send', summary: '发文本/媒体/引用/@，返回发送句柄', requires: ['say'] },
      { op: 'send_voice', summary: '发一条语音', requires: ['sendVoice'] },
      { op: 'list_voices', summary: '列出可用语音', requires: ['sendVoice'] },
      { op: 'search_images', summary: '搜索网图', requires: ['webImage'] },
      { op: 'preview_image', summary: '预览一张网图', requires: ['webImage'] },
      { op: 'send_web_image', summary: '把网图发到会话里', requires: ['webImage'] },
    ],
  },
  {
    key: 'turn_finish',
    aliases: ['finish'],
    op: 'finish',
    summary: '给本回合一个终态，并声明读到哪一条。',
    params: {
      terminal: required('string', 'replied | silent | deferred'),
      readThroughSeq: optional('number', '读到哪一条了，用快照返回的 readThroughSeq'),
      until: optional('string', '仅 deferred：quiet:300s / after:10m'),
      onEvent: optional('string', '仅 deferred：directed | any'),
    },
    returns: '{ terminal, readThroughSeq, deferred }',
    requires: ['turnFinish'],
    maxBlockMs: 1000,
    ops: [{ op: 'finish', summary: '交代去向（说了/不说/稍后说）', requires: ['turnFinish'] }],
  },
  {
    key: 'get_member',
    aliases: [],
    op: 'get_active_members',
    summary: '查看群成员活跃度与群友档案（可读可记）。',
    params: { op: required('string', 'get_active_members | get_person | note_person') },
    returns: '{ ok, ... }',
    requires: ['getActiveMembers'],
    maxBlockMs: 2000,
    ops: [
      { op: 'get_active_members', summary: '最近活跃成员', requires: ['getActiveMembers'] },
      { op: 'get_person', summary: '按 QQ 号看某人档案', requires: ['personProfile'] },
      { op: 'note_person', summary: '按 QQ 号记一条关于 TA 的事', requires: ['personProfile'] },
    ],
  },
  {
    key: 'memory',
    aliases: [],
    op: 'memory_recall',
    summary: '本机轻量记忆：写入、查询、召回、删除。',
    params: { op: required('string', 'memory_* 六个动作之一') },
    returns: '{ ok, ... }',
    requires: ['memory'],
    maxBlockMs: 5000,
    ops: [
      { op: 'memory_recall', summary: '按一句话检索长期记忆', requires: ['memory'] },
      { op: 'memory_note', summary: '记一句想长期记住的话', requires: ['memory'] },
      { op: 'memory_append', summary: '记一条本机轻量记忆', requires: ['memory'] },
      { op: 'memory_query', summary: '看当前会话的记忆', requires: ['memory'] },
      { op: 'memory_remove', summary: '删一条记忆', requires: ['memory'] },
      { op: 'memory_clear', summary: '清空某类记忆', requires: ['memory'] },
    ],
  },
  {
    key: 'slang',
    aliases: [],
    op: 'slang_query',
    summary: '查群黑话，或提交新候选。',
    params: { op: required('string', 'slang_query | slang_submit') },
    returns: '{ ok, ... }',
    requires: ['slangQuery'],
    maxBlockMs: 3000,
    ops: [
      { op: 'slang_query', summary: '查已确认的黑话', requires: ['slangQuery'] },
      { op: 'slang_submit', summary: '提交黑话候选给管理员', requires: ['slangSubmit'] },
    ],
  },
  {
    key: 'admin',
    aliases: [],
    op: 'get_prompt',
    summary: '管理端动作：读提示词、反馈、跨群、owner 群权限、代为转达、定时任务、自画像。',
    params: { op: required('string', 'admin 组内任一动作，见工具说明') },
    returns: '{ ok, ... }',
    requires: ['getPrompt'],
    maxBlockMs: 10000,
    ops: [
      { op: 'get_prompt', summary: '读当前规则正文', requires: ['getPrompt'] },
      { op: 'report_feedback', summary: '向管理端反馈问题', requires: ['feedback'] },
      { op: 'get_self_image', summary: '看自己的形象', requires: ['getSelfImage'] },
      { op: 'cross_group_query', summary: '受控的跨群查询', requires: ['crossGroup'] },
      { op: 'schedule_create', summary: '登记定时任务', requires: ['schedule'] },
      { op: 'schedule_list', summary: '列出定时任务', requires: ['schedule'] },
      { op: 'schedule_update', summary: '改/暂停/恢复定时任务', requires: ['schedule'] },
      { op: 'schedule_delete', summary: '删定时任务', requires: ['schedule'] },
      { op: 'owner_peek_group', summary: 'owner 看群状态', requires: ['ownerGroupAccess'] },
      { op: 'owner_group_rule', summary: 'owner 改群规则', requires: ['ownerGroupAccess'] },
      { op: 'ask_group_session', summary: '让群会话代为转达', requires: ['ownerRelay'] },
    ],
  },
]);

const CORE_ORDER_BASE = 100;
const PLATFORM_ORDER_BASE = 200;

/** key / 别名 / `<组>.<op>` → 动作条目。 */
const ACTION_INDEX = new Map();
for (const action of ACTIONS) {
  ACTION_INDEX.set(action.key, action);
  for (const alias of action.aliases ?? []) ACTION_INDEX.set(alias, action);
  for (const item of action.ops ?? []) ACTION_INDEX.set(`${action.key}.${item.op}`, { ...action, op: item.op, summary: item.summary, requires: item.requires });
}
export const ACTIONS_BY_KEY = ACTION_INDEX;

/**
 * 平台声明 → 能力位开关表。接受三种入参，因为调用方手里可能是其中任何一种：
 *   · `profiles/platforms/<id>/tools.yml` 读出的数组；
 *   · 平台对象（`{ tools: [...] }` 或 `{ capabilities: [...] }`）；
 *   · 已经算好的 `{ flag: boolean }`。
 * 没给平台时按「全都声明了」处理，供测试与目录预览使用。
 */
function flagsOf(platform) {
  if (!platform) return null;
  if (Array.isArray(platform)) return flagsFromDeclared(platform);
  if (platform.flags && typeof platform.flags === 'object') return { ...platform.flags };
  const declared = platform.tools ?? platform.capabilities;
  if (Array.isArray(declared)) return flagsFromDeclared(declared);
  return null;
}

function flagsFromDeclared(declared) {
  const flags = {};
  for (const item of declared) {
    const flag = String(item?.flag ?? item?.id ?? item ?? '').trim();
    if (!flag) continue;
    flags[flag] = item?.defaultOff !== true;
  }
  return flags;
}

/**
 * 能力位体检：动作声明了 `requires`，平台 tools.yml 里却没写这个 flag。
 *
 * 与「写了但 defaultOff」不同：后者是平台主动关的，不算错；前者是漏配，
 * 它的后果是工具面与提示词里都静默消失，所以必须在加载期报出来。
 */
export function capabilityIssues(flags, groups = []) {
  const declared = flags ?? {};
  const issues = [];
  const check = (groupKey, ops) => {
    for (const op of ops ?? []) {
      const missing = (op.requires ?? []).filter((flag) => !(flag in declared));
      if (missing.length) issues.push({ group: groupKey, op: op.op ?? groupKey, missing });
    }
  };
  for (const action of ACTIONS) check(action.key, action.ops);
  for (const group of groups ?? []) check(group.key, group.ops);
  return issues;
}

function allows(flags, requires) {
  if (!flags) return true;
  return (requires ?? []).every((flag) => flags[flag] === true);
}

/** 核心动作 → 视图。被能力位裁空的组返回 null，调用方负责过滤。 */
function coreView(action, index, flags) {
  const ops = (action.ops ?? []).filter((item) => allows(flags, item.requires));
  if (!ops.length) return null;
  const primary = ops.find((item) => item.op === action.op) ?? ops[0];
  return {
    key: action.key,
    aliases: [...(action.aliases ?? [])],
    order: CORE_ORDER_BASE + index * 10,
    summary: primary.summary ?? action.summary,
    requires: [...(primary.requires ?? action.requires)],
    params: action.params,
    returns: action.returns,
    maxBlockMs: action.maxBlockMs,
    ops: ops.map((item) => ({ op: item.op, summary: item.summary, requires: [...(item.requires ?? [])] })),
  };
}

/** 平台声明的动作组 → 视图。同样在整组被裁空时返回 null。 */
function platformView(group, flags) {
  const ops = (group.ops ?? []).filter((item) => allows(flags, item.requires));
  if (!ops.length) return null;
  return {
    key: group.key,
    aliases: [],
    order: Number.isFinite(group.order) ? group.order : PLATFORM_ORDER_BASE,
    summary: group.summary,
    requires: [...(group.requires ?? [])],
    params: {},
    returns: '{ ok, ... }',
    maxBlockMs: 60000,
    ops: ops.map((item) => ({ op: item.op, label: item.label, summary: item.summary, requires: [...(item.requires ?? [])] })),
  };
}

function coreGroups(flags) {
  return ACTIONS.map((action, index) => coreView(action, index, flags)).filter(Boolean);
}

function platformGroups(flags, groups) {
  return (groups ?? []).map((group) => platformView(group, flags)).filter(Boolean);
}

/**
 * 动作体检：控制台「动作」页读这一份，与提示词、MCP 工具面同源。
 *
 * 与 `actionsForPlatform` 的差别是不丢行：被能力位裁掉的组也留着，并标明缺哪个 flag。
 * `chars` 是这一组在当前档位下占的字数（`names` 只有组名，`groups` 组名 + 一句说明，
 * `full` 再带上 op 名）；`total` 与提示词里 `act.list` 的长度一致，用来核对「改档省了多少字」。
 */
export function describeActions(platform, groups, mode = 'full') {
  const flags = flagsOf(platform);
  const rowOf = (head, allOps, view) => ({
    key: head.key,
    label: head.label ?? head.key,
    source: head.source,
    order: head.order,
    summary: head.summary ?? '',
    requires: [...(head.requires ?? [])],
    inPrompt: Boolean(view),
    missing: flags ? [...new Set(allOps.flatMap((item) => item.requires ?? []))].filter((flag) => !(flag in flags)) : [],
    chars: view ? actionList([view], mode).length : 0,
    ops: allOps.map((item) => ({
      op: item.op,
      label: item.label ?? '',
      summary: item.summary,
      requires: [...(item.requires ?? [])],
      inPrompt: allows(flags, item.requires),
    })),
  });
  const coreRows = ACTIONS.map((action, index) => {
    const view = coreView(action, index, flags);
    return rowOf({
      key: action.key,
      label: action.key,
      source: 'core',
      order: CORE_ORDER_BASE + index * 10,
      summary: view?.summary ?? action.summary,
      requires: action.requires,
    }, action.ops ?? [], view);
  });
  const platformRows = (groups ?? []).map((group) => rowOf({
    key: group.key,
    label: group.label ?? group.key,
    source: 'platform',
    order: Number.isFinite(group.order) ? group.order : PLATFORM_ORDER_BASE,
    summary: group.summary,
    requires: group.requires,
  }, group.ops ?? [], platformView(group, flags)));
  const rows = [...coreRows, ...platformRows];
  rows.sort((a, b) => a.order - b.order || a.key.localeCompare(b.key));
  const visible = rows.filter((row) => row.inPrompt);
  return { mode, groups: rows, visible: visible.length, total: actionList(visible, mode).length };
}

/**
 * 本平台可见的动作组：核心组 + 平台声明的组，按 order 排序（同 order 按 key）。
 * `groups` 是平台声明的原始数组，调用方从 `actionGroupsOf(platformId)` 取。
 */
export function actionsForPlatform(platform, groups) {
  const flags = flagsOf(platform);
  return [...coreGroups(flags), ...platformGroups(flags, groups)].sort(
    (a, b) => a.order - b.order || a.key.localeCompare(b.key)
  );
}

/** 动作在提示词里的一行：`key：组说明（op 名 / op 名）`。
 * 只有一个 op 的组不列 op；参数与用法在工具 schema 里。
 */
export function actionSummary(action) {
  const item = typeof action === 'string' ? ACTION_INDEX.get(action) : action;
  if (!item) return '';
  const ops = (item.ops ?? []).map((entry) => entry?.op).filter(Boolean);
  const names = ops.length > 1 ? ` · ${ops.join(' / ')}` : '';
  return `${item.key}：${item.summary}${names}`;
}

/**
 * 提示词里的动作清单，按档给三种细度。
 *
 * `full` 把 op 名一起列出来，对端拿不到本 MCP 工具面时靠它知道能做什么；
 * `groups` 只留组名与一句说明，op 名由工具的 schema 自己说；
 * `names` 只留组名，用于上下文最紧张的情形。
 */
export function actionList(actions, mode = 'full') {
  const list = Array.isArray(actions) ? actions.filter(Boolean) : [];
  if (!list.length) return '';
  if (mode === 'names') return list.map((action) => action.key).join(' / ');
  if (mode === 'groups') return list.map((action) => `${action.key}：${action.summary}`).join('\n');
  return list.map((action) => actionSummary(action)).join('\n');
}

/** 当前平台可见的动作与命名器：提示词模板、平台 provider、MCP 描述共用一份算法。 */
export function actionNamers(platform, groups) {
  const available = actionsForPlatform(platform, groups);
  const byKey = new Map(available.map((action) => [action.key, action]));
  return {
    available,
    byKey,
    nameOf: (name) => byKey.get(name)?.key ?? '',
    callShape: (name) => {
      const action = byKey.get(name);
      if (!action) return '';
      const requiredParams = Object.entries(action.params ?? {})
        .filter(([, spec]) => spec?.required)
        .map(([param]) => `${param}=…`);
      return requiredParams.length ? `${action.key}（${requiredParams.join('，')}）` : action.key;
    },
    opName: (name, op) => {
      const action = byKey.get(name);
      if (action?.ops?.some((entry) => entry.op === op)) return `${action.key}（op=${op}）`;
      return '';
    },
  };
}

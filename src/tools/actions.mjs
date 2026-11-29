// 动作注册表：模型可见动作的唯一定义处。
//
// 一个「动作」是模型能做的一件事：`key` 是提示词里的名字，`params` 是它的入参，
// `requires` 是平台必须声明的能力位，`returns` 是它回给模型的形状。
//
// 能力位不在这里发明：`requires` 里的每一项都是 `src/tools/catalog.mjs` 的 flag，
// 也就是平台声明（profiles/platforms/<id>/tools.yml）自己列出的那一份。
// 平台没声明的动作，`actionsForPlatform()` 会直接裁掉 —— 提示词因此不必写
// 「如果你在 QQ 上……」，裁剪在生成提示词之前就完成了。
//
// 这里是纯数据 + 两个纯函数：不发请求、不读配置、不碰会话。
// 提示词（B4b）与 MCP 工具注册都从这里取名字与文案，避免两处各写一份而漂移。

// 平台行为声明的 act op：表情这类「平台资产」的动作由适配器自己声明，
// 核心不替任何平台假设它存在（没注册行为的平台，act 里就没有这些 op）。
import { stickerActOps } from '../user-side/behavior.mjs';

/** 参数描述：type 只用于提示词与测试，真正的校验在 MCP schema 与端点里。 */
const required = (type, note) => ({ type, note, required: true });
const optional = (type, note) => ({ type, note, required: false });

/**
 * 八个模型可见组。`ops` 里的每一项是一个具体操作（MCP 工具里的 `op`）；
 * 组自身的 `summary/params/returns` 描述主操作，`actionSummary()` 也读这一层。
 */
export const ACTIONS = Object.freeze([
  {
    key: 'inbox_snapshot',
    aliases: ['snapshot'],
    group: 'inbox_snapshot',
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
    group: 'say',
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
    group: 'turn_finish',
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
    ops: [
      { op: 'finish', summary: '交代去向（说了/不说/稍后说）', requires: ['turnFinish'] },
    ],
  },
  {
    key: 'get_member',
    aliases: [],
    group: 'get_member',
    op: 'get_active_members',
    summary: '查看群成员活跃度与群友档案（可读可记）。',
    params: {
      op: required('string', 'get_active_members | get_person | note_person'),
    },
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
    key: 'act',
    aliases: [],
    group: 'act',
    op: 'send_poke',
    summary: '消息之外的动作：拍一拍、发表情、收藏表情、写表情备注。',
    params: {
      // op 的可选值不写死：它由各平台行为声明的 actOps 决定，见 actionsForPlatform()。
      op: required('string', '见 ops：本平台声明的动作'),
      ref: optional('string', '发表情用：表情 id，或一句你想表达的意思'),
      messageId: optional('string', '看图/收藏用：消息 id 或 seq；不给就取刚看到的那张'),
      note: optional('string', '收藏时顺手记一句这表情什么意思'),
      aliases: optional('string[]', '收藏/记账时给几个别的说法（同一个意思的别名）'),
      remark: optional('string', '设置备注时的文字'),
      targetUserId: optional('string', '拍一拍的群友 QQ 号（群聊必填）'),
    },
    returns: '{ ok, ... }',
    requires: ['sendPoke'],
    maxBlockMs: 5000,
    ops: [
      // 表情类的 op 不写在这里：它们属于平台行为（declarations.actOps），
      // 平台没注册行为就没有这些 op——核心不替任何平台假设表情体系存在。
      { op: 'send_poke', summary: '拍一拍（群聊要 targetUserId）', requires: ['sendPoke'] },
    ],
  },
  {
    key: 'memory',
    aliases: [],
    group: 'memory',
    op: 'memory_recall',
    summary: '本机轻量记忆：写入、查询、召回、删除。',
    params: {
      op: required('string', 'memory_recall | memory_note | memory_append | memory_query | memory_remove | memory_clear'),
    },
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
    group: 'slang',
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
    group: 'admin',
    op: 'get_prompt',
    summary: '管理端动作：读提示词、反馈、跨群、owner 群权限、代为转达、定时任务、自画像。',
    params: {
      op: required('string', 'get_prompt | report_feedback | get_self_image | cross_group_query | schedule_create | schedule_list | schedule_update | schedule_delete | owner_peek_group | owner_group_rule | ask_group_session'),
    },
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

function allows(flags, requires) {
  if (!flags) return true;
  return (requires ?? []).every((flag) => flags[flag] === true);
}

/**
 * 各平台行为声明的 act op，统一归到 `act` 组。
 *
 * 为什么放在运行时收集而不是写进 ACTIONS：声明来自适配器，模块加载顺序决定它什么时候到；
 * 写成静态数据就得在核心复制一份平台动作表，两边必然漂移。
 */
function declaredActOps() {
  return stickerActOps()
    .filter((item) => item?.op)
    .map((item) => ({
      op: String(item.op),
      summary: String(item.summary ?? ''),
      requires: [...(item.requires ?? [])],
      group: item.group ?? 'act',
    }));
}

/**
 * act 组的 op 清单：核心自带 op（send_poke）+ 各平台行为声明的 actOps，按能力位裁剪。
 *
 * 这是 act op 名与能力位要求的**唯一来源**：提示词渲染（actionsForPlatform）与 MCP 工具注册
 * （src/mcp-snowluma-safe.js）都从这里取，谁都不许再维护第二份 op 列表。
 * 声明来自适配器，模块加载顺序决定它什么时候到，所以只能在运行时收集；
 * 正因为是运行时收集，MCP 层「声明了却没有实现」必须在启动时直接抛错，而不是静默少一个 op。
 */
export function actOpsOf(platform) {
  const flags = flagsOf(platform);
  const core = ACTIONS.find((item) => item.group === 'act')?.ops ?? [];
  const seen = new Set();
  const out = [];
  for (const item of [...core, ...declaredActOps()]) {
    const op = String(item?.op ?? '').trim();
    if (!op || seen.has(op)) continue;
    if (!allows(flags, item.requires)) continue;
    seen.add(op);
    out.push({ op, summary: String(item.summary ?? ''), requires: [...(item.requires ?? [])], group: 'act' });
  }
  return out;
}

/**
 * 按平台能力位裁剪动作：组内保留可用 op，一组都不剩就整组不出现。
 * 返回值是纯数据（可直接塞进提示词或控制台），不含函数。
 */
export function actionsForPlatform(platform) {
  const flags = flagsOf(platform);
  const out = [];
  for (const action of ACTIONS) {
    const ops = action.group === 'act'
      ? actOpsOf(platform)
      : (action.ops ?? []).filter((item) => allows(flags, item.requires));
    if (!ops.length) continue;
    const primary = ops.find((item) => item.op === action.op) ?? ops[0];
    out.push({
      key: action.key,
      group: action.group,
      op: primary.op,
      aliases: [...(action.aliases ?? [])],
      summary: primary.summary ?? action.summary,
      // act 的 op 枚举随平台能力位变化，参数说明也现算，避免提示词写死平台动作名。
      params: action.group === 'act'
        ? { ...action.params, op: required('string', ops.map((item) => item.op).join(' | ')) }
        : action.params,
      returns: action.returns,
      requires: [...(primary.requires ?? action.requires)],
      maxBlockMs: action.maxBlockMs,
      ops: ops.map((item) => ({ op: item.op, summary: item.summary, requires: [...(item.requires ?? [])] })),
    });
  }
  return out;
}

/**
 * 动作在提示词里的一行：`key：组说明（op 名 / op 名）`。
 * 参数、返回与每个 op 的用法都在工具 schema 里，提示词不再重复一遍——
 * 那部分每轮唤醒都要占位置，写在这里只省了模型一次看 schema 的力气。
 */
export function actionSummary(action) {
  const item = typeof action === 'string' ? ACTION_INDEX.get(action) : action;
  if (!item) return '';
  const ops = (item.ops ?? []).map((entry) => entry?.op).filter(Boolean);
  const names = ops.length > 1 ? ` · ${ops.join(' / ')}` : '';
  return `${item.key}：${item.summary}${names}`;
}

/**
 * 当前平台可见的动作与命名器：提示词模板、平台 provider、MCP 描述共用一份算法，
 * 能力位裁掉某个动作时，三处同时不再提它。
 */
export function actionNamers(platform) {
  const available = actionsForPlatform(platform);
  const byKey = new Map(available.map((action) => [action.key, action]));
  return {
    available,
    byKey,
    nameOf: (name) => byKey.get(name)?.key ?? '',
    // 必填参数写进动作名：形如 turn_finish（terminal=…）。参数名只从 required 取。
    callShape: (name) => {
      const action = byKey.get(name);
      if (!action) return '';
      const required = Object.entries(action.params ?? {})
        .filter(([, spec]) => spec?.required)
        .map(([param]) => `${param}=…`);
      return required.length ? `${action.key}（${required.join('，')}）` : action.key;
    },
    // 指名某个 op 时写成「组名（op=…）」：同组里 op 不同，光给组名会让人猜该调哪个。
    opName: (name, op) => {
      const action = byKey.get(name);
      if (action?.ops?.some((entry) => entry.op === op)) return `${action.key}（op=${op}）`;
      return '';
    },
  };
}

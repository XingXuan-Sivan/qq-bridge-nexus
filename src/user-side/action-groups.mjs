// 平台动作组：平台声明「模型在这个平台上还能做哪些动作」，一次写全。
//
// 一个动作组是模型能做的一类事：`key` 是提示词与工具里的组名，`label` 是显示名，
// `summary` 是提示词里那一句，`ops` 是组内可选的 op（MCP 工具里的 `op` 参数）。
// 每个 op 自带四样东西：提示词摘要（`summary`）、工具目录文案（`description`）、
// 参数表（`params`，纯数据）、怎么调（`call`，返回请求描述）；个别 op 再给
// `render`（结果怎么呈现给模型）与 `failure`（失败文案前缀）。
//
// 核心只认组装好的形状：提示词按 `summary` 写、工具按 `params`/`call` 执行，
// 因此这里必须保持平台中立——本文件不知道任何具体平台。

const GROUP_KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;
const OP_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
// `key` 与 `token` 是哨兵类型：工具层用统一的会话 key / 会话令牌说明来渲染这两个参数。
const PARAM_TYPES = ['string', 'number', 'boolean', 'string|number', 'string[]', 'key', 'token'];

/** platformId → Map<组名, 组声明> */
const groups = new Map();

function fail(platformId, message) {
  throw new Error(`平台 ${platformId} 的动作组声明有误：${message}`);
}

function normalizeFlags(platformId, where, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(platformId, `${where} 的 requires 必须是数组`);
  return raw.map((flag) => String(flag).trim()).filter(Boolean);
}

function normalizeParams(platformId, where, raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw)) fail(platformId, `${where} 的 params 必须是数组`);
  const seen = new Set();
  return raw.map((param) => {
    if (!param || typeof param !== 'object') fail(platformId, `${where} 的 params 里每项必须是对象`);
    const name = String(param.name ?? '').trim();
    if (!name) fail(platformId, `${where} 的 params 里有一项缺 name`);
    if (seen.has(name)) fail(platformId, `${where} 的参数 ${name} 重复`);
    seen.add(name);
    return {
      name,
      type: String(param.type ?? '').trim(),
      required: param.required === true,
      describe: String(param.describe ?? '').trim(),
    };
  }).map((param) => {
    if (!PARAM_TYPES.includes(param.type)) {
      fail(platformId, `${where} 的参数 ${param.name} 类型 ${JSON.stringify(param.type)} 不认识（只能是 ${PARAM_TYPES.join(' / ')}）`);
    }
    return param;
  });
}

function normalizeOp(platformId, groupKey, op) {
  if (!op || typeof op !== 'object') fail(platformId, `组 ${groupKey} 的 op 必须是对象`);
  const name = String(op.op ?? '').trim();
  if (!OP_NAME_RE.test(name)) fail(platformId, `组 ${groupKey} 的 op 名 ${JSON.stringify(name)} 不合规`);
  const label = String(op.label ?? '').trim();
  if (!label) fail(platformId, `组 ${groupKey} 的 op ${name} 缺 label`);
  if (typeof op.call !== 'function') fail(platformId, `组 ${groupKey} 的 op ${name} 缺 call：工具要靠它发出请求`);
  if (op.render !== undefined && typeof op.render !== 'function') {
    fail(platformId, `组 ${groupKey} 的 op ${name} 的 render 必须是函数`);
  }
  return {
    op: name,
    label,
    summary: String(op.summary ?? label).trim(),
    requires: normalizeFlags(platformId, `组 ${groupKey} 的 op ${name}`, op.requires),
    asset: String(op.asset ?? '').trim(),
    description: String(op.description ?? op.summary ?? label).trim(),
    params: normalizeParams(platformId, `组 ${groupKey} 的 op ${name}`, op.params),
    call: op.call,
    render: op.render,
    failure: String(op.failure ?? '').trim(),
  };
}

function normalizeGroup(platformId, group) {
  if (!group || typeof group !== 'object') fail(platformId, '组必须是对象');
  const key = String(group.key ?? '').trim();
  if (!GROUP_KEY_RE.test(key)) fail(platformId, `组名 ${JSON.stringify(key)} 不合规（小写字母开头，可含数字与下划线）`);
  const summary = String(group.summary ?? '').trim();
  if (!summary) fail(platformId, `组 ${key} 缺 summary`);
  const label = String(group.label ?? key).trim() || key;
  const requires = normalizeFlags(platformId, `组 ${key}`, group.requires);
  const order = Number.isFinite(group.order) ? Number(group.order) : 200;
  const ops = (group.ops ?? []).map((op) => normalizeOp(platformId, key, op));
  if (!ops.length) fail(platformId, `组 ${key} 没有任何 op`);
  const seen = new Set();
  for (const op of ops) {
    if (seen.has(op.op)) fail(platformId, `组 ${key} 的 op ${op.op} 重复`);
    seen.add(op.op);
  }
  return { key, label, summary, requires, order, ops };
}

/** 平台在适配器加载时调用一次：把自己能提供的动作组登记进来。 */
export function registerActionGroups(platformId, list) {
  const id = String(platformId ?? '').trim();
  if (!id) throw new Error('registerActionGroups 需要平台 id');
  const normalized = (list ?? []).map((group) => normalizeGroup(id, group));
  const keys = new Set();
  for (const group of normalized) {
    if (keys.has(group.key)) fail(id, `组名 ${group.key} 重复`);
    keys.add(group.key);
  }
  groups.set(id, new Map(normalized.map((group) => [group.key, group])));
}

/** 某平台声明的动作组（未注册的平台返回空数组，不报错：平台可以只有核心动作）。 */
export function actionGroupsOf(platformId) {
  const map = groups.get(String(platformId ?? '').trim());
  return map ? [...map.values()] : [];
}

/** 所有平台的动作组，带 platformId：给控制台与测试看全局。 */
export function allActionGroups() {
  return [...groups.entries()].flatMap(([platformId, map]) => [...map.values()].map((group) => ({ platformId, ...group })));
}

/** 测试用：清空注册表。 */
export function resetActionGroups() {
  groups.clear();
}

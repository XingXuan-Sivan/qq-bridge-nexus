// 平台动作组：平台自己声明「模型在这个平台上还能做哪些动作」。
//
// 一个动作组是模型能做的一类事：`key` 是提示词与工具里的组名，`label` 是界面上的显示名，
// `summary` 是提示词里那一句，
// `ops` 是组内可选的 op（MCP 工具里的 `op` 参数）。核心只认识组，不认识具体 op；
// 平台声明什么，提示词就写什么、工具就注册什么——三处不再各写一份。
//
// 声明进来的组由核心按 `order` 与核心动作组一起排序、按 `requires` 的能力位裁剪，
// 因此这里必须保持平台中立：本文件不知道任何具体平台。

const GROUP_KEY_RE = /^[a-z][a-z0-9_]{1,31}$/;
const OP_NAME_RE = /^[a-z][a-z0-9_]{1,39}$/;
const DISPATCHES = ['act', 'mcp'];

/** platformId → Map<组名, 组声明> */
const groups = new Map();

function fail(platformId, message) {
  throw new Error(`平台 ${platformId} 的动作组声明有误：${message}`);
}

function normalizeGroup(platformId, group) {
  if (!group || typeof group !== 'object') fail(platformId, '组必须是对象');
  const key = String(group.key ?? '').trim();
  if (!GROUP_KEY_RE.test(key)) fail(platformId, `组名 ${JSON.stringify(key)} 不合规（小写字母开头，可含数字与下划线）`);
  const summary = String(group.summary ?? '').trim();
  if (!summary) fail(platformId, `组 ${key} 缺 summary`);
  const label = String(group.label ?? key).trim() || key;
  const dispatch = String(group.dispatch ?? '').trim();
  if (!DISPATCHES.includes(dispatch)) fail(platformId, `组 ${key} 的 dispatch 只能是 ${DISPATCHES.join(' / ')}`);
  const requires = Array.isArray(group.requires) ? group.requires.map((flag) => String(flag).trim()).filter(Boolean) : [];
  const order = Number.isFinite(group.order) ? Number(group.order) : 200;
  const ops = (group.ops ?? []).map((op) => {
    if (!op || typeof op !== 'object') fail(platformId, `组 ${key} 的 op 必须是对象`);
    const name = String(op.op ?? '').trim();
    if (!OP_NAME_RE.test(name)) fail(platformId, `组 ${key} 的 op 名 ${JSON.stringify(name)} 不合规`);
    const label = String(op.label ?? '').trim();
    if (!label) fail(platformId, `组 ${key} 的 op ${name} 缺 label`);
    return {
      op: name,
      label,
      summary: String(op.summary ?? label).trim(),
      requires: Array.isArray(op.requires) ? op.requires.map((flag) => String(flag).trim()).filter(Boolean) : []
    };
  });
  if (!ops.length) fail(platformId, `组 ${key} 没有任何 op`);
  const seen = new Set();
  for (const op of ops) {
    if (seen.has(op.op)) fail(platformId, `组 ${key} 的 op ${op.op} 重复`);
    seen.add(op.op);
  }
  return { key, label, summary, dispatch, requires, order, ops };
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

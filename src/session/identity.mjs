// 消息记录里的身份事实 → 模型可见的单一投影。
//
// 存储层保留原始事实（`isSelf`、`botRole`、`groupRole`），渲染层只产出两个字段：
// `who` 是「这个人对我而言是谁」，`groupRank` 是「这个人在群里是什么角色」。
// 两者互不推导，也不允许其它模块各自解释原始字段——判据只有这一处。

/** `who` 的全部取值，按「越具体越靠前」排列，便于调试时直观比对。 */
export const WHO_VALUES = ['self', 'owner', 'admin', 'member', 'system'];

/** `groupRank` 的全部取值；带 `group-` 前缀避免与 `who: 'owner'` 撞名。 */
export const GROUP_RANK_VALUES = ['group-owner', 'group-admin', 'group-member'];

const WHO_LABELS = {
  self: '我',
  owner: '主人',
  admin: '管理员',
  member: '群友',
  system: '系统',
};

const GROUP_RANK_LABELS = {
  'group-owner': '群主',
  'group-admin': '管理员',
  'group-member': '成员',
};

/** 从 `botRole` 取出角色名；兼容整对象与裸字符串两种存法。 */
function roleNameOf(botRole) {
  if (typeof botRole === 'string') return botRole;
  if (botRole && typeof botRole === 'object' && typeof botRole.role === 'string') return botRole.role;
  return null;
}

/**
 * 这条消息是谁说的。
 *
 * 顺序有意义：自己发的消息无论存了什么角色都是 `self`；桥接自己产生的提示是 `system`；
 * 其余按记录里的 `botRole.role` 落 `owner` / `admin`，缺失或无法识别一律 `member`。
 */
export function whoOf(record) {
  if (!record || typeof record !== 'object') return 'member';
  if (record.isSelf === true) return 'self';
  const role = roleNameOf(record.botRole);
  if (role === 'system') return 'system';
  if (role === 'owner') return 'owner';
  if (role === 'admin') return 'admin';
  return 'member';
}

/** 群内角色；私聊或非群消息没有这一维度，返回 `null` 让上层省略字段。 */
export function groupRankOf(record) {
  const raw = record && typeof record === 'object' ? record.groupRole : null;
  if (typeof raw !== 'string' || !raw) return null;
  if (GROUP_RANK_VALUES.includes(raw)) return raw;
  if (raw === 'owner') return 'group-owner';
  if (raw === 'admin') return 'group-admin';
  if (raw === 'member') return 'group-member';
  return null;
}

/** 人话标签，只用于给人看的摘要（日志、控制台、人物块），不参与判定。 */
export function whoLabel(who) {
  return WHO_LABELS[who] ?? WHO_LABELS.member;
}

/** 群内角色的人话标签。 */
export function groupRankLabel(rank) {
  return GROUP_RANK_LABELS[rank] ?? '';
}

/**
 * 一条记录的身份投影：有身份事实时才产出 `who`，`groupRank` 只在有值时出现。
 * 渲染层把原始字段删掉后，模型只能看到这两个结论；没有事实的记录不凭空补 `member`。
 */
export function identityOf(record) {
  const facts = record && typeof record === 'object' ? record : null;
  const projected = {};
  if (facts && (facts.isSelf !== undefined || facts.botRole !== undefined)) projected.who = whoOf(facts);
  const groupRank = groupRankOf(record);
  if (groupRank) projected.groupRank = groupRank;
  return projected;
}

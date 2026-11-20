// 会话权限：桥接这一侧只保存**执行体权限目录里的条目名**，不维护自己的等级表。
//
// 目录来自执行体的 `permissionPresets.catalog()`（DSH 内置 `workspace-write` 与
// `danger-full-access`，管理员可以再加，例如 `read-only`）。桥接的职责只有三件：
//   1. 记住「这个会话用哪个条目」（`'inherit'` = 跟随全局默认）；
//   2. 把条目名下发给执行体（`/permission <名字>`），下不去的名字回落并标记；
//   3. 给控制台与提示词提供条目名 + 显示名。
// 条目里到底是什么（沙箱模式、审批策略）由执行体解释，桥接不复制、也不做第二套判定；
// 工具面的实际边界在预设里的守卫按**当前沙箱模式**判定。
export const INHERIT_PERMISSION = 'inherit'

/** 目录里没有可用条目时的兜底：DSH 内置保证存在这一条。 */
export const DEFAULT_PERMISSION = 'workspace-write'

function asName(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value.length > 0 && value !== INHERIT_PERMISSION ? value : ''
}

export function normalizePermissionConfig(raw = {}) {
  return { default: asName(raw?.default) || DEFAULT_PERMISSION };
}

export function normalizeSessionPermission(raw) {
  return asName(raw) || INHERIT_PERMISSION;
}

/** 会话自己的选择优先；`inherit` 时跟随全局默认。 */
export function resolvePermission({ profile, global } = {}) {
  const own = normalizeSessionPermission(profile?.permission);
  if (own !== INHERIT_PERMISSION) return own;
  return normalizePermissionConfig(global).default;
}

/**
 * 在目录里落位：要的名字存在就用它，否则退到 `workspace-write`，
 * 再不行就取目录里的第一项。返回 `{ name, fellBack }`，`fellBack` 供界面标注「已回落」。
 */
export function pickPermission(available, wanted) {
  const names = Array.isArray(available) ? available.filter((item) => typeof item === 'string' && item) : []
  const want = asName(wanted)
  if (want && names.includes(want)) return { name: want, fellBack: false }
  if (names.includes(DEFAULT_PERMISSION)) return { name: DEFAULT_PERMISSION, fellBack: want !== '' }
  if (names.length > 0) return { name: names[0], fellBack: true }
  return { name: want || DEFAULT_PERMISSION, fellBack: want !== '' && want !== DEFAULT_PERMISSION }
}

/** 显示名：目录条目的 `name` 优先，缺省用条目名本身。 */
export function permissionText(permission, labels = {}) {
  if (typeof permission !== 'string' || permission === '') return ''
  const label = labels?.[permission]
  return typeof label === 'string' && label ? label : permission
}

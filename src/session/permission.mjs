// 会话权限：桥接这一侧只保存**执行体权限目录里的条目名**，不维护自己的等级表。
//
// 目录来自执行体的 `permissionPresets.catalog()`（DSH 内置 `workspace-write` 与
// `danger-full-access`，管理员可以再加，例如 `read-only`）。桥接的职责只有三件：
//   1. 记住「这个会话用哪个条目」（`'inherit'` = 跟随全局默认）；
//   2. 把条目名下发给执行体（`/perm <名字>`），下不去的名字回落并标记；
//   3. 给控制台与提示词提供条目名 + 显示名。
// 条目里到底是什么（沙箱模式、审批策略）由执行体解释，桥接不复制、也不做第二套判定。
// 目录里有哪些条目完全由执行体决定：桥接没有兜底条目，也不假设某个名字一定存在。
export const INHERIT_PERMISSION = 'inherit'

function asName(raw) {
  const value = typeof raw === 'string' ? raw.trim() : ''
  return value.length > 0 && value !== INHERIT_PERMISSION ? value : ''
}

function namesOf(available) {
  return Array.isArray(available) ? available.filter((item) => typeof item === 'string' && item) : []
}

/** 全局默认与紧急关闭条目都只是目录里的名字，可以为空（表示未配置）。 */
export function normalizePermissionConfig(raw = {}) {
  return { default: asName(raw?.default), panic: asName(raw?.panic) };
}

export function normalizeSessionPermission(raw) {
  return asName(raw) || INHERIT_PERMISSION;
}

/** 会话自己的选择优先；`inherit` 时跟随全局默认（全局未配置则返回空串）。 */
export function resolvePermission({ profile, global } = {}) {
  const own = normalizeSessionPermission(profile?.permission);
  if (own !== INHERIT_PERMISSION) return own;
  return normalizePermissionConfig(global).default;
}

/**
 * 在目录里落位：要的名字存在就用它；否则用执行体给的默认条目；再不行取目录第一项。
 *
 * 目录为空时不编造名字（`name` 为空串）：调用方据此跳过下发并记录原因，而不是假装成功。
 *
 * @param {string[]} available 目录里的条目名
 * @param {string} wanted 想要的条目名（可空）
 * @param {{ defaultPreset?: string }} [options] 执行体声明的默认条目
 * @returns {{ name: string, fellBack: boolean }} `fellBack` 供界面标注「已回落」
 */
export function pickPermission(available, wanted, { defaultPreset = '' } = {}) {
  const names = namesOf(available)
  const want = asName(wanted)
  if (want && names.includes(want)) return { name: want, fellBack: false }
  if (names.length === 0) return { name: '', fellBack: want !== '' }
  const preset = asName(defaultPreset)
  if (preset && names.includes(preset)) return { name: preset, fellBack: want !== '' }
  return { name: names[0], fellBack: want !== '' }
}

/**
 * 紧急关闭（`/panic`、外部漂移）要落的条目：配置里指定且存在 → 执行体默认条目 → 目录第一项。
 * 目录为空返回空串，调用方必须报错，不能偷偷把权限留在原处。
 */
export function pickPanicPermission(available, { configured = '', defaultPreset = '' } = {}) {
  const names = namesOf(available)
  const want = asName(configured)
  if (want && names.includes(want)) return want
  const preset = asName(defaultPreset)
  if (preset && names.includes(preset)) return preset
  return names[0] ?? ''
}

/**
 * 条目显示：目录给了显示名且与条目名不同，显示成 `value（name）`；否则只显示条目名。
 *
 * 同一个条目在 `/perm`、控制台与审计里都用这一种写法，避免两处各拼一套。
 */
export function permissionText(permission, labels = {}) {
  if (typeof permission !== 'string' || permission === '') return ''
  const label = labels?.[permission]
  return typeof label === 'string' && label && label !== permission ? `${permission}（${label}）` : permission
}

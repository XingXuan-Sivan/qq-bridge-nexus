// 按会话（群 / 私聊）分别设置人格卡。
//
// state/current-role.json 原来只有 { role, mode }，所有会话共用一张卡。现在加一个可选的 byKey：
//   { "role": "小鲸鱼", "mode": "active", "byKey": { "qq:group:123": "傲娇助手", "qq:group:456": null } }
// - 会话不在 byKey 里（或者老文件根本没有 byKey）→ 用全局 role，老状态文件原样可用，不用迁移；
// - byKey[key] 是人格名 → 这个会话用这张卡；
// - byKey[key] === null → 这个会话不挂任何角色卡（不是回落到全局）。
// mode（手动静默）仍然是全局的。
//
// 安全：
// - 这个文件用户可以直接编辑，读的时候一律重新校验：人格名只留中文 / 字母 / 数字 / 下划线 / 横线，
//   解析后的文件必须在 roles/ 目录里（防 {"role":"../.."} 这类路径穿越）；全局 role 和 byKey 的值走同一条校验；
// - 外部 provider 的卡用同名写法 `provider:id`（与控制台会话下拉、config.json 的 role.default 一致）：
//   这种值不过角色卡清洗（冒号会被吃掉），而是按引用格式单独校验，且不允许 `..`；
// - 键只接受完整标识 `<platform>:<type>:<id>`；解析不出平台的写法一律忽略；
// - 只有桥接代码（控制台、管理员的 /role 命令）写这个文件，AI 没有任何能改人格的工具。

import path from 'node:path';
import { keyFormat, parseKey } from './session/key.mjs';
import { normalizeManualSilence } from './manual-silence.mjs';

/** byKey 最多记这么多会话，防止被手改的文件撑爆。 */
export const ROLE_BY_KEY_MAX = 500;

/** 会话 key 规范化：接受新旧两种形态，统一成规范写法。不合法返回 null。 */
export function canonicalConversationKey(raw) {
  const parsed = parseKey(String(raw ?? '').trim());
  if (!parsed) return null;
  // 只认「本进程绑定的平台」的会话：手改文件、旧版本残留里的别的平台 key 应该丢弃，
  // 而不是建出一条永远打不到的记录。（多平台并存后改成「已注册平台」集合，见 B5。）
  if (parsed.platform !== keyFormat().platform) return null;
  // QQ 的 id 是数字：0 号会话不存在。非数字 id（别的平台）不做数值校验 ——
  // id 的合法性归平台适配器，内核只校验语法。
  if (parsed.idNum !== null && parsed.idNum <= 0) return null;
  return parsed.key;
}

/** 人格名清洗：只留中文 / 字母 / 数字 / 下划线 / 横线；清洗后为空返回 null。 */
export function safeRoleName(name) {
  if (typeof name !== 'string') return null;
  const s = name.replace(/[^\w一-鿿-]/g, '');
  if (!s || s.includes('..')) return null;
  return s;
}

/** 外部人格引用 `provider:id`：与 PERSONA_REF_RE 同形（provider 只小写字母/数字/连字符）。 */
const PERSONA_REF_RE = /^([a-z0-9][a-z0-9-]{0,31}):([\w\u4e00-\u9fff.@:-]{1,120})$/;

/** `provider:id` → 规范化引用；不是引用或含路径穿越返回 null。 */
export function safePersonaRef(value) {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (!s || s.includes('..')) return null;
  const m = PERSONA_REF_RE.exec(s);
  return m ? `${m[1]}:${m[2]}` : null;
}

/**
 * 人格值（本地卡名字或外部引用）→ 可写入文件的安全写法；都不合法返回 null。
 * 读盘与写入都过这里：`byKey` 的值过去只认本地名，写外部卡会被 `safeRoleName` 吃掉冒号并变成另一个名字。
 */
export function safeRoleValue(value) {
  return safePersonaRef(value) ?? safeRoleName(value);
}

/** 人格名 → roles/ 目录里的文件路径；名字不合法或解析到目录外返回 null（不检查文件是否存在）。 */
export function resolveRoleFile(rolesDir, name) {
  const safe = safeRoleName(name);
  if (!safe) return null;
  const base = path.resolve(rolesDir);
  const resolved = path.resolve(base, `${safe}.md`);
  if (!resolved.startsWith(base + path.sep)) return null;
  return resolved;
}

/** 读到的角色状态规范化：{ role: 名字|null, mode: 'active'|'silent', silent: 手动静默策略|null, byKey: { key: 名字|null } }。 */
export function normalizeRoleState(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const byKey = {};
  const src = r.byKey && typeof r.byKey === 'object' && !Array.isArray(r.byKey) ? r.byKey : {};
  for (const [k, v] of Object.entries(src)) {
    if (Object.keys(byKey).length >= ROLE_BY_KEY_MAX) break;
    const key = canonicalConversationKey(k);
    if (!key) continue;
    if (v === null) { byKey[key] = null; continue; }
    const name = safeRoleValue(v);
    if (name) byKey[key] = name;
  }
  const mode = r.mode === 'silent' ? 'silent' : 'active';
  // 旧文件只有 mode:'silent'：按无限期、锁定、默认策略处理；不丢 byKey。
  const silent = mode === 'silent' ? normalizeManualSilence(r.silent) : null;
  return { role: safeRoleValue(r.role), mode, silent, byKey };
}

/**
 * 写盘用：没有 byKey 时不写这个字段；手动静默策略只在调用方显式传入时写。
 * 策略的唯一事实源是 config.json 的 `silence.manual`（bridge 的 persistManualSilence），
 * 这里传 `silent: null` 表示「只记 mode 标记」，没传才按 normalizeRoleState 的旧数据补默认值。
 */
export function serializeRoleState(state) {
  const s = normalizeRoleState(state);
  const out = { role: s.role, mode: s.mode };
  if (s.mode === 'silent' && state?.silent) out.silent = normalizeManualSilence(state.silent);
  if (Object.keys(s.byKey).length) out.byKey = s.byKey;
  return out;
}

/** 这个会话的设置来源：'key'（单独指定了卡）/ 'off'（单独关掉）/ 'global'（跟全局）。 */
export function roleSourceFor(state, key) {
  const k = canonicalConversationKey(key);
  const byKey = state?.byKey ?? {};
  if (!k || !Object.hasOwn(byKey, k)) return 'global';
  return byKey[k] === null ? 'off' : 'key';
}

/** 这个会话实际用哪张卡（null = 不挂卡）。key 不合法或没传时用全局。 */
export function roleNameFor(state, key) {
  const k = canonicalConversationKey(key);
  const byKey = state?.byKey ?? {};
  if (k && Object.hasOwn(byKey, k)) return byKey[k];
  return state?.role ?? null;
}

/**
 * 给一个会话设卡，返回新状态（不改原对象）。
 * @param {'default'|'off'|'role'} use default = 跟全局；off = 不挂卡；role = 用 name 这张卡
 */
export function withRoleForKey(state, key, use, name = null) {
  const k = canonicalConversationKey(key);
  if (!k) throw new Error('会话格式应为 <平台>:<类型>:<id>，例如 qq:group:123456789');
  const s = normalizeRoleState(state);
  const byKey = { ...s.byKey };
  if (use === 'default') delete byKey[k];
  else if (use === 'off') byKey[k] = null;
  else if (use === 'role') {
    const n = safeRoleValue(name);
    if (!n) throw new Error('人格名不合法');
    byKey[k] = n;
  } else throw new Error('use 只能是 default / off / role');
  if (!Object.hasOwn(s.byKey, k) && Object.keys(byKey).length > ROLE_BY_KEY_MAX) throw new Error(`单独设置人格的会话最多 ${ROLE_BY_KEY_MAX} 个`);
  return { ...s, byKey };
}

/** 人格改名：全局和各会话里引用旧名的都跟着改。返回 { state, changedKeys }。 */
export function renameRoleEverywhere(state, from, to) {
  const s = normalizeRoleState(state);
  const changedKeys = [];
  const byKey = {};
  for (const [k, v] of Object.entries(s.byKey)) {
    if (v === from) { byKey[k] = to; changedKeys.push(k); } else byKey[k] = v;
  }
  return { state: { ...s, role: s.role === from ? to : s.role, byKey }, globalChanged: s.role === from, changedKeys };
}

/**
 * 人格被删：全局用它的清空；单独指定它的会话改成「不挂卡」（和全局被删时的行为一致，
 * 不会突然换成全局那张别的卡）。返回 { state, globalCleared, changedKeys }。
 */
export function removeRoleEverywhere(state, name) {
  const s = normalizeRoleState(state);
  const changedKeys = [];
  const byKey = {};
  for (const [k, v] of Object.entries(s.byKey)) {
    if (v === name) { byKey[k] = null; changedKeys.push(k); } else byKey[k] = v;
  }
  return { state: { ...s, role: s.role === name ? null : s.role, byKey }, globalCleared: s.role === name, changedKeys };
}

/** 有没有会话在用这张卡：全局是它，或者有会话单独指定了它（keys 是已知会话，用来判断跟全局的会话）。 */
export function roleInUse(state, name, keys = []) {
  if (!name) return false;
  if (state?.role === name) return true;
  if (Object.values(state?.byKey ?? {}).includes(name)) return true;
  return keys.some((k) => roleNameFor(state, k) === name);
}

/**
 * 控制台「按会话设置」列表：已知会话（有 DSH 会话的 + byKey 里有的）各用哪张卡。
 * @param {object} state 规范化后的角色状态
 * @param {string[]} keys 已知会话
 * @param {(name: string) => boolean} exists 人格文件是否存在
 */
export function roleAssignments(state, keys, exists = () => true) {
  const all = new Set();
  for (const k of [...(keys ?? []), ...Object.keys(state?.byKey ?? {})]) {
    const c = canonicalConversationKey(k);
    if (c) all.add(c);
  }
  return [...all].sort().map((key) => {
    const source = roleSourceFor(state, key);
    const role = roleNameFor(state, key);
    return { key, source, role, missing: !!role && !exists(role) };
  });
}

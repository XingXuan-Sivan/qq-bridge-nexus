/**
 * 会话标识（session key）：`<platform>[@<account>]:<type>:<id>`，例如 `qq:group:100000003`。
 *
 * 四个维度各自解决一个具体问题（规格见 docs/design/SESSION_UNIFICATION.md §4）：
 *   - platform：哪个用户侧平台。必须显式写出，解析层不做任何默认平台回落——
 *     一旦替调用方猜平台，同一个会话就会在磁盘上分裂成多份，而解析仍然“成功”。
 *   - account：同一平台上的哪个账号。省略 = 该平台的默认账号。
 *   - type：会话类型。类型名由平台在 `platform.yml` 的 `conversationTypes` 里声明，
 *     右边是内核理解的形状（`group` / `direct` / `temp`）；内核只按形状判断，
 *     不认识平台类型名。
 *   - id：一律**字符串**。数字只是 QQ 的约定；int64 超过 2^53 后被 Number() 截断，
 *     截断出来的 key 仍然"合法"，这种错误在读取侧无法发现。
 *
 * 文法登记（`configureKeys`）由启动流程按平台声明注入；未登记的平台/类型一律解析失败
 * （失败关闭：宁可让一个写错的标识当场被拒，也不要让它悄悄落到别的会话上）。
 */
import { AsyncLocalStorage } from 'node:async_hooks';

/** 内核理解的三种会话形状；平台自有的类型名映射到其中之一 */
export const KERNEL_SHAPES = Object.freeze(['group', 'direct', 'temp']);

const SHAPES = new Set(KERNEL_SHAPES);

/** 平台名：小写字母开头，允许小写字母/数字/连字符，最长 16 字符 */
const PLATFORM_RE = /^[a-z][a-z0-9-]{0,15}$/;
/** 账号名：可选维度，字母或数字开头，允许 `.` `_` `-`；省略表示默认账号 */
const ACCOUNT_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
/** 类型：小写字母开头，允许字母/数字/`_`/`-`，最长 24 字符 */
const TYPE_RE = /^[a-z][a-z0-9_-]{0,23}$/;
/**
 * id：不透明字符串，1–128 字符，禁止路径分隔符、key 分隔符、空白与控制字符。
 * 排除这些不是为了好看：会话 key 同时是**目录名**（session/directory.mjs 把 `:` 换成 `/`）
 * 和各个 JSON 的主键，`/ \ : < > " | ? *` 会把 Windows 上的档案写坏。
 */
const ID_TEXT = '[^\\/\\\\:<>"|?*\\s\\u0000-\\u001f\\u007f]{1,128}';

const KEY_RE = new RegExp(`^([a-z][a-z0-9-]{0,15})(?:@([a-z0-9][a-z0-9._-]{0,31}))?:([a-z][a-z0-9_-]{0,23}):(${ID_TEXT})$`);
const ID_RE = new RegExp(`^${ID_TEXT}$`);

/** 平台 → (类型 → 形状)。启动时按平台声明重建，运行期只读。 */
let registries = new Map();
/**
 * 命名空间：能出现在 key 里、但不是「消息从哪来」的平台名（例如插件自己的 Agent 会话用
 * `plugin`）。它们同样登记类型表，好让 `formatKey` / `parseKey` 认得；但不参与「默认地址」
 * 的歧义判定——否则多一个内部命名空间，单平台部署就会被误判成多平台。
 */
let namespaces = new Set();
let strictMulti = false;
const addressContext = new AsyncLocalStorage();
const active = { platform: '', account: '' };

function canonicalPlatform(value) {
  const p = String(value ?? '').trim().toLowerCase();
  return PLATFORM_RE.test(p) ? p : '';
}

function canonicalAccount(value) {
  const a = String(value ?? '').trim().toLowerCase();
  return ACCOUNT_RE.test(a) ? a : '';
}

/** 纯数字且落在安全整数范围内才给数值形态；其余返回 null —— 不做四舍五入也不做截断 */
function numericId(id) {
  if (!/^\d+$/.test(id)) return null;
  const value = Number(id);
  return Number.isSafeInteger(value) ? value : null;
}

/**
 * 纯数字 id 去前导零（`0456` → `456`）：QQ 群号/QQ 号不会有前导零，而控制台、
 * 定时任务、限频表都靠 key 相等来认定「同一个会话」，两种写法必须归一。
 * 只删零、不做 Number() 转换 —— int64 超 2^53 会被截断。
 */
function stripLeadingZeros(text) {
  return /^\d+$/.test(text) ? text.replace(/^0+(?=\d)/, '') : text;
}

/** 一个平台的类型表：`{ group: 'group', private: 'direct' }` → Map */
function normalizeTypes(raw, platformId) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`平台「${platformId}」没有声明 conversationTypes`);
  }
  const entries = Object.entries(raw);
  if (entries.length === 0) throw new Error(`平台「${platformId}」的 conversationTypes 为空`);
  const table = new Map();
  for (const [type, shape] of entries) {
    const t = String(type ?? '').trim().toLowerCase();
    if (!TYPE_RE.test(t)) throw new Error(`平台「${platformId}」的会话类型名不合法：「${type}」`);
    const s = String(shape ?? '').trim().toLowerCase();
    if (!SHAPES.has(s)) {
      throw new Error(`平台「${platformId}」的会话类型「${t}」形状不合法：「${shape}」（可选 group / direct / temp）`);
    }
    table.set(t, s);
  }
  return table;
}

/**
 * 注入文法：启动时调用一次。
 *
 * @param {object} input
 * @param {string} input.platform   当前平台 id（必填）
 * @param {string} [input.account]  当前账号（可选，省略=默认账号）
 * @param {object} input.types      当前平台的类型表（必填）
 * @param {object} [input.platforms] 其他平台已声明的类型表（多平台部署时给出，
 *                                   让 `parseKey` 能认出别的平台的 key）
 * @param {object} [input.namespaces] 非地址命名空间的类型表（例如插件的 `plugin`）；
 *                                   只为了 key 的解析与组装，不参与默认地址歧义判定
 * @param {boolean} [input.strict]  true 表示多平台并存：没有地址上下文时不给默认地址
 *                                   （地址平台 > 1 时自动开启）
 */
export function configureKeys({ platform, account = '', types, platforms, namespaces: ns, strict = false } = {}) {
  if (!platform || !types) throw new Error('会话文法未配置：需要 platform 与 types');
  const p = canonicalPlatform(platform);
  if (!p) throw new Error(`会话文法配置的平台名不合法：「${platform}」`);
  const next = new Map();
  const nsIds = new Set();
  if (platforms && typeof platforms === 'object' && !Array.isArray(platforms)) {
    for (const [id, table] of Object.entries(platforms)) {
      const pid = canonicalPlatform(id);
      if (!pid) throw new Error(`会话文法配置的平台名不合法：「${id}」`);
      next.set(pid, normalizeTypes(table, pid));
    }
  }
  if (ns && typeof ns === 'object' && !Array.isArray(ns)) {
    for (const [id, table] of Object.entries(ns)) {
      const pid = canonicalPlatform(id);
      if (!pid) throw new Error(`会话文法配置的命名空间名不合法：「${id}」`);
      if (next.has(pid) || pid === p) throw new Error(`命名空间不能和地址平台同名：「${pid}」`);
      next.set(pid, normalizeTypes(table, pid));
      nsIds.add(pid);
    }
  }
  next.set(p, normalizeTypes(types, p));
  registries = next;
  namespaces = nsIds;
  // 地址平台才决定「要不要地址上下文」：命名空间再多也还是一个地址平台。
  strictMulti = strict === true || next.size - nsIds.size > 1;
  active.platform = p;
  active.account = canonicalAccount(account);
  return keyFormat();
}

/** 当前文法：`{ platform, account, types }`（types 是当前平台的类型表） */
export function keyFormat() {
  const table = registries.get(active.platform);
  return {
    platform: active.platform,
    account: active.account,
    types: table ? Object.fromEntries(table) : {},
  };
}

/** 当前进程的默认地址（`{ platform, account }`，可直接喂给 withAddress） */
export function defaultAddress() {
  return { platform: active.platform, account: active.account };
}

/** 配置里的账号名（`cfg.platform.account`），非法或缺省时返回 ''（默认账号） */
export function accountOfConfig(cfg) {
  const raw = cfg?.platform?.account;
  if (typeof raw !== 'string') return '';
  return canonicalAccount(raw);
}

/**
 * 组装 key：`platform[@account]:type:id`。
 *
 * 也接受一个对象（`formatKey({ platform, account, type, id })`）。
 * 平台必须已登记、类型必须由该平台声明——参数不合法时抛错，宁可在写日志/写状态前炸掉，
 * 也不要悄悄写出一个 `undefined:group:NaN` 这种永远匹配不上的 key。
 */
export function formatKey(platform, type, id, account = '') {
  if (platform && typeof platform === 'object' && type === undefined) {
    ({ platform, type, id, account = '' } = platform);
  }
  const p = canonicalPlatform(platform);
  if (!p) throw new Error(`会话 key 的平台名不合法：${JSON.stringify(platform)}`);
  const table = registries.get(p);
  if (!table) throw new Error(`会话 key 的平台未登记：「${p}」（先 configureKeys）`);
  const a = canonicalAccount(account);
  if (String(account ?? '').trim() !== '' && !a) {
    throw new Error(`会话 key 的账号名不合法：${JSON.stringify(account)}`);
  }
  const t = String(type ?? '').trim().toLowerCase();
  if (!TYPE_RE.test(t)) throw new Error(`会话 key 的类型不合法：${JSON.stringify(type)}（要小写字母开头）`);
  if (!table.has(t)) {
    const declared = [...table.keys()].join(' / ');
    throw new Error(`会话 key 的类型未在该平台声明："${t}"（${p} 已声明：${declared}）`);
  }
  const i = stripLeadingZeros(String(id ?? '').trim());
  if (!ID_RE.test(i)) {
    throw new Error(`会话 key 的 id 不合法：${JSON.stringify(id)}（1–128 字符，不含路径分隔符与空白）`);
  }
  return `${p}${a ? `@${a}` : ''}:${t}:${i}`;
}

/** 平台段（含账号）的规范写法：`qq` / `qq@napcat`；不合法抛错 */
export function formatAddress(address) {
  const addr = normalizeAddress(address);
  return addr.account ? `${addr.platform}@${addr.account}` : addr.platform;
}

/**
 * 解析 key。
 *
 * @returns {null | {platform: string, account: string, type: string, shape: 'group'|'direct'|'temp',
 *   id: string, idNum: number|null, key: string}}
 *   `type` 是平台自己的类型名（`private` 不改写成 `direct`，调用方拿它去见适配器）；
 *   `shape` 是内核语义。
 */
export function parseKey(raw) {
  if (typeof raw !== 'string') return null;
  const text = raw.trim();
  const m = KEY_RE.exec(text);
  if (!m) return null;
  const platform = m[1].toLowerCase();
  const table = registries.get(platform);
  if (!table) return null;
  const account = (m[2] ?? '').toLowerCase();
  const type = m[3].toLowerCase();
  const shape = table.get(type);
  if (!shape) return null;
  const id = stripLeadingZeros(m[4]);
  return {
    platform,
    account,
    type,
    shape,
    id,
    idNum: numericId(id),
    key: `${platform}${account ? `@${account}` : ''}:${type}:${id}`,
  };
}

/** 同 `parseKey`，但解析失败抛错（需要“要么给我合法 key，要么炸”的入口用它） */
export function requireKey(raw, tag = '') {
  const parsed = parseKey(raw);
  if (!parsed) {
    const suffix = tag ? `（${tag}）` : '';
    throw new Error(`会话标识不合法：「${raw}」，期望 <platform>[@<account>]:<type>:<id>${suffix}`);
  }
  return parsed;
}

/** 解析结果 → 规范 key；不合法返回 null */
export function canonicalKey(parsed) {
  if (!parsed || typeof parsed !== 'object') return null;
  return formatKey(parsed.platform, parsed.type, parsed.id, parsed.account ?? '');
}

/** 任意写法 → 规范 key；不合法返回 null */
export function normalizeKey(raw) {
  return parseKey(raw)?.key ?? null;
}

/** 是否合法会话标识 */
export function isSessionKey(raw) {
  return parseKey(raw) !== null;
}

/** 取平台名；不合法返回 null */
export function platformOfKey(key) {
  return parseKey(key)?.platform ?? null;
}

/** 取账号名（默认账号返回 ''）；不合法返回 null */
export function accountOfKey(key) {
  return parseKey(key)?.account ?? null;
}

/** 取平台类型名（原文，`private` 不改写成 `direct`）；不合法返回 null */
export function kindOfKey(key) {
  return parseKey(key)?.type ?? null;
}

/** 取 id（字符串）；不合法返回 null */
export function idOfKey(key) {
  return parseKey(key)?.id ?? null;
}

/** 取纯数字 id 的数值形态（非数字 id 返回 null）；不合法返回 null */
export function idNumOfKey(key) {
  return parseKey(key)?.idNum ?? null;
}

/** 内核形状：`group` / `direct` / `temp`；不合法返回 null */
export function shapeOfKey(key) {
  return parseKey(key)?.shape ?? null;
}

/**
 * 类型名 → 形状。按**已登记的平台**判断：同一名字在不同平台映射到不同形状时返回 null
 * （歧义就不猜）。
 */
export function shapeOfType(type) {
  const t = String(type ?? '').trim().toLowerCase();
  if (!TYPE_RE.test(t)) return null;
  const shapes = new Set();
  for (const table of registries.values()) {
    const shape = table.get(t);
    if (shape) shapes.add(shape);
  }
  if (shapes.size !== 1) return null;
  return [...shapes][0];
}

/** 该平台声明为 `direct` 形状的类型名；没有声明返回 null */
export function directTypeOf(platform) {
  const table = registries.get(canonicalPlatform(platform));
  if (!table) return null;
  for (const [type, shape] of table) if (shape === 'direct') return type;
  return null;
}

/** 该平台声明为 `group` 形状的类型名；没有声明返回 null */
export function groupTypeOf(platform) {
  const table = registries.get(canonicalPlatform(platform));
  if (!table) return null;
  for (const [type, shape] of table) if (shape === 'group') return type;
  return null;
}

/** 两个 key 是否指同一个会话（比 platform + account + shape + id） */
export function sameSession(a, b) {
  const pa = parseKey(a);
  const pb = parseKey(b);
  if (!pa || !pb) return false;
  return pa.platform === pb.platform && pa.account === pb.account
    && pa.shape === pb.shape && pa.id === pb.id;
}

/** 两个类型名是否指同一件事（按形状判断；未知类型只与自身相等） */
export function sameConversationType(a, b) {
  const sa = shapeOfType(a);
  const sb = shapeOfType(b);
  return Boolean(sa) && sa === sb;
}

/** 是否多方会话 key */
export function isGroupKey(key) {
  return shapeOfKey(key) === 'group';
}

/** 是否一对一会话 key */
export function isPrivateKey(key) {
  return shapeOfKey(key) === 'direct';
}

// ── 进程默认地址与地址上下文 ──────────────────────────────────────────────────
// 各业务模块（社交、记忆、托付、MCP 工具……）都在产 key。给每个模块塞一个 `keyOf` 依赖
// 会把签名搞得很脏；这里用两层：
//   1. 进程默认地址：启动时按配置设一次（单平台部署只用到这一层）；
//   2. 地址上下文（AsyncLocalStorage）：入站消息处理期间由 bridge 用 withAddress 包住，
//      所有下游模块的 key() 自动跟着事件走 —— 多平台并存时不会串号。
// 两层都没有时：单平台部署用默认地址；多平台（或 strict）则抛错，不猜。

/** 地址对象 → `{ platform, account }`；不合法抛错（地址是主键的一部分，猜不得） */
export function normalizeAddress(address) {
  if (!address || typeof address !== 'object' || Array.isArray(address)) {
    throw new Error(`地址必须是 { platform, account }：${JSON.stringify(address)}`);
  }
  const platform = canonicalPlatform(address.platform);
  if (!platform) throw new Error(`地址的平台名不合法：${JSON.stringify(address.platform)}`);
  const raw = address.account ?? '';
  const account = canonicalAccount(raw);
  if (String(raw).trim() !== '' && !account) throw new Error(`地址的账号名不合法：${JSON.stringify(raw)}`);
  return { platform, account };
}

/** 当前异步上下文里的地址；不在任何上下文里返回 null */
export function currentAddress() {
  const store = addressContext.getStore();
  return store ? { ...store } : null;
}

/** 在指定地址的上下文里执行 fn（同步/异步都行，Promise 原样透传） */
export function withAddress(address, fn) {
  if (typeof fn !== 'function') throw new Error('withAddress(address, fn) 需要一个函数');
  const addr = normalizeAddress(address);
  return addressContext.run(addr, fn);
}

/** 按地址组装 key：`platform[@account]:type:id` */
export function keyFor(platform, type, id, account = '') {
  return formatKey(platform, type, id, account);
}

/** 按当前地址组装 key（主流程用这个） */
export function key(type, id, address) {
  if (address) return formatKey(address.platform, type, id, address.account ?? '');
  const ctx = addressContext.getStore();
  if (ctx) return formatKey(ctx.platform, type, id, ctx.account);
  if (!registries.size) throw new Error('会话文法未配置：先调用 configureKeys({ platform, types })');
  // 只看地址平台：命名空间（如 plugin）不构成「多平台」，不该逼调用方准备地址上下文。
  if (strictMulti) throw new Error('会话文法未配置：多个平台在跑，请用 withAddress()');
  return formatKey(active.platform, type, id, active.account);
}

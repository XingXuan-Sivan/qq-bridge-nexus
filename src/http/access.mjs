// 控制台 / 控制中心的访问边界：Host、Origin、绑定地址、地址解析、令牌失败限流。
//
// 这里只回答三件事，互不冒充：
//   1. `bind` —— 进程监听在哪（部署期决定谁能连上）。
//   2. `publicHosts` —— 反代 / 隧道**可能送进来的 Host 白名单**（安全边界：决定「这个 Host/Origin
//      算不算自己人」）。默认没有，等价于只认回环。
//   3. `addressFor()` —— **本次请求**该用哪个地址回给人（只用于生成跳转与外链）。
//      地址是「这次从哪进来」的函数，不是配置里写死的全局真值：从公网进来给公网地址，
//      从本机进来给回环地址。以前把「登记了公网域名」当成「所有人一律跳公网」，
//      结果隧道失效后本地入口也被劫走（这就是那个 bug 的根因）。
//
// 设计见 docs/_internal/CONSOLE_PUBLIC_ACCESS_PLAN.md。两个服务（src/bridge.js 的控制台、
// src/launcher/control-center.mjs）都调这里，避免各写一份白名单导致日后漂移。

/** 未配置 access 时的默认值：等价于改造前的行为。 */
export const DEFAULT_ACCESS = Object.freeze({
  bind: '127.0.0.1',
  publicHosts: Object.freeze([]),
  publicScheme: 'http',
  failedAuthLimit: 10,
  failedAuthWindowSec: 300,
});

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1']);

export const HSTS_HEADER = Object.freeze({
  'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
});

/** 把 `host[:port]` 拆成 hostname / port（IPv6 走方括号）。 */
export function splitHostHeader(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return { hostname: '', port: '' };
  if (raw.startsWith('[')) {
    const end = raw.indexOf(']');
    if (end < 0) return { hostname: raw.slice(1), port: '' };
    return { hostname: raw.slice(1, end), port: raw.slice(end + 1).replace(/^:/, '') };
  }
  const at = raw.lastIndexOf(':');
  if (at < 0) return { hostname: raw, port: '' };
  return { hostname: raw.slice(0, at), port: raw.slice(at + 1) };
}

/** `https://a.example.com:8443/x` → `a.example.com`（容忍用户从浏览器地址栏整段粘过来）。 */
export function hostnameOf(value) {
  const raw = String(value ?? '').trim().toLowerCase();
  if (!raw) return '';
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
  const withoutPath = withoutScheme.split('/')[0];
  return splitHostHeader(withoutPath).hostname;
}

// 归一化「公网域名」列表：允许写 `host`、`host:port`、甚至整段 `https://host:port/path`。
// 带端口的条目会把这个端口记进 publicHostPorts——隧道映射到非 443/80 时浏览器发来的
// Host 会带那个端口，不带端口条目则只接受默认端口。
function normalizePublicHosts(value) {
  const list = Array.isArray(value) ? value : value == null || value === '' ? [] : [value];
  const hosts = [];
  const ports = new Map();
  for (const item of list) {
    const raw = String(item ?? '').trim().toLowerCase();
    if (!raw) continue;
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    const withoutPath = withoutScheme.split('/')[0];
    const { hostname, port } = splitHostHeader(withoutPath);
    if (!hostname || hostname === '*' || hostname.includes('*')) continue; // 不支持通配，见计划 §7
    if (!hosts.includes(hostname)) hosts.push(hostname);
    if (port) {
      if (!ports.has(hostname)) ports.set(hostname, new Set());
      ports.get(hostname).add(port);
    }
  }
  return { hosts, ports };
}

function positiveIntOr(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

/**
 * 归一化配置。控制中心可能比桥接先启动、甚至 config.json 还不存在，
 * 所以这里必须对任意输入都返回可用对象，绝不抛错。
 */
export function readAccessConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const { hosts: publicHosts, ports: publicHostPorts } = normalizePublicHosts(src.publicHosts);
  // 已经归一化过的对象再喂一遍（bridge 会把 loadConfig 的结果再读一次）时，
  // 端口信息只存在于 publicHostPorts 里，必须合并回来，否则登记端口会丢。
  if (src.publicHostPorts) {
    const entries = src.publicHostPorts instanceof Map
      ? src.publicHostPorts.entries()
      : Object.entries(src.publicHostPorts);
    for (const [host, list] of entries) {
      if (!publicHosts.includes(host)) continue;
      const set = publicHostPorts.get(host) ?? new Set();
      const values = Array.isArray(list) || list instanceof Set ? [...list] : [];
      for (const p of values) if (String(p)) set.add(String(p));
      if (set.size) publicHostPorts.set(host, set);
    }
  }
  const publicScheme = String(src.publicScheme ?? '').trim().toLowerCase() === 'https' ? 'https' : 'http';
  const bind = typeof src.bind === 'string' && src.bind.trim() ? src.bind.trim() : DEFAULT_ACCESS.bind;
  return {
    bind,
    publicHosts,
    publicHostPorts,
    publicScheme,
    failedAuthLimit: positiveIntOr(src.failedAuthLimit, DEFAULT_ACCESS.failedAuthLimit),
    failedAuthWindowSec: positiveIntOr(src.failedAuthWindowSec, DEFAULT_ACCESS.failedAuthWindowSec),
  };
}

function defaultPortOf(scheme) {
  return scheme === 'https' ? '443' : '80';
}

/** 公网域名的端口白名单：空（浏览器省略）、绑定端口、scheme 默认端口，或该域名登记时写的端口。 */
function publicPortAllowed(cfg, hostname, port, bound) {
  if (port === '' || port === String(bound ?? '')) return true;
  if (port === defaultPortOf(cfg.publicScheme)) return true;
  const declared = cfg.publicHostPorts instanceof Map ? cfg.publicHostPorts.get(hostname) : null;
  return Boolean(declared && declared.has(port));
}

/**
 * Host 头是否允许。
 *
 * 回环：只看主机名，任何端口都算本机访问。端口不是身份——本地反代、端口转发、
 * 直接敲 `localhost:3111` 都会让 Host 与绑定端口不一致，按端口判会把人挡在门外。
 * 公网域名：必须登记在 publicHosts 里；端口允许空（浏览器省略默认端口）、本端口、
 * scheme 的默认端口，或登记条目里写明的端口（隧道映射到非标准端口时用）。
 *
 * 真正挡 DNS rebinding 的是 hostname 这层：攻击者只能用自己域名解析到 127.0.0.1，
 * 到不了回环主机名。
 */
export function hostAllowed(hostHeader, { boundPort, access } = {}) {
  const cfg = access ?? DEFAULT_ACCESS;
  const bound = String(boundPort ?? '');
  const { hostname, port } = splitHostHeader(hostHeader);
  if (!hostname) return false;
  if (LOOPBACK.has(hostname)) return true;
  if (!cfg.publicHosts.includes(hostname)) return false;
  return publicPortAllowed(cfg, hostname, port, bound);
}

/**
 * Origin 头是否允许（只对写请求校验；缺失 Origin 视为不校验，保持改造前行为）。
 *
 * 比 Host 严一档：cookie 不按端口隔离，挂在同一回环主机名上的任何页面都能带上控制台 cookie。
 * 写请求因此要求 Origin 的端口正好是绑定端口——本机别的服务想借 cookie 发 JSON 写请求，
 * 卡在这一条上。公网域名必须与 publicScheme 一致。
 */
export function originAllowed(originHeader, { boundPort, access } = {}) {
  const raw = String(originHeader ?? '').trim();
  if (!raw) return true;
  const cfg = access ?? DEFAULT_ACCESS;
  const bound = String(boundPort ?? '');
  let url;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  const hostname = String(url.hostname ?? '').toLowerCase();
  const port = String(url.port ?? '');
  if (LOOPBACK.has(hostname)) return url.protocol === 'http:' && port === bound;
  if (!cfg.publicHosts.includes(hostname)) return false;
  if (url.protocol !== (cfg.publicScheme === 'https' ? 'https:' : 'http:')) return false;
  return publicPortAllowed(cfg, hostname, port, bound);
}

/**
 * 本次请求该用哪个地址回给人：`{ locality, origin }`。
 *
 * 地址是「这次从哪进来」的函数：Host 命中公网登记就给公网地址，否则给回环地址。
 * 只用于生成跳转链接与展示，不参与鉴权。以前这里是「只要登记过公网域名就一律给公网」，
 * 隧道一失效，本地入口也被跳到打不开的域名上。
 */
export function addressFor(hostHeader, { boundPort, access } = {}) {
  const cfg = access ?? DEFAULT_ACCESS;
  const bound = String(boundPort ?? '');
  const { hostname, port } = splitHostHeader(hostHeader);
  if (!hostname || !cfg.publicHosts.includes(hostname)) {
    const localHost = LOOPBACK.has(hostname) && hostname ? hostname : '127.0.0.1';
    return { locality: 'local', origin: `http://${localHost}:${bound}` };
  }
  const declared = cfg.publicHostPorts instanceof Map ? cfg.publicHostPorts.get(hostname) : null;
  const publicPort = port && port !== bound
    ? port
    : declared && declared.size ? [...declared][0] : '';
  return { locality: 'public', origin: `${cfg.publicScheme}://${hostname}${publicPort ? `:${publicPort}` : ''}` };
}

/**
 * 启动日志要列出的公网入口：登记了几个域名/端口就列几个。
 *
 * 端口口径与 addressFor 一致：登记时写了端口就带上，没写就交给浏览器补默认端口。
 * 只用于展示——能不能进来仍由 hostAllowed 判。
 */
export function publicOrigins(access) {
  const cfg = access ?? DEFAULT_ACCESS;
  const origins = [];
  for (const hostname of cfg.publicHosts) {
    const declared = cfg.publicHostPorts instanceof Map ? cfg.publicHostPorts.get(hostname) : null;
    const ports = declared && declared.size ? [...declared] : [''];
    for (const port of ports) origins.push(`${cfg.publicScheme}://${hostname}${port ? `:${port}` : ''}`);
  }
  return origins;
}

/** 启动日志用的一行描述。 */
export function describeAccess(access, { boundPort } = {}) {
  const cfg = access ?? DEFAULT_ACCESS;
  const local = `http://127.0.0.1:${boundPort ?? ''}`;
  if (!cfg.publicHosts.length) return `仅本机回环（${local}）`;
  const first = cfg.publicHosts[0];
  const declared = cfg.publicHostPorts instanceof Map ? cfg.publicHostPorts.get(first) : null;
  const portPart = declared && declared.size ? `:${[...declared][0]}` : '';
  return `本机回环（${local}）+ 公网登记 ${cfg.publicScheme}://${first}${portPart}（未登记的 Host 一律拒绝）`;
}

/**
 * 令牌失败限流：防穿透后被扫到、把日志和 CPU 刷爆（192 bit 随机令牌本身爆不了）。
 *
 * 语义：`check()` 只读不记；`fail()` 记一次失败；`reset()` 清零（鉴权成功后调用）。
 * 连续失败超过 limit 次后进入拒绝状态，直到窗口内最早的失败滑出。
 */
export function createAuthThrottle({ limit, windowSec, now = Date.now } = {}) {
  const max = positiveIntOr(limit, DEFAULT_ACCESS.failedAuthLimit);
  const windowMs = positiveIntOr(windowSec, DEFAULT_ACCESS.failedAuthWindowSec) * 1000;
  let hits = [];
  const prune = (t) => {
    while (hits.length && t - hits[0] >= windowMs) hits.shift();
  };
  return {
    check() {
      const t = now();
      prune(t);
      if (hits.length <= max) return { blocked: false, count: hits.length, retryAfterSec: 0 };
      const retryAfterSec = Math.max(1, Math.ceil((hits[0] + windowMs - t) / 1000));
      return { blocked: true, count: hits.length, retryAfterSec };
    },
    fail() {
      const t = now();
      prune(t);
      hits.push(t);
      return hits.length;
    },
    reset() {
      hits = [];
    },
    snapshot() {
      const t = now();
      prune(t);
      return { count: hits.length, limit: max, windowMs };
    },
  };
}

// 控制台 / 控制中心的访问边界：Host、Origin、绑定地址、令牌失败限流。
//
// 设计见 docs/_internal/CONSOLE_PUBLIC_ACCESS_PLAN.md。默认（config.json 里没有 `access` 段）
// 与改造前完全一致：只认回环 Host、只绑 127.0.0.1。要让内网穿透 / 反代进来，在 config.access
// 里登记域名即可——放开的只是「哪些 Host/Origin 算自己人」，鉴权逻辑一点没松。
//
// 两个服务（src/bridge.js 的控制台、src/launcher/control-center.mjs）都调这里，
// 避免各写一份白名单导致日后漂移。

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
  // 公网地址（对外展示的绝对 URL；同时决定没有写 publicUrl 时的展示端口）。
  // 隧道把 https://host 映射到 3111 时写 `publicUrl: "https://nexus.example.com"`；
  // 对外端口不是 80/443 时写全，例如 "https://nexus.example.com:8443"，或在 publicHosts 里带端口。
  let publicUrl = '';
  const rawUrl = typeof src.publicUrl === 'string' ? src.publicUrl.trim() : '';
  if (rawUrl) {
    try {
      const u = new URL(rawUrl);
      if (u.protocol === 'http:' || u.protocol === 'https:') publicUrl = `${u.protocol}//${u.host}`;
    } catch {
      publicUrl = '';
    }
  }
  if (!publicUrl && publicHosts.length) {
    // 没写 publicUrl：用第一条域名的登记端口拼（没写端口就不带）。
    const first = publicHosts[0];
    const declared = publicHostPorts.get(first);
    const portPart = declared && declared.size ? `:${[...declared][0]}` : '';
    publicUrl = `${publicScheme}://${first}${portPart}`;
  }
  return {
    bind,
    publicHosts,
    publicHostPorts,
    publicScheme,
    publicUrl,
    failedAuthLimit: positiveIntOr(src.failedAuthLimit, DEFAULT_ACCESS.failedAuthLimit),
    failedAuthWindowSec: positiveIntOr(src.failedAuthWindowSec, DEFAULT_ACCESS.failedAuthWindowSec),
    // 是否登记了公网域名：控制中心据此决定 console-link 给回环地址还是公网地址。
    public: publicHosts.length > 0,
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
 * 回环：只认「回环主机名 + 实际绑定端口」，与改造前的白名单完全等价。
 * 公网域名：必须登记在 publicHosts 里；端口允许空（浏览器省略默认端口）、本端口、
 * scheme 的默认端口，或登记条目里写明的端口（隧道映射到非标准端口时用）。
 *
 * 之所以主要校验 hostname：穿透/反代都会改写端口，端口不是安全边界；DNS rebinding 用的是
 * 攻击者自己的域名，在 hostname 这层就被拒掉了。
 */
export function hostAllowed(hostHeader, { boundPort, access } = {}) {
  const cfg = access ?? DEFAULT_ACCESS;
  const bound = String(boundPort ?? '');
  const { hostname, port } = splitHostHeader(hostHeader);
  if (!hostname) return false;
  if (LOOPBACK.has(hostname)) return port === bound;
  if (!cfg.publicHosts.includes(hostname)) return false;
  return publicPortAllowed(cfg, hostname, port, bound);
}

/**
 * Origin 头是否允许（只对写请求校验；缺失 Origin 视为不校验，保持改造前行为）。
 * 回环页面必须是 http；公网域名必须与 publicScheme 一致。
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

/** 启动日志用的一行描述。 */
export function describeAccess(access, { boundPort } = {}) {
  const cfg = access ?? DEFAULT_ACCESS;
  const local = `127.0.0.1:${boundPort ?? ''}`;
  if (!cfg.public) return `仅本机回环（${local}）`;
  const hosts = cfg.publicUrl || `${cfg.publicScheme}://${cfg.publicHosts[0]}`;
  return `本机回环（${local}）+ 公网 ${hosts}`;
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

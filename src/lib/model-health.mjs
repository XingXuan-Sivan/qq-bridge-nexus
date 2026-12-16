import { createHash, randomUUID } from 'node:crypto';
import { describeAgentError } from './agent-errors.mjs';

const minute = 60000;
const fingerprint = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 24);
const defaults = { initialMinutes: 5, earlySeconds: 60, notifyOwner: true, notifyPrivate: false };

export function modelRoute({ instance, provider, credentialRef, model }) {
  const endpoint = fingerprint(instance);
  const account = fingerprint(credentialRef || instance, provider);
  return { endpoint, account, model: fingerprint(account, model) };
}

const scopeOf = { network: 'endpoint', credential: 'account', quota: 'account', rate: 'model', model: 'model' };
const labels = { network: '连接连续失败', credential: '模型凭据无效', quota: '模型账户余额或额度不足',
  model: '模型不可用', rate: '模型请求限流', unknown: '故障记录读取失败' };

export function modelPolicy(input = {}) {
  const policy = { ...defaults };
  for (const [name, value] of Object.entries(input)) {
    if (!Object.hasOwn(defaults, name) || typeof value !== typeof defaults[name]) throw Error('无效的故障策略');
    if (typeof value === 'number' && (!Number.isInteger(value) || value < 1 ||
        value > (name === 'initialMinutes' ? 60 : 3600))) throw Error('等待时间超出范围');
    policy[name] = value;
  }
  return policy;
}

// 调用资格只在真正提交时占用。回调携带创建时的代次，不能覆盖后来一次验证的结论。
export function createModelHealth({ read, write, event, notify, now = Date.now, leaseMs = 15 * minute }) {
  let data;
  try {
    data = read() ?? { open: [], history: [] };
    if (![data.open, data.history].every(rows => Array.isArray(rows) && rows.every(x =>
      x && x.id && x.scope && Number.isFinite(x.next) && Array.isArray(x.sessions)))) throw Error();
    data.policy = modelPolicy(data.policy);
  } catch {
    event('storage.error', { reason: '故障状态损坏，下一次调用将单独验证' });
    data = { policy: modelPolicy(), open: [], history: [], uncertain: true };
  }
  const network = new Map(), versions = new Map();
  let dirty = false, writeFailed = false;
  function save() {
    dirty = true;
    try { write(data); dirty = false; writeFailed = false; }
    catch {
      if (!writeFailed) event('storage.error', { reason: '故障状态未能保存' });
      writeFailed = true;
    }
  }
  const version = scope => versions.get(scope) || 0;
  const advance = scope => versions.set(scope, version(scope) + 1);
  const describe = x => ({ incidentId: x.id, reason: x.reason, retryAt: x.next, failures: x.failures,
    skipped: x.skipped, sessions: x.sessions.length, attempts: x.attempts });
  function inform(x, resolved) {
    if (!data.policy.notifyOwner || x.reason === 'unknown') return;
    const key = resolved ? 'recoveryNotice' : 'notice';
    if (x[key] || (resolved && !x.notice)) return;
    x[key] = '已提交';
    save();
    const msg = resolved ? '模型服务已自动恢复' : labels[x.reason] + '，已暂停重复调用，故障解除后会自动验证';
    Promise.resolve().then(() => notify(msg + '（' + x.id.slice(0, 8) + '）'))
      .then(ok => { x[key] = ok === false ? '未送达' : '已送达'; }, () => { x[key] = '未送达'; })
      .finally(save);
  }
  function summarize(x) {
    if (!x.pending) return;
    event('suppressed', { ...describe(x), count: x.pending });
    x.pending = 0;
    dirty = true;
  }
  function flush() {
    for (const x of data.open) summarize(x);
    if (dirty) save();
  }
  const timer = setInterval(flush, minute);
  timer.unref();
  function create(scope, reason, kind) {
    const x = { id: randomUUID(), scope, kind, reason, since: now(), next: now(), hardUntil: 0,
      failures: 0, step: 0, attempts: 0, skipped: 0, sessions: [], informed: [], pending: 0 };
    data.open.push(x);
    advance(scope);
    return x;
  }
  function matching(route) {
    if (data.uncertain) {
      create('unknown', 'unknown', 'unknown');
      delete data.uncertain;
    }
    return data.open.filter(x => x.scope === 'unknown' || route[x.kind] === x.scope);
  }
  const earlyAt = x => x.reason === 'quota' && !x.earlyUsed && x.early < x.next ? x.early : null;
  function ready(x, direct) {
    if (x.lease && x.lease.until <= now()) {
      delete x.lease;
      advance(x.scope);
      x.next = Math.max(x.next, now() + 30000);
      event('expired', describe(x));
      save();
    }
    return !x.lease && now() >= x.hardUntil &&
      (x.next <= now() || (direct && earlyAt(x) != null && x.early <= now()));
  }
  function session(x, key) {
    if (!key) return;
    const id = fingerprint(key);
    if (!x.sessions.includes(id) && x.sessions.length < 4096) x.sessions.push(id);
    return id;
  }
  function allowed(route, { direct = false, key, count = true, injection = false } = {}) {
    const blocked = matching(route).find(x => injection || !ready(x, direct));
    if (!blocked) return true;
    if (count) {
      blocked.skipped++;
      blocked.pending++;
      session(blocked, key);
      dirty = true;
    }
    return false;
  }
  function begin(route, options = {}) {
    if (!allowed(route, options)) return null;
    const id = randomUUID();
    const checks = matching(route);
    for (const x of checks) {
      const early = now() < x.next;
      x.lease = { id, until: now() + leaseMs, early };
      if (early) x.earlyUsed = true;
      x.attempts++;
      session(x, options.key);
      event('checking', { ...describe(x), attemptId: id });
    }
    if (checks.length) save();
    return { id, route, key: options.key, checks, versions: Object.fromEntries(Object.values(route).map(s => [s, version(s)])) };
  }
  function finish(ticket, reason) {
    if (!ticket || ticket.done) return;
    ticket.done = true;
    const err = reason?.kind === 'error' ? describeAgentError(reason.error) : null;
    const kind = err && scopeOf[err.kind];
    const scope = ticket.route[kind];
    if (ticket.checks.some(x => x.lease?.id !== ticket.id || x.lease.until <= now())) return;
    if (reason?.kind === 'completed') {
      if (ticket.versions[ticket.route.endpoint] === version(ticket.route.endpoint)) network.delete(ticket.route.endpoint);
      for (const x of ticket.checks) {
        summarize(x);
        x.resolved = now();
        delete x.lease;
        advance(x.scope);
        data.open.splice(data.open.indexOf(x), 1);
        data.history.unshift(x);
        data.history.length = Math.min(data.history.length, 50);
        event('recovered', describe(x));
        inform(x, true);
      }
      if (ticket.checks.length) save();
      return;
    }
    for (const x of ticket.checks) {
      if (x.scope === scope) continue;
      delete x.lease;
      x.next = Math.max(x.next, now() + 30000);
      event('inconclusive', describe(x));
      save();
    }
    if (!kind || version(scope) !== ticket.versions[scope]) return;
    let x = data.open.find(item => item.scope === scope);
    if (err.kind === 'network' && !x) {
      const recent = (network.get(scope) || []).filter(t => t > now() - minute);
      recent.push(now());
      network.set(scope, recent);
      if (recent.length < 3) return;
    }
    const first = !x;
    x ??= create(scope, err.kind, kind);
    const early = x.lease?.early;
    delete x.lease;
    advance(scope);
    x.reason = err.kind;
    x.failures++;
    x.code = /^[A-Z_0-9.-]{1,48}$/.test(err.code) ? err.code : 'UNKNOWN';
    session(x, ticket.key);
    x.hardUntil = now() + err.retryAfterMs;
    if (!early) {
      const delay = ['network', 'rate'].includes(err.kind)
        ? Math.min(300000, 30000 * 2 ** x.step)
        : Math.max(data.policy.initialMinutes, [0, 15, 30, 60][Math.min(x.step, 3)]) * minute;
      x.step++;
      x.next = now() + delay;
      x.early = now() + data.policy.earlySeconds * 1000;
      x.earlyUsed = false;
    }
    x.next = Math.max(x.next, x.hardUntil);
    x.early = Math.max(x.early, x.hardUntil);
    event(first ? 'opened' : 'failed', { ...describe(x), attemptId: ticket.id, code: x.code });
    save();
    if (first) inform(x, false);
    return x.id;
  }
  function privateNotice(route, key) {
    if (!data.policy.notifyPrivate) return false;
    const x = matching(route)[0], id = fingerprint(key);
    if (!x || x.informed.includes(id) || x.informed.length >= 4096) return false;
    x.informed.push(id);
    save();
    return true;
  }
  function allowNext(id) {
    const x = data.open.find(item => item.id === id);
    if (!x || x.lease || x.hardUntil > now() || (x.manual && now() - x.manual < minute)) return false;
    x.manual = now();
    x.next = now();
    save();
    return true;
  }
  function status() {
    return { policy: data.policy, writeFailed, incidents: [...data.open, ...data.history].map(x => {
      if (!x.resolved) ready(x, false);
      return { ...describe(x), label: labels[x.reason], scope: x.kind, ref: x.scope.slice(0,8),
        since: x.since, resolved: x.resolved, notice: x.notice, recoveryNotice: x.recoveryNotice,
        earlyAt: earlyAt(x), code: x.code, hardUntil: x.hardUntil,
        state: x.resolved ? '已恢复' : x.lease ? '验证中' : x.next > now() ? '冷却中' : '等待下一次请求' };
    }) };
  }
  return { begin, finish, allowed, status, allowNext, privateNotice,
    configure(input) { data.policy = modelPolicy(input); save(); },
    close() { clearInterval(timer); flush(); } };
}

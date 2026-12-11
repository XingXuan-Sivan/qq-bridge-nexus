// 人格的三层解析（docs/spec/PERSONA_PROVIDER.md §4）：
//
//   L1 会话覆盖：/role 选的本会话卡（或显式 off）
//   L2 外部 provider：soulkit 按会话返回的卡
//   L3 全局本地卡：state/current-role.json 的 role + roles/*.md
//
// 优先级是「越具体越优先」，但 off 是硬覆盖：管理员明确说了这个会话说不要挂卡，
// 就不能被 provider 的卡片绕过。L2 是「按会话」的，所以不是全局替换——
// 没有绑定 soulkit 的会话仍然走 L3。
//
// 解析在读路径上（每条唤醒、控制台每 3 秒一次的会话清单都会调），所以告警不能是每次调用的
// 副作用：同一张卡、同一个原因只在状态转变或冷却到期时记一行。故障要被看见，但不该跟着
// 轮询次数刷屏；冷却期间被压掉的次数会在下一行里带出来。
const DEFAULT_REPORT_GAP_MS = 10 * 60 * 1000;

function windowText(ms) {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)} 分钟` : `${Math.round(ms / 1_000)} 秒`;
}

export function createPersonaResolver({
  plugins = null,
  roleSourceFor,
  roleNameFor,
  roleCardFor,
  explainRole = () => null,
  globalRoleName,
  log = () => {},
  reportGapMs = DEFAULT_REPORT_GAP_MS,
  now = () => Date.now(),
}) {
  function providerCard(conversation) {
    const provided = plugins?.personaResolve?.(conversation);
    if (!provided?.text) return null;
    return {
      kind: 'card',
      source: 'provider',
      name: provided.name,
      text: provided.text,
      fingerprint: provided.fingerprint,
      stale: Boolean(provided.stale),
    };
  }

  /** `${scope}|${name}|${code}` → { at, suppressed }：同卡同因在冷却窗口内只记一行。 */
  const reports = new Map();

  function report(scope, name, code, conversation, build) {
    const key = `${scope}|${name}|${code || 'unknown'}`;
    const seen = reports.get(key);
    const at = now();
    if (seen && at - seen.at < reportGapMs) {
      seen.suppressed += 1;
      return;
    }
    const suppressed = seen?.suppressed ?? 0;
    reports.set(key, { at, suppressed: 0 });
    log(build(suppressed));
  }

  function subject(scope, name, conversation) {
    return scope === 'session' ? `会话人格「${name}」（如 ${conversation}）` : `全局人格「${name}」`;
  }

  function tailOf(suppressed) {
    return suppressed ? `（过去 ${windowText(reportGapMs)} 内另有 ${suppressed} 次同类情形）` : '';
  }

  function cardOf(name, scope, conversation) {
    const card = name ? roleCardFor(name) : null;
    if (!card) return null;
    // 只有「有正文、但正文是缓存副本」才算降级：卡能注入，但要让人知道它不会被刷新。
    if (card.degraded) {
      const why = explainRole(name)?.degraded ?? `${card.degraded}，内容不会被刷新`;
      report(scope, name, card.degraded, conversation, (suppressed) => (
        `⚠️ ${subject(scope, name, conversation)}在用缓存副本：${why}${tailOf(suppressed)}`
      ));
    }
    return {
      kind: 'card',
      source: scope,
      name,
      text: card.text,
      fingerprint: card.fingerprint,
      ...(card.stale ? { stale: true } : {}),
    };
  }

  function resolve(key) {
    const conversation = String(key);
    const override = roleSourceFor(conversation);

    // off 是硬覆盖：管理员明确说了这个会话说不要挂卡。
    if (override === 'off') return { kind: 'off', source: 'session' };

    // 外部 provider 是第一来源；缓存只是在服务不可达时兜底（warm 会先拉一次）。
    const provided = providerCard(conversation);
    if (provided) return provided;

    const name = override === 'key' ? roleNameFor(conversation) : null;
    const local = cardOf(name, 'session', conversation);
    if (local) return local;

    const globalName = typeof globalRoleName === 'function' ? globalRoleName() : null;
    const globalCard = cardOf(globalName, 'global', conversation);
    if (globalCard) return globalCard;

    const target = name ?? globalName;
    if (!target) return { kind: 'none', source: 'none' };
    // 原因由调用方给（provider 未注册 / provider 没给这张卡 / 本地文件缺失）：
    // 三种处置分别是装或启用插件、换一张卡、补一个本地人格文件。
    const scope = name ? 'session' : 'global';
    const reason = explainRole(target);
    report(scope, target, reason?.code ?? 'unknown', conversation, (suppressed) => (
      `⚠️ ${subject(scope, target, conversation)}未生效：${reason?.miss ?? '没有可注入的正文'}；本轮不注入人格${tailOf(suppressed)}`
    ));
    return { kind: 'none', source: 'none' };
  }

  async function warm(key, options = {}) {
    if (!plugins?.personaWarm) return null;
    const conversation = String(key);
    const first = await plugins.personaWarm(conversation, options);
    if (providerCard(conversation)) return first;
    // 缓存还没有这张卡：强制再拉一次（外部服务才是第一来源，缓存只是兜底）。
    try {
      return await plugins.personaWarm(conversation, { ...options, force: true, name: roleNameFor(conversation) });
    } catch (error) {
      log(`⚠️ 人格服务拉取失败（${conversation}）：${error?.message ?? error}，本轮退回本地/缓存`);
      return first;
    }
  }

  return { resolve, warm };
}

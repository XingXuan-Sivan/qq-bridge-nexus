#!/usr/bin/env node
/** Offline console preview. No production modules, credentials, state, or network clients are loaded. */
import http from 'node:http';
import { readFile, readdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { roleCharStats, roleSectionReport } from '../src/role-card.js';
import { pickBucketMs } from '../src/token-ledger.js';
import { manualDirCommand } from '../src/state-acl.mjs';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join as joinPath } from 'node:path';
import { createScheduler } from '../src/scheduler/engine.js';
import { configureKeys, isSessionKey, parseKey } from '../src/session/key.mjs';
import { applyBehaviorPatch, behaviorFieldSpecs, behaviorPatchFromFlat, behaviorToFlat } from '../src/session/behavior.mjs';
import { behaviorSchedulingSpecs, behaviorSchedulingValues, presetOfScheduling, resolveSchedulingConfig, SCHEDULING_PRESET_CHOICES, SCHEDULING_PRESET_VALUES, schedulingFieldSpecs, schedulingPatchFromFlat, schedulingToFlat } from '../src/scheduling/config.mjs';
import { addBuckets, CN_HOLIDAYS, costOfBuckets, isPeakAt, priceTableFromCatalog, ratesAt, tierAt, totalTokensOf, ZERO_BUCKETS } from '../src/model-prices.js';
import { withBuiltin } from '../src/pricing/builtins.mjs';
import { mergeCatalog, normalizeLocalPricing } from '../src/pricing/store.mjs';
import { DSH_MODEL_CATALOG, DSH_PRICE_TABLE } from './dsh-price-fixture.mjs';
// 控制台夹具同样走统一会话文法：真实 bridge 在 loadConfig 里登记，这里在模块加载时登记一次。
// 少了这一步，isSessionKey/parseKey 一律判非法，会话纪律与记账都会静默归到「未归属」。
// 账本里还留着另一个平台的会话（多平台并存是按平台拆分的验证前提），同样要登记，
// 否则那一行会被判成非法键，按平台拆分会静默塌成一行。
configureKeys({
  platform: 'qq',
  types: { group: 'group', private: 'direct' },
  platforms: { lark: { group: 'group', private: 'direct' } },
});
// 机制说明样本用真实的分层标记切开，各层字符数交由同一个解析器算：预览里的体量与实际投递一致。
const MECHANICS_SAMPLE = [
  '<resident>',
  '<platform-shape>',
  '你在 QQ 里说话。',
  '</platform-shape>',
  '<identity-rule>',
  '只认 QQ 号。',
  '</identity-rule>',
  '<content-shapes>',
  '文字为主。',
  '</content-shapes>',
  '</resident>',
  '<ondemand>',
  '<rare-shapes>',
  '低频内容形态：拍一拍。',
  '</rare-shapes>',
  '</ondemand>',
  '',
].join('\n');

import { snapshot as actionSnapshot } from '../src/actions/registry.mjs';
import { readAgentPlatformTools, readPlatformActions } from '../src/platforms/index.mjs';
import { labelsPayload } from '../src/platforms/labels.mjs';
import { platformPromiseOf } from '../src/platforms/registry.mjs';
import '../src/user-side/adapters/qq/actions.mjs';
import { createSilenceSchedule, peakPresetRanges } from '../src/silence-schedule.js';
import { parsePlatformPrompt, PROMPT_SECTIONS } from '../src/user-side/prompt.mjs';

export const projectRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const timestamp = '2026-09-20T08:30:00.000Z';
// 执行体工具面从真实声明读：预览里看到的模块名与真实挂哪个执行体一致。
const FIXTURE_AGENT_TOOLS = readAgentPlatformTools({ root: joinPath(projectRoot, 'profiles', 'agent-platforms'), id: 'dsh' });
// 用户平台声明的动作能力位也读真实那一份：控制台按平台行为展示可用的 op，与后端同源。
const FIXTURE_PLATFORM_ACTIONS = readPlatformActions({ root: joinPath(projectRoot, 'profiles', 'platforms'), id: 'qq' });

/**
 * 平台机制说明的预览载荷，与 GET /api/platform/prompts/<id> 同形：正文 + 各层字符数（已去注释）。
 * 分层体量由真实解析器算，不在这里手抄第二套数字。
 */
function fixturePlatformPrompt({ withText = true } = {}) {
  const parsed = parsePlatformPrompt(MECHANICS_SAMPLE);
  const payload = {
    id: 'qq',
    platform: 'QQ',
    chars: MECHANICS_SAMPLE.length,
    sectionChars: Object.fromEntries(PROMPT_SECTIONS.map((name) => [name, parsed.sections[name].length])),
    segmented: parsed.segmented,
    problems: parsed.problems,
    isFactory: true,
  };
  if (!withText) return payload;
  return { ...payload, text: MECHANICS_SAMPLE, sections: parsed.sections, factoryText: MECHANICS_SAMPLE };
}

/**
 * 注册表响应补两样东西，算法直接调真实的那一份：
 *   · `labels`：中文名只住后端，夹具不手抄第二张表；
 *   · 每条 `promise`：一句话结论 + 只读分组（能发 / 能收 / 做不到 / 效果…）。
 * 少了它们，控制台的结论行与能力标签就是空壳 —— 预览验不到 S6 的实际渲染。
 */
function withPromise(payload) {
  return {
    ...payload,
    labels: labelsPayload(),
    platforms: payload.platforms.map((item) => ({ ...item, promise: platformPromiseOf(item) })),
  };
}

// ── 令牌与花费：离线示例数据 ──────────────────────────────────────────────
// 字段口径与 src/token-ledger.js 的 summary()/conversation()/recent() 保持一致，
// 这样控制台渲染路径在离线预览与真实环境走的是同一套形状。
// 价目取 dsh 平台自己申报的那份（不在夹具里另抄价格），金额一律按当前价目表现算。
const USAGE_SYMBOL = DSH_PRICE_TABLE.symbol;
const USAGE_AT = Date.parse(timestamp);

// /api/pricing：活动的 Agent 平台固定是 dsh（夹具里只有一个），默认模型取自配置面的 agents.dsh.model。
// 申报层 = withBuiltin(dsh 声明)，本机层只存单价差异，合成仍走 mergeCatalog + priceTableFromCatalog ——
// 夹具不另抄一份合并规则，否则改实现时预览会「照样通过」。
const PRICING_AGENT = { id: 'dsh', label: 'DSH' };
const PRICING_DEFAULT_MODEL = 'deepseek-flash';
const PRICING_CATALOG = withBuiltin(DSH_MODEL_CATALOG);
// 账本里出现过、表里却没有单价的模型：预览要能看到「有 token、没算钱」的那一行，
// 补上单价后金额当场出现，这条链路才有东西可验。
const PRICING_UNPRICED_MODEL = 'deepseek-chat-0715';

// 示例用量：每个会话只命中一个模型。金额不写死，全部按传入的价目表现算，
// 所以本机覆盖一改，历史会话的金额与逐模型覆盖清单会一起变（与账本读取路径同一条规则）。
const USAGE_CONVERSATIONS = [
  {
    key: 'qq:group:123456789', model: PRICING_DEFAULT_MODEL, turns: 42, steps: 231, unattributed: 0.02,
    buckets: { cacheMiss: 41230, cacheHit: 1284000, cacheWrite: 0, output: 18420, reasoning: 0 },
  },
  {
    key: 'qq:private:100001', model: PRICING_DEFAULT_MODEL, turns: 9, steps: 48, unattributed: 0,
    buckets: { cacheMiss: 8600, cacheHit: 210400, cacheWrite: 0, output: 3900, reasoning: 0 },
  },
  // 没有平台前缀的键在新口径下就是不合法的：卡片要把它画成「未归属」，
  // 而不是替它猜一个 qq（猜错了就会把内部用量算进某个群的账）。
  {
    key: 'internal:黑话学习', model: PRICING_DEFAULT_MODEL, turns: 3, steps: 11, unattributed: 0,
    buckets: { cacheMiss: 2200, cacheHit: 18000, cacheWrite: 0, output: 900, reasoning: 0 },
  },
  // 会话单独选过、价目表里还没有的模型：token 照记，金额为 0（不是「免费」，是「没法算」）。
  {
    key: 'qq:group:555666777', model: PRICING_UNPRICED_MODEL, turns: 2, steps: 6, unattributed: 0,
    buckets: { cacheMiss: 9000, cacheHit: 39000, cacheWrite: 0, output: 3200, reasoning: 0 },
  },
  // 第二个平台：平台列、平台筛选与「按平台拆分」都得有非 qq 的数据才验得出来。
  {
    key: 'lark:group:oc_9f2c1a', model: PRICING_DEFAULT_MODEL, turns: 7, steps: 33, unattributed: 0,
    buckets: { cacheMiss: 7400, cacheHit: 168000, cacheWrite: 0, output: 4200, reasoning: 0 },
  },
];

function pricingTableFixture(state) {
  return priceTableFromCatalog(mergeCatalog(PRICING_CATALOG, state.pricingLocal[PRICING_AGENT.id] ?? null));
}

/** 一个模型这批用量在**当前**价目表下的金额；没价目就是 null（只计 token、不算钱）。 */
function usageCharge(model, buckets, table) {
  const rates = ratesAt(model, USAGE_AT, table);
  if (!rates) return null;
  const total = costOfBuckets(buckets, rates).total;
  const peak = tierAt(model, USAGE_AT, table) === 'peak';
  return { total, tier: peak ? 'peak' : 'off', byTier: peak ? { peak: total, off: 0 } : { peak: 0, off: total } };
}

/** 账本逐模型覆盖清单（与 token-ledger 的 coverage() 同形：有价才算钱，没价只计 token）。 */
function pricingCoverageFixture(table) {
  const acc = new Map();
  for (const item of USAGE_CONVERSATIONS) {
    const entry = table?.models?.[item.model] ?? null;
    if (!acc.has(item.model)) {
      acc.set(item.model, {
        model: item.model,
        label: entry?.label ?? item.model,
        tokens: 0,
        cost: 0,
        unpricedTokens: 0,
        priced: Boolean(entry),
      });
    }
    const row = acc.get(item.model);
    const tokens = totalTokensOf(item.buckets);
    row.tokens += tokens;
    const charge = entry ? usageCharge(item.model, item.buckets, table) : null;
    if (charge) row.cost += charge.total;
    else row.unpricedTokens += tokens;
  }
  return [...acc.values()].sort((a, b) => b.tokens - a.tokens || a.model.localeCompare(b.model));
}

/** summary() 里的价目投影：只给 label/off，节假日只给数量。 */
function priceTableProjection(table) {
  if (!table) return null;
  return {
    version: table.version,
    currency: table.currency,
    symbol: table.symbol,
    unit: table.unit,
    peakMultiplier: table.peakMultiplier,
    peakWindows: table.peakWindows,
    peakWeekdays: table.peakWeekdays,
    holidayCount: (table.holidays ?? []).length,
    models: Object.fromEntries(Object.entries(table.models).map(([id, m]) => [id, { label: m.label, off: m.off }])),
  };
}

/** 默认模型的价目结论（与 bridge 的 pricingStatus() 同形）。 */
function pricingStatusFixture(table, model = PRICING_DEFAULT_MODEL) {
  const entry = table?.models?.[model] ?? null;
  const tier = entry ? tierAt(model, USAGE_AT, table) : null;
  return {
    agent: PRICING_AGENT.id,
    model,
    label: entry?.label ?? model,
    priced: Boolean(entry),
    source: entry?.origin ?? null,
    tier,
    tierLabel: tier ? (tier === 'peak' ? '高峰时段' : '空闲时段') : '',
    currency: table?.currency ?? '',
    symbol: table?.symbol ?? '',
  };
}

function pricingFixture(state) {
  const declared = priceTableFromCatalog(PRICING_CATALOG);
  const table = pricingTableFixture(state);
  const local = state.pricingLocal[PRICING_AGENT.id] ?? null;
  const status = pricingStatusFixture(table, state.pricingDefaultModel);
  const entry = status.model ? table?.models?.[status.model] ?? null : null;
  // 来源按模型层算：这一层里有平台自己申报的价，就说「平台申报」，否则「内置官方价」。
  const origins = new Set((PRICING_CATALOG?.models ?? []).map((item) => item?.origin));
  return {
    ok: true,
    agent: PRICING_AGENT.id,
    agentLabel: PRICING_AGENT.label,
    model: status.model,
    source: local ? 'local' : (origins.has('declared') ? 'declared' : (table ? 'builtin' : 'none')),
    match: { ...status, priced: Boolean(entry), origin: entry?.origin ?? null, off: entry?.off ?? null },
    policy: table ? {
      version: table.version,
      currency: table.currency,
      symbol: table.symbol,
      unit: table.unit,
      multiplier: Number(table.peakMultiplier) || 1,
      windows: table.peakWindows ?? [],
      weekdays: table.peakWeekdays ?? [],
      holidayCount: (table.holidays ?? []).length,
    } : null,
    table,
    local,
    declared,
    coverage: pricingCoverageFixture(table),
  };
}

/** 账本 keyMeta() 的同形夹具：合法键拆出平台 / 类型 / id，非法键整条标成「未归属」。 */
function fixtureKeyMeta(key) {
  if (!isSessionKey(key)) return { platform: '', account: '', kind: '', id: '', valid: false };
  const parsed = parseKey(key);
  if (!parsed) return { platform: '', account: '', kind: '', id: '', valid: false };
  return { platform: parsed.platform, account: parsed.account, kind: parsed.type, id: parsed.id, valid: true };
}

function usageSummaryFixture(state) {
  const priceTable = pricingTableFixture(state);
  // 金额一律按当前价目表现算：本机覆盖一改，已有 token 的金额跟着变（账本里不多存一份金额）。
  const conversations = USAGE_CONVERSATIONS.map((item) => {
    const charge = usageCharge(item.model, item.buckets, priceTable);
    const cost = charge?.total ?? 0;
    const input = item.buckets.cacheMiss + item.buckets.cacheHit + item.buckets.cacheWrite;
    return {
      key: item.key,
      // 与账本同一条规则：能 parseKey 才是合法会话键，否则整条记为「未归属」。
      ...fixtureKeyMeta(item.key),
      sessionIds: [`fixture-session-${item.key.replace(/\W/g, '')}`],
      sessions: 1,
      buckets: item.buckets,
      cost,
      unattributedCost: item.unattributed,
      attributedCost: cost - item.unattributed,
      byTier: charge?.byTier ?? { peak: 0, off: 0 },
      turns: item.turns,
      steps: item.steps,
      unpriced: !charge,
      unpricedTokens: charge ? 0 : totalTokensOf(item.buckets),
      lastAt: USAGE_AT,
      firstAt: USAGE_AT - 3600_000,
      models: [item.model],
      cacheHitRate: input > 0 ? item.buckets.cacheHit / input : 0,
    };
  });
  const buckets = conversations.reduce((acc, c) => addBuckets(acc, c.buckets), { ...ZERO_BUCKETS });
  const cost = conversations.reduce((acc, c) => acc + c.cost, 0);
  const byTier = conversations.reduce((acc, c) => ({ peak: acc.peak + c.byTier.peak, off: acc.off + c.byTier.off }), { peak: 0, off: 0 });
  const unpricedTokens = conversations.reduce((acc, c) => acc + c.unpricedTokens, 0);
  const input = buckets.cacheMiss + buckets.cacheHit + buckets.cacheWrite;
  const turns = conversations.reduce((acc, c) => acc + c.turns, 0);
  const steps = conversations.reduce((acc, c) => acc + c.steps, 0);
  // 与账本同一条派生口径：四个指标按平台再切一刀（前端只负责画，不再重算）。
  const byPlatformMap = new Map();
  for (const c of conversations) {
    const pid = c.platform || '';
    const acc = byPlatformMap.get(pid) || {
      platform: pid,
      valid: Boolean(c.valid),
      conversations: 0,
      buckets: { ...ZERO_BUCKETS },
      cost: 0,
      turns: 0,
      steps: 0,
      unpriced: false,
      unpricedTokens: 0,
    };
    acc.conversations += 1;
    acc.buckets = addBuckets(acc.buckets, c.buckets);
    acc.cost += c.cost;
    acc.turns += c.turns;
    acc.steps += c.steps;
    acc.unpriced ||= c.unpriced;
    acc.unpricedTokens += c.unpricedTokens;
    byPlatformMap.set(pid, acc);
  }
  const byPlatform = [...byPlatformMap.values()].map((row) => {
    const tokIn = row.buckets.cacheMiss + row.buckets.cacheHit + row.buckets.cacheWrite;
    return {
      ...row,
      totalTokens: totalTokensOf(row.buckets),
      inputTokens: tokIn,
      cacheHitRate: tokIn > 0 ? row.buckets.cacheHit / tokIn : 0,
      avgCostPerTurn: row.turns > 0 ? row.cost / row.turns : 0,
    };
  }).sort((a, b) => b.cost - a.cost || a.platform.localeCompare(b.platform));
  const peakNow = priceTable ? isPeakAt(USAGE_AT, priceTable) : null;
  return {
    ok: true,
    generatedAt: USAGE_AT,
    priceVersion: priceTable?.version ?? '',
    currency: priceTable?.currency ?? '',
    symbol: USAGE_SYMBOL,
    nowTier: priceTable ? {
      tier: peakNow ? 'peak' : 'off',
      tierLabel: peakNow ? '高峰时段' : '空闲时段',
      currency: priceTable.currency,
      symbol: USAGE_SYMBOL,
      peakMultiplier: priceTable.peakMultiplier,
    } : null,
    priceTable: priceTableProjection(priceTable),
    // 账本里出现过的模型各自缺不缺价目：会话表与状态行据此说「还差哪个模型」。
    models: pricingCoverageFixture(priceTable),
    pricing: pricingStatusFixture(priceTable, state.pricingDefaultModel),
    totals: {
      buckets,
      cost,
      attributedCost: conversations.reduce((acc, c) => acc + c.attributedCost, 0),
      unattributedCost: conversations.reduce((acc, c) => acc + c.unattributedCost, 0),
      byTier,
      turns,
      steps,
      conversations: conversations.length,
      unpriced: unpricedTokens > 0,
      unpricedTokens,
      totalTokens: totalTokensOf(buckets),
      inputTokens: input,
      cacheHitRate: input > 0 ? buckets.cacheHit / input : 0,
      avgCostPerTurn: turns > 0 ? cost / turns : 0,
      avgCostPerStep: steps > 0 ? cost / steps : 0,
      byPlatform,
    },
    conversations,
    ledger: { file: '(fixture)', journalLines: 0, maxLines: 20000, droppedLines: 0, sessions: conversations.length, baselines: conversations.length, samples: steps, lastIngestAt: USAGE_AT, lastCompactedAt: 0, priceVersion: priceTable?.version ?? '' },
  };
}

// 走势图示例数据：24 小时 × 30 分钟 = 48 格，故意留出空白时段。
// 峰谷档位按**真实规则**推算（周一至周五 9:00-12:00、14:00-18:00 为高峰），
// 这样示例图看起来和真实使用一致（两条高峰带），而不是人为交替的噪点。
function usageSeriesFixture(hoursRaw) {
  const hours = [24, 72, 168, 720].includes(Number(hoursRaw)) ? Number(hoursRaw) : 24;
  // 桶宽用**生产同一套阶梯**（从 token-ledger 导出），避免预览与线上粒度不一致。
  const bucketMs = pickBucketMs(hours * 3600 * 1000, 48);
  // 走势图的锚点固定在一个**工作日**：fixture 的 timestamp 落在周日，按真实峰谷规则
  // 算出来整条图都是空闲色，示例数据就永远看不到高峰带（离线预览也就失去意义）。
  // 锚点固定也让截图/断言可复现。
  const anchor = Date.parse('2026-09-16T08:30:00.000Z'); // 周三
  const end = Math.floor(anchor / bucketMs) * bucketMs + bucketMs;
  const start = end - Math.ceil((hours * 3600 * 1000) / bucketMs) * bucketMs;
  const count = Math.round((end - start) / bucketMs);
  const isPeakHour = (ms) => {
    const d = new Date(ms);
    const day = d.getDay();
    if (day === 0 || day === 6) return false;
    const h = d.getHours();
    return (h >= 9 && h < 12) || (h >= 14 && h < 18);
  };
  // 档位要**扫完整个桶**，不能只看首尾：12 小时的桶完全可能把 9:00-12:00 整段包在
  // 中间，而两端都在空闲区（首尾采样法会把它误判成「空闲」）。
  const tierOfBucket = (t) => {
    let sawPeak = false;
    let sawOff = false;
    for (let ms = t; ms < t + bucketMs; ms += Math.min(bucketMs, 30 * 60 * 1000)) {
      if (isPeakHour(ms)) sawPeak = true; else sawOff = true;
      if (sawPeak && sawOff) return 'mixed';
    }
    return sawPeak ? 'peak' : 'off';
  };
  const buckets = [];
  // 桶内按 30 分钟小格累加，而不是"只看桶起点那一小时"：
  // 粗桶（如 24 小时）起点可能落在深夜，只看起点会让整条 30 天视图全是 0。
  // 累加也更接近真账本的行为（一个桶 = 该时段所有采样之和）。
  const subStepMs = Math.min(bucketMs, 30 * 60 * 1000);
  for (let i = 0; i < count; i += 1) {
    const t = start + i * bucketMs;
    let cacheMiss = 0;
    let cacheHit = 0;
    let output = 0;
    let cost = 0;
    let turns = 0;
    let steps = 0;
    for (let ms = t; ms < t + bucketMs; ms += subStepMs) {
      const hour = new Date(ms).getHours();
      if (hour < 9 || hour > 23) continue; // 深夜为 0，图上有明显的空白段
      const wave = (Math.sin((ms - start) / (3 * subStepMs)) + 1) / 2;
      const cm = Math.round(300 + wave * 1800);
      const ch = Math.round(6000 + wave * 42000);
      const out = Math.round(60 + wave * 400);
      const sub = (cm / 1e6) * 1 + (ch / 1e6) * 0.02 + (out / 1e6) * 4;
      cacheMiss += cm;
      cacheHit += ch;
      output += out;
      cost += isPeakHour(ms) ? sub * 2 : sub; // 高峰单价 ×2，逐格判定
      turns += 1;
      steps += 3 + (Math.floor(ms / subStepMs) % 5);
    }
    buckets.push({
      t,
      cost,
      tokens: cacheMiss + cacheHit + output,
      cacheMiss,
      cacheHit,
      cacheWrite: 0,
      output,
      turns,
      steps,
      tier: tierOfBucket(t),
      unpricedTokens: 0,
      keys: steps > 0 ? ['qq:group:123456789', 'lark:group:oc_9f2c1a'] : [],
      byPlatform: steps > 0 ? {
        qq: { cost: cost * 0.78, tokens: Math.round((cacheMiss + cacheHit + output) * 0.78) },
        lark: { cost: cost * 0.22, tokens: Math.round((cacheMiss + cacheHit + output) * 0.22) },
      } : {},
      byKey: steps > 0 ? [
        { key: 'qq:group:123456789', platform: 'qq', kind: 'group', id: '123456789', valid: true, cost: cost * 0.78, tokens: Math.round((cacheMiss + cacheHit + output) * 0.78), turns },
        { key: 'lark:group:oc_9f2c1a', platform: 'lark', kind: 'group', id: 'oc_9f2c1a', valid: true, cost: cost * 0.22, tokens: Math.round((cacheMiss + cacheHit + output) * 0.22), turns: Math.max(1, Math.round(turns * 0.2)) },
      ] : [],
    });
  }
  const totals = buckets.reduce((acc, b) => ({
    cost: acc.cost + b.cost,
    tokens: acc.tokens + b.tokens,
    turns: acc.turns + b.turns,
    steps: acc.steps + b.steps,
  }), { cost: 0, tokens: 0, turns: 0, steps: 0 });
  const busiest = buckets.reduce((best, b) => (!best || b.cost > best.cost ? b : best), null);
  return {
    ok: true,
    generatedAt: Date.parse(timestamp),
    currency: 'CNY',
    symbol: USAGE_SYMBOL,
    hours,
    bucketMs,
    from: start,
    to: end,
    buckets,
    totals,
    busiest: busiest ? { t: busiest.t, cost: busiest.cost, tokens: busiest.tokens } : null,
    unpriced: false,
    unpricedTokens: 0,
    countedSamples: buckets.reduce((n, b) => n + b.steps, 0),
    offChartCost: 0.02,
    offChartTokens: 18000,
    ledgerCost: totals.cost + 0.02,
    ledgerTokens: totals.tokens + 18000,
    residual: { baseline: 0.015, evicted: 0.003, outOfWindow: 0.002 },
  };
}

function usageTurnsFixture(key) {
  const target = key || 'qq:group:123456789';
  const base = Date.parse(timestamp);
  const rows = [];
  for (let i = 0; i < 6; i += 1) {
    const buckets = { cacheMiss: 900 + i * 120, cacheHit: 32000 + i * 800, cacheWrite: 0, output: 420 + i * 30, reasoning: 0 };
    // 最后一轮模拟「已并入开场基线」：金额照样算得出来，但不能再和其它行相加，
    // 界面会给它挂一个「含基线」标记，而不是把金额抹成「—」。
    const counted = i < 5;
    rows.push({
      sessionId: `fixture-session-${target.replace(/\W/g, '')}`,
      key: target,
      turn: 42 - i,
      steps: 4 + (i % 3),
      attempts: i === 2 ? 1 : 0,
      startedAt: base - (i + 1) * 600_000,
      endedAt: base - i * 600_000,
      model: 'deepseek-flash',
      provider: 'deepseek-official',
      buckets,
      counted,
      cost: (buckets.cacheMiss / 1e6) * 1 + (buckets.cacheHit / 1e6) * 0.02 + (buckets.output / 1e6) * 4,
      tier: i === 1 ? 'peak' : (i === 4 ? 'mixed' : 'off'),
    });
  }
  const cost = rows.reduce((acc, t) => acc + t.cost, 0);
  const countedCost = rows.filter((t) => t.counted).reduce((acc, t) => acc + t.cost, 0);
  return {
    ok: true,
    generatedAt: base,
    currency: 'CNY',
    symbol: USAGE_SYMBOL,
    key: target,
    ...fixtureKeyMeta(target),
    sessionIds: [`fixture-session-${target.replace(/\W/g, '')}`],
    sessions: 1,
    steps: rows.reduce((acc, t) => acc + t.steps, 0),
    turnTotal: rows.length,
    cost,
    attributedCost: countedCost,
    unattributedCost: cost - countedCost,
    buckets: rows.reduce((acc, t) => ({
      cacheMiss: acc.cacheMiss + t.buckets.cacheMiss,
      cacheHit: acc.cacheHit + t.buckets.cacheHit,
      cacheWrite: 0,
      output: acc.output + t.buckets.output,
      reasoning: 0,
    }), { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0, reasoning: 0 }),
    byTier: { peak: cost * 0.3, off: cost * 0.7 },
    unpriced: false,
    unpricedTokens: 0,
    models: ['deepseek-flash'],
    turnLimit: 200,
    // 与 src/token-ledger.js 的 conversation() 一致：`turns` 是**数组**（不是条数）。
    turns: rows,
  };
}

function usageRecentFixture() {
  const base = Date.parse(timestamp);
  const keys = ['qq:group:123456789', 'qq:private:100001', 'lark:group:oc_9f2c1a'];
  const rows = [];
  for (let i = 0; i < 8; i += 1) {
    const key = keys[i % keys.length];
    rows.push({
      time: base - i * 45_000,
      key,
      ...fixtureKeyMeta(key),
      sessionId: 'fixture-session',
      turn: 42 - Math.floor(i / 4),
      step: 1 + (i % 4),
      retry: 0,
      model: 'deepseek-flash',
      tokens: 34000 + i * 500,
      cacheMiss: 820 + i * 40,
      cacheHit: 33000 + i * 400,
      cacheWrite: 0,
      output: 260 + i * 12,
      reasoning: 0,
      cost: 0.0021 + i * 0.0001,
      tier: i === 3 ? 'peak' : 'off',
      unpriced: false,
    });
  }
  return rows;
}


const MEMORY_LIMIT_DEFAULTS = {
  injectTopics: 10, injectThoughts: 10, injectImpressions: 10,
  maxTopics: 50, maxThoughts: 50, maxImpressions: 200, maxRules: 10,
  maxTraits: 10, traitChars: 50, itemChars: 200, staleHours: 24,
};

function memoryBucket(state, key) {
  if (!state.memoryEntries) state.memoryEntries = {};
  if (!state.memoryEntries[key]) state.memoryEntries[key] = { seq: 0, topics: [], thoughts: [], impressions: [], rules: [] };
  return state.memoryEntries[key];
}

function memoryEntryList(state, key) {
  const bucket = memoryBucket(state, key);
  const limits = { ...MEMORY_LIMIT_DEFAULTS, ...(state.memoryConfig.providers?.['local-digest']?.limits || {}) };
  return {
    key,
    limits,
    counts: { topics: bucket.topics.length, thoughts: bucket.thoughts.length, impressions: bucket.impressions.length, rules: bucket.rules.length },
    topics: bucket.topics,
    thoughts: bucket.thoughts,
    impressions: bucket.impressions,
    rules: bucket.rules,
  };
}

function memorySessions(state) {
  const keys = Object.keys(state.memoryEntries || {}).sort();
  return keys.map((key) => ({ key, counts: memoryEntryList(state, key).counts, limits: memoryEntryList(state, key).limits }));
}

function memoryStatusOf(state) {
  const cfg = state.memoryConfig;
  const mk = (id, label, sync, write) => ({
    id, label,
    enabled: cfg.providers?.[id]?.enabled !== false,
    capabilities: { sync, write, listable: true },
    maxChars: cfg.providers?.[id]?.maxChars ?? null,
    timeoutMs: cfg.providers?.[id]?.timeoutMs ?? 900,
    calls: 0, failures: 0, lastStatus: 'idle', lastChars: 0, cache: { hits: 0, misses: 0 },
  });
  return {
    inject: { provider: cfg.inject.provider, maxChars: cfg.inject.maxChars, timeoutMs: cfg.inject.timeoutMs, cacheTtlMs: cfg.inject.cacheTtlMs },
    maxChars: 2400,
    providers: [mk('local-digest', '本机轻量记忆', true, true), mk('soulkit', 'soulkit 长期记忆', false, false)],
    history: [],
  };
}

function ingestStatusOf(state) {
  const config = state.memoryConfig.ingest;
  return { config, enabled: config.enabled === true, baseUrl: config.baseUrl, pending: 0, enqueued: 0, sent: 0, accepted: 0, batches: 0, failed: 0, lastError: null, lastAt: null, lastStatus: 'idle' };
}

const PERMISSION_LABELS = { 'read-only': '只读', 'workspace-write': '工作区写入', 'danger-full-access': '完全访问' };
const PERMISSION_ORDER = ['read-only', 'workspace-write', 'danger-full-access'];
const CATALOG_DEFAULT_PERMISSION = 'workspace-write';

/** 会话准入：白名单在 = 允许、黑名单在 = 拒绝（与 resolveAccessSummary 同一套语义）。 */
function fixtureAccessSummary(state, key) {
  const out = {};
  for (const axis of ['passive', 'proactive']) {
    const cfg = state.access[axis] ?? { mode: 'allow', entries: [] };
    const member = (cfg.entries ?? []).some((id) => id === key || id.endsWith(`:${key}`));
    out[axis] = (cfg.mode === 'deny') !== member ? 'allow' : 'deny';
    out[`${axis}Mode`] = cfg.mode === 'deny' ? 'deny' : 'allow';
    out[`${axis}Member`] = member;
  }
  return out;
}

/** 工作区一行：与 GET /api/workspaces 的 `workspaces[]` 同形（root 只有非 shared 才有）。 */
function fixtureWorkspaceRow(state, item) {
  return {
    id: item.id,
    title: item.title,
    kind: item.kind,
    root: item.root ?? `${projectRoot}/workspaces/${item.id}`,
    exists: true,
    boundSessions: (item.boundSessions ?? []).length,
    ...(item.hidden ? { hidden: true } : {}),
  };
}

/** 会话详情里的工作区：`id` 是钉住的那一条（null = 跟随默认），`effective` 是真正生效的那条。 */
function fixtureWorkspaceOf(state, key) {
  const pinned = state.sessionWorkspace?.[key] ?? null;
  const items = state.workspaces.items;
  const effective = items.find((item) => item.id === (pinned ?? state.workspaces.default)) ?? items[0];
  return {
    id: pinned,
    effective: effective
      ? { id: effective.id, title: effective.title, kind: effective.kind, root: fixtureWorkspaceRow(state, effective).root, fellBack: false }
      : null,
    options: items.filter((item) => !item.hidden).map((item) => ({ id: item.id, title: item.title, kind: item.kind })),
  };
}

/** 权限条目：value 是档案值（inherit = 跟随全局），effective 是解析后的生效条目。 */
function fixturePermissionState(state, key) {
  const value = state.sessionPermissions?.[key] ?? 'inherit';
  const catalogDefault = state.permission?.default || CATALOG_DEFAULT_PERMISSION;
  const wanted = value === 'inherit' ? catalogDefault : value;
  // 目录里没有的条目按缺省回落：界面据此显示「档案里的条目已不提供」。
  const effective = PERMISSION_ORDER.includes(wanted) ? wanted : CATALOG_DEFAULT_PERMISSION;
  return {
    value,
    effective,
    fellBack: effective !== wanted,
    options: PERMISSION_ORDER.map((id) => ({ value: id, name: PERMISSION_LABELS[id] })),
    labels: PERMISSION_LABELS,
    catalogDefault,
    // 建会话时钉住的基线；改条目不重钉，所以这里与 value 未必一致。
    pin: state.permissionMirror?.[key] ?? null,
  };
}

// 预设轴：injected = 挂桥接预设，agent-default = 直通（跑执行体自带的预设）。
const AGENT_PRESET_OPTIONS = Object.freeze([
  { value: 'injected', name: '桥接预设' },
  { value: 'agent-default', name: '执行体默认预设（直通）' },
]);
// 夹具里显式走直通的会话：主人私聊。
const FIXTURE_SESSION_PRESET = Object.freeze({ 'qq:private:100001': 'agent-default' });

/** 预设轴取值：state 优先，其次夹具里显式挂的，缺省 injected。 */
function fixturePresetMode(state, key) {
  const raw = state.sessionPresetModes?.[key] ?? FIXTURE_SESSION_PRESET[key] ?? 'injected';
  return raw === 'agent-default' ? 'agent-default' : 'injected';
}

/** 会话详情 ›「Agent 平台与执行体」的离线数据（与 GET /api/sessions/:key/agent 同形）。 */
function fixtureSessionAgent(state, key) {
  const mode = fixturePresetMode(state, key);
  // 执行体自报的权限现值：读得到就如实给，读不到由桥接标 readable:false。
  const peer = { readable: true, preset: 'workspace-write', text: 'current preset workspace-write', reason: '' };
  return {
    ok: true,
    key,
    sessionId: state.sessions.find((item) => item.key === key)?.sessionId ?? null,
    instance: 'dsh',
    instanceForeign: state.sessionForeign?.[key] === true,
    agentPlatform: { id: 'dsh', label: 'DeepSeek Harness' },
    agentPreset: {
      mode,
      value: mode === 'injected' ? 'bridge' : 'agent-default',
      options: AGENT_PRESET_OPTIONS.map((item) => ({ ...item })),
      catalogDefault: 'injected',
    },
    promptChannel: { channel: 'prefix', requested: 'prefix', degraded: false },
    permission: { ...fixturePermissionState(state, key), peer },
  };
}

export function makeFixtureState() {
  return {
    mode: 'reserved2', role: '小鲸鱼', roleMode: 'active', paused: false,
    // 工作区清单（state/workspaces.json 的离线投影）：控制台「全局配置 › 工作区」卡与会话详情共用。
    workspaces: {
      default: 'main',
      items: [
        { id: 'main', title: 'QQ 聊天', kind: 'shared', boundSessions: ['qq:group:123456789', 'qq:private:10001'] },
        { id: 'repo', title: '项目仓库', kind: 'project', root: projectRoot, boundSessions: [] },
      ],
    },
    // 会话钉住的工作区：没有条目 = 跟随默认。
    sessionWorkspace: {},
    // 价目表的本机覆盖层（按 Agent 平台分），/api/pricing 的 PUT / DELETE 会改它，初始为空。
    pricingLocal: {}, pricingDefaultModel: PRICING_DEFAULT_MODEL,
    memoryConfig: {
      inject: { provider: 'soulkit', maxChars: 2400, timeoutMs: 900, cacheTtlMs: 60000 },
      providers: { 'local-digest': { enabled: true }, soulkit: { enabled: true, baseUrl: 'http://127.0.0.1:3110', timeoutMs: 900, maxChars: 1200 } },
      tools: { recall: true, note: false },
      handover: { enabled: true },
      ingest: { enabled: false, baseUrl: 'http://127.0.0.1:3110', maxQueue: 200, batchSize: 40, flushIntervalMs: 1500, timeoutMs: 5000 },
    },
    roles: ['小鲸鱼', '温柔助手', '技术伙伴'],
    // 按会话设置人格（假群号）：null = 不挂卡
    roleByKey: { 'qq:group:123456789': '技术伙伴', 'qq:group:987654321': null },
    roleKnownKeys: ['qq:group:123456789', 'qq:group:987654321', 'qq:group:555666777', 'qq:private:10001'],
    roleContents: {
      小鲸鱼: '# 小鲸鱼\n\n- 性格：好奇、爱接梗，遇到不懂的会直接问\n- 说话风格：简短，偶尔用 emoji',
      温柔助手: '# 温柔助手\n\n- 性格：温和、有耐心\n- 说话风格：先共情再回答',
      技术伙伴: '# 技术伙伴\n\n- 性格：直接、爱讲原理\n- 说话风格：先给结论再解释',
    },
    // 外部人格（soulkit provider 的角色卡）；桥接按 name 代理读取与写入。
    externalPersonas: {
      星苒: { slug: '星苒', description: '群里的主角色', overlay: '雨夜的北京，窗没关。', systemAppend: '说话别太长。' },
      备用角色: { slug: '备用角色', description: '备用设定', overlay: '', systemAppend: '' },
    },
    roleInjectMax: 6000,
    // 人格卡虚拟块的开关（promptBlocks['core-persona'].enabled）。
    personaEnabled: true,
    // 长文本投递策略（config.promptDelivery.platform / config.behaviorPrompt.injection）。
    promptDeliveryPlatform: 'auto',
    behaviorInjection: 'auto',
    dshProvider: 'deepseek-official',
    dshModel: 'deepseek-flash',
    // Agent 平台的配置面与最近一次显式探活（P2 写口 / probe 的落点）：初值与注册表里的 config 一致。
    agentConfigs: {
      dsh: {
        baseUrl: '',
        authToken: '',
        authTokenExplicit: false,
        authHeader: 'authorization',
        authPrefix: 'Bearer',
        allowRemote: false,
        provider: 'deepseek-official',
        model: 'deepseek-flash',
        reasoningEffort: 'max',
      },
      acp: { command: 'npx @zed-industries/agent', args: ['--stdio'], timeoutMs: 120000 },
    },
    agentProbes: {},
    defaultAgent: 'dsh',
    // 建会话时钉住的权限基线（permission.pin）；改条目不重钉，所以与档案值未必一致。
    permissionMirror: { 'qq:group:123456789': { preset: 'workspace-write', at: timestamp } },
    // 会话级选择：预设轴缺省 injected（挂桥接预设），显式的另见 FIXTURE_SESSION_PRESET。
    sessionPresetModes: {},
    // 会话级行为覆盖：空 = 跟随平台默认；有对象就是这一条的覆盖（与档案里 behavior 同形）。
    sessionBehaviors: { 'qq:group:123456789': { delivery: { merge: false } } },
    sessionPermissions: { 'qq:group:123456789': 'workspace-write' },
    sessionForeign: {},
    // 用户实例（一条 `platforms.users` 条目 = 一个实例）。qq 是默认且在用；wx 是插件注册的
    // 第二条平台、条目被停用 —— 用来验条目开关、入站状态与「设为默认实例」。
    userConfigs: {
      qq: { account: '', httpUrl: 'http://127.0.0.1:3000', wsUrl: 'ws://127.0.0.1:3001', accessToken: '', followDiscoveredEndpoint: true, viaPlatform: false, silenceWarnMs: 600000 },
    },
    userEnabled: { qq: true, wx: false },
    // 条目级默认行为已随行为档案层删除：行为由平台 behavior 段 + 会话覆盖决定，条目上不再有默认档案。
    userInbound: {
      qq: { state: 'open', detail: '', at: timestamp },
      wx: { state: 'disabled', detail: '配置里停用了这条实例', at: timestamp },
    },
    defaultUser: 'qq',
    whitelist: { owner: { platform: 'qq', account: '', id: '100001' }, admins: [] },
    access: {
      passive: { mode: 'allow', entries: ['qq:group:123456789', 'qq:group:100003', 'qq:private:100001'] },
      proactive: { mode: 'allow', entries: ['qq:group:123456789', 'qq:group:100003'] },
    },
    permission: { default: 'read-only' },
    // 技能启停（技能库统一维护）。
    skillActive: { 'demo-skill': true, 'demo-repo': true },
    // 外部 server 的启停（全局默认工具面）：只让 test-ext 可改，内置 server 不接受开关。
    mcpEnabled: { 'test-ext': true },
    skills: { enabled: true, maxEntries: 12, maxChars: 1200, maxDescriptionChars: 40 },
    sessions: [
      { key: 'qq:group:123456789', sessionId: 'demo-community-20260920', owner: false },
      { key: 'qq:group:100003', sessionId: 'demo-development-20260920', owner: false },
      { key: 'qq:private:100001', sessionId: 'demo-owner-20260920', owner: true },
    ],
    social: {
      triggerProbability: 0.2, activeCheckMinMs: 10000, activeCheckMaxMs: 30000,
      activeReplyDelayMinMs: 1000, activeReplyDelayMaxMs: 3000, activeDurationEnabled: true,
      activeDurationMinMs: 180000, activeDurationMaxMs: 600000, idleWindowMs: 300000,
      idleRetryProbability: 0.4, idleRetryWaitMs: 120000, skipProbability: 0.15,
      surrenderProbability: 0.08, contextWindow: 20, maxReplyChars: 500,
      burstEnabled: true, burstIntervalMinMs: 1000, burstIntervalMaxMs: 3000,
      longGapProbability: 0.1, longGapMinMs: 2500, longGapMaxMs: 5000,
      mustReplyKeywords: ['小鲸鱼', 'DeepSeek'],
    },
    socialStates: { 'qq:group:123456789': { phase: 'active' }, 'qq:group:100003': { phase: 'idle' } },
    v2: { enabled: true, provideRecommendations: true, tools: {} },
    // 行为档案层已随统一会话模型删除：平台行为就是 `profiles/platforms/<id>/platform.yml` 的 behavior 段
    // 加同级 style.md。控制台只通过 /api/platforms/:id/behavior 读、写、还原这一份。
    platformBehaviors: {
      qq: {
        behavior: {
          // 与 profiles/platforms/qq/platform.yml 的出厂值一致：界面看到的就是真平台默认。
          delivery: { ack: '', commands: true, slang: 'group' },
          sticker: { enabled: true, nudgeChance: 0.2 },
          prompt: '平台：你在 QQ 里说话。\n（离线示例：演示用的语感提示词，不会写进任何真实配置。）',
        },
        factoryPrompt: '（出厂提示词：离线示例。）',
      },
    },
    // 调度段就是 `platform.yml` 的 scheduling：一个预设 + 相对预设的差异。
    // 控制台只通过 /api/platforms/:id/scheduling 读、写这一份。
    platformScheduling: {
      qq: { preset: 'social-v2', config: structuredClone(SCHEDULING_PRESET_VALUES['social-v2']) },
    },
    inject: { wakeMessageLimit: 12, wakeRecentLimit: 4, wakeMaxChars: 6000, inlineWakeMessages: true },
  media: {
    defaults: { strategy: 'auto', budget: { maxItems: 3, maxBytes: 8000000, maxPixels: 4000000 } },
    kinds: { image: { strategy: 'auto' }, video: { strategy: 'hint', maxFrames: 6 }, file: { strategy: 'path' } },
    transformers: {},
    resolvers: { qq: { timeoutMs: 15000, maxBytes: 8000000 } },
    cache: { days: 3 },
  },
  mediaComponents: {
    kinds: [{ id: 'image', describe: '图片', known: true }, { id: 'video', describe: '视频', known: true }, { id: 'file', describe: '文件', known: true }],
    resolvers: [{ id: 'qq', kinds: ['image', 'video', 'file'], available: true }],
    transformers: [],
    renderers: [{ agent: 'dsh', kinds: ['image'], available: true, limits: {} }],
  },
  mediaStorage: { count: 0, bytes: 0, byKind: {} },
    tools: { getPrompt: true, getUnread: true, getRecent: true, socialState: true, sendMessage: true, sendVoice: true },
    // 上下文压缩（config.compact）：和真 bridge 一样，默认阈值 30 万（留空 = 回到默认）。
    compact: { mode: 'early', thresholdTokens: 300000 },
    // 会话初始提示词（离线示例）：整段内容都是虚构的演示文本。
    initPrompt: '离线示例：这是一个演示用的群聊环境说明，不会写进任何真实配置。',
    slangConfig: { enabled: true, extractMinMessages: 10, extractCooldownMs: 300000, inferenceThresholds: [2, 4, 8], injectMax: 8, learnerPreset: 'chat', autoResearch: true },
    slang: [
      { id: 'demo-candidate', content: '有被治愈到', meaning: '感到温暖和安慰', status: 'candidate', count: 4, source: 'auto', evidence: [{ sender: '演示群友', text: '今天这张图，有被治愈到。' }], createdAt: timestamp, updatedAt: timestamp },
      { id: 'demo-guess', content: '示例新词', meaning: '', status: 'candidate', count: 2, source: 'auto', evidence: [{ sender: '演示群友', text: '这也太示例新词了吧。' }], lastGuess: { meaning: '（演示推测）形容事情很离谱', usage: '吐槽时用', example: '', at: timestamp }, createdAt: timestamp, updatedAt: timestamp },
      { id: 'demo-confirmed', content: '绝绝子', meaning: '很好、很棒', usage: '表达赞美', example: '这个设计绝绝子。', status: 'confirmed', count: 12, source: 'manual', createdAt: timestamp, updatedAt: timestamp },
      { id: 'demo-rejected', content: '测试噪声', meaning: '', risk: '演示排除项', status: 'rejected', count: 1, source: 'auto', createdAt: timestamp, updatedAt: timestamp },
    ],
    security: { interceptNotify: true },
    // 实时模型目录是否读得到。默认读得到；置 true 用来演「执行体离线 / 目录不可用」，
    // 此时模型卡按平台声明的 modelCatalog 铺选项，写口回一条 warning。
    modelCatalogDown: false,
    // state/ 的 ACL 是否已收紧。离线演示默认给「未收紧」，这样告警条在预览里可见
    // （真实场景：Windows 上未以管理员身份运行桥接时就是这个状态）。
    hardenStateDir: false,
    toolLog: [
      { time: timestamp, key: 'qq:group:123456789', tool: 'inbox_snapshot', type: 'call', args: JSON.stringify({ op: 'snapshot', key: 'qq:group:123456789', limit: 20 }) },
      { time: timestamp, key: 'qq:group:123456789', tool: 'inbox_snapshot', type: 'result', ok: true },
    ],
    feedback: [{ time: timestamp, level: 'info', message: '这是离线演示反馈。' }],
  };
}

/** Bind only to loopback. Mutations affect this server's disposable in-memory state. */
// 离线演示用的 DSH 模型目录（假数据）：两个 DeepSeek 自家模型 + 一个虚构的第三方提供方（含无档位模型）。
const FIXTURE_EFFORTS = [
  { id: 'off', name: 'Off', description: '关闭思考' },
  { id: 'low', name: 'Low', description: 'routine' },
  { id: 'high', name: 'High', description: 'default balance' },
  { id: 'max', name: 'Max', description: 'hardest tasks' },
];
const FIXTURE_DSH_PROVIDERS = [
  { id: 'deepseek-official', name: 'DeepSeek', thirdParty: false, models: [
    { id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', description: '', efforts: FIXTURE_EFFORTS, defaultEffort: 'high', priced: true },
    { id: 'deepseek-v4-pro', name: 'DeepSeek-V4-Pro', description: '', efforts: FIXTURE_EFFORTS, defaultEffort: 'high', priced: true },
  ] },
  { id: 'example-cloud', name: 'Example Cloud（演示）', thirdParty: true, models: [
    { id: 'example-chat', name: 'Example Chat', description: '没有思考档位的演示模型', efforts: [], defaultEffort: null, priced: false },
    { id: 'example-reasoner', name: 'Example Reasoner', description: '', efforts: [{ id: 'minimal', name: 'Minimal' }, { id: 'medium', name: 'Medium' }, { id: 'xhigh', name: 'XHigh' }], defaultEffort: 'medium', priced: false },
  ] },
];
// 平台声明面（profiles/agent-platforms/dsh/agent-platform.yml 的 modelCatalog）：
// 档位中文名与价目覆盖都从这里来，与实时目录分开。
const FIXTURE_DSH_DECLARED = {
  models: [
    { id: 'deepseek-flash', label: 'DeepSeek-V4.1-Flash', contextWindow: 1000000, pricing: { cacheHit: 0.02, cacheMiss: 1, cacheWrite: 1, output: 4 } },
    { id: 'deepseek-v4-pro', label: 'DeepSeek-V4-Pro-0813', pricing: { cacheHit: 0.15, cacheMiss: 4.5, cacheWrite: 4.5, output: 13.5 } },
  ],
  pricingPolicy: { version: '2026-11-04', currency: 'CNY', symbol: '¥', unit: 1000000, peakMultiplier: 2, peakWindows: [[9, 12], [14, 18]], peakWeekdays: [1, 2, 3, 4, 5] },
  efforts: [
    { id: 'off', label: '关闭' }, { id: 'minimal', label: '极低' }, { id: 'low', label: '低' },
    { id: 'medium', label: '中' }, { id: 'high', label: '高' }, { id: 'xhigh', label: '极高' }, { id: 'max', label: '最高' },
  ],
  effortFallback: ['low', 'high', 'max'],
  compact: { approxTokens: 800000 },
};

// ── 定时任务夹具（假数据；发送不会真的发出去） ──────────────────────────────
let fixtureScheduler = null;
function getFixtureScheduler() {
  if (fixtureScheduler) return fixtureScheduler;
  const dir = mkdtempSync(joinPath(tmpdir(), 'qqb-fixture-scheduler-'));
  fixtureScheduler = createScheduler({
    file: joinPath(dir, 'scheduler.json'),
    deliver: async () => ({ status: 'sent', reason: '离线演示，没有真的发送' }),
    validateTarget: (k) => (parseKey(k) ? null : `发送对象「${k}」格式不对`),
    ownerKey: () => 'qq:private:100001',
    holidays: CN_HOLIDAYS,
  });
  fixtureScheduler.createTask({ name: '早安', kind: 'text', text: '早上好', schedule: { type: 'daily', times: ['06:00'] }, targets: ['qq:private:100001'] }, { source: 'console' });
  fixtureScheduler.createTask({ name: '随机陪聊', kind: 'ai', instruction: '随便跟我聊一句，或者发个可爱的表情包', schedule: { type: 'dailyRandom', count: 3, window: ['09:00', '22:00'], minGapMin: 60 }, targets: ['qq:private:100001'] }, { source: 'owner-chat-ai' });
  const t3 = fixtureScheduler.createTask({ name: '周报提醒', kind: 'ai', instruction: '提醒大家交周报，语气轻松一点', schedule: { type: 'workdays', times: ['18:00'] }, targets: ['qq:group:123456789', 'qq:group:100003'], maxRuns: 8 }, { source: 'console' });
  fixtureScheduler.setEnabled(t3.id, false, { source: 'console' });
  return fixtureScheduler;
}
// ── 定时静默夹具（真实模块 + 临时文件；演示数据：工作日下午高峰 + 周末深夜） ──────────────
let fixtureSilence = null;
function getFixtureSilence() {
  if (fixtureSilence) return fixtureSilence;
  const dir = mkdtempSync(joinPath(tmpdir(), 'qqb-fixture-silence-'));
  fixtureSilence = createSilenceSchedule({ file: joinPath(dir, 'silence.json'), holidays: CN_HOLIDAYS });
  fixtureSilence.update({
    enabled: true, timezone: 'Asia/Shanghai',
    ranges: [
      { name: '上午高峰', start: '09:00', end: '12:00', days: 'workdays', skipHolidays: true },
      { name: '下午高峰', start: '14:00', end: '18:00', days: 'workdays', skipHolidays: true },
      { name: '深夜', enabled: false, start: '01:00', end: '08:00', days: 'custom', weekdays: [6, 7] },
    ],
  });
  return fixtureSilence;
}
async function handleFixtureSilence(req, method, json, requests, state) {
  const sil = getFixtureSilence();
  if (method === 'POST') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push({ method, path: '/api/silence', body });
    try { sil.update(body); } catch (error) { return json({ ok: false, error: error?.message ?? String(error) }, 400); }
  }
  return json({ ok: true, ...sil.status(), manual: state.roleMode === 'silent', peakPreset: peakPresetRanges(DSH_PRICE_TABLE), writable: true });
}

async function handleFixtureScheduler(req, method, path, json, requests) {
  const sch = getFixtureScheduler();
  const sub = path.slice('/api/scheduler'.length);
  let body = {};
  if (method !== 'GET') {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    requests.push({ method, path, body });
  }
  try {
    if (method === 'GET' && (sub === '' || sub === '/')) {
      return json({ ok: true, ...sch.snapshot(), writable: true, mode: 'reserved2', targets: [
        { key: 'qq:private:100001', label: '管理员私聊', kind: 'owner' },
        { key: 'qq:group:123456789', label: '群 123456789', kind: 'group' },
        { key: 'qq:group:100003', label: '群 100003', kind: 'group' },
      ] });
    }
    if (method === 'POST' && sub === '/settings') return json({ ok: true, settings: sch.updateSettings(body, { source: 'console' }) });
    if (method === 'POST' && sub === '/preview') return json({ ok: true, ...sch.preview(body, 5) });
    if (method === 'POST' && sub === '/tasks') return json({ ok: true, task: sch.createTask(body, { source: 'console' }) });
    const m = /^\/tasks\/(\d+)(\/run|\/enable|\/disable)?$/.exec(sub);
    if (m) {
      const id = Number(m[1]);
      if (method === 'PATCH' && !m[2]) return json({ ok: true, task: sch.updateTask(id, body, { source: 'console' }) });
      if (method === 'DELETE' && !m[2]) return json({ ok: true, task: sch.deleteTask(id, { source: 'console' }) });
      if (method === 'POST' && m[2] === '/run') return json({ ok: true, ...(await sch.runNow(id, { source: 'console' })) });
      if (method === 'POST') return json({ ok: true, task: sch.setEnabled(id, m[2] === '/enable', { source: 'console' }) });
    }
    return json({ ok: false, error: '不存在的定时任务接口' }, 404);
  } catch (error) {
    return json({ ok: false, error: error?.message ?? String(error) }, 400);
  }
}

export async function startConsoleFixture({ port = 0, original = false, htmlPath, logWrites = false } = {}) {
  const file = htmlPath || resolve(projectRoot, original ? 'scripts/fixtures/console.before.html' : 'public/console/index.html');
  await readFile(file); // Fail early rather than displaying a broken preview.
  // 拆分后控制台的样式/脚本是独立文件：预览也要按真实路径提供，否则页面只剩空壳。
  const assets = new Map();
  if (!htmlPath && !original) {
    const dir = resolve(projectRoot, 'public/console');
    for (const name of ['tokens.css', 'base.css', 'layout.css', 'grid.css', 'utilities.css']) {
      assets.set(`/console/css/${name}`, { body: await readFile(resolve(dir, 'css', name)), type: 'text/css; charset=utf-8' });
    }
    // js/ 下的模块逐个提供：入口 app.js 会 import ./api.js、./router.js、./components/*.js 等，
    // 所以这里要递归（components/ 子目录也是真实请求路径的一部分，漏了就整页起不来）。
    const jsRoot = resolve(dir, 'js');
    const walkJs = async (abs, rel = '') => {
      for (const entry of await readdir(abs, { withFileTypes: true })) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walkJs(resolve(abs, entry.name), relPath); continue; }
        if (!entry.name.endsWith('.js')) continue;
        assets.set(`/console/js/${relPath}`, { body: await readFile(resolve(abs, entry.name)), type: 'text/javascript; charset=utf-8' });
      }
    };
    await walkJs(jsRoot);
    // components/ 下的组件把 js 与 css 放在同一目录（docs/CONSOLE_UI.md）：两类都要按真实路径提供。
    const componentRoot = resolve(dir, 'components');
    const walkComponents = async (abs, rel = '') => {
      for (const entry of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walkComponents(resolve(abs, entry.name), relPath); continue; }
        const type = entry.name.endsWith('.js') ? 'text/javascript; charset=utf-8'
          : entry.name.endsWith('.css') ? 'text/css; charset=utf-8'
            : entry.name.endsWith('.html') ? 'text/html; charset=utf-8' : null;
        if (!type) continue;
        assets.set(`/console/components/${relPath}`, { body: await readFile(resolve(abs, entry.name)), type });
      }
    };
    await walkComponents(componentRoot);
    // 图片与字体（favicon.svg、以后的自托管字体）：按真实路径提供，缺了会 404 打断资源断言。
    const binaryTypes = { svg: 'image/svg+xml', png: 'image/png', ico: 'image/x-icon', woff2: 'font/woff2', woff: 'font/woff' };
    const walkBinary = async (abs, urlBase, rel = '') => {
      for (const entry of await readdir(abs, { withFileTypes: true }).catch(() => [])) {
        const relPath = rel ? `${rel}/${entry.name}` : entry.name;
        if (entry.isDirectory()) { await walkBinary(resolve(abs, entry.name), urlBase, relPath); continue; }
        const type = binaryTypes[entry.name.split('.').pop()?.toLowerCase()];
        if (!type) continue;
        assets.set(`${urlBase}/${relPath}`, { body: await readFile(resolve(abs, entry.name)), type });
      }
    };
    await walkBinary(resolve(dir, 'img'), '/console/img');
    await walkBinary(resolve(dir, 'fonts'), '/console/fonts');
    // 自托管 vendor（CodeMirror）：运行时也走 /console/vendor/。
    for (const entry of await readdir(resolve(dir, 'vendor'), { withFileTypes: true }).catch(() => [])) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      assets.set(`/console/vendor/${entry.name}`, {
        body: await readFile(resolve(dir, 'vendor', entry.name)),
        type: 'text/javascript; charset=utf-8',
      });
    }
    // 页面片段：pages/<id>/{page.html,page.css,page.js} 按浏览器真实请求路径提供。
    for (const id of await readdir(resolve(dir, 'pages')).catch(() => [])) {
      const pageDir = resolve(dir, 'pages', id);
      for (const name of await readdir(pageDir).catch(() => [])) {
        const type = name.endsWith('.html') ? 'text/html; charset=utf-8'
          : name.endsWith('.css') ? 'text/css; charset=utf-8'
            : name.endsWith('.js') ? 'text/javascript; charset=utf-8' : null;
        if (!type) continue;
        assets.set(`/console/pages/${id}/${name}`, { body: await readFile(resolve(pageDir, name)), type });
      }
    }
  }
  const state = makeFixtureState();
  const requests = [];
  const unknownRequests = [];
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    const path = url.pathname;
    const method = req.method || 'GET';
    const json = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    try {
      if (method === 'GET' && ['/', '/console', '/console/'].includes(path)) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store',
          'content-security-policy': "connect-src 'self'; img-src 'self' data:; font-src 'self'; object-src 'none'" });
        res.end(await readFile(file));
        return;
      }
      if (method === 'GET' && assets.has(path)) {
        const asset = assets.get(path);
        res.writeHead(200, { 'content-type': asset.type, 'cache-control': 'no-store' });
        res.end(asset.body);
        return;
      }
      if (path === '/favicon.ico') { res.writeHead(204); res.end(); return; }
      if (method === 'GET' && path === '/__fixture/requests') return json({ requests, unknownRequests });
      if (method === 'GET' && path === '/__fixture/info') return json({ offline: true, htmlPath: file });
      if (method === 'POST' && path === '/__fixture/model-catalog') {
        // 测试专用开关：模拟「实时目录读不到」（执行体离线 / 平台没声明 models 能力位）。
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const control = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        state.modelCatalogDown = control.down !== false;
        return json({ ok: true, down: state.modelCatalogDown });
      }
      if (method === 'POST' && path === '/__fixture/pricing') {
        // 测试专用开关：把默认模型换成未定价的模型，模拟「找不到与默认模型匹配的价目表」。
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const control = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        state.pricingDefaultModel = String(control.defaultModel || '').trim() || PRICING_DEFAULT_MODEL;
        return json({ ok: true, defaultModel: state.pricingDefaultModel });
      }
      if (!path.startsWith('/api/')) return json({ ok: false, error: 'Offline fixture route not found' }, 404);
      // 定时任务：直接用真实的调度引擎（临时数据文件 + 假发送），预览里看到的规则计算与真实一致
      if (path === '/api/scheduler' || path.startsWith('/api/scheduler/')) return handleFixtureScheduler(req, method, path, json, requests);
      if (path === '/api/silence') return handleFixtureSilence(req, method, json, requests, state);

      let body = {};
      if (method !== 'GET') {
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        requests.push({ method, path, body });
        if (logWrites) console.log(`[mock write] ${method} ${path} ${JSON.stringify(body)}`);
      }
      const demoPlugin = {
        id: 'demo-plugin', name: '演示插件', version: '0.1.0', status: 'active',
        description: '离线预览用的假插件，不加载任何代码。',
        permissions: ['state'], hooks: [], commands: [], blocks: [], personas: [], taskTypes: [],
        source: { dir: 'plugins/demo-plugin', main: 'index.mjs' },
        counters: { hookCalls: 1, hookErrors: 0, reloads: 0 },
        updatedAt: '2026-11-09T04:00:00.000Z',
        config: { enabled: true, baseUrl: 'http://127.0.0.1:3110', timeoutMs: 1200 },
        configSchema: {
          type: 'object',
          properties: {
            baseUrl: { type: 'string', title: '服务地址', default: 'http://127.0.0.1:3110' },
            timeoutMs: { type: 'integer', title: '超时', default: 1200, minimum: 50, maximum: 10000 },
          },
          additionalProperties: false,
        },
        audit: [{ ts: '2026-11-09T04:00:01.000Z', event: 'config', plugin: 'demo-plugin' }],
      };
      const pluginMatch = path.match(/^\/api\/plugins\/([a-z][a-z0-9-]+)(?:\/(config|test|enable|disable|reload))?$/);
      if (pluginMatch) {
        const [, pluginId, suffix] = pluginMatch;
        if (pluginId !== 'demo-plugin') return json({ ok: false, error: '插件不存在' }, 404);
        if (method === 'GET' && !suffix) return json({ ok: true, plugin: demoPlugin });
        if (method === 'PATCH' && suffix === 'config') return json({ ok: true, config: body?.config ?? {}, reloaded: true });
        if (method === 'POST' && suffix === 'test') return json({ ok: true, valid: true, config: body?.config ?? {} });
        // 启停与重载回同一张摘要；状态跟着 action 变，页头按钮才看得出变化。
        if (method === 'POST' && ['enable', 'disable', 'reload'].includes(suffix)) {
          return json({ ok: true, plugin: { ...demoPlugin, status: suffix === 'disable' ? 'disabled' : 'active' } });
        }
        if (method === 'DELETE' && !suffix) return json({ ok: true, id: pluginId });
      }
      // 外部 MCP 的连接测试：弹窗里的草稿（/test）与已存条目的测试（/<id>/test）同一形状。
      if (method === 'POST' && /^\/api\/extensions\/mcp\/(?:[a-z0-9-]+\/)?test$/.test(path)) {
        return json({ ok: true, tools: [{ name: 'demo_tool', description: '外部测试工具' }] });
      }
      const skillPatch = path.match(/^\/api\/extensions\/skills\/([a-z0-9][a-z0-9._-]{0,63})$/);
      if (method === 'PATCH' && skillPatch) {
        const id = skillPatch[1];
        if (typeof body?.active === 'boolean') state.skillActive[id] = body.active;
        requests.push({ method, path, body });
        return json({ ok: true, skill: { id, active: state.skillActive[id] !== false } });
      }
      if (method === 'PATCH' && /^\/api\/extensions\/mcp\/[^/]+$/.test(path)) {
        const id = decodeURIComponent(path.split('/').pop());
        if (typeof body?.enabled === 'boolean') state.mcpEnabled[id] = body.enabled;
        requests.push({ method, path, body });
        return json({ ok: true, id, enabled: state.mcpEnabled[id] !== false });
      }
      if (method === 'DELETE' && path.startsWith('/api/extensions/mcp/')) {
        return json({ ok: true, id: decodeURIComponent(path.split('/').pop()) });
      }
      // 平台行为：`platform.yml` 的 behavior 段 + 同级 style.md，行为面板只认这一组接口。
      // 值一律扁平（`nudgeChance` 这种名字），嵌套形状只在 src/session/behavior.mjs 里出现。
      const platformBehaviorMatch = path.match(/^\/api\/platforms\/([^/]+)\/behavior(?:\/(restore))?$/);
      if (platformBehaviorMatch) {
        const platformId = decodeURIComponent(platformBehaviorMatch[1]);
        const restore = platformBehaviorMatch[2] === 'restore';
        const entry = state.platformBehaviors?.[platformId];
        if (!entry) return json({ ok: false, error: `没有这个平台：${platformId}` }, 404);
        const behaviorView = (problems = []) => {
          // 触发面存在 scheduling 段：行为面板把它和话术挂在同一张表单上。
          const scheduling = state.platformScheduling?.[platformId];
          const gates = { capabilities: ['quote', 'sticker', 'at', 'forward', 'send'], events: ['poke', 'memberJoin'] };
          // 夹具没有平台自定义字段（真档案里由 platform.yml 的 behaviorFields 声明）。
          const fields = [];
          return json({
            ok: true,
            values: behaviorToFlat(entry.behavior, { fields }),
            prompt: String(entry.behavior.prompt ?? ''),
            factory: String(entry.factoryPrompt ?? entry.behavior.prompt ?? ''),
            spec: behaviorFieldSpecs({ fields, gates }),
            trigger: scheduling ? {
              preset: scheduling.preset,
              values: behaviorSchedulingValues(scheduling.config, gates),
              spec: behaviorSchedulingSpecs(scheduling.config, { preset: scheduling.preset, ...gates }),
            } : undefined,
            problems,
          });
        };
        if (restore && method === 'POST') {
          entry.behavior = { ...entry.behavior, prompt: entry.factoryPrompt };
          requests.push({ method, path, body });
          return behaviorView();
        }
        if (method === 'GET' && !restore) return behaviorView();
        if (method === 'PUT' && !restore) {
          let patch;
          try {
            patch = behaviorPatchFromFlat(body?.values ?? {});
          } catch (error) {
            return json({ ok: false, error: error?.message ?? '行为值无效' }, 400);
          }
          const { prompt } = entry.behavior;
          try {
            entry.behavior = { ...applyBehaviorPatch(entry.behavior, patch), prompt };
          } catch (error) {
            // 与后端一致：合并后的整体校验失败也算 400，不是夹具故障。
            return json({ ok: false, error: error?.message ?? '行为值无效' }, 400);
          }
          if (typeof body?.prompt === 'string') entry.behavior.prompt = body.prompt;
          // 触发面与引用开关落在 scheduling 段：同一张表单交回来的另一包值。
          if (body?.scheduling && typeof body.scheduling === 'object') {
            const scheduling = state.platformScheduling?.[platformId];
            if (scheduling) {
              const schedulingPatch = schedulingPatchFromFlat(body.scheduling);
              const { config } = resolveSchedulingConfig(
                { preset: scheduling.preset, ...schedulingPatch },
                { preset: scheduling.preset, source: `夹具平台「${platformId}」的 scheduling` },
              );
              scheduling.config = config;
            }
          }
          requests.push({ method, path, body });
          return behaviorView();
        }
        return json({ ok: false, error: '不支持的方法' }, 405);
      }
      if (path === '/api/config/runtime') {
        if (method === 'GET') {
          return json({
            ok: true,
            // 默认行为不在这个端点上：它是用户平台的条目级键。
            runtime: { defaultAgent: state.defaultAgent, defaultUser: state.defaultUser },
            // 运行期恒为 dsh / qq：切换默认只落盘，本进程不换装配。
            runningAgent: 'dsh',
            runningUser: 'qq',
          });
        }
        // 默认执行体 / 默认用户实例：设置即落盘，重启后装配（与真实桥接同一语义：
        // 选中的就是本进程在跑的那个时不要求重启）。
        if (body?.defaultUser !== undefined) {
          const wanted = String(body.defaultUser);
          state.defaultUser = wanted;
          return json({ ok: true, requiresRestart: wanted !== 'qq', runtime: { defaultUser: wanted }, runningUser: 'qq' });
        }
        if (body?.defaultAgent !== undefined) {
          state.defaultAgent = String(body.defaultAgent);
          return json({ ok: true, requiresRestart: true, runtime: { defaultAgent: state.defaultAgent }, runningAgent: 'dsh' });
        }
        return json({ ok: false, error: '没有可改的项（defaultAgent / defaultUser）' }, 400);
      }
      // 平台写口与探活（两侧同一条路径文法）。保存改 state 里的那一份（下一次拉注册表就能
      // 读回来），探活结论记在 state.agentProbes —— 控制台要验的是「按钮发对了请求、结论画出来了」。
      const platformWrite = path.match(/^\/api\/platforms\/registry\/(user|agent)\/([a-z][a-z0-9-]{0,15})\/(config|probe)$/);
      if (platformWrite && (method === 'PATCH' || method === 'POST')) {
        const [, side, platformId, action] = platformWrite;
        const patch = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
        if (side === 'agent') {
          if (!state.agentConfigs[platformId]) return json({ ok: false, error: `没有这个 Agent 平台：${platformId}` }, 404);
          if (action === 'config' && method === 'PATCH') {
            state.agentConfigs[platformId] = { ...state.agentConfigs[platformId], ...patch };
            const endpointKeys = ['baseUrl', 'authToken', 'authTokenExplicit', 'authHeader', 'authPrefix', 'allowRemote'];
            // 与真实现同一条：目录读不到时模型照存，但多回一条 warning（卡片状态位要回显它）。
            const warnings = state.modelCatalogDown && ['provider', 'model', 'reasoningEffort'].some((key) => key in patch)
              ? ['模型未校验：目录不可用']
              : [];
            return json({
              ok: true,
              requiresRestart: Object.keys(patch).some((key) => endpointKeys.includes(key)),
              ...(warnings.length ? { warnings } : {}),
            });
          }
          if (action === 'probe' && method === 'POST') {
            state.agentProbes[platformId] = { ok: true, error: '', url: `http://127.0.0.1:3080/${platformId}`, at: timestamp };
            return json({ ok: true, probe: state.agentProbes[platformId] });
          }
          return json({ ok: false, error: '不支持的方法' }, 405);
        }
        if (!(platformId in state.userEnabled)) return json({ ok: false, error: `没有这个用户实例：${platformId}` }, 404);
        // 用户实例没有主动探活：入站通不通由装配过程记录，只有连接本身知道。
        if (action === 'probe') return json({ ok: false, error: '用户实例没有主动探活：入站结论见注册表的 inboundState' }, 400);
        if (method !== 'PATCH') return json({ ok: false, error: '不支持的方法' }, 405);
        const { enabled, ...fields } = patch;
        state.userConfigs[platformId] = { ...(state.userConfigs[platformId] ?? {}), ...fields };
        // 条目级默认行为已随行为档案层删除：行为在平台 behavior 段里改，不再挂在条目上。
        if (enabled !== undefined) {
          const next = enabled !== false;
          const changed = state.userEnabled[platformId] !== next;
          state.userEnabled[platformId] = next;
          // 条目开关只在真的翻了面时改变装配：改完重启才生效，勾着不改不该把在跑的连接写成“已断开”。
          if (changed) {
            state.userInbound[platformId] = next
              ? { state: 'closed', detail: '已启用，重启桥接后重新连接', at: timestamp }
              : { state: 'disabled', detail: '配置里停用了这条实例', at: timestamp };
          }
        }
        const transportKeys = ['wsUrl', 'httpUrl', 'accessToken', 'followDiscoveredEndpoint', 'viaPlatform', 'silenceWarnMs', 'launcherPath', 'homeDir'];
        const restart = enabled !== undefined || Object.keys(patch).some((key) => transportKeys.includes(key));
        return json({ ok: true, requiresRestart: restart });
      }
      // 平台调度：`platform.yml` 的 scheduling 段。与后端同一套 config.mjs 做校验与扁平化，
      // 页面看到的 spec / values / effectivePreset 都是真函数算出来的。
      const platformSchedulingMatch = path.match(/^\/api\/platforms\/([^/]+)\/scheduling$/);
      if (platformSchedulingMatch) {
        const platformId = decodeURIComponent(platformSchedulingMatch[1]);
        const entry = state.platformScheduling?.[platformId];
        if (!entry) return json({ ok: false, error: `没有这个平台：${platformId}` }, 404);
        const schedulingView = (problems = []) => json({
          ok: true,
          preset: entry.preset,
          effectivePreset: presetOfScheduling(entry.config),
          presets: SCHEDULING_PRESET_CHOICES,
          values: schedulingToFlat(entry.config),
          spec: schedulingFieldSpecs(entry.config, { preset: entry.preset }),
          capabilities: {},
          problems,
        });
        if (method === 'GET') {
          const preview = url.searchParams.get('preset');
          if (preview && !SCHEDULING_PRESET_VALUES[preview]) {
            return json({ ok: false, error: `preset 只能是 ${Object.keys(SCHEDULING_PRESET_VALUES).join(' / ')}` }, 400);
          }
          if (preview) {
            const previewConfig = structuredClone(SCHEDULING_PRESET_VALUES[preview]);
            return json({
              ok: true,
              preset: preview,
              effectivePreset: presetOfScheduling(previewConfig),
              presets: SCHEDULING_PRESET_CHOICES,
              values: schedulingToFlat(previewConfig),
              spec: schedulingFieldSpecs(previewConfig, { preset: preview }),
              capabilities: {},
              problems: [],
            });
          }
          return schedulingView();
        }
        if (method === 'PUT') {
          const preset = body?.preset ?? entry.preset;
          if (!SCHEDULING_PRESET_VALUES[preset]) {
            return json({ ok: false, error: `preset 只能是 ${Object.keys(SCHEDULING_PRESET_VALUES).join(' / ')}` }, 400);
          }
          const values = body?.values ?? {};
          if (typeof values !== 'object' || Array.isArray(values)) {
            return json({ ok: false, error: 'values 必须是对象' }, 400);
          }
          let patch;
          try {
            patch = schedulingPatchFromFlat(values);
          } catch (error) {
            return json({ ok: false, error: error?.message ?? '调度值无效' }, 400);
          }
          try {
            entry.config = resolveSchedulingConfig({ preset, ...patch }, { preset, source: `${platformId}/platform.yml` }).config;
          } catch (error) {
            return json({ ok: false, error: error?.message ?? '调度值无效' }, 400);
          }
          entry.preset = preset;
          requests.push({ method, path, body });
          return schedulingView();
        }
        return json({ ok: false, error: '不支持的方法' }, 405);
      }
      if (path === '/api/config/message-inject') {
        // 注入条数由「扩展功能 → 消息注入」卡片维护；离线预览只回显内存里的那份。
        if (method === 'GET') return json({ ok: true, inject: state.inject });
        state.inject = { ...state.inject, ...body };
        requests.push({ method, path, body });
        return json({ ok: true, inject: state.inject });
      }
      if (path === '/api/config/media') {
        // 媒体处理的策略与预算由「扩展功能 → 媒体处理」卡片维护；离线预览只回显内存里的那份。
        if (method === 'GET') {
          return json({
            ok: true,
            media: state.media,
            components: state.mediaComponents,
            strategies: { image: ['auto', 'direct', 'path', 'hint'], video: ['auto', 'path', 'hint'], file: ['auto', 'path', 'hint'] },
            storage: state.mediaStorage,
          });
        }
        state.media = body?.media ?? state.media;
        requests.push({ method, path, body });
        return json({ ok: true, media: state.media });
      }
      if (path === '/api/media/clear') {
        const removed = state.mediaStorage.count;
        state.mediaStorage = { count: 0, bytes: 0, byKind: {} };
        requests.push({ method, path, body });
        return json({ ok: true, removed });
      }
      if (path === '/api/config/permission') {
        // 条目目录由执行体给，桥接只透传条目名与显示名。
        const options = PERMISSION_ORDER.map((id) => ({ value: id, name: PERMISSION_LABELS[id] }));
        if (method === 'GET') {
          return json({ ok: true, permission: state.permission, options, labels: PERMISSION_LABELS, catalogDefault: CATALOG_DEFAULT_PERMISSION });
        }
        // 全局权限档案：默认条目与紧急关闭条目，空串表示未配置（跟随执行体默认 / 按默认条目）。
        state.permission = {
          default: PERMISSION_ORDER.includes(body?.default) ? body.default : '',
          panic: PERMISSION_ORDER.includes(body?.panic) ? body.panic : '',
        };
        return json({ ok: true, permission: state.permission, options, labels: PERMISSION_LABELS, catalogDefault: CATALOG_DEFAULT_PERMISSION });
      }
      if (method === 'POST' && /\/reset$/.test(path)) return json({ ok: true, requiresRestart: true });
      if (method === 'GET') {
        const profileMatch = path.match(/^\/api\/sessions\/([^/]+)\/profile$/);
        if (profileMatch) {
          const key = decodeURIComponent(profileMatch[1]);
          const presetMode = fixturePresetMode(state, key);
          // 会话值 → 平台配置 → null：与桥接同一个口径，缺任一项就是「未设置」。
          const platformModel = state.agentConfigs.dsh ?? {};
          const effectiveModel = platformModel.provider && platformModel.model
            ? { provider: platformModel.provider, model: platformModel.model, reasoning: platformModel.reasoningEffort || '' }
            : null;
          return json({
            ok: true,
            key,
            displayName: state.displayNames?.[key] ?? '',
            sessionId: state.sessions.find((item) => item.key === key)?.sessionId ?? null,
            health: { key, status: 'online', checkedAt: timestamp, error: '' },
            access: fixtureAccessSummary(state, key),
            // 预设轴：injected = 挂桥接预设，agent-default = 直通（跑执行体自带的预设）。
            agentPreset: {
              mode: presetMode,
              value: presetMode === 'injected' ? 'bridge' : 'agent-default',
              options: AGENT_PRESET_OPTIONS.map((item) => ({ ...item })),
              catalogDefault: 'injected',
            },
            persona: { mode: 'inherit' },
            prompt: { maxChars: 2000, text: '', updatedAt: 0 },
            triggerEvents: { atMention: true, quote: true, nameMention: true, question: true, poke: true, keywords: ['机器人', '小助手'], backlog: true, silenceEnded: true },
            permission: fixturePermissionState(state, key),
            // 会话跑在哪个目录：钉住的工作区 + 真正生效的那一条。
            workspace: fixtureWorkspaceOf(state, key),
            model: null,
            effectiveModel,
          });
        }
        const sessionAgentMatch = path.match(/^\/api\/sessions\/([^/]+)\/agent$/);
        if (sessionAgentMatch) return json(fixtureSessionAgent(state, decodeURIComponent(sessionAgentMatch[1])));
        // 模型目录读口：`declared` 随注册表带回，这里只补实时目录整理出的 `view`。
        // 与真实桥接同一条语义：读不到也是结论（一律 200，靠 error / unsupported 说明）。
        const agentModelsMatch = path.match(/^\/api\/platforms\/registry\/agent\/([a-z][a-z0-9-]{0,15})\/models$/);
        if (agentModelsMatch) {
          const platformId = agentModelsMatch[1];
          if (!state.agentConfigs[platformId]) return json({ ok: false, error: `没有这个 Agent 平台：${platformId}` }, 404);
          if (platformId !== 'dsh') {
            return json({ ok: true, agent: platformId, declared: null, live: null, view: null, error: `${platformId} 没有声明 models 能力位`, unsupported: true });
          }
          if (state.modelCatalogDown) {
            // 与真桥接同一条语义：读不到也是结论，一律 200，`declared` 照常可用。
            return json({
              ok: true,
              agent: platformId,
              declared: FIXTURE_DSH_DECLARED,
              live: null,
              view: null,
              error: '连不上 DSH（演示）',
              unsupported: false,
            });
          }
          return json({
            ok: true,
            agent: platformId,
            declared: FIXTURE_DSH_DECLARED,
            live: { groups: FIXTURE_DSH_PROVIDERS, failures: [] },
            view: { providers: FIXTURE_DSH_PROVIDERS, failures: [] },
            error: '',
            unsupported: false,
          });
        }
        switch (path) {
          case '/api/roles/limit':
            return json({
              ok: true,
              limits: { injectMaxChars: state.roleInjectMax },
              persona: { saveApply: state.roleSaveApply ?? 'nextWake' },
            });
          case '/api/status': {
            const allowed = state.access.passive.entries;
            const ids = (kind) => allowed.filter((key) => key.includes(`:${kind}:`)).map((key) => key.split(':').pop());
            return json({ ok: true, agent: { id: 'dsh', label: 'DeepSeek Harness', mode: 'http', ready: true }, platform: 'qq', snowluma: { connected: true, good: true, lastPacketAgoMs: 12000 }, mode: state.mode, role: state.role, roleMode: state.roleMode, owner: state.whitelist.owner, allowGroups: ids('group'), allowPrivate: ids('private'), activity: '[08:30:00] 演示桥接已连接\n[08:30:12] qq:group:123456789 · 已处理一条消息\n[08:30:20] 二代社交助手正在运行\n以上均为离线模拟数据。' });
          }
          // 动作面只读接口：平台声明、分组与每个 op 的可用性都由注册表算好。
          case '/api/actions':
            return json(actionSnapshot({ platform: 'qq', cfg: {} }));
          // 行为档案层已随统一会话模型删除：没有 /api/config/behaviors 这一组接口了，
          // 平台行为改由 /api/platforms/:id/behavior（见上面的行为面板路由）。
          // C1：平台统一注册表。控制台只读这一个端点回答「接了哪些平台、能不能用」。
          // 两侧都列（user / agent），诊断与汇总与真实桥接同形。C3 起 qq 有 connect()
          // （inbound: true），所以不再有 inbound_unsupported 这条诊断——预览也要照实反映。
          case '/api/platforms/registry': return json(withPromise({
            ok: true,
            // 配置面（`configured`）由 state.defaultAgent 派生，运行期（`active`）恒为 dsh：
            // 切换默认执行体之后重拉快照，就能同时看到「待重启」与那条诊断。
            active: { user: 'qq', agent: 'dsh' },
            platforms: [
              {
                side: 'user',
                id: 'qq',
                label: 'QQ',
                note: '',
                source: 'builtin',
                owner: null,
                active: true,
                configured: state.defaultUser === 'qq',
                capabilities: ['group', 'direct', 'mention', 'reply', 'recall', 'poke', 'image', 'voice', 'sticker', 'file', 'forward', 'member-list', 'member-info'],
                conversationTypes: ['group', 'private'],
                limits: { chunkChars: 4000, markdown: false },
                inbound: true,
                enabled: state.userEnabled.qq,
                // 条目级默认行为已随行为档案层删除：行为只看平台 behavior 段 + 会话覆盖。
                // 这条实例此刻的入站结论（open / closed / error / disabled / send-only / unregistered）。
                inboundState: state.userInbound.qq ?? null,
                // 插件 transport 优先、其次适配器：qq 只有内置适配器。
                outbound: { via: 'adapter', owner: null },
                // 配置面照抄 profiles/platforms/qq/platform.yml 的 configSchema：
                // 「平台 › 配置」那一栏要能真占出一张表，而不是永远空着。
                configSchema: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    account: { type: 'string', title: '账号名', description: '同一平台多账号时的名字；留空表示默认账号（会话 key 里不写 @账号）。' },
                    httpUrl: { type: 'string', title: 'OneBot HTTP 地址', description: '发送消息走这里。指向 WebSocket 端口会得到 HTTP 426。' },
                    wsUrl: { type: 'string', title: 'OneBot WebSocket 地址', description: '入站与主动拉取走这里；与 httpUrl 是同一后端的两个端口。' },
                    accessToken: { type: 'string', format: 'textarea', title: '访问令牌', description: 'QQ 后端里配置的 token；后端没开鉴权时留空。' },
                    followDiscoveredEndpoint: { type: 'boolean', title: '跟随发现的端点', description: '后端换了端口（如 SnowLuma 重启）时自动改用探测到的地址。' },
                    viaPlatform: { type: 'boolean', title: '经接口平台转发', description: '出站先交给 interface-platform，再由它转给 QQ 后端。' },
                    silenceWarnMs: { type: 'number', title: '静默告警阈值（毫秒）', description: '这么久没收到任何事件就打一条告警；0 表示不告警。' },
                  },
                },
                // 配置 v2 把「怎么连上」放在 transport、其余放 options，注册表拍平后交给控制台。
                // 写口（PATCH .../user/qq/config）存的就是 state 里这一份：改完再拉快照能读回来。
                config: { ...state.userConfigs.qq },
                assets: {
                  prompt: { active: true, hasDefault: true },
                  // 能力位与默认关闭项照抄 platform.yml 的 actions 段，页面只读这两份声明。
                  actions: {
                    supports: FIXTURE_PLATFORM_ACTIONS.supports,
                    defaultOff: [...FIXTURE_PLATFORM_ACTIONS.defaultOff],
                    reactions: FIXTURE_PLATFORM_ACTIONS.reactions,
                  },
                },
                // 运行事实：真实快照里由 bridge 数完传进来（见 src/bridge.js 的 platformActivity）。
                facts: { sessions: 3, activeSessions: 2, lastActivityAt: Date.now() - 12 * 60 * 1000 },
              },
              {
                // 第二条用户实例：插件注册的平台，没有配置目录也没有 configSchema。
                // 条目被停用 —— 用来验「已停用」徽标、入站 disabled 与「设为默认实例」。
                side: 'user',
                id: 'wx',
                label: '微信',
                note: '',
                source: 'plugin',
                owner: 'wx-adapter',
                active: false,
                configured: state.defaultUser === 'wx',
                enabled: state.userEnabled.wx,
                // 条目级默认行为已随行为档案层删除。
                capabilities: ['group', 'direct', 'reply'],
                conversationTypes: ['group', 'private'],
                limits: { chunkChars: 2000, markdown: false },
                inbound: true,
                inboundState: state.userInbound.wx ?? null,
                // 插件注册的平台出站走它自己的 transport，不是内置适配器。
                outbound: { via: 'transport', owner: 'wx-adapter' },
                configSchema: null,
                config: {},
                assets: { prompt: { active: false, hasDefault: false }, actions: null },
                facts: { sessions: 0, activeSessions: 0, lastActivityAt: null },
              },
              {
                side: 'agent',
                id: 'dsh',
                label: 'DeepSeek Harness',
                note: '',
                source: 'builtin',
                owner: null,
                active: true,
                configured: state.defaultAgent === 'dsh',
                capabilities: ['session', 'rename', 'permission', 'models', 'settings', 'workspace', 'events', 'compact'],
                conversationTypes: [],
                limits: {},
                inbound: false,
                // 配置面照抄 profiles/agent-platforms/dsh/agent-platform.yml。
                configSchema: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    baseUrl: { type: 'string', title: 'DSH 地址', description: '留空时自动发现（命令行版 3080 / 桌面版与 0.2.1 均为随机端口）。' },
                    authToken: { type: 'string', format: 'textarea', title: '鉴权令牌', description: '一般由桥接从 ~/.dsh/.credentials.yaml 自取。' },
                    authTokenExplicit: { type: 'boolean', title: '使用显式令牌', description: '为 true 时只用 authToken，不再自动读取凭据文件。' },
                    authHeader: { type: 'string', title: '鉴权头名称', description: '默认 Authorization；换成反代自己的头名时改这里。' },
                    authPrefix: { type: 'string', title: '鉴权前缀', description: '令牌前面的修饰词，默认 Bearer。' },
                    allowRemote: { type: 'boolean', title: '允许远程连接', description: '默认只连本机；打开后 baseUrl 可以指向另一台机器。' },
                  },
                },
                // 声明面（agent-platform.yml 的 modelCatalog）：模型、价目、档位与压缩点。
                // 配置页的模型卡先按它画出档位中文名，实时目录回来再补提供方与模型。
                modelCatalog: FIXTURE_DSH_DECLARED,
                // 写口（PATCH .../config）存的就是这一份：控制台改完再拉快照要能读回来。
                config: { ...state.agentConfigs.dsh },
                // 最近一次显式探活（POST .../probe）；null = 本次运行里还没探过。
                probe: state.agentProbes.dsh ?? null,
                assets: {
                  prompt: { active: false, hasDefault: false },
                  // 效果清单与真实注册表同源：dsh 的 tools.yml 里各模块声明的 effects。
                  tools: FIXTURE_AGENT_TOOLS,
                },
                facts: null,
              },
              {
                // 第二个 Agent 平台：没被选中、也没设为默认。用来验「设为默认执行体」与多实例配置。
                side: 'agent',
                id: 'acp',
                label: 'ACP 执行体',
                note: '',
                source: 'builtin',
                owner: null,
                active: false,
                configured: state.defaultAgent === 'acp',
                capabilities: ['session', 'events'],
                conversationTypes: [],
                limits: {},
                inbound: false,
                configSchema: {
                  type: 'object',
                  additionalProperties: true,
                  properties: {
                    command: { type: 'string', title: '启动命令', description: 'stdio 执行体的命令行；留空时按 agent-platform.yml 里的默认值。' },
                    args: { type: 'array', title: '参数', description: '逐项传给启动命令。' },
                    timeoutMs: { type: 'integer', title: '超时（毫秒）', description: '单轮调用的总时长上限。' },
                  },
                },
                // 没有声明 models 能力位的平台也就没有模型目录（声明面与实时都为空）。
                modelCatalog: null,
                config: { ...state.agentConfigs.acp },
                probe: state.agentProbes.acp ?? null,
                assets: {
                  prompt: { active: false, hasDefault: false },
                  tools: [],
                },
              },
            ],
            // 配置面与运行期选的不一致 = 刚改过、还没重启：与真实桥接同一条诊断（两侧各一条）。
            diagnostics: [
              ...(state.defaultAgent === 'dsh' ? [] : [{
                code: 'active_pending_restart',
                side: 'agent',
                platformId: state.defaultAgent,
                level: 'warn',
                message: `配置已把默认平台改为 ${state.defaultAgent}，本进程仍装配 dsh：重启桥接后生效`,
              }]),
              ...(state.defaultUser === 'qq' ? [] : [{
                code: 'active_pending_restart',
                side: 'user',
                platformId: state.defaultUser,
                level: 'warn',
                message: `配置已把默认实例改为 ${state.defaultUser}，本进程仍装配 qq：重启桥接后生效`,
              }]),
            ],
            summary: {
              total: 4,
              user: 2,
              agent: 2,
              errors: 0,
              warnings: (state.defaultAgent === 'dsh' ? 0 : 1) + (state.defaultUser === 'qq' ? 0 : 1),
            },
          }));
          case '/api/presets': return json({ presets: [{ id: 'chat-v2', trust: 'user' }, { id: 'chat', trust: 'user' }] });
          // 以下几个是控制台「扩展」页在页面片段化之后新增的只读接口：预览也要给响应，
          // 否则 Playwright 的「没有未知 API / JS 错误」检查会被 404 打穿（真实桥接里它们都在）。
          case '/api/plugins': return json({
            ok: true,
            enabled: true,
            dir: 'plugins',
            plugins: [demoPlugin],
            persona: { plugin: null },
            coreBlocks: { blocks: [], catalog: [] },
            taskTypes: [],
            settings: { watch: false, filters: { inbound: false }, limits: { hookTimeoutMs: 2000, maxPromptAppendChars: 4000 }, install: { enabled: true } },
          });
          case '/api/prompt-blocks': return json({
            ok: true,
            profiles: ['wake', 'context'],
            slots: ['head', 'identity', 'behavior', 'resources', 'situation', 'action', 'tail'],
            limits: { total: 20000, perBlockDefault: 0, roleInjectMaxChars: 6000 },
            delivery: { platform: state.promptDeliveryPlatform, refreshWakes: 30, refreshHours: 12, behaviorInjection: state.behaviorInjection },
            lastWake: {
              at: Date.parse(timestamp),
              k: 'wake',
              key: 'qq:group:123456789',
              reason: 'atMention',
              sessionId: 'sess-demo',
              total: 4380,
              blocks: [
                { id: 'core-mechanics', owner: 'core', tag: 'mechanics', status: 'injected', mode: 'ref', chars: 88 },
                { id: 'core-style', owner: 'core', tag: 'style', status: 'injected', mode: 'full', chars: 3371 },
              ],
            },
            stats: {
              renders: 12,
              injected: 40,
              skipped: 0,
              budget: {
                windowHours: 24,
                samples: 9,
                avgChars: 1380,
                maxChars: 4380,
                overThreshold: 0,
                // 台账按块聚合：每块出现几次、平均多少字、全文/引用各几次。
                blocks: [
                  { id: 'core-mechanics', owner: 'core', tag: 'mechanics', samples: 9, avgChars: 88, maxChars: 120, full: 2, ref: 7, omit: 0, fullRate: 2 / 9 },
                  { id: 'core-style', owner: 'core', tag: 'style', samples: 9, avgChars: 2041, maxChars: 2100, full: 9, ref: 0, omit: 0, fullRate: 1 },
                ],
              },
            },
            blocks: [
              { id: 'core-role', pluginId: 'core', owner: 'core', label: '当前角色', priority: 100, tag: 'identity', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 220, lastStatus: 'injected' },
              { id: 'core-identity', pluginId: 'core', owner: 'core', label: '你的身份', priority: 110, tag: 'identity', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 180, lastStatus: 'injected' },
              { id: 'core-mechanics', pluginId: 'core', owner: 'core', label: '平台提示词', priority: 145, tag: 'mechanics', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 88, lastStatus: 'injected' },
              { id: 'core-style', pluginId: 'core', owner: 'core', label: '行为提示词', priority: 148, tag: 'style', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 2041, lastStatus: 'injected' },
              { id: 'core-memory', pluginId: 'core', owner: 'core', label: '记忆摘要', priority: 155, tag: 'memory', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: 2400, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 240, lastStatus: 'injected' },
              { id: 'core-stickers', pluginId: 'core', owner: 'core', label: '表情包策略', priority: 170, tag: 'resources', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: false, maxChars: 1200, calls: 8, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 0, lastStatus: 'off' },
              { id: 'core-turn', pluginId: 'core', owner: 'core', label: '本回合怎么收尾', priority: 90, tag: 'actions', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 227, lastStatus: 'injected' },
              { id: 'core-actions', pluginId: 'core', owner: 'core', label: '可用动作', priority: 95, tag: 'actions', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 340, lastStatus: 'injected' },
              { id: 'core-outbox', pluginId: 'core', owner: 'core', label: '怎么说话', priority: 150, tag: 'actions', timing: 'every-wake', reasons: [], profiles: ['wake'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 170, lastStatus: 'injected' },
              { id: 'core-slang', pluginId: 'core', owner: 'core', label: '群聊黑话表', priority: 110, tag: 'memory', timing: 'on-change', reasons: [], profiles: ['context'], enabled: true, maxChars: null, calls: 12, failures: 0, lastError: null, lastRunAt: Date.parse(timestamp), lastChars: 96, lastStatus: 'injected' },
              // 人格卡不经过注册表，由 /api/prompt-blocks 追加成虚拟块：开关与上限都在这里管。
              { id: 'core-persona', pluginId: 'core', owner: 'core', label: '人格卡（人格提示词正文）', priority: 0, tag: 'persona', timing: 'every-wake', reasons: ['persona'], profiles: ['wake'], enabled: state.personaEnabled !== false, maxChars: 6000, calls: 0, lastChars: 0, lastError: null, lastRunAt: null, lastStatus: state.personaEnabled !== false ? 'injected' : 'off', synthetic: true },
            ],
          });
          case '/api/prompt-preview': return json({
            ok: true,
            profile: 'wake',
            reason: 'atMention',
            key: 'qq:group:123456789',
            chars: 812,
            text: '当前角色：演示角色（完整角色卡请调用 qq_get_prompt 查看）\n\n你在 QQ 上。\n\n此刻状态：未读 1 条。',
            blocks: [
              { id: 'core-role', tag: 'identity', status: 'injected', chars: 220, text: '当前角色：演示角色' },
              { id: 'core-identity', tag: 'identity', status: 'injected', chars: 180, text: '你在 QQ 上。' },
            ],
          });
          case '/api/commands': return json({
            ok: true,
            bridge: { builtin: [{ id: 'reset', name: '/reset', aliases: ['/new'], scope: 'all', permission: 'owner', group: '会话', description: '重置会话' }], plugin: [] },
            dsh: [{ name: '/compact', note: '桥接在上下文压缩时调用，由 DSH 执行' }],
          });
          case '/api/extensions/skills': return json({
            ok: true,
            skills: [
              { id: 'demo-skill', name: '内部演示技能', description: '技能库（extensions/skills）里的技能。', path: 'C:/fixture/extensions/skills/demo-skill', source: 'internal', sourceLabel: '内部', editable: true, origin: null, active: state.skillActive['demo-skill'] !== false },
              { id: 'demo-repo', name: '从仓库安装的技能', description: '从仓库装进技能库的技能，来源标签记在 origin 里。', path: 'C:/fixture/extensions/skills/demo-repo', source: 'internal', sourceLabel: '内部', editable: true, origin: { label: 'GitHub vercel-labs/skills@abc1234', host: 'github', owner: 'vercel-labs', repo: 'skills', ref: 'main' }, active: state.skillActive['demo-repo'] !== false },
            ],
            // 来源登记表由后端给：页面不硬编码展示名，新增来源只改 src/skills/index.mjs。
            sources: [{ id: 'internal', label: '内部' }, { id: 'plugin', label: '插件' }],
          });
          case '/api/extensions/skills/demo-skill': return json({
            ok: true,
            entry: { id: 'demo-skill', name: '内部演示技能', description: '内部目录（extensions/skills）里的技能。', path: 'C:/fixture/extensions/skills/demo-skill', dir: 'C:/fixture/extensions/skills/demo-skill', source: 'internal', sourceLabel: '内部', editable: true, active: state.skillActive['demo-skill'] !== false },
            content: '---\nname: 内部演示技能\ndescription: 内部目录里的技能。\n---\n\n离线预览用的正文。\n',
            file: { path: 'C:/fixture/extensions/skills/demo-skill/SKILL.md', size: 512, updatedAt: Date.parse(timestamp) },
          });
          case '/api/platform/prompts': return json({ ok: true, prompts: [fixturePlatformPrompt({ withText: false })] });
        case '/api/platform/prompts/qq': return json({ ok: true, ...fixturePlatformPrompt() });
        case '/api/extensions': return json({
            ok: true,
            version: 2,
            generatedAt: Date.parse(timestamp),
            skills: [{ id: 'demo-skill', name: '内部演示技能', description: '离线预览用的内部技能。', path: 'C:/fixture/extensions/skills/demo-skill' }],
            mcp: [{
              id: 'bridge',
              name: 'bridge',
              file: 'src/mcp/bridge.mjs',
              note: '核心工具：只读联网、媒体工件、扩展 Hub；与平台无关',
              status: 'online',
              toolCount: 8,
              tools: [
                { name: 'web_search', description: '只读联网搜索' },
                { name: 'web_fetch', description: '抓取网页正文' },
                { name: 'media_inspect', description: '查看媒体元数据' },
                { name: 'media_read', description: '读回媒体内容' },
                { name: 'media_save', description: '把媒体保存到会话目录' },
                { name: 'ext_list', description: '列出会话可见的扩展' },
                { name: 'ext_describe', description: '查看扩展的工具与参数' },
                { name: 'ext_call', description: '调用一个已授权的扩展工具' },
              ],
            }, {
              id: 'platform',
              name: 'qq',
              file: 'src/mcp/platform.mjs',
              note: 'qq 的动作工具：一个动作组一个工具',
              status: 'online',
              toolCount: 8,
              tools: [
                { name: 'status', description: '检查当前平台的网关是否在线' },
                { name: 'inbox_snapshot', description: '看本回合的消息快照' },
                { name: 'say', description: '把要说的话发给会话' },
                { name: 'turn_finish', description: '给本回合一个终态' },
                { name: 'get_member', description: '查看群成员活跃度与群友档案' },
                { name: 'memory', description: '本机轻量记忆：写入、查询、召回、删除' },
                { name: 'slang', description: '查群黑话，或提交新候选' },
                { name: 'admin', description: '管理端动作：读提示词、反馈、跨群、owner 群权限、定时任务' },
              ],
            }, {
              id: 'test-ext',
              name: 'test-ext',
              source: 'external',
              transport: 'stdio',
              file: 'extensions/mcp/test-ext/server.json',
              note: '外部测试 server',
              // 启停是全局默认：停用后状态变 disabled，开关勾选与状态徽标都跟着变。
              enabled: state.mcpEnabled['test-ext'] !== false,
              status: state.mcpEnabled['test-ext'] === false ? 'disabled' : 'running',
              toolCount: 1,
              tools: [{ name: 'demo_tool', description: '外部测试工具' }],
            }],
            summary: { servers: 3, online: state.mcpEnabled['test-ext'] === false ? 2 : 3, errors: 0, tools: state.mcpEnabled['test-ext'] === false ? 16 : 17, skills: 1 },
          });
          case '/api/persona/sources': return json({ ok: true, provider: null, rows: [] });
          case '/api/persona/external': return json({
            ok: true,
            provider: 'soulkit',
            listable: true,
            stale: false,
            error: null,
            capabilities: { perSession: true, conditional: true, listable: true },
            cards: Object.entries(state.externalPersonas).map(([name, card]) => ({
              name,
              slug: card.slug,
              description: card.description,
              systemAppendChars: card.systemAppend.length,
              overlayChars: card.overlay.length,
              updatedAt: Date.parse(timestamp),
              hasText: true,
              stale: false,
            })),
          });
          case '/api/personas': {
            const builtin = new Set(['小鲸鱼', '傲娇助手']);
            const items = state.roles.map((name) => ({
              uid: `local:${name}`,
              source: 'local',
              id: name,
              name,
              description: '',
              chars: (state.roleContents[name] ?? '').length,
              updatedAt: Date.parse(timestamp),
              default: state.role === name,
              builtin: builtin.has(name),
              deletable: !builtin.has(name),
              resettable: builtin.has(name),
              capabilities: { create: true, update: true, rename: true, remove: true },
              cached: true,
              stale: false,
            }));
            for (const [name, card] of Object.entries(state.externalPersonas)) {
              const text = card.text ?? `# ${name}\n\n${card.overlay || ''}\n${card.systemAppend || ''}`.trim();
              items.push({
                uid: `soulkit:${card.slug ?? name}`,
                source: 'provider',
                provider: 'soulkit',
                id: card.slug ?? name,
                name,
                description: card.description,
                chars: text.length,
                updatedAt: Date.parse(timestamp),
                default: state.role === name,
                builtin: false,
                deletable: false,
                resettable: false,
                capabilities: { create: true, update: true, rename: false, remove: false },
                cached: true,
                stale: Boolean(card.stale),
              });
            }
            return json({
              ok: true,
              default: items.find((item) => item.default)?.uid ?? null,
              items,
              providers: [{
                id: 'soulkit',
                online: true,
                capabilities: { catalog: true, create: true, update: true, rename: false, remove: false },
              }],
              providerErrors: {},
            });
          }
          case '/api/config/role-default': return json({
            ok: true,
            value: state.role ?? null,
            options: state.roles.slice(),
            external: Object.keys(state.externalPersonas ?? {}).filter((name) => !state.roles.includes(name)),
          });
          case '/api/roles': return json({
            roles: state.roles.slice(),
            summaries: state.roles.map((name) => {
              const content = state.roleContents[name] ?? '';
              const stats = roleCharStats(content);
              const injectMax = state.roleInjectMax;
              return {
                name,
                bytes: Buffer.byteLength(content, 'utf8'),
                chars: content.length,
                lines: content.split('\n').length,
                mtime: Date.parse(timestamp),
                excerpt: content.split('\n').find((line) => line.trim() && !line.trim().startsWith('#')) ?? '',
                injectedV1: Math.min(stats.v1, injectMax),
                injectedV2: Math.min(stats.v2, injectMax),
                charsV1: stats.v1,
                charsV2: stats.v2,
                hasModeTags: stats.v1Only > 0 || stats.v2Only > 0,
                truncated: stats.v1 > injectMax || stats.v2 > injectMax,
                warnings: 0,
              };
            }),
            current: state.role,
            assignments: [...new Set([...state.roleKnownKeys, ...Object.keys(state.roleByKey)])].sort().map((key) => {
              const has = Object.hasOwn(state.roleByKey, key);
              const role = has ? state.roleByKey[key] : state.role;
              return { key, source: !has ? 'global' : role === null ? 'off' : 'key', role, missing: !!role && !state.roles.includes(role) };
            }),
            limits: { nameMax: 40, contentMaxBytes: 65536, injectMaxChars: state.roleInjectMax },
          });
          case '/api/roles/content': {
            const name = url.searchParams.get('name') ?? '';
            if (!state.roleContents[name]) return json({ ok: false, error: `人格「${name}」不存在` }, 404);
            const content = state.roleContents[name];
            return json({
              ok: true,
              name,
              content,
              chars: content.length,
              bytes: Buffer.byteLength(content, 'utf8'),
              warnings: [],
              limits: { injectMaxChars: state.roleInjectMax },
              stats: roleCharStats(content),
              sections: { v1: roleSectionReport(content, 'v1'), v2: roleSectionReport(content, 'v2') },
            });
          }
          case '/api/memory/entries': return json({ ok: true, provider: 'local-digest', key: url.searchParams.get('key') || '', data: memoryEntryList(state, url.searchParams.get('key') || '') });
        case '/api/memory/sessions': return json({ ok: true, provider: 'local-digest', sessions: memorySessions(state) });
          case '/api/memory': return json({ ok: true, config: state.memoryConfig, status: memoryStatusOf(state), ingest: ingestStatusOf(state), promptBlocks: { blocks: [] } });
          case '/api/whitelist': return json(state.whitelist);
          case '/api/access': return json({ ok: true, access: state.access });
          case '/api/workspaces': return json({
        ok: true,
        default: state.workspaces.default,
        workspaces: state.workspaces.items.map((item) => fixtureWorkspaceRow(state, item)),
      });
      case '/api/sessions': return json({ sessions: state.sessions.map((item) => ({
            ...item,
            displayName: state.displayNames?.[item.key] ?? '',
            health: { key: item.key, status: 'online', checkedAt: timestamp, error: '' },
          })) });
          case '/api/pending': return json({ pending: [{
            key: 'qq:group:123456789', kind: 'approval', approvalId: 17, state: 'pending', sessionId: 'demo-session',
            type: 'agent-operation', typeLabel: 'Agent 操作', toolName: '演示工具', title: '',
            reason: '等待管理员确认（离线示例）', argsKnown: false,
            createdAt: timestamp - 60_000, expiresAt: timestamp + 240_000,
          }, {
            key: 'qq:group:123456789', kind: 'question', approvalId: 18, state: 'pending', sessionId: 'demo-session',
            type: 'question', typeLabel: '提问', title: '发布前想确认两件事',
            detail: '目标环境是哪个？\n要不要先备份？',
            questions: [
              { id: 'q1', question: '目标环境是哪个？', options: [{ label: '测试' }, { label: '生产' }] },
              { id: 'q2', question: '要不要先备份？', options: [{ label: '要' }, { label: '不要' }] },
            ],
            answers: [], numbering: [{ style: 'digit', labels: ['1', '2'] }, { style: 'alpha', labels: ['A', 'B'] }],
            createdAt: timestamp - 30_000, expiresAt: timestamp + 270_000,
          }] });
          // 已处理记录：页面上只读，预览必须给响应，否则 404 会被当成页面错误。
          case '/api/requests': return json({ requests: [{
            id: 16, key: 'qq:group:123456789', type: 'system-request', origin: 'platform',
            platform: 'qq', account: '', sessionId: '', title: '好友申请',
            detail: '申请人：QQ 100001\n附言：想进群看看', state: 'allowed',
            createdAt: timestamp - 600_000, expiresAt: timestamp - 300_000, settledAt: timestamp - 420_000,
            settledBy: { by: { kind: 'qq', address: 'qq:private:100001', name: '演示管理员', role: 'admin' }, decision: 'allow', source: 'qq' },
          }, {
            id: 15, key: 'qq:group:123456789', type: 'question', origin: 'agent', sessionId: 'demo-session',
            title: '发布前想确认两件事', questions: [{ id: 'q1', question: '目标环境是哪个？', options: [{ label: '测试' }] }],
            answers: [{ id: 'q1', selected: ['测试'], custom: '' }], state: 'allowed',
            createdAt: timestamp - 900_000, expiresAt: timestamp - 600_000, settledAt: timestamp - 700_000,
            settledBy: { by: { kind: 'qq', address: 'qq:group:123456789', name: '演示群友', role: 'user' }, decision: 'answer', source: 'qq' },
          }] });
          case '/api/requests/types': return json({ types: [
            { id: 'agent-operation', label: 'Agent 操作', timeout: 'reject' },
            { id: 'system-request', label: '系统请求', timeout: 'expire' },
            { id: 'question', label: '提问', timeout: 'expire' },
          ] });
          case '/api/requests/settings': return json({ ok: true, settings: { notify: true, targets: ['requester', 'owner', 'admins'], timeoutMin: 5, keepRecords: 200, questionTimeoutMin: 5 } });
          case '/api/social': return json({ config: state.social, states: state.socialStates, pendingSummaries: { 'qq:group:123456789': 2 } });
          case '/api/socialV2/config': return json({ ok: true, config: state.v2 });
          case '/api/socialV2/activity': return json({ ok: true, paused: state.paused });
          case '/api/socialV2/tool-log': return json({ ok: true, entries: state.toolLog });
          case '/api/socialV2/feedback': return json({ ok: true, entries: state.feedback });
          case '/api/socialV2/memory': return json({ ok: true, raw: { activeTopics: [{ text: '周末的阅读计划', pendingQuestion: '有没有推荐的书？' }], pendingThoughts: [{ text: '分享一张风景照片', motivation: '轻松交流' }], memberImpressions: { 演示群友: { traits: ['友善', '喜欢技术'], interactionCount: 6 } } } });
          case '/api/socialV2/state': return json({ ok: true, key: url.searchParams.get('key'), wakeConfig: { mode: 'diving', infinite: false, sleepUntil: '2026-09-20T09:00:00.000Z', wakeCount: 4 }, wakeSafety: { guaranteed: true }, unreadCount: 2, lastWakeReason: 'atMention' });
          case '/api/socialV2/states': return json({ ok: true, conversations: state.sessions.map(x => ({ key: x.key, phase: 'diving', unreadCount: 2 })) });
          case '/api/socialV2/initial-prompt': {
            const key = url.searchParams.get('key') || '';
            if (!key) {
              return json({
                ok: true,
                maxChars: 2000,
                writable: true,
                entries: state.initPrompt
                  ? [{ key: 'qq:group:123456789', chars: String(state.initPrompt).length, updatedAt: Date.now(), preview: String(state.initPrompt).slice(0, 80) }]
                  : []
              });
            }
            return json({
              ok: true, key, exists: !!state.initPrompt, text: state.initPrompt || '',
              createdAt: Date.now(), updatedAt: Date.now(), maxChars: 2000, writable: true
            });
          }
          // 语音库（离线示例：不含任何真实音频路径）
          case '/api/voice/list':
          case '/api/socialV2/voices': return json({
            ok: true,
            key: url.searchParams.get('key') || 'qq:group:123456789',
            count: 2,
            voices: [
              { name: '演示-问候.mp3', ok: true, bytes: 20480, detail: '2秒 · 20.0 KB · mp3 · 24.0kHz · 单声道', seconds: 2 },
              { name: '演示-太长.wav', ok: false, bytes: 99999999, error: '时长 12分00秒 超过上限 5分00秒' },
            ],
            limits: { maxSeconds: 300, maxBytes: 20971520, maxPerMinute: 2, maxPerHour: 10 },
            hint: '用 qq_send_voice 传 name 即可把其中一个当语音发出去',
          });
          case '/api/slang': return json({ ok: true, entries: state.slang, config: state.slangConfig });
          case '/api/compact/config': return json({ ok: true, ...state.compact, cooldownMinutes: 120, idleDelayMs: 20000, approxTokens: FIXTURE_DSH_DECLARED.compact.approxTokens, min: 50000, sessions: [{ key: 'qq:group:10001', inputTokens: 680000, lastAttemptAt: null }, { key: 'qq:group:10002', inputTokens: 120000, lastAttemptAt: null }] });
          case '/api/roles/defaults': return json({ ok: true, current: '小鲸鱼', defaults: [{ name: '傲娇助手', exists: !!state.restoredTsundere, modified: false }, { name: '小鲸鱼', exists: true, modified: !state.restoredWhale }] });
          case '/api/platforms/qq/stickers/describe': return json({ ok: true, total: 21, undescribed: state.stickerDescribed ? 0 : 10, running: false, progress: { done: 0, total: 0 }, last: state.stickerDescribed ? { ok: true, text: '补好 10 张，其中 2 张偏凶或带粗口，已标「慎用」，所有表情都有说明了' } : null, blocker: '', model: 'deepseek-flash', max: 20 });
          // state/ 的 ACL 收紧结果：用离线示例值演示「未收紧」的告警条（Windows 上未提权时的真实情况）
          // 命令本身必须来自 `src/state-acl.mjs`，不能在这里另抄一份：这里曾经抄的是
          // `icacls DIR /inheritance:r /grant:r "%USERNAME%:(OI)(CI)F" /T /C` —— 正是那句
          // 会把子文件 DACL 清空、让桥接读不到自己令牌的破坏性命令。示例数据是给人照抄的，
          // 抄错的那一版和真的那一版看起来一模一样。
          case '/api/security': return json({
            ok: true,
            security: state.security,
            stateDir: state.hardenStateDir
              ? { hardened: true, path: 'D:\\demo\\qq-bridge\\state', manualCommand: '' }
              : { hardened: false, path: 'D:\\demo\\qq-bridge\\state', manualCommand: manualDirCommand('D:\\demo\\qq-bridge\\state') }
          });
          // 令牌与花费：全部为离线示例数据，不含任何真实用量。
          case '/api/tokens/summary': return json(usageSummaryFixture(state));
          case '/api/tokens/series': return json(usageSeriesFixture(url.searchParams.get('hours')));
          case '/api/tokens/turns': return json(usageTurnsFixture(url.searchParams.get('key')));
          case '/api/tokens/recent': return json({ ok: true, symbol: '¥', entries: usageRecentFixture() });
          // 价目表：跟着全局配置里的默认模型，平台与模型都不由 query 决定。
          case '/api/pricing': return json(pricingFixture(state));
        }
      }
      // 价目覆盖：与真实现同为整段 PUT，单价与峰谷口径（policy）一起收；没提交的模型 = 取消覆盖。
      if (method === 'PUT' && path === '/api/pricing') {
        try {
          const local = normalizeLocalPricing(body ?? {});
          const declaredIds = new Set((PRICING_CATALOG.models ?? []).map((item) => String(item.id)));
          for (const [id, entry] of Object.entries(local.models)) {
            if (declaredIds.has(id)) continue;
            if (entry.cacheMiss === undefined || entry.output === undefined) {
              return json({ ok: false, error: `新模型 ${id} 要同时填「未命中」与「输出」单价，否则算不了钱` }, 400);
            }
          }
          state.pricingLocal[PRICING_AGENT.id] = Object.keys(local.models).length ? local : null;
          return json(pricingFixture(state));
        } catch (error) {
          return json({ ok: false, error: String(error?.message ?? error) }, 400);
        }
      }
      if (method === 'PATCH' || method === 'DELETE') {
        // 恢复平台申报：删掉本机覆盖，回落申报价（账本不动）。
        if (method === 'DELETE' && path === '/api/pricing') {
          state.pricingLocal[PRICING_AGENT.id] = null;
          return json(pricingFixture(state));
        }
        if (method === 'PATCH' && path === '/api/access') {
          const axis = (raw) => ({
            mode: raw?.mode === 'deny' ? 'deny' : 'allow',
            entries: Array.isArray(raw?.entries) ? raw.entries.map(String) : [],
          });
          state.access = { passive: axis(body?.passive), proactive: axis(body?.proactive) };
          return json({ ok: true, access: state.access });
        }
        // 会话档案：与真实 PATCH 同一条落点（预设轴空 = 跟随全局，behavior 的 inherit = 用平台默认行为）。
        const profilePatch = path.match(/^\/api\/sessions\/([^/]+)\/profile$/);
        if (method === 'PATCH' && profilePatch) {
          const key = decodeURIComponent(profilePatch[1]);
          if (body.displayName !== undefined) state.displayNames = { ...(state.displayNames ?? {}), [key]: String(body.displayName) };
          if (body.agentPreset !== undefined) {
            const raw = String(body.agentPreset ?? '');
            state.sessionPresetModes = { ...(state.sessionPresetModes ?? {}), [key]: raw === 'agent-default' ? 'agent-default' : raw === 'injected' ? 'injected' : '' };
          }
          // 会话档案的行为覆盖：空值 = 清掉（回到平台默认），对象 = 这一条的覆盖。
          if (body.behavior !== undefined) {
            const next = body.behavior;
            const map = { ...(state.sessionBehaviors ?? {}) };
            if (!next || typeof next !== 'object') delete map[key];
            else map[key] = next;
            state.sessionBehaviors = map;
          }
          if (body.permission !== undefined) state.sessionPermissions = { ...(state.sessionPermissions ?? {}), [key]: String(body.permission ?? '') || 'inherit' };
          if (body.workspace !== undefined) {
            const raw = body.workspace;
            const wanted = typeof raw === 'string' ? raw.trim() : String(raw?.id ?? '').trim();
            const map = { ...(state.sessionWorkspace ?? {}) };
            if (!wanted || wanted === 'inherit') delete map[key];
            else map[key] = wanted;
            state.sessionWorkspace = map;
          }
          return json({ ok: true, key, permission: fixturePermissionState(state, key), workspace: fixtureWorkspaceOf(state, key), accessPersisted: true });
        }
        // 工作区写口：只改登记，不搬目录；有会话绑定就拒绝删除（与桥接同一条语义）。
        const workspaceItem = path.match(/^\/api\/workspaces\/([^/]+)$/);
        if (workspaceItem) {
          const id = decodeURIComponent(workspaceItem[1]);
          const index = state.workspaces.items.findIndex((item) => item.id === id);
          if (index < 0) return json({ ok: false, error: `没有这个工作区：${id}` }, 404);
          const current = state.workspaces.items[index];
          if (method === 'PATCH') {
            const next = { ...current };
            if (body?.title !== undefined) next.title = String(body.title);
            if (body?.root !== undefined && current.kind !== 'shared') next.root = String(body.root);
            state.workspaces.items[index] = next;
            if (body?.default === true) state.workspaces.default = id;
            return json({ ok: true, workspace: fixtureWorkspaceRow(state, next), default: state.workspaces.default });
          }
          if (method === 'DELETE') {
            if (current.hidden) return json({ ok: false, error: '桥接内置工作区不能删除' }, 409);
            const bound = current.boundSessions ?? [];
            if (bound.length) return json({ ok: false, error: 'bound', sessions: bound }, 409);
            state.workspaces.items.splice(index, 1);
            if (state.workspaces.default === id) state.workspaces.default = state.workspaces.items[0]?.id ?? '';
            return json({ ok: true, id, default: state.workspaces.default });
          }
        }
        if (path === '/api/memory/sessions' && method === 'DELETE') {
          const key = String(body.key || '');
          const existed = Boolean(state.memoryEntries && state.memoryEntries[key]);
          if (existed) delete state.memoryEntries[key];
          return json({ ok: true, key, removed: existed });
        }
        if (path === '/api/memory/entries') {
          const key = String(body.key || '');
          const bucket = memoryBucket(state, key);
          const map = { topic: 'topics', thought: 'thoughts', impression: 'impressions', rule: 'rules' };
          const field = map[String(body.category || '')];
          if (!field) return json({ ok: false, error: 'category 必须是 topic/thought/impression/rule' }, 400);
          const idx = bucket[field].findIndex((x) => String(x.id) === String(body.id));
          if (idx < 0) return json({ ok: false, error: '条目不存在' }, 404);
          if (method === 'DELETE') {
            bucket[field].splice(idx, 1);
            return json({ ok: true, removed: true });
          }
          const item = bucket[field][idx];
          if (body.category === 'impression') {
            if (Array.isArray(body.extra?.traits)) item.traits = body.extra.traits;
            if (body.extra?.interactionCount != null) item.interactionCount = Number(body.extra.interactionCount) || 0;
          } else if (body.category === 'topic') {
            if (body.content != null) item.text = String(body.content);
            if (body.extra?.participants) item.participants = body.extra.participants;
            if (body.extra?.pendingQuestion != null) item.pendingQuestion = body.extra.pendingQuestion;
          } else {
            if (body.content != null) item.text = String(body.content);
            if (body.extra?.motivation != null) item.motivation = body.extra.motivation;
          }
          return json({ ok: true, item });
        }
        if (method === 'PATCH' && path === '/api/prompt-blocks') {
          const personaMax = Number(body.promptBlocks?.['core-persona']?.maxChars);
          if (personaMax >= 1000) state.roleInjectMax = personaMax;
          if (typeof body.promptBlocks?.['core-persona']?.enabled === 'boolean') state.personaEnabled = body.promptBlocks['core-persona'].enabled;
          if (body.delivery?.platform) state.promptDeliveryPlatform = body.delivery.platform;
          if (body.delivery?.behaviorInjection) state.behaviorInjection = body.delivery.behaviorInjection;
          return json({
            ok: true,
            promptBlocks: body.promptBlocks ?? {},
            limits: { total: body.limits?.total ?? 0, perBlockDefault: body.limits?.perBlockDefault ?? 0, roleInjectMaxChars: state.roleInjectMax },
            delivery: { platform: state.promptDeliveryPlatform, refreshWakes: body.delivery?.refreshWakes ?? 30, refreshHours: body.delivery?.refreshHours ?? 12, behaviorInjection: state.behaviorInjection },
          });
        }
        return json({ ok: false, error: 'not found' }, 404);
      }
      if (method === 'POST') {
        // 作答与决定带编号，用正则先接住（下面的 switch 只认固定路径）。
        const requestAction = /^\/api\/requests\/(\d+)\/(decide|answer)$/.exec(path);
        if (requestAction) {
          const id = Number(requestAction[1]);
          if (requestAction[2] === 'answer') {
            const answers = Array.isArray(body?.answers) ? body.answers : [];
            return json({ ok: true, id, complete: true, missing: [], answers });
          }
          return json({ ok: true, id, decision: body?.decision });
        }
        switch (path) {
          case '/api/workspaces': {
            const title = String(body?.title ?? '').trim();
            const kind = String(body?.kind ?? '').trim();
            if (!title) return json({ ok: false, error: '工作区要有标题' }, 400);
            if (!['shared', 'project', 'custom'].includes(kind)) return json({ ok: false, error: `工作区类型无效：${kind}` }, 400);
            if (kind !== 'shared' && !String(body?.root ?? '').trim()) return json({ ok: false, error: 'project/custom 工作区需要根目录' }, 400);
            const id = String(body?.id ?? '').trim()
              || title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 32)
              || `ws-${state.workspaces.items.length + 1}`;
            if (state.workspaces.items.some((item) => item.id === id)) return json({ ok: false, error: `工作区 id 已存在：${id}` }, 409);
            const item = { id, title, kind, ...(kind === 'shared' ? {} : { root: String(body.root) }), boundSessions: [] };
            state.workspaces.items.push(item);
            return json({ ok: true, workspace: fixtureWorkspaceRow(state, item) });
          }
          case '/api/extensions/skills/discover': {
            requests.push({ method, path, body });
            return json({
              ok: true,
              source: { label: 'GitHub vercel-labs/skills', host: 'github', owner: 'vercel-labs', repo: 'skills', ref: 'main' },
              url: 'https://github.com/vercel-labs/skills',
              sha: 'treesha123456',
              skills: [
                { id: 'demo-alpha', name: '演示甲', description: '仓库 skills/ 下的第一个技能。', dir: 'skills/demo-alpha', files: 2, bytes: 1200 },
                { id: 'demo-beta', name: '演示乙', description: '仓库 skills/ 下的第二个技能。', dir: 'skills/demo-beta', files: 1, bytes: 600 },
              ],
            });
          }
          case '/api/extensions/skills/install': {
            requests.push({ method, path, body });
            return json({ ok: true, installed: Array.isArray(body?.skills) ? body.skills : [] });
          }
          case '/api/extensions/skills/check-updates': {
            requests.push({ method, path, body });
            return json({ ok: true, updates: [{ id: 'demo-repo', from: 'aaaaaaa', to: 'bbbbbbb' }] });
          }
          case '/api/extensions/skills/demo-repo/update': {
            requests.push({ method, path, body });
            return json({ ok: true, installed: ['demo-repo'] });
          }
          case '/api/prompt-preview':
            return json({ ok: true, profile: body.profile || 'wake', reason: body.reason || 'atMention', key: body.key || 'qq:group:123456789', chars: 812, text: '【当前角色】演示角色（完整角色卡请调用 qq_get_prompt 查看）\n\n【你的身份】离线预览。', blocks: [{ id: 'core-role', tag: 'identity', status: 'injected', chars: 220, text: '【当前角色】演示角色' }] });
          case '/api/compact/config': {
            if (!['early', 'agent'].includes(body.mode)) return json({ ok: false, error: '压缩方式只能是「提前压缩」或「交给 Agent 平台」' }, 400);
            const blank = body.thresholdWan === undefined || body.thresholdWan === null || body.thresholdWan === '';
            if (body.mode === 'early' && !blank && !(Number(body.thresholdWan) >= 5 && Number(body.thresholdWan) <= 80)) return json({ ok: false, error: '压缩阈值要在 5～80 万 token 之间（平台自己在 80 万左右压）' }, 400);
            state.compact = { mode: body.mode, thresholdTokens: body.mode === 'early' ? (blank ? 300000 : Math.round(Number(body.thresholdWan) * 10000)) : state.compact.thresholdTokens };
            return json({ ok: true, ...state.compact, approxTokens: FIXTURE_DSH_DECLARED.compact.approxTokens });
          }
          case '/api/roles/assign': {
            // 统一会话文法：平台不可省略（真实 bridge 的 resolveSendTarget 同口径）。
            if (!/^[a-z][a-z0-9-]{0,15}:(group|private):[1-9]\d*$/.test(String(body.key ?? ''))) return json({ ok: false, error: '会话格式应为 qq:group:群号 或 qq:private:QQ号' }, 400);
            if (body.use === 'default') delete state.roleByKey[body.key];
            else if (body.use === 'off') state.roleByKey[body.key] = null;
            else if (body.use === 'role' && state.roles.includes(body.role)) state.roleByKey[body.key] = body.role;
            else return json({ ok: false, error: `人格「${body.role}」不存在` }, 400);
            const has = Object.hasOwn(state.roleByKey, body.key);
            const role = has ? state.roleByKey[body.key] : state.role;
            return json({ ok: true, key: body.key, use: body.use, role, source: !has ? 'global' : role === null ? 'off' : 'key', refresh: body.apply === 'immediate' ? { apply: 'immediate', mode: 'reserved2', woke: 1, pending: 0 } : { apply: 'nextWake', mode: 'reserved2', woke: 0, pending: 1 } });
          }
          case '/api/roles/restore-default':
            if (body.name === '小鲸鱼') { state.restoredWhale = true; return json({ ok: true, name: '小鲸鱼', created: false, unchanged: false, backup: '小鲸鱼-20261026-090000.md', refresh: { apply: body.apply || 'nextWake', woke: [], pending: 2 } }); }
            state.restoredTsundere = true; return json({ ok: true, name: body.name, created: true, unchanged: false, backup: null, refresh: { apply: body.apply || 'nextWake', notActive: true } });
          case '/api/platforms/qq/stickers/describe': state.stickerDescribed = true; return json({ ok: true, started: true, total: 21, undescribed: 10, running: true, progress: { done: 0, total: 10 }, last: null, blocker: '', model: 'deepseek-flash', max: 20 });
          case '/api/persona/external/card': {
            const card = state.externalPersonas[body.name];
            if (!card) return json({ ok: false, error: '角色卡不存在' }, 404);
            const text = `【人格卡：${body.name}｜${'a1b2c3d4e5'}】\n${card.overlay}\n${body.name} 的 soul\n${card.systemAppend}`;
            return json({ ok: true, name: body.name, text, chars: text.length });
          }
          case '/api/persona/external/detail': {
            const card = state.externalPersonas[body.name];
            if (!card) return json({ ok: false, error: '角色卡不存在' }, 404);
            return json({ ok: true, stale: false, character: { name: body.name, slug: card.slug, description: card.description, overlay: card.overlay, systemAppend: card.systemAppend } });
          }
          case '/api/persona/external/save': {
            const card = state.externalPersonas[body.name];
            if (!card) return json({ ok: false, error: '角色卡不存在' }, 404);
            if (typeof body.description === 'string') card.description = body.description;
            if (typeof body.overlay === 'string') card.overlay = body.overlay;
            if (typeof body.systemAppend === 'string') card.systemAppend = body.systemAppend;
            return json({ ok: true, name: body.name, message: '已保存' });
          }
          case '/api/persona/external/rename': {
            const card = state.externalPersonas[body.name];
            if (!card) return json({ ok: false, error: '角色卡不存在' }, 404);
            const next = String(body.nextName ?? '').trim();
            if (!next) return json({ ok: false, error: '新名字为空' }, 400);
            delete state.externalPersonas[body.name];
            state.externalPersonas[next] = { ...card, slug: next };
            return json({ ok: true, name: next });
          }
          case '/api/persona/external/save-as-role': {
            const as = String(body.as ?? '').trim();
            if (!as) return json({ ok: false, error: '缺少内部人格名' }, 400);
            if (!state.roles.includes(as)) state.roles.push(as);
            const text = String(body.text ?? `# ${as}\n\n- 从外部人格另存。`);
            state.roleContents[as] = text;
            return json({ ok: true, name: as, chars: text.length, message: `已另存为「${as}」` });
          }
          case '/api/personas/default': {
            const uid = String(body.uid ?? '');
            if (uid.startsWith('local:')) state.role = uid.slice('local:'.length);
            return json({ ok: true, value: state.role });
          }
          case '/api/personas/update': {
            const uid = String(body.uid ?? '');
            const text = String(body.text ?? '');
            if (uid.startsWith('local:')) state.roleContents[uid.slice('local:'.length)] = text;
            else if (uid.startsWith('soulkit:')) {
              const id = uid.slice('soulkit:'.length);
              for (const [name, card] of Object.entries(state.externalPersonas)) {
                if ((card.slug ?? name) === id) card.text = text;
              }
            }
            return json({ ok: true });
          }
          case '/api/personas/delete': {
            const uid = String(body.uid ?? '');
            if (uid.startsWith('local:')) {
              const name = uid.slice('local:'.length);
              const at = state.roles.indexOf(name);
              if (at >= 0) state.roles.splice(at, 1);
              delete state.roleContents[name];
              if (state.role === name) state.role = null;
            } else if (uid.startsWith('soulkit:')) {
              const id = uid.slice('soulkit:'.length);
              for (const [name, card] of Object.entries(state.externalPersonas)) {
                if ((card.slug ?? name) === id) delete state.externalPersonas[name];
              }
            }
            return json({ ok: true });
          }
          case '/api/personas/create': {
            const name = String(body.name ?? '').trim();
            if (!name) return json({ ok: false, error: '缺少人格名' }, 400);
            if (!state.roles.includes(name)) state.roles.push(name);
            state.roleContents[name] = String(body.text ?? '');
            return json({ ok: true, uid: `local:${name}`, name });
          }
          case '/api/config/role-default': {
            const value = typeof body.value === 'string' ? body.value.trim() : '';
            if (value && !state.roles.includes(value)) {
              // 外部人格：桥接会先另存为内部人格再设为默认，这里用同样的语义。
              if (!state.externalPersonas || !state.externalPersonas[value]) {
                return json({ ok: false, error: `人格「${value}」不存在` }, 400);
              }
              state.roles.push(value);
              state.roleContents[value] = `【人格卡：${value}】\n（fixture 另存）`;
            }
            state.role = value || null;
            return json({ ok: true, value: state.role, message: value ? `已设为「${value}」，下一条消息生效` : '已清空默认人格' });
          }
          case '/api/role': state.role = body.role; return json({ ok: true, role: body.role, refresh: body.apply === 'immediate' ? { apply: 'immediate', mode: 'reserved2', woke: 2, pending: 0 } : { apply: 'nextWake', mode: 'reserved2', woke: 0, pending: 3 } });
          case '/api/roles/create': state.roles.push(body.name); state.roleContents[body.name] = body.content ?? ''; return json({ ok: true, role: body.name, warnings: [] });
          case '/api/roles/update': state.roleContents[body.name] = body.content ?? ''; return json({ ok: true, role: body.name, chars: String(body.content ?? '').length, warnings: [], refresh: body.name !== state.role ? { apply: body.apply || 'nextWake', notActive: true } : body.apply === 'immediate' ? { apply: 'immediate', mode: 'reserved2', woke: 2, pending: 0 } : { apply: 'nextWake', mode: 'reserved2', woke: 0, pending: 3 } });
          case '/api/roles/rename': {
            const idx = state.roles.indexOf(body.from);
            if (idx >= 0) state.roles[idx] = body.to;
            state.roleContents[body.to] = state.roleContents[body.from] ?? '';
            delete state.roleContents[body.from];
            if (state.role === body.from) state.role = body.to;
            return json({ ok: true, role: body.to, renamed: true, currentFollowed: state.role === body.to });
          }
          case '/api/roles/delete': {
            const idx = state.roles.indexOf(body.name);
            if (idx >= 0) state.roles.splice(idx, 1);
            delete state.roleContents[body.name];
            const cleared = state.role === body.name;
            if (cleared) state.role = null;
            return json({ ok: true, deleted: body.name, clearedCurrent: cleared });
          }
          case '/api/roles/limit':
            if (method === 'GET') {
              return json({
                ok: true,
                limits: { injectMaxChars: state.roleInjectMax },
                persona: { saveApply: state.roleSaveApply ?? 'nextWake' },
              });
            }
            state.roleSaveApply = body.saveApply === 'immediate' ? 'immediate' : 'nextWake';
            return json({
              ok: true,
              saveApply: state.roleSaveApply,
              limits: { injectMaxChars: state.roleInjectMax, source: 'promptBlocks.core-persona.maxChars' },
            });
          case '/api/memory/entries': {
            const key = String(body.key || '');
            const bucket = memoryBucket(state, key);
            if (!key) return json({ ok: false, error: '缺少 key' }, 400);
            const category = String(body.category || '');
            const map = { topic: 'topics', thought: 'thoughts', impression: 'impressions', rule: 'rules' };
            const field = map[category];
            if (!field) return json({ ok: false, error: 'category 必须是 topic/thought/impression/rule' }, 400);
            const idPrefix = { topic: 't_', thought: 'w_', impression: 'i_', rule: '' }[category];
            const id = idPrefix + (++bucket.seq);
            const item = category === 'impression'
              ? { id, target: String(body.extra?.target || ''), traits: body.extra?.traits || [], interactionCount: Number(body.extra?.interactionCount) || 0, lastSeenAt: Date.now() }
              : category === 'topic'
                ? { id, text: String(body.content || ''), participants: body.extra?.participants || [], pendingQuestion: body.extra?.pendingQuestion || '', lastMentionAt: Date.now() }
                : category === 'thought'
                  ? { id, text: String(body.content || ''), motivation: body.extra?.motivation || '', at: Date.now() }
                  : { id: ++bucket.seq, text: String(body.content || ''), at: Date.now() };
            bucket[field].push(item);
            return json({ ok: true, item, duplicate: false });
          }
          case '/api/memory/sessions': {
            const key = String(body.key || '');
            if (!key) return json({ ok: false, error: 'key 不能为空' }, 400);
            memoryBucket(state, key);
            return json({ ok: true, key });
          }
          case '/api/memory/entries/clear': {
            const bucket = memoryBucket(state, String(body.key || ''));
            const map = { topic: 'topics', thought: 'thoughts', impression: 'impressions', rule: 'rules' };
            if (map[body.category]) bucket[map[body.category]] = [];
            else for (const f of Object.values(map)) bucket[f] = [];
            return json({ ok: true, removed: {} });
          }
          case '/api/memory': {
            const next = state.memoryConfig;
            for (const key of ['inject', 'tools', 'handover', 'ingest']) if (body[key] && typeof body[key] === 'object') next[key] = { ...next[key], ...body[key] };
            if (body.providers && typeof body.providers === 'object') {
              for (const [id, patch] of Object.entries(body.providers)) if (patch && typeof patch === 'object') next.providers[id] = { ...(next.providers[id] || {}), ...patch };
            }
            return json({ ok: true, memory: next, status: memoryStatusOf(state), ingest: ingestStatusOf(state) });
          }
          case '/api/role-mode': state.roleMode = body.mode; return json({ ok: true });
          case '/api/whitelist': state.whitelist = body; return json({ ok: true });
          case '/api/access':
            state.access = {
              passive: { mode: body?.passive?.mode === 'deny' ? 'deny' : 'allow', entries: Array.isArray(body?.passive?.entries) ? body.passive.entries : [] },
              proactive: { mode: body?.proactive?.mode === 'deny' ? 'deny' : 'allow', entries: Array.isArray(body?.proactive?.entries) ? body.proactive.entries : [] },
            };
            return json({ ok: true, access: state.access });
          case '/api/social': state.social = body; return json({ ok: true });
          case '/api/social/state': state.socialStates[body.key] = { phase: body.phase }; return json({ ok: true });
          case '/api/socialV2/config': state.v2 = body; return json({ ok: true });
          case '/api/socialV2/activity': state.paused = body.paused; return json({ ok: true });
          case '/api/socialV2/tool-log/clear': state.toolLog = []; return json({ ok: true });
          case '/api/socialV2/feedback-clear': state.feedback = []; return json({ ok: true });
          case '/api/socialV2/reset': return json({ ok: true });
          case '/api/socialV2/initial-prompt': {
            const text = body.delete === true ? '' : String(body.text ?? '');
            state.initPrompt = text;
            return json({
              ok: true, key: body.key || '', deleted: !text, chars: text.length,
              exists: !!text, updatedAt: Date.now(), maxChars: 2000
            });
          }
          case '/api/slang/config': state.slangConfig = body; return json({ ok: true });
          case '/api/slang': state.slang.push({ ...body, id: `demo-${state.slang.length + 1}`, status: 'confirmed', source: 'manual', count: 1 }); return json({ ok: true });
          case '/api/security':
            if (body.rehardenStateDir === true) {
              // 离线演示：把「重新检测」当成一次成功的收紧（真实实现要管理员权限）
              state.hardenStateDir = true;
              return json({ ok: true, hardened: true, path: 'D:\\demo\\qq-bridge\\state' });
            }
            state.security = body;
            return json({ ok: true });
          case '/api/console/token': return json({ ok: true, token: body.token || 'offline-demo-token-123456', generated: !body.token });
          case '/api/test-send': return json({ ok: true, message_id: 'mock-message-001' });
          // 语音试发（操作者通道）：离线只回执，不产生任何真实 QQ 消息
          case '/api/voice/send': return json(body.dryRun
            ? { ok: true, dryRun: true, target: body.target, file: body.file, detail: '2秒 · 20.0 KB · mp3 · 24.0kHz · 单声道', verified: false }
            : { ok: true, target: body.target, file: body.file, detail: '2秒 · 20.0 KB · mp3', messageId: 9001, verified: true, limits: { maxSeconds: 300, maxBytes: 20971520, maxPerMinute: 2, maxPerHour: 10 } });
          case '/api/console/notify-ai': return json({ ok: true, sessionId: 'mock-dsh-session' });
          case '/api/restart': return json({ ok: true, message: '离线预览：已模拟重启，实际服务未改变。' });
          case '/api/sessions/reset-all': state.sessions = []; return json({ ok: true, archivedCount: 3 });
          // 请求记录与设置：清空只影响已处理记录，设置写回同一份 approvals 段。
          case '/api/requests/clear': return json({ ok: true, removed: 1 });
          case '/api/requests/settings': return json({ ok: true, settings: { notify: body.notify !== false, targets: body.targets, timeoutMin: body.timeoutMin, keepRecords: 200, questionTimeoutMin: body.questionTimeoutMin } });
          case '/api/session/reset': state.sessions = state.sessions.filter(x => x.key !== body.key); return json({ ok: true });
          // 改名是对端标题与档案显示名的同一个写口。
          case '/api/session/rename': {
            const key = String(body?.key || '');
            const title = String(body?.title || '').replace(/\s+/g, ' ').trim();
            const row = state.sessions.find((item) => item.key === key);
            if (!row) return json({ ok: false, error: '会话不存在' }, 404);
            if (!title) return json({ ok: false, error: '标题不能为空' }, 400);
            if (title.length > 60) return json({ ok: false, error: '标题最多 60 个字符' }, 400);
            state.displayNames = { ...(state.displayNames ?? {}), [key]: title };
            return json({ ok: true, key, sessionId: row.sessionId, title });
          }
          case '/api/slang/extract': return json({ ok: true });
          case '/api/slang/research': return json({ ok: true, count: body.ids?.length || 1 });
          case '/api/slang/batch-confirm':
          case '/api/slang/batch-reject':
          case '/api/slang/batch-delete': {
            const ids = body.ids || [];
            if (path.endsWith('delete')) state.slang = state.slang.filter(x => !ids.includes(x.id));
            else state.slang.forEach(x => { if (ids.includes(x.id)) x.status = path.endsWith('confirm') ? 'confirmed' : 'rejected'; });
            return json({ ok: true, count: ids.length, confirmed: ids.length, rejected: ids.length, deleted: ids.length });
          }
          case '/api/social/flush':
          case '/api/socialV2/wake':
          case '/api/socialV2/memory-clear':
          case '/api/socialV2/memory-update':
          case '/api/socialV2/memory-remove': return json({ ok: true });
          case '/api/tokens/reset': return json({ ok: true });
        }
      }
      const slangMatch = path.match(/^\/api\/slang\/([^/]+)(?:\/(confirm|reject))?$/);
      if (slangMatch && ['POST', 'PATCH', 'DELETE'].includes(method)) {
        const entry = state.slang.find(x => x.id === slangMatch[1]);
        if (!entry) return json({ ok: false, error: '演示词条不存在' }, 404);
        if (method === 'DELETE') state.slang = state.slang.filter(x => x !== entry);
        else Object.assign(entry, body, slangMatch[2] ? { status: slangMatch[2] === 'confirm' ? 'confirmed' : 'rejected' } : {});
        return json({ ok: true });
      }
      unknownRequests.push({ method, path });
      return json({ ok: false, error: `Unimplemented fixture route: ${method} ${path}` }, 404);
    } catch (error) {
      // 500 说明夹具自己炸了：把路由和栈打到 stderr，免得只能看到浏览器里一句 Bad Request。
      console.error(`夹具处理失败：${method} ${path}\n${error?.stack ?? error}`);
      json({ ok: false, error: error.message }, 500);
    }
  });
  await new Promise((resolveListen, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolveListen); });
  return { server, state, requests, unknownRequests, url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(resolveClose => server.close(resolveClose)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const value = name => args.find(x => x.startsWith(`${name}=`))?.slice(name.length + 1);
  const fixture = await startConsoleFixture({ port: Number(value('--port') || 4173), original: args.includes('--original'), htmlPath: value('--html') ? resolve(value('--html')) : undefined, logWrites: true });
  console.log(`Offline console preview: ${fixture.url}\nAll data is synthetic; writes stay in memory.\nRecorded requests: ${fixture.url}/__fixture/requests`);
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, async () => { await fixture.close(); process.exit(0); });
}

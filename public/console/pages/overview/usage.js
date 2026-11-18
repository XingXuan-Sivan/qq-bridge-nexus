// 令牌与花费 / 上下文压缩：已并入运行总览页，本模块由 overview/page.js 调 init()。
import { api } from '../../js/api.js';
import { esc, showConsoleToast } from '../../js/ui.js';
import { conversationTypeLabel, conversationTypeTone, platformFilterOptions, platformLabel } from '../../js/registry.js';
import { getCurrentPage, onPageRefresh, setConsolePage } from '../../js/router.js';
import { setMsg } from '../../components/message/message.js';
import { renderFields } from '../../components/form/form.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { USAGE_FIELDS } from './usage-fields.js';
import { alertBox, confirmBox } from '../../components/message-box/message-box.js';

// ── 消耗走势图（手写 SVG） ───────────────────────────────────────────────
// 为什么不用图表库：控制台 CSP 是 default-src 'self'，不能引外部脚本；
// 而 SVG 用 document.createElementNS 生成既没有 innerHTML 转义风险，
// 也能直接用 CSS 变量跟随深浅主题。
let usageChartHours = 24;
let usageChartMetric = 'cost';
let usageChartData = null;

const SVG_NS = 'http://www.w3.org/2000/svg';
function svgEl(name, attrs = {}) {
  const node = document.createElementNS(SVG_NS, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  return node;
}
function usageBucketValue(b, metric) {
  return metric === 'tokens' ? (Number(b.tokens) || 0) : (Number(b.cost) || 0);
}
function usageMetricLabel(metric) {
  return metric === 'tokens' ? 'token' : '花费';
}
function usageAxisValue(v, metric, sym) {
  if (metric === 'tokens') return usageNum(v);
  if (v === 0) return sym + '0';
  return v < 0.01 ? sym + v.toFixed(4) : sym + v.toFixed(2);
}
function usageBucketClock(ms, bucketMs) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  // 桶宽 ≥ 1 天时只显示日期，否则显示「日 时:分」，跨天也能分辨。
  if (bucketMs >= 24 * 3600 * 1000) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function renderUsageChart(series) {
  const box = document.getElementById('usageChart');
  const totalEl = document.getElementById('usageChartTotal');
  const hintEl = document.getElementById('usageChartHint');
  const noteEl = document.getElementById('usageChartNote');
  usageChartData = series;
  const sym = series?.symbol || '¥';
  const buckets = Array.isArray(series?.buckets) ? series.buckets : [];
  if (!buckets.length) {
    box.innerHTML = '';
    box.textContent = '暂无数据';
    totalEl.textContent = '—';
    hintEl.textContent = '还没有用量记录';
    noteEl.textContent = '';
    return;
  }
  const metric = usageChartMetric;
  const values = buckets.map((b) => usageBucketValue(b, metric));
  const max = Math.max(...values, 0);
  // 全零时给一个假上限，避免除零；同时让空图看起来是"平"的而不是报错。
  const scaleMax = max > 0 ? max : 1;

  const W = 960;
  const H = 240;
  const padL = 62;
  const padR = 12;
  const padT = 12;
  const padB = 34;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const step = plotW / buckets.length;
  const barW = Math.max(2, step * 0.72);

  const svg = svgEl('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': `${usageMetricLabel(metric)}随时间的走势图` });

  // 横向网格 + 纵轴刻度（3 条线即可：0 / 一半 / 最大）
  // 窗口内完全没有用量时（max === 0）三条刻度都写 0：不能编出一个 ¥1 的假量程，
  // 那会让人以为"有量但很小"。
  for (let i = 0; i <= 2; i += 1) {
    const y = padT + plotH - (plotH * i) / 2;
    svg.appendChild(svgEl('line', { class: 'usage-grid', x1: padL, y1: y, x2: W - padR, y2: y }));
    const label = svgEl('text', { class: 'usage-axis', x: padL - 8, y: y + 3, 'text-anchor': 'end' });
    label.textContent = usageAxisValue(max > 0 ? (scaleMax * i) / 2 : 0, metric, sym);
    svg.appendChild(label);
  }

  // 柱：颜色 = 该桶的峰谷档位，所以"什么时候贵"是一眼可见的
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const v = values[i];
    const x = padL + i * step + (step - barW) / 2;
    const h = v > 0 ? Math.max(1.5, (v / scaleMax) * plotH) : 0;
    const tooltip = svgEl('title');
    tooltip.textContent = `${usageBucketClock(b.t, series.bucketMs)}\n${usageMetricLabel(metric)}：${usageAxisValue(v, metric, sym)}`
      + `\n未命中输入：${usageNum(b.cacheMiss)} ｜ 命中输入：${usageNum(b.cacheHit)} ｜ 输出：${usageNum(b.output)}`
      + `\n步数：${usageNum(b.steps)} ｜ 轮次：${usageNum(b.turns)}`
      + `\n时段：${b.tier === 'peak' ? '高峰（单价 ×2）' : (b.tier === 'mixed' ? '跨时段' : '空闲')}`
      + (b.keys?.length ? `\n会话：${b.keys.join('、')}` : '');
    if (h > 0) {
      const rect = svgEl('rect', { x, y: padT + plotH - h, width: barW, height: h, rx: 2, class: `usage-bar-${b.tier === 'peak' ? 'peak' : (b.tier === 'mixed' ? 'mixed' : 'off')}` });
      rect.appendChild(tooltip);
      svg.appendChild(rect);
    }
    // 透明命中区：0 值的桶也能 hover（鼠标移到空白处也要能看出那一刻是空闲还是高峰）
    const hit = svgEl('rect', { x: padL + i * step, y: padT, width: step, height: plotH, class: 'usage-hit' });
    hit.appendChild(tooltip.cloneNode(true));
    svg.appendChild(hit);
  }

  // 横轴：最多 6 个刻度，避免挤在一起
  const tickEvery = Math.max(1, Math.ceil(buckets.length / 6));
  for (let i = 0; i < buckets.length; i += tickEvery) {
    const label = svgEl('text', { class: 'usage-axis', x: padL + i * step + step / 2, y: H - padB + 16, 'text-anchor': 'middle' });
    label.textContent = usageBucketClock(buckets[i].t, series.bucketMs);
    svg.appendChild(label);
  }

  box.innerHTML = '';
  box.appendChild(svg);

  const windowTotal = buckets.reduce((sum, b) => sum + usageBucketValue(b, metric), 0);
  totalEl.textContent = metric === 'tokens' ? `${usageNum(windowTotal)} token` : usageMoney(windowTotal, sym);
  const busiest = series.busiest;
  hintEl.textContent = `窗口内合计 ｜ 每格 ${Math.round(series.bucketMs / 60000)} 分钟`
    + (busiest && metric === 'cost' ? ` ｜ 最贵一格：${usageBucketClock(busiest.t, series.bucketMs)} ${usageMoney(busiest.cost, sym)}` : '')
    + (series.unpriced ? ' ｜ ⚠️ 有模型没申报价目，这部分只计 token、不计钱' : '');

  // 图上一定要能看出"还有多少没画进来"：投影基线覆盖的更早历史没有逐时明细。
  const notes = [];
  if (Number(series.offChartCost) > 0.0001) {
    notes.push(`另有 ${usageMoney(series.offChartCost, sym)}（约 ${usageNum(series.offChartTokens)} token）属于更早的历史，只有累计值、没有逐时明细，因此不在上图里；所以本图合计会小于「总花费」。`);
  }
  if (series.countedSamples === 0) {
    notes.push('所选时间窗内没有采样：要么这段时间真的没调用，要么逐轮明细已被容量上限淘汰（累计总量仍然准确）。');
  }
  noteEl.textContent = notes.join(' ');
}

async function refreshUsageChart() {
  try {
    const r = await api(`/api/tokens/series?hours=${usageChartHours}`);
    renderUsageChart(r);
  } catch (error) {
    document.getElementById('usageChart').textContent = `走势读取失败：${error?.message || '未知错误'}`;
  }
}

// ── 令牌与花费 ───────────────────────────────────────────────────────────
// 数据分三层：累计总量（DSH tokenUsage 投影，权威）→ 按会话归并 → 逐轮明细。
// 金额一律在渲染时算，价目表改了不需要重算历史。
let usageSelectedKey = '';
let usageConversationsCache = [];
// 3 秒轮询会在数据变化时重建整个表格；筛选值必须存在模块里，
// 否则用户刚选中「仅私聊」，下一条采样到达就把下拉退回「全部」。
let usagePlatformFilter = 'all';
let usageKindFilter = 'all';

function usageNum(n) {
  const v = Number(n) || 0;
  if (v >= 1e8) return (v / 1e8).toFixed(2) + ' 亿';
  if (v >= 1e5) return (v / 1e4).toFixed(0) + ' 万';
  if (v >= 1e4) return (v / 1e4).toFixed(1) + ' 万';
  return String(Math.round(v)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usageMoney(n, sym) {
  // 没申报价目的用量没有金额（不是 0 元）：显式 null 一律显示破折号。
  if (n === null || n === undefined) return '—';
  const s = sym || '¥';
  const v = Number(n) || 0;
  if (v === 0) return s + '0';
  if (v < 0.01) return s + v.toFixed(4);
  return s + v.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function usagePct(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return '—';
  return (v * 100).toFixed(1) + '%';
}
function usageRate(buckets) {
  const b = buckets || {};
  const input = (b.cacheMiss || 0) + (b.cacheHit || 0) + (b.cacheWrite || 0);
  return input > 0 ? (b.cacheHit || 0) / input : 0;
}
function usageTime(ms) {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); } catch (error) { return '—'; }
}
function applyUsageBarWidths(root) {
  root.querySelectorAll('.usage-bar-fill[data-pct]').forEach((el) => {
    el.style.width = `${el.dataset.pct}%`;
  });
}
function usageBar(share) {
  const ratio = Math.max(0, Math.min(1, Number(share) || 0));
  const width = Math.max(2, Math.round(ratio * 100));
  return `<span class="usage-bar-wrap"><span class="usage-bar-track"><span class="usage-bar-fill" data-pct="${width}"></span></span><span class="meta">${(ratio * 100).toFixed(1)}%</span></span>`;
}
function usageTierTag(tier) {
  if (tier === 'peak') return '<span class="tag tag--danger usage-tier">高峰</span>';
  if (tier === 'off') return '<span class="tag tag--success usage-tier">空闲</span>';
  if (tier === 'mixed') return '<span class="tag tag--primary usage-tier">跨时段</span>';
  return '<span class="meta">—</span>';
}

// ── 会话 key 的展示 ─────────────────────────────────────────────────────
// 平台 / 类型 / id 一律用服务端派生好的字段，前端不自己 split(':')：
// `platform@account:` 前缀拆不对，旧写法（`private:123`）也没有平台，
// 拆错就会把私聊画成群聊。
function usagePlatformText(platform) {
  return platform ? platformLabel(platform) : '—';
}
function usageKindTag(kind, valid) {
  if (!valid) return '<span class="tag tag--danger">未归属</span>';
  const tone = conversationTypeTone(kind);
  return `<span class="tag${tone ? ' ' + tone : ''}">${esc(conversationTypeLabel(kind) || kind || '—')}</span>`;
}
function usageSessionLabel(meta, fallbackKey) {
  if (!meta || !meta.valid) return String(fallbackKey ?? '—');
  return [platformLabel(meta.platform), conversationTypeLabel(meta.kind), meta.id].filter(Boolean).join(' · ');
}

// ── 四指标按平台拆分 ─────────────────────────────────────────────────────
// 多平台并存时顶部四个指标是「全部平台合计」；这一行把它们按平台拆开，
// 否则接上第二个平台后没人看得出钱花在哪个平台。
function renderUsagePlatformSplit(t, sym) {
  const host = document.getElementById('usagePlatformSplit');
  if (!host) return;
  const list = Array.isArray(t.byPlatform) ? t.byPlatform.filter((p) => p.platform) : [];
  // 只有一个平台时收起来：合计本来就等于它，拆开只是重复。
  if (list.length < 2) {
    host.hidden = true;
    host.dataset.platformSig = '';
    host.innerHTML = '';
    return;
  }
  const sig = list.map((p) => [p.platform, p.cost, p.totalTokens, p.turns].join(',')).join('|');
  if (host.dataset.platformSig === sig) return;
  host.dataset.platformSig = sig;
  host.hidden = false;
  host.innerHTML = list.map((p) => (
    '<span class="usage-platform-chip">'
    + '<span class="usage-platform-chip-name">' + esc(platformLabel(p.platform)) + '</span>'
    + '<span class="usage-platform-chip-value">' + usageMoney(p.cost, sym) + '</span>'
    + '<span class="meta">' + usageNum(p.totalTokens) + ' token ｜ 命中 ' + usagePct(p.cacheHitRate)
    + ' ｜ ' + usageNum(p.turns) + ' 轮 ｜ ' + usageMoney(p.avgCostPerTurn, sym) + '/轮</span>'
    + '</span>'
  )).join('');
}

function usageTable(box, { sig, ...opts }) {
  // 3 秒轮询不得打断用户正在用的搜索/筛选/分页：数据没变就不重建。
  if (box.dataset.usageSig === sig) return false;
  box.dataset.usageSig = sig;
  box.innerHTML = dataTableHtml(opts);
  initDataTables(box);
  return true;
}

function usageKeyFilterOptions(selected) {
  return usageConversationsCache.length
    ? usageConversationsCache.map((c) => ({ value: String(c.key ?? ''), label: usageSessionLabel(c, c.key) }))
    : [{ value: selected || '', label: selected || '（暂无会话）' }];
}

// 平台下拉：登记过的平台 + 数据里出现过的（注册表还没加载完也不丢项）。
function usagePlatformOptions() {
  return platformFilterOptions(usageConversationsCache.map((c) => c.platform));
}

// 类型下拉：只列数据里出现过的类型；插件新增类型（channel / thread）也能直接筛。
function usageKindOptions() {
  const seen = new Set(usageConversationsCache.map((c) => String(c.kind ?? '')).filter(Boolean));
  return [
    { value: 'all', label: '全部类型' },
    ...[...seen].sort().map((kind) => ({ value: kind, label: '仅' + conversationTypeLabel(kind) })),
  ];
}

function renderUsageConversations(r) {
  const box = document.getElementById('usageConversations');
  const list = r.conversations || [];
  const sym = r.symbol || '¥';
  usageConversationsCache = list;
  if (!list.length) {
    box.dataset.usageSig = 'empty';
    box.innerHTML = '<div class="empty-state"><strong>还没有用量记录</strong><p>会话产生一次 LLM 调用后，这里会按会话列出 token 与花费。新账本从桥接重启后开始记账。</p></div>';
    return;
  }
  const maxCost = Math.max(...list.map((x) => Number(x.cost) || 0), 0);
  const rows = list.map((c) => {
    const key = String(c.key ?? '');
    const b = c.buckets || {};
    // 平台与类型是两列独立维度，ID 再单独一列：同一个群号出现在两个平台上不是同一个会话。
    const name = c.valid
      ? '<a class="usage-key-link" href="#sessions" data-open-session="' + esc(key) + '">' + esc(c.id) + '</a>'
      : '<span class="meta">' + esc(key) + '</span>';
    return {
      attrs: { 'data-filter-platform': String(c.platform ?? ''), 'data-filter-kind': String(c.kind ?? '') },
      cells: [
        esc(usagePlatformText(c.platform)),
        usageKindTag(c.kind, c.valid),
        name,
        usageNum(c.turns),
        usageNum(c.steps),
        usageNum(b.cacheMiss),
        usageNum(b.cacheHit),
        usagePct(usageRate(b)),
        usageNum(b.output),
        usageMoney(c.cost, sym),
        usageBar(maxCost > 0 ? (Number(c.cost) || 0) / maxCost : 0),
      ],
    };
  });
  const sig = 'conv:' + list.map((c) => [c.key, c.cost, c.turns, c.steps, c.buckets?.cacheHit, c.buckets?.cacheMiss, c.platform, c.kind].join(',')).join('|');
  const changed = usageTable(box, {
    sig,
    columns: [
      { label: '平台', width: 100 }, { label: '类型', width: 80 }, { label: '会话', width: 200 },
      { label: '轮数', width: 70 }, { label: '步数', width: 70 },
      { label: '未命中输入', width: 110 }, { label: '命中输入', width: 110 }, { label: '命中率', width: 80 }, { label: '输出', width: 90 },
      { label: '花费', width: 90 }, { label: '占比', width: 150 },
    ],
    rows,
    pageSize: 10,
    search: { placeholder: '搜索会话…' },
    filters: [
      { id: 'platform', label: '平台', value: usagePlatformFilter, options: usagePlatformOptions() },
      { id: 'kind', label: '类型', value: usageKindFilter, options: usageKindOptions() },
    ],
    meta: '共 ' + list.length + ' 个会话',
    empty: '没有匹配的会话。',
  });
  if (!changed) return;
  applyUsageBarWidths(box);
  // 记住筛选值：下一次因新数据重建时用它把下拉复原（表格自身只负责隐藏行）。
  box.querySelectorAll('[data-filter]').forEach((sel) => sel.addEventListener('change', () => {
    const platform = box.querySelector('[data-filter="platform"]');
    const kind = box.querySelector('[data-filter="kind"]');
    usagePlatformFilter = platform ? platform.value : 'all';
    usageKindFilter = kind ? kind.value : 'all';
  }));
  const totals = r.totals || {};
  if (Number(totals.unattributedCost) > 0) {
    box.insertAdjacentHTML('beforeend', '<div class="meta u-p-8-10">其中 ' + usageMoney(totals.unattributedCost, sym) + ' 来自更早的回合：它们只剩累计值（在逐轮快照窗口之外），无法再拆到具体某一轮。</div>');
  }
  if (totals.unpriced) {
    // 只有 token 没有价目的模型：把名字列出来，并指向补价的那张卡（补完账本会重算）。
    const names = (r.models ?? []).filter((m) => !m.priced).map((m) => m.label || m.model).filter(Boolean);
    box.insertAdjacentHTML('beforeend', '<div class="meta u-p-8-10">⚠️ 有 ' + usageNum(totals.unpricedTokens) + ' token 没有价目'
      + (names.length ? '（' + esc(names.join('、')) + '）' : '')
      + '：这部分只计 token、不计价。到「全局配置 › 行为与模型 › 价目表」补上单价，金额会立即重算。</div>');
  }
  // 会话名直接跳到「会话与审批」，并把搜索框预填成这个 key。
  box.querySelectorAll('[data-open-session]').forEach((link) => link.addEventListener('click', (ev) => {
    ev.preventDefault();
    const key = link.dataset.openSession;
    setConsolePage('sessions');
    setTimeout(() => {
      const input = document.querySelector('[data-sessions-panel="sessions"] [data-table-search]');
      if (!input) return;
      input.value = key;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }, 150);
  }));
}

function renderUsageTurns(r) {
  const box = document.getElementById('usageTurns');
  const scope = document.getElementById('usageTurnScope');
  const rowsData = r.turns || [];
  const sym = r.symbol || '¥';
  const key = String(r.key || usageSelectedKey || '');
  if (scope) {
    // 会话显示成「平台 · 类型 · id」。开场基线（整条会话日志的权威累计）会把之前的
    // 采样整段覆盖，那些轮次的钱已经算在基线那一笔里了，所以这里拆成「逐轮可核」与
    // 「已并入开场基线」两段，并说清后者不能和前者相加。
    const covered = rowsData.filter((t) => t.counted === false).length;
    const resolved = Number(r.attributedCost) || 0;
    const coveredCost = Math.max(0, (Number(r.cost) || 0) - resolved);
    const total = Number(r.turnTotal) || rowsData.length;
    scope.textContent = key
      ? usageSessionLabel(r, key) + ' ｜ 共 ' + total + ' 轮'
        + (total > rowsData.length ? '（本次取回 ' + rowsData.length + ' 条）' : '')
        + ' ｜ 逐轮可核 ' + usageMoney(resolved, sym)
        + (coveredCost > 0 ? ' ｜ 已并入开场基线 ' + usageMoney(coveredCost, sym) + '（不计入逐轮合计）' : '')
        + (covered > 0 ? ' ｜ 其中 ' + covered + ' 轮金额来自开场基线' : '')
      : '—';
  }
  if (!rowsData.length) {
    box.dataset.usageSig = 'empty:' + key;
    box.innerHTML = '<span class="meta">该会话还没有可追溯的逐轮记录（只有累计值）。</span>';
    return;
  }
  const rows = rowsData.map((t) => {
    const b = t.buckets || {};
    // 金额照常显示；被基线覆盖的轮次后面跟一个「含基线」标记，说明它不能和别的行相加。
    const price = usageMoney(t.unpriced ? null : t.cost, sym);
    return {
      attrs: key ? { 'data-filter-key': key } : {},
      cells: [
        '#' + esc(t.turn),
        esc(usageTime(t.endedAt)),
        usageNum(t.steps),
        usageNum(b.cacheMiss),
        usageNum(b.cacheHit),
        usagePct(usageRate(b)),
        usageNum(b.output),
        t.counted === false
          ? '<span class="usage-cost-baseline" title="这一轮的金额已包含在开场基线里，不能和其它行相加">' + price
            + '<span class="tag">含基线</span></span>'
          : price,
        usageTierTag(t.tier),
      ],
    };
  });
  const sig = 'turns:' + key + ':' + rowsData.length + ':' + rowsData.filter((t) => t.counted === false).length
    + ':' + rowsData.reduce((s, t) => s + (Number(t.cost) || 0), 0).toFixed(4);
  const changed = usageTable(box, {
    sig,
    columns: [
      { label: '轮次', width: 80 }, { label: '结束时间', width: 190 }, { label: '步数', width: 70 },
      { label: '未命中输入', width: 110 }, { label: '命中输入', width: 110 }, { label: '命中率', width: 80 },
      { label: '输出', width: 90 }, { label: '花费', width: 130 }, { label: '时段', width: 90 },
    ],
    rows,
    filters: [{ id: 'key', label: '会话', value: key, options: usageKeyFilterOptions(key) }],
    pageSize: 10,
    meta: '共 ' + rowsData.length + ' 轮',
    empty: '没有匹配的轮次。',
  });
  if (!changed) return;
  // 筛选即加载：换会话后直接拉该会话的逐轮明细（不再有单独的「加载」按钮）。
  const sel = box.querySelector('[data-filter="key"]');
  if (sel) sel.addEventListener('change', () => {
    usageSelectedKey = sel.value;
    refreshUsageTurns();
  });
}

function renderUsageRecent(r) {
  const box = document.getElementById('usageRecent');
  const list = r.entries || [];
  const sym = r.symbol || '¥';
  if (!list.length) {
    box.dataset.usageSig = 'empty';
    box.innerHTML = '<span class="meta">（还没有调用记录）</span>';
    return;
  }
  // 接口给的是「一次调用」：time / step / 扁平桶（cacheMiss、cacheHit…）。
  // 早先这里按 e.at + e.steps + e.buckets 取，四个值永远是空，时间列恒为「—」。
  const rows = list.map((e) => ({
    cells: [
      esc(usageTime(e.time)),
      esc(usagePlatformText(e.platform)),
      usageKindTag(e.kind, e.valid),
      esc(e.valid ? e.id : (e.key || '—')),
      '#' + usageNum(e.turn),
      usageNum(e.step),
      usageNum(e.cacheMiss),
      usageNum(e.cacheHit),
      usageNum(e.output),
      usageMoney(e.unpriced ? null : e.cost, sym),
      usageTierTag(e.tier),
    ],
  }));
  // 签名带上 retry：同一步的重试是新记录，不变化就会被当成旧表不重画。
  const sig = 'recent:' + list.map((e) => [e.time, e.key, e.turn, e.step, e.retry, e.cost].join(',')).join('|');
  usageTable(box, {
    sig,
    columns: [
      { label: '时间', width: 170 }, { label: '平台', width: 90 }, { label: '类型', width: 70 }, { label: '会话', width: 140 },
      { label: '轮', width: 60 }, { label: '步', width: 60 },
      { label: '未命中', width: 100 }, { label: '命中', width: 100 }, { label: '输出', width: 80 },
      { label: '花费', width: 80 }, { label: '时段', width: 80 },
    ],
    rows,
    pageSize: 20,
    meta: '最新 ' + list.length + ' 条',
    empty: '没有匹配的调用。',
  });
}

// ── 价目匹配状态 ────────────────────────────────────────────────
// 价目表只在「全局配置 › 行为与模型」的最后一张卡里维护；这里只把结果画在状态行：
// 默认模型有价 → 显示「每 3 秒自动同步」；没有 → 变灰，提示去补一条。
function paintPricingStatus(msg, pricing) {
  if (!pricing || pricing.priced) { setMsg(msg, '每 3 秒自动同步', 'ok'); return; }
  setMsg(msg, pricing.model
    ? `价目表未匹配默认模型「${pricing.model}」 · 点「价目表」补一条`
    : '还没选默认模型 · 点「价目表」配置价目', 'info');
}

async function refreshUsage() {
  const msg = document.getElementById('usageMsg');
  try {
    const r = await api('/api/tokens/summary?limit=200');
    const t = r.totals || {};
    const b = t.buckets || {};
    const sym = r.symbol || '¥';
    document.getElementById('metricUsageCost').textContent = usageMoney(t.unpriced && !t.cost ? null : t.cost, sym);
    document.getElementById('metricUsageCostHint').textContent =
      `高峰 ${usageMoney(t.byTier?.peak, sym)} ｜ 空闲 ${usageMoney(t.byTier?.off, sym)}`;
    document.getElementById('metricUsageTokens').textContent = usageNum(t.totalTokens);
    document.getElementById('metricUsageTokensHint').textContent =
      `输入 ${usageNum(t.inputTokens)} ｜ 输出 ${usageNum(b.output)}`;
    document.getElementById('metricUsageHitRate').textContent = usagePct(t.cacheHitRate);
    document.getElementById('metricUsageHitHint').textContent =
      `命中 ${usageNum(b.cacheHit)} ｜ 未命中 ${usageNum(b.cacheMiss)}`;
    document.getElementById('metricUsagePerTurn').textContent = usageMoney(t.avgCostPerTurn, sym);
    document.getElementById('metricUsagePerTurnHint').textContent =
      `${usageNum(t.turns)} 轮 ｜ ${usageNum(t.steps)} 步 ｜ 当前${r.nowTier?.tier === 'peak' ? '高峰' : '空闲'}时段`;
    renderUsagePlatformSplit(t, sym);
    renderUsageConversations(r);
    if (!usageSelectedKey) usageSelectedKey = String((r.conversations || [])[0]?.key ?? '');
    if (usageSelectedKey) refreshUsageTurns();
    paintPricingStatus(msg, r.pricing);
  } catch (error) {
    setMsg(msg, `❌ 读取失败：${error?.message || '未知错误'}`, 'err');
  }
}

async function refreshUsageTurns() {
  const box = document.getElementById('usageTurns');
  if (!usageSelectedKey) {
    box.dataset.usageSig = '';
    box.innerHTML = '<span class="meta">（还没有会话）</span>';
    return;
  }
  try {
    const r = await api('/api/tokens/turns?key=' + encodeURIComponent(usageSelectedKey) + '&limit=200');
    renderUsageTurns({ ...r, key: usageSelectedKey });
  } catch (error) {
    box.dataset.usageSig = '';
    box.innerHTML = '<span class="meta err">读取失败：' + esc(error?.message || '未知错误') + '</span>';
  }
}

async function refreshUsageRecent() {
  try {
    renderUsageRecent(await api('/api/tokens/recent?limit=40'));
  } catch (error) {
    document.getElementById('usageRecent').innerHTML = '<span class="meta">（读取失败）</span>';
  }
}

// ── 页面数据 ────────────────────────────────────────────────────────────────
// 切进本页时三块数据一起刷；首次注入也走同一条路径。
function refreshUsagePage() {
  refreshUsage();
  refreshUsageChart();
  refreshUsageRecent();
}

// 渲染指标块、图表控件、表格宿主与压缩设置。必须在 init() 最前面跑：
// 下面的标题 note 与各处 getElementById 都依赖这些节点。
function renderUsageFields() {
  document.querySelectorAll('[data-usage-fields]').forEach((host) => {
    const spec = USAGE_FIELDS[host.dataset.usageFields];
    if (!spec) return;
    if (spec.html) host.innerHTML = spec.html;
    if (!spec.fields) return;
    const mount = spec.mount ? document.getElementById(spec.mount) : host;
    if (!mount) return;
    renderFields(mount, spec.fields, { columns: spec.columns || 2 });
  });
}

export function init() {
  renderUsageFields();

  document.getElementById('usageChartControls').addEventListener('click', (ev) => {
    const hoursBtn = ev.target.closest('[data-usage-hours]');
    const metricBtn = ev.target.closest('[data-usage-metric]');
    if (hoursBtn) {
      usageChartHours = Number(hoursBtn.dataset.usageHours) || 24;
      document.querySelectorAll('#usageChartControls [data-usage-hours]').forEach((b) => b.classList.toggle('active', b === hoursBtn));
      refreshUsageChart();
    } else if (metricBtn) {
      usageChartMetric = metricBtn.dataset.usageMetric === 'tokens' ? 'tokens' : 'cost';
      document.querySelectorAll('#usageChartControls [data-usage-metric]').forEach((b) => b.classList.toggle('active', b === metricBtn));
      // 只换纵轴：不重新请求，直接重画现有数据。
      if (usageChartData) renderUsageChart(usageChartData);
    }
  });

  document.getElementById('usageRefresh').addEventListener('click', () => {
    refreshUsage();
    refreshUsageChart();
    refreshUsageTurns();
    refreshUsageRecent();
    showConsoleToast('用量已刷新');
  });
  document.getElementById('usageClear').addEventListener('click', async () => {
    if (!(await confirmBox({
      title: '清空用量账本',
      message: '确定清空 token 用量账本？累计花费与逐轮明细都会被删除，且不可恢复（下一次同步会从 DSH 重新拉取会话累计值）。',
      confirmText: '清空',
      danger: true,
    }))) return;
    const msg = document.getElementById('usageMsg');
    try {
      const r = await api('/api/tokens/reset', 'POST', {});
      msg.textContent = r.ok ? '✅ 账本已清空' : ('❌ ' + (r.error || '失败'));
      msg.className = r.ok ? 'form-actions-status ok' : 'form-actions-status err';
    } catch (error) {
      setMsg(msg, '❌ ' + (error?.message || '失败'), 'err');
    }
    usageSelectedKey = '';
    document.getElementById('usageTurnScope').textContent = '—';
    document.getElementById('usageTurns').dataset.usageSig = '';
    refreshUsage();
    refreshUsageRecent();
  });

  // 用量看板只在运行总览可见时轮询：既保证「实时」，又不让其它页白白多打两份接口。
  setInterval(() => {
    if (getCurrentPage() !== 'overview') return;
    refreshUsage();
    refreshUsageChart();
    refreshUsageRecent();
  }, 3000);

  onPageRefresh('overview', () => setTimeout(() => refreshUsagePage(), 0));
  // 首次进入时片段刚注入，延后一拍再刷，避免在 DOM / 样式就绪前空转。
  setTimeout(() => refreshUsagePage(), 0);
}

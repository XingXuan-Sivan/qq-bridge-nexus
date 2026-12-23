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
// 花费视图可以按平台堆叠；token 视图按「未命中 / 命中 / 输出」堆叠，两者互补。
let usageChartStack = 'platform';
let usageChartData = null;
let usageChartSig = '';
let usageChartDrill = -1;

const SVG_NS = 'http://www.w3.org/2000/svg';
const CHART_W = 960;
const CHART_H = 260;
const CHART_PAD = { l: 62, r: 14, t: 26, b: 36 };
const CHART_DAY = 24 * 3600 * 1000;
// 平台配色只按出现顺序取，避免为每个平台登记一个 CSS 变量；
// 平台名本身走 registry 的 platformLabel()，这里只负责「第几根是什么颜色」。
const CHART_PLATFORM_FILLS = ['var(--accent)', 'var(--ok)', 'var(--warn-fg-strong)', 'var(--err)', 'var(--accent-hover)'];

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
  if (bucketMs >= CHART_DAY) return `${d.getMonth() + 1}/${d.getDate()}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}
function usageDayStart(ms) {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}
// 纵轴刻度取一个「好看」的整数上限，避免出现 ¥1.87 这种读数。
function usageNiceCeil(v) {
  if (!(v > 0)) return 1;
  const exp = 10 ** Math.floor(Math.log10(v));
  const f = v / exp;
  const step = f <= 1 ? 1 : f <= 1.5 ? 1.5 : f <= 2 ? 2 : f <= 3 ? 3 : f <= 4 ? 4 : f <= 5 ? 5 : f <= 8 ? 8 : 10;
  return step * exp;
}
// P90 比平均值更能代表「普通一格有多高」：少数尖峰不该决定整张图的量程。
function usageP90(sorted) {
  if (!sorted.length) return 0;
  return sorted[Math.max(0, Math.floor(0.9 * (sorted.length - 1)))];
}
function usageTierText(tier) {
  return tier === 'peak' ? '高峰（单价 ×2）' : (tier === 'mixed' ? '跨时段' : '空闲');
}

// 悬浮提示：原生 <title> 没法做样式，但胜在便宜、且不会挡住点击钻取。
// 这里把「贵不贵、这笔花得值不值」要看的东西都塞进去，省得回头再翻逐轮表。
function usageChartTooltip(b, series, metric, sym) {
  const span = `${usageBucketClock(b.t, series.bucketMs)} – ${usageBucketClock(b.t + series.bucketMs, series.bucketMs)}`;
  const lines = [span];
  if (metric === 'tokens') lines.push(`token：${usageNum(b.tokens)}`);
  else lines.push(`花费：${usageMoney(b.cost, sym)} ｜ token：${usageNum(b.tokens)}`);
  lines.push(`未命中：${usageNum(b.cacheMiss)} ｜ 命中：${usageNum(b.cacheHit)} ｜ 输出：${usageNum(b.output)}`);
  const input = (Number(b.cacheMiss) || 0) + (Number(b.cacheHit) || 0) + (Number(b.cacheWrite) || 0);
  if (input > 0) lines.push(`缓存命中率：${usagePct(b.cacheHit / input)}`);
  if (b.tokens > 0 && b.cost > 0) lines.push(`均价：${usageMoney((b.cost / b.tokens) * 1e6, sym)} / 百万 token`);
  lines.push(`步数：${usageNum(b.steps)} ｜ 轮次：${usageNum(b.turns)}`);
  lines.push(`时段：${usageTierText(b.tier)}`);
  const pfs = Object.entries(b.byPlatform || {})
    .filter(([, v]) => (v?.cost || 0) > 0)
    .map(([pf, v]) => `${platformLabel(pf)} ${usageMoney(v.cost, sym)}`);
  if (pfs.length > 1) lines.push(`平台：${pfs.join(' ｜ ')}`);
  // 会话一律写完整键（platform:type:id）：只写号码分不出平台，也分不出群聊 / 私聊。
  const keyRows = b.byKey || [];
  const sessions = keyRows.slice(0, 3).map((k) => k.key || k.id).filter(Boolean);
  if (sessions.length) lines.push(`会话：${sessions.join('、')}${keyRows.length > sessions.length ? ` 等 ${keyRows.length} 个` : ''}`);
  return lines.join('\n');
}

function renderUsageChartLegend(el, metric, platformOrder, bands) {
  if (!el) return;
  const parts = [];
  if (metric === 'tokens') {
    parts.push(['usage-seg-miss', '未命中输入'], ['usage-seg-hit', '命中输入'], ['usage-seg-out', '输出']);
  } else if (usageChartStack === 'platform' && platformOrder.length > 1) {
    platformOrder.forEach((pf, i) => parts.push([pf ? `usage-fill-${i % CHART_PLATFORM_FILLS.length}` : 'usage-fill-unknown', pf ? platformLabel(pf) : '未归属']));
  } else {
    parts.push(['usage-bar', '花费']);
  }
  if (bands.length) {
    parts.push(['usage-band-top usage-band-peak', '高峰时段']);
    if (bands.some((b) => b.tier === 'mixed')) parts.push(['usage-band-top usage-band-mixed', '跨时段']);
  }
  el.innerHTML = parts.map(([cls, label, fill]) => (fill
    ? `<span><i style="background:${fill}"></i>${esc(label)}</span>`
    : `<span><i class="${cls}"></i>${esc(label)}</span>`)).join('');
}

// 合计、提示与注释单独成一步：数据没变时只更新文字，不重建 SVG（否则鼠标悬停会被轮询打断）。
function updateUsageChartTexts(series, opts = {}) {
  const metric = usageChartMetric;
  const sym = series?.symbol || '¥';
  const totals = series?.totals || {};
  const windowTotal = metric === 'tokens' ? (Number(totals.tokens) || 0) : (Number(totals.cost) || 0);
  const ledgerTotal = metric === 'tokens'
    ? Number(series?.ledgerTokens ?? (windowTotal + (Number(series?.offChartTokens) || 0)))
    : Number(series?.ledgerCost ?? (windowTotal + (Number(series?.offChartCost) || 0)));
  const totalEl = document.getElementById('usageChartTotal');
  const hintEl = document.getElementById('usageChartHint');
  const noteEl = document.getElementById('usageChartNote');
  if (totalEl) totalEl.textContent = metric === 'tokens' ? `${usageNum(windowTotal)} token` : usageMoney(windowTotal, sym);

  const hint = [];
  if (ledgerTotal > 0 && windowTotal > 0) {
    const ledgerText = metric === 'tokens' ? `${usageNum(ledgerTotal)} token` : usageMoney(ledgerTotal, sym);
    hint.push(`占累计 ${ledgerText} 的 ${usagePct(windowTotal / ledgerTotal)}`);
  }
  hint.push(`每格 ${Math.round(series.bucketMs / 60000)} 分钟`);
  if (series.busiest) {
    const b = series.busiest;
    const value = metric === 'cost' ? usageMoney(b.cost, sym) : `${usageNum(b.tokens)} token`;
    hint.push(`${metric === 'cost' ? '最贵' : '最多'}一格：${usageBucketClock(b.t, series.bucketMs)} ${value}`);
  }
  if (opts.clipped) hint.push('▲ 表示该格超出纵轴上限');
  if (series.unpriced) hint.push('⚠️ 有模型没申报价目，这部分只计 token、不计钱');
  if (hintEl) hintEl.textContent = `窗口内合计 ｜ ${hint.join(' ｜ ')}`;

  // 图上一定得能看出「还有多少没画进来」，而且要能对上账：残差拆成基线 / 淘汰 / 窗外明细。
  const notes = [];
  const residual = series?.residual || {};
  const off = Math.max(0, Number(series?.offChartCost) || 0);
  if (off > 0.0001) {
    notes.push(`图上只有最近 ${series.hours} 小时的逐时截面，剩下 ${usageMoney(off, sym)}（约 ${usageNum(series.offChartTokens)} token）只有累计值：`);
    if (Number(residual.baseline) > 0.0001) notes.push(`· 开场基线覆盖的窗口外历史 ${usageMoney(residual.baseline, sym)}　重启时补发，只有累计值`);
    if (Number(residual.evicted) > 0.0001) notes.push(`· 已淘汰的旧采样 ${usageMoney(residual.evicted, sym)}　超过账本容量后被折叠成累计值`);
    if (Number(residual.outOfWindow) > 0.0001) notes.push(`· 窗口之外的逐轮明细 ${usageMoney(residual.outOfWindow, sym)}　只是不在这个时间窗里`);
  }
  if (Number(series?.countedSamples) === 0) {
    notes.push('所选时间窗内没有采样：要么这段时间真的没调用，要么逐轮明细已被容量上限淘汰（累计总量仍然准确）。');
  }
  if (noteEl) noteEl.innerHTML = notes.map((n) => `<div>${n}</div>`).join('');
}

// 点柱钻取：桶里已经带了按会话的拆分，所以不用再打一次接口。
function renderUsageChartDrill() {
  const el = document.getElementById('usageDrill');
  if (!el) return;
  const series = usageChartData;
  const b = series?.buckets?.[usageChartDrill];
  if (!b) {
    el.hidden = true;
    el.innerHTML = '';
    return;
  }
  const sym = series.symbol || '¥';
  const rows = (b.byKey || []).slice(0, 8);
  const total = Number(b.cost) || 0;
  el.hidden = false;
  el.innerHTML = '<div class="usage-drill-head">'
    + `<span class="meta">${usageBucketClock(b.t, series.bucketMs)} 这一格 ｜ ${usageMoney(b.cost, sym)} ｜ ${usageNum(b.tokens)} token ｜ ${usageNum(b.steps)} 步</span>`
    + '<button type="button" class="tag" data-usage-drill-close>关闭</button>'
    + '</div><div id="usageDrillTable"></div>';
  // 明细沿用控制台的通用表格组件：分页/横向滚动/数字对齐都不用再写一遍。
  usageTable(document.getElementById('usageDrillTable'), {
    sig: `drill|${usageChartDrill}|${b.t}|${rows.length}|${total}`,
    columns: [
      { label: '会话', width: 220 }, { label: '平台', width: 100 }, { label: '类型', width: 90 },
      { label: '花费', width: 110 }, { label: 'token', width: 110 }, { label: '占比', width: 110 },
    ],
    rows: rows.map((k) => [
      esc(k.id || k.key || '未归属'),
      k.valid === false ? '—' : esc(platformLabel(k.platform)),
      k.valid === false ? '<span class="tag tag--danger">未归属</span>' : `<span class="tag ${conversationTypeTone(k.kind)}">${esc(conversationTypeLabel(k.kind))}</span>`,
      usageMoney(k.cost, sym),
      usageNum(k.tokens),
      total > 0 ? usagePct(k.cost / total) : '—',
    ]),
    pageSize: 8,
  });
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
  const totals = series.totals || {};
  const values = buckets.map((b) => usageBucketValue(b, metric));
  const max = Math.max(...values, 0);

  // 数据没变就不重建 DOM：轮询会把鼠标下的柱子整个换掉，悬停与点击都会被打断。
  const sig = [series.generatedAt, series.hours, series.bucketMs, metric, usageChartStack,
    buckets.length, buckets[0]?.t, buckets[buckets.length - 1]?.t,
    Math.round((totals.cost || 0) * 1e6), Number(totals.tokens) || 0, usageChartDrill].join('|');
  if (sig === usageChartSig && box.querySelector('svg')) {
    updateUsageChartTexts(series);
    return;
  }
  usageChartSig = sig;

  // 量程：默认按峰值；一根尖峰把其它柱子压扁时改用 P90，并把超高柱截断标注。
  const nonZero = values.filter((v) => v > 0).sort((a, b) => a - b);
  const p90 = usageP90(nonZero);
  let scaleMax = max > 0 ? max : 1;
  if (nonZero.length > 8 && max > p90 * 2.2) scaleMax = usageNiceCeil(p90 * 1.5);
  const clipped = values.some((v) => v > scaleMax + 1e-9);

  const { l: padL, r: padR, t: padT, b: padB } = CHART_PAD;
  const plotW = CHART_W - padL - padR;
  const plotH = CHART_H - padT - padB;
  const xOf = (t) => padL + ((t - series.from) / Math.max(1, series.to - series.from)) * plotW;
  const step = plotW / buckets.length;
  const barW = Math.max(2, step * 0.72);

  const svg = svgEl('svg', { viewBox: `0 0 ${CHART_W} ${CHART_H}`, role: 'img', 'aria-label': `${usageMetricLabel(metric)}随时间的走势图` });

  // 峰谷从「给柱子上色」改成「背景带」：柱子只回答"花了多少"，贵不贵交给带子。
  // 30 天视图一格就是一天，带子会变成斑马线，所以只在细粒度视图里画。
  const bands = [];
  if (series.bucketMs <= 3 * 3600 * 1000) {
    for (const b of buckets) {
      const tier = b.tier || 'off';
      const last = bands[bands.length - 1];
      if (last && last.tier === tier) last.to = b.t + series.bucketMs;
      else bands.push({ tier, from: b.t, to: b.t + series.bucketMs });
    }
  }
  for (const band of bands) {
    if (band.tier === 'off') continue;
    const x = xOf(band.from);
    const w = Math.max(1, xOf(band.to) - x);
    svg.appendChild(svgEl('rect', { class: `usage-band-fill usage-band-${band.tier}`, x, y: padT, width: w, height: plotH }));
    svg.appendChild(svgEl('rect', { class: `usage-band-top usage-band-${band.tier}`, x, y: padT - 13, width: w, height: 5, rx: 2.5 }));
  }

  // 横向网格 + 纵轴刻度（0 / ½ / 上限）：和卡片里其它表格一样，只留必要参考线。
  for (let i = 0; i <= 2; i += 1) {
    const y = padT + plotH - (plotH * i) / 2;
    svg.appendChild(svgEl('line', { class: 'usage-grid', x1: padL, y1: y, x2: CHART_W - padR, y2: y }));
    const label = svgEl('text', { class: 'usage-axis', x: padL - 8, y: y + 3, 'text-anchor': 'end' });
    label.textContent = usageAxisValue((scaleMax * i) / 2, metric, sym);
    svg.appendChild(label);
  }

  // 跨天分隔 + 时间刻度：日刻度按视图抽稀（30 天每 5 天一个），细粒度视图再补正午点。
  const marks = [];
  const dayStep = series.hours > 240 ? 5 : 1;
  const days = [];
  for (let d = usageDayStart(series.from); d <= series.to; d += CHART_DAY) days.push(d);
  days.forEach((d, i) => {
    if (d > series.from && d < series.to && i % dayStep === 0) marks.push({ t: d, day: true });
  });
  if (series.hours <= 168) {
    for (const d of days) {
      const noon = d + 12 * 3600 * 1000;
      if (noon > series.from && noon < series.to) marks.push({ t: noon, day: false });
    }
  }
  marks.sort((a, b) => a.t - b.t);
  for (const m of marks) {
    if (!m.day) continue;
    const x = xOf(m.t);
    svg.appendChild(svgEl('line', { class: 'usage-day-sep', x1: x, y1: padT, x2: x, y2: padT + plotH }));
  }

  // 截断标记用的斜纹
  const hatch = svgEl('pattern', { id: 'usageClipHatch', width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
  hatch.appendChild(svgEl('line', { x1: 0, y1: 0, x2: 0, y2: 6, class: 'usage-clip-hatch' }));
  const defs = svgEl('defs');
  defs.appendChild(hatch);
  svg.appendChild(defs);

  // 窗口里出现过的平台（按花费倒序），分平台堆叠和图例都按这个顺序上色。
  const platformOrder = [];
  for (const b of buckets) {
    for (const pf of Object.keys(b.byPlatform || {})) if (pf && !platformOrder.includes(pf)) platformOrder.push(pf);
  }
  const platformCost = (pf) => buckets.reduce((acc, b) => acc + (b.byPlatform?.[pf]?.cost || 0), 0);
  platformOrder.sort((a, b) => platformCost(b) - platformCost(a));
  // 没登记平台的消耗（早期插件 Agent 会话写下的 internal:* 之类）单独收成一格，图例里明确写成「未归属」。
  if (platformCost('') > 0) platformOrder.push('');

  // 柱：花费视图按平台堆叠（只有一个平台时就是单色柱），token 视图按 未命中/命中/输出 堆叠。
  for (let i = 0; i < buckets.length; i += 1) {
    const b = buckets[i];
    const v = values[i];
    const x = padL + i * step + (step - barW) / 2;
    const h = v > 0 ? Math.max(1.5, (Math.min(v, scaleMax) / scaleMax) * plotH) : 0;
    const partial = b.t + series.bucketMs > series.generatedAt;
    const picked = usageChartDrill === i;
    // 钻取时其它柱子压暗，选中的那一格保持满亮度并在底部加一道底色，保证「选中」一眼可见。
    const opacity = (partial ? 0.45 : 1) * (usageChartDrill >= 0 && !picked ? 0.28 : 1);
    // 每一格包一层 <g>：命中区、底色和柱子同组，才能用 `.usage-bucket:hover` 让悬停的那一格自己亮起来。
    const group = svgEl('g', { class: 'usage-bucket', 'data-usage-bucket': i });
    group.appendChild(svgEl('rect', {
      class: 'usage-hover', x: padL + i * step, y: padT, width: Math.max(2, step), height: plotH,
    }));
    if (picked) {
      group.appendChild(svgEl('rect', {
        class: 'usage-pick', x: padL + i * step, y: padT, width: Math.max(2, step), height: plotH,
      }));
    }
    const tooltip = svgEl('title');
    tooltip.textContent = usageChartTooltip(b, series, metric, sym);

    if (h > 0) {
      const top = padT + plotH - h;
      if (metric === 'tokens') {
        const segs = [
          ['usage-seg-miss', Number(b.cacheMiss) || 0],
          ['usage-seg-hit', Number(b.cacheHit) || 0],
          ['usage-seg-out', Number(b.output) || 0],
        ];
        const sum = segs.reduce((acc, [, n]) => acc + n, 0) || 1;
        let acc = 0;
        segs.forEach(([cls, n], si) => {
          const segH = (n / sum) * h;
          const y = top + acc;
          acc += segH;
          if (segH <= 0.2) return;
          const rect = svgEl('rect', { class: `usage-seg ${cls}`, x, y, width: barW, height: segH, rx: si === segs.length - 1 ? 2 : 0, opacity });
          rect.appendChild(tooltip.cloneNode(true));
          group.appendChild(rect);
        });
      } else if (usageChartStack === 'platform' && platformOrder.length > 1 && b.byPlatform && Number(b.cost) > 0) {
        let acc = 0;
        const present = platformOrder.filter((pf) => (b.byPlatform[pf]?.cost || 0) > 0);
        present.forEach((pf, pi) => {
          const segH = ((b.byPlatform[pf].cost || 0) / b.cost) * h;
          const y = top + acc;
          acc += segH;
          const rect = svgEl('rect', {
            class: 'usage-seg usage-seg-platform' + (pf ? ' usage-fill-' + (platformOrder.indexOf(pf) % CHART_PLATFORM_FILLS.length) : ' usage-fill-unknown'), x, y, width: barW, height: Math.max(0.6, segH),
            rx: pi === present.length - 1 ? 2 : 0, opacity,
          });
          rect.appendChild(tooltip.cloneNode(true));
          group.appendChild(rect);
        });
      } else {
        const rect = svgEl('rect', { class: 'usage-bar', x, y: top, width: barW, height: h, rx: 2, opacity });
        rect.appendChild(tooltip);
        group.appendChild(rect);
      }
      if (clipped && v > scaleMax + 1e-9) {
        group.appendChild(svgEl('rect', { class: 'usage-clip', x, y: top, width: barW, height: 12, fill: 'url(#usageClipHatch)' }));
        const caret = svgEl('text', { class: 'usage-clip-mark', x: x + barW / 2, y: top - 4, 'text-anchor': 'middle' });
        caret.textContent = '▲';
        group.appendChild(caret);
      }
    }

    // 透明命中区：0 值的桶也能 hover，点空白也能钻取这个时间格。悬停提示走 #usageChartTip，不用原生 title。
    const hit = svgEl('rect', { class: 'usage-hit', x: padL + i * step, y: padT, width: Math.max(2, step), height: plotH, 'data-usage-bucket': i });
    group.appendChild(hit);
    svg.appendChild(group);
  }

  // 横轴刻度：有跨天标记时按标记走，否则退回到等距取 6 个。
  if (marks.length) {
    for (const m of marks) {
      const label = svgEl('text', { class: 'usage-axis', x: xOf(m.t), y: CHART_H - padB + 18, 'text-anchor': 'middle' });
      label.textContent = usageBucketClock(m.t, m.day ? CHART_DAY : series.bucketMs);
      svg.appendChild(label);
    }
  } else {
    const tickEvery = Math.max(1, Math.ceil(buckets.length / 6));
    for (let i = 0; i < buckets.length; i += tickEvery) {
      const label = svgEl('text', { class: 'usage-axis', x: padL + i * step + step / 2, y: CHART_H - padB + 18, 'text-anchor': 'middle' });
      label.textContent = usageBucketClock(buckets[i].t, series.bucketMs);
      svg.appendChild(label);
    }
  }

  // 「现在」标线：最后一格还没走完，得让人知道右边缘不是"突然没量"。
  const nowX = xOf(series.generatedAt);
  if (nowX > padL && nowX < CHART_W - padR) {
    svg.appendChild(svgEl('line', { class: 'usage-now', x1: nowX, y1: padT - 8, x2: nowX, y2: padT + plotH }));
    // 标线贴着右边缘时文字改成右对齐，否则「现在」会被裁掉半个字。
    const textRight = nowX > CHART_W - padR - 30;
    const nowText = svgEl('text', {
      class: 'usage-now-text', x: textRight ? nowX - 4 : nowX + 4, y: padT - 10,
      'text-anchor': textRight ? 'end' : 'start',
    });
    nowText.textContent = '现在';
    svg.appendChild(nowText);
  }

  box.innerHTML = '';
  box.appendChild(svg);

  // 悬停提示：跟着鼠标走、夹在图表框内；内容与原生 title 一致，只是即时弹出、样式跟控制台统一。
  const tipEl = document.getElementById('usageChartTip');
  const wrapEl = tipEl?.parentElement;
  if (tipEl && wrapEl) {
    const hideTip = () => { tipEl.hidden = true; tipEl.dataset.bucket = ''; };
    svg.addEventListener('pointerleave', hideTip);
    svg.addEventListener('pointermove', (ev) => {
      const g = ev.target?.closest?.('g.usage-bucket');
      const idx = g ? Number(g.dataset.usageBucket) : -1;
      const bucket = buckets[idx];
      if (!bucket) { hideTip(); return; }
      if (tipEl.dataset.bucket !== String(idx)) {
        tipEl.dataset.bucket = String(idx);
        tipEl.textContent = usageChartTooltip(bucket, series, metric, sym);
      }
      tipEl.hidden = false;
      const rect = wrapEl.getBoundingClientRect();
      const left = Math.max(4, Math.min(rect.width - tipEl.offsetWidth - 4, ev.clientX - rect.left + 14));
      const top = Math.max(4, Math.min(rect.height - tipEl.offsetHeight - 4, ev.clientY - rect.top + 14));
      tipEl.style.left = `${left}px`;
      tipEl.style.top = `${top}px`;
    });
  }

  renderUsageChartLegend(document.getElementById('usageChartLegend'), metric, platformOrder, bands);
  updateUsageChartTexts(series, { clipped, scaleMax });
  renderUsageChartDrill();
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
let usagePlatformTotals = [];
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
// `platform@account:` 前缀里还带账号，手动拆容易把「账号为空的默认地址」和
// 「账号叫 xxx」混在一起；拆错就会把私聊画成群聊。
function usagePlatformText(platform) {
  return platform === 'plugin' ? '插件' : platform ? platformLabel(platform) : '—';
}
function usageKindTag(kind, valid) {
  if (!valid) return '<span class="tag tag--danger">未归属</span>';
  const tone = conversationTypeTone(kind);
  return `<span class="tag${tone ? ' ' + tone : ''}">${esc(conversationTypeLabel(kind) || kind || '—')}</span>`;
}
function usageSessionLabel(meta, fallbackKey) {
  if (!meta || !meta.valid) return String(fallbackKey ?? '—');
  if (meta.platform === 'plugin') return '插件 · ' + meta.id;
  return [platformLabel(meta.platform), conversationTypeLabel(meta.kind), meta.id].filter(Boolean).join(' · ');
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
  return platformFilterOptions(usageConversationsCache.map((c) => c.platform))
    .map(item => item.value === 'plugin' ? {...item,label:'插件'} : item);
}

// 类型下拉：只列数据里出现过的类型；插件新增类型（channel / thread）也能直接筛。
function usageKindOptions() {
  const seen = new Set(usageConversationsCache.map((c) => String(c.kind ?? '')).filter(Boolean));
  return [
    { value: 'all', label: '全部类型' },
    ...[...seen].sort().map((kind) => ({ value: kind, label: '仅' + conversationTypeLabel(kind) })),
  ];
}

// 平台汇总：跟着下面这张表的平台筛选走，只列有数据的平台；一行纯文本，不套卡片。
function usagePlatformRollup(list) {
  const byPlatform = new Map();
  for (const c of list) {
    const pf = String(c.platform ?? '');
    if (!pf) continue;
    const b = c.buckets || {};
    const row = byPlatform.get(pf) || { platform: pf, cost: 0, hit: 0, miss: 0, out: 0, tokens: 0, turns: 0 };
    row.cost += Number(c.cost) || 0;
    row.hit += Number(b.cacheHit) || 0;
    row.miss += Number(b.cacheMiss) || 0;
    row.out += Number(b.output) || 0;
    row.turns += Number(c.turns) || 0;
    byPlatform.set(pf, row);
  }
  const rows = [...byPlatform.values()];
  for (const row of rows) row.tokens = row.hit + row.miss + row.out;
  return rows.sort((a, b) => b.cost - a.cost);
}

function renderUsagePlatformSplit(sym) {
  const host = document.getElementById('usagePlatformSplit');
  if (!host) return;
  const picked = usagePlatformFilter && usagePlatformFilter !== 'all' ? String(usagePlatformFilter) : '';
  const rows = picked ? usagePlatformTotals.filter((row) => row.platform === picked) : usagePlatformTotals;
  if (!rows.length) {
    host.hidden = true;
    host.textContent = '';
    return;
  }
  // 全部平台时给合计（各平台相加），选定平台时给该平台自己的数字：一行说明，和「逐轮花费」的范围行同一种写法。
  const sum = { cost: 0, tokens: 0, hit: 0, miss: 0, turns: 0 };
  for (const row of rows) {
    sum.cost += row.cost;
    sum.tokens += row.tokens;
    sum.hit += row.hit;
    sum.miss += row.miss;
    sum.turns += row.turns;
  }
  const rate = sum.hit + sum.miss > 0 ? sum.hit / (sum.hit + sum.miss) : null;
  host.hidden = false;
  host.textContent = [
    picked ? platformLabel(picked) : '全部平台',
    usageMoney(sum.cost, sym),
    usageNum(sum.tokens) + ' token',
    '命中 ' + usagePct(rate),
    usageNum(sum.turns) + ' 轮',
  ].join(' ｜ ');
}

function renderUsageConversations(r) {
  const box = document.getElementById('usageConversations');
  const list = r.conversations || [];
  const sym = r.symbol || '¥';
  usageConversationsCache = list;
  usagePlatformTotals = usagePlatformRollup(list);
  renderUsagePlatformSplit(sym);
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
    const name = c.platform === 'plugin' ? esc(c.id) : c.valid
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
        usageMoney(c.unpriced && !c.cost ? null : c.cost, sym),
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
    renderUsagePlatformSplit(r.symbol || '¥');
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
    if (setConsolePage('sessions') === false) return;
    void import('../sessions/page.js').then(({focusSession}) => {
      if (getCurrentPage() === 'sessions') focusSession(key);
    });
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
        t.usageRef ? '<span title="' + esc(t.usageRef) + '">任务 ' + esc(t.usageRef.slice(-8)) + '</span>' : '#' + esc(t.turn),
        esc(t.model || '—'),
        usageNum(t.attempts),
        t.requestedAt && t.endedAt >= t.requestedAt ? usageNum(t.endedAt - t.requestedAt) + ' ms' : '—',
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
      { label: '轮次 / 任务', width: 145 }, { label: '模型', width: 150 },
      { label: '重试', width: 70 }, { label: '至末步用时', width: 120 }, { label: '结束时间', width: 190 }, { label: '步数', width: 70 },
      { label: '未命中输入', width: 110 }, { label: '命中输入', width: 110 }, { label: '命中率', width: 80 },
      { label: '输出', width: 90 }, { label: '花费', width: 130 }, { label: '时段', width: 90 },
    ],
    rows,
    search: { placeholder: '搜索任务短号或模型…' },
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
      e.usageRef ? esc(e.usageRef.slice(-8)) : '#' + usageNum(e.turn),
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
// 价目表只在「全局配置 › 行为与模型」的最后一张卡里维护；这里只把结果画在摘要下面那句说明的
// 第一个分句（#usageMsg）：默认模型有价 → 「每 3 秒自动同步」；没有 → 变灰，提示去补一条。
function paintPricingStatus(msg, pricing) {
  // 同步说明是摘要下面那句话的第一个分句，和后半段共用一样的灰色（只有缺价/失败才变色）。
  if (!pricing || pricing.priced) { setMsg(msg, '每 3 秒自动同步'); return; }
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
    const stackBtn = ev.target.closest('[data-usage-stack]');
    if (hoursBtn) {
      usageChartHours = Number(hoursBtn.dataset.usageHours) || 24;
      document.querySelectorAll('#usageChartControls [data-usage-hours]').forEach((b) => b.classList.toggle('active', b === hoursBtn));
      refreshUsageChart();
    } else if (metricBtn) {
      usageChartMetric = metricBtn.dataset.usageMetric === 'tokens' ? 'tokens' : 'cost';
      document.querySelectorAll('#usageChartControls [data-usage-metric]').forEach((b) => b.classList.toggle('active', b === metricBtn));
      // 只换纵轴：不重新请求，直接重画现有数据。
      if (usageChartData) renderUsageChart(usageChartData);
    } else if (stackBtn) {
      usageChartStack = stackBtn.dataset.usageStack === 'none' ? 'none' : 'platform';
      document.querySelectorAll('#usageChartControls [data-usage-stack]').forEach((b) => b.classList.toggle('active', b === stackBtn));
      if (usageChartData) renderUsageChart(usageChartData);
    }
  });

  // 点柱子钻取：看这一格的会话构成；点「关闭」回到整图。
  document.getElementById('usageChart').addEventListener('click', (ev) => {
    const hit = ev.target.closest('[data-usage-bucket]');
    if (!hit) return;
    const idx = Number(hit.dataset.usageBucket);
    usageChartDrill = usageChartDrill === idx ? -1 : idx;
    if (usageChartData) renderUsageChart(usageChartData);
  });

  // 钻取面板在图表外面，关闭按钮得单独接。
  document.getElementById('usageDrill').addEventListener('click', (ev) => {
    if (!ev.target.closest('[data-usage-drill-close]')) return;
    usageChartDrill = -1;
    if (usageChartData) renderUsageChart(usageChartData);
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
      if (r.ok) setMsg(msg, '✅ 账本已清空');
      else setMsg(msg, '❌ ' + (r.error || '失败'), 'err');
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
    refreshUsageRecent();
  }, 3000);

  // 走势图自己慢一档：分桶统计比重建表格贵，15 秒足够看出「实时」了。
  setInterval(() => {
    if (getCurrentPage() !== 'overview') return;
    refreshUsageChart();
  }, 15000);

  onPageRefresh('overview', () => setTimeout(() => refreshUsagePage(), 0));
  // 首次进入时片段刚注入，延后一拍再刷，避免在 DOM / 样式就绪前空转。
  setTimeout(() => refreshUsagePage(), 0);
  // 走势图是单独的 15 秒节流，若首帧赶上接口还没就绪（刚写令牌 / 门页跳转），
  // 就等 15 秒才出图——体验上像"坏了"。前 10 秒补两次，失败就不再补。
  [2000, 6000].forEach((delay) => setTimeout(() => {
    if (!usageChartData && getCurrentPage() === 'overview') refreshUsageChart();
  }, delay));
}

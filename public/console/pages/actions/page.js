// 「动作」页：模型能做的事按组列全 —— 来源、能力位、是否进提示词、当前档位下占多少字。
//
// 数据只来自 GET /api/actions：它与提示词里的动作清单、MCP 工具面读的是同一份声明，
// 因此这一页不需要自己维护动作表。被能力位裁掉的组也照样列出来（标缺哪个 flag），
// 否则「明明声明了却没出现」只能去翻日志。
import { api } from '../../js/api.js';
import { esc } from '../../js/ui.js';
import { onPageRefresh } from '../../js/router.js';
import { cardHtml } from '../../components/card/card.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';

const MODE_LABEL = { full: '完整（含 op 名）', groups: '按组（组名 + 一句说明）', names: '只列组名' };

let actionsState = { mode: '', hint: '', platform: '', groups: [], total: 0, visible: 0 };

function sourceCell(row) {
  return row.source === 'platform'
    ? '<span class="tag">平台</span>'
    : '<span class="tag tag--primary">核心</span>';
}

function requiresCell(row) {
  const flags = (row.requires ?? []).map((flag) => `<code>${esc(flag)}</code>`);
  const missing = row.missing ?? [];
  const parts = [];
  if (flags.length) parts.push(flags.join(' · '));
  if (missing.length) parts.push(`<span class="tag tag--danger">缺 ${missing.map(esc).join(' / ')}</span>`);
  return parts.join('<br>') || '<span class="meta">—</span>';
}

function opsCell(row) {
  const ops = row.ops ?? [];
  if (!ops.length) return '<span class="meta">—</span>';
  return ops
    .map((item) => {
      const name = `<code>${esc(item.op)}</code>`;
      return item.inPrompt === false ? `<span class="meta">${name}（已裁）</span>` : name;
    })
    .join(' · ');
}

function rowCells(row) {
  return [
    `<strong>${esc(row.key)}</strong><br><span class="meta">${esc(row.summary ?? '')}</span>`,
    sourceCell(row),
    requiresCell(row),
    row.inPrompt ? '是' : '<span class="tag tag--danger">否</span>',
    row.inPrompt ? `${row.chars} 字` : '<span class="meta">—</span>',
    opsCell(row),
  ];
}

function renderActions() {
  const host = document.getElementById('actionsCards');
  if (!host) return;
  const state = actionsState;
  if (state.error) {
    host.innerHTML = cardHtml({
      title: '动作清单',
      body: `<div class="meta">读取失败：${esc(state.error)}</div>`,
    });
    return;
  }
  const modeLabel = MODE_LABEL[state.mode] ?? state.mode ?? '—';
  const note = [
    `当前档位：${modeLabel}`,
    `进入提示词 ${state.visible ?? 0} 组`,
    `清单共 ${state.total ?? 0} 字`,
    state.hint ? `提示词尾句：${state.hint}` : '',
    `能力位来自 ${state.flagsFrom ?? ''}`,
  ].filter(Boolean).join(' · ');
  host.innerHTML = cardHtml({
    title: '动作清单',
    note,
    body: `<div id="actionsTable"></div>
      <p class="meta">档位由对端的工具面决定（<code>agent-platform.yml</code> 的 <code>toolSurface</code>），
      也可以在配置的 <code>socialV2.actions.mode</code> 里显式指定。<code>full</code> 把 op 名一起列进提示词，
      对端看不到本服务的工具 schema 时才需要；能看到时用 <code>groups</code> 省下重复的 op 名。</p>`,
  });
  const table = document.getElementById('actionsTable');
  if (!table) return;
  table.innerHTML = dataTableHtml({
    columns: [
      { label: '动作组', width: 260 },
      { label: '来源', width: 80 },
      { label: '能力位', width: 220 },
      { label: '进提示词', width: 90 },
      { label: '字数', width: 80 },
      { label: 'op' },
    ],
    rows: (state.groups ?? []).map(rowCells),
    pageSize: 50,
    sizes: [50, 100],
    search: { placeholder: '搜索组名 / op / 说明…' },
    refresh: true,
    meta: `${state.visible ?? 0} / ${(state.groups ?? []).length} 组进入提示词`,
    empty: '没有读到任何动作组。',
  });
  initDataTables(table, { onRefresh: () => { void refreshActions(); } });
}

async function refreshActions() {
  try {
    const next = await api('/api/actions');
    actionsState = next && typeof next === 'object' ? next : { error: '返回格式不对' };
  } catch (error) {
    actionsState = { error: error?.message || '读取失败' };
  }
  renderActions();
}

export function init() {
  onPageRefresh('actions', () => { void refreshActions(); });
  void refreshActions();
}

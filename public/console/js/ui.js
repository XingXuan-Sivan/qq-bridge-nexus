// 控制台通用小部件：toast、表格、空态。页面代码不再各写一份 innerHTML 模板。
//
// 约定：只生成 DOM 结构，不拼样式字符串；样式集中在 css/{base,layout,components}.css，通过既有类名生效。

import { toast } from '../components/message/message.js';

/** 右上角短提示：旧调用点保持原签名，内部按文案前缀推断类型。 */
export function showConsoleToast(message) {
  const text = String(message ?? '');
  const type = text.startsWith('❌') ? 'danger' : text.startsWith('⚠') ? 'warning' : text.startsWith('✅') ? 'success' : 'info';
  toast({ type, message: text });
}

/** HTML 转义：所有从接口拿到的文本进模板前都要过这里。 */
export function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/**
 * 相对时长的人话：「刚刚 / 12 秒 / 5 分钟 / 3 小时 / 2 天」。
 * 调用方自己拼「前」——有的地方是「x 前」、有的地方是「已静默 x」。
 */
export function fmtAgoMs(ms) {
  if (ms === null || ms === undefined || ms === '') return '未知';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '未知';
  if (n < 1000) return '刚刚';
  if (n < 60_000) return Math.round(n / 1000) + ' 秒';
  if (n < 3_600_000) return Math.round(n / 60_000) + ' 分钟';
  if (n < 86_400_000) return Math.round(n / 3_600_000) + ' 小时';
  return Math.round(n / 86_400_000) + ' 天';
}

/** 绝对时刻（本地时区）：`2026-11-22 15:04`。给相对时长当副行用。 */
export function fmtDateTime(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const pad = (v) => String(v).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 卡片列表（与人格页/插件页共用 .tile-list + .tile 的间距与内距）。 */export function renderTileList(items) {
  const list = document.createElement('div');
  list.className = 'tile-list';
  for (const item of items) {
    const tile = document.createElement('div');
    tile.className = 'tile';
    if (item.title) {
      const title = document.createElement('div');
      title.className = 'tile-head';
      title.textContent = item.title;
      tile.append(title);
    }
    if (item.body) {
      const body = document.createElement('p');
      body.className = 'meta';
      body.textContent = item.body;
      tile.append(body);
    }
    if (item.actions?.length) {
      const actions = document.createElement('div');
      actions.className = 'row';
      for (const action of item.actions) actions.append(action);
      tile.append(actions);
    }
    list.append(tile);
  }
  return list;
}

export function applyPageA11y(root = document) {
// 把可访问名称/主次按钮/状态角色补到页面元素上：根层一次，片段页注入后再补一次（router 调用）。
root.querySelectorAll('input,select,textarea').forEach(input => {
  if (input.labels?.length || input.hasAttribute('aria-label')) return;
  let label = input.previousElementSibling;
  while (label && label.tagName !== 'LABEL') label = label.previousElementSibling;
  if (label) {
    const siblings = [];
    let next = label.nextElementSibling;
    while (next && next.tagName !== 'LABEL') {
      if (next.matches('input,select,textarea')) siblings.push(next);
      next = next.nextElementSibling;
    }
    input.setAttribute('aria-label', label.textContent.trim() + (siblings.length > 1 ? (siblings.indexOf(input) === 0 ? '（下限）' : '（上限）') : ''));
  } else {
    const names = { consoleTokenInput: '新的控制台访问令牌', closedPreset: '封闭 Agent 使用的 DSH 预设', tsKind: '测试消息目标类型', aiNotifyKind: '后台提醒目标类型', sStateKey: '一代仿真会话', v2SessionSelect: '二代仿真白名单会话', slangLimitCand: '候选词显示数量', slangLimitConfirmed: '已确认词显示数量', slangLimitRejected: '已拒绝词显示数量' };
    input.setAttribute('aria-label', names[input.id] || input.placeholder || input.closest('section')?.querySelector('h2')?.textContent || '设置');
  }
});
const primaryActions = ['roleSet','roleCreate','socialSave','v2ConfigSave','v2ConfigSaveTop','wlSave','secSave','consoleTokenSave','tsSend','aiNotifySend','slangAdd','slangConfigSave','slangModalDirectConfirm'];
primaryActions.forEach(id => root.querySelector('#' + id)?.classList.add('primary'));
root.querySelectorAll('.meta[id$="Msg"], .meta[id$="Msg2"]').forEach(el => el.setAttribute('role','status'));
}

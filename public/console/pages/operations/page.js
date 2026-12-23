import { getCurrentPage } from '../../js/router.js';
import { tabsHtml, initTabs } from '../../components/tabs/tabs.js';
import { initConversations } from './conversations.js';
import { logClient, logViewer } from '../../components/terminal/log-reader.js';
import { waitForRestart } from '../../js/release.js';
import { api } from '../../js/api.js';
import { renderFields } from '../../components/form/form.js';
import { alertBox, confirmBox } from '../../components/message-box/message-box.js';
import { OPERATIONS_FIELDS } from './fields.js';
import { cardHtml } from '../../components/card/card.js';

// 卡片外壳由 components/card 的 cardHtml 生成，page.html 只留 #operationsCards 宿主；
// 卡片里的 [data-operations-fields] 挂载点交给 renderOperationsFieldGroups() 渲染。
const OPERATIONS_CARDS = [
  {
    id: 'section-test-send',
    title: '测试发送',
    body: '<div data-operations-fields="testSend"></div>',
  },
  {
    id: 'section-notify',
    title: '后台控制端引导',
    body: '<div data-operations-fields="notify"></div>',
  },
  {
    id: 'section-maintenance',
    title: '桥接控制',
    body: '<div data-operations-fields="maintenance"></div>',
  },
];

function renderCards() {
  const host = document.getElementById('operationsCards');
  if (!host) return;
  host.innerHTML = OPERATIONS_CARDS.map((card) => cardHtml(card)).join('');
}

// 静态控件按字段规格渲染：页面只留卡片与宿主，渲染之后再取 id。
function renderOperationsFieldGroups() {
  document.querySelectorAll('[data-operations-fields]').forEach((host) => {
    const spec = OPERATIONS_FIELDS[host.dataset.operationsFields];
    if (spec) renderFields(host, spec.fields, { columns: 2 });
  });
}

export function init() {
  renderCards();
  renderOperationsFieldGroups();
  initLogs();
  document.getElementById('tsSend').addEventListener('click', async () => {
    const r = await api('/api/test-send', 'POST', {
      key: document.getElementById('tsKey').value.trim(),
      message: document.getElementById('tsMsg').value,
    });
    const msg = document.getElementById('tsMsg2');
    msg.textContent = r.ok ? ('✅ 已发送 message_id=' + r.message_id) : ('❌ ' + (r.error || '失败'));
    msg.className = r.ok ? 'form-actions-status ok' : 'form-actions-status err';
  });

  document.getElementById('restartBtn').addEventListener('click', async () => {
    if (!(await confirmBox({ message: '确定重启桥接？', danger: true, confirmText: '重启' }))) return;
    const msg = document.getElementById('restartMsg');
    const button = document.getElementById('restartBtn');
    button.disabled = true;
    try {
      const r = await api('/api/restart', 'POST', {});
      if (!r?.restartScheduled) throw new Error(r?.error || '未能启动重启流程');
      msg.textContent = '正在重启…';
      msg.textContent = await waitForRestart(r.bridgePid) ? '桥接已重启' : '尚未确认重启，请检查桥接状态';
    } catch (error) {
      msg.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });

  // 紧急关闭：与重启同组（都是破坏性动作），行为与原来一致：二次确认 → 回到 L0 → 刷新状态。
  document.getElementById('panicBtn').addEventListener('click', async () => {
    if (!(await confirmBox({ message: '立即回到安全模式（L0 群友模式）？进行中的高权限会话会被停止。', danger: true, confirmText: '立即关闭' }))) return;
    const msg = document.getElementById('panicMsg');
    msg.className = 'form-actions-status';
    msg.textContent = '正在关闭…';
    const r = await api('/api/admin/panic', 'POST', {});
    msg.textContent = r.ok ? '✅ 已回到 L0 群友模式' : ('❌ ' + (r.error || '紧急关闭失败，请直接停止桥接进程'));
    msg.className = r.ok ? 'form-actions-status ok' : 'form-actions-status err';
    // 模式确实变了：请顶栏与总览指标立刻补一次状态，不等下一轮轮询。
    document.dispatchEvent(new Event('console:refresh-status'));
  });

  document.getElementById('aiNotifySend').addEventListener('click', async () => {
    const key = document.getElementById('aiNotifyKey').value.trim();
    const message = document.getElementById('aiNotifyMessage').value.trim();
    if (!key || !message) { await alertBox({ title: '无法投递', message: '请填写完整会话标识和提醒内容', type: 'warning' }); return; }
    const r = await api('/api/console/notify-ai', 'POST', { key, message });
    const msg = document.getElementById('aiNotifyMsg');
    msg.textContent = r.ok ? ('✅ 已投递到 DSH：' + r.sessionId) : ('❌ ' + (r.error || '失败'));
    msg.className = r.ok ? 'form-actions-status ok' : 'form-actions-status err';
  });
}

// 与日志分开展示。离开页面就清掉内容，不进入导出、搜索或持久缓存。
function initOperatorReplies(host) {
  const summary = host.querySelector('summary span');
  const history = host.querySelector('ol');
  let generation = 0;
  let timer;
  function reset(status) {
    summary.textContent = status;
    history.replaceChildren();
  }
  async function refresh(version) {
    try {
      const result = await api('/api/ops/operator-replies');
      if (version !== generation) return;
      if (!result.ok) throw Error();
      const line = row => new Date(row.at).toLocaleTimeString() + ' · ' + row.role + '　' + row.text;
      const rows = result.rows;
      const latest = rows.length ? line(rows[0]) : '近 5 分钟暂无回应';
      if (summary.textContent !== latest || history.childElementCount !== rows.length) {
        summary.textContent = latest;
        history.replaceChildren(...rows.map(row => {
          const item = document.createElement('li');
          item.textContent = line(row);
          return item;
        }));
      }
    } catch {
      if (version === generation) reset('暂时无法读取');
    }
    if (version === generation) timer = setTimeout(() => refresh(version), 4000);
  }
  return {
    open() { void refresh(++generation); },
    leave() { ++generation; clearTimeout(timer); reset(''); host.open = false; },
  };
}

function initLogs() {
  const byId = id => document.getElementById(id);
  const items = [
    {id:'logs',label:'日志'}, {id:'conversations',label:'对话'}, {id:'actions',label:'运维操作'},
  ];
  byId('opsTabs').innerHTML = tabsHtml({items,label:'日志与运维'});
  byId('opsLogs').innerHTML = cardHtml({body:
    '<details id="opsReplies"><summary><strong>本地角色回应</strong>　<span></span></summary>' +
    '<div class="meta">仅供操作者查看，不转发到聊天。内存中保留近 5 分钟的 12 条回应，不随日志导出。</div>' +
    '<ol></ol></details><div id="opsReader"></div>'});
  const replies = initOperatorReplies(byId('opsReplies'));
  const conversations = initConversations(byId('opsConversations'));
  const client = logClient();
  const confirm = (title,message,confirmText)=>confirmBox({title,message,confirmText,danger:true});
  const reader = logViewer(byId('opsReader'),{client,confirm});
  const tabs = initTabs(byId('opsTabs'),{panelAttr:'data-ops-panel',onChange:update});
  function update() {
    reader.leave();
    replies.leave();
    conversations.leave();
    if (getCurrentPage()!=='operations') return;
    if (tabs.current()==='logs') { reader.open(); replies.open(); }
    if (tabs.current()==='conversations') void conversations.open();
  }
  document.addEventListener('console:page-change',update);
  update();
}

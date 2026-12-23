import { api } from './api.js';
import { showConsoleToast } from './ui.js';
import { bindSwitches, getSwitch, setSwitch, switchField } from '../components/form/form.js';
import { tag } from '../components/tag/tag.js';
import { openModal, wireModal } from '../components/modal/modal.js';
import { renderMarkdown } from '../components/markdown/markdown.js';

function formatDate(value) {
  const stamp = Date.parse(String(value ?? ''));
  if (!Number.isFinite(stamp)) return '';
  return new Date(stamp).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

// GitHub 发布说明和跟踪分支可能不同。只允许确认当前实际检查到的提交。
let release = null;
let status = null;
let checking = null;
let applying = false;
let completed = '';
let releaseRequest = 0;
const el = id => document.getElementById(id);

function statusText() {
  if (completed) return completed;
  if (applying) return '正在更新…';
  if (checking) return '正在检查更新…';
  if (!status) return '尚未检查';
  const current = status.current ? `当前 v${status.current} · ` : '';
  if (!status.canUpdate) return current + (status.reasonText || '暂无可用更新');
  return current + `可更新至 v${status.latest}（${status.target.slice(0, 8)}）`;
}

function paint() {
  const text = statusText();
  const msg = el('systemUpdateMsg');
  if (msg) {
    msg.textContent = text;
    el('systemUpdateCheck').disabled = Boolean(checking || applying);
    el('systemUpdateApply').disabled = applying;
  }
  const overlay = el('releaseOverlay');
  if (!overlay) return;
  const apply = el('releaseApply');
  apply.disabled = Boolean(checking || applying || completed || !status?.canUpdate || !status.target);
  el('releaseTarget').textContent = text;
  const parts = [];
  if (release?.latest && release.hasUpdate) {
    parts.push(`GitHub 发布版 v${release.latest}`);
    const date = formatDate(release.publishedAt);
    if (date) parts.push(date);
  }
  if (status?.ref) parts.push(`跟踪分支 ${status.ref}`);
  el('releaseMeta').textContent = parts.join(' · ');
  el('releaseMeta').hidden = !parts.length;
  el('releaseTitle').textContent = '版本更新';
  const hint = el('releaseMsg');
  el('releaseRestartField').hidden = apply.disabled || !status?.canRestart;
  hint.textContent = apply.disabled || status.canRestart ? '' : '更新后请手动重启桥接。';
  if (!overlay.classList.contains('open')) return;
  const notes = el('releaseNotes');
  notes.replaceChildren();
  if (status?.notes) {
    const heading = document.createElement('h4');
    heading.textContent = '分支变更（最多 20 条）';
    const log = document.createElement('pre');
    log.textContent = status.notes;
    notes.append(heading, log);
  }
  if (release?.hasUpdate && release.notes) {
    const heading = document.createElement('h4');
    heading.textContent = `v${release.latest} 发布说明`;
    const body = document.createElement('div');
    notes.append(heading, body);
    void renderMarkdown(body, release.notes);
  }
}

async function refreshRelease(force = false) {
  const mine = ++releaseRequest;
  const result = await api('/api/system/release' + (force ? '?refresh=1' : '')).catch(() => null);
  if (mine !== releaseRequest || completed) return;
  if (result?.ok) release = result;
  const host = el('sidebarUpdateHost');
  if (host) {
    host.innerHTML = release?.hasUpdate ? tag('有更新', {
      type: 'primary', as: 'button', title: `新版本 v${release.latest}`, attrs: { id: 'sidebarUpdate' },
    }) : '';
  }
  paint();
}

async function checkUpdate() {
  if (checking || applying) return checking;
  completed = '';
  status = null;
  checking = api('/api/system/update').then(data => {
    if (!data || data.ok === false || (data.canUpdate && !data.target)) throw new Error(data?.error || '检查结果无效');
    status = data;
  }).catch(error => {
    status = { reasonText: `检查失败：${error.message}` };
  }).finally(() => {
    checking = null;
    paint();
  });
  paint();
  return checking;
}

function openUpdate() {
  setSwitch(el('releaseRestart'), false);
  openModal(el('releaseOverlay'));
  if (!completed && !applying) void checkUpdate();
  paint();
}

export async function waitForRestart(previousPid) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    try {
      const response = await fetch('/api/status', { cache: 'no-store', signal: AbortSignal.timeout(3000) });
      if (!response.ok) continue;
      const data = await response.json();
      if (data.bridgePid && data.bridgePid !== previousPid) return true;
    } catch { /* 重启期间连接会短暂断开。 */ }
  }
  return false;
}

async function applyUpdate() {
  if (applying || checking || completed || !status?.canUpdate || !status.target) return;
  const restart = status.canRestart && getSwitch(el('releaseRestart'));
  applying = true;
  paint();
  try {
    const result = await api('/api/system/update', 'POST', { target: status.target, ...(restart ? { restart: true } : {}) });
    if (!result?.ok) throw new Error(result?.error || '更新失败');
    completed = result.updated ? `已更新至 v${result.to}，重启桥接后生效` : '已是最新版本';
    status = null;
    release = null;
    releaseRequest++;
    el('sidebarUpdateHost')?.replaceChildren();
    if (restart && result.updated && !result.restartScheduled) completed = '更新完成，请手动重启桥接。' + (result.message || '');
    if (result.restartScheduled && result.bridgePid) {
      completed = '更新完成，正在等待桥接重启…';
      paint();
      completed = await waitForRestart(result.bridgePid)
        ? `已更新至 v${result.to}，桥接已重启。请刷新页面。`
        : '更新完成，尚未确认桥接重启，请查看控制中心。';
    }
    showConsoleToast(completed);
  } catch (error) {
    status = { reasonText: `更新失败：${error.message}。请重新检查。` };
  } finally {
    applying = false;
    paint();
  }
}

export function initReleaseNotes() {
  const overlay = el('releaseOverlay');
  if (!overlay) return;
  el('releaseRestartField').innerHTML = switchField({
    id: 'releaseRestart', label: '更新后自动重启桥接', hint: '重启会中断当前任务。关闭时需手动重启。',
  });
  el('releaseRestart').setAttribute('aria-labelledby', 'releaseRestart-label');
  bindSwitches(el('releaseRestartField'));
  const close = wireModal(overlay);
  el('releaseClose').addEventListener('click', close);
  el('releaseApply').addEventListener('click', applyUpdate);
  el('sidebarUpdateHost')?.addEventListener('click', event => {
    if (event.target.closest('#sidebarUpdate')) openUpdate();
  });
  return refreshRelease();
}

export function bindUpdateCard() {
  el('systemUpdateCheck').addEventListener('click', () => {
    void checkUpdate();
    void refreshRelease(true);
  });
  el('systemUpdateApply').addEventListener('click', openUpdate);
  if (!completed && !status) void checkUpdate();
  paint();
}

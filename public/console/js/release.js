// 系统新版本：侧栏版本号旁的「新版本」标签 + 更新弹窗。
//
// 分工：
//   · 版本号与「有没有新版本」来自 GET /api/system/release（后端读本仓库在 GitHub 的最新 Release，带缓存）；
//   · 标签、弹窗、正文渲染全部用内置组件（components/tag、components/modal、components/markdown），
//     不在这里拼一套自己的外观；
//   · 弹窗里的「更新」复用 POST /api/system/update（安全快进，不装依赖、不重启进程）。
//
// 这个模块只服务外壳（侧栏 + 骨架里的弹窗），不依赖任何页面，页面切换不会重装。

import { api } from './api.js';
import { showConsoleToast } from './ui.js';
import { tag } from '../components/tag/tag.js';
import { openModal, wireModal } from '../components/modal/modal.js';
import { renderMarkdown } from '../components/markdown/markdown.js';

function formatDate(value) {
  const stamp = Date.parse(String(value ?? ''));
  if (!Number.isFinite(stamp)) return '';
  return new Date(stamp).toLocaleDateString('zh-CN', { year: 'numeric', month: '2-digit', day: '2-digit' });
}

/**
 * 装配「新版本」标签与更新弹窗。没有新版本、或接口读不到时什么都不做。
 * @param {{ host?: Element | null, overlay?: Element | null }} [options]
 * @returns {Promise<{ refresh: () => Promise<void> } | null>}
 */
export async function initReleaseNotes({
  host = document.getElementById('sidebarUpdateHost'),
  overlay = document.getElementById('releaseOverlay'),
} = {}) {
  if (!host || !overlay) return null;

  const titleEl = overlay.querySelector('#releaseTitle');
  const metaEl = overlay.querySelector('#releaseMeta');
  const notesEl = overlay.querySelector('#releaseNotes');
  const msgEl = overlay.querySelector('#releaseMsg');
  const applyBtn = overlay.querySelector('#releaseApply');
  const closeBtn = overlay.querySelector('#releaseClose');

  let release = null;
  const setMsg = (text, tone = '') => {
    if (!msgEl) return;
    msgEl.textContent = text;
    msgEl.className = tone ? `modal-status ${tone}` : 'modal-status';
  };
  const close = wireModal(overlay);

  async function openNotes() {
    if (!release) return;
    setMsg('');
    if (titleEl) titleEl.textContent = release.latest ? `发现新版本 v${release.latest}` : '发现新版本';
    if (metaEl) {
      const parts = [`当前 v${release.current || '未知'}`];
      const published = formatDate(release.publishedAt);
      if (published) parts.push(`发布于 ${published}`);
      metaEl.textContent = parts.join(' · ');
    }
    if (applyBtn) {
      applyBtn.hidden = false;
      applyBtn.disabled = false;
    }
    if (notesEl) notesEl.replaceChildren();
    openModal(overlay);
    // 正文来自 GitHub 的 Release 说明（markdown），渲染组件负责清洗；没写说明时给一句人话。
    await renderMarkdown(notesEl, release.notes || '这个版本没有写更新说明。');
  }

  async function applyUpdate() {
    if (!applyBtn) return;
    applyBtn.disabled = true;
    setMsg('正在更新…');
    try {
      const result = await api('/api/system/update', 'POST');
      if (!result?.ok) {
        setMsg(result?.error || '更新失败', 'err');
        return;
      }
      if (result.updated) {
        setMsg(`已更新到 v${result.to}，重启桥接后生效`, 'ok');
        showConsoleToast('已更新，重启桥接后生效');
        // 更新完这一版就不再是「新版本」：标签撤掉，避免点进来还是同一份说明。
        host.replaceChildren();
        applyBtn.hidden = true;
      } else {
        setMsg('已经是最新版本', 'ok');
      }
    } catch (error) {
      setMsg(error?.message === '未授权' ? '未授权，请用启动日志里的链接重新打开控制台' : `更新失败：${error?.message ?? error}`, 'err');
    } finally {
      applyBtn.disabled = false;
    }
  }

  function paint() {
    if (!release?.hasUpdate) {
      host.replaceChildren();
      return;
    }
    host.innerHTML = tag('新版本', {
      type: 'primary',
      as: 'button',
      title: `新版本 v${release.latest}`,
      attrs: { id: 'sidebarUpdate' },
    });
    host.querySelector('#sidebarUpdate')?.addEventListener('click', () => { void openNotes(); });
  }

  async function refresh() {
    try {
      release = await api('/api/system/release');
    } catch {
      release = null; // 读不到发布信息不是错误：侧栏照常只显示版本号
    }
    paint();
  }

  applyBtn?.addEventListener('click', () => { void applyUpdate(); });
  closeBtn?.addEventListener('click', () => close());
  await refresh();
  return { refresh };
}

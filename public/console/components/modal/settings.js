import { modalHtml, openModal, wireModal } from './modal.js';
import { cardHtml } from '../card/card.js';
import { bindSwitches, renderFields } from '../form/form.js';
import { showConsoleToast } from '../../js/ui.js';

// 每页创建一次，打开时从最近一次保存的快照重新填值。关闭丢弃草稿。
export function settingsDialog({ id, title, sections, fill, save, reset }) {
  const shell = document.createElement('div');
  shell.innerHTML = modalHtml({
    id, title, wide: true,
    body: `<div class="card-stack">${sections.map((section, i) => cardHtml({
      variant: 'surface', headLevel: 4, title: section.title, description: section.description,
      body: `<div data-settings-section="${i}"></div>`,
    })).join('')}</div>`,
    footer: `<span class="modal-status" role="status"></span>
      ${reset ? '<button class="btn" type="button" data-settings-reset>恢复默认限制</button>' : ''}
      <button class="btn" type="button" data-modal-close>关闭</button>
      <button class="btn primary" type="button" id="${id}Save">保存</button>`,
  });
  const node = shell.firstElementChild;
  document.body.appendChild(node);
  const button = node.querySelector('#' + id + 'Save');
  const message = node.querySelector('[role="status"]');
  const body = node.querySelector('.modal-body');
  const restore = node.querySelector('[data-settings-reset]');
  const close = wireModal(node, { onBeforeClose: () => !button.disabled });
  sections.forEach(({ fields, columns = 2 }, i) => {
    renderFields(node.querySelector(`[data-settings-section="${i}"]`), fields, { columns });
  });
  bindSwitches(node);
  restore?.addEventListener('click', () => {
    reset();
    message.className = 'modal-status';
    message.textContent = '保存后恢复默认限制';
  });
  button.addEventListener('click', async () => {
    if (button.disabled) return;
    for (const input of body.querySelectorAll('input')) {
      if (!input.reportValidity()) return;
    }
    message.className = 'modal-status';
    message.textContent = '保存中…';
    button.disabled = body.inert = true;
    if (restore) restore.disabled = true;
    try {
      await save();
    } catch (error) {
      message.textContent = error?.message || '保存失败';
      message.className = 'modal-status err';
      return;
    } finally {
      button.disabled = body.inert = false;
      if (restore) restore.disabled = false;
    }
    close();
    showConsoleToast(title + '已保存');
  });
  return () => {
    message.textContent = '';
    fill(node);
    openModal(node);
    body.scrollTop = 0;
  };
}

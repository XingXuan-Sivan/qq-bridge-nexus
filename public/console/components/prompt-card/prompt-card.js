// 提示词卡片：说明在上、编辑器默认只读；下方按钮统一为「编辑内容 / 取消编辑」「保存」「还原」。
// 平台机制说明、语感提示词共用这一份结构，避免两处各写一套按钮与状态。
// `extraActions` 给调用方挂额外动作（如「插入骨架」），动作自己决定改不改正文。
import { esc } from '../../js/ui.js';
import { mountCodeEditor } from '../code-editor/code-editor.js';

function countText(value) {
  return String(value ?? '').length;
}

export function mountPromptCard(host, {
  title,
  hint = '',
  value = '',
  factory = '',
  language = 'markdown',
  height = '420px',
  extraActions = [],
  onSave = async () => {},
  onRestore = async () => {},
  onAction = async () => {},
} = {}) {
  if (!host) throw new Error('提示词卡片缺少宿主元素');
  host.innerHTML = `
    <h2>${esc(title || '提示词')}</h2>
    ${hint ? `<p class="meta">${hint}</p>` : ''}
    <div class="prompt-card-body" data-prompt-body></div>
    <div class="prompt-card-actions">
      <button class="btn primary" type="button" data-prompt-edit>编辑内容</button>
      <button class="btn" type="button" data-prompt-save disabled>保存</button>
      <button class="btn" type="button" data-prompt-restore>还原</button>
      ${extraActions.map((item) => `<button class="btn" type="button" data-prompt-action="${esc(item.id)}">${esc(item.label)}</button>`).join('')}
      <span class="meta" data-prompt-status role="status"></span>
    </div>
  `;
  const body = host.querySelector('[data-prompt-body]');
  const editButton = host.querySelector('[data-prompt-edit]');
  const saveButton = host.querySelector('[data-prompt-save]');
  const restoreButton = host.querySelector('[data-prompt-restore]');
  const status = host.querySelector('[data-prompt-status]');

  let current = String(value ?? '');
  let factoryText = String(factory ?? '');
  let editing = false;
  let busy = false;

  const editor = mountCodeEditor(body, {
    value: current,
    language,
    height,
    readOnly: true,
  });

  /** 状态行：`warn` 用红色——保存被拒时只写一行灰字，管理员会以为存上了。 */
  function setStatus(message, { warn = false } = {}) {
    status.textContent = String(message ?? '');
    status.classList.toggle('err', Boolean(warn) && Boolean(message));
  }

  function renderStatus() {
    const text = editor?.getValue?.() ?? current;
    const same = text === factoryText;
    setStatus(`${countText(text)} 字 · ${same ? '与出厂一致' : '与出厂不一致'}`);
  }

  function renderButtons() {
    editButton.textContent = editing ? '取消编辑' : '编辑内容';
    editButton.classList.toggle('primary', !editing);
    saveButton.disabled = !editing || busy;
    restoreButton.disabled = busy;
    for (const button of host.querySelectorAll('[data-prompt-action]')) button.disabled = busy;
    editor?.setReadOnly?.(!editing);
  }

  editButton.addEventListener('click', () => {
    if (busy) return;
    if (editing) {
      editor?.setValue?.(current);
      editing = false;
    } else {
      editing = true;
      editor?.focus?.();
    }
    renderStatus();
    renderButtons();
  });

  saveButton.addEventListener('click', async () => {
    if (busy || !editing) return;
    busy = true;
    setStatus('');
    renderButtons();
    try {
      const text = editor?.getValue?.() ?? current;
      await onSave(text);
      current = text;
      editing = false;
      renderStatus();
    } catch (error) {
      const message = String(error?.message ?? error);
      setStatus(message, { warn: true });
      // 结构错自带行号：光标落过去，管理员不用自己数。
      const line = Number((message.match(/第\s*(\d+)\s*行/) ?? [])[1]);
      if (line > 0) editor?.gotoLine?.(line);
    } finally {
      busy = false;
      renderButtons();
    }
  });

  restoreButton.addEventListener('click', async () => {
    if (busy) return;
    busy = true;
    setStatus('');
    renderButtons();
    try {
      const next = await onRestore();
      if (next && typeof next === 'object') {
        current = String(next.text ?? current);
        factoryText = String(next.factory ?? factoryText);
      }
      editor?.setValue?.(current);
      editing = false;
      renderStatus();
    } catch (error) {
      setStatus(error?.message ?? error, { warn: true });
    } finally {
      busy = false;
      renderButtons();
    }
  });

  for (const button of host.querySelectorAll('[data-prompt-action]')) {
    button.addEventListener('click', async () => {
      if (busy) return;
      busy = true;
      setStatus('');
      renderButtons();
      try {
        const next = await onAction(button.dataset.promptAction, { getValue: () => editor?.getValue?.() ?? current });
        if (typeof next === 'string') editor?.setValue?.(next);
        else if (next && typeof next === 'object' && next.text !== undefined) editor?.setValue?.(String(next.text));
        renderStatus();
      } catch (error) {
        setStatus(error?.message ?? error, { warn: true });
      } finally {
        busy = false;
        renderButtons();
      }
    });
  }

  renderStatus();
  renderButtons();

  return {
    getValue: () => editor?.getValue?.() ?? current,
    setValue(next) {
      current = String(next ?? '');
      editor?.setValue?.(current);
      renderStatus();
    },
    setFactory(next) {
      factoryText = String(next ?? '');
      renderStatus();
    },
    setStatus,
  };
}

// 「插件设置」弹窗：运行设置与市场工具开关。
//
// 这三件事原来挤在清单页的两张折叠卡里，页面因此又长又杂；现在统一收进一个弹窗，
// 结构与「会话详情」一致：上面一节一张卡（标题 + 说明 + 字段），底部关闭 / 保存。
import { api } from '../../js/api.js';
import { showConsoleToast } from '../../js/ui.js';
import { cardHtml } from '../../components/card/card.js';
import { bindSwitches, getSwitch, renderFields, setSwitch } from '../../components/form/form.js';
import { modalHtml, openModal, wireModal } from '../../components/modal/modal.js';
import { PLUGIN_SETTINGS_SECTIONS } from './fields.js';

/** 把 /api/plugins 里的配置节填回弹窗；正在编辑的输入框不覆盖。 */
function fill(node, data) {
  const fillSwitch = (id, value) => {
    const el = node.querySelector('#' + id);
    if (el) setSwitch(el, value);
  };
  const fillInput = (id, value) => {
    const el = node.querySelector('#' + id);
    if (el && el !== document.activeElement) el.value = value ?? '';
  };
  fillSwitch('pluginFilterInbound', data?.filters?.inbound === true);
  fillSwitch('pluginWatch', data?.watch === true);
  fillSwitch('pluginInstallEnabled', data?.install?.enabled !== false);
  fillSwitch('pluginMarketSearch', data?.market?.tools?.search !== false);
  fillSwitch('pluginMarketInstall', data?.market?.tools?.install === true);
  fillInput('pluginHookTimeout', data?.limits?.hookTimeoutMs);
  fillInput('pluginAppendLimit', data?.limits?.maxPromptAppendChars);
}

async function save(node) {
  const msg = node.querySelector('#pluginSettingsMsg');
  const saveButton = node.querySelector('#pluginSettingsSave');
  const read = (id) => node.querySelector('#' + id)?.value?.trim() ?? '';
  if (msg) msg.textContent = '保存中…';
  if (saveButton) saveButton.disabled = true;
  const patch = {
    filters: { inbound: getSwitch(node.querySelector('#pluginFilterInbound')) },
    watch: getSwitch(node.querySelector('#pluginWatch')),
    install: { enabled: getSwitch(node.querySelector('#pluginInstallEnabled')) },
    market: {
      tools: {
        search: getSwitch(node.querySelector('#pluginMarketSearch')),
        install: getSwitch(node.querySelector('#pluginMarketInstall')),
      },
    },
  };
  // 空输入不发：内核把 0 当越界并拒绝整份保存，留空应该表示「不改」。
  const timeoutRaw = read('pluginHookTimeout');
  const appendRaw = read('pluginAppendLimit');
  patch.limits = {};
  if (timeoutRaw !== '') patch.limits.hookTimeoutMs = Number(timeoutRaw);
  if (appendRaw !== '') patch.limits.maxPromptAppendChars = Number(appendRaw);
  try {
    const data = await api('/api/plugins/settings', 'PATCH', patch);
    if (msg) msg.textContent = data?.restartRequired ? '已保存，部分设置需重启后生效' : '已保存，立即生效';
    showConsoleToast('插件设置已保存');
  } catch (error) {
    if (msg) msg.textContent = `保存失败：${error?.message || '未知错误'}`;
  } finally {
    if (saveButton) saveButton.disabled = false;
  }
}

/** 打开设置弹窗。每次现建：字段值来自接口，重开就是重新读一遍。 */
export function openPluginSettings() {
  const shell = document.createElement('div');
  shell.innerHTML = modalHtml({
    id: 'pluginSettings',
    title: '插件设置',
    wide: true,
    body: `<div class="card-stack">${PLUGIN_SETTINGS_SECTIONS.map((section, index) => cardHtml({
      variant: 'surface',
      headLevel: 4,
      title: section.title,
      description: section.description,
      body: `<div data-plugin-settings="${index}"></div>`,
    })).join('')}</div>`,
    footer: '<span class="modal-status" id="pluginSettingsMsg"></span>'
      + '<button class="btn" type="button" data-modal-close>关闭</button>'
      + '<button class="btn primary" type="button" id="pluginSettingsSave">保存</button>',
  });
  const node = shell.firstElementChild;
  document.body.appendChild(node);
  wireModal(node);
  PLUGIN_SETTINGS_SECTIONS.forEach((section, index) => {
    const host = node.querySelector(`[data-plugin-settings="${index}"]`);
    if (!host) return;
    renderFields(host, section.fields, { columns: 2 });
    bindSwitches(host);
  });
  node.querySelector('#pluginSettingsSave').addEventListener('click', () => { save(node).catch(() => {}); });
  openModal(node);
  api('/api/plugins').then((data) => fill(node, data)).catch(() => {});
}

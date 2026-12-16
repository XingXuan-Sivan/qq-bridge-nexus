import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { cardHtml } from '/console/components/card/card.js';
import { dataTableHtml, initDataTables } from '/console/components/table/table.js';
import { confirmBox } from '/console/components/message-box/message-box.js';

const root = document.getElementById('runtime');
let timer, pending = Promise.resolve(), previous = '';

function bytes(n) {
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KiB';
  return (n / 1048576).toFixed(1) + ' MiB';
}

function progress(state) {
  if (state.phase !== '下载中') return state.phase;
  return '正在下载 ' + bytes(state.received) + ' / ' + bytes(state.size);
}

function render(state) {
  const disabled = state.busy ? ' disabled' : '';
  const detect = '<button class="btn" type="button" data-action="detect"' + disabled + '>重新检测</button>';
  const installing = state.action === 'install';
  const remove = state.installed && !installing
    ? '<button class="btn danger" type="button" data-action="uninstall"' + disabled + '>卸载工具</button>' : '';
  const install = state.canInstall && !installing
    ? '<button class="btn primary" type="button" data-action="install"' + disabled + '>'
      + (state.installed ? '重装工具' : '安装工具') + '</button>' : '';
  const cancel = installing ? '<button class="btn" type="button" data-action="cancel">取消安装</button>' : '';
  const version = state.version ? ' · ' + state.version : '';
  const label = state.ready ? '可用' : state.busy ? '暂不可用' : state.phase;
  const tag = '<span class="tag' + (state.ready ? ' tag--success' : '') + '">' + esc(label) + '</span>';
  const table = dataTableHtml({
    columns: ['处理能力', '用途', '工具状态'].map(label => ({ label })),
    rows: [
      ['视频抽帧', '按时间点或区间提取画面'],
      ['字幕与音轨', '提取文字字幕和音轨，转写需另配语音服务'],
      ['语音发送与试听', '检查时长、调整音量或统一响度'],
      ['插件调用', '生成缩略图、视频预览和标准音频'],
    ].map(([name, purpose]) => ({ cells: [name, purpose, tag] })),
    fit: true, pager: false, refresh: true, actions: detect + remove + install + cancel,
  });
  const summary = [state.platform, state.source].filter(Boolean).join(' · ') + version;
  const hint = state.canInstall ? '未检测到 FFmpeg 和 FFprobe，可在此安装托管工具。'
    : '请在插件配置中指定包含 FFmpeg 和 FFprobe 的本机目录，或使用系统环境。';
  const note = state.busy ? progress(state) : state.error || (!state.ready ? hint : '');
  root.innerHTML = cardHtml({ title: '音视频工具', body: table,
    description: esc(summary) + (note ? '<br><span data-progress>' + esc(note) + '</span>' : '') });
  initDataTables(root, { onRefresh: () => load() });
  root.querySelector('[data-action="detect"]').onclick = () => load('detect');
  const cancelButton = root.querySelector('[data-action="cancel"]');
  if (cancelButton) cancelButton.onclick = () => load('cancel');
  const button = root.querySelector('[data-action="install"]');
  if (button) button.onclick = async () => {
    const message = '将从 GitHub 下载 ' + bytes(state.size) + ' 的 FFmpeg 和 FFprobe 工具包。'
      + (state.installed ? '校验和自检通过后替换原托管版本，失败时保留原版本。' : '校验和自检通过后生效。');
    if (await confirmBox({ title: button.textContent, confirmText: state.installed ? '重装' : '安装', message })) {
      await load('install');
    }
  };
  const removeButton = root.querySelector('[data-action="uninstall"]');
  if (removeButton) removeButton.onclick = async () => {
    if (await confirmBox({ title: '卸载托管工具', danger: true, confirmText: '卸载',
      message: '仅删除插件托管的 FFmpeg 和 FFprobe，保留系统工具、指定目录和媒体文件。卸载后暂停自动下载。没有其他工具时，抽帧和语音试听等功能将不可用。' })) {
      await load('uninstall');
    }
  };
}

function load(action = 'state') {
  pending = pending.then(() => refresh(action));
  return pending;
}

async function refresh(action) {
  clearTimeout(timer);
  try {
    const state = await api('/plugin-api/media-av/' + action, action === 'state' ? 'GET' : 'POST');
    if (!state.ok) throw new Error(state.error || '无法读取工具状态');
    const key = JSON.stringify({ ...state, received: undefined });
    if (key !== previous) render(state);
    else if (state.busy) root.querySelector('[data-progress]').textContent = progress(state);
    previous = key;
    if (state.busy) timer = setTimeout(() => load(), 1500);
  } catch (error) {
    previous = '';
    root.innerHTML = cardHtml({ title: '音视频工具', description: esc(error.message),
      actions: '<button type="button" class="btn">重试</button>' });
    root.querySelector('button').onclick = () => load();
  }
}
load();

import { api } from '/console/js/api.js';
import { esc } from '/console/js/ui.js';
import { cardHtml } from '/console/components/card/card.js';
import { dataTableHtml, initDataTables } from '/console/components/table/table.js';
import { confirmBox } from '/console/components/message-box/message-box.js';

const root = document.getElementById('runtime');
let timer, pending = false, previous = '';

function render(state) {
  const disabled = state.busy ? ' disabled' : '';
  const detect = '<button class="btn" type="button" data-action="detect"' + disabled + '>重新检测</button>';
  const install = state.canInstall ? '<button class="btn primary" type="button" data-action="install"' + disabled + '>'
    + (state.source === '插件托管' ? '修复工具' : '安装托管工具') + '</button>' : '';
  const version = state.version ? ' · ' + state.version : '';
  const tag = '<span class="tag' + (state.ready ? ' tag--success' : '') + '">' + esc(state.phase) + '</span>';
  const table = dataTableHtml({
    columns: ['处理能力', '用途', '工具状态'].map(label => ({ label })),
    rows: [
      ['视频抽帧', '按时间点或区间提取画面'],
      ['字幕与音轨', '提取文字字幕和音轨，转写需另配语音服务'],
      ['语音发送与试听', '检查时长、调整音量或统一响度'],
      ['插件调用', '生成缩略图、视频预览和标准音频'],
    ].map(([name, purpose]) => ({ cells: [name, purpose, tag] })),
    fit: true, pager: false, refresh: true, actions: detect + install,
  });
  const summary = [state.platform, state.source].filter(Boolean).join(' · ') + version;
  const note = state.error || (state.busy ? '工具正在后台准备，原件引用和原生投递仍可使用。' : '');
  root.innerHTML = cardHtml({ title: '音视频工具', body: table,
    description: [summary, note].filter(Boolean).map(esc).join('<br>') });
  initDataTables(root, { onRefresh: () => load() });
  root.querySelector('[data-action="detect"]').onclick = () => load('detect');
  const button = root.querySelector('[data-action="install"]');
  if (button) button.onclick = async () => {
    const size = Math.ceil(state.size / 1048576);
    if (await confirmBox({ title: button.textContent, confirmText: '开始准备',
      message: '将从 GitHub 下载约 ' + size + ' MB 的工具包。校验和自检通过后生效，失败时保留原有工具。' })) {
      await load('install');
    }
  };
}

async function load(action = 'state') {
  if (pending) return;
  pending = true;
  clearTimeout(timer);
  try {
    const state = await api('/plugin-api/media-av/' + action, action === 'state' ? 'GET' : 'POST');
    if (!state.ok) throw new Error(state.error || '无法读取工具状态');
    const key = JSON.stringify(state);
    if (key !== previous) render(state);
    previous = key;
    if (state.busy) timer = setTimeout(() => load(), 1500);
  } catch (error) {
    previous = '';
    root.innerHTML = cardHtml({ title: '音视频工具', description: esc(error.message),
      actions: '<button type="button" class="btn">重试</button>' });
    root.querySelector('button').onclick = () => load();
  } finally {
    pending = false;
  }
}
load();

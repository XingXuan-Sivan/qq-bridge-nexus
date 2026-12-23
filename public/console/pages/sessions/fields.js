// 会话与审批：会话映射 / 审批提问 / 工作区三块用页内标签切换；表格统一走 dataTableHtml。
// 页面只留卡片与宿主，标签条、面板宿主、改名与工作区编辑的字段都在这里生成。

import { tabsHtml } from '../../components/tabs/tabs.js';

const TABS_HTML = tabsHtml({
  attr: 'data-sessions-tab',
  label: '会话与审批分段',
  items: [
    { id: 'sessions', label: '会话映射', count: 0 },
    { id: 'pending', label: '请求与审批', count: 0 },
    { id: 'workspaces', label: '工作区', count: 0 },
  ],
});

export const SESSIONS_FIELDS = {
  tabs: { html: TABS_HTML },
  access: {
    fields: [
      {
        name: 'accessBlock',
        type: 'custom',
        html: `
<div class="meta" id="globalAccessSummary" aria-live="polite">正在读取…</div>
<div class="access-columns">
  <section class="access-field">
    <div class="access-head">
      <span class="access-title">被动行为</span>
      <button type="button" class="field-switch" id="accessPassiveMode" role="switch" data-field="accessPassiveMode" aria-checked="true" data-on-label="白名单" data-off-label="黑名单">
        <span class="field-switch-track" aria-hidden="true"></span><span>白名单</span>
      </button>
    </div>
    <textarea id="accessPassiveEntries" rows="6" class="access-textarea" spellcheck="false" placeholder="qq:group:123456789&#10;qq:private:100001&#10;也可以写完整的 平台:类型:id，例如 qq:group:123456789"></textarea>
    <p class="field-hint">控制「别人发消息、@、私聊」是否唤醒并回复。每行一个会话，支持 <code>类型:id</code>（跟随当前平台）或 <code>平台:类型:id</code>；<b>白名单为空 = 全部拒绝，黑名单为空 = 全部允许</b>。owner 私聊始终放行。</p>
  </section>
  <section class="access-field">
    <div class="access-head">
      <span class="access-title">主动行为</span>
      <button type="button" class="field-switch" id="accessProactiveMode" role="switch" data-field="accessProactiveMode" aria-checked="true" data-on-label="白名单" data-off-label="黑名单">
        <span class="field-switch-track" aria-hidden="true"></span><span>白名单</span>
      </button>
    </div>
    <textarea id="accessProactiveEntries" rows="6" class="access-textarea" spellcheck="false" placeholder="qq:group:123456789&#10;qq:private:100001"></textarea>
    <p class="field-hint">控制「定时任务、主动冒泡」是否允许在该会话发生。每行一个会话，格式同上；<b>白名单为空 = 全部拒绝，黑名单为空 = 全部允许</b>。它不能绕过被动名单：被动没放行的会话，主动也不会进。</p>
  </section>
</div>
<p class="field-warn" id="accessWarning" hidden></p>`,
      },
    ],
  },
  sessionsPanel: { html: '<p class="meta">查看会话身份与运行状态。重命名会同步到执行体侧栏，可在「管理」中调整人格与唤醒条件。</p><div id="sessionList"></div>' },
  pendingPanel: { html: '<p class="meta">在这里通过或拒绝审批、回答提问。也可以在原会话中发送「答 #编号 回答内容」。</p><div id="pendingList"></div>' },
  workspacesPanel: {
    html: `<p class="meta">登记会话可用的目录。更改根目录仅影响新建会话，已有文件保留在原处。</p>
<div id="workspaceList"></div>`,
  },
  rename: {
    fields: [
      {
        name: 'sessionRenameInput',
        type: 'text',
        label: '标题',
        maxlength: 60,
        placeholder: '例如：群聊·喵喵屋｜星苒',
        hint: '最多 60 字，侧栏直接显示。',
      },
    ],
  },
};

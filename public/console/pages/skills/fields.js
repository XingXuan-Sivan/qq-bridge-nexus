// 技能页字段规格：主列表 + 添加技能弹窗（从仓库安装）。
// 所有控件走统一表单；技能内容只读：列表动作是查看 / 启停 / 更新 / 删除，没有编辑。
export const SKILLS_FIELDS = {
  main: {
    fields: [
      {
        name: 'skillsListHost',
        type: 'custom',
        span: 2,
        html: '<div id="skillsList">加载中…</div>',
      },
    ],
  },
  install: {
    fields: [
      {
        type: 'section',
        label: '从仓库安装',
        card: true,
      },
      {
        name: 'skillInstallNote',
        type: 'custom',
        span: 2,
        html: '<div class="meta">仓库地址：支持 owner/repo、https://github.com/owner/repo、…/tree/&lt;分支&gt;/&lt;子目录&gt;，以及 Gitee 仓库；按生态约定找根目录、skills/、dist/skills/ 下的 SKILL.md。</div>',
      },
      {
        name: 'skillInstallSource',
        type: 'text',
        span: 2,
        placeholder: '例如 vercel-labs/skills 或 https://github.com/owner/repo/tree/main/skills/foo',
        hint: '只读公开仓库；安装后会在列表里显示 owner/repo@短 sha，方便检查更新。',
      },
    ],
  },
};

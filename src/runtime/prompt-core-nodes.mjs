// 注册、回合选择和控制台共用节点声明，正文由运行时提供。
export const CORE_NODES = Object.freeze([
  // —— <notice> ——
  { id: 'notice.backfill', parent: 'notice', order: 10, label: '断线补收提示', profiles: ['wake'], fold: 'full' },
  { id: 'notice.token-notice', parent: 'notice', order: 20, label: '令牌抄错提醒', profiles: ['wake'], fold: 'full' },
  { id: 'notice.continuity', parent: 'notice', order: 10, label: '续接提示', profiles: ['continuity'], fold: 'full' },
  { id: 'notice.relay', parent: 'notice', order: 100, label: '管理员托付', profiles: ['wake'], fold: 'full' },
  { id: 'notice.scheduled', parent: 'notice', order: 110, label: '定时交代', profiles: ['wake'], fold: 'full' },
  { id: 'notice.scheduling', parent: 'notice', order: 500, label: '调度交代', profiles: ['wake'], fold: 'full' },

  // —— <identity> ——
  { id: 'identity.role', parent: 'identity', order: 100, label: '当前角色', profiles: ['wake'], fold: 'full' },
  { id: 'identity.who', parent: 'identity', order: 110, label: '你的身份', profiles: ['wake'], fold: 'full' },
  { id: 'identity.session-token', parent: 'identity', order: 120, label: '会话令牌', profiles: ['wake'], fold: 'full' },
  { id: 'identity.initial-prompt', parent: 'identity', order: 130, label: '初始提示词', profiles: ['wake'], fold: 'full' },

  { id: 'persona', parent:null, order:30, label:'人格卡', profiles:['wake'], fold:'custom', requestSystem:true },
  { id: 'mechanics', parent:null, order:145, label:'平台提示词', profiles:['wake'], fold:'auto', requestSystem:true },
  { id: 'style', parent:null, order:148, label:'行为提示词', profiles:['wake'], fold:'auto', requestSystem:true },

  // —— <safety> ——
  { id: 'safety', parent: null, order: 100, label: '能力边界', profiles: ['wake'], fold: 'full', required: true },

  // —— <situation> ——
  { id: 'situation.now', parent: 'situation', order: 100, label: '当前时间', profiles: ['context'], fold: 'full' },
  { id: 'situation.state', parent: 'situation', order: 190, label: '当前状态', profiles: ['wake'], fold: 'full' },
  { id: 'situation.wake', parent: 'situation', order: 200, label: '唤醒信息', profiles: ['wake'], fold: 'full' },
  { id: 'situation.participation', parent: 'situation', order: 230, label: '在场', profiles: ['wake'], fold: 'full' },
  { id: 'situation.sticker-nudge', parent: 'situation', order: 240, label: '表情包提醒', profiles: ['wake', 'continuity'], fold: 'full' },

  // —— <snapshot> ——
  { id: 'snapshot.messages', parent: 'snapshot', order: 900, label: '消息快照', profiles: ['wake'], fold: 'full' },
  { id: 'snapshot.media', parent: 'snapshot', order: 1000, label: '媒体', profiles: ['wake'], fold: 'full' },

  // —— <resources> ——
  { id: 'resources.skills', parent: 'resources', order: 160, label: '技能', profiles: ['wake'], fold: 'full' },
  { id: 'resources.stickers', parent: 'resources', order: 170, label: '表情包', profiles: ['wake', 'continuity'], fold: 'auto' },

  // —— <actions> ——
  { id: 'actions', parent: null, order: 100, label: '动作', profiles: ['wake'], fold: 'full', required: true, sectionAttrs: true },
  { id: 'actions.turn', parent: 'actions', order: 90, label: '回合', profiles: ['wake'], fold: 'full' },
  { id: 'actions.list', parent: 'actions', order: 95, label: '动作清单', profiles: ['wake'], fold: 'full' },
  { id: 'actions.outbox', parent: 'actions', order: 150, label: '待发', profiles: ['wake'], fold: 'full' },
].map(Object.freeze));

export const CORE_NODE_IDS = Object.freeze(CORE_NODES.map((node) => node.id));

const systemIds = new Set(CORE_NODES.filter(n => n.requestSystem).map(n => n.id));
export function supportsRequestSystem(node) {
  return node.owner === 'core' && systemIds.has(node.id);
}

export function coreNodeDefinitions(renderers) {
  return CORE_NODES.map(({id, parent, order, label, profiles, fold, required}) => {
    const render = renderers[id];
    if (typeof render !== 'function') throw new Error(`缺少核心节点正文 ${id}`);
    return { id, parent, order, label, required, when:{ profiles }, delivery:{ fold }, render,
      ...(id === 'persona' && { deliver:({text}) => text.trim() ? 'full' : 'omit' }),
      ...(id === 'actions' && { sectionAttrs: ctx => ({mode:ctx.promptVars?.['act.mode'] ?? 'full'}) }),
    };
  });
}

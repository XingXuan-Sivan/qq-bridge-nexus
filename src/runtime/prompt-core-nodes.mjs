// 核心节点的目录（P0）：旧 26 个块 → 28 个节点。
//
// 这里只放结构与声明，不放 render：render 仍在 bridge 里按上下文闭包生成。
// 目的：把 id/parent/order/标签/档案/投递策略/required 固定成可测数据，
// 避免 bridge 接线时再猜一遍；接线完成后由注册表消费这张表。

export const CORE_NODES = Object.freeze([
  // —— <notice> ——
  { id: 'notice.backfill', parent: 'notice', order: 10, label: '断线补收提示', profiles: ['wake'], fold: 'full' },
  { id: 'notice.token-notice', parent: 'notice', order: 20, label: '令牌抄错提醒', profiles: ['wake'], fold: 'full' },
  { id: 'notice.persona-refresh', parent: 'notice', order: 30, label: '人格卡已更新', profiles: ['wake'], fold: 'custom', required: false },
  { id: 'notice.continuity', parent: 'notice', order: 10, label: '续接提示', profiles: ['continuity'], fold: 'full' },
  { id: 'notice.relay', parent: 'notice', order: 100, label: '管理员托付', profiles: ['wake'], fold: 'full' },
  { id: 'notice.scheduled', parent: 'notice', order: 110, label: '定时交代', profiles: ['wake'], fold: 'full' },
  { id: 'notice.scheduling', parent: 'notice', order: 500, label: '调度交代', profiles: ['wake'], fold: 'full' },

  // —— <identity> ——
  { id: 'identity.role', parent: 'identity', order: 100, label: '当前角色', profiles: ['wake'], fold: 'full' },
  { id: 'identity.who', parent: 'identity', order: 110, label: '你的身份', profiles: ['wake'], fold: 'full' },
  { id: 'identity.session-token', parent: 'identity', order: 120, label: '会话令牌', profiles: ['wake'], fold: 'full' },
  { id: 'identity.initial-prompt', parent: 'identity', order: 130, label: '初始提示词', profiles: ['wake'], fold: 'full' },

  // —— <safety> ——
  { id: 'safety', parent: null, order: 100, label: '能力边界', profiles: ['wake'], fold: 'full', required: true },

  // —— <situation> ——
  { id: 'situation.now', parent: 'situation', order: 100, label: '当前时间', profiles: ['context'], fold: 'full' },
  { id: 'situation.proactivity', parent: 'situation', order: 150, label: '积极性', profiles: ['wake'], fold: 'full' },
  { id: 'situation.state', parent: 'situation', order: 190, label: '当前状态', profiles: ['wake'], fold: 'full' },
  { id: 'situation.wake', parent: 'situation', order: 200, label: '唤醒信息', profiles: ['wake'], fold: 'full' },
  { id: 'situation.participation', parent: 'situation', order: 230, label: '在场', profiles: ['wake'], fold: 'full' },
  { id: 'situation.sticker-nudge', parent: 'situation', order: 240, label: '表情包提醒', profiles: ['wake', 'continuity'], fold: 'full' },

  // —— <people>（原 <memory> 唯一孩子，升顶层）——
  { id: 'people', parent: null, order: 100, label: '在场人物', profiles: ['wake'], fold: 'full' },

  // —— <snapshot> ——
  { id: 'snapshot.messages', parent: 'snapshot', order: 900, label: '消息快照', profiles: ['wake'], fold: 'full' },
  { id: 'snapshot.media', parent: 'snapshot', order: 1000, label: '媒体', profiles: ['wake'], fold: 'full' },

  // —— <resources> ——
  { id: 'resources.skills', parent: 'resources', order: 160, label: '技能', profiles: ['wake'], fold: 'full' },
  { id: 'resources.stickers', parent: 'resources', order: 170, label: '表情包', profiles: ['wake', 'continuity'], fold: 'auto' },
  { id: 'resources.sticker-hint', parent: 'resources', order: 171, label: '表情包实时提醒', profiles: ['wake', 'continuity'], fold: 'full' },

  // —— <actions> ——
  { id: 'actions', parent: null, order: 100, label: '动作', profiles: ['wake'], fold: 'full', required: true, sectionAttrs: true },
  { id: 'actions.turn', parent: 'actions', order: 90, label: '回合', profiles: ['wake'], fold: 'full' },
  { id: 'actions.list', parent: 'actions', order: 95, label: '动作清单', profiles: ['wake'], fold: 'full' },
  { id: 'actions.outbox', parent: 'actions', order: 150, label: '待发', profiles: ['wake'], fold: 'full' },
].map(Object.freeze));

export const CORE_NODE_IDS = Object.freeze(CORE_NODES.map((node) => node.id));

export function coreNodeTable() {
  return CORE_NODES;
}

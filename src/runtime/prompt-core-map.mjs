// 旧 core-* 块 → 新节点路径。只在 T3 接线期使用；旧注册表删除后这份映射也删除。
// 26 条，覆盖 registerCoreBlocks() 当前注册的全部块；平台资产 mechanics/style 不在
// core-nodes 目录里（它们由平台拥有），映射单独标注。
export const CORE_BLOCK_NODE_MAP = Object.freeze({
  'core-backfill-notice': 'notice.backfill',
  'core-token-notice': 'notice.token-notice',
  'core-persona-refresh': 'notice.persona-refresh',
  'core-safety': 'safety',
  'core-role': 'identity.role',
  'core-identity': 'identity.who',
  'core-token': 'identity.session-token',
  'core-initial-prompt': 'identity.initial-prompt',
  'core-mechanics': 'mechanics',
  'core-style': 'style',
  'core-proactivity': 'situation.proactivity',
  'core-outbox': 'actions.outbox',
  'core-skills': 'resources.skills',
  'core-stickers': 'resources.stickers',
  'core-continuity': 'notice.continuity',
  'core-state': 'situation.state',
  'core-wake-info': 'situation.wake',
  'core-people': 'people',
  'core-participation': 'situation.participation',
  'core-turn': 'actions.turn',
  'core-actions': 'actions.list',
  'core-owner-relay': 'notice.relay',
  'core-scheduled': 'notice.scheduled',
  'core-snapshot': 'snapshot.messages',
  'core-now': 'situation.now',
  'core-sticker-nudge': 'situation.sticker-nudge',
});

export function mapCoreBlockId(legacyId) {
  return CORE_BLOCK_NODE_MAP[legacyId] ?? null;
}

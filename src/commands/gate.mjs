// 命令闸门：注册表判定之后，只剩「回复什么」这一层文案。
//
// 判定（权限、能力、会话类型、关闭状态）全部在 registry.judge 里；这里不查配置、不认识
// 具体命令，文案按「每种拒绝原因一句」统一：权限看档位，能力带上缺的那一项。

import { renderHelp } from './help.mjs';

const TEXTS = Object.freeze({
  disabled: '这条命令已在控制台关闭。',
  scope: '这条命令不适用于当前会话类型。',
  channel: '管理通道未启用。',
  admin: '这条命令仅管理员可用。',
  owner: '这条命令仅所有者可用。',
  capability: (cap) => `缺少执行这条命令所需的能力（${cap}）。`,
  failed: '命令执行失败：',
});

/** 会改变权限/沙箱/预设/运行状态的斜杠命令：桥接接管或拒绝，**绝不**透传给执行体。 */
export const PRIVILEGED_SLASH = new Set([
  'permission', 'permissions', 'sandbox', 'approval', 'preset', 'presets',
  'agent', 'yolo', 'mode', 'level', 'plan', 'goal', 'model', 'export',
]);

/** 特权斜杠在群里只说「去私聊」，在私聊才把它当成管理命令。 */
export function blockedSlashNotice(kind) {
  return kind === 'group'
    ? '这条命令由控制台管理，不会把它转交给执行体；需要时请在与机器人的私聊里使用。'
    : '这条命令由控制台管理，不会把它转交给执行体。';
}

export function createCommandGate({ registry, adminEnabled = true, audit = null }) {
  const channelOpen = () => (typeof adminEnabled === 'function' ? adminEnabled() : adminEnabled !== false);

  /** 整棵树（只含当前身份可用的命令），给 `/help` 与命令注册表的单条帮助用。 */
  function describe(ctx = {}) {
    const { title, lines } = renderHelp(registry.list(), { ctx });
    return [title, ...lines].join('\n') || title;
  }

  async function route(text, ctx = {}) {
    // 管理通道关闭时，有权也不行；这一步在落库/执行前拦，交给注册表判就晚了。
    const hit = registry.match(text);
    if (hit && !channelOpen() && registry.effectivePermission(hit.node.id) !== 'all') {
      return { action: 'reply', text: TEXTS.channel, matchedId: hit.node.id };
    }
    const answer = await registry.dispatch(text, ctx);
    if (!answer.handled) {
      // 注册表不认的斜杠：特权命令在这里被拦下，其余照旧交给执行体。
      const name = /^\/([a-z][a-z0-9_-]*)/i.exec(String(text ?? '').trim())?.[1]?.toLowerCase();
      if (name && PRIVILEGED_SLASH.has(name)) {
        audit?.append?.('slash.blocked', { name });
        return { action: 'reply', text: blockedSlashNotice(ctx.kind) };
      }
      return { action: 'chat' };
    }
    if (answer.denied) {
      if (answer.reason === 'scope') return { action: 'reply', text: TEXTS.scope, matchedId: answer.matchedId };
      if (answer.reason === 'capability') {
        return { action: 'reply', text: TEXTS.capability(answer.cap ?? '?'), matchedId: answer.matchedId };
      }
      if (answer.reason === 'permission') {
        // 档位决定文案：管理员档与所有者档各一句，群里私聊一致（判定只看身份，不看会话类型）。
        const tier = registry.effectivePermission(answer.matchedId);
        return { action: 'reply', text: tier === 'owner' ? TEXTS.owner : TEXTS.admin, matchedId: answer.matchedId };
      }
      return { action: 'reply', text: TEXTS.disabled, matchedId: answer.matchedId };
    }
    if (answer.group) {
      const { title, lines } = renderHelp(registry.list(), { rootId: answer.group, ctx });
      return { action: 'reply', text: [title, ...lines].join('\n'), matchedId: answer.matchedId };
    }
    if (answer.error) return { action: 'reply', text: `${TEXTS.failed}${answer.error?.message ?? answer.error}`, matchedId: answer.matchedId };
    const result = answer.result;
    if (result === false) return { action: 'chat' };
    const reply = typeof result === 'string' ? result : result?.text;
    // 没有回执也算处理完：命令已经执行过，不能再让这条消息落到模型。
    return reply ? { action: 'reply', text: reply, matchedId: answer.matchedId } : { action: 'done', matchedId: answer.matchedId };
  }

  return { route, describe };
}

// 人物插件：提供提示词节点、命令、工具与控制台页；事件只用来记账，不参与措辞。
import { createPeopleStore } from './store.mjs';
import { renderPeople } from './render.mjs';
import { registerCommands } from './commands.mjs';
import { registerActions } from './actions.mjs';
import { registerConsoleRoutes } from './routes.mjs';

let store = null;
let pluginCtx = null;
let lastPruneAt = 0;

export async function activate(ctx) {
  if (ctx.config?.enabled !== true) {
    ctx.log('people 插件默认关闭；在插件配置里启用后再加载');
    return;
  }
  if (!ctx.platforms.includes('qq')) {
    ctx.log('people 只支持 qq 平台，当前没有启用的 QQ 用户实例');
    return;
  }
  store = createPeopleStore(ctx);
  pluginCtx = ctx;
  store.migrateFromCore();

  ctx.prompt.register({
    id: 'people',
    parent: null,
    label: '在场人物',
    when: { profiles: ['wake'] },
  });

  ctx.prompt.register({
    id: 'people.presence',
    parent: 'people',
    label: '在场人物',
    when: { profiles: ['wake'] },
    render: ({ participants, sessionKey }) => renderPeople(store, { participants, sessionKey, config: ctx.config }),
  });

  registerCommands(ctx, store);
  registerActions(ctx, store);
  registerConsoleRoutes(ctx, store);
  return { hooks: { onEvent } };
}

export function onEvent(event) {
  if (!store || !event) return;
  if (event.type === 'message.received') {
    store.observeMessage({ sender: event.data.author, sessionKey: event.sessionKey });
    const days = Number(pluginCtx?.config?.pruneListedAfterDays) || 0;
    if (days > 0 && Date.now() - lastPruneAt > 3600000) {
      lastPruneAt = Date.now();
      const removed = store.pruneListed(days);
      if (removed) pluginCtx.log(`people：按保留策略清理 ${removed} 条只见过、无记录的人物`);
    }
    return;
  }
  if (event.type.startsWith('member.')) observeMember(event);
}

function observeMember(event) {
  const member = event.data.member;
  if (!member?.id) return;
  const result = store.recordMemberEvent({
    type: event.type,
    sessionKey: event.sessionKey,
    at: Date.parse(event.observedAt),
    member: { id: member.id, displayName: member.name, card: member.card },
  });
  if (!result || !event.sessionKey) return;
  const config = pluginCtx?.config ?? {};
  if (event.type === 'member.joined') {
    const wakeOn = Array.isArray(config.joinEvents?.wakeOn) ? config.joinEvents.wakeOn : [];
    if (config.joinEvents?.wake === true && wakeOn.includes(result.category)) requestWake(event.sessionKey);
  } else if (event.type === 'member.left' && config.leaveEvents?.wake === true) {
    requestWake(event.sessionKey);
  }
}

function requestWake(sessionKey) {
  // 事实由宿主写进会话流；是否打断模型由插件决定，两者不互相代替。
  Promise.resolve(pluginCtx?.wake?.request?.({ sessionKey, reason: 'memberEvent' })).catch(() => {});
}

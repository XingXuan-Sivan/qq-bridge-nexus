// 人物插件 P1 骨架：默认关闭（config.enabled），启用后提供提示词节点、命令与工具。
// 旧 state/social/people.json 的迁移与核心人物接线删除在 P2，本阶段不改核心行为。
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
  return { hooks: { onInbound, onPlatformEvent } };
}

export async function onInbound(payload) {
  if (!store) return;
  store.observeMessage({ sender: payload?.sender, sessionKey: payload?.key });
  const days = Number(pluginCtx?.config?.pruneListedAfterDays) || 0;
  if (days > 0 && Date.now() - lastPruneAt > 3600000) {
    lastPruneAt = Date.now();
    const removed = store.pruneListed(days);
    if (removed) pluginCtx.log(`people：按保留策略清理 ${removed} 条只见过、无记录的人物`);
  }
}

export async function onPlatformEvent(event) {
  if (!store) return;
  const id = event?.member?.id;
  if (!id) return;
  const result = store.recordMemberEvent(event);
  if (!result) return;
  const name = event.member.displayName || event.member.card || event.member.id;
  if (event.type === 'member.joined' && result.isNew) {
    return { streamText: `[加入] ${name}（${event.member.id}）加入了本会话` };
  }
  if (event.type === 'member.left') {
    return { streamText: `[离开] ${name}（${event.member.id}）离开了本会话` };
  }
}

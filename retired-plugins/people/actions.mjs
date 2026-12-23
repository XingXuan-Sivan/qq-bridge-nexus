function reply(text, isError = false) {
  return { content: [{ type: 'text', text }], isError };
}

function personText(person) {
  const name = person.preferredName || person.alias || person.displayName || '（未命名）';
  return `${name}（${person.qq}）${person.level ? ` · ${person.level}` : ''}`;
}

export function registerActions(ctx, store) {
  const z = ctx.actions.schema;
  ctx.actions.register({
    key: 'get_member',
    label: '群成员',
    summary: '人物库的成员与档案读写。',
    ops: [
      {
        op: 'get_active_members',
        requires: [],
        label: '最近活跃成员',
        summary: '按最近出现时间列人物库成员。',
        params: { query: z.string().max(40).optional() },
        run: ({ query }) => {
          const list = store.list(query ?? '').slice(0, 20);
          if (!list.length) return reply('人物库里还没有成员。');
          return reply(list.map(personText).join('\n'));
        },
      },
      {
        op: 'cross_group_presence',
        requires: [],
        label: '跨群在场查询',
        summary: '在插件配置允许的目标群里查询某人的成员状态。',
        params: {
          targetGroupId: z.string().regex(/^[1-9]\d{0,11}$/).describe('目标群号'),
          userId: z.string().regex(/^[1-9]\d{0,11}$/).describe('要查的平台用户 id'),
        },
        run: ({ targetGroupId, userId }) => {
          const allowed = new Set((ctx.config?.crossGroupTargets ?? []).map(String));
          if (!allowed.has(String(targetGroupId))) return reply('目标群不在插件的跨群白名单里', true);
          const presence = store.presenceOf(userId, targetGroupId);
          if (!presence) return reply(`没有 ${userId} 在群 ${targetGroupId} 的记录。`);
          const state = presence.status === 'member' ? '在群里' : '已不在群里';
          return reply(`${userId} 在群 ${targetGroupId}：${state}`);
        },
      },
      {
        op: 'get_person',
        requires: [],
        label: '看人物档案',
        summary: '按平台用户 id 取称呼、程度与备注。',
        params: { userId: z.string().min(1).max(32) },
        run: ({ userId }) => {
          const person = store.getPerson(userId);
          if (!person) return reply('人物库里没有这个人。', true);
          const notes = (person.notes ?? []).filter((note) => note.shareStatus !== 'private');
          return reply([personText(person), notes.length ? notes.map((n) => `- ${n.text}`).join('\n') : '备注：无'].join('\n'));
        },
      },
      {
        op: 'note_person',
        requires: [],
        label: '记一笔',
        summary: '给某个人物加一条公开备注。',
        params: { userId: z.string().min(1).max(32), text: z.string().min(1).max(120) },
        run: ({ userId, text }) => {
          const note = store.addNote(userId, text, { visibility: 'public' });
          return note ? reply(`已记下：${note.text}`) : reply('没找到这个人，或备注为空。', true);
        },
      },
    ],
  });
}

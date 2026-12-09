const LEVELS = new Set(['listed', 'observed', 'talked', 'familiar']);

function splitArg(arg) {
  const text = String(arg ?? '').trim();
  if (!text) return { first: '', rest: '' };
  const index = text.search(/\s/);
  return index < 0
    ? { first: text, rest: '' }
    : { first: text.slice(0, index), rest: text.slice(index).trim() };
}

function personLine(person) {
  const name = person.preferredName || person.alias || person.displayName || '（未命名）';
  const notes = (person.notes ?? []).filter((note) => note.shareStatus !== 'pending').length;
  return `${name}（${person.qq}）${person.level ? ` · ${person.level}` : ''}${notes ? ` · ${notes} 条备注` : ''}`;
}

export function registerCommands(ctx, store) {
  const config = () => ctx.config ?? {};

  ctx.commands.register({
    path: ['people'],
    help: '人物库：列表或按称呼/用户 id 搜索',
    args: '[关键词]',
    permission: 'admin',
    handler: ({ arg }) => {
      const list = store.list(arg);
      if (!list.length) return { text: '人物库里没有匹配的人。' };
      return { text: [`共 ${store.stats().people} 人，匹配 ${list.length}：`, ...list.map((p) => `- ${personLine(p)}`)].join('\n') };
    },
  });

  ctx.commands.register({
    path: ['whois'],
    help: '看某人的档案、备注与认识程度',
    args: '<用户 id>',
    permission: 'admin',
    handler: ({ arg }) => {
      const person = store.getPerson(splitArg(arg).first);
      if (!person) return { text: '人物库里没有这个人。' };
      const showPrivate = config().whois?.showPrivateNotes === true;
      const notes = (person.notes ?? []).filter((note) => showPrivate || note.shareStatus !== 'private');
      return {
        text: [
          personLine(person),
          person.alias ? `别名：${person.alias}` : '',
          person.preferredName ? `偏好称呼：${person.preferredName}` : '',
          notes.length ? `备注：\n${notes.map((note) => `- ${note.text}`).join('\n')}` : '备注：无',
        ].filter(Boolean).join('\n'),
      };
    },
  });

  ctx.commands.register({
    path: ['note', 'add'],
    help: '给某人加一条备注',
    args: '<用户 id> <备注>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      if (!first || !rest) return { text: '用法：/note add <用户 id> <备注>' };
      const note = store.addNote(first, rest, { visibility: 'public' });
      return { text: note ? `已记下：${note.text}` : '没找到这个人，或备注为空。' };
    },
  });

  ctx.commands.register({
    path: ['person', 'name'],
    help: '设置显示名（也可是群名片）',
    args: '<用户 id> <名称>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      if (!first || !rest) return { text: '用法：/person name <用户 id> <名称>' };
      const person = store.updatePerson(first, { displayName: rest });
      return { text: person ? `${person.qq} 现在叫「${person.displayName}」。` : '没找到这个人。' };
    },
  });

  ctx.commands.register({
    path: ['person', 'prefer'],
    help: '这个人喜欢被怎么称呼 / 什么语气',
    args: '<用户 id> <偏好文字>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      if (!first || !rest) return { text: '用法：/person prefer <用户 id> <偏好文字>' };
      const person = store.updatePerson(first, { preferred: rest });
      return { text: person ? `记下了：对 ${person.qq} 用「${person.preferred}」。` : '没找到这个人。' };
    },
  });

  ctx.commands.register({
    path: ['person', 'alias'],
    help: '设置称呼别名',
    args: '<用户 id> <别名>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      if (!first || !rest) return { text: '用法：/person alias <用户 id> <别名>' };
      const person = store.updatePerson(first, { aliases: [rest] });
      return { text: person ? `${person.qq} 的别名：${person.aliases.join('、')}` : '没找到这个人。' };
    },
  });

  ctx.commands.register({
    path: ['person', 'forget'],
    help: '彻底忘掉这个人',
    args: '<用户 id>',
    permission: 'admin',
    handler: ({ arg }) => ({ text: store.deletePerson(arg) ? '已忘掉。' : '没找到这个人。' }),
  });

  ctx.commands.register({
    path: ['note', 'del'],
    help: '删除一条笔记',
    args: '<用户 id> <笔记 id>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      if (!first || !rest) return { text: '用法：/note del <用户 id> <笔记 id>' };
      return { text: store.deleteNote(first, rest) ? '笔记已删。' : '没找到这条笔记。' };
    },
  });

  ctx.commands.register({
    path: ['review'],
    help: '待共享审核的笔记',
    args: '',
    permission: 'admin',
    handler: () => {
      const pending = store.pendingNotes();
      if (!pending.length) return { text: '没有待审核的笔记。' };
      return { text: pending.map(({ person, note }) => `${note.id}｜${person.displayName || person.qq}｜${note.text}`).join('\n') };
    },
  });

  for (const [verb, approve] of [['approve', true], ['reject', false]]) {
    ctx.commands.register({
      path: ['share', verb],
      help: approve ? '通过一条共享笔记' : '拒绝一条共享笔记',
      args: '<笔记 id>',
      permission: 'admin',
      handler: ({ arg }) => ({ text: store.reviewNote(arg, approve) ? (approve ? '已通过。' : '已拒绝。') : '没找到这条笔记。' }),
    });
  }

  ctx.commands.register({
    path: ['person', 'level'],
    help: '设置认识程度（listed/observed/talked/familiar）',
    args: '<用户 id> <程度>',
    permission: 'admin',
    handler: ({ arg }) => {
      const { first, rest } = splitArg(arg);
      const level = rest.trim();
      if (!LEVELS.has(level)) return { text: '程度只能是 listed/observed/talked/familiar。' };
      const person = store.updatePerson(first, { level });
      return { text: person ? `${person.qq} 现在标记为 ${level}。` : '没找到这个人。' };
    },
  });
}

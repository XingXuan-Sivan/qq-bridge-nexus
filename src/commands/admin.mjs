// 管理命令：人物档案、审批、审计、紧急关闭、代为发言。
//
// 每条命令只写自己的 handler；匹配、权限、关闭状态、帮助正文由注册表统一处理。
// 命令内部不再判断「是不是 owner」——那是命令申报的权限档。

const QQ_RE = /^\d{1,12}$/;
const LEVELS = ['listed', 'observed', 'talked', 'familiar'];
const PREF_KEYS = ['teasing', 'proactiveChat', 'poke', 'recallPast'];

function use(text) {
  return { text };
}

/**
 * @param {object} deps
 * @param {object} deps.people
 * @param {object} deps.audit
 * @param {object} deps.approvals
 * @param {() => string} deps.statusText
 * @param {(qq: string) => string} deps.whoisText
 * @param {() => string} deps.reviewText
 * @param {(reason: string) => Promise<{ok:boolean, error?:string}>} deps.onPanic
 * @param {(groupId: string, text: string) => Promise<string>} deps.say
 */
export function createAdminCommands({ people, audit, approvals, statusText, whoisText, reviewText, onPanic, say }) {
  const commands = [];

  commands.push({ path: ['status'], help: '运行概览：会话权限分布、待审批、人物库、审计链', permission: 'admin', handler: () => ({ text: statusText() }) });

  commands.push({
    path: ['approvals'],
    help: '查看待审批；在会话里回复「通过 #编号」/「拒绝 #编号」',
    permission: 'admin',
    capabilities: ['approve'],
    handler: () => {
      const list = approvals.list({ state: 'pending' });
      if (!list.length) return use('没有待审批。');
      return use(list.map((e) => `#${e.id} ${e.key} 工具 ${e.toolName}（${Math.max(0, Math.round((e.expiresAt - Date.now()) / 1000))} 秒后超时）`).join('\n'));
    },
  });

  commands.push({
    path: ['audit'],
    help: '查看最近的管理审计记录（哈希链）',
    args: '[条数]',
    permission: 'admin',
    handler: ({ arg }) => {
      const count = Number(String(arg ?? '').trim());
      const rows = audit.tail(Number.isFinite(count) && count > 0 ? Math.min(50, Math.floor(count)) : 10);
      const verified = audit.verify();
      return use([
        `审计哈希链：${verified.ok ? '完整' : `第 ${verified.brokenAt} 行起不一致（可能被改动）`}`,
        ...rows.map((r) => `${r.time?.slice(5, 16) ?? ''} ${r.event} ${r.source ?? r.origin ?? ''} ${r.key ?? ''}`.replace(/\s+/g, ' ').trim()),
      ].join('\n'));
    },
  });

  commands.push({
    path: ['panic'],
    help: '紧急关闭：放掉正在跑的会话',
    permission: 'owner',
    handler: async () => {
      const result = await onPanic?.('panic');
      if (!result) return use('当前不支持紧急关闭。');
      return use(result.ok ? '已紧急关闭。' : `紧急关闭失败：${result.error}（请直接停止桥接进程）`);
    },
  });

  commands.push({
    path: ['whois'],
    help: '看某个 QQ 的人物档案',
    args: '<QQ>',
    permission: 'admin',
    handler: ({ arg }) => {
      const qq = String(arg ?? '').trim();
      if (!QQ_RE.test(qq)) return use('用法：/whois <QQ>');
      return use(whoisText(qq));
    },
  });

  commands.push({
    path: ['people'],
    help: '列出人物档案（可按关键词过滤）',
    args: '[关键词]',
    permission: 'admin',
    handler: ({ arg }) => {
      const list = people.listPeople({ query: String(arg ?? '').trim(), limit: 20 });
      if (!list.length) return use('没有匹配的人物。');
      return use(list.map((p) => `${p.qq} ${p.nickname || ''} [${Object.entries(p.conversations).map(([cid, entry]) => `${cid}:${entry.card || '—'}`).join(' ')}] ${p.acquaintance}`).join('\n'));
    },
  });

  commands.push({ path: ['review'], help: '看 AI 提交的跨群共享申请', permission: 'admin', handler: () => ({ text: reviewText() }) });

  commands.push({ path: ['say'], help: '以机器人身份在白名单群原话发言', args: '<群号> <内容>', permission: 'owner', handler: async ({ arg }) => {
    const raw = String(arg ?? '');
    const match = /^(\d{1,12})\s+([\s\S]+)$/.exec(raw);
    if (!match) return use('用法：/say <群号> <内容>');
    const [, groupId, text] = match;
    if (typeof say !== 'function') return use('当前不支持代为发言。');
    const result = await say(groupId, text.trim());
    audit.append('owner.say', { groupId, chars: text.length, result });
    return use(result);
  } });

  commands.push({ path: ['person'], help: '人物档案' });
  commands.push({
    path: ['person', 'name'],
    help: '设置跨会话称呼',
    args: '<QQ> <称呼>',
    permission: 'admin',
    handler: ({ arg }) => {
      const match = /^(\d{1,12})\s+([\s\S]+)$/.exec(String(arg ?? ''));
      if (!match) return use('用法：/person name <QQ> <称呼>');
      people.updatePerson(match[1], { preferredName: match[2].trim() });
      audit.append('person.updated', { userId: match[1], field: 'preferredName' });
      return use(`已设置用户 ${match[1]} 的跨会话称呼为「${match[2].trim().slice(0, 30)}」。`);
    },
  });
  commands.push({
    path: ['person', 'level'],
    help: `设置认识程度（${LEVELS.join('/')}）`,
    args: '<QQ> <等级>',
    permission: 'admin',
    handler: ({ arg }) => {
      const [qq, level] = String(arg ?? '').trim().split(/\s+/);
      if (!QQ_RE.test(qq ?? '') || !LEVELS.includes(level)) return use(`用法：/person level <QQ> <${LEVELS.join('|')}>`);
      people.updatePerson(qq, { acquaintance: level });
      audit.append('person.updated', { userId: qq, field: 'acquaintance' });
      return use(`已设置 QQ ${qq} 的认识程度为 ${level}。`);
    },
  });
  commands.push({
    path: ['person', 'prefer'],
    help: `记录偏好（${PREF_KEYS.join('/')} + ok/avoid）`,
    args: '<QQ> <偏好> <ok|avoid>',
    permission: 'admin',
    handler: ({ arg }) => {
      const [qq, key, value] = String(arg ?? '').trim().split(/\s+/);
      if (!QQ_RE.test(qq ?? '') || !PREF_KEYS.includes(key) || !['ok', 'avoid'].includes(value)) {
        return use(`用法：/person prefer <QQ> <${PREF_KEYS.join('|')}> <ok|avoid>`);
      }
      people.updatePerson(qq, { preferences: { [key]: value } });
      audit.append('person.updated', { userId: qq, field: `preferences.${key}` });
      return use(`已记录：QQ ${qq} 对「${key}」${value === 'avoid' ? '不喜欢' : '可以'}。`);
    },
  });
  commands.push({
    path: ['person', 'alias'],
    help: '把另一个 QQ 记为此人的小号（只做标注）',
    args: '<QQ> <小号QQ>',
    permission: 'admin',
    handler: ({ arg }) => {
      const [qq, alias] = String(arg ?? '').trim().split(/\s+/);
      if (!QQ_RE.test(qq ?? '') || !QQ_RE.test(alias ?? '')) return use('用法：/person alias <QQ> <小号QQ>');
      people.updatePerson(qq, { addAlias: alias });
      audit.append('person.updated', { userId: qq, field: 'aliases' });
      return use(`已把 QQ ${alias} 记为 QQ ${qq} 的小号（只是管理员标注，不会合并两份档案）。`);
    },
  });
  commands.push({
    path: ['person', 'forget'],
    help: '彻底删除某人的全部记录',
    args: '<QQ>',
    permission: 'owner',
    handler: ({ arg }) => {
      const qq = String(arg ?? '').trim();
      if (!QQ_RE.test(qq)) return use('用法：/person forget <QQ>');
      const ok = people.deletePerson(qq);
      audit.append('person.deleted', { userId: qq, ok });
      return use(ok ? `已彻底删除 QQ ${qq} 的全部记录。` : `人物库里没有 QQ ${qq}。`);
    },
  });

  commands.push({ path: ['note'], help: '人物记忆' });
  commands.push({
    path: ['note', 'add'],
    help: '写一条跨群共享的全局记忆',
    args: '<QQ> <内容>',
    permission: 'admin',
    handler: ({ arg }) => {
      const match = /^(\d{1,12})\s+([\s\S]+)$/.exec(String(arg ?? ''));
      if (!match) return use('用法：/note add <QQ> <内容>');
      const note = people.addNote(match[1], { text: match[2].trim(), scope: 'global', origin: 'admin', certainty: 'explicit', pinned: true });
      audit.append('person.note_added', { userId: match[1], noteId: note.id, scope: 'global' });
      return use(`已添加全局记忆 [${note.id}]（仅在 sharePolicy=shared 的群里可见）。`);
    },
  });
  commands.push({
    path: ['note', 'del'],
    help: '删除一条人物记忆',
    args: '<QQ> <编号>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [qq, noteId] = String(arg ?? '').trim().split(/\s+/);
      if (!QQ_RE.test(qq ?? '') || !/^n\d+$/.test(noteId ?? '')) return use('用法：/note del <QQ> <编号>');
      const ok = people.deleteNote(qq, noteId);
      audit.append('person.note_deleted', { userId: qq, noteId, ok });
      return use(ok ? '已删除。' : '没有这条记忆。');
    },
  });

  commands.push({ path: ['share'], help: '跨群共享审核' });
  for (const [action, approve] of [['approve', true], ['reject', false]]) {
    commands.push({
      path: ['share', action],
      help: `${approve ? '批准' : '驳回'} AI 提交的跨群共享申请`,
      args: '<QQ> <编号>',
      permission: 'owner',
      handler: ({ arg }) => {
        const [qq, noteId] = String(arg ?? '').trim().split(/\s+/);
        if (!QQ_RE.test(qq ?? '') || !/^n\d+$/.test(noteId ?? '')) return use(`用法：/share ${action} <QQ> <编号>`);
        const note = people.reviewNote(qq, noteId, approve);
        audit.append('person.share_reviewed', { userId: qq, noteId, approve, ok: Boolean(note) });
        return use(note ? `已${approve ? '批准' : '驳回'}共享 [${note.id}]。` : '没有这条记忆。');
      },
    });
  }

  return commands;
}

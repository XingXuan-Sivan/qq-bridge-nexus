// 管理命令：审批、审计、紧急关闭、代为发言。
//
// 每条命令只写自己的 handler；匹配、权限、关闭状态、帮助正文由注册表统一处理。
// 命令内部不再判断「是不是 owner」——那是命令申报的权限档。


function use(text) {
  return { text };
}

/**
 * @param {object} deps
 * @param {object} deps.audit
 * @param {object} deps.approvals
 * @param {() => string} deps.statusText
 * @param {(reason: string) => Promise<{ok:boolean, error?:string}>} deps.onPanic
 * @param {(groupId: string, text: string) => Promise<string>} deps.say
 */
export function createAdminCommands({ audit, approvals, statusText, onPanic, say }) {
  const commands = [];

  commands.push({ path: ['status'], help: '运行概览：会话权限分布、待审批、审计链', permission: 'admin', handler: () => ({ text: statusText() }) });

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

  return commands;
}

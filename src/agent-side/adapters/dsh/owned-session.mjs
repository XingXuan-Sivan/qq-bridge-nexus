// 归档核验只看事件类型、来源及回合标识，不把应用里的消息内容返回给插件或写入日志。
function ownedHistory(page, turns) {
  if (page?.hasMore!==false || !Array.isArray(page.records) || !turns.length) return false;
  let index=0, open=false, input=false, compressed=false, call=null, title, named=false;
  const setup = new Set();
  for (const [seq,entry] of page.records.entries()) {
    if (entry?.type!=='event' || !entry.event?.data || entry.event.seq!==seq) return false;
    const {type,data} = entry.event;
    const expected = turns[index];
    if (!expected || entry.event.surfaceOp?.op==='replace') return false;
    switch (type) {
      case 'model/selection':
      case 'permission/preset':
      case 'approval/policy':
      case 'sandbox/mode':
        if (index!==0 || open || setup.has(type)) return false;
        setup.add(type);
        break;
      case 'session/title':
        // 每轮发送前由宿主重命名。额外改名或出现多种标题，均留给用户。
        if (open || named || !data.title || !expected.matchesTitle(data.title)
          || (title && title!==data.title)) return false;
        title=data.title;
        named=true;
        break;
      case 'agent/inbox/spliced':
        if (!Array.isArray(data.inserted) || data.inserted.some(item=>item.source?.kind!=='user'
          || item.source.rpcId!==expected.requestId)) return false;
        break;
      case 'turn/start':
        if (open || !named || data.turn!==expected.turn) return false;
        open=true;
        break;
      case 'user/message':
        if (data.source?.kind==='runtime-context') break;
        if (!open || input || data.source?.kind!=='user' || data.source.rpcId!==expected.requestId) return false;
        input=true;
        break;
      case 'tool/call':
        if (!input || data.turn!==expected.turn || call || compressed || data.name!=='compress' || !data.callId) return false;
        call=data.callId;
        break;
      case 'tool/result':
        if (!call || call!==data.message?.source?.callId || data.turn!==expected.turn || data.message.isError!==false) return false;
        call=null;
        compressed=true;
        break;
      case 'turn/end': {
        if (!open || !input || call || expected.turn!==data.turn) return false;
        // 被上下文维护中断的历史请求只有在原回合最终明确完成时才允许归档。
        const completed = expected.status==='completed' || (expected.status==='cancelled' && compressed);
        if (!(completed && data.reason?.kind==='completed' || expected.status==='failed' && data.reason?.kind==='error')) return false;
        open=input=named=compressed=false;
        index++;
        break;
      }
      case 'step/start':
      case 'step/end':
      case 'system/message':
      case 'developer/message':
      case 'request/header':
      case 'request/context':
      case 'session-log-deepseek/delivery-accepted':
      case 'llm/retry':
      case 'llm/retry-started':
      case 'assistant/attempt':
      case 'assistant/message':
        if (!open || (data.turn!=null && data.turn!==expected.turn)) return false;
        break;
      default:
        return false;
    }
  }
  return !open && index===turns.length;
}

export async function archiveOwnedSession(client,{sessionId,workspaceId,turns,signal,stillOwned}) {
  const page = await client.callUnary('session/events',{address:{kind:'session',sessionId},maxMessages:200},signal);
  if (!page?.result?.ok) return 'retry';
  if (!ownedHistory(page.result.value,turns)) return 'protected';
  // 归档会清除置顶。最后核对工作区归属和置顶，并让应用拒绝有活动的会话。
  const registry = await client.workspaceRegistry({signal,strict:true});
  const {archivedSessionIds,pinnedSessionIds,workspaces} = registry;
  if (![archivedSessionIds,pinnedSessionIds,workspaces].every(Array.isArray)) return 'retry';
  if (archivedSessionIds.includes(sessionId)) return 'existing';
  const owners = workspaces.filter(w=>w.sessionIds?.includes(sessionId));
  if (pinnedSessionIds.includes(sessionId) || owners.length!==1 || owners[0].workspaceId!==workspaceId) return 'protected';
  if (signal.aborted || !stillOwned()) return 'retry';
  const reply = await client.workspace.archiveSession({sessionId},signal);
  if (reply?.result?.ok===false) return reply.result.error?.code==='workspace/session-active' ? 'busy' : 'rejected';
  const ids = reply?.result?.value?.archivedSessionIds;
  return reply?.result?.ok===true && Array.isArray(ids) && ids.includes(sessionId) ? 'archived' : 'retry';
}

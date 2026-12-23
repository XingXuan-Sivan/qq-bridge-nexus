import { NodeApiClient, blocksToText } from '../../src/agent-side/adapters/dsh/client.mjs';

const address=port=>'http://127.0.0.1:'+port;
export function recoveryScope(digest,file,state,port) {
  return digest(file,'dsh',digest('dsh',address(port),undefined,state));
}

export function verifyWorkspace(registry,{sessionRef,workspaceRef}) {
  if (!Array.isArray(registry?.workspaces) || !Array.isArray(registry.archivedSessionIds)) return;
  const owners=registry.workspaces.filter(w=>Array.isArray(w.sessionIds) && w.sessionIds.includes(sessionRef));
  if (owners.length===1 && owners[0].workspaceId===workspaceRef) {
    return {archived:registry.archivedSessionIds.includes(sessionRef)};
  }
}

// 只向本机查询注册表与完整事件页。已归档会话沿用同一个只读接口，无需恢复、跟随或发消息。
export function recoveryReader(port) {
  if (!Number.isInteger(port) || port<1 || port>65535) throw Error('invalid_port');
  const api=new NodeApiClient(address(port),12000);
  return {
    registry:()=>api.workspaceRegistry({strict:true,signal:AbortSignal.timeout(12000)}),
    async events(sessionId) {
      const response=await api.callUnary('session/events',
        {address:{kind:'session',sessionId},maxMessages:200},AbortSignal.timeout(15000));
      return response?.result?.ok===true ? response.result.value : null;
    },
  };
}

function inputOf(data,requestId) {
  if (data.role!=='user' || data.source?.kind!=='user' || data.source.rpcId!==requestId ||
      !Array.isArray(data.content) || data.content.length!==1 || data.content[0]?.type!=='text') return;
  const value=data.content[0].text;
  if (typeof value==='string' && value.trim()) return value;
}

const setup=new Set(['model/selection','permission/preset','approval/policy','sandbox/mode']);
const context=new Set(['step/start','step/end','system/message','developer/message','request/header',
  'request/context','session-log-deepseek/delivery-accepted','llm/retry','llm/retry-started','assistant/attempt']);

// 逐轮匹配登记的请求号。禁止跨轮拼接，禁止通过标题、最近一次回复或模型猜测归属。
// 仅保留最终的 text 块，不回传推理、工具结果或运行时上下文。
export function proveHistory(page,turns) {
  if (page?.hasMore!==false || !Array.isArray(page.records) || !turns.length) return;
  const seen=new Set(),result=[];
  let title, open=false, named=false, queued, input, answer, proposed, call, compressed=false;
  for (const [seq,entry] of page.records.entries()) {
    const row=turns[result.length];
    if (!row || entry?.type!=='event' || entry.event?.seq!==seq || !entry.event.data ||
        entry.event.surfaceOp?.op==='replace') return;
    const {type,data}=entry.event;
    if (data.turn!=null && data.turn!==row.turn) return;
    if (setup.has(type)) {
      if (open || result.length || seen.has(type)) return;
      if (type==='model/selection' && (data.provider!==row.provider || data.model!==row.model)) return;
      seen.add(type);
    } else if (context.has(type)) {
      if (!open) return;
    } else switch (type) {
      case 'session/title':
        if (open || named || !data.title || (title && title!==data.title)) return;
        title=data.title;
        named=true;
        break;
      case 'agent/inbox/spliced':
        if (!Array.isArray(data.inserted) || data.inserted.length>1) return;
        if (data.inserted.length) {
          if (queued || open || !named || !inputOf(data.inserted[0],row.executionRef)) return;
          queued=data.inserted[0];
        } else if (!queued || !open || input || data.removedCount!==1) return;
        break;
      case 'turn/start':
        if (open || !named || data.turn!==row.turn || !seen.has('model/selection')) return;
        open=true;
        break;
      case 'user/message':
        if (!open) return;
        if (data.source?.kind==='runtime-context') break;
        if (input) return;
        input=inputOf(data,row.executionRef);
        if (!input || (queued && (queued.id!==data.id || inputOf(queued,row.executionRef)!==input))) return;
        break;
      case 'assistant/message': {
        const message=data.message, blocks=message?.content;
        if (!input || data.turn!==row.turn || data.interrupted || answer || call || proposed || message?.role!=='assistant' ||
            message.source?.model!==row.model || message.source?.provider!==row.provider ||
            !Array.isArray(blocks) || blocks.some(b=>!['text','reasoning','tool-call'].includes(b?.type) ||
              b.type==='text' && typeof b.text!=='string')) return;
        const tools=blocks.filter(b=>b.type==='tool-call');
        if (tools.length) {
          if (compressed || tools.length!==1 || !tools[0].id || tools[0].name!=='compress' ||
              blocks.some(b=>b.type==='text')) return;
          proposed=tools[0].id;
        } else {
          answer=blocksToText(blocks);
          if (!answer.trim()) return;
        }
        break;
      }
      case 'tool/call':
        if (!input || answer || call || compressed || data.turn!==row.turn || data.name!=='compress' ||
            !data.callId || data.callId!==proposed) return;
        call=data.callId;
        proposed=undefined;
        break;
      case 'tool/result':
        if (!call || data.turn!==row.turn || data.message?.source?.callId!==call || data.message.isError!==false) return;
        call=undefined;
        compressed=true;
        break;
      case 'turn/end': {
        if (!open || !input || data.turn!==row.turn || call || proposed) return;
        const finished=data.reason?.kind==='completed' && (row.status==='completed' || row.status==='cancelled' && compressed);
        const failed=data.reason?.kind==='error' && row.status==='failed';
        if (!finished && !failed) return;
        result.push({title,input,compressed,answer:finished && row.status==='completed'?answer:undefined});
        queued=input=answer=undefined;
        open=named=compressed=false;
        break;
      }
      default: return;
    }
  }
  if (!open && result.length===turns.length) return result;
}

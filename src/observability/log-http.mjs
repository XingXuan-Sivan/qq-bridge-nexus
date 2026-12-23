import { levels } from './log-format.mjs';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { setTimeout as wait } from 'node:timers/promises';

function requireAudit(audit, action, detail) {
  const before = audit.failures;
  audit.append(action,detail);
  if (before !== audit.failures) throw Error('审计写入失败，操作已取消');
}

const maxExport = 10000;

// 两个控制台独立鉴权。流使用带会话凭证的 fetch，筛选条件和令牌不进入 URL。
export async function handleLogRequest({ req, res, pathname, body = {}, request, audit, send, registry }) {
  if (req.headers['x-agent-call'] !== undefined || req.headers['x-agent-token']) return send(403,{ok:false,error:'仅控制台可访问'});
  if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400,{ok:false,error:'无效日志参数'});
  const op = pathname.slice('/api/ops/logs/'.length);
  if (req.method !== 'POST' || !['query','live','export','choices','storage','policy','cleanup/preview','cleanup/confirm'].includes(op)) {
    return send(404,{ ok:false,error:'无此日志操作' });
  }
  const owner = createHash('sha256').update(String(req.headers['x-control-token'] || req.headers['x-console-token'] || req.headers.cookie || req.headers.authorization || '')).digest('hex');
  const { source, runId, component, level, minLevel, attribute, value, channel, event, search, start, end, platform, plugin, key, turnId } = body;
  if ((minLevel && !levels.includes(minLevel)) || (attribute && (typeof attribute!=='string' || typeof value!=='string'))) {
    return send(400,{ok:false,error:'无效的日志筛选条件'});
  }
  const filter = { source, runId, component, level, minLevel, attribute, value, channel, event, search, start, end, platform, plugin, key, turnId };
  try {
    if (['policy','cleanup/confirm','export'].includes(op)) requireAudit(audit, 'logs.'+op, { source, until:body.until });
    if (op === 'choices') {
      const result = await request('choices',{ source, runId });
      const registered = !source || source === 'nexus' ? registry?.() : null;
      return send(200,{ ok:true,...result,...registered });
    }
    if (op === 'query') {
      const result = await request('query',{ ...filter, before:body.before, limit:body.limit });
      return send(200,{ ok:true,...result });
    }
    if (op === 'export') {
      let before = body.before, count = 0;
      res.writeHead(200, { 'content-type':'application/x-ndjson; charset=utf-8',
        'content-disposition':'attachment; filename="nexus-logs.jsonl"', 'cache-control':'no-store' });
      while (!res.destroyed && count < maxExport) {
        const page = await request('query',{ ...filter, before, limit:500 });
        if (!page.rows.length) break;
        const lines = page.rows.reverse().map(row=>JSON.stringify(row)+'\n').join('');
        if (!res.write(lines)) await once(res,'drain',{signal:AbortSignal.timeout(10000)});
        count += page.rows.length;
        if (!page.more) break;
        before = page.before;
      }
      return res.end();
    }
    if (op !== 'live') {
      const result = await request(op.split('/').at(-1),{ source, policy:body.policy, until:body.until, token:body.token, owner });
      return send(200,{ok:true,...result});
    }
    let cursor = req.headers['last-event-id'] || body.cursor;
    res.writeHead(200, { 'content-type':'text/event-stream; charset=utf-8', 'cache-control':'no-store',
      'x-accel-buffering':'no' });
    res.write(': connected\n\n');
    const deadline = Date.now()+60000;
    while (!res.destroyed && Date.now()<deadline) {
      const page = await request('query',{ ...filter, after:cursor, limit:200 });
      if (res.destroyed) break;
      cursor = page.cursor;
      const chunk = page.rows.length || page.gap ? 'id: '+ (cursor || '') + '\ndata: '+
        JSON.stringify({ rows:page.rows, gap:page.gap })+'\n\n' : 'id: '+ (cursor || '') + '\n: heartbeat\n\n';
      if (!res.write(chunk)) await once(res,'drain',{ signal:AbortSignal.timeout(10000) });
      if (!page.more) await wait(900);
    }
    res.end();
  } catch (error) {
    if (res.headersSent) res.destroy();
    else send(400,{ ok:false,error:error.code ? '日志操作失败，请检查目录与权限' : error.message });
  }
}

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { attributes, clean, levels, rank } from './log-format.mjs';

const MB = 1024 * 1024;
const day = 86400000;
const safeId = /^[a-z0-9][a-z0-9-]{0,63}$/;
const runName = /^\d{13}-[a-f0-9-]{36}$/;
const segment = /^\d{6}\.jsonl$/;
const link = file => fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink();
const digest = s => createHash('sha256').update(s).digest('hex');

export function safeDirectory(dir) {
  if (link(dir)) throw Error('日志目录不能使用符号链接或联接');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function dirs(root, test) {
  if (!fs.existsSync(root) || link(root)) return [];
  return fs.readdirSync(root, { withFileTypes: true })
    .filter(x => x.isDirectory() && !x.isSymbolicLink() && test.test(x.name)).map(x => x.name);
}

function directory(root, source) {
  if (!safeId.test(source)) throw Error('无效日志来源');
  if (link(root)) throw Error('不安全的日志目录');
  if (['nexus','control-center'].includes(source)) return path.join(root, source);
  const base = path.join(root, 'services');
  if (link(base)) throw Error('不安全的服务目录');
  return path.join(base, source);
}

function collect(target, row) {
  const attrs = row.attributes ?? {};
  const fields = [row.component, row.event, attrs.platform ?? attrs.platformId, attrs.pluginId ?? attrs.plugin];
  const key = JSON.stringify(fields.map(v => typeof v === 'string' && v.length <= 128 ? v : ''));
  if (target.size < 2048) target.add(key);
}

function summaryOf(meta) {
  try {
    const stat = fs.lstatSync(meta);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>MB) return;
    const data = JSON.parse(fs.readFileSync(meta,'utf8'));
    if (Number.isFinite(data.first) && Number.isFinite(data.last) && data.first<=data.last) return data;
  } catch { /* 活动段和中断段均缺少可信索引。 */ }
}

export function logSegments(root, source) {
  const dir = directory(root, source);
  const files = [];
  for (const runId of dirs(dir, runName)) {
    const folder = path.join(dir, runId);
    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
      if (!entry.isFile() || !segment.test(entry.name)) continue;
      const file = path.join(folder, entry.name);
      const st = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!st?.isFile() || st.nlink !== 1) continue;
      const meta = file + '.index';
      const index = summaryOf(meta);
      const sealed = index?.bytes===st.size;
      files.push({ source, runId, file, bytes: st.size, mtime: st.mtimeMs, sealed, meta,
        facets:sealed ? index.facets : null, start:sealed ? index.first : null, end:sealed ? index.last : null });
    }
  }
  return files.sort((a,b) => b.file.localeCompare(a.file));
}

// 只有本机写入者已退出的运行批次才可修复。原始尾行保留在原段，读取时跳过并报告缺口。
function recoverInterrupted(root, source) {
  for (const item of logSegments(root,source)) {
    if (item.sealed || item.bytes > 32*MB) continue;
    const marker = path.join(path.dirname(item.file),'writer.pid');
    try {
      const stat = fs.lstatSync(marker);
      if (!stat.isFile() || stat.size>16 || stat.nlink !== 1) continue;
      const pid = Number(fs.readFileSync(marker,'utf8'));
      if (!Number.isSafeInteger(pid) || pid <= 0) continue;
      try { process.kill(pid,0); continue; }
      catch (e) { if (e.code!=='ESRCH') continue; }
      const facets = new Set();
      const index = { recovered:true, bytes:item.bytes, levels:{}, count:0, lost:0, offsets:[] };
      let offset = 0;
      const content = fs.readFileSync(item.file,'utf8');
      for (const line of content.split('\n')) {
        if (!line) continue;
        try {
          const row = JSON.parse(line);
          if (row.runId!==item.runId || row.source!==source || !Number.isFinite(row.ts) ||
              ![...levels,'UNKNOWN'].includes(row.level)) throw Error();
          collect(facets, row);
          if (index.count++ % 128 === 0) index.offsets.push(offset);
          index.first ??= row.ts;
          index.last = row.ts;
          index.levels[row.level] = (index.levels[row.level] || 0)+1;
        } catch { index.lost++; }
        offset += Buffer.byteLength(line)+1;
      }
      index.first ??= item.mtime;
      index.last ??= item.mtime;
      const tmp = item.meta+'.'+randomUUID()+'.tmp';
      fs.writeFileSync(tmp,JSON.stringify({...index, facets:[...facets]}),{flag:'wx',mode:0o600});
      fs.renameSync(tmp,item.meta);
    } catch { /* 修复失败的段仍受保护，管理页列入未封段统计。 */ }
  }
}

// 另一个记录进程写入的分区不在本进程尾队列内。平时只读尾块，跨越尾块时才补读整段。
async function readSegment(item, after) {
  const size = 128 * 1024;
  if (!after || item.bytes <= size) return fs.promises.readFile(item.file,'utf8');
  const file = await fs.promises.open(item.file,'r');
  try {
    const buf = Buffer.allocUnsafe(size);
    const {bytesRead} = await file.read(buf,0,size,item.bytes-size);
    const tail = buf.toString('utf8',0,bytesRead).split('\n');
    tail.shift();
    try {
      if (JSON.parse(tail[0]).cursor <= after) return tail.join('\n');
    } catch { /* 超长行或损坏行交由整段解析处理。 */ }
    return await file.readFile('utf8');
  } finally { await file.close(); }
}

export function readEvents(root, type) {
  const rows = [];
  for (const {file} of logSegments(root, 'nexus').reverse()) {
    for (const line of fs.readFileSync(file,'utf8').split('\n')) {
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (row.event === type || row.event?.startsWith(type + '.')) rows.push(row.attributes);
      } catch { /* 不完整的尾记录不参与回放。 */ }
    }
  }
  return rows;
}

const defaultPolicy = source => ({
  days: 7, capacity: source === 'nexus' ? 256 : 64, level: 'INFO', format: 'auto',
  singleStream: false, parser: 'auto', encoding: 'utf-8', capture: true, follow: false,
  debugComponent: '', debugUntil: 0, revision: 0,
});

export function validatePolicy(input) {
  const p = { ...defaultPolicy('nexus'), ...input };
  if (!Number.isInteger(p.days) || p.days < 1 || p.days > 365 ||
      !Number.isInteger(p.capacity) || p.capacity < 1 || p.capacity > 8192 ||
      !levels.includes(p.level) || !['auto','text','jsonl'].includes(p.format) ||
      !['auto','text','json'].includes(p.parser) || !['utf-8','gb18030','big5','shift_jis'].includes(p.encoding) ||
      ![p.singleStream,p.capture,p.follow].every(v => typeof v === 'boolean') ||
      !/^[\w.-]{0,64}$/.test(p.debugComponent) || !Number.isFinite(p.debugUntil)) {
    throw Error('日志策略无效');
  }
  return p;
}

export function matches(row, q) {
  return (!q.source || row.source === q.source) && (!q.runId || row.runId === q.runId) &&
    (!q.minLevel || rank(row.level) >= rank(q.minLevel)) &&
    (!q.attribute || (Object.hasOwn(row.attributes,q.attribute) && String(row.attributes[q.attribute])===q.value)) &&
    (!q.level || row.level === q.level) && (!q.channel || row.channel === q.channel) &&
    (!q.component || row.component === q.component) && (!q.event || row.event === q.event) &&
    (!q.platform || row.attributes.platform === q.platform || row.attributes.platformId === q.platform) &&
    (!q.plugin || row.attributes.pluginId === q.plugin || row.attributes.plugin === q.plugin) &&
    (!q.key || row.attributes.key === q.key) && (!q.turnId || String(row.attributes.turnId) === String(q.turnId)) &&
    (!q.start || row.ts >= q.start) && (!q.end || row.ts <= q.end) &&
    (!q.search || JSON.stringify(row).toLowerCase().includes(String(q.search).toLowerCase().slice(0,256)));
}

// 每次运行独占一个目录，按批串行追加。索引只在封段后发布。
export function createLogStore({ root, now = Date.now, output, redact = clean, control = false,
  segmentBytes = 16 * MB, registered = () => [], activeBridge = () => false }) {
  const streams = new Map(), policies = new Map(), previews = new Map(), readers = new Map();
  const events = new EventEmitter();
  events.setMaxListeners(100);
  const tail = [];
  let activeQueries = 0, tailBytes = 0, lastTick = 0, tick = 0;
  const sources = () => control ? [...new Set(['control-center', 'nexus', ...streams.keys(), ...registered().filter(id=>safeId.test(id)),
    ...dirs(path.join(root, 'services'), safeId)])] : ['nexus'];
  function check(source, write = false) {
    if (!sources().includes(source)) throw Error('无权访问此来源');
    if (write && source === 'nexus' && control && !activeBridge()) throw Error('独立运行的桥接请从 Nexus 管理');
  }
  function policy(source) {
    if (!policies.has(source)) {
      const p = defaultPolicy(source);
      const dir = directory(root, source), file = path.join(dir,'policy.json');
      if (!link(dir) && !link(file) && fs.existsSync(file)) Object.assign(p, validatePolicy(JSON.parse(fs.readFileSync(file,'utf8'))));
      policies.set(source, p);
    }
    return policies.get(source);
  }
  function folder(source) {
    safeDirectory(root);
    const dir = directory(root, source);
    safeDirectory(path.dirname(dir));
    return safeDirectory(dir);
  }
  function setPolicy(source, patch) {
    check(source, true);
    const p = policy(source);
    if (p.revision !== patch.revision) throw Error('策略已更新，请刷新');
    const updated = validatePolicy({ ...p, ...Object.fromEntries(Object.keys(p).filter(k => k in patch).map(k => [k,patch[k]])),
      revision: p.revision+1, debugUntil: patch.debugComponent ? now()+900000 : 0 });
    const file = path.join(folder(source),'policy.json');
    const tmp = file + '.' + randomUUID();
    fs.writeFileSync(tmp, JSON.stringify(updated), { flag: 'wx', mode: 0o600 });
    fs.renameSync(tmp,file);
    Object.assign(p,updated);
    return p;
  }
  function run(source) {
    if (!safeId.test(source) || (!control && source !== 'nexus')) throw Error('无效日志来源');
    const runId = now() + '-' + randomUUID();
    if (control && source==='nexus') policies.delete(source);
    let warning = '';
    if (!streams.has(source)) {
      try { recoverInterrupted(root,source); } catch { warning = '部分历史目录不可读'; }
    }
    let p;
    try { p = policy(source); } catch {
      p = defaultPolicy(source);
      policies.set(source,p);
      warning = '策略读取失败，使用默认设置';
    }
    const state = { runId, source, seq: 0, dropped: 0, missedPrints: 0, warning, error: '', written: 0, lastWrite: 0 };
    let file, date, bytes = 0, serial = 0, queued = 0, batch = [], work = Promise.resolve(), scheduled, closed = false;
    const facets = new Set();
    let index = { count: 0, first: 0, last: 0, offsets: [] };
    async function seal() {
      if (!file || !bytes) return;
      const tmp = file + '.' + randomUUID()+'.tmp';
      await fs.promises.writeFile(tmp, JSON.stringify({...index,bytes,facets:[...facets]}), { mode: 0o600, flag: 'wx' });
      await fs.promises.rename(tmp, file + '.index');
      file = null;
      bytes = 0;
      facets.clear();
      index = { count: 0, first: 0, last: 0, offsets: [] };
    }
    function flush() {
      clearImmediate(scheduled);
      scheduled = null;
      if (!batch.length) return work;
      const part = batch;
      batch = [];
      const size = part.reduce((n,x) => n+x.size, 0);
      work = work.then(async () => {
        const today = part[0].row.observedAt.slice(0,10);
        if (file && (date !== today || bytes+size > Math.min(segmentBytes,p.capacity*MB))) await seal();
        if (!file) {
          const dir = safeDirectory(path.join(folder(source), runId));
          if (!serial) fs.writeFileSync(path.join(dir,'writer.pid'),String(process.pid),{flag:'wx',mode:0o600});
          file = path.join(dir, String(++serial).padStart(6,'0') + '.jsonl');
          date = today;
        }
        if (link(file) || (bytes && fs.lstatSync(file).nlink !== 1)) throw Error('不安全的分段');
        await fs.promises.appendFile(file, part.map(i=>i.line).join(''), { mode: 0o600, flag: bytes ? 'a' : 'wx' });
        for (const item of part) {
          item.file = file;
          collect(facets, item.row);
          if (index.count++ % 128 === 0) index.offsets.push(bytes);
          index.levels ??= {};
          index.levels[item.row.level] = (index.levels[item.row.level] || 0)+1;
          index.first ||= item.row.ts;
          index.last = item.row.ts;
          bytes += item.size;
        }
        state.lastWrite = now();
        state.written += part.length;
        state.error = '';
      }).catch(error => {
        state.error = error.code || '写入失败';
        state.dropped += part.length;
        file = null;
        bytes = 0;
        facets.clear();
        index = { count: 0, first: 0, last: 0, offsets: [] };
      }).finally(() => {
        queued -= size;
        for (const item of part) item.line = null;
      });
      return work;
    }
    const body = value => clean(redact(String(value)));
    const mask = value => body(value).replace(/[\n\t]/g, ' ');
    function append(input) {
      if (closed) return;
      const ts = now();
      const level = levels.includes(input.level) ? input.level : 'UNKNOWN';
      if (!input.retain && input.raw == null && rank(level) < 2 && rank(level) < rank(p.level) &&
          !(p.debugUntil > ts && input.component === p.debugComponent)) return;
      if (queued > (rank(level) >= 3 ? 4 : 3) * MB) { state.dropped++; return; }
      if (ts > lastTick) { lastTick = ts; tick = 0; }
      const seq = ++state.seq;
      const row = { id: runId + ':' + seq, cursor: lastTick + ':' + String(++tick).padStart(9,'0') + ':' + runId,
        ts, runId, seq, source, level, observedAt: new Date(ts).toISOString(), offset: -new Date(ts).getTimezoneOffset(),
        channel: input.channel || 'event', component: mask(input.component || 'runtime').slice(0,80),
        event: mask(input.event || 'log').slice(0,100), message: body(input.message ?? ''),
        attributes: attributes(input.attributes, mask) };
      row.time = input.time || row.observedAt;
      if (input.raw !== undefined) row.raw = body(input.raw);
      const print = input.echo !== false && (p.follow || !control || source === 'control-center') &&
        (rank(level) >= rank(p.level) || (p.debugUntil > ts && p.debugComponent === row.component));
      if (print && output) {
        row.printed = true;
        if (!output(row,p)) { row.printed = false; state.missedPrints++; }
      }
      const line = JSON.stringify(row) + '\n', size = Buffer.byteLength(line);
      queued += size;
      const item = { row, line, size };
      batch.push(item);
      if (batch.length >= 128) flush();
      else scheduled ??= setImmediate(flush);
      tail.push(item);
      tailBytes += size;
      while (tail.length > 4000 || tailBytes > 8*MB) tailBytes -= tail.shift().size;
      events.emit('row', row);
      return row;
    }
    async function close() {
      closed = true;
      await flush();
      try { await seal(); } catch (error) { state.error = error.code || '封段失败'; }
      state.closed = true;
    }
    const handle = { append, flush, close, state, policy: p, current: () => ({file, facets}) };
    streams.set(source, handle);
    return handle;
  }

  const list = source => source ? (check(source),[source]) : sources();
  const segments = source => list(source).flatMap(id => logSegments(root,id)).sort((a,b)=>b.mtime-a.mtime);
  const scanned = new Map();
  async function choices({ source, runId }) {
    const values = new Set();
    const add = row => { if (!runId || row.runId === runId) collect(values,row); };
    for (const id of list(source)) {
      const current = streams.get(id)?.current();
      for (const item of logSegments(root,id)) {
        if (runId && item.runId !== runId) continue;
        let facets = item.file === current?.file ? current.facets : item.facets;
        if (!facets) {
          const key = item.file + ':' + item.bytes + ':' + item.mtime;
          facets = scanned.get(key);
          if (!facets) {
            facets = new Set();
            try {
              const content = await readSegment(item);
              for (const line of content.split('\n')) {
                if (!line) continue;
                try { collect(facets,JSON.parse(line)); } catch { /* 跳过未写完的记录。 */ }
              }
            } catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (scanned.size >= 256) scanned.delete(scanned.keys().next().value);
            scanned.set(key,facets);
          }
        }
        for (const tuple of facets) values.add(tuple);
      }
    }
    for (const { row } of tail) if (!source || source === row.source) add(row);
    return { entries:[...values].map(tuple=>JSON.parse(tuple)) };
  }
  async function query(q = {}) {
    if (activeQueries >= 4) throw Error('检索繁忙，请稍后重试');
    activeQueries++;
    try {
      const limit = Math.max(1, Math.min(Number(q.limit) || 200, 500));
      const rows = new Map();
      let gap = false, scanned = 0;
      const since = q.after ? Number(String(q.after).split(':')[0]) : q.start;
      const until = q.before ? Number(String(q.before).split(':')[0]) : q.end;
      const liveFromTail = q.after && tail.length && q.after >= tail[0].row.cursor;
      const local = tail.at(-1)?.row.cursor;
      const ids = list(q.source);
      const external = control && !activeBridge() && ids.includes('nexus');
      let checkpoint = external && ids.length === 1 ? undefined : local;
      const add = row => {
        if (!ids.includes(row.source) || typeof row.cursor !== 'string' || !row.id || !row.attributes ||
            typeof row.message!=='string' || typeof row.level!=='string') return;
        if (!local || (external && row.source === 'nexus')) {
          if (!checkpoint || row.cursor > checkpoint) checkpoint = row.cursor;
        } else if (row.cursor > local) return;
        if ((q.before && row.cursor >= q.before) ||
            (q.after && row.cursor <= q.after) || !matches(row,q)) return;
        rows.set(row.id,row);
      };
      for (const { row } of tail) add(row);
      const scanAll = q.after ? !liveFromTail : rows.size <= limit;
      if (scanAll || external) {
        const candidates = segments(scanAll ? q.source : 'nexus');
        if (q.after) candidates.reverse();
        for (const item of candidates) {
          if (q.runId && q.runId !== item.runId) continue;
          if ((since && item.end && item.end < since) || (until && item.start && item.start > until)) continue;
          if (scanned > 64*MB) { gap = true; break; }
          if (item.bytes > 32*MB) { gap = true; continue; }
          readers.set(item.file, (readers.get(item.file) || 0) + 1);
          try {
            const content = await readSegment(item, q.after);
            scanned += Buffer.byteLength(content);
            for (const line of content.split('\n')) {
              if (!line) continue;
              try {
                const row = JSON.parse(line);
                if (row.source === item.source && row.runId === item.runId) add(row);
              } catch { gap = true; }
            }
          } catch { gap = true; }
          finally {
            const remaining = readers.get(item.file)-1;
            if (remaining) readers.set(item.file,remaining);
            else readers.delete(item.file);
          }
          if (rows.size > limit && ids.length === 1 && !q.after) break;
          if (rows.size > limit*3) {
            const sorted = [...rows.keys()].sort((a,b)=>rows.get(a).cursor.localeCompare(rows.get(b).cursor));
            const drop = q.after ? sorted.slice(limit+1) : sorted.slice(0,-limit-1);
            for (const id of drop) rows.delete(id);
          }
        }
      }
      const all = [...rows.values()].sort((a,b)=>a.cursor.localeCompare(b.cursor));
      const result = q.after ? all.slice(0,limit) : all.slice(-limit);
      return { rows: result, before: result[0]?.cursor, cursor: q.after ? (all.length > limit ? result.at(-1)?.cursor : checkpoint > q.after ? checkpoint : q.after) :
        checkpoint ?? result.at(-1)?.cursor ?? (now() + ':000000000:'), more: all.length > limit, gap };
    } finally { activeQueries--; }
  }
  function storage(source) {
    return list(source).map(id => {
      const files = logSegments(root,id);
      const state = streams.get(id)?.state;
      const runs = [...new Set([state?.runId, ...files.map(x=>x.runId)].filter(Boolean))].slice(0,200);
      return { source:id, runs, policy: policy(id), active: state, writable: id !== 'nexus' || !control || activeBridge(),
        bytes: files.reduce((sum,x)=>sum+x.bytes,0), segments: files.length,
        incomplete: files.filter(x=>!x.sealed && x.runId !== state?.runId).length, oldest: files.at(-1)?.start ?? files.at(-1)?.mtime };
    });
  }
  function cleanup(source, until, owner, confirm) {
    check(source,true);
    if (!Number.isFinite(until) || until > now()) throw Error('请选择有效截止时间');
    const files = logSegments(root,source).filter(x=>x.sealed && x.end<=until && x.mtime<=until && !readers.has(x.file));
    const checksum = digest(JSON.stringify([owner,source,until,files]));
    for (const [id, value] of previews) if (value.expires < now()) previews.delete(id);
    if (!confirm) {
      const token = randomUUID();
      if (previews.size >= 64) previews.delete(previews.keys().next().value);
      previews.set(token, { checksum, expires: now()+60000 });
      return { token, count: files.length, bytes: files.reduce((n,x)=>n+x.bytes,0) };
    }
    if (previews.get(confirm)?.checksum !== checksum) throw Error('清理范围已变化，请重新预览');
    previews.delete(confirm);
    return remove(files);
  }
  function remove(files) {
    let count = 0, bytes = 0;
    for (const item of files) {
      if (!item.sealed || readers.has(item.file) || link(item.file) || link(item.meta)) continue;
      try {
        fs.unlinkSync(item.file);
        fs.unlinkSync(item.meta);
        const folder = path.dirname(item.file);
        try {
          const remaining = fs.readdirSync(folder);
          if (remaining.length===1 && remaining[0]==='writer.pid' &&
              ![...streams.values()].some(stream=>stream.state.runId===item.runId && !stream.state.closed)) {
            fs.unlinkSync(path.join(folder,'writer.pid'));
            fs.rmdirSync(folder);
          }
        } catch { /* 非空目录保留。 */ }
        count++;
        bytes += item.bytes;
        for (let i = tail.length-1; i>=0; i--) {
          const { size } = tail[i];
          if (tail[i].file === item.file) {
            tailBytes -= size;
            tail.splice(i,1);
          }
        }
      } catch { /* 下次回收仍可重试，结果显式报告跳过数。 */ }
    }
    return { count, bytes, skipped: files.length-count };
  }
  function rotate() {
    let services = 0;
    const sizes = new Map(), stale = [];
    for (const item of segments()) {
      if (item.source === 'nexus' && control && !activeBridge()) continue;
      const p = policy(item.source);
      const total = (sizes.get(item.source) ?? 0) + item.bytes;
      sizes.set(item.source,total);
      const service = !['nexus','control-center'].includes(item.source);
      if (service) services += item.bytes;
      if (item.sealed && (total > p.capacity*MB || now()-item.mtime > p.days*day || service && services>256*MB)) stale.push(item);
    }
    return remove(stale);
  }
  const interval = setInterval(() => {
    try { rotate(); } catch (e) { for (const stream of streams.values()) stream.state.error = e.code || '轮转失败'; }
  }, 60000);
  interval.unref();
  async function close() {
    clearInterval(interval);
    events.removeAllListeners();
    await Promise.all([...streams.values()].map(x=>x.close()));
  }
  function space() {
    try {
      const s = fs.statfsSync(root);
      return { free:s.bavail*s.bsize };
    } catch { return { free:null }; }
  }
  return { run, sources, query, choices, storage, space, policy, setPolicy, cleanup, rotate, close, events };
}

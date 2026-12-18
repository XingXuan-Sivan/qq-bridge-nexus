import { bindTerminalCommand, terminalHtml, terminalLineHtml, renderTerminalLines } from './terminal.js';
import { tableToolbarHtml } from '../table/table.js';
import { levels, options, pick, actions, time, showFilters, showDetail, showSettings } from './log-dialogs.js';

const endpoint = '/api/ops/logs/';
export function logClient({ headers = {}, unauthorized = () => location.reload() } = {}) {
  async function request(op,body,signal) {
    const res = await fetch(endpoint+op, { method:'POST', signal,
      headers:{...headers,'content-type':'application/json'}, body:JSON.stringify(body) });
    if (res.status === 401) unauthorized();
    if (res.ok && op === 'live') return res.body;
    if (res.ok && op === 'export') return res.blob();
    const value = await res.json().catch(()=>null);
    if (!res.ok || !value?.ok) {
      const missing = res.status === 404 ? '日志接口不可用，请确认服务已加载当前版本。' : '';
      const message = missing || value?.error || '无法读取日志 · HTTP '+res.status;
      throw Object.assign(Error(message), { status:res.status });
    }
    return value;
  }
  // 断线续读也带上快照游标。只有一次完整的 SSE 消息交付后才向前移动。
  function follow(filter, receive, status) {
    const controller = new AbortController();
    const signal = controller.signal;
    let cursor, attempts = 0, timer;
    async function listen() {
      try {
        if (!cursor) {
          const page = await request('query',filter,signal);
          if (signal.aborted) return;
          receive(page,true);
          cursor = page.cursor;
        }
        const stream = await request('live',{ ...filter,cursor },signal);
        const reader = stream.pipeThrough(new TextDecoderStream()).getReader();
        let buffer = '';
        while (!signal.aborted) {
          const part = await reader.read();
          if (part.done) break;
          buffer += part.value;
          let boundary;
          while ((boundary = buffer.indexOf('\n\n')) >= 0) {
            const lines = buffer.slice(0,boundary).split('\n');
            buffer = buffer.slice(boundary+2);
            const data = lines.find(l=>l.startsWith('data: '));
            if (data) receive(JSON.parse(data.slice(6)),false);
            cursor = lines.find(l=>l.startsWith('id: '))?.slice(4) || cursor;
          }
          if (attempts) attempts = 0;
          status('');
        }
      } catch (error) {
        if (signal.aborted) return;
        if (error.status >= 400 && error.status < 500 && ![408,429].includes(error.status)) {
          status(error.message);
          return;
        }
        attempts++;
        status(error.message+'，正在重连');
      }
      if (!signal.aborted) timer = setTimeout(listen,attempts ? Math.min(30000,1000*2**attempts) : 50);
    }
    status('连接中');
    void listen();
    return () => { controller.abort(); clearTimeout(timer); };
  }
  return { request, follow };
}

// 宿主决定来源与权限。工具栏、历史加载、详情和命令输入可以独立启用。
export function logViewer(host,{
  client, control = false, confirm, command, toolbar = {}, history = true, details = true,
  fill = false, source = '', nameOf = id=>id==='nexus' ? 'Nexus' : id, formatMessage,
}) {
  const {request,follow} = client;
  const $ = s=>host.querySelector(s);
  const button = name=>$('[data-act="'+name+'"]');
  const filters = [];
  const {sources=control && !source,level=true,batch=true,advanced=true,search=true,settings=!!confirm,clear:canClear=true,screen=true,extra=[]} = toolbar;
  if (sources) filters.push({id:'source',label:'来源',options:options([['','全部来源']])});
  if (level) filters.push({id:'level',label:'级别',options:options([['','常规级别'],['all','全部级别'],...levels,'UNKNOWN'])});
  const allRuns = ['','全部启动批次'];
  if (batch) filters.push({id:'runId',label:'启动批次',options:options([allRuns])});
  host.classList.add('log-desk');
  host.classList.toggle('log-desk--standalone',!fill);
  host.innerHTML = (toolbar ? tableToolbarHtml({
    leading:advanced ? actions(['filters','筛选']) : '',
    filters:[...extra,...filters],
    search:search ? {id:host.id+'-search',placeholder:'搜索日志或回合编号'} : null,
    actions:actions(settings && ['settings','日志设置'],canClear && ['clear','清屏'],screen && ['screen','全屏']),
  }) : '')+'<div class="log-area">'+terminalHtml({height:0,label:'日志内容'})+
    actions(['bottom','回到底部'])+'</div><div role="status" class="log-note"></div><div role="alert" class="log-note"></div>';
  const term = $('.terminal'), note = $('[role=alert]'), state = $('[role=status]');
  const searchBox = $('[data-table-search]'), partition = $('[data-filter=source]');
  const runs = $('[data-filter=runId]');
  let catalog;
  button('bottom').hidden = true;
  let stop, filter, cursor, scope, paused = false, count = 0, loading = false, trimmed = false, debounce, pending = [], generation = 0;
  let applied = {};
  const ids = new Set();
  const error = err=>{ if (err.name!=='AbortError') note.textContent = err.message; };
  function action(id,fn) {
    const item = button(id);
    if (item) item.onclick = async () => { try { await fn(); } catch (e) { error(e); } };
  }
  function refreshRuns() {
    if (!runs || !catalog) return;
    const selectedSource = source || partition?.value;
    const choices = catalog.filter(entry=>!selectedSource || entry.source===selectedSource)
      .flatMap(entry=>entry.runs.map(id=>{
        const prefix = !selectedSource && partition ? nameOf(entry.source)+' · ' : '';
        return [id,prefix+time(Number(id.split('-')[0]))+' · '+id.slice(-5)];
      })).sort(([a],[b])=>b.localeCompare(a));
    pick(runs,[allRuns,...choices]);
  }
  function readFilter() {
    const query = {...applied};
    if (searchBox?.value.trim()) query.search = searchBox.value.trim();
    for (const el of host.querySelectorAll('[data-filter]')) {
      if (!el.value || el.dataset.filter==='level' && el.value==='all') continue;
      const parse = extra.find(x=>x.id===el.dataset.filter)?.parse;
      if (parse) Object.assign(query,parse(el.value));
      else query[el.dataset.filter] = el.value;
    }
    if (level && !$('[data-filter=level]')?.value && !query.event && !query.component && !query.search) query.minLevel = 'INFO';
    if (source) query.source = source;
    return query;
  }
  function inspect(row) { return showDetail(row,{request,control,nameOf}); }
  function render(rows,prepend=false) {
    const fresh = rows.filter(row=>{
      if (ids.has(row.id)) return false;
      ids.add(row.id);
      return true;
    });
    if (!fresh.length) return;
    term.querySelector('.terminal-empty')?.remove();
    const template = document.createElement('template');
    template.innerHTML = fresh.map(row=>{
      const tone = row.level === 'FATAL' ? 'error' : row.level.toLowerCase();
      return terminalLineHtml({
        tone,time:time(row.ts),tag:row.level,prefix:formatMessage ? '' : '['+nameOf(row.source)+' / '+row.component+']',
        text:formatMessage?.(row) ?? row.message,
      });
    }).join('');
    const nodes = template.content;
    Array.from(nodes.children).forEach((node,i)=>{
      const row = fresh[i];
      node.dataset.id = row.id;
      node.dataset.cursor = row.cursor;
      if (!details) return;
      node.tabIndex = 0;
      node.setAttribute('role','button');
      node.onclick = ()=>{ if (!selected()) inspect(row).catch(error); };
      node.onkeydown = e=>{
        if (e.key==='Enter' || e.key===' ') { e.preventDefault(); inspect(row).catch(error); }
      };
    });
    const anchor = term.firstElementChild;
    const prior = anchor?.offsetTop;
    if (prepend) term.prepend(nodes);
    else term.append(nodes);
    while (term.childElementCount > 2000) {
      const old = prepend ? term.lastElementChild : term.firstElementChild;
      if (prepend) trimmed = true;
      else cursor = old.nextElementSibling.dataset.cursor;
      ids.delete(old.dataset.id);
      old.remove();
    }
    if (prepend && anchor) term.scrollTop += anchor.offsetTop - prior;
    else if (!paused) term.scrollTop = term.scrollHeight;
  }
  function selected() {
    const sel = getSelection();
    return sel && !sel.isCollapsed && term.contains(sel.anchorNode);
  }
  function pause(value) {
    paused = value;
    button('bottom').hidden = !paused;
    if (!paused) {
      if (trimmed || count > pending.length) { open(); return; }
      render(pending);
      pending = [];
      count = 0;
      term.scrollTop = term.scrollHeight;
    }
    button('bottom').textContent = count ? '回到底部 · '+count+' 条' : '回到底部';
  }
  function clear(placeholder = '已清屏，等待新记录…') {
    // 清屏使尚未返回的历史查询失效，后续增量仍由当前订阅接收。
    generation++;
    loading = false;
    ids.clear();
    trimmed = false;
    cursor = null;
    pending = [];
    count = 0;
    renderTerminalLines(term, [], {placeholder});
    pause(false);
  }
  function leave() {
    clearTimeout(debounce);
    generation++;
    stop?.();
    scope?.abort();
    stop = null;
  }
  function open(nextSource = source) {
    const entering = !stop;
    leave();
    source = nextSource;
    scope = new AbortController();
    clear('正在读取日志…');
    note.textContent = '';
    filter = readFilter();
    const initial = generation;
    const {signal} = scope;
    if ((partition || runs) && (entering || !catalog)) {
      catalog = null;
      if (runs) runs.disabled = true;
      request('storage',source ? {source} : {},signal).then(({sources})=>{
        if (signal.aborted) return;
        catalog = sources.map(({source,runs})=>({source,runs}));
        if (partition) pick(partition,[['','全部来源'],...catalog.map(x=>[x.source,nameOf(x.source)])]);
        refreshRuns();
        if (runs) runs.disabled = false;
        if (filter.source!==(source || partition?.value || undefined) || filter.runId!==(runs?.value || undefined)) open();
      }).catch(error);
    }
    stop = follow(filter,(page,first)=>{
      if (signal.aborted || (first && initial!==generation)) return;
      if (!first && catalog && runs) {
        let changed = false;
        for (const row of page.rows) {
          const entry = catalog.find(x=>x.source===row.source);
          if (entry && !entry.runs.includes(row.runId)) {
            entry.runs.unshift(row.runId);
            entry.runs.length = Math.min(entry.runs.length,200);
            changed = true;
          }
        }
        if (changed) refreshRuns();
      }
      if (page.gap) note.textContent = '部分日志缺失或达到扫描上限，请缩小时间范围。';
      if (first) {
        cursor = page.more ? page.before : null;
        renderTerminalLines(term, [], {placeholder:'暂无匹配的记录'});
      }
      if (!paused && !selected()) render(page.rows);
      else {
        pending = pending.concat(page.rows).slice(-2000);
        count += page.rows.length;
        pause(true);
      }
    },message=>{
      state.textContent = message==='连接中' ? '' : message;
      if (!ids.size && message) renderTerminalLines(term,[],{placeholder:message});
    });
  }
  function apply(draft,reset=false) {
    applied = draft;
    if (reset) {
      if (searchBox) searchBox.value = '';
      for (const el of host.querySelectorAll('[data-filter]')) el.value = '';
      refreshRuns();
    }
    const n = Object.keys(draft).length;
    if (button('filters')) button('filters').textContent = n ? '筛选 ('+n+')' : '筛选';
    open();
  }
  for (const el of host.querySelectorAll('[data-filter]')) el.onchange = ()=>{
    if (el===partition && runs) {
      runs.value = '';
      refreshRuns();
    }
    apply(applied);
  };
  if (searchBox) {
    searchBox.oninput = e=>{
      clearTimeout(debounce);
      if (!e.isComposing) debounce = setTimeout(()=>open(),300);
    };
    searchBox.onkeydown = e=>{ if (e.key==='Enter' && !e.isComposing) open(); };
  }
  async function older() {
    if (!history || loading || !cursor) return;
    loading = true;
    const version = generation;
    try {
      const page = await request('query',{ ...filter, before:cursor },scope.signal);
      if (version !== generation || !paused) return;
      render(page.rows,true);
      cursor = page.more ? page.before : null;
    } catch (e) { error(e); }
    finally { if (version === generation) loading = false; }
  }
  term.onscroll = ()=>{
    if (term.scrollHeight-term.clientHeight-term.scrollTop <= 6) {
      if (paused && !selected()) pause(false);
    } else {
      pause(true);
      if (term.scrollTop <= 24) void older();
    }
  };
  action('filters',()=>{
    clearTimeout(debounce);
    if (searchBox?.value.trim() !== (filter.search || '')) open();
    return showFilters({request,confirm,nameOf,filter,apply});
  });
  action('settings',()=>showSettings({request,confirm,control,nameOf,source:filter.source}));
  action('bottom',()=>pause(false));
  action('clear',clear);
  if (command) bindTerminalCommand($('.log-area'), async text=>{
    const result = await command(text);
    if (!result) return false;
    if (result.clear) { clear(); return; }
    if (Object.keys(filter).some(key => key !== 'minLevel' && filter[key])) { apply({},true); }
    else pause(false);
    if (!result.ok) note.textContent = result.error || '命令执行失败，请查看日志。';
  },error);
  action('screen',()=>document.fullscreenElement ? document.exitFullscreen() : host.requestFullscreen());
  if (button('screen')) host.addEventListener('fullscreenchange',()=>{button('screen').textContent = document.fullscreenElement ? '退出全屏':'全屏';});
  new ResizeObserver(()=>{
    if (term.clientHeight && !paused && !selected()) term.scrollTop = term.scrollHeight;
  }).observe(term);
  return {open,leave};
}

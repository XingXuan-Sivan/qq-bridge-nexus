// 两个宿主只共享阅读和管理交互。凭证、可见分区与危险操作确认由宿主提供。
const endpoint = '/api/ops/logs/';
const time = value => value ? new Date(value).toLocaleString('zh-CN',{hour12:false}) : '—';
const size = n => n == null ? '未知' : n < 1024 ? n+' B' : n < 1048576 ?
  (n/1024).toFixed(1)+' KiB' : (n/1048576).toFixed(1)+' MiB';
const names = { 'control-center':'控制中心', nexus:'Nexus', platform:'接口平台', snowluma:'SnowLuma', napcat:'NapCat' };
const nameOf = id => names[id] ?? id.replace(/^service-/,'');
const levels = ['TRACE','DEBUG','INFO','WARN','ERROR','FATAL'];
const download = (blob,name) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};

export function logClient({ headers = {}, unauthorized = () => location.reload() } = {}) {
  async function request(op,body,signal) {
    const res = await fetch(endpoint+op, { method:'POST', signal,
      headers:{...headers,'content-type':'application/json'}, body:JSON.stringify(body) });
    if (res.status === 401) unauthorized();
    if (res.ok && op === 'live') return res.body;
    if (res.ok && op === 'export') return res.blob();
    const value = await res.json().catch(()=>null);
    if (!res.ok || !value?.ok) throw Error(value?.error || '无法读取日志 · HTTP '+res.status);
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
          status('实时');
        }
      } catch (error) {
        if (signal.aborted) return;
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

const field = (name,label,type='text') => '<label>'+label+'<input type="'+type+'" name="'+name+'"></label>';
const select = (key,label,values) => '<label>'+label+'<select name="'+key+'">'+values.map(v=>
  Array.isArray(v) ? '<option value="'+v[0]+'">'+v[1]+'</option>' : '<option>'+v+'</option>').join('')+'</select></label>';
const btn = (action,title,cls='')=>'<button type="button" class="btn '+cls+'" data-act="'+action+'">'+title+'</button>';
const pick = (node,values) => {
  const old = node.value;
  node.replaceChildren(...values.map(([value,label])=>new Option(label,value)));
  if (values.some(([value])=>value===old)) node.value = old;
};

export function logViewer(host,{client, control = false, confirm, incident}) {
  const {request,follow} = client;
  host.classList.add('log-desk');
  host.innerHTML = '<form class="log-actions">'+
    (control ? select('source','来源',[['','全部来源']]) : '')+
    select('mode','视图',[['','结构化'],['terminal','终端输出']])+
    select('level','级别',[['','全部'],...levels,'UNKNOWN'])+
    '<input type="search" name="search" aria-label="搜索日志" placeholder="搜索日志、回合或故障编号">'+
    btn('filters','更多筛选')+'<button type="submit" class="btn primary">查询</button>'+btn('reset','重置')+
    '<div class="log-actions log-filter" hidden>'+select('runId','启动批次',[['','全部']])+
    select('channel','通道',[['','全部'],'stdout','stderr',['event','事件']])+
    field('component','组件')+field('event','事件名')+field('platform','平台')+field('plugin','插件')+
    field('start','从','datetime-local')+field('end','至','datetime-local')+'</div></form>'+
    '<div class="log-actions">'+btn('older','更早记录')+btn('pause','暂停跟随')+btn('bottom','回到底部')+
    btn('clear','清屏')+btn('copy','复制')+btn('wrap','取消换行')+btn('smaller','A−')+
    btn('larger','A＋')+btn('screen','全屏')+btn('download','导出')+
    '<span class="log-state" role="status"></span></div>'+
    '<div class="log-area"><div class="terminal log-stream" role="log" tabindex="0" aria-label="日志内容"></div>'+
    '<aside class="log-info" hidden></aside></div><div role="alert" class="log-note"></div>';
  const $ = s=>host.querySelector(s);
  const button = name=>$('[data-act="'+name+'"]');
  const form = $('form'), term = $('.log-stream'), info = $('aside'), note = $('.log-note');
  const f = form.elements;
  let stop, filter, cursor, scope, paused = false, count = 0, font = 13, pending = [], runs = [], generation = 0;
  const ids = new Set();
  const error = err=>{ if (err.name!=='AbortError') note.textContent = err.message; };
  function action(id,fn) { button(id).onclick = async () => { try { await fn(); } catch (e) { error(e); } }; }
  function refreshRuns() {
    const choices = runs.filter(x=>!control || !f.source.value || f.source.value===x.source)
      .flatMap(x=>x.runs.map(id=>[id,nameOf(x.source)+' · '+time(Number(id.split('-')[0]))+' · '+id.slice(-5)]));
    pick(f.runId,[['','全部'],...choices]);
  }
  async function sources(signal) {
    const result = await request('storage',{},signal);
    if (signal.aborted) return;
    runs = result.sources;
    if (control) pick(f.source,[['','全部来源'],...runs.map(x=>[x.source,nameOf(x.source)])]);
    refreshRuns();
  }
  function readFilter() {
    const data = Object.fromEntries(new FormData(form));
    for (const key of ['start','end']) data[key] = data[key] ? Date.parse(data[key]) : undefined;
    if (data.start && data.end && data.start > data.end) throw Error('结束时间不能早于开始时间');
    return {...data,terminal:data.mode==='terminal'};
  }
  async function inspect(row) {
    const {key,turnId,pluginId,incidentId} = row.attributes;
    info.hidden = false;
    info.innerHTML = '<div class="log-actions">'+btn('close','关闭')+btn('context','前后文')+
      (key ? btn('session','同一会话') : '')+(turnId ? btn('turn','同一回合') : '')+
      (incident && incidentId ? btn('fault','关联故障') : '')+
      '</div><h3></h3><pre></pre><div class="log-actions"></div><div></div>';
    info.scrollTop = 0;
    info.querySelector('h3').textContent = row.event;
    info.querySelector('pre').textContent = JSON.stringify(row,null,2);
    const links = info.lastElementChild;
    function jump(label,view,params) {
      const link = document.createElement('button');
      link.type = 'button';
      link.className = 'btn';
      link.textContent = label;
      Object.assign(link.dataset,{view,...params});
      links.previousElementSibling.append(link);
    }
    if (!control && turnId) {
      jump('用量与花费','overview',{target:'usageMsg'});
      jump('提示词结构','prompt-blocks');
    }
    if (!control && pluginId && /^[\w-]+$/.test(pluginId)) jump('插件审计','plugins',{sub:pluginId,pageTab:'audit'});
    action('close',()=>{info.hidden = true;});
    if (button('fault')) action('fault',()=>incident(incidentId));
    let latest = 0;
    async function timeline(mode) {
      const version = ++latest;
      const range = mode === 'context' ? 15000 : 600000;
      const related = mode === 'turn' ? {key,turnId} :
        {key:mode === 'session' ? key : undefined,start:row.ts-range,end:row.ts+range};
      const page = await request('query',{source:row.source,runId:row.runId,...related,limit:100},scope.signal);
      if (version !== latest || !links.isConnected) return;
      links.textContent = {context:'前后 15 秒',turn:'同一回合',session:'同一会话前后 10 分钟'}[mode];
      if (page.more || page.gap) links.append(' · 仅显示部分记录');
      if (mode === 'turn') {
        const stages = [['turn.accepted','模型受理'],['turn.first','首次输出'],['tool','工具调用'],
          ['turn.settled','回合结算'],['delivery.receipt','平台回执']];
        const list = document.createElement('ul');
        for (const [event,label] of stages) {
          const item = document.createElement('li');
          const rows = page.rows.filter(entry=>entry.event === event);
          const found = rows.length ? time(rows[0].ts)+(rows.length>1?' · '+rows.length+' 条':'') : '本次查询无记录';
          item.textContent = label+' · '+found;
          list.append(item);
        }
        links.append(list);
      }
      for (const item of page.rows) {
        const link = document.createElement('button');
        link.type = 'button';
        link.textContent = time(item.ts)+' · '+item.event+' · '+item.message.slice(0,100);
        link.onclick = ()=>inspect(item).catch(error);
        links.append(link);
      }
      if (!page.rows.length) links.append(' · 未采集到关联事件或记录已到期');
    }
    action('context',()=>timeline('context'));
    if (key) action('session',()=>timeline('session'));
    if (turnId) action('turn',()=>timeline('turn'));
    if (key || turnId) await timeline(turnId ? 'turn' : 'session');
  }
  function render(rows,prepend=false) {
    const nodes = document.createDocumentFragment();
    for (const row of rows) {
      if (ids.has(row.id)) continue;
      ids.add(row.id);
      const node = document.createElement('div');
      node.className = 'log-entry is-'+row.level.toLowerCase();
      node.dataset.id = row.id;
      node.tabIndex = 0;
      node.setAttribute('role','button');
      node.onclick = ()=>{ if (!selected()) inspect(row).catch(error); };
      node.onkeydown = e=>{ if (e.key==='Enter') inspect(row).catch(error); };
      node.textContent = filter.terminal ? row.line ?? row.message :
        time(row.ts)+'  '+row.level.padEnd(7)+' ['+nameOf(row.source)+' / '+row.component+'] '+row.message;
      nodes.append(node);
    }
    const prior = term.scrollHeight;
    if (prepend) term.prepend(nodes);
    else term.append(nodes);
    while (term.childElementCount > 2000) {
      const old = prepend ? term.lastElementChild : term.firstElementChild;
      ids.delete(old.dataset.id);
      old.remove();
    }
    if (prepend) term.scrollTop += Math.max(0,term.scrollHeight-prior);
    else if (!paused) term.scrollTop = term.scrollHeight;
  }
  function selected() {
    const sel = getSelection();
    return sel && !sel.isCollapsed && term.contains(sel.anchorNode);
  }
  function pause(value) {
    paused = value;
    button('pause').textContent = paused ? '继续跟随' : '暂停跟随';
    if (!paused) {
      if (count > pending.length) note.textContent = '积压超过 2000 条，已显示最近记录，可查询历史。';
      render(pending);
      pending = [];
      count = 0;
      term.scrollTop = term.scrollHeight;
    }
    button('bottom').textContent = count ? '新增 '+count+' 条 ↓' : '回到底部';
  }
  function clear() {
    ids.clear();
    pending = [];
    count = 0;
    term.replaceChildren();
    info.hidden = true;
    pause(false);
  }
  function leave() { generation++; stop?.(); scope?.abort(); stop = null; }
  function open() {
    const next = readFilter();
    leave();
    scope = new AbortController();
    clear();
    note.textContent = '';
    filter = next;
    cursor = null;
    button('older').disabled = true;
    void sources(scope.signal).catch(error);
    stop = follow(filter,(page,first)=>{
      if (page.gap) note.textContent = '部分日志缺失或达到扫描上限，请缩小时间范围。';
      if (first) {
        cursor = page.before;
        button('older').disabled = !page.more;
      }
      if (!paused && !selected()) render(page.rows);
      else {
        pending = pending.concat(page.rows).slice(-2000);
        count += page.rows.length;
        pause(true);
      }
    },message=>{ $('.log-state').textContent = message; });
  }
  form.onsubmit = e=>{ e.preventDefault(); try {open();} catch (err) {error(err);} };
  form.onchange = e=>{
    if (e.target===f.source) { f.runId.value = ''; refreshRuns(); }
    if (e.target.matches('select')) form.requestSubmit();
  };
  term.onscroll = ()=>{ if (!paused && term.scrollTop+term.clientHeight < term.scrollHeight-6) pause(true); };
  action('filters',()=>{ $('.log-filter').hidden = !$('.log-filter').hidden; });
  action('older',async ()=>{
    if (!cursor) return;
    const version = generation;
    button('older').disabled = true;
    pause(true);
    try {
      const page = await request('query',{ ...filter, before:cursor },scope.signal);
      if (version!==generation) return;
      render(page.rows,true);
      cursor = page.before;
      button('older').disabled = !page.more;
    } catch (e) { if (version===generation) button('older').disabled = false; throw e; }
  });
  action('reset',()=>{ form.reset(); open(); });
  action('pause',()=>pause(!paused));
  action('bottom',()=>pause(false));
  action('clear',clear);
  action('copy',async ()=>{ await navigator.clipboard.writeText(term.innerText); note.textContent = '已复制当前视图'; });
  action('wrap',()=>{button('wrap').textContent = term.classList.toggle('is-nowrap') ? '自动换行' : '取消换行';});
  function resize(delta) {
    font = Math.max(10,Math.min(22,font+delta));
    term.style.fontSize = font+'px';
  }
  action('smaller',()=>resize(-2));
  action('larger',()=>resize(2));
  action('screen',()=>document.fullscreenElement ? document.exitFullscreen() : host.requestFullscreen());
  host.addEventListener('fullscreenchange',()=>{button('screen').textContent = document.fullscreenElement ? '退出全屏':'全屏';});
  action('download',async ()=>{
    const criteria = {...filter,end:filter.end || Date.now()};
    if (await confirm('导出日志','按当前查询条件导出 '+(criteria.source ? nameOf(criteria.source) : control?'全部来源':'Nexus')+
        ' 截至 '+time(criteria.end)+' 的最近 10000 条记录。第三方输出可能包含隐私信息，请妥善保管。','导出')) {
      download(await request('export',criteria,scope.signal),'logs-'+Date.now()+'.jsonl');
    }
  });
  return {open,leave};
}

export function storageManager(host,{client,confirm,control=false}) {
  const {request} = client;
  host.classList.add('log-desk');
  host.innerHTML = '<div class="log-actions">'+select('partition','分区',[])+btn('refresh','刷新')+
    '<span class="log-space"></span></div><div class="log-stat"></div>'+
    '<form class="log-policy"><fieldset class="log-options">'+
    select('level','终端级别',levels)+select('format','打印格式',[['auto','自动'],['text','文本'],['jsonl','JSONL']])+
    field('days','保留天数','number')+field('capacity','容量上限 (MiB)','number')+
    field('debugComponent','临时调试组件（15 分钟）')+
    field('singleStream','统一输出到 stdout','checkbox')+
    (control ? '<div class="log-options log-external">'+
      select('parser','识别方式',[['auto','自动'],['text','文本'],['json','JSON']])+
      select('encoding','输出编码（重启生效）',['utf-8','gb18030','big5','shift_jis'])+
      field('capture','保存双流','checkbox')+field('follow','转发到托管终端','checkbox')+'</div>' : '')+
    '<div class="log-actions"><button type="submit" class="primary">保存策略</button></div></fieldset></form>'+
    '<div class="log-actions">'+field('until','清理此时间前的已封段','datetime-local')+btn('preview','预览清理','danger')+
    '</div><div class="log-note" role="status"></div>';
  const $ = s=>host.querySelector(s);
  const form = $('form'), f = form.elements, partition = $('[name=partition]'), note = $('.log-note');
  const preview = $('[data-act=preview]');
  let entries = [], scope, selected;
  function paint() {
    selected = entries.find(x=>x.source===partition.value);
    if (!selected) return;
    const {source,policy,active,writable,bytes,oldest,segments,incomplete} = selected;
    $('fieldset').disabled = preview.disabled = !writable;
    const external = !['control-center','nexus'].includes(source);
    if (control) {
      $('.log-external').hidden = source==='control-center';
      for (const key of ['parser','encoding','capture']) f[key].disabled = !external;
    }
    $('.log-stat').textContent = [
      'state/logs/'+(external?'services/':'')+source+'/',
      size(bytes)+' / '+policy.capacity+' MiB · '+segments+' 段',
      '最早可查 '+time(oldest), '最近写入 '+time(active?.lastWrite),
      '丢弃 '+(active?.dropped||0)+' 条 · 漏印 '+(active?.missedPrints||0)+' 条',
      incomplete ? '未正常封段 '+incomplete+' 个' : '',
      active?.warning || '',
      active?.error ? '写入异常，历史可能有缺口 · '+active.error : '',
      !writable ? '当前只读，独立运行时请在 Nexus 管理此分区。':'',
    ].filter(Boolean).join('   ｜   ');
    for (const [key,value] of Object.entries(policy)) {
      if (!f[key]) continue;
      if (f[key].type==='checkbox') f[key].checked = value;
      else f[key].value = key==='debugComponent' && policy.debugUntil<Date.now() ? '' : value;
    }
  }
  async function open() {
    scope?.abort();
    scope = new AbortController();
    note.textContent = '';
    try {
      const {sources,free} = await request('storage',{},scope.signal);
      entries = sources;
      $('.log-space').textContent = '磁盘可用 '+size(free)+' · 分区合计 '+size(entries.reduce((n,x)=>n+x.bytes,0));
      pick(partition,entries.map(x=>[x.source,nameOf(x.source)]));
      paint();
    } catch (e) {if (e.name!=='AbortError') note.textContent = e.message;}
  }
  partition.onchange = ()=>{note.textContent='';paint();};
  $('[data-act=refresh]').onclick = open;
  form.onsubmit = async e=>{
    e.preventDefault();
    if (!selected) return;
    const {source,policy} = selected, patch = { revision:policy.revision };
    for (const el of form.elements) {
      if (!el.name || el.disabled || el.closest('[hidden]')) continue;
      patch[el.name] = el.type==='checkbox'? el.checked : el.type==='number'? Number(el.value) : el.value.trim();
    }
    try {
      if ((patch.days<policy.days || patch.capacity<policy.capacity) &&
        !await confirm('缩短日志保留范围','超出 '+patch.days+' 天或 '+patch.capacity+' MiB 的已封段将在轮转时删除，当前分区共 '+size(selected.bytes)+'。','保存策略')) return;
      await request('policy',{source,policy:patch},scope.signal);
      await open();
      note.textContent = '日志策略已保存';
    } catch (e) { note.textContent = e.message; }
  };
  preview.onclick = async ()=>{
    const until = Date.parse($('[name=until]').value);
    if (!until || until>Date.now()) { note.textContent = '请选择不晚于当前时间的截止时间'; return; }
    const source = selected.source;
    try {
      const plan = await request('cleanup/preview',{source,until},scope.signal);
      if (!plan.count) { note.textContent = '没有符合条件的已封段'; return; }
      if (!await confirm('清理 '+nameOf(source)+' 日志','删除 '+time(until)+' 之前的 '+plan.count+' 个已封段，预计释放 '+size(plan.bytes)+
        '。此操作无法撤销，活动段、追踪和审计均保留。','确认清理')) return;
      const result = await request('cleanup/confirm',{source,until,token:plan.token},scope.signal);
      await open();
      note.textContent = '已清理 '+result.count+' 段，释放 '+size(result.bytes)+'，跳过 '+result.skipped+' 段。';
    } catch (e) { note.textContent = e.message; }
  };
  return { open, leave:()=>scope?.abort() };
}

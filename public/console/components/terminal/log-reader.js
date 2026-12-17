// 两个宿主只共享阅读和管理交互。凭证、可见分区与危险操作确认由宿主提供。
import { modalHtml, openModal, wireModal } from '../modal/modal.js';
import { esc } from '../../js/ui.js';
import { bindTerminalCommand, terminalHtml, terminalLineHtml, renderTerminalLines } from './terminal.js';
import { inlineActions, renderFields, getSwitch, setSwitch, bindSwitches, setSelectOptions } from '../form/form.js';
import { tableToolbarHtml } from '../table/table.js';
import { keyValueHtml } from '../key-value/key-value.js';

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
          status('实时');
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

const options = values => values.map(item => {
  const [value,label] = Array.isArray(item) ? item : [item,item];
  return {value,label};
});
function pick(node, values) {
  const next = values.some(([value])=>value===node.value) ? node.value : values[0]?.[0];
  setSelectOptions(node,options(values),next);
}
const actionItem = (id,label,variant='') => ({label,variant,attrs:{'data-act':id}});
const actions = (...items) => inlineActions({items:items.filter(Boolean).map(args=>actionItem(...args))});
const select = (name,label,values) => ({name,label,type:'select',options:options(values)});

export function logViewer(host,{client, control = false, confirm, command}) {
  const {request,follow} = client;
  const $ = s=>host.querySelector(s);
  const button = name=>$('[data-act="'+name+'"]');
  const advanced = [
    ...(control ? [select('source','来源',[['','全部来源']])] : []),
    select('level','级别',[['','全部级别'],...levels,'UNKNOWN']),
    select('runId','启动批次',[['','全部']]),
    select('channel','通道',[['','全部'],'stdout','stderr',['event','事件']]),
    {name:'component',label:'组件',type:'text'}, {name:'event',label:'事件名',type:'text'},
    {name:'platform',label:'平台',type:'text'}, {name:'plugin',label:'插件',type:'text'},
    {name:'start',label:'开始时间',type:'datetime'}, {name:'end',label:'结束时间',type:'datetime'},
  ];
  host.classList.add('log-desk');
  host.innerHTML = '<form>'+tableToolbarHtml({
    search:{id:'log-search',placeholder:'搜索日志或回合编号'},
    extra:actions(['filters','筛选']),
    meta:'连接中', metaId:'log-state',
    actions:actions(['bottom','回到底部'],['settings','日志设置'],['screen','全屏']),
  })+'<div class="log-options" hidden><div class="log-filter"></div>'+
      actions(['reset','重置'],['download','导出'],['query','应用筛选','primary'])+'</div></form>'+
    '<div class="log-area">'+terminalHtml({height:0,label:'日志内容'})+
    '<aside class="log-info" hidden></aside></div><div role="alert" class="log-note"></div>'+
    modalHtml({id:'logSettings',title:'日志设置',wide:true,body:'<div id="opsManager"></div>'});
  renderFields($('.log-filter'), advanced.map(item=>({...item,name:'log-'+item.name})));
  const settings = $('#logSettings');
  const manager = storageManager($('#opsManager'),{client,control,confirm});
  document.body.append(settings);
  const closeSettings = wireModal(settings,{onClose:manager.leave});
  action('settings',async ()=>{
    if (document.fullscreenElement) await document.exitFullscreen();
    openModal(settings);
    await manager.open();
  });
  button('bottom').hidden = true;
  const form = $('form'), term = $('.terminal'), info = $('aside'), note = $('.log-note');
  const f = Object.fromEntries([...advanced,{name:'search'}].map(({name})=>[name,$('#log-'+name)]));
  $('#log-state').setAttribute('role','status');
  let stop, filter, cursor, scope, paused = false, count = 0, loading = false, trimmed = false, debounce, pending = [], runs = [], generation = 0;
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
    const data = Object.fromEntries(Object.entries(f).map(([name,el])=>[name,el.value.trim()]));
    for (const key of ['start','end']) data[key] = data[key] ? Date.parse(data[key]) : undefined;
    if (data.start && data.end && data.start > data.end) throw Error('结束时间不能早于开始时间');
    return data;
  }
  async function inspect(row) {
    const {key,turnId,pluginId} = row.attributes;
    info.hidden = false;
    info.innerHTML = actions(['close','关闭'],['context','前后文'],
      key && ['session','同一会话'],turnId && ['turn','同一回合'])+
      '<h3></h3><pre></pre><div class="log-jumps"></div><div></div>';
    info.scrollTop = 0;
    info.querySelector('h3').textContent = row.event;
    info.querySelector('pre').textContent = JSON.stringify(row,null,2);
    const links = info.lastElementChild;
    const jumps = [];
    if (!control && turnId) {
      jumps.push({label:'用量与花费',attrs:{'data-view':'overview','data-target':'usageMsg'}},
        {label:'提示词结构',attrs:{'data-view':'prompt-blocks'}});
    }
    if (!control && pluginId && /^[\w-]+$/.test(pluginId)) {
      jumps.push({label:'插件审计',attrs:{'data-view':'plugins','data-sub':pluginId,'data-page-tab':'audit'}});
    }
    if (jumps.length) $('.log-jumps').innerHTML = inlineActions({items:jumps});
    action('close',()=>{info.hidden = true;});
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
      if (page.rows.length) {
        links.insertAdjacentHTML('beforeend',inlineActions({items:page.rows.map((item,i)=>({
          label:time(item.ts)+' · '+item.event+' · '+item.message.slice(0,100), attrs:{'data-index':i},
        }))}));
        links.onclick = e=>{
          const item = page.rows[e.target.closest('[data-index]')?.dataset.index];
          if (item) inspect(item).catch(error);
        };
      }
      if (!page.rows.length) links.append(' · 未采集到关联事件或记录已到期');
    }
    action('context',()=>timeline('context'));
    if (key) action('session',()=>timeline('session'));
    if (turnId) action('turn',()=>timeline('turn'));
    if (key || turnId) await timeline(turnId ? 'turn' : 'session');
  }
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
        tone,time:time(row.ts),tag:row.level,text:'['+nameOf(row.source)+' / '+row.component+'] '+row.message,
      });
    }).join('');
    const nodes = template.content;
    Array.from(nodes.children).forEach((node,i)=>{
      const row = fresh[i];
      node.dataset.id = row.id;
      node.dataset.cursor = row.cursor;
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
    ids.clear();
    trimmed = false;
    cursor = null;
    pending = [];
    count = 0;
    renderTerminalLines(term, [], {placeholder});
    info.hidden = true;
    pause(false);
  }
  function leave() { clearTimeout(debounce); closeSettings(); generation++; stop?.(); scope?.abort(); stop = null; }
  function open() {
    let next;
    try { next = readFilter(); } catch (err) { error(err); return; }
    leave();
    scope = new AbortController();
    clear('正在读取日志…');
    note.textContent = '';
    filter = next;
    cursor = null;
    loading = false;
    if (!$('.log-options').hidden) void sources(scope.signal).catch(error);
    stop = follow(filter,(page,first)=>{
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
      $('#log-state').textContent = message;
      if (!ids.size && message!=='连接中' && message!=='实时') {
        renderTerminalLines(term, [], {placeholder:message});
      }
    });
  }
  form.onsubmit = e=>{ e.preventDefault(); open(); };
  form.onkeydown = e=>{ if (e.key==='Enter' && e.target.matches('input')) { e.preventDefault(); open(); } };
  action('query',open);
  form.onchange = e=>{
    if (e.target===f.source) { f.runId.value = ''; refreshRuns(); }
    if (e.target.matches('select')) form.requestSubmit();
  };
  f.search.oninput = () => {
    clearTimeout(debounce);
    debounce = setTimeout(open,300);
  };
  async function older() {
    if (loading || !cursor) return;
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
    const options = $('.log-options');
    options.hidden = !options.hidden;
    if (!options.hidden) return sources(scope.signal);
  });
  action('reset',()=>{ form.reset(); refreshRuns(); open(); });
  action('bottom',()=>pause(false));
  if (command) bindTerminalCommand($('.log-area'), async text=>{
    const result = await command(text);
    if (!result) return false;
    if (result.clear) { clear(); return; }
    if (Object.values(filter).some(Boolean)) { form.reset(); open(); }
    else pause(false);
    if (!result.ok) note.textContent = result.error || '命令执行失败，请查看日志。';
  },error);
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

function storageManager(host,{client,confirm,control=false}) {
  const {request} = client;
  const $ = s=>host.querySelector(s);
  host.classList.add('log-desk');
  host.innerHTML = tableToolbarHtml({
    refresh:true, filters:control ? [{id:'partition',domId:'log-partition',label:'日志分区',options:[]}] : [],
    meta:'读取中',metaId:'log-space',
  })+'<div class="log-stat"></div><div role="status" class="log-note"></div>'+
    '<form class="log-policy"></form><div class="log-cleanup"></div>';
  const form = $('form'), partition = $('#log-partition'), note = $('.log-note');
  const policyFields = [
    select('level','终端级别',levels),
    select('format','打印格式',[['auto','自动'],['text','文本'],['jsonl','JSONL']]),
    {name:'days',type:'number',label:'保留天数',min:1,max:365,unit:'天',required:true},
    {name:'capacity',type:'number',label:'容量上限',min:1,max:8192,unit:'MiB',required:true},
    {name:'debugComponent',type:'text',label:'临时调试组件',placeholder:'留空关闭，填写后生效 15 分钟',maxlength:64},
    {name:'singleStream',type:'switch',label:'统一输出到 stdout'},
  ];
  const serviceFields = [
    select('parser','识别方式',[['auto','自动'],['text','文本'],['json','JSON']]),
    select('encoding','输出编码',['utf-8','gb18030','big5','shift_jis']),
    {name:'capture',type:'switch',label:'保存标准输出和错误输出'},
  ];
  bindSwitches(form);
  renderFields($('.log-cleanup'),[
    {type:'section',label:'清理日志',hint:'只清理截止时间前已结束写入的日志。当前写入的日志、追踪和审计均保留。'},
    {name:'log-until',label:'截止时间',type:'datetime'},
    {type:'action',items:[actionItem('preview','预览清理','danger')]},
  ]);
  const preview = $('[data-act=preview]');
  let entries = [], scope, selected, fields;
  function paint() {
    selected = partition ? entries.find(x=>x.source===partition.value) : entries[0];
    form.hidden = $('.log-cleanup').hidden = !selected;
    if (!selected) {
      $('.log-stat').textContent = '暂无可用日志分区';
      return;
    }
    const {source,policy,active,writable,bytes,oldest,segments,incomplete} = selected;
    const external = !['control-center','nexus'].includes(source);
    const location = 'state/logs/'+(external?'services/':'')+source+'/';
    $('.log-stat').innerHTML = keyValueHtml({rows:[
      ['日志目录','<code>'+esc(location)+'</code>'],
      ['已用空间',size(bytes)+' / '+policy.capacity+' MiB · '+segments+' 段'],
      ['最早可查',time(oldest)],['最近写入',time(active?.lastWrite)],
      ['丢弃记录',(active?.dropped||0)+' 条'],['未打印记录',(active?.missedPrints||0)+' 条'],
      incomplete && ['未正常封段',incomplete+' 个'],
      active?.warning && {wide:true,label:'提示',value:esc(active.warning)},
      active?.error && {wide:true,label:'写入异常',value:esc(active.error)},
      !writable && {wide:true,label:'只读',value:'请在独立运行的 Nexus 中管理此分区。'},
    ]});
    fields = [...policyFields];
    if (control && external) fields.push(...serviceFields);
    if (control && source!=='control-center') fields.push({name:'follow',type:'switch',label:'转发到托管终端'});
    renderFields(form,[
      {type:'section',label:'日志策略',hint:external?'输出编码在下次启动该服务时生效。':''},
      ...fields.map(field=>({...field,name:'log-policy-'+field.name})),
      {type:'actions',primary:'保存策略'},
    ]);
    $('fieldset').disabled = preview.disabled = !writable;
    for (const field of fields) {
      const key = field.name, el = $('#log-policy-'+key);
      if (field.type==='switch') setSwitch(el, policy[key]);
      else el.value = key==='debugComponent' && policy.debugUntil<Date.now() ? '' : policy[key];
    }
  }
  function reset() {
    selected = null;
    form.hidden = $('.log-cleanup').hidden = true;
    $('.log-stat').textContent = '';
    $('#log-space').textContent = '读取中';
    if (partition) partition.disabled = true;
  }
  reset();
  async function open() {
    scope?.abort();
    reset();
    scope = new AbortController();
    note.textContent = '';
    try {
      const {signal} = scope;
      const {sources,free} = await request('storage',{},signal);
      if (signal.aborted) return;
      entries = sources;
      $('#log-space').textContent = '磁盘可用 '+size(free)+' · 分区合计 '+size(entries.reduce((n,x)=>n+x.bytes,0));
      if (partition) {
        pick(partition,entries.map(x=>[x.source,nameOf(x.source)]));
        partition.disabled = !entries.length;
      }
      paint();
    } catch (e) {
      if (e.name!=='AbortError') {
        $('#log-space').textContent = '读取失败';
        note.textContent = e.message;
      }
    }
  }
  if (partition) partition.onchange = ()=>{note.textContent='';paint();};
  $('[data-table-refresh]').onclick = open;
  form.onsubmit = async e=>{
    e.preventDefault();
    if (!selected?.writable) return;
    const {source,policy} = selected, patch = { revision:policy.revision };
    for (const {name,type} of fields) {
      const el = $('#log-policy-'+name);
      patch[name] = type==='switch' ? getSwitch(el) : type==='number' ? Number(el.value) : el.value.trim();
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
    if (!selected?.writable) return;
    const until = Date.parse($('#log-until').value);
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

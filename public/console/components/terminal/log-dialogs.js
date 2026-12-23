import { modalHtml, openModal, wireModal } from '../modal/modal.js';
import { cardHtml } from '../card/card.js';
import { collapseHtml } from '../collapse/collapse.js';
import { esc } from '../../js/ui.js';
import { inlineActions, renderFields, getSwitch, setSwitch, bindSwitches, setSelectOptions } from '../form/form.js';
import { tableToolbarHtml, dataTableHtml, initDataTables } from '../table/table.js';
import { keyValueHtml } from '../key-value/key-value.js';

export const time = value => value ? new Date(value).toLocaleString('zh-CN',{hour12:false}) : '—';
const size = n => n == null ? '未知' : n < 1024 ? n+' B' : n < 1048576 ?
  (n/1024).toFixed(1)+' KiB' : (n/1048576).toFixed(1)+' MiB';

export const levels = ['TRACE','DEBUG','INFO','WARN','ERROR','FATAL'];
const download = (blob,name) => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  a.click();
  setTimeout(()=>URL.revokeObjectURL(a.href),1000);
};

export const options = values => values.map(item => {
  const [value,label] = Array.isArray(item) ? item : [item,item];
  return {value,label};
});
export function pick(node, values) {
  const next = values.some(([value])=>value===node.value) ? node.value : values[0]?.[0];
  setSelectOptions(node,options(values),next);
}
const actionItem = (id,label,variant='') => ({label,variant,attrs:{'data-act':id}});
export const actions = (...items) => inlineActions({items:items.filter(Boolean).map(args=>actionItem(...args))});
const select = (name,label,values) => ({name,label,type:'select',options:options(values)});

const card = (title,body,description='',id='') => cardHtml({id,title,body,description,variant:'surface',headLevel:4});
const closeItem = label => ({label,attrs:{'data-modal-close':''}});

// 弹窗与一次打开周期绑定，关闭后中止读取、移除键盘监听并恢复焦点。
async function logDialog(id,title,body,items) {
  if (document.fullscreenElement) await document.exitFullscreen();
  const scope = new AbortController();
  const template = document.createElement('template');
  template.innerHTML = modalHtml({id,title,wide:true,body:'<div class="card-stack">'+body+'</div>',
    footer:'<span class="modal-status" role="status"></span>'+inlineActions({items})});
  const host = template.content.firstElementChild;
  document.body.append(host);
  const $ = selector=>host.querySelector(selector);
  const note = $('.modal-status');
  const close = wireModal(host,{signal:scope.signal,onBeforeClose:()=>dialog.beforeClose?.(),
    onClose(){ scope.abort(); host.remove(); }});
  const dialog = {host,$,note,close,signal:scope.signal};
  openModal(host);
  return dialog;
}

export async function showFilters({request,confirm,nameOf,filter,apply}) {
  const fields = [
    select('channel','通道',[['','全部'],'stdout','stderr',['event','事件']]),
    select('component','组件',[]), select('event','事件名',[]),
    select('platform','平台',[]), select('plugin','插件',[]),
    {name:'start',label:'开始时间',type:'datetime'}, {name:'end',label:'结束时间',type:'datetime'},
  ];
  const { $, note, close, signal } = await logDialog('logFilters','筛选日志',
    card('日志来源','<div id="log-origin"></div>')+card('时间范围','<div id="log-range"></div>'),
    [actionItem('download','导出'),actionItem('reset','重置'),closeItem('取消'),actionItem('query','应用筛选','primary')]);
  const input = key=>$('#log-'+key);
  const mount = (target,items)=>renderFields($(target),items.map(x=>({...x,name:'log-'+x.name})));
  mount('#log-origin',fields.slice(0,-2));
  mount('#log-range',fields.slice(-2));
  $('[data-act=reset]').onclick = ()=>{ apply({},true); close(); };
  const query = $('[data-act=query]'), downloadButton = $('[data-act=download]');
  query.disabled = downloadButton.disabled = true;
  let entries = [], plugins = [], platforms = [];
  try {
    ({entries = [], plugins = [], platforms = []} = await request('choices',
      { source:filter.source, runId:filter.runId },signal));
  } catch (error) {
    if (signal.aborted) return;
    note.textContent = '日志选项读取失败：' + error.message;
  }
  if (signal.aborted) return;
  const setChoices = (field,values,selected = '') => {
    const list = [...new Set([...values,selected].filter(Boolean))].sort();
    setSelectOptions(input(field),options([['','全部'],...list]),selected);
  };
  setChoices('component',entries.map(row=>row[0]),filter.component);
  setChoices('plugin',[...plugins,...entries.map(row=>row[3])],filter.plugin);
  setChoices('platform',[...platforms,...entries.map(row=>row[2])],filter.platform);
  function events(selected) {
    const component = input('component').value;
    setChoices('event',entries.filter(row=>!component || row[0]===component).map(row=>row[1]),selected);
  }
  events(filter.event);
  input('component').onchange = ()=>events('');
  query.disabled = downloadButton.disabled = false;
  for (const {name,type} of fields) {
    const value = filter[name];
    if (value) input(name).value = type==='datetime' ? new Date(value+8*3600000).toISOString().slice(0,16) : value;
  }
  function read() {
    const draft = {};
    for (const {name,type} of fields) {
      const value = input(name).value.trim();
      if (value) draft[name] = type==='datetime' ? Date.parse(value+'+08:00') : value;
    }
    if (draft.start > draft.end) throw Error('结束时间不能早于开始时间');
    return draft;
  }
  $('[data-act=query]').onclick = ()=>{
    try { apply(read()); close(); } catch(e) { note.textContent = e.message; }
  };
  const save = $('[data-act=download]');
  save.hidden = !confirm;
  save.onclick = async ()=>{
    save.disabled = true;
    try {
      const criteria = {...filter};
      for (const field of fields) delete criteria[field.name];
      Object.assign(criteria,read());
      if (criteria.event || criteria.component) delete criteria.minLevel;
      criteria.end ||= Date.now();
      if (await confirm('导出日志','按当前条件导出 '+(criteria.source ? nameOf(criteria.source) : '全部可见来源')+
        ' 截至 '+time(criteria.end)+' 的最近 10000 条记录。第三方输出可能包含隐私信息，请妥善保管。','导出')) {
        download(await request('export',criteria,signal),'logs-'+Date.now()+'.jsonl');
      }
    } catch(e) { note.textContent = e.message; }
    finally { save.disabled = false; }
  };
}

export async function showDetail(row,{request,control,nameOf}) {
  const {host,$,close,signal} = await logDialog('logDetail','日志详情','',[closeItem('关闭')]);
  const stack = $('.card-stack');
  let pending;
  function display(row, parent) {
    pending?.abort();
    const {key,turnId,pluginId,platform} = row.attributes;
    const jumps = [];
    if (!control && turnId) {
      jumps.push({label:'用量与花费',attrs:{'data-view':'overview','data-target':'usageMsg'}},
        {label:'提示词结构',attrs:{'data-view':'prompt-blocks'}});
    }
    if (!control && pluginId && /^[\w-]+$/.test(pluginId)) {
      jumps.push({label:'插件审计',attrs:{'data-view':'plugins','data-sub':pluginId,'data-page-tab':'audit'}});
    }
    if (parent) jumps.unshift(actionItem('back','返回原记录'));
    const modes = [['context','前后 15 秒']];
    if (key) modes.push(['session','同一会话 · 前后 10 分钟']);
    if (turnId) modes.push(['turn','同一回合']);
    const summary = keyValueHtml({rows:[
      ['时间',time(row.ts)],['级别',esc(row.level)],
      ['来源',esc(nameOf(row.source))],['组件',esc(row.component)],
      ['事件',esc(row.event)],['通道',esc(row.channel)],
      platform && ['平台',esc(platform)],pluginId && ['插件',esc(pluginId)],
      key && ['会话标识',esc(key)],turnId && ['回合',esc(turnId)],
      {wide:true,label:'内容',value:'<span class="log-json">'+esc(row.message)+'</span>'},
    ]});
    stack.innerHTML = card('事件信息',summary+(jumps.length ? inlineActions({items:jumps}) : ''))+
      collapseHtml({title:'完整记录',body:'<pre class="log-json">'+esc(JSON.stringify(row,null,2))+'</pre>'})+
      collapseHtml({title:'关联日志',elementId:'logRelated',body:
        '<div class="card-stack">'+tableToolbarHtml({filters:[{id:'range',label:'关联范围',options:options(modes),value:modes.at(-1)[0]}]})+
        '<div class="card-stack" data-related></div></div>'});
    $('.modal-body').scrollTop = 0;
    for (const jump of host.querySelectorAll('[data-view]')) jump.onclick = close;
    if (parent) $('[data-act=back]').onclick = ()=>display(parent);
    const container = $('[data-related]');
    const rangeSelect = $('[data-filter=range]');
    async function timeline() {
      pending?.abort();
      const controller = pending = new AbortController();
      const mode = rangeSelect.value;
      const range = mode === 'context' ? 15000 : 600000;
      const related = mode === 'turn' ? {key,turnId} :
        {key:mode === 'session' ? key : undefined,start:row.ts-range,end:row.ts+range};
      container.textContent = '正在读取…';
      try {
        const page = await request('query',{source:row.source,runId:row.runId,...related,limit:100},controller.signal);
        if (controller.signal.aborted) return;
        let stages = '';
        if (mode==='turn') {
          const points = [['turn.accepted','模型受理'],['turn.first','首次输出'],['tool','工具调用'],
            ['turn.settled','回合结算'],['delivery.receipt','平台回执']];
          stages = keyValueHtml({rows:points.map(([event,label])=>{
            const rows = page.rows.filter(entry=>entry.event===event);
            return [label,rows.length ? time(rows[0].ts)+(rows.length>1?' · '+rows.length+' 条':'') : '本次查询无记录'];
          })});
        }
        container.innerHTML = stages+(page.more || page.gap ? '<span class="meta">仅显示部分记录</span>' : '')+
          dataTableHtml({fit:true,columns:[{label:'时间 / 事件',width:'32%'},{label:'内容'},{label:'操作',width:'84px'}],
            rows:page.rows.map((item,index)=>[time(item.ts)+'<br><code>'+esc(item.event)+'</code>',
              esc(item.message.length>160 ? item.message.slice(0,160)+'…' : item.message),
              item.id===row.id ? '当前' : inlineActions({items:[{label:'查看',small:true,attrs:{'data-index':index}}]})]),
            empty:'未采集到关联事件或记录已到期'});
        initDataTables(container);
        container.onclick = e=>{
          const item = page.rows[e.target.closest('[data-index]')?.dataset.index];
          if (item) display(item,parent || row);
        };
      } catch(e) { if (!controller.signal.aborted) container.textContent = e.message; }
    }
    rangeSelect.onchange = timeline;
    const group = $('#logRelated');
    group.ontoggle = ()=>{ if (group.open && group.isConnected && !container.childNodes.length) void timeline(); };
  }
  signal.addEventListener('abort',()=>pending?.abort());
  display(row);
}

export async function showSettings({request,confirm,control,nameOf,source}) {
  const dialog = await logDialog('logSettings','日志设置',
    (control ? tableToolbarHtml({filters:[{id:'partition',domId:'log-partition',label:'日志分区',options:[]}]}) : '')+
    card('存储概况','<div class="log-stat">正在读取…</div>')+
    '<form id="log-policy" class="card-stack" hidden>'+
      card('日志策略','<div id="log-basic"></div>')+
      card('清理日志','<div class="card-stack"><div id="log-expiry"></div>'+
        actions(['cleanup','清理','danger'])+'</div>',
        '只清理截止时间前已结束写入的日志。当前写入的日志、追踪和审计均保留。','log-cleanup')+
      collapseHtml({title:'高级设置',body:'<div id="log-extra"></div>'})+'</form>',
    [closeItem('取消'),actionItem('save','保存','primary')]);
  const { $, note, signal, close } = dialog;
  const form = $('#log-policy'), partition = $('#log-partition'), save = $('[data-act=save]');
  const policyFields = [
    select('level','终端级别',levels),
    select('format','打印格式',[['auto','自动'],['text','文本'],['jsonl','JSONL']]),
    {name:'days',type:'number',label:'保留天数',min:1,max:365,unit:'天'},
    {name:'capacity',type:'number',label:'容量上限',min:1,max:8192,unit:'MiB'},
    {name:'debugComponent',type:'text',label:'临时调试组件',placeholder:'留空关闭，填写后生效 15 分钟',maxlength:64},
    {name:'singleStream',type:'switch',label:'统一输出到 stdout'},
  ];
  const serviceFields = [
    select('parser','识别方式',[['auto','自动'],['text','文本'],['json','JSON']]),
    select('encoding','输出编码',['utf-8','gb18030','big5','shift_jis']),
    {name:'capture',type:'switch',label:'保存标准输出和错误输出'},
  ];
  bindSwitches(form);
  renderFields($('#log-expiry'),[{name:'log-until',label:'截止时间',type:'datetime'}]);
  const cleanup = $('[data-act=cleanup]');
  let entries, free, selected, fields, initial, busy = false;
  function values() {
    const patch = {};
    for (const {name,type} of fields) {
      const el = $('#log-policy-'+name);
      patch[name] = type==='switch' ? getSwitch(el) : type==='number' ? Number(el.value) : el.value.trim();
    }
    return patch;
  }
  const dirty = ()=>selected?.writable && JSON.stringify(values())!==initial;
  const discard = ()=>!dirty() || confirm('放弃修改','当前分区的设置尚未保存，确定放弃修改？','放弃修改');
  dialog.beforeClose = ()=>!busy && discard();
  function lock(value) {
    busy = value;
    if (partition) partition.disabled = busy || !entries?.length;
    save.disabled = cleanup.disabled = busy || !selected?.writable;
    form.inert = busy || !selected?.writable;
  }
  function paint() {
    selected = partition ? entries.find(x=>x.source===partition.value) : entries[0];
    $('#log-cleanup').hidden = !selected?.writable;
    $('#log-until').value = '';
    form.hidden = !selected;
    if (!selected) { $('.log-stat').textContent = '暂无可用日志分区'; return; }
    const {source,policy,active,writable,bytes,oldest,segments,incomplete} = selected;
    const external = !['control-center','nexus'].includes(source);
    const location = 'state/logs/'+(external?'services/':'')+source+'/';
    $('.log-stat').innerHTML = keyValueHtml({rows:[
      ['日志目录','<code>'+esc(location)+'</code>'],
      ['已用空间',size(bytes)+' / '+policy.capacity+' MiB · '+segments+' 段'],
      ['磁盘可用',size(free)],['分区合计',size(entries.reduce((n,x)=>n+x.bytes,0))],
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
    const specs = fields.map(field=>({...field,name:'log-policy-'+field.name}));
    renderFields($('#log-basic'),specs.slice(0,4));
    renderFields($('#log-extra'),specs.slice(4));
    for (const el of form.querySelectorAll('input[type=number]')) el.required = true;
    for (const field of fields) {
      const key = field.name, el = $('#log-policy-'+key);
      if (field.type==='switch') setSwitch(el, policy[key]);
      else el.value = key==='debugComponent' && policy.debugUntil<Date.now() ? '' : policy[key];
    }
    initial = JSON.stringify(values());
    if (!writable) for (const el of form.querySelectorAll('input,select,button')) el.disabled = true;
    if (external) note.textContent = '输出编码在下次启动该服务时生效。';
  }
  async function run(fn) {
    if (busy) return;
    lock(true);
    note.textContent = '';
    try { await fn(); }
    catch(e) { note.textContent = e.message; }
    finally { lock(false); }
  }
  async function load() {
    const result = await request('storage',{},signal);
    entries = result.sources;
    free = result.free;
    if (partition && entries.length) {
      pick(partition,entries.map(x=>[x.source,nameOf(x.source)]));
      if (entries.some(x=>x.source===source)) partition.value = source;
    }
    paint();
  }
  if (partition) partition.onchange = ()=>run(async ()=>{
    if (!await discard()) { partition.value = selected.source; return; }
    source = partition.value;
    paint();
  });
  save.onclick = ()=>form.requestSubmit();
  form.onsubmit = e=>{
    e.preventDefault();
    if (!selected?.writable) return;
    void run(async ()=>{
      const {source,policy} = selected, patch = {revision:policy.revision,...values()};
      if ((patch.days<policy.days || patch.capacity<policy.capacity) &&
        !await confirm('缩短日志保留范围','超出 '+patch.days+' 天或 '+patch.capacity+' MiB 的已封段将在轮转时删除，当前分区共 '+size(selected.bytes)+'。','保存策略')) return;
      await request('policy',{source,policy:patch},signal);
      initial = JSON.stringify(values());
      lock(false);
      close();
    });
  };
  cleanup.onclick = ()=>run(async ()=>{
    if (!selected?.writable) return;
    if (dirty()) throw Error('请先保存或放弃设置修改，再清理日志。');
    const value = $('#log-until').value;
    const until = value && Date.parse(value+'+08:00');
    if (!until || until>Date.now()) throw Error('请选择不晚于当前时间的截止时间');
    const {source} = selected;
    const plan = await request('cleanup/preview',{source,until},signal);
    if (!plan.count) { note.textContent = '没有符合条件的已封段'; return; }
    if (!await confirm('清理 '+nameOf(source)+' 日志','删除 '+time(until)+' 之前的 '+plan.count+' 个已封段，预计释放 '+size(plan.bytes)+
      '。此操作无法撤销，活动段、追踪和审计均保留。','确认清理')) return;
    const result = await request('cleanup/confirm',{source,until,token:plan.token},signal);
    await load();
    note.textContent = '已清理 '+result.count+' 段，释放 '+size(result.bytes)+'，跳过 '+result.skipped+' 段。';
  });
  await run(load);
  if (!entries) $('.log-stat').textContent = '读取失败';
}

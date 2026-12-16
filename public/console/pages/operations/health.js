import { api } from '../../js/api.js';
import { cardHtml } from '../../components/card/card.js';
import { numberField, switchField } from '../../components/form/form.js';
import { confirmBox } from '../../components/message-box/message-box.js';

const format = n=>n ? new Date(n).toLocaleString('zh-CN',{hour12:false}) : '—';
const advice = {
  quota:'补足余额或额度即可。到期后下一次正常请求会自动验证。',
  credential:'检查凭据是否到期，并在服务端更新。',
  network:'检查服务地址和网络连通性。',
  rate:'等待上游限流解除。',
  model:'检查模型名称与账号权限。',
};
const scopes = {endpoint:'服务',account:'账户',model:'模型'};

export function modelPanel(host,summary) {
  host.innerHTML = cardHtml({title:'模型服务',body:'<div id="incidentRows"></div>'})+
    cardHtml({title:'自动恢复与提醒',description:'只用获准的真实请求验证，不定时发送测试消息。并发请求只放行一次。',body:
      '<div id="healthFields" class="cols form-cols"></div><div class="form-actions">'+
      '<button id="healthSave" class="primary" disabled>保存修改</button><span class="form-actions-status" role="status"></span></div>'});
  const $ = id=>document.getElementById(id);
  const notice = host.querySelector('[role=status]');
  let timer, generation = 0, initialized = false, focused = '', signature;
  function fields(p) {
    $('healthFields').innerHTML = [
      numberField({id:'initialMinutes',label:'首次冷却',min:1,max:60,unit:'分钟',value:p.initialMinutes}),
      numberField({id:'earlySeconds',label:'欠费后提前验证',min:1,max:3600,unit:'秒',value:p.earlySeconds,
        hint:'冷却期间仅明确提问可提前验证一次，仍遵守服务端限流。'}),
      switchField({id:'notifyOwner',label:'通知管理员',checked:p.notifyOwner}),
      switchField({id:'notifyPrivate',label:'私聊故障提醒',checked:p.notifyPrivate,hint:'每个受影响的私聊每次故障最多提醒一次。'}),
    ].map(s=>'<div class="col-12 col-md-6">'+s+'</div>').join('');
    initialized = true;
    $('healthSave').disabled = false;
  }
  function render(data) {
    if (!data.ok) throw Error(data.error || '故障状态读取失败');
    const live = data.incidents.filter(x=>!x.resolved);
    summary.hidden = !live.length && !data.writeFailed;
    $('opsSummary').textContent = data.writeFailed ? '故障状态保存失败，请检查磁盘与写入权限' :
      live.length ? live.length+' 项服务故障 · '+live[0].label+' · '+live[0].state+'，查看详情 →' : '';
    if (!initialized) fields(data.policy);
    const rows = $('incidentRows');
    const next = JSON.stringify(data.incidents);
    if (next===signature && !focused) return;
    signature = next;
    const opened = new Set([...rows.querySelectorAll('details[open]')].map(el=>el.dataset.id));
    rows.textContent = data.incidents.length ? '' : '暂无故障记录';
    for (const item of data.incidents) {
      const detail = document.createElement('details');
      detail.className = 'ops-incident';
      detail.dataset.id = item.incidentId;
      detail.open = item.incidentId===focused || opened.has(item.incidentId);
      const line = (tag,s)=>{
        const el = document.createElement(tag);
        el.textContent = s;
        detail.append(el);
        return el;
      };
      line('summary',item.state+' · '+item.label+' · '+(scopes[item.scope] || '服务')+' '+item.ref+' · '+format(item.since));
      if (!item.resolved) {
        line('p',advice[item.reason] || '下一次请求会自动验证。');
        line('p','常规验证 '+format(item.retryAt)+(item.earlyAt?' · 明确提问可提前验证 '+format(item.earlyAt):''));
      } else line('p','恢复时间 '+format(item.resolved));
      line('p','影响 '+item.sessions+' 个会话 · 失败 '+item.failures+' 次 · 已拦截 '+item.skipped+
        ' 次 · 验证 '+item.attempts+' 次 · 管理员提醒 '+(item.notice||'未发送')+' · 恢复提醒 '+(item.recoveryNotice||'未发送'));
      line('p',item.incidentId+' · '+(item.code||item.reason));
      if (item.state==='冷却中' && (!item.hardUntil || item.hardUntil<=Date.now())) {
        line('button','允许下一次请求提前验证').onclick = async ()=>{
          if (!await confirmBox({title:'提前验证',message:'仅允许下一次合规请求尝试调用模型，可能产生费用。',confirmText:'允许'})) return;
          await load('/'+item.incidentId+'/allow-next',{});
        };
      }
      rows.append(detail);
    }
    focused = '';
  }
  async function load(path='',body) {
    const current = ++generation;
    try {
      const data = await api('/api/ops/incidents'+path,body?'POST':'GET',body);
      if (current!==generation) return;
      render(data);
      notice.textContent = path==='/policy' ? '已保存' : '';
    } catch(e) {
      if (current!==generation) return;
      notice.textContent = e.message;
      summary.hidden = false;
      $('opsSummary').textContent = '无法获取模型服务状态 · '+e.message;
    }
  }
  $('healthSave').onclick = ()=>load('/policy',{
    initialMinutes:Number($('initialMinutes').value), earlySeconds:Number($('earlySeconds').value),
    notifyOwner:$('notifyOwner').checked,notifyPrivate:$('notifyPrivate').checked,
  });
  return {
    start() { void load(); timer = setInterval(()=>load(),15000); },
    stop() { generation++; clearInterval(timer); },
    focus(id) { focused = id; void load(); },
  };
}

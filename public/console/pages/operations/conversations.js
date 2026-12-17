import { api } from '../../js/api.js';
import { esc } from '../../js/ui.js';
import { cardHtml } from '../../components/card/card.js';
import { inlineActions } from '../../components/form/form.js';
import { dataTableHtml, initDataTables } from '../../components/table/table.js';
import { transcriptPreview } from '../../components/transcript/transcript.js';

const kind = value => ({group:'群聊',private:'私聊',channel:'频道'})[value] || value;
const date = value => esc(new Date(value).toLocaleString());
async function query(params) {
  const result = await api('/api/ops/conversations','POST',params);
  if (!result.ok) throw Error(result.error || '读取对话失败');
  return result;
}

export function initConversations(host) {
  host.innerHTML = cardHtml({body:'<div id="conversationList"></div>'});
  const box = host.querySelector('#conversationList');
  const preview = transcriptPreview(host,{id:'conversationPreview',read:(key,before)=>query({key,before})});
  let generation = 0;
  async function open() {
    const version = ++generation;
    if (!box.childElementCount) box.textContent = '正在读取对话…';
    let rows = [], error;
    try { rows = (await query({})).rows; }
    catch (e) { error = e.message; }
    if (generation !== version) return;
    const filter = (id,label,format=value=>value) => ({
      id,label,options:[{value:'',label:'全部'+label}, ...[...new Set(rows.map(row=>row[id]))]
        .map(value=>({value,label:format(value)}))],
    });
    box.innerHTML = dataTableHtml({
      refresh:true, search:{placeholder:'搜索会话名称或标识'},
      filters:[filter('platform','平台'),filter('kind','类型',kind)],
      meta:'本机保留近 30 天的收发记录',
      columns:['会话','平台','类型','消息数','首次记录','最近记录','操作'].map(label=>({label})),
      rows:rows.map((row,i)=>({
        attrs:{'data-filter-platform':row.platform,'data-filter-kind':row.kind},
        cells:[(row.name ? '<strong>'+esc(row.name)+'</strong><br>' : '')+'<code>'+esc(row.key)+'</code>',
          esc(row.platform),esc(kind(row.kind)),String(row.count),date(row.started),date(row.updated),
          inlineActions({items:[{label:'查看对话',small:true,attrs:{'data-preview':i}}]})],
      })),
      empty:error || '暂无匹配的对话。接入会话产生新消息后会显示在这里。',
    });
    initDataTables(box,{onRefresh:open});
    box.onclick = event=>{
      const button = event.target.closest('[data-preview]');
      if (button) preview.open(rows[button.dataset.preview]);
    };
  }
  return { open, leave(){ generation++; preview.close(); } };
}

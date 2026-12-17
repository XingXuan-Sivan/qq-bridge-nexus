import { esc } from '../../js/ui.js';
import { modalHtml, openModal, wireModal } from '../modal/modal.js';
import { tag } from '../tag/tag.js';
import { inlineActions } from '../form/form.js';

function messageHtml(item) {
  const out = item.direction === 'out';
  const sender = item.author || item.authorId || (out ? '助手' : '用户');
  return '<article class="'+(out ? 'transcript-out' : 'transcript-in')+'">'+
    '<div class="transcript-author">'+(out ? tag('发出',{type:'primary'}) : '')+
    '<strong>'+esc(sender)+'</strong><time>'+esc(new Date(item.at).toLocaleString())+'</time></div>'+
    '<div class="transcript-text">'+esc(item.text)+'</div></article>';
}

export function transcriptPreview(host, { id, read }) {
  host.insertAdjacentHTML('beforeend', modalHtml({id, title:'对话预览', wide:true,
    body:'<div class="transcript"></div>',
    footer:'<span class="modal-status"></span>'+inlineActions({items:[{label:'关闭',attrs:{'data-modal-close':''}}]}),
  }));
  const dialog = host.querySelector('#'+id);
  document.body.append(dialog);
  const body = dialog.querySelector('.modal-body');
  const messages = dialog.querySelector('.transcript');
  const status = dialog.querySelector('.modal-status');
  let current;
  const close = wireModal(dialog,{onClose:()=>{
    current = null;
    messages.replaceChildren();
  }});

  async function load(view) {
    if (!view || view.pending || view.before === null) return;
    view.pending = true;
    status.textContent = '正在读取…';
    try {
      const page = await read(view.row.key,view.before);
      if (current !== view) return;
      const first = messages.firstElementChild;
      const offset = first?.offsetTop;
      messages.insertAdjacentHTML('afterbegin',page.messages.map(messageHtml).join(''));
      view.before = page.before;
      if (first) body.scrollTop += first.offsetTop - offset;
      else body.scrollTop = body.scrollHeight;
      status.textContent = messages.childElementCount
        ? '已显示 '+messages.childElementCount+' 条'+(view.before ? ' · 向上滚动查看更多' : '') : '暂无消息';
    } catch (error) {
      if (current === view) status.textContent = error.message;
    } finally { view.pending = false; }
  }
  body.onscroll = ()=>{ if (body.scrollTop <= 24) void load(current); };
  return {close, open(row) {
    current = {row};
    dialog.querySelector('h3').textContent = row.name ? row.name+' · '+row.key : row.key;
    messages.replaceChildren();
    openModal(dialog);
    void load(current);
  }};
}

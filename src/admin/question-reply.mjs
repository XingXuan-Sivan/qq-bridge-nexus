// 提问回复解析：把「答 #18 …」这几种写法翻成结构化答案。
//
// 职责边界：只认文本、不认会话，也不碰总线与平台——桥接拿到结果后再决定谁能答、该记什么。
// 硬要求：必须以 `答 #N` 开头（单问也一样）。裸序号或裸文字一律返回 null，避免把群里
// 别人的普通消息（`2`、`好的`）当成答案。

const HEAD = /^答\s*(?:#|＃)?\s*(\d{1,6})\s*([\s\S]*)$/;
const PER_QUESTION = /^(?:问题|第)\s*(\d{1,2})\s*(?:问)?\s*([\s\S]*)$/;

/** 以 `答` 起头的消息：用来区分「想回答但格式不对」和「本来就是普通聊天」。 */
export function isAnswerWord(text) {
  return /^答(?:[\s#＃]|$)/.test(String(text ?? '').trim());
}

/**
 * 序号表：序号是选项在该问题内的位置，符号样式按问题轮换（数字 / 字母 / 数字…）。
 * 只有一问时一律用数字；某个问题的选项超过字母容量时，这一问退回数字。
 * @returns {{style:'digit'|'alpha', labels:string[]}[]}
 */
export function questionNumbering(questions = []) {
  const list = Array.isArray(questions) ? questions : [];
  return list.map((q, i) => {
    const count = Array.isArray(q?.options) ? q.options.length : 0;
    const wantAlpha = list.length > 1 && i % 2 === 1 && count <= 26;
    const style = wantAlpha ? 'alpha' : 'digit';
    const labels = Array.from({ length: count }, (_, k) => (
      style === 'alpha' ? String.fromCharCode(65 + k) : String(k + 1)
    ));
    return { style, labels };
  });
}

/**
 * 解析一条回复。
 * @returns {null | {id:number, mode:'single', body:string}
 *   | {id:number, mode:'per-question', questionIndex:number, body:string}
 *   | {id:number, mode:'lines', lines:string[]}}
 *   `mode:'single'` 只在「这条提问只有一个问题」时有意义，由调用方判定。
 */
export function parseQuestionReply(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const nl = raw.indexOf('\n');
  const head = (nl === -1 ? raw : raw.slice(0, nl)).trim();
  const m = HEAD.exec(head);
  if (m === null) return null;
  const id = Number(m[1]);
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const rest = m[2].trim();
  const lines = nl === -1
    ? []
    : raw.slice(nl + 1).split('\n').map((s) => s.trim()).filter((s) => s !== '');
  if (rest === '') return { id, mode: 'lines', lines };
  const per = PER_QUESTION.exec(rest);
  if (per !== null) {
    const idx = Number(per[1]) - 1;
    return { id, mode: 'per-question', questionIndex: idx, body: per[2].trim() };
  }
  return { id, mode: 'single', body: rest };
}

/**
 * 把一段答案文本解成一个问题的答案：命中序号 → 选中该项；其余文字 → 自定义回答。
 * 空文本返回 null（这一问答等于没答）。
 */
export function resolveAnswer(question, labels, body) {
  const text = String(body ?? '').trim();
  if (text === '') return null;
  const options = Array.isArray(question?.options) ? question.options : [];
  const at = (labels ?? []).findIndex((label) => label.toUpperCase() === text.toUpperCase());
  if (at >= 0 && options[at]) return { id: question.id, selected: [String(options[at].label ?? '')] };
  return { id: question.id, selected: [], custom: text };
}

/** 答案是否算「已答」：选中了某一项，或写了非空的自定义回答。 */
export function answered(answer) {
  if (!answer) return false;
  if (Array.isArray(answer.selected) && answer.selected.length > 0) return true;
  return String(answer.custom ?? '').trim() !== '';
}

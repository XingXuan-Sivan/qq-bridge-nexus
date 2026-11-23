// QQ 侧的审批回复解析：把 owner 的一句人话翻成结构化决定。
//
// 平台适配层的职责边界：识别"这条消息是不是在答复某个审批"，以及"答复的是第几号"。
// 决定本身、幂等与状态推进都在审批总线里，这里不碰状态、不碰会话。

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'approve', 'yes', 'y', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'deny', 'reject', 'no', 'n']);

/**
 * @returns {{ decision:'allow'|'deny', id:number|null } | null} 不像审批回复时返回 null
 */
export function parseApprovalReply(text) {
  const t = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (t === '') return null;
  const m = /^(\S+?)\s*(?:#|＃)\s*(\d{1,6})$/.exec(t);
  const word = (m ? m[1] : t).toLowerCase();
  const id = m ? Number(m[2]) : null;
  if (APPROVE_WORDS.has(word)) return { decision: 'allow', id };
  if (REJECT_WORDS.has(word)) return { decision: 'deny', id };
  return null;
}

/** 纯词（不带编号）也常用来回答提问，这里给出判定以便调用方区分"答复审批"与"答复提问"。 */
export function isApprovalWord(text) {
  const t = String(text ?? '').trim().toLowerCase();
  return APPROVE_WORDS.has(t) || REJECT_WORDS.has(t);
}

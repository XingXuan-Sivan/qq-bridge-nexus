// QQ 侧的审批回复解析：把一句人话翻成结构化决定。
//
// 平台适配层的职责边界：识别「这条消息是不是在答复某个审批」，以及「答复的是哪几条」。
// 决定本身、幂等与状态推进都在审批总线里，这里不碰状态、不碰会话。
//
// 支持的写法见 docs/spec/PERMISSION_APPROVALS.md §8：
//   通过 #17          单条
//   通过 #1，#3 / #1,#3   多条（中英文逗号、顿号、空格都认）
//   通过 all          当前有权决定的全部挂起项
//   通过              只有一条待处理时省编号

const APPROVE_WORDS = new Set(['通过', '同意', '允许', '批准', 'approve', 'yes', 'y', 'ok']);
const REJECT_WORDS = new Set(['拒绝', '不同意', '不允许', '驳回', 'deny', 'reject', 'no', 'n']);

/**
 * @returns {{ decision:'allow'|'deny', ids:number[]|'all'|null } | null}
 *   `ids: null` 表示没带编号（调用方按「只有一条」处理） */
export function parseApprovalReply(text) {
  const t = String(text ?? '').trim().replace(/\s+/g, ' ');
  if (t === '') return null;
  const head = /^([^\s#＃]+)\s*([\s\S]*)$/.exec(t);
  if (!head) return null;
  const word = head[1].toLowerCase();
  const decision = APPROVE_WORDS.has(word) ? 'allow' : (REJECT_WORDS.has(word) ? 'deny' : null);
  if (decision === null) return null;
  const rest = head[2].trim();
  if (rest === '') return { decision, ids: null };
  if (/^all$/i.test(rest)) return { decision, ids: 'all' };
  const ids = [];
  for (const part of rest.split(/[,，、\s]+/).filter(Boolean)) {
    const m = /^(?:#|＃)?(\d{1,6})$/.exec(part);
    if (!m) return null; // 不是纯编号列表 → 这句话不是在处理审批
    ids.push(Number(m[1]));
  }
  if (!ids.length) return null;
  return { decision, ids: [...new Set(ids)] };
}

/** 纯词（不带编号）也常用来回答提问，这里给出判定以便调用方区分「答复审批」与「答复提问」。 */
export function isApprovalWord(text) {
  const t = String(text ?? '').trim().toLowerCase();
  return APPROVE_WORDS.has(t) || REJECT_WORDS.has(t);
}

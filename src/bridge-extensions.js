// v0.3.0 新功能的组装点：人物库、管理审计、审批登记表、owner / 管理员管理命令。
//
// bridge.js 只负责接线（在消息入口、事件流、控制台路由里调用这里的函数），
// 业务规则都在 src/social/* 与 src/admin/* 里，便于离线测试。
//
// 状态文件（都在 state/ 下，随 state ACL 一起收紧，不入库）：
//   state/social/people.json        人物库（含各会话显示名、成员关系、分层记忆）
//   state/admin/audit.jsonl         管理审计（哈希链）
//   state/admin/approval-seq.json   审批编号游标（编号跨重启不复用）
//
// 词汇：0.2.0 起社交模型的容器词是「会话」（conversation）。这里是对 bridge 暴露的**唯一门面**，
// 所以名下函数一律用中性词；`bridge.js` 内部还叫 group 的变量都是 OneBot 协议面或会话类型，
// 不属于这一层。

import fs from 'node:fs';
import { idOfKey, isGroupKey, isPrivateKey, key as buildKey, sameSession } from './session/key.mjs';
import path from 'node:path';
import { createPeopleRegistry, normalizeQQ, normalizeConversationId } from './social/people.js';
import { buildPersonView, renderPeopleBlock } from './social/memory-policy.js';
import { conversationRecordable as conversationRecordableIn } from './social/conversation-config.js';
import { createAuditLog } from './admin/audit-log.js';
import { createApprovalBus, describeToolArgs } from './admin/approvals.mjs';
import { approvalTypeList } from './admin/approval-types.mjs';
import { questionNumbering } from './admin/question-reply.mjs';
import { parseOwnerCommand, ADMIN_HELP } from './admin/owner-commands.js';
// 副作用：确保内置 Agent 平台已注册（权限条目校验要用平台的实现）。
import './agent-side/builtin.mjs';

// bridge.js 只 import 这一个模块（测试夹具按名字注入绑定，入口越少越不容易漂移）。
export { memberEventFromNotice, processMemberEvent } from './social/conversation-events.js';
export { checkCrossConversation, queryPresence, queryActivity } from './social/cross-conversation.js';
export { permissionCommandSucceeded } from './agent-side/runtime-registry.mjs';
export { createReconnectWatchdog } from './lib/ws-watchdog.mjs';
export { describeAgentError, agentErrorUserText, isConfigError } from './lib/agent-errors.mjs';
/** 斜杠命令守卫：不做自然语言识别，只判断「这是不是管理/特权命令」。 */
export function parseOwnerCommandForGuard(text) {
  return parseOwnerCommand(text);
}

// 只抹掉「凭据赋值」形态（给 owner 看审批参数时用：路径要保留，否则就是盲批）。实现在 src/lib/redact.mjs（控制中心也用）。
export { redactCredentials } from './lib/redact.mjs';
import { redactCredentials } from './lib/redact.mjs';

function fmt(t) {
  if (!t) return '—';
  const d = new Date(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * @param {object} deps
 * @param {object} deps.cfg                  桥接的内存配置对象（热更新时同一个引用）
 * @param {string} deps.stateDir
 * @param {(...a:any[])=>void} deps.log
 * @param {(reason:string)=>Promise<{ok:boolean, error?:string}>} deps.onPanic  紧急关闭的执行者（bridge 注入）
 * @param {(entry:object)=>Promise<void>} deps.onApprovalTimeout
 * @param {(entry:object, state:string)=>Promise<boolean|void>} [deps.onApprovalSettled]
 *        任何终态收敛后的处理（广播、回调平台动作）；返回 false 表示这条结算不该进记录
 *        （例如平台动作失败、条目已经回滚成挂起）。
 * @param {() => number} [deps.now]
 */
export function createBridgeExtensions({ cfg, stateDir, log, onPanic, onApprovalTimeout, onApprovalSettled, whoFor = null, now = Date.now }) {
  const logLine = (m) => log(m);
  const people = createPeopleRegistry({
    file: path.join(stateDir, 'social', 'people.json'),
    log: logLine,
    now,
    dedupeWindowMs: Number(cfg.continuity?.dedupeWindowMs) || 10 * 60 * 1000,
  });
  try { people.load(); } catch (error) { log(`⚠️ 人物库加载失败：${error?.message ?? error}（本次运行不记录人物）`); }
  const audit = createAuditLog({ file: path.join(stateDir, 'admin', 'audit.jsonl'), log: logLine, now });
  // 审批编号跨重启不复用：游标单独落盘（一个整数，不需要与其它管理状态同文件）。
  const approvalSeqFile = path.join(stateDir, 'admin', 'approval-seq.json');
  function readApprovalSeq() {
    try {
      const raw = JSON.parse(fs.readFileSync(approvalSeqFile, 'utf8'));
      const n = Number(raw?.seq);
      return Number.isSafeInteger(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }
  function persistApprovalSeq(seq) {
    try {
      fs.mkdirSync(path.dirname(approvalSeqFile), { recursive: true });
      fs.writeFileSync(approvalSeqFile, `${JSON.stringify({ seq })}\n`, 'utf8');
    } catch (error) {
      log(`⚠️ 审批编号落盘失败：${error?.message ?? error}`);
    }
  }
  // 请求终态记录：审批、平台请求与提问共用一份。答案与详情都不脱敏（要能回答「当时到底
  // 批准/回答了什​么」），只记元数据，不记参数对象本身。
  const requestRecordFile = path.join(stateDir, 'admin', 'requests.jsonl');
  const legacyRequestRecordFile = path.join(stateDir, 'admin', 'approvals.jsonl');
  function approvalKeepRecords() {
    const n = Number(cfg.approvals?.keepRecords);
    return Number.isSafeInteger(n) && n > 0 ? n : 200;
  }
  function answersOf(entry) {
    return (Array.isArray(entry.answers) ? entry.answers : []).map((a) => ({
      id: String(a?.id ?? ''),
      selected: Array.isArray(a?.selected) ? a.selected.map((s) => String(s)) : [],
      custom: String(a?.custom ?? '').slice(0, 4000),
    }));
  }
  function approvalRecordOf(entry) {
    return {
      id: entry.id,
      key: entry.key,
      type: entry.type,
      origin: entry.origin,
      platform: entry.platform,
      account: entry.account,
      sessionId: entry.sessionId,
      toolName: entry.toolName,
      title: String(entry.title ?? '').slice(0, 200),
      detail: String(entry.detail ?? '').slice(0, 4000),
      questions: entry.questions ?? null,
      answers: answersOf(entry),
      state: entry.state,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
      settledAt: entry.settledAt,
      settledBy: entry.settledBy,
    };
  }
  function parseRecordLines(text) {
    const rows = [];
    for (const line of String(text ?? '').split('\n')) {
      if (!line.trim()) continue;
      try { rows.push(JSON.parse(line)); } catch { /* 坏行跳过，不影响其余记录 */ }
    }
    return rows;
  }
  function writeRequestRecords(records) {
    fs.mkdirSync(path.dirname(requestRecordFile), { recursive: true });
    const tmp = `${requestRecordFile}.tmp`;
    fs.writeFileSync(tmp, records.map((r) => `${JSON.stringify(r)}\n`).join(''), 'utf8');
    fs.renameSync(tmp, requestRecordFile);
  }
  /**
   * 一次性迁移：早先审批记录写在 approvals.jsonl，现在统一叫 requests.jsonl。
   * 只有新文件写成功、能读回、条数对得上才删旧文件；任一步失败就保留旧文件下次重试，
   * 不留「同时读两个文件」的兼容路径。
   */
  function migrateLegacyRequestRecords() {
    try {
      if (!fs.existsSync(legacyRequestRecordFile)) return 0;
      const legacy = parseRecordLines(fs.readFileSync(legacyRequestRecordFile, 'utf8'));
      const current = fs.existsSync(requestRecordFile)
        ? parseRecordLines(fs.readFileSync(requestRecordFile, 'utf8'))
        : [];
      const byId = new Map();
      for (const r of current) {
        if (Number.isFinite(Number(r?.id))) byId.set(Number(r.id), r);
      }
      for (const r of legacy) {
        const id = Number(r?.id);
        if (!Number.isFinite(id) || byId.has(id)) continue;
        byId.set(id, r);
      }
      const merged = [...byId.values()].sort((a, b) => Number(a.id) - Number(b.id));
      writeRequestRecords(merged);
      const check = parseRecordLines(fs.readFileSync(requestRecordFile, 'utf8'));
      if (check.length !== merged.length) throw new Error('迁移后条数对不上');
      fs.rmSync(legacyRequestRecordFile, { force: true });
      log(`请求记录已迁移到 requests.jsonl（${merged.length} 条）`);
      return merged.length;
    } catch (error) {
      log(`⚠️ 请求记录迁移失败（旧文件保留，下次启动重试）：${error?.message ?? error}`);
      return 0;
    }
  }
  function appendApprovalRecord(entry) {
    try {
      fs.mkdirSync(path.dirname(requestRecordFile), { recursive: true });
      fs.appendFileSync(requestRecordFile, `${JSON.stringify(approvalRecordOf(entry))}\n`, 'utf8');
    } catch (error) {
      log(`⚠️ 请求记录落盘失败：#${entry.id} ${error?.message ?? error}`);
    }
  }
  function readRequestRecords() {
    const keep = approvalKeepRecords();
    migrateLegacyRequestRecords();
    try {
      const records = parseRecordLines(fs.readFileSync(requestRecordFile, 'utf8'));
      const tail = records.slice(-keep);
      if (records.length > keep) writeRequestRecords(tail);
      return tail;
    } catch {
      return [];
    }
  }
  /** 审批通知与回执用到的超时：按分钟配，下限 1 分钟。 */
  function approvalTimeoutMs() {
    const minutes = Number(cfg.approvals?.timeoutMin);
    return Math.max(60_000, (Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 60_000);
  }
  const approvals = createApprovalBus({
    timeoutMs: approvalTimeoutMs,
    onExpire: async (entry) => {
      audit.append('approval.timeout', {
        id: entry.id, key: entry.key, type: entry.type, title: entry.title || entry.toolName,
      });
      await onApprovalTimeout?.(entry);
    },
    // 终态统一出口：先让桥接广播/回调平台动作，成功后才落记录（失败会回滚成挂起）。
    onSettle: async (entry, state) => {
      let recordable = true;
      try {
        recordable = (await onApprovalSettled?.(entry, state)) !== false;
      } catch (error) {
        log(`⚠️ 审批结算处理失败：#${entry.id} ${error?.message ?? error}`);
        // 回调炸了等于「平台动作没做成」：退回挂起让人重试。否则会停在
        // 「状态已通过、却没有记录、平台侧也没变」的半状态，比失败更难查。
        approvals.revert(entry.id);
        recordable = false;
      }
      if (recordable) appendApprovalRecord(entry);
    },
    now,
    startId: readApprovalSeq(),
    onAdvance: persistApprovalSeq,
    keepRecords: approvalKeepRecords(),
  });
  approvals.loadHistory(readRequestRecords());

  const continuity = () => cfg.continuity ?? {};
  const continuityEnabled = () => cfg.continuity?.enabled !== false;
  const ownerAddress = () => cfg.owner ?? null;
  // 管理通道只看有没有 owner（地址模型下不再要求 QQ 号码形态）。
  const adminEnabled = () => cfg.admin?.enabled !== false && !!ownerAddress();
  const isOwnerPrivateKey = (k) => {
    const owner = ownerAddress();
    if (!owner) return false;
    return sameSession(k, buildKey('private', owner.id, { platform: owner.platform, account: owner.account }));
  };

  // 配置里的会话级规则（`continuity.conversations`，旧键 `groups` 仍可读）—— 双读只在
  // social/conversation-config.js 里实现一次，这里只是把配置对象绑进去。
  function conversationRecordable(conversationId) {
    return conversationRecordableIn(cfg.continuity, conversationId);
  }

  /** 消息入口调用：记录「看到此人发言」。返回 people.observeMessage 的结果或 null。 */
  function observeMessage({ kind, id, event, directedAtSelf }) {
    if (!continuityEnabled()) return null;
    if (kind === 'group' && !conversationRecordable(id)) return null;
    try {
      return people.observeMessage({
        kind,
        conversationId: kind === 'group' ? id : null,
        userId: event?.sender?.id,
        card: kind === 'group' ? (event?.sender?.card ?? '') : '',
        nickname: event?.sender?.nickname ?? '',
        directedAtSelf: !!directedAtSelf,
      });
    } catch (error) {
      log(`人物库记录失败：${error?.message ?? error}`);
      return null;
    }
  }

  /** 唤醒提示词的「在场人物」小节（按需注入：只含本轮消息里出现的人）。 */
  function peopleBlockFor(key, userIds) {
    if (!continuityEnabled() || cfg.continuity?.injectPeople === false) return '';
    const m = isGroupKey(key) ? [key, String(idOfKey(key))] : null;
    if (m && !conversationRecordable(m[1])) return '';
    const seen = new Set();
    const persons = [];
    for (const uid of userIds) {
      const qq = normalizeQQ(uid);
      if (!qq || seen.has(qq)) continue;
      seen.add(qq);
      const p = people.getPerson(qq);
      if (p) persons.push(p);
    }
    return renderPeopleBlock(persons, key, continuity(), {
      maxPeople: Number(cfg.continuity?.injectMaxPeople) || 8,
      maxChars: Number(cfg.continuity?.injectMaxChars) || 1500,
      now: now(),
      whoOf: whoFor,
    });
  }

  /** AI 工具用：当前会话可见的某人视图（已按可见性过滤）。 */
  function personViewFor(key, userId) {
    const p = people.getPerson(userId);
    if (!p) return null;
    const m = isGroupKey(key) ? [key, String(idOfKey(key))] : null;
    if (m && !conversationRecordable(m[1])) return null;
    const v = buildPersonView(p, key, continuity(), { now: now(), maxNotes: 10 });
    if (!v) return null;
    const { text, ...rest } = v;
    return rest;
  }

  /**
   * 审批通知文案（docs/spec/PERMISSION_APPROVALS.md §7 定稿）。
   *
   * 只有「收件会话 ≠ 发起会话」时才多一行 `会话：<key>`——通知扇出到了 owner 与管理员的私聊，
   * 对方需要知道这条审批属于哪个会话；那一行只放会话 key，不写「群」「私聊」，
   * 因为系统支持多平台接入，这两个词分不清平台。
   *
   * @param {object} entry
   * @param {object} opts
   * @param {string} [opts.targetKey]   收件会话 key
   * @param {boolean} [opts.auditKey]   该会话是否在审计范围内
   * @param {(s:string)=>string} [opts.redactAll]
   * @param {number} [opts.timeoutMin]  超时分钟数（缺省按条目自己算）
   */
  function renderApprovalRequest(entry, { targetKey = null, auditKey = false, redactAll, timeoutMin } = {}) {
    const redact = auditKey ? redactAll : redactCredentials;
    const lines = [];
    if (entry.type === 'system-request') {
      lines.push(`🔐 审批 #${entry.id}：系统请求「${redact(entry.title || '未命名请求')}」`);
    } else {
      lines.push(`🔐 审批 #${entry.id}：agent 请求使用工具「${redact(entry.toolName || '未知')}」`);
    }
    if (entry.key && targetKey && targetKey !== entry.key) lines.push(`会话：${entry.key}`);
    if (entry.type === 'system-request') {
      if (entry.detail) lines.push(`详情：${redact(entry.detail)}`);
    } else {
      if (entry.reason) lines.push(`理由：${redact(entry.reason).slice(0, 300)}`);
      if (entry.argsKnown) {
        const shown = describeToolArgs(entry.args, { redact, maxChars: Number(cfg.admin?.approvalArgsMaxChars) || 600 });
        lines.push(shown ? `参数：\n${shown}` : '参数：（桥接没有收到这次调用的参数，无法展示具体命令）');
      } else {
        lines.push('参数：（桥接没有收到这次调用的参数，无法展示具体命令）');
      }
    }
    const minutes = timeoutMin ?? Math.max(1, Math.round((entry.expiresAt - entry.createdAt) / 60000));
    lines.push('');
    lines.push(`回复「通过 #${entry.id}」或「拒绝 #${entry.id}」；多条一起处理：通过 #${entry.id}，#${entry.id + 1}；通过 all 全部放行。`);
    lines.push(entry.type === 'system-request'
      ? `${minutes} 分钟内不回复视为忽略（不会自动拒绝）。`
      : `${minutes} 分钟内不回复自动拒绝，只放行本次操作。`);
    return lines.join('\n');
  }

  /**
   * 提问通知（docs/spec/QUESTIONS.md §6.1）：问题、带序号的选项、一句语法提示。
   * 序号与解析器同源（`questionNumbering`）——两边各算一套就会出现「照着通知回还是答不上」。
   */
  function renderQuestionPrompt(entry, { targetKey = null } = {}) {
    const questions = Array.isArray(entry.questions) ? entry.questions : [];
    const numbering = questionNumbering(questions);
    const multi = questions.length > 1;
    const lines = [`❓ 提问 #${entry.id}：${entry.title || '（未命名提问）'}`];
    if (entry.key && targetKey && targetKey !== entry.key) lines.push(`会话：${entry.key}`);
    questions.forEach((q, index) => {
      lines.push('');
      lines.push(multi ? `问题 ${index + 1}：${q.question}` : `问题：${q.question}`);
      const labels = numbering[index]?.labels ?? [];
      q.options.forEach((option, at) => {
        if (labels[at]) lines.push(`${labels[at]}「${option.label}」`);
      });
    });
    lines.push('');
    // 示例里用真实存在的序号：第二问没有选项时不能写「问题2 A」误导人。
    const sampleSecond = multi ? (numbering[1]?.labels?.[0] ?? null) : null;
    const sampleFirst = numbering[0]?.labels?.[0] ?? null;
    if (multi && sampleSecond) lines.push(`答 #${entry.id} 问题2 ${sampleSecond}（只答第 2 问），或答 #${entry.id} 后按顺序每问一行；想自己写就换成你的文字。`);
    else if (!multi && sampleFirst) lines.push(`答 #${entry.id} ${sampleFirst}（选第 1 项）；想自己写就换掉后面的数字，写成 答 #${entry.id} 你的回答。`);
    else lines.push(`答 #${entry.id} 你的回答（直接写答案；多问时用 答 #${entry.id} 问题2 你的回答，或按顺序每问一行）。`);
    return lines.join('\n');
  }

  /** 已处理记录（控制台列表用）：按时间倒序。 */
  function approvalHistory(limit = 50) {
    return approvals.history(limit);
  }

  /** 清空已处理记录：内存与文件都清，挂起项不动。 */
  function clearApprovalHistory() {
    const removed = approvals.clearHistory();
    try { fs.rmSync(requestRecordFile, { force: true }); } catch { /* 文件不存在即已清空 */ }
    return removed;
  }

  /** 类型登记表（控制台拿标签，不在前端写死中文）。 */
  function approvalTypes() {
    return approvalTypeList();
  }

  function statusText() {
    const appr = approvals.list({ state: 'pending' });
    const lines = [];
    lines.push(appr.length ? `待审批：${appr.map((a) => `#${a.id} ${a.toolName}`).join('、')}` : '待审批：无');
    lines.push(`审批编号已用到 #${approvals.lastId}`);
    const s = people.stats();
    lines.push(`人物库：${s.people} 人 / ${s.notes} 条记忆 / 待审核共享 ${s.pendingShare} / 迁移待确认 ${s.legacyReview}`);
    const v = audit.verify();
    lines.push(`审计哈希链：${v.ok ? '完整' : `第 ${v.brokenAt} 行起不一致`}`);
    lines.push('会话权限逐会话设置：/perm show 看当前会话，/perm <级别> 修改。');
    return lines.join('\n');
  }

  function whoisText(userId) {
    const p = people.getPerson(userId);
    if (!p) return `人物库里没有 ${userId}。`;
    const lines = [`用户 ${p.qq}${p.nickname ? `（昵称 ${p.nickname}）` : ''}`, `认识程度：${p.acquaintance}${p.acquaintanceSetBy === 'admin' ? '（管理员设定）' : ''}；首次见到 ${fmt(p.firstSeenAt)}；最近 ${fmt(p.lastSeenAt)}`];
    if (p.preferredName) lines.push(`跨会话称呼：${p.preferredName.value}`);
    for (const [cid, entry] of Object.entries(p.conversations)) {
      lines.push(`· 会话 ${cid}：${entry.status === 'member' ? '在' : '已离开'}，显示名「${entry.card || '—'}」，发言 ${entry.messageCount} 条${entry.cardHistory?.length > 1 ? `，曾用 ${entry.cardHistory.slice(0, -1).map((h) => h.value).join('/')}` : ''}`);
    }
    if (p.private) lines.push(`· 私聊：${p.private.messageCount} 条`);
    const showPrivate = cfg.admin?.showPrivateNotes === true;
    for (const n of p.notes) {
      if (isPrivateKey(n.scope) && !showPrivate) continue;
      lines.push(`  [${n.id}] ${n.scope}${n.shareStatus === 'pending' ? '（申请共享）' : n.shareStatus === 'approved' && n.scope !== 'global' ? '（已共享）' : ''}：${n.text}`);
    }
    const privateCount = p.notes.filter((n) => isPrivateKey(n.scope)).length;
    if (privateCount && !showPrivate) lines.push(`  （另有 ${privateCount} 条私聊来源的记忆，默认不在管理通道显示；控制台可查看）`);
    if (Object.keys(p.preferences).length) lines.push(`互动偏好：${Object.entries(p.preferences).map(([k, v]) => `${k}=${v}`).join('，')}`);
    if (p.aliases.length) lines.push(`管理员关联的小号：${p.aliases.join('、')}`);
    return lines.join('\n');
  }

  function reviewText() {
    const lines = [];
    for (const p of Object.values(people.data.people)) {
      for (const n of p.notes) if (n.shareStatus === 'pending') lines.push(`共享申请：用户 ${p.qq} [${n.id}] ${n.scope}：${n.text}  → /share approve ${p.qq} ${n.id}`);
    }
    for (const r of (people.data.legacyReview ?? []).slice(-10)) {
      lines.push(`旧记忆待确认：${r.scope} 名字「${r.name}」（${r.reason}${r.candidates?.length ? `，候选 ${r.candidates.join('/')}` : ''}）：${(r.traits ?? []).join('、')}`);
    }
    return lines.length ? lines.slice(0, 30).join('\n') : '没有待审核的条目。';
  }

  /**
   * owner 私聊管理命令的执行。由 bridge 在消息交给模型之前调用。
   * @param {string} text
   * @param {object} ctx
   * @param {(groupId:string, text:string)=>Promise<string>} ctx.say   代为发言（bridge 负责白名单与发送）
   * @returns {Promise<{handled:boolean, reply?:string}>}
   */
  async function handleOwnerText(text, { say, actor } = {}) {
    if (!adminEnabled()) return { handled: false };
    const cmd = parseOwnerCommand(text);
    if (!cmd) return { handled: false };
    const role = actor?.role ?? 'owner';
    const isOwner = role === 'owner';
    const can = (cap) => (actor && typeof actor.can === 'function' ? actor.can(cap) : true);
    const reply = (r) => ({ handled: true, reply: r });
    // 管理员只开放三类：查状态/帮助、审批（有 approve 权限）、审计。紧急关闭只对 owner 开放。
    const adminAllowed = new Set(['status', 'help', 'approvals', 'audit', 'error', 'blocked-slash']);
    if (!isOwner && !adminAllowed.has(cmd.type)) {
      return reply('这条命令只对 owner 开放；管理员可用 /status、/approvals、/audit。会话权限用 /perm。');
    }
    if (!isOwner && cmd.type === 'approvals' && !can('approve')) {
      return reply('你没有审批权限（approve）。');
    }
    try {
      switch (cmd.type) {
        case 'panic': {
          const r = await onPanic?.('panic');
          if (!r) return reply('当前不支持紧急关闭。');
          return reply(r.ok ? '' : `紧急关闭失败：${r.error}（请直接停止桥接进程）`);
        }
        case 'status':
          return reply(statusText());
        case 'help':
          return reply(ADMIN_HELP);
        case 'error':
          return reply(cmd.text);
        case 'blocked-slash':
          audit.append('slash.blocked', { name: cmd.name });
          return reply(`「/${cmd.name}」会影响权限、工具或运行状态，已由桥接拦截，不会转交执行体。会话权限请用 /perm（发 /admin 查看命令）。`);
        case 'approvals': {
          const list = approvals.list({ state: 'pending' });
          return reply(list.length ? list.map((e) => `#${e.id} ${e.key} 工具 ${e.toolName}（${Math.max(0, Math.round((e.expiresAt - now()) / 1000))} 秒后超时）`).join('\n') : '没有待审批。');
        }
        case 'audit': {
          const rows = audit.tail(Math.min(50, cmd.count));
          const v = audit.verify();
          return reply([`审计哈希链：${v.ok ? '完整' : `第 ${v.brokenAt} 行起不一致（可能被改动）`}`, ...rows.map((r) => `${r.time?.slice(5, 16) ?? ''} ${r.event} ${r.source ?? r.origin ?? ''} ${r.key ?? ''}`.replace(/\s+/g, ' ').trim())].join('\n'));
        }
        case 'whois':
          return reply(whoisText(cmd.userId));
        case 'people': {
          const list = people.listPeople({ query: cmd.query, limit: 20 });
          return reply(list.length ? list.map((p) => `${p.qq} ${p.nickname || ''} [${Object.entries(p.conversations).map(([cid, entry]) => `${cid}:${entry.card || '—'}`).join(' ')}] ${p.acquaintance}`).join('\n') : '没有匹配的人物。');
        }
        case 'person-name':
          people.updatePerson(cmd.userId, { preferredName: cmd.name });
          audit.append('person.updated', { userId: cmd.userId, field: 'preferredName' });
          return reply(`已设置用户 ${cmd.userId} 的跨会话称呼为「${cmd.name.slice(0, 30)}」。`);
        case 'person-acq':
          people.updatePerson(cmd.userId, { acquaintance: cmd.level });
          audit.append('person.updated', { userId: cmd.userId, field: 'acquaintance' });
          return reply(`已设置 QQ ${cmd.userId} 的认识程度为 ${cmd.level}。`);
        case 'person-pref':
          people.updatePerson(cmd.userId, { preferences: { [cmd.key]: cmd.value } });
          audit.append('person.updated', { userId: cmd.userId, field: `preferences.${cmd.key}` });
          return reply(`已记录：QQ ${cmd.userId} 对「${cmd.key}」${cmd.value === 'avoid' ? '不喜欢' : '可以'}。`);
        case 'person-alias':
          people.updatePerson(cmd.userId, { addAlias: cmd.alias });
          audit.append('person.updated', { userId: cmd.userId, field: 'aliases' });
          return reply(`已把 QQ ${cmd.alias} 记为 QQ ${cmd.userId} 的小号（只是管理员标注，不会合并两份档案）。`);
        case 'person-forget': {
          const ok = people.deletePerson(cmd.userId);
          audit.append('person.deleted', { userId: cmd.userId, ok });
          return reply(ok ? `已彻底删除 QQ ${cmd.userId} 的全部记录。` : `人物库里没有 QQ ${cmd.userId}。`);
        }
        case 'note-global': {
          const n = people.addNote(cmd.userId, { text: cmd.text, scope: 'global', origin: 'admin', certainty: 'explicit', pinned: true });
          audit.append('person.note_added', { userId: cmd.userId, noteId: n.id, scope: 'global' });
          return reply(`已添加全局记忆 [${n.id}]（仅在 sharePolicy=shared 的群里可见）。`);
        }
        case 'note-del': {
          const ok = people.deleteNote(cmd.userId, cmd.noteId);
          audit.append('person.note_deleted', { userId: cmd.userId, noteId: cmd.noteId, ok });
          return reply(ok ? '已删除。' : '没有这条记忆。');
        }
        case 'share-review': {
          const n = people.reviewNote(cmd.userId, cmd.noteId, cmd.approve);
          audit.append('person.share_reviewed', { userId: cmd.userId, noteId: cmd.noteId, approve: cmd.approve, ok: !!n });
          return reply(n ? `已${cmd.approve ? '批准' : '驳回'}共享 [${n.id}]。` : '没有这条记忆。');
        }
        case 'review':
          return reply(reviewText());
        case 'say': {
          if (typeof say !== 'function') return reply('当前不支持代为发言。');
          const r = await say(cmd.groupId, cmd.text);
          audit.append('owner.say', { groupId: cmd.groupId, chars: cmd.text.length, result: r });
          return reply(r);
        }
        default:
          return { handled: false };
      }
    } catch (error) {
      return reply(`命令执行失败：${error?.message ?? error}`);
    }
  }

  return {
    people,
    audit,
    approvals,
    continuity,
    continuityEnabled,
    adminEnabled,
    isOwnerPrivateKey,
    conversationRecordable,
    observeMessage,
    peopleBlockFor,
    personViewFor,
    renderApprovalRequest,
    renderQuestionPrompt,
    approvalHistory,
    clearApprovalHistory,
    approvalTypes,
    approvalTimeoutMs,
    handleOwnerText,
    statusText,
    whoisText,
    normalizeQQ,
    normalizeConversationId,
  };
}
export { CONVERSATION_RULE_LIMITS, validateOwnerConversationAccess, normalizeRules, addRule, removeRule, rulesPromptBlock, peekView, conversationRuleResultText, conversationRuleNoticeText } from './social/conversation-rules.js';
export { OWNER_RELAY_DEFAULTS, ownerRelayConfig, validateOwnerRelay, createOwnerRelayLimiter, createOwnerRelayStore, ownerRelayPromptBlock, ownerRelayResultText, ownerRelayNoticeText } from './social/owner-relay.js';
// 为什么这里直接 re-export 适配器文件而不是门面：`qqBackendLabel` / `qqBackendFromVersionInfo`
// 是 0.1.x 的**公开导出名**，文件名本身也被 scripts/test-qq-backend-label.mjs 钉住；
// 门面用的是中立名（describeBackend / probeBackend），不能凭空造出旧名字。
// 这是 bridge-extensions 作为「公开 API 聚合层」的唯一例外，B7 收敛控制台文案时一并处理。
export { qqBackendFromVersionInfo, qqBackendLabel } from './user-side/adapters/qq/qq-backend-label.js';

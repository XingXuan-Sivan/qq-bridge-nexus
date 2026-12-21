// 调度准入与发言范围共用名单，不相互签发凭据。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  bumpGeneration,
  commandReceiptGuard,
  BASIS_TTL_MS,
  DIRECT_KINDS,
  COMMAND_REPLY_TTL_MS,
  canEverRun,
  canStartUnprompted,
  speakingAccess,
  classifyDirect,
  isOwnerKey,
  matchKeywordTrigger,
  openTurn,
  pendingDirectedBasis,
  resetAdmission,
  setOwnerKey,
} from '../src/session/admission.mjs';
import './fixtures/session-grammar.mjs';

const KEY = 'qq:group:100';
const OWNER = 'qq:private:999';

const allow = (...entries) => ({ mode: 'allow', entries });
const deny = (...entries) => ({ mode: 'deny', entries });
// 名单本体就是 { version, passive, proactive }，与 state/defaults.json 同形。
const snapshot = (passive, proactive) => ({ version: 2, passive, proactive, profiles: {} });

const bothDeny = () => snapshot(allow(), allow());
const activeOnly = () => snapshot(allow(), allow(KEY));

test('回执只回原地址，独立于 Agent，撤权、换代或过期后拒发', () => {
  resetAdmission();
  let allowed = true;
  const guard = commandReceiptGuard(KEY, () => allowed, 10);
  guard(KEY, 12);
  assert.throws(() => guard(OWNER, 12));
  assert.throws(() => guard(KEY, 11 + COMMAND_REPLY_TTL_MS));
  guard(KEY, 20);
  allowed = false;
  assert.throws(() => guard(KEY, 30));
  allowed = true;
  bumpGeneration();
  assert.throws(() => guard(KEY, 40));
  resetAdmission();
});

function stateWithUnread(items) {
  return { lastUnreadSeq: items.length, lastReadThroughSeq: 0, modelSeenSeqs: [], unread: items };
}

function reset() {
  resetAdmission();
  setOwnerKey(OWNER);
}

test('① 直接依据只认四类：私聊 / @ / 引用自己 / 关键词', () => {
  assert.deepEqual(DIRECT_KINDS, ['private', 'at', 'quote', 'keyword']);
  assert.equal(classifyDirect({ shape: 'direct' }), 'private');
  assert.equal(classifyDirect({ shape: 'group', atSelf: true }), 'at');
  assert.equal(classifyDirect({ shape: 'group', quoteTargetIsSelf: true }), 'quote');
  assert.equal(
    classifyDirect({ shape: 'group', plainContent: '小鲸鱼 在吗', triggers: { keywords: ['小鲸鱼'] } }),
    'keyword',
  );
  // 启发式与泛化命中都不算直接依据。
  assert.equal(classifyDirect({ shape: 'group', plainContent: '今天好累', triggers: { keywords: ['小鲸鱼'] } }), null);
  assert.equal(classifyDirect({ shape: 'group', atSelf: false, plainContent: '有人吗' }), null);
  assert.equal(classifyDirect({}), null);
});

test('② 关键词匹配：短英文按词边界，其它按子串', () => {
  assert.equal(matchKeywordTrigger({ keywords: ['DS'] }, 'xxdsyy'), null, '短英文按词边界，词内子串不算');
  assert.equal(matchKeywordTrigger({ keywords: ['DS'] }, 'DS 在吗'), 'ds', '返回命中的小写形式');
  assert.equal(matchKeywordTrigger({ keywords: ['小鲸鱼'] }, '看到小鲸鱼了'), '小鲸鱼');
  assert.equal(matchKeywordTrigger({ keywords: [''] }, '随便'), null, '空关键词忽略');
});

test('③ 范围：名单只管接管范围；owner 私聊永久豁免', () => {
  reset();
  assert.equal(canEverRun(KEY, bothDeny()), false, '被动名单外一律不接管');
  assert.equal(canEverRun(KEY, snapshot(deny('qq:group:200'), allow())), true, '黑名单里没它就在范围内');
  assert.equal(canStartUnprompted(KEY, activeOnly()), true);
  assert.equal(canStartUnprompted(KEY, bothDeny()), false);
  assert.equal(isOwnerKey(OWNER), true);
  assert.equal(canEverRun(OWNER, bothDeny()), true, 'owner 私聊是运维通道，永远在范围内');
  assert.equal(canEverRun('group:100', bothDeny()), false, '不合法标识直接拒绝');
});

test('④ 唤醒判定：非法 → 关停 → 静默 → 操作者 → 两轴皆拒 → 主动 → 指向 → 拒绝', () => {
  reset();
  const st = stateWithUnread([]);
  const base = { st, snapshot: bothDeny(), readThrough: 0 };

  const invalid = openTurn({ ...base, key: 'group:100' });
  assert.equal(invalid.code, 'denied_invalid_key');

  const blocked = openTurn({ ...base, key: KEY, blocked: true });
  assert.equal(blocked.code, 'denied_behavior', '关停的会话先于名单判定');

  const silent = openTurn({ ...base, key: KEY, silent: true });
  assert.equal(silent.code, 'denied_silent');

  const both = openTurn({ ...base, key: KEY });
  assert.equal(both.code, 'denied_both');

  const active = openTurn({ ...base, key: KEY, snapshot: activeOnly() });
  assert.equal(active.ok, true);
  assert.equal(active.axis, 'active');

  // 只开被动：被动名单放行、主动名单拒绝 → 只有「指向」能开局。
  const directedState = stateWithUnread([{ seq: 1, direct: 'at', at: Date.now() }]);
  const passiveOnly = snapshot(allow(KEY), allow());
  const directed = openTurn({
    key: KEY,
    st: directedState,
    snapshot: passiveOnly,
    readThrough: 0,
  });
  assert.equal(directed.ok, true);
  assert.equal(directed.axis, 'directed');
  assert.deepEqual(directed.basis, { seq: 1, kind: 'at' });

  const none = openTurn({
    key: KEY,
    st: stateWithUnread([{ seq: 1, at: Date.now() }]),
    snapshot: passiveOnly,
    readThrough: 0,
  });
  assert.equal(none.code, 'denied_directed', '有人在说话但没有一条指向它');
});

test('⑤ 指向依据只来自「还没被读到」的入站，且会过期', () => {
  reset();
  const now = Date.now();
  const st = stateWithUnread([
    { seq: 1, direct: 'at', at: now },
    { seq: 2, direct: 'keyword', at: now },
  ]);
  assert.equal(pendingDirectedBasis(st, 0, now)?.seq, 1, '取最早一条未读的指向');
  assert.equal(pendingDirectedBasis(st, 1, now)?.seq, 2);
  assert.equal(pendingDirectedBasis(st, 2, now), null, '都读过了就没有依据');
  assert.equal(pendingDirectedBasis(st, 0, now + BASIS_TTL_MS + 1), null, '过了有效期不再算数');
});

test('发言取决于会话权限和实际指向，开启或结束回合不改变范围', () => {
  reset();
  const now = Date.now();
  const st = {recentMessages:[{seq:1, direct:'at', messageId:'15', time:now}]};
  const opts = {key:KEY, st, now, snapshot:snapshot(allow(KEY),allow())};
  assert.equal(speakingAccess({...opts, snapshot:bothDeny()}).ok,false);
  assert.equal(speakingAccess({...opts, snapshot:activeOnly()}).ok,false);
  assert.equal(speakingAccess({...opts,st:{}}).ok,false);
  assert.equal(speakingAccess(opts).axis,'directed');
  assert.equal(speakingAccess({...opts,now:now+BASIS_TTL_MS+1}).ok,false);
  assert.equal(speakingAccess({...opts,now:now+BASIS_TTL_MS+1,replyTo:'15'}).ok,true);
  assert.equal(speakingAccess({...opts,now:now+BASIS_TTL_MS+1,replyTo:'16'}).ok,false);
  assert.equal(speakingAccess({...opts,st:{recentMessages:[{...st.recentMessages[0],isSelf:true}]}}).ok,false);
  assert.equal(speakingAccess({...opts,st:{recentMessages:[{...st.recentMessages[0],backfill:true,time:1}]}}).ok,false);
  assert.equal(speakingAccess({...opts,st:{},snapshot:snapshot(allow(KEY),allow(KEY))}).axis,'active');
});

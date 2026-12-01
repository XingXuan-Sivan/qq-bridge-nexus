// 管理员私聊跨会话只读 + 会话长期规则（socialV2.tools.ownerGroupAccess，默认关闭）离线测试。全部假数据。
//   ① 纯逻辑：发起方/目标校验、规则增删与上限、恢复时清洗、提示词、只读视图不带内部状态
//   ② 接线（静态）：默认关闭、端点与 MCP 都要求显式 true、规则注入记忆摘要
//   ③ 集成（真实 bridge.js 夹具）：只有 owner 私聊能用；白名单外的会话不行；查看不改目标已读；
//      设规则后落盘、并出现在目标会话的唤醒提示词里；私聊令牌仍不能直接往会话里发
// 词汇：容器叫「会话」（conversation）；`ownerGroupAccess` / `qq_owner_group_rule` 是公开面，不改。
import test from 'node:test';
import assert from 'node:assert/strict';
// 纯模块用例直接 import 模块，必须自己登记会话文法（harness 里只对 VM 版生效）。
import './fixtures/session-grammar.mjs';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { validateOwnerConversationAccess, normalizeRules, addRule, removeRule, rulesPromptBlock, peekView, CONVERSATION_RULE_LIMITS } from '../src/social/conversation-rules.js';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OWNER = 123;      // 夹具里的 owner
const GROUP = 456;      // 夹具白名单会话
const GROUP2 = 789;     // 白名单外
const QUESTION_RULE = '用问号怼人时，先单独发一条只有「？」的消息，再把后面的话作为下一条发';

const base = { tokenOk: true, isOwnerPrivateKey: (k) => k === `qq:private:${OWNER}`, isTargetAllowed: (k) => k === `qq:group:${GROUP}`, enabled: true };

test('校验：令牌、开关、只有 owner 私聊、会话 id 格式、白名单', () => {
  assert.equal(validateOwnerConversationAccess({ ...base, fromKey: `qq:private:${OWNER}`, targetConversationId: String(GROUP) }).targetKey, `qq:group:${GROUP}`);
  assert.match(validateOwnerConversationAccess({ ...base, tokenOk: false, fromKey: `qq:private:${OWNER}`, targetConversationId: GROUP }).error, /token/);
  assert.match(validateOwnerConversationAccess({ ...base, enabled: false, fromKey: `qq:private:${OWNER}`, targetConversationId: GROUP }).error, /未启用/);
  assert.match(validateOwnerConversationAccess({ ...base, fromKey: `qq:group:${GROUP}`, targetConversationId: GROUP }).error, /管理员本人的私聊/);
  assert.match(validateOwnerConversationAccess({ ...base, fromKey: 'qq:private:999', targetConversationId: GROUP }).error, /管理员本人的私聊/);
  assert.equal(validateOwnerConversationAccess({ ...base, fromKey: `qq:private:${OWNER}`, targetConversationId: 'abc' }).status, 400);
  assert.equal(validateOwnerConversationAccess({ ...base, fromKey: `qq:private:${OWNER}`, targetConversationId: '0123' }).status, 400);
  assert.match(validateOwnerConversationAccess({ ...base, fromKey: `qq:private:${OWNER}`, targetConversationId: GROUP2 }).error, /白名单/);
});

test('规则：新增、同文去重、字数与条数上限、按编号删除、空内容拒绝', () => {
  let r = addRule([], `  ${QUESTION_RULE}  `, { now: 1 });
  assert.equal(r.rule.id, 1);
  assert.equal(r.rule.text, QUESTION_RULE, '首尾空白被去掉');
  const dup = addRule(r.rules, QUESTION_RULE);
  assert.equal(dup.duplicate, true);
  assert.equal(dup.rules.length, 1);
  assert.match(addRule([], '').error, /不能为空/);
  assert.match(addRule([], 'x'.repeat(CONVERSATION_RULE_LIMITS.maxChars + 1)).error, /不能超过/);
  let rules = [];
  for (let i = 0; i < CONVERSATION_RULE_LIMITS.maxRules; i++) rules = addRule(rules, `规则${i}`).rules;
  assert.match(addRule(rules, '再来一条').error, /上限/);
  const rm = removeRule(rules, 3);
  assert.equal(rm.removed.text, '规则2');
  assert.equal(rm.rules.length, CONVERSATION_RULE_LIMITS.maxRules - 1);
  assert.equal(addRule(rm.rules, '新的').rule.id, CONVERSATION_RULE_LIMITS.maxRules + 1, '编号不复用');
  assert.match(removeRule(rules, 999).error, /没有编号/);
});

test('恢复：坏条目丢弃、重复编号去掉、非数组当空', () => {
  assert.deepEqual(normalizeRules(null), []);
  assert.deepEqual(normalizeRules([{ id: 1, text: 'a' }, { id: 1, text: 'b' }, { id: 'x', text: 'c' }, { id: 2, text: '  ' }, { id: 3, text: 'd', at: 5 }]).map((r) => [r.id, r.text]), [[1, 'a'], [3, 'd']]);
});

test('提示词：标明来源与必须遵守；无规则时为空', () => {
  assert.equal(rulesPromptBlock([]), '');
  const b = rulesPromptBlock([{ id: 1, text: QUESTION_RULE }]);
  assert.match(b, /管理员为本会话设定的长期规则/);
  assert.match(b, /不是这里的参与者说的/);
  assert.ok(b.includes(`1. ${QUESTION_RULE}`));
});

test('只读视图：只带需要的字段、不带令牌等内部状态、条数有上限', () => {
  const st = { agentToken: 'SECRET-TOKEN', recentMessages: Array.from({ length: 80 }, (_, i) => ({ seq: i, time: 1000 + i, sender: `群友${i}`, userId: 10000 + i, text: `消息${i}`, plain: `消息${i}`, isSelf: i === 79 })), ownerRules: [{ id: 1, text: QUESTION_RULE }] };
  const v = peekView(st, { limit: 999, memoryText: '【对群友的印象】' });
  assert.equal(v.messages.length, CONVERSATION_RULE_LIMITS.peekMax);
  assert.equal(v.messages.at(-1).sender, '（我）');
  assert.equal(v.rules[0].text, QUESTION_RULE);
  assert.ok(!JSON.stringify(v).includes('SECRET-TOKEN'), '视图里没有令牌');
  assert.equal(peekView(st, {}).messages.length, 20, '默认 20 条');
});

test('接线：默认关闭、端点与 MCP 都要求显式 true、规则注入记忆摘要、会话自己的清记忆工具碰不到规则', () => {
  const bridge = fs.readFileSync(path.join(ROOT, 'src', 'bridge.js'), 'utf8');
  const platformYml = fs.readFileSync(path.join(ROOT, 'profiles', 'platforms', 'qq', 'platform.yml'), 'utf8');
  const admin = fs.readFileSync(path.join(ROOT, 'src', 'actions', 'groups', 'admin.mjs'), 'utf8');
  const mcp = fs.readFileSync(path.join(ROOT, 'src', 'mcp', 'platform.mjs'), 'utf8');
  const example = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.example.json'), 'utf8'));
  assert.equal(example.tools, undefined, '模板不再有 tools 段（注册面由能力位推导）');
  // 默认关闭现在只有一个作者：平台声明的 defaultOff。能力预设目录（旧 catalog 表）已随重构消失，
  // 「两处一致」没有第二处可比，这条断言改成直接看声明面。
  assert.match(platformYml, /defaultOff: \[[^\]]*\bownerGroupAccess\b[^\]]*\]/, '平台声明里 ownerGroupAccess 默认关闭');
  assert.ok(!/ownerGroupAccess:\s*(?:true|false)/.test(bridge), '桥接不再自带工具开关字面量（默认由平台声明推导）');
  assert.match(admin, /op: 'owner_peek_group'[\s\S]*?requires: \['ownerGroupAccess'\]/, '看群状态声明要能力位');
  assert.match(admin, /op: 'owner_group_rule'[\s\S]*?requires: \['ownerGroupAccess'\]/, '设群规则声明要能力位');
  assert.ok(bridge.includes("enabled: actionOn('admin', 'owner_peek_group')"), '端点按注册表的 op 状态放行（默认关闭 → 403）');
  assert.ok(mcp.includes('registerTools(server, toolSpecs(resolve('), 'MCP 工具面只从注册表派生');
  assert.ok(!mcp.includes('ownerGroupAccess'), 'MCP server 不认识具体能力位（由注册表统一过滤）');
  const store = fs.readFileSync(path.join(ROOT, 'src', 'memory', 'local-store.mjs'), 'utf8');
  assert.ok(store.includes('rulesPromptBlock('), '记忆摘要（每次唤醒注入）带上规则');
  assert.ok(bridge.includes('memoryText: localMemory.digest(check.targetKey)'), '查看视图的记忆摘要来自 store');
  const seg = bridge.slice(bridge.indexOf("url.pathname === '/api/socialV2/owner-peek'"), bridge.indexOf('// ── v0.3.0 控制台（管理端专用'));
  assert.ok(seg.includes('agentTokenOk(key, agentToken)'), '令牌只和发起方会话比对');
  assert.ok(!seg.includes('noteModelMessagesV2'), '查看不标记目标会话已读');
  assert.ok(!/sendGroupMessage|sendToQQ\(|scheduleWakeV2/.test(seg), '端点不发消息、不唤醒目标会话');
  const clear = bridge.slice(bridge.indexOf("url.pathname === '/api/memory/entries/clear'"), bridge.indexOf("url.pathname === '/api/socialV2/slang/query'"));
  assert.ok(clear.includes('memCall'), '清条目走统一 manage 接口');
  assert.ok(!clear.includes('ownerRules'), '会话自己的 qq_memory_clear 不会清掉管理员规则');
});

function request(server, method, route, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: route, method,
      headers: { 'x-console-token': 'fixture-console-token', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

test('集成（真实 bridge.js 夹具）：权限边界、只读、规则落盘并注入目标会话唤醒提示词', async () => {
  const h = await bridgeHarness();
  try {
    h.startOnce();
    h.setMode('reserved2');
    h.cfg.allow.private = [String(OWNER)];
    const ownerSt = h.getSocialV2State(`qq:private:${OWNER}`);
    const groupSt = h.getSocialV2State(`qq:group:${GROUP}`);
    h.appendSocialV2Message(`qq:group:${GROUP}`, '甲', '大家好', '大家好', false, '11', [], '20001');
    const server = h.startConsoleServer();
    await new Promise((r) => (server.listening ? r() : server.once('listening', r)));
    try {
      const hdr = (st) => ({ 'x-agent-token': st.agentToken, 'x-agent-call': '1' });
      const peek = (st, from, gid) => request(server, 'GET', `/api/socialV2/owner-peek?key=${encodeURIComponent(from)}&targetConversationId=${gid}`, { headers: hdr(st) });
      const rule = (st, from, gid, body) => request(server, 'POST', '/api/memory/rules', { body: { key: from, targetConversationId: String(gid), ...body }, headers: hdr(st) });

      assert.equal((await peek(ownerSt, `qq:private:${OWNER}`, GROUP)).status, 403, '默认关闭');
      h.setActionFlags({ ownerGroupAccess: true });
      assert.equal((await peek(groupSt, `qq:group:${GROUP}`, GROUP)).status, 403, '会话本身不能用');
      assert.equal((await peek(groupSt, `qq:private:${OWNER}`, GROUP)).status, 403, '拿会话令牌冒充 owner 私聊 key 不行');
      assert.equal((await peek(ownerSt, `qq:private:${OWNER}`, GROUP2)).status, 403, '白名单外的会话不行');
      assert.equal((await request(server, 'GET', `/api/socialV2/owner-peek?key=private:${OWNER}&targetConversationId=${GROUP}`)).status, 403, '没有会话令牌（只有控制台令牌）不行');

      const readBefore = groupSt.lastReadThroughSeq;
      const p = await peek(ownerSt, `qq:private:${OWNER}`, GROUP);
      assert.equal(p.status, 200, JSON.stringify(p.body));
      assert.ok(p.body.messages.some((m) => m.text === '大家好'), '看得到目标会话消息');
      assert.ok(!JSON.stringify(p.body).includes(groupSt.agentToken), '不外露目标会话令牌');
      assert.equal(groupSt.lastReadThroughSeq, readBefore, '查看不改变目标会话的已读进度');

      // 兼容：0.1.x 的旧字段名 targetGroupId 仍然接受（已发出的提示词与 MCP 客户端里是旧名）
      const legacyPeek = await request(server, 'GET', `/api/socialV2/owner-peek?key=${encodeURIComponent(`qq:private:${OWNER}`)}&targetGroupId=${GROUP}`, { headers: hdr(ownerSt) });
      assert.equal(legacyPeek.status, 200, '旧字段名 targetGroupId 仍然可用');
      assert.equal(legacyPeek.body.messages.length, p.body.messages.length);

      const add = await rule(ownerSt, `qq:private:${OWNER}`, GROUP, { action: 'add', text: QUESTION_RULE });
      assert.equal(add.status, 200, JSON.stringify(add.body));
      assert.equal(h.localMemory.list({ key: `qq:group:${GROUP}` }).rules.length, 1);
      assert.equal((await rule(groupSt, `qq:group:${GROUP}`, GROUP, { action: 'add', text: '会话自己加' })).status, 403, '会话不能给自己加规则');
      assert.equal((await rule(ownerSt, `qq:private:${OWNER}`, GROUP, { action: 'add', text: 'token: abcdefg123' })).status, 403, '敏感内容被拦');

      const saved = JSON.parse(fs.readFileSync(path.join(h.temp, 'state', 'local-memory.json'), 'utf8'));
      assert.equal(saved.keys[`qq:group:${GROUP}`].rules[0].text, QUESTION_RULE, '规则落盘');
      const prompt = h.buildWakePromptV2(`qq:group:${GROUP}`, 'question');
      assert.ok(prompt.includes('管理员为本会话设定的长期规则') && prompt.includes(QUESTION_RULE), '目标会话唤醒提示词里有这条规则');
      assert.ok(!h.buildWakePromptV2(`qq:private:${OWNER}`, 'question').includes(QUESTION_RULE), '规则只注入目标会话，不串到私聊');

      const list = await rule(ownerSt, `qq:private:${OWNER}`, GROUP, { action: 'list' });
      assert.equal(list.body.rules[0].id, 1);
      const rm = await rule(ownerSt, `qq:private:${OWNER}`, GROUP, { action: 'remove', ruleId: 1 });
      assert.equal(rm.status, 200);
      assert.equal(h.localMemory.list({ key: `qq:group:${GROUP}` }).rules.length, 0);

      // 隔离不变：私聊令牌仍然不能直接往多方会话里发
      const direct = await request(server, 'POST', '/api/send/group', { body: { groupId: String(GROUP), message: 'hi' }, headers: hdr(ownerSt) });
      assert.equal(direct.status, 403, '私聊令牌直接发多方会话仍被拒');
      assert.ok(JSON.stringify(h.ext.audit.tail(30)).includes('grouprule.add'), '记入审计');
    } finally {
      await new Promise((r) => server.close(r));
    }
  } finally {
    await h.close();
  }
});

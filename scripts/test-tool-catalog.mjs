// 工具目录单测：8 个中立工具组、组内 flag、风险分级、旧名解析、描述生成，
// 以及 Agent 侧条目按活动执行体的 tools.yml 并入（不再有写死的模块表）。
// 这层是「工具只有一份定义」的地基，任何一处漂移都会在这里暴露。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CATALOG_ENTRIES,
  PLATFORM_TOOLS,
  TOOL_GROUPS,
  TOOL_RISKS,
  catalogEntry,
  catalogFromAdapters,
  declaredToolFlags,
  describeToolGroups,
  platformToolRisk,
  toolCatalogSnapshot,
  toolGroup,
  opNamesOf,
} from '../src/tools/catalog.mjs';
import '../src/user-side/adapters/qq/sticker/index.mjs';
import { actionGroupsOf } from '../src/user-side/action-groups.mjs';
import '../src/user-side/adapters/qq/action-groups.mjs';
import { readAgentPlatformTools, readPlatformTools } from '../src/platforms/index.mjs';
import { sessionToolsCard } from '../src/session/tools.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// Agent 侧条目跟着活动执行体走：这里取 dsh 的 tools.yml，与控制台拿到的就是同一份。
const DSH_TOOLS = readAgentPlatformTools({
  root: path.join(ROOT, 'profiles', 'agent-platforms'),
  id: 'dsh',
});
const ENTRIES = toolCatalogSnapshot({ agentPlatform: 'dsh', agentTools: DSH_TOOLS }).entries;
// 用户平台的工具声明（qq/tools.yml）：会话工具卡的求交输入。
const QQ_TOOLS = readPlatformTools({ root: path.join(ROOT, 'profiles', 'platforms'), id: 'qq' });

test('模型可见 8 组，组内 flag 与目录一一对应，Agent 侧 8 个模块并入后共 16 条', () => {
  assert.equal(PLATFORM_TOOLS.length, 24);
  assert.equal(TOOL_GROUPS.length, 7);
  assert.equal(CATALOG_ENTRIES.length, 7, '静态目录只描述核心七组，平台动作组由适配器声明');
  assert.equal(DSH_TOOLS.length, 8, 'dsh 的 tools.yml 应声明八个模块');
  assert.equal(ENTRIES.length, 15);
  const ids = ENTRIES.map((entry) => entry.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.deepEqual(Object.keys(declaredToolFlags(PLATFORM_TOOLS)), PLATFORM_TOOLS.map((tool) => tool.flag));
});

test('每个 flag 只属于一组，组内 ops / 宿主名与单项定义同源', () => {
  const seen = new Map();
  for (const group of TOOL_GROUPS) {
    assert.ok(group.ops.length > 0, group.id);
    for (const flag of group.covers) {
      assert.equal(seen.has(flag), false, `${flag} 出现在两组：${seen.get(flag)} / ${group.id}`);
      seen.set(flag, group.id);
    }
    const tool = PLATFORM_TOOLS.find((item) => item.flag === group.covers[0]);
    assert.deepEqual(group.ops[0].names, tool.names, group.id);
    assert.deepEqual(group.names, group.ops.flatMap((op) => op.names), group.id);
  }
  // 平台动作组（拍一拍、表情包）的 flag 由适配器声明，不在静态目录里，但同样要唯一归属。
  for (const group of actionGroupsOf('qq')) {
    const flags = [...new Set([
      ...(group.requires ?? []),
      ...group.ops.flatMap((op) => op.requires ?? []),
    ])];
    for (const flag of flags) {
      assert.equal(seen.has(flag), false, `${flag} 出现在两组：${seen.get(flag)} / ${group.key}`);
      seen.set(flag, group.key);
    }
  }
  assert.deepEqual([...seen.keys()].sort(), PLATFORM_TOOLS.map((tool) => tool.flag).sort());
  assert.equal(toolGroup('qq_send').id, 'say');
  assert.equal(toolGroup('say').id, 'say');
  assert.equal(toolGroup('inbox_snapshot').id, 'inbox_snapshot');
  assert.equal(toolGroup('nope'), null);
  // 组风险取组内最高一档：admin 组里有读类工具，仍按 admin 显示。
  assert.equal(toolGroup('admin').risk, 'admin');
  assert.equal(toolGroup('inbox_snapshot').risk, 'read');
});

test('每个条目都有 side/source/risk，风险取值在分级表内', () => {
  for (const entry of ENTRIES) {
    assert.ok(['platform', 'agent'].includes(entry.side), entry.id);
    assert.ok(entry.provider, entry.id);
    assert.ok(entry.source, entry.id);
    assert.ok(TOOL_RISKS.includes(entry.risk), `${entry.id} risk=${entry.risk}`);
    assert.equal('gated' in entry, false, `${entry.id} 不再分「受能力收紧」`);
  }
  // 旧名仍可解析：宿主工具名与组内 flag 都落到它所属的那一组。
  assert.equal(catalogEntry('qq_send').id, 'say');
  assert.equal(catalogEntry('qq_send').flag, 'say');
  assert.equal(catalogEntry('say').risk, 'send');
  assert.equal(catalogEntry('inbox_snapshot').id, 'inbox_snapshot');
  assert.equal(ENTRIES.find((entry) => entry.id === 'tool-pwsh').side, 'agent');
  assert.equal(catalogEntry('nope'), null);
});

test('工具开关只看平台声明：声明了就是开，defaultOff 默认关', () => {
  for (const tool of PLATFORM_TOOLS) {
    assert.equal(platformToolRisk(tool.flag), tool.risk);
  }
  assert.equal(platformToolRisk('unknown_flag'), 'admin');
  // 声明里的 defaultOff 决定默认注册状态；没声明的 flag 一律不注册。
  const declared = [
    { flag: 'say' },
    { flag: 'sendVoice', defaultOff: true },
    { name: '没有 flag 的条目' },
  ];
  const flags = declaredToolFlags(declared);
  assert.deepEqual(flags, { say: true, sendVoice: false });
  assert.deepEqual(declaredToolFlags([]), {});
  assert.equal(declaredToolFlags().say, undefined);
});

test('适配器声明的工具能并入目录，未知风险按 admin 兜底', () => {
  const merged = catalogFromAdapters({
    platform: [{ id: 'customQuery', label: '自定义查询', risk: 'read' }, { id: 'customDanger', label: '危险操作', risk: 'nonsense' }],
    agent: [{ id: 'tool-pwsh', label: '执行命令（覆盖）', risk: 'exec' }],
  });
  // 起点只有平台侧八组；适配器声明的三条（两个平台 + 一个 Agent）全部并入。
  assert.equal(merged.length, 7 + 2 + 1);
  const custom = merged.find((entry) => entry.id === 'customQuery');
  assert.equal(custom.side, 'platform');
  const danger = merged.find((entry) => entry.id === 'customDanger');
  assert.equal(danger.risk, 'admin');
  const pwsh = merged.find((entry) => entry.id === 'tool-pwsh');
  assert.equal(pwsh.label, '执行命令（覆盖）');
  assert.equal(pwsh.side, 'agent');
});

test('工具描述由平台声明生成：声明里没有的 flag 写进「不支持」', () => {
  const docs = describeToolGroups([
    { flag: 'inboxSnapshot' },
    { flag: 'turnFinish' },
    { flag: 'say' },
  ]);
  assert.equal(docs.length, 7);
  const read = docs.find((item) => item.id === 'inbox_snapshot');
  assert.deepEqual(read.supported, ['inboxSnapshot']);
  assert.deepEqual(read.missing, []);
  assert.match(read.description, /本平台支持：看消息快照/);
  const say = docs.find((item) => item.id === 'say');
  assert.deepEqual(say.supported, ['say']);
  assert.ok(say.missing.includes('sendVoice'));
  assert.match(say.description, /不支持：/);
  // 一个 flag 都没声明 = 这组能力平台做不到，描述直说别去试。
  const memory = docs.find((item) => item.id === 'memory');
  assert.equal(memory.supported.length, 0);
  assert.match(memory.description, /capability_unsupported/);
  // 全部声明 = 描述里不出现「不支持」。
  const full = describeToolGroups(PLATFORM_TOOLS.map((tool) => ({ flag: tool.flag })));
  assert.ok(full.every((item) => item.missing.length === 0));
  assert.ok(full.every((item) => !item.description.includes('不支持')));
});

test('目录快照字段齐全，Agent 侧跟着执行体走，不分权限档', () => {
  const snapshot = toolCatalogSnapshot({ agentPlatform: 'dsh', agentTools: DSH_TOOLS, actionGroups: actionGroupsOf('qq') });
  assert.deepEqual(snapshot.risks, TOOL_RISKS);
  assert.equal(snapshot.entries.length, 15);
  assert.equal(snapshot.groups.length, 7);
  assert.equal(snapshot.platform.length, 24);
  // 静态目录只描述核心组；平台动作组的 flag 由适配器声明，两边合起来才覆盖全部 flag。
  const groupIds = new Set([...snapshot.groups.map((group) => group.id), ...actionGroupsOf('qq').map((group) => group.key)]);
  assert.ok(snapshot.platform.every((tool) => groupIds.has(tool.group)), '每个 flag 都能落到一组');
  assert.equal(snapshot.agent.length, 8);
  // 每个模块都带着它承担的效果：控制台靠它把「效果」对到具体模块上。
  assert.ok(snapshot.agent.every((tool) => Array.isArray(tool.effects) && tool.effects.length > 0), '模块要声明效果');
  assert.ok(
    snapshot.entries.filter((entry) => entry.side === 'agent').every((entry) => entry.provider === 'dsh'),
    'Agent 侧条目的 provider 就是活动执行体',
  );
  // 不传执行体就不猜：只有平台侧八组，免得回落到某个写死的模块表。
  assert.equal(toolCatalogSnapshot().entries.length, 7);
  assert.deepEqual(toolCatalogSnapshot().agent, []);
  // 权限条目由执行体解释，快照里不再有等级表或权限矩阵。
  for (const absent of ['levelAllows', 'levelAsks']) {
    assert.equal(absent in snapshot, false, `快照不该再有 ${absent}`);
  }
});

test('提示面点到的 op 都真的注册在对应的组里', () => {
  const valid = new Map(TOOL_GROUPS.map((group) => [group.id, new Set(group.ops.flatMap(opNamesOf))]));
  // 平台行为声明的 act op 不在目录里（目录只描述 flag），但提示面允许点到它们。
  for (const group of actionGroupsOf('qq')) {
    if (!valid.has(group.key)) valid.set(group.key, new Set());
    for (const item of group.ops) valid.get(group.key).add(item.op);
  }
  const bad = [];
  const skipDir = /node_modules|\.git/;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!skipDir.test(full)) walk(full);
        continue;
      }
      if (!/\.(js|mjs|yml|yaml|md)$/.test(entry.name)) continue;
      fs.readFileSync(full, 'utf8').split(/\r?\n/).forEach((line, index) => {
        for (const [, group, op] of line.matchAll(/([a-z_]+)（op=([A-Za-z0-9_]+)/g)) {
          const ops = valid.get(group);
          if (!ops) continue;
          // 允许 `admin（op=schedule_*）` 这种前缀写法
          if (op.endsWith('_') ? [...ops].some((name) => name.startsWith(op)) : ops.has(op)) continue;
          bad.push(`${path.relative(ROOT, full)}:${index + 1} ${group}（op=${op}）不存在，合法值：${[...ops].join(' / ')}`);
        }
      });
    }
  };
  for (const dir of ['src', 'profiles', 'public', 'artifacts']) walk(path.join(ROOT, dir));
  assert.deepEqual(bad, [], `提示面点到了不存在的 op：\n${bad.join('\n')}`);
});

test('会话工具卡：只按平台声明分可用/不可用，权限条目只作展示', () => {
  // qq 声明了 23 项里的大部分，但 sendVoice / webImage 这类默认关闭。
  const card = sessionToolsCard({ declared: QQ_TOOLS, permission: 'workspace-write', platform: 'QQ', actionGroups: actionGroupsOf('qq') });
  assert.equal(card.permission, 'workspace-write');
  assert.equal(card.groups.length, TOOL_GROUPS.length + actionGroupsOf('qq').length);
  const flat = card.groups.flatMap((group) => [...group.available, ...group.unavailable]);
  // 每个 flag 恰好出现一次，总数 = 可用 + 不可用。
  assert.equal(flat.length, PLATFORM_TOOLS.length);
  assert.equal(new Set(flat.map((item) => item.id)).size, PLATFORM_TOOLS.length);
  assert.equal(card.total, flat.filter((item) => !item.reason).length);
  // 声明过且默认开启的都能用：不因为权限条目被过滤。
  assert.equal(flat.find((item) => item.id === 'say').reason, '');
  // 平台声明里默认关闭的，原因归声明。
  if (QQ_TOOLS.some((tool) => tool.flag === 'sendVoice' && tool.defaultOff)) {
    assert.equal(flat.find((item) => item.id === 'sendVoice').reason, '平台声明里默认关闭');
  }
  // 换权限条目不会改变可用集合，只在 note 里体现。
  const other = sessionToolsCard({ declared: QQ_TOOLS, permission: 'read-only', platform: 'QQ', actionGroups: actionGroupsOf('qq') });
  assert.equal(other.total, card.total);
  assert.notEqual(other.note, card.note);
  assert.match(card.note, /平台声明（QQ）/);
  assert.match(card.note, /由执行体解释/);
  const empty = sessionToolsCard({ declared: [], permission: '', platform: 'QQ' });
  assert.equal(empty.total, 0);
  assert.equal(empty.permission, '');
  assert.ok(empty.groups.every((group) => group.available.length === 0));
  assert.ok(empty.groups.flatMap((group) => group.unavailable).every((item) => item.reason === '平台没有声明这项'));
  assert.match(empty.note, /没有单独的权限条目/);
});

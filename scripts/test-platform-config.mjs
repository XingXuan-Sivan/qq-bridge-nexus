// 平台配置（`platforms` 段）：形状校验、读归一、派生视图、补丁写回。
//
// 这一层不碰磁盘，全部用例都是纯函数。配置只有一种形状：按 id 索引的 `platforms`；
// 更早的顶层 `platform` / `snowluma` / `dsh` 已经被删掉，读到就报错，不做任何翻译。
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  AGENT_ENDPOINT_KEYS,
  CONFIG_VERSION,
  USER_TRANSPORT_KEYS,
  agentPlatformConfig,
  flatPlatformEntry,
  flatPlatforms,
  patchPlatformConfig,
  platformViews,
  platformsForWrite,
  readPlatforms,
  resolveConfig,
  setActivePlatform,
  userPlatformConfig,
} from '../src/config/platforms.mjs';

const BASE = {
  platforms: {
    active: { user: 'qq', agent: 'dsh' },
    users: {
      qq: {
        account: 'napcat',
        transport: { wsUrl: 'ws://127.0.0.1:3001', accessToken: 'tok', viaPlatform: true },
        options: { backfill: { gapMs: 5000 } },
      },
    },
    agents: {
      dsh: {
        endpoint: { baseUrl: 'http://127.0.0.1:19387', authToken: 'launch' },
        options: { model: 'deepseek-flash', reasoningEffort: 'max' },
      },
    },
  },
  consolePort: 3100,
};

test('resolveConfig：只接受当前形状，旧顶层键与坏 JSON 都当场报错', () => {
  assert.throws(() => resolveConfig(null), /必须是 JSON 对象/);
  assert.throws(() => resolveConfig([]), /必须是 JSON 对象/);

  // 更早的写法：三个顶层键。没有迁移层，直接说缺什么，而不是猜着搬。
  assert.throws(() => resolveConfig({ platform: { id: 'qq' } }), /缺少 platforms 段/);
  assert.throws(() => resolveConfig({ snowluma: {}, dsh: {} }), /缺少 platforms 段/);
});

test('resolveConfig：形状对时原样返回，不改写调用方的对象', () => {
  assert.equal(resolveConfig(BASE), BASE);
  assert.deepEqual(resolveConfig(BASE).platforms.active, { user: 'qq', agent: 'dsh' });
});

test('readPlatforms：写散的键按白名单归位，options 与 transport 合并', () => {
  const platforms = readPlatforms({
    platforms: {
      active: { user: 'TG' },
      users: {
        tg: { accessToken: 'a', wsUrl: 'w', transport: { httpUrl: 'h' }, options: { backfill: {} }, extra: 1 },
      },
    },
  });
  assert.equal(platforms.active.user, 'tg', 'active 的 id 大小写归一');
  assert.deepEqual(platforms.users.tg.transport, { accessToken: 'a', wsUrl: 'w', httpUrl: 'h' });
  assert.deepEqual(platforms.users.tg.options, { backfill: {}, extra: 1 });
});

test('readPlatforms：active 缺省时取目录里唯一的 id，其次才是内置默认', () => {
  assert.equal(readPlatforms({ platforms: { users: { telegram: {} } } }).active.user, 'telegram');
  assert.equal(readPlatforms({ platforms: {} }).active.user, 'qq');
  assert.equal(readPlatforms({ platforms: {} }).active.agent, 'dsh');
});

test('readPlatforms：active 指向不存在的 id 时原样保留（交给诊断，不静默改）', () => {
  const platforms = readPlatforms({ platforms: { active: { user: 'mastodon' }, users: { qq: {} } } });
  assert.equal(platforms.active.user, 'mastodon');
});

test('readPlatforms：非法平台 id 的条目被丢弃，不污染整份配置', () => {
  const platforms = readPlatforms({ platforms: { users: { 'Q Q': {}, qq: {} } } });
  assert.deepEqual(Object.keys(platforms.users), ['qq']);
});

test('userPlatformConfig / agentPlatformConfig：缺条目给空段，account 归一', () => {
  const platforms = readPlatforms({ platforms: { active: { user: 'qq', agent: 'dsh' } } });
  const user = userPlatformConfig(platforms);
  // defaultBehavior 已随行为档案层删除：条目只剩 account / enabled / transport / options。
  assert.deepEqual(user, { id: 'qq', account: '', enabled: true, transport: {}, options: {} });
  const agent = agentPlatformConfig(platforms);
  assert.deepEqual(agent, { id: 'dsh', endpoint: {}, options: {} });

  const withBadAccount = readPlatforms({ platforms: { users: { qq: { account: '坏 名字' } } } });
  assert.equal(userPlatformConfig(withBadAccount).account, '');
});

test('platformViews：连接参数与选项拍平，内核只认平台中立的两个视图', () => {
  const views = platformViews(readPlatforms(BASE));
  assert.deepEqual(views.platform, { id: 'qq', account: 'napcat' });
  assert.equal(views.userPlatform.accessToken, 'tok');
  assert.deepEqual(views.userPlatform.backfill, { gapMs: 5000 });
  assert.equal(views.agentPlatform.model, 'deepseek-flash');
  assert.equal(views.agentPlatform.baseUrl, 'http://127.0.0.1:19387');
});

test('patchPlatformConfig：按白名单分到 endpoint/options，不改变其它平台', () => {
  const base = readPlatforms(BASE);
  const patched = patchPlatformConfig(base, 'agent', '', { model: 'deepseek-v4', authToken: 'next' });
  assert.equal(patched.agents.dsh.options.model, 'deepseek-v4');
  assert.equal(patched.agents.dsh.endpoint.authToken, 'next');
  assert.equal(patched.agents.dsh.options.reasoningEffort, 'max', '未提到的选项保持原值');
  assert.equal(patched.users.qq.transport.accessToken, 'tok', '另一侧不受影响');

  const userPatched = patchPlatformConfig(base, 'user', '', { accessToken: 'tok2', backfill: { gapMs: 1 }, account: 'snow' });
  assert.equal(userPatched.users.qq.transport.accessToken, 'tok2');
  assert.deepEqual(userPatched.users.qq.options.backfill, { gapMs: 1 });
  assert.equal(userPatched.users.qq.account, 'snow');
});

test('patchPlatformConfig：可以写非当前的那一条（多实例），非法 id 不写', () => {
  const base = readPlatforms(BASE);
  const patched = patchPlatformConfig(base, 'agent', 'acp', { command: 'acp-server', allowRemote: true });
  assert.equal(patched.agents.acp.options.command, 'acp-server', '新条目按白名单分字段');
  assert.equal(patched.agents.acp.endpoint.allowRemote, true);
  assert.equal(patched.active.agent, 'dsh', '写某一条不会改「默认用谁」');
  assert.equal(patched.agents.dsh.options.model, base.agents.dsh.options.model, '其它条目原样');

  // 非法 id 直接丢弃，不静默回落到 active（否则「写了 acp」会变成「改了 dsh」）。
  const untouched = patchPlatformConfig(base, 'agent', 'Bad Id', { model: 'x' });
  assert.equal(untouched.agents.dsh.options.model, base.agents.dsh.options.model);
  assert.equal(untouched.agents.acp, undefined);
});

test('setActivePlatform：只改指向，缺条目时补空壳', () => {
  const base = readPlatforms(BASE);
  const switched = setActivePlatform(base, 'agent', 'acp');
  assert.equal(switched.active.agent, 'acp');
  // `active` 必须能在目录里找到：空壳条目的存在就是为了不让注册表报 active_unregistered。
  assert.deepEqual(switched.agents.acp, { endpoint: {}, options: {} });
  assert.equal(switched.agents.dsh.options.model, 'deepseek-flash', '旧条目的配置不删');
  assert.equal(switched.active.user, 'qq', '另一侧不受影响');

  const bad = setActivePlatform(base, 'agent', 'Bad Id');
  assert.equal(bad.active.agent, base.active.agent, '非法 id 不改指向');
});

test('platformsForWrite：只回写三段结构，不把读时的推断带进文件', () => {
  const platforms = readPlatforms({ platforms: { active: { user: 'qq' }, users: { qq: { wsUrl: 'w' } } } });
  assert.deepEqual(platformsForWrite(platforms), {
    active: { user: 'qq', agent: 'dsh' },
    // `account` / `enabled` 是条目级的字段（与连接参数同层），归一化后都是显式值。
    users: { qq: { account: '', enabled: true, transport: { wsUrl: 'w' }, options: {} } },
    agents: {},
  });
});

test('白名单本身是封闭集合：连接参数只能是列出来的那几个键', () => {
  assert.ok(USER_TRANSPORT_KEYS.includes('accessToken'));
  assert.ok(!USER_TRANSPORT_KEYS.includes('model'), '模型是选项而不是连接参数');
  assert.ok(AGENT_ENDPOINT_KEYS.includes('baseUrl'));
  assert.ok(!AGENT_ENDPOINT_KEYS.includes('reasoningEffort'));
  assert.ok(Object.isFrozen(USER_TRANSPORT_KEYS) && Object.isFrozen(AGENT_ENDPOINT_KEYS));
});

test('flatPlatformEntry：段内三段（transport/options/endpoint）对调用方不可见', () => {
  const platforms = readPlatforms(BASE);
  assert.deepEqual(flatPlatformEntry(platforms, 'user', 'qq'), {
    account: 'napcat',
    // 条目级开关也在扁平投影里：控制台与注册表都按实例读它（defaultBehavior 已随行为档案层删除）。
    enabled: true,
    wsUrl: 'ws://127.0.0.1:3001',
    accessToken: 'tok',
    viaPlatform: true,
    backfill: { gapMs: 5000 },
  });
  assert.deepEqual(flatPlatformEntry(platforms, 'agent', 'dsh'), {
    baseUrl: 'http://127.0.0.1:19387',
    authToken: 'launch',
    model: 'deepseek-flash',
    reasoningEffort: 'max',
  });
  // 没有这一项时给空对象，而不是把 undefined 漏给调用方拼字符串
  assert.deepEqual(flatPlatformEntry(platforms, 'user', 'mastodon'), { account: '' });
  assert.deepEqual(flatPlatformEntry(platforms, 'agent', 'nope'), {});
});

test('flatPlatforms：整份投影保留 active 与全部 id，值都是扁平的', () => {
  const platform = readPlatforms(BASE);
  const flat = flatPlatforms(platform);
  assert.deepEqual(flat.active, { user: 'qq', agent: 'dsh' });
  assert.deepEqual(Object.keys(flat.users), ['qq']);
  assert.deepEqual(Object.keys(flat.agents), ['dsh']);
  assert.equal(flat.users.qq.accessToken, 'tok');
  assert.equal(flat.users.qq.transport, undefined, '投影里不得再出现 transport 这一层');
  assert.equal(flat.agents.dsh.endpoint, undefined);
  // 已经归一过的对象再投影一次结果不变（注册表会被反复调用）
  assert.deepEqual(flatPlatforms(flat), flat);
});

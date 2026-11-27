// 回合契约：一个会话一次只有一个回合，且回合必须有明确去向。
// 定时器部分是假的：测试自己推时钟，不依赖真实等待；
// 收尾钳制那几条必须走真实桥接（behavior 是热读平台声明，只有真读取才谈得上「改了就生效」）。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import YAML from 'yaml';
import { createTurns, parseUntil } from '../src/turn/index.mjs';
import { bridgeHarness } from './audit-bridge-harness.mjs';

function fakeClock(start = 0) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    /** 推进时钟，按到期顺序执行（同刻按创建顺序）。 */
    advance(ms) {
      const target = now + ms;
      for (;;) {
        let next = null;
        for (const [id, timer] of timers) {
          if (timer.at > target) continue;
          if (!next || timer.at < next.timer.at || (timer.at === next.timer.at && id < next.id)) next = { id, timer };
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.timer.at;
        next.timer.fn();
      }
      now = target;
    },
    pending: () => timers.size,
  };
}

function harness(opts = {}) {
  const clock = fakeClock();
  const settled = [];
  const turns = createTurns({
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
    onSettle: (turn) => settled.push(turn),
    ...opts,
  });
  return { turns, clock, settled };
}

test('显式收尾：说了话 / 保持沉默 / 延后，各自记成对应去向', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1', reason: 'direct', tier: 'direct' });
  h.turns.finish('k', { terminal: 'replied', readThroughSeq: 12 });
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'replied');
  assert.equal(h.settled[0].via, 'explicit');
  assert.equal(h.settled[0].readThroughSeq, 12);
  assert.equal(h.turns.activeCount(), 0);

  h.turns.open('k', { sessionId: 's1' });
  h.turns.finish('k', { terminal: 'silent' });
  assert.equal(h.settled[1].terminal, 'silent');

  h.turns.open('k', { sessionId: 's1' });
  h.turns.finish('k', { terminal: 'deferred', until: 'quiet:300s', onEvent: 'directed' });
  const deferred = h.settled[2];
  assert.equal(deferred.terminal, 'deferred');
  assert.equal(deferred.deferred.delayMs, 300_000);
  assert.equal(deferred.deferred.untilAt, 300_000);
  assert.equal(deferred.deferred.onEvent, 'directed');
});

test('until 说不清楚时只承认「这次沉默了」，不给远期唤醒', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'deferred', until: '等他们回我' });
  assert.equal(h.settled[0].terminal, 'silent');
  assert.equal(h.settled[0].deferred, null);
});

test('未知去向按沉默收尾：宁可当成没说，也不编一个去向', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'whatever' });
  assert.equal(h.settled[0].terminal, 'silent');
});

test('同一会话再开一次：上一个按「去向不明」结账，不并存', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1' });
  h.clock.advance(1000);
  h.turns.open('k', { sessionId: 's1' });
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'unknown');
  assert.equal(h.settled[0].via, 'superseded');
  assert.equal(h.turns.activeCount(), 1, '新的那个还在');
});

test('工具一直在动就只推静默计时；彻底不动 45 秒按超时结账', () => {
  const h = harness();
  h.turns.open('k', {});
  for (let i = 0; i < 6; i += 1) {
    h.clock.advance(20_000);
    h.turns.touch('k');
  }
  assert.equal(h.settled.length, 0, '一直有活动就不该被静默超时收掉');
  h.clock.advance(44_000);
  assert.equal(h.settled.length, 0);
  h.clock.advance(1_500);
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].terminal, 'timeout');
  assert.equal(h.settled[0].via, 'inactivity');
});

test('工具还没回来时不按 45 秒判死：窗口放宽到 120 秒，回来了再收回', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.setToolPending('k', true);
  // 一条 pwsh 跑两分钟是正常的：40 秒、100 秒都不该结账
  h.clock.advance(40_000);
  assert.equal(h.settled.length, 0, '工具在飞时不能被 45 秒空闲窗口收掉');
  h.clock.advance(60_000);
  assert.equal(h.settled.length, 0, '100 秒仍在工具窗口内');
  h.clock.advance(25_000);
  assert.equal(h.settled.length, 1, '超过 120 秒才算真的没动静');
  assert.equal(h.settled[0].via, 'inactivity');

  // 工具回来后窗口恢复 45 秒
  const g = harness();
  g.turns.open('k', {});
  g.turns.setToolPending('k', true);
  g.clock.advance(30_000);
  g.turns.setToolPending('k', false);
  g.clock.advance(44_000);
  assert.equal(g.settled.length, 0);
  g.clock.advance(1_500);
  assert.equal(g.settled.length, 1, '工具结束后回到普通空闲窗口');
});

test('总上限与活动无关：到点就结账，记成 deadline 超时', () => {
  const h = harness();  h.turns.open('k', {});
  for (let i = 0; i < 20; i += 1) {
    h.clock.advance(20_000);
    h.turns.touch('k');
  }
  const timeout = h.settled.find((turn) => turn.via === 'deadline');
  assert.ok(timeout, '超过总数上限要有 deadline 收尾');
  assert.equal(timeout.terminal, 'timeout');
});

test('turn/end 到达即收尾，不等静默计时', () => {
  const h = harness();
  h.turns.open('k', { sessionId: 's1' });
  h.clock.advance(3_000);
  h.turns.settleByEvent('k', { terminal: 'replied', readThroughSeq: 9 });
  assert.equal(h.settled[0].via, 'turn/end');
  assert.equal(h.settled[0].endedAt, 3_000);
});

test('关掉之后不再有计时器残留', () => {
  const h = harness();
  h.turns.open('k', {});
  h.turns.finish('k', { terminal: 'silent' });
  assert.equal(h.clock.pending(), 0, '结账要清掉静默与上限两个计时器');
});

test('parseUntil：只认「等多久」，超上限钳断，写不清楚返回 null', () => {
  assert.equal(parseUntil('quiet:300s'), 300_000);
  assert.equal(parseUntil('quiet: 5m'), 300_000);
  assert.equal(parseUntil('after:90s'), 90_000);
  assert.equal(parseUntil('quiet:1500ms'), 1_500);
  assert.equal(parseUntil(12_000), 12_000);
  assert.equal(parseUntil('quiet:99999s'), 600_000, '远期承诺要钳到上限');
  assert.equal(parseUntil('quiet:0s'), null);
  assert.equal(parseUntil(''), null);
  assert.equal(parseUntil('until they answer'), null);
});

// ── 桥接侧：until 必须服从平台 scheduling.turn.deferred（DEV-017） ──────────────
const KEY = 'qq:group:456';

/** 直接改夹具平台声明，模拟用户改 yml 后下一回合立即生效。 */
function patchDeferred(h, patch) {
  const file = path.join(h.temp, 'profiles', 'platforms', 'qq', 'platform.yml');
  const doc = YAML.parse(fs.readFileSync(file, 'utf8'));
  doc.scheduling = { ...(doc.scheduling ?? {}) };
  doc.scheduling.turn = { ...(doc.scheduling.turn ?? {}) };
  doc.scheduling.turn.deferred = { ...(doc.scheduling.turn.deferred ?? {}), ...patch };
  fs.writeFileSync(file, YAML.stringify(doc));
}

async function withBridge(run) {
  const h = await bridgeHarness();
  h.state.profiles[KEY].agentPreset = 'agent-default';
  assert.equal(h.openTurn(KEY, { operator: true }).ok, true, '先签一张本轮许可');
  const st = h.getSocialV2State(KEY);
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;
  const post = (route, body, { agentToken = true } = {}) => new Promise((resolve, reject) => {
    const headers = { 'x-console-token': 'fixture-console-token', 'content-type': 'application/json' };
    // 控制台接口看到 agent token 会切成代理身份并被 ACL 挡下；只有代理侧接口才带它。
    if (agentToken) headers['x-agent-token'] = st.agentToken;
    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: route,
      method: 'POST',
      headers,
    }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        try { resolve({ status: res.statusCode, json: JSON.parse(data) }); }
        catch (error) { reject(error); }
      });
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
  const finishDeferred = async (until) => {
    assert.equal(h.openBridgeTurn(KEY).terminal ?? 'open', 'open', '回合应处于进行中');
    const res = await post('/api/turn/finish', { key: KEY, terminal: 'deferred', until });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return res.json;
  };
  try { await run({ h, finishDeferred, post }); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

test('deferred 钳制：until 低于平台 minQuietMs 时抬到下限', async () => {
  await withBridge(async ({ finishDeferred }) => {
    const res = await finishDeferred('quiet:5s');
    assert.equal(res.terminal, 'deferred');
    const delay = res.deferred.untilAt - Date.now();
    assert.ok(delay > 50_000 && delay <= 62_000, `应被抬到 60s 下限，实际 ${delay}ms`);
  });
});

test('deferred 钳制：改 yml 的 minQuietMs 后，下一回合 untilAt 立刻跟着变', async () => {
  await withBridge(async ({ h, finishDeferred }) => {
    const before = (await finishDeferred('quiet:5s')).deferred.untilAt - Date.now();
    patchDeferred(h, { minQuietMs: 120_000 });
    const after = (await finishDeferred('quiet:5s')).deferred.untilAt - Date.now();
    assert.ok(before > 50_000 && before <= 62_000, `改前应 60s，实际 ${before}ms`);
    assert.ok(after > 110_000 && after <= 122_000, `改后应 120s，实际 ${after}ms`);
    assert.ok(after - before > 50_000, `差值应约 60s，实际 ${after - before}ms`);
  });
});

test('deferred 钳制：超过 maxQuietMs 的承诺被截断', async () => {
  await withBridge(async ({ h, finishDeferred }) => {
    patchDeferred(h, { minQuietMs: 10_000, maxQuietMs: 90_000 });
    const delay = (await finishDeferred('quiet:99999s')).deferred.untilAt - Date.now();
    assert.ok(delay > 80_000 && delay <= 92_000, `应截到 90s，实际 ${delay}ms`);
  });
});

test('提醒档位不存在：注册表只认 wake / context，reminder 注册被拒且渲染为空', async () => {
  const { PROMPT_BLOCK_PROFILES, createPromptBlockRegistry } = await import('../src/plugins/prompt-blocks.mjs');
  assert.deepEqual(PROMPT_BLOCK_PROFILES, ['wake', 'context']);
  const logs = [];
  const registry = createPromptBlockRegistry({ log: (line) => logs.push(line) });
  const ok = registry.register({ id: 'legacy-reminder', render: () => '不该出现的提醒', profiles: ['reminder'] }, 'core');
  assert.equal(ok, false, 'reminder 档位必须注册不进来');
  assert.match(logs.join('\n'), /profiles 只能是 wake \/ context 的子集/);
  assert.equal(registry.renderProfileSync('reminder', {}).text, '');
  assert.equal(registry.renderProfileSync('reminder', {}).blocks.length, 0);
});

test('预览接口不认 reminder 档位：未知档位一律回落成 wake', async () => {
  await withBridge(async ({ post }) => {
    const res = await post('/api/prompt-preview', { key: KEY, profile: 'reminder', reason: 'atMention' }, { agentToken: false });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.profile, 'wake', '未知档位必须回落，不能渲染出提醒稿');
    assert.ok(res.json.blocks.length > 0, '唤醒档位应有块');
    for (const block of res.json.blocks) {
      assert.ok(!(block.profiles ?? []).includes('reminder'), `${block.id} 还在声明 reminder 档位`);
    }
  });
});

test('平台关掉 deferred 后，until 一律降级成 silent', async () => {
  await withBridge(async ({ h, finishDeferred }) => {
    patchDeferred(h, { enabled: false });
    const res = await finishDeferred('quiet:5s');
    assert.equal(res.terminal, 'silent', '关掉 deferred 就不许再开');
    assert.equal(res.deferred, null);
  });
});

test('maxMs 给函数时每次开账现取：调度段改了上限，下一回合立刻按新值', () => {
  // 平台调度段是热改的，回合上限不能只在进程启动时读一次。
  let cap = 60_000;
  // 把静默窗口拉长，免得「45 秒没动」先于硬顶收场。
  const h = harness({ maxMs: () => cap, inactivityMs: 10 * 60_000 });

  h.turns.open('k', { sessionId: 's1', reason: 'direct' });
  h.clock.advance(59_000);
  assert.equal(h.settled.length, 0);
  h.clock.advance(2_000);
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].via, 'deadline');
  assert.equal(h.settled[0].terminal, 'timeout');

  cap = 300_000;
  h.turns.open('k', { sessionId: 's1', reason: 'direct' });
  h.clock.advance(120_000);
  assert.equal(h.settled.length, 1, '新上限是 5 分钟，过 2 分钟不该结账');
  h.clock.advance(200_000);
  assert.equal(h.settled.length, 2);
  assert.equal(h.settled[1].via, 'deadline');
});

test('toolInactivityMs 给函数时每次重排现取：长任务窗口可按平台改大', () => {
  let window = 2_000;
  const h = harness({ toolInactivityMs: () => window, inactivityMs: 60_000, maxMs: 600_000 });

  h.turns.open('k', { sessionId: 's1', reason: 'direct' });
  h.turns.setToolPending('k', true); // 按 2 秒重排
  h.clock.advance(1_500);
  assert.equal(h.settled.length, 0);

  window = 5_000; // 「调度段改成 5 秒」
  h.turns.touch('k'); // 重排时现取新值
  h.clock.advance(3_000);
  assert.equal(h.settled.length, 0, '按新窗口还不到点');

  h.clock.advance(2_100);
  assert.equal(h.settled.length, 1);
  assert.equal(h.settled[0].via, 'inactivity');
  assert.equal(h.settled[0].terminal, 'timeout');
});
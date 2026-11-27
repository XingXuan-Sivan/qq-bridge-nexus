// social-v1 校准：确认老形态的两件事「数值对得上」「跑起来还是那个形状」。
//
// v1 不是「把 v2 的参数调小」，而是另一套形态：
//   · 触发面：任何消息都开回合（`everyMessage` + `anyMessage`），不做合批等待；
//   · 在场：一段 15–30 分钟，段内每 10–30 秒回看一次，回看不到人就不开回合；
//   · 跳过：15% 的群聊消息故意不看（`pacing.skipProbability`）；
//   · 送达：文本直接转发（`delivery.mode: forward`），模型不调发送工具。
//
// 这里钉的是「契约表里的数」与「引擎按这些数跑出来的形状」，不碰真实群；
// 真群校准入 P5 的观察窗口（`scripts/watch-message-link.mjs` + `replay-scheduling --runs`）。

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { SCHEDULING_PRESET_VALUES, resolveSchedulingConfig, toEnginePolicy } from '../src/scheduling/config.mjs';
import { createScheduler } from '../src/scheduling/scheduler.mjs';
import { paceVerdict } from '../src/session/pace.mjs';
import { deliveryNotice } from '../src/runtime/prompt-texts/notices/social.mjs';

const V1 = SCHEDULING_PRESET_VALUES['social-v1'];
// spawnSync 要的是文件系统路径：Windows 上 `new URL().pathname` 会给出 `/C:/…`。
const SCRIPT = fileURLToPath(new URL('./replay-scheduling.mjs', import.meta.url));

/** v1 的引擎策略：直接从预设解析，避免测试里另抄一份数。 */
function v1Policy() {
  return toEnginePolicy(resolveSchedulingConfig({ preset: 'social-v1' }, { preset: 'social-v1' }).config);
}

/** 手动时钟：只有 advance() 才推进，定时器按到期顺序回调。 */
function makeClock() {
  let t = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => t,
    setTimeout: (fn, ms) => {
      const id = ++seq;
      timers.set(id, { fn, at: t + Math.max(0, ms) });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
    advance(ms) {
      const target = t + ms;
      for (let guard = 0; guard < 50; guard += 1) {
        const due = [...timers.entries()].filter(([, v]) => v.at <= target).sort((a, b) => a[1].at - b[1].at);
        if (!due.length) break;
        const [id, v] = due[0];
        timers.delete(id);
        t = Math.max(t, v.at);
        v.fn();
      }
      t = target;
    },
  };
}

function engine({ injectOk = true, openTurn } = {}) {
  const clock = makeClock();
  const events = [];
  const opens = [];
  const injections = [];
  const policy = v1Policy();
  const scheduler = createScheduler({
    now: clock.now,
    rng: () => 0, // 段长/回看间隔都取下界，断言才稳定
    policy: () => policy,
    ledger: (e) => events.push(e),
    openTurn: (key, plan) => {
      if (openTurn) {
        const decided = openTurn(key, plan);
        if (decided) return decided;
      }
      opens.push({ key, ...plan });
      return { ok: true };
    },
    inject: (key, msg) => {
      injections.push({ key, ...msg });
      return injectOk;
    },
    takeBudget: () => ({ ok: true }),
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  return { clock, events, opens, injections, scheduler, policy };
}

test('v1 预设与契约表一致', () => {
  // 触发面：任何消息都算，不做概率抽样拦截（0.1 是「名字/关键词以外」的兜底抽样，仍保留）。
  assert.equal(V1.trigger.mode, 'everyMessage');
  assert.equal(V1.trigger.events.anyMessage, true);
  assert.equal(V1.trigger.events.backlog, false);
  assert.equal(V1.trigger.events.silenceEnded, false);
  assert.equal(V1.trigger.events.idle, false);
  assert.equal(V1.trigger.events.probability, 0.1);
  // 合批：v1 不等静默窗，直接开。
  assert.deepEqual(V1.batch, { quietMs: 0, maxWaitMs: 15000 });
  // 在场：一段 15–30 分钟、每 10–30 秒回看、observeMs=0 表示「不按静默结账」。
  assert.deepEqual(V1.presence, { runMs: { min: 900000, max: 1800000 }, checkMs: { min: 10000, max: 30000 }, maxExchanges: 12, waitMs: 0, observeMs: 0 });
  // 跳过与冷却：v1 有 15% 跳过，没有冷却。
  assert.deepEqual(V1.pacing, { skipProbability: 0.15, cooldownMs: 0, replyDelayMs: { min: 2000, max: 8000 } });
  // 预算：v1 没有唤醒预算（0 = 不限），发言上限 8/分钟、60/小时。
  assert.deepEqual(V1.budget, { wakesPerHour: { idle: 0, warm: 0, hot: 0 }, sendPerMinute: 8, sendPerHour: 60 });
  // 冷场试探：6 分钟起、25% 概率、冷却 30 分钟。
  assert.deepEqual(V1.spin, { afterMs: 360000, probability: 0.25, cooldownMs: 1800000 });
  // 插话：v1 不引导、不打断。
  assert.equal(V1.steer.maxPerTurn, 0);
  assert.equal(V1.interrupt.mode, 'off');
  // 送达：直接转发，不引用、不分条等太久。
  assert.deepEqual(V1.delivery, {
    mode: 'forward', allowQuote: false, noQuoteInPrivate: true, gapMs: { min: 1000, max: 3000 }, maxMessageChars: 500,
    mergeHalves: false, maxMessagesPerReply: 8, longGapProbability: 0.1,
  });
  // 回合上限 60 秒，延后回话 1 分钟起。
  assert.equal(V1.turn.maxMs, 60000);
  assert.deepEqual(V1.turn.deferred, { enabled: true, minQuietMs: 60000, maxQuietMs: 600000 });

  // 解析后的引擎策略必须把「形态」带出来，而不是只把数搬过去。
  const policy = v1Policy();
  assert.equal(policy.delivery.mode, 'forward');
  assert.equal(policy.skipProbability, 0.15);
  assert.equal(policy.presence.observeMs, 0);
  assert.deepEqual(policy.presence.checkMs, { min: 10000, max: 30000 });
  assert.deepEqual(policy.turn.deferred, { enabled: true, minQuietMs: 60000, maxQuietMs: 600000 });
});

test('v1 的段不按静默结账，只按 runMs 硬顶', () => {
  const { scheduler, clock, events } = engine();
  const key = 'qq:group:v1-run';
  scheduler.inbound(key, { tier: 'direct', reason: 'private' });
  scheduler.spoke(key, { at: clock.now(), line: '先说一句' });
  const st = scheduler.stateOf(key);
  assert.equal(st.state, 'observing');
  assert.equal(st.runCapAt - st.runStartAt, 900000, 'runMs 取下界 15 分钟');
  assert.equal(st.observeUntil, st.runCapAt, 'observeMs=0 时段内静默不自己结束，封顶到 runMs');

  clock.advance(899999);
  assert.equal(scheduler.stateOf(key).state, 'observing', '15 分钟里一直在场');

  clock.advance(2);
  const ended = scheduler.stateOf(key);
  assert.equal(ended.state, 'suspended');
  assert.equal(ended.runEndReason, 'runMs');
  const runEnd = events.find((e) => e.kind === 'run_end');
  assert.equal(runEnd?.endReason, 'runMs');
  assert.equal(runEnd?.runMs, 900000);
});

test('v1 的 checkMs：回看不到待办就不开回合，有待办下一拍再开', () => {
  let busyOnce = false;
  const { scheduler, clock, events, opens } = engine({
    injectOk: false,
    // 段里注入失败会立刻试开一次；这里让它「忙」，于是落到待办、等 checkMs 回看。
    openTurn: () => {
      if (!busyOnce && opens.length >= 1) {
        busyOnce = true;
        return { ok: false, busy: true };
      }
      return null;
    },
  });
  const key = 'qq:group:v1-check';
  scheduler.inbound(key, { tier: 'direct', reason: 'atMention' });
  scheduler.spoke(key, { at: clock.now(), line: '收到' });
  const checkMs = scheduler.stateOf(key).runCheckMs;
  assert.ok(checkMs >= 10000 && checkMs <= 30000, '回看间隔在 10–30 秒之间');

  clock.advance(checkMs);
  assert.equal(opens.length, 1, '只开过最初那一枪');
  const idleCheck = events.filter((e) => e.kind === 'run_check').at(-1);
  assert.deepEqual({ open: idleCheck?.open, pending: idleCheck?.pending }, { open: false, pending: 0 });

  // 段里有新消息、注入不进去、立刻试开又忙 ⇒ 记成待办，等下一拍回看再开。
  scheduler.inbound(key, { tier: 'ambient', reason: 'backlog' });
  assert.equal(scheduler.stateOf(key).state, 'observing', '开不成先回在场态');
  assert.equal(scheduler.stateOf(key).runPending, 1);

  clock.advance(scheduler.stateOf(key).runCheckAt - clock.now());
  assert.equal(opens.length, 2, '回看到待办才开第二枪');
  assert.equal(opens[1].continuity, true);
  assert.equal(opens[1].reason, 'continuity');
});

test('v1 的 15% 跳过真的按概率拦', () => {
  const policy = v1Policy();
  const base = { key: 'qq:group:v1-skip', policy, st: { lastSpokeAt: 0, probedAt: 0, skipped: 0 }, reason: 'backlog', operator: false, now: 1000, cooldownFloorMs: 0 };
  assert.deepEqual(paceVerdict({ ...base, rng: () => 0.1 }), { action: 'hold', code: 'pace_skip' }, '0.10 < 0.15 ⇒ 跳过');
  assert.equal(paceVerdict({ ...base, rng: () => 0.14 }).code, 'pace_skip');
  assert.equal(paceVerdict({ ...base, rng: () => 0.2 }).action, 'speak', '0.20 > 0.15 ⇒ 说');
  // 直接对话档（被 @、私聊、引用、关键词）不吃跳过。
  for (const reason of ['private', 'atMention', 'quote', 'keyword']) {
    assert.equal(paceVerdict({ ...base, reason, rng: () => 0.1 }).action, 'speak', `${reason} 不受跳过影响`);
  }
});

test('v1 的送达：forward 文案说清「直接转发、不要汇报」', () => {
  const text = deliveryNotice('forward');
  assert.match(text, /自动转发/);
  assert.match(text, /直接转发给会话里的人/);
  assert.match(text, /不要输出「我已在会话里回复了」/);
  // 工具档与管理员通道的文案不能串味。
  assert.match(deliveryNotice('tool'), /工具发送/);
  assert.match(deliveryNotice(''), /管理员通道/);

  // 回合结束的自动转发由调度段的 delivery.mode 决定：非 forward 只记日志，forward 才发出去。
  const src = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  assert.match(src, /if \(deliveryModeV2\(\) !== 'forward'\) \{/, '非 forward 只记内部输出');
  assert.match(src, /await sendToQQ\(key, plain\);/, 'forward 时把最终文本直接发回去');
});

test('校准窗口：--since/--until 只算这个窗口里的段与跳过', () => {
  // 真群校准时台账里还有之前形态的数据，整本一起算会把密度和跳过率稀释掉；
  // `--since` 是那个窗口的起点，切到 v1 的时刻记下来就能只回放这一段。
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'replay-window-'));
  const ledger = path.join(dir, 'scheduling.jsonl');
  const key = 'qq:group:v1-window';
  const T0 = Date.parse('2026-11-27T02:00:00Z');
  const row = (at, kind, extra = {}) => JSON.stringify({ at, kind, key, ...extra });
  const lines = [];
  for (const [start, id] of [[T0, 1], [T0 + 3 * 3600_000, 2]]) {
    lines.push(row(start, 'run_start', { runId: id, endReason: '' }));
    lines.push(row(start + 10 * 60_000, 'run_check', { runId: id, open: false, pending: 0 }));
    lines.push(row(start + 20 * 60_000, 'speak', { runId: id, exchanges: 2 }));
    lines.push(row(start + 30 * 60_000, 'run_end', { runId: id, endReason: 'silent', exchanges: 2 }));
  }
  lines.push(row(T0 + 60_000, 'pace', { action: 'hold', code: 'pace_skip', reason: 'backlog' }));
  fs.writeFileSync(ledger, `${lines.join('\n')}\n`);

  const run = (args) => spawnSync(process.execPath, [SCRIPT, '--calibration', '--ledger', ledger, ...args], { encoding: 'utf8' });
  const whole = run([]);
  assert.equal(whole.status, 0, whole.stderr);
  assert.match(whole.stdout, /段：2 段（未结 0）/);
  assert.match(whole.stdout, /跳过率 100\.0%/);

  const later = run(['--since', new Date(T0 + 3600_000).toISOString()]);
  assert.equal(later.status, 0, later.stderr);
  assert.match(later.stdout, /段：1 段（未结 0）/, '窗口外的段不算');
  assert.match(later.stdout, /跳过率 0\.0%/, '窗口外的跳过不算');
  fs.rmSync(dir, { recursive: true, force: true });
});

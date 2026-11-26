// 行为配置：四组字段的校验、合并、控制台声明与扁平表单往返。
//
// 「听什么消息」属于平台调度配置（scheduling.trigger.events），不在这层；
// 行为层只表达「怎么回、怎么发、表情怎么用、什么时候延后」。
// 这一层没有「预设」：解析永远成功，缺什么往下取。所以测试的重点是
// 「写错要报清楚」和「合并不能丢字段」，而不是「档案存在与否」。
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BEHAVIOR_GROUPS,
  BEHAVIOR_PROMPT_KEY,
  DEFAULT_BEHAVIOR,
  applyBehaviorPatch,
  behaviorFieldNames,
  behaviorFieldSpecs,
  behaviorPatchFromFlat,
  behaviorToFlat,
  mergeBehavior,
  normalizeBehavior,
} from '../src/session/behavior.mjs';

test('内核兜底：四组齐全、深冻结、不含触发面', () => {
  assert.deepEqual([...BEHAVIOR_GROUPS], ['pacing', 'delivery', 'sticker', 'deferred']);
  assert.equal('wake' in DEFAULT_BEHAVIOR, false, '触发面已归调度配置');
  assert.equal(DEFAULT_BEHAVIOR.pacing.presenceWindowMs.max, 0);
  assert.equal(DEFAULT_BEHAVIOR.pacing.replyDelayMs.min, 0);
  assert.equal(DEFAULT_BEHAVIOR.delivery.forwardFinal, false);
  assert.equal(DEFAULT_BEHAVIOR.delivery.merge, false);
  assert.equal(DEFAULT_BEHAVIOR.deferred.enabled, true);
  assert.equal(DEFAULT_BEHAVIOR[BEHAVIOR_PROMPT_KEY], '');

  // 深冻结：嵌套对象与数组都不能被就地表改。
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR), true);
  for (const group of BEHAVIOR_GROUPS) assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR[group]), true);
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR.pacing.replyDelayMs), true);
  assert.throws(() => { DEFAULT_BEHAVIOR.pacing.replyDelayMs.min = 1; }, TypeError);
  assert.throws(() => { DEFAULT_BEHAVIOR.pacing.probeAfterMs = 1; }, TypeError);
});

test('规范化：缺省补全、未知字段报错、整体形状完整', () => {
  // 完全缺省直接拿内核兜底（同一份引用，不是拷贝）。
  assert.equal(normalizeBehavior(undefined), DEFAULT_BEHAVIOR);
  assert.equal(normalizeBehavior(null), DEFAULT_BEHAVIOR);

  const one = normalizeBehavior({ delivery: { merge: true } });
  assert.equal(one.delivery.merge, true);
  assert.equal(one.deferred.enabled, true, '没写的字段取兜底');
  assert.equal(one.pacing.probeAfterMs, 0);
  assert.equal(Object.isFrozen(one), true);
  assert.equal(Object.isFrozen(one.delivery), true);

  assert.throws(() => normalizeBehavior('x'), /行为配置 必须是对象/);
  assert.throws(() => normalizeBehavior([]), /行为配置 必须是对象/);
  // 组名写错、字段名写错都要指名道姓，方便定位是哪一层配置文件。
  assert.throws(() => normalizeBehavior({ foo: {} }), /行为配置 不支持字段「foo」/);
  // 触发面已经搬走：写进来就是未知字段，不能再假装理解。
  assert.throws(() => normalizeBehavior({ wake: { anyMessage: true } }), /行为配置 不支持字段「wake」/);
  assert.throws(() => normalizeBehavior({ pacing: { nope: 1 } }), /行为配置 不支持字段「pacing\.nope」/);
  assert.throws(
    () => normalizeBehavior({ pacing: { nope: 1 } }, { source: 'platform.yml 的 behavior 段' }),
    /platform\.yml 的 behavior 段 不支持字段「pacing\.nope」/,
  );
  // 组值不是对象（写成 null / 数组 / 标量）同样是「不支持字段」。
  assert.throws(() => normalizeBehavior({ pacing: null }), /不支持字段「pacing」/);
  assert.throws(() => normalizeBehavior({ pacing: [] }), /不支持字段「pacing」/);
  assert.throws(() => normalizeBehavior({ pacing: true }), /不支持字段「pacing」/);
});

test('字段校验：布尔、毫秒、范围、字符串、数组各自报清楚', () => {
  // 布尔只接受 true|false。
  assert.throws(() => normalizeBehavior({ delivery: { merge: 1 } }), /「delivery\.merge」必须是 true 或 false/);
  assert.throws(() => normalizeBehavior({ sticker: { enabled: 'yes' } }), /「sticker\.enabled」必须是 true 或 false/);

  // 毫秒：非负整数。
  assert.throws(() => normalizeBehavior({ pacing: { probeAfterMs: -1 } }), /「pacing\.probeAfterMs」必须是非负整数（毫秒）/);
  assert.throws(() => normalizeBehavior({ pacing: { probeAfterMs: 1.5 } }), /「pacing\.probeAfterMs」必须是非负整数（毫秒）/);
  assert.throws(() => normalizeBehavior({ pacing: { idleAfterMs: '60' } }), /「pacing\.idleAfterMs」必须是非负整数（毫秒）/);
  assert.equal(normalizeBehavior({ pacing: { probeAfterMs: 0 } }).pacing.probeAfterMs, 0);

  // 范围：{min,max}，两端都校验，且 min 不能大于 max。
  assert.throws(() => normalizeBehavior({ pacing: { replyDelayMs: 5 } }), /「pacing\.replyDelayMs」必须是范围/);
  assert.throws(() => normalizeBehavior({ pacing: { replyDelayMs: [0, 1] } }), /「pacing\.replyDelayMs」必须是范围/);
  assert.throws(
    () => normalizeBehavior({ pacing: { replyDelayMs: { min: 5, max: 1 } } }),
    /「pacing\.replyDelayMs」的 min 不能大于 max/,
  );
  assert.throws(
    () => normalizeBehavior({ pacing: { replyDelayMs: { min: 0 } } }),
    /「pacing\.replyDelayMs\.max」必须是非负整数（毫秒）/,
  );
  assert.deepEqual(normalizeBehavior({ pacing: { replyDelayMs: { min: 100, max: 200 } } }).pacing.replyDelayMs, { min: 100, max: 200 });

  // 字符串与枚举。
  assert.throws(() => normalizeBehavior({ delivery: { ack: 1 } }), /「delivery\.ack」必须是字符串/);
  assert.throws(() => normalizeBehavior({ delivery: { slang: 'everyone' } }), /「delivery\.slang」只能是 none \/ group \/ all/);
  assert.equal(normalizeBehavior({ delivery: { slang: 'all' } }).delivery.slang, 'all');

  // 计数与字节：非负整数，字节有上下限。
  assert.throws(() => normalizeBehavior({ sticker: { maxListCount: -1 } }), /「sticker\.maxListCount」必须是非负整数/);
  // 字节数越界按边界生效（过低会挡住正常表情，过高会撑爆网关单条上限）。
  assert.equal(normalizeBehavior({ sticker: { maxBytes: 1 } }).sticker.maxBytes, 256 * 1024);

  // prompt 是平台语感提示词：字符串，null 等于「没有」。
  assert.equal(normalizeBehavior({ prompt: '语感' }).prompt, '语感');
  assert.equal(normalizeBehavior({ prompt: null }).prompt, '');
  assert.throws(() => normalizeBehavior({ prompt: 1 }), /「prompt」必须是字符串/);
});

test('合并：逐字段覆盖、数组整体替换、null 回落到上一层', () => {
  const base = normalizeBehavior({
    delivery: { slang: 'group', merge: true },
    pacing: { replyDelayMs: { min: 10, max: 20 } },
  });

  // 只写一个字段，其余保持 base。
  const merged = mergeBehavior(base, { sticker: { injectList: true } });
  assert.equal(merged.sticker.injectList, true);
  assert.equal(merged.delivery.merge, true, 'base 的 true 不能被兜底冲掉');
  assert.equal(merged.delivery.slang, 'group');
  assert.equal(Object.isFrozen(merged), true);
  assert.equal(base.sticker.injectList, false, '合并不能就地改 base');

  // null 表示「取上一层」，不是「清空」。
  assert.equal(mergeBehavior(base, { delivery: { merge: null } }).delivery.merge, true);
  assert.deepEqual(mergeBehavior(base, { pacing: { replyDelayMs: null } }).pacing.replyDelayMs, { min: 10, max: 20 });
  // 整组覆盖按字段合并，不是整组替换。
  assert.deepEqual(
    mergeBehavior(base, { pacing: { replyDelayMs: { min: 0, max: 0 } } }).pacing,
    { replyDelayMs: { min: 0, max: 0 }, presenceWindowMs: { min: 0, max: 0 }, probeAfterMs: 0, idleAfterMs: 0, idleEveryMs: { min: 0, max: 0 } },
  );
  // prompt 同样可覆盖。
  assert.equal(mergeBehavior(base, { prompt: '覆盖后的语感' }).prompt, '覆盖后的语感');
  assert.equal(mergeBehavior(base, { prompt: null }).prompt, base.prompt);

  // 无覆盖就是 base 的规范化结果。
  assert.deepEqual(mergeBehavior(base, null), normalizeBehavior(base));
  assert.deepEqual(mergeBehavior(base, undefined), normalizeBehavior(base));

  // 覆盖层同样要过关：形状、未知字段、非法取值都在这里拦。
  assert.throws(() => mergeBehavior(base, 'x'), /行为覆盖必须是对象/);
  assert.throws(() => mergeBehavior(base, []), /行为覆盖必须是对象/);
  assert.throws(() => mergeBehavior(base, { wake: [] }), /行为覆盖 不支持字段「wake」/);
  assert.throws(() => mergeBehavior(base, { pacing: { nope: 1 } }), /行为覆盖 不支持字段「pacing\.nope」/);
  assert.throws(() => mergeBehavior(base, { delivery: { merge: 'yes' } }), /「delivery\.merge」必须是 true 或 false/);
});

test('控制台声明：四组标题 + 扁平字段，区间拆成 _min/_max', () => {
  const { groups, fields } = behaviorFieldSpecs();
  assert.deepEqual(groups.map((item) => item.id), ['pacing', 'delivery', 'sticker', 'deferred']);
  for (const group of groups) {
    assert.equal(typeof group.title, 'string');
    assert.equal(typeof group.hint, 'string');
    // 每个分组都有一个分节标题，顺序跟 groups 一致。
    assert.equal(fields.some((field) => field.type === 'section' && field.label === group.title), true);
  }

  const byName = new Map(fields.filter((field) => field.name).map((field) => [field.name, field]));
  // 区间字段一拆二，名字就是扁平值的键；声明里没有路径，页面不解析路径。
  for (const name of ['replyDelayMs_min', 'replyDelayMs_max', 'idleEveryMs_min', 'presenceWindowMs_max']) {
    assert.equal(byName.has(name), true, `缺少字段 ${name}`);
    assert.equal('path' in byName.get(name), false, `${name} 不该带 path`);
  }
  // 延后回话的开关与 sticker.enabled 重名，扁平值用带组名的别名，两者都能取到。
  assert.equal(byName.get('deferredEnabled').type, 'switch');
  assert.equal(byName.get('enabled').type, 'switch');
  // 类型映射：开关 / 文本 / 多行 / 下拉 / 数字。
  assert.equal(byName.get('merge').type, 'switch');
  assert.equal(byName.get('slang').type, 'select');
  assert.deepEqual(byName.get('slang').options.map((option) => option.value), ['none', 'group', 'all']);
  assert.equal(byName.get('probeAfterMs').step, 100);
  // 每个字段都有可读标签，不暴露字段名。
  for (const field of fields) assert.equal(typeof field.label, 'string');
});

test('扁平值往返：行为 → 扁平 → 增量 → 合并回原样', () => {
  const flat = behaviorToFlat(DEFAULT_BEHAVIOR);
  // 字段名清单与扁平键是同一套，不多不少。
  assert.deepEqual(Object.keys(flat).sort(), behaviorFieldNames().sort());
  assert.deepEqual(applyBehaviorPatch(DEFAULT_BEHAVIOR, behaviorPatchFromFlat(flat)), DEFAULT_BEHAVIOR);

  // 增量只带提交的字段：区间按半边合并，另一半保持盘上的值。
  const base = {
    ...DEFAULT_BEHAVIOR,
    pacing: {
      ...DEFAULT_BEHAVIOR.pacing,
      replyDelayMs: { min: 1200, max: 3000 },
      idleEveryMs: { min: 1000, max: 2000 },
    },
  };
  const half = applyBehaviorPatch(base, behaviorPatchFromFlat({ replyDelayMs_min: 500 }));
  assert.deepEqual(half.pacing.replyDelayMs, { min: 500, max: 3000 });
  // 没提交的字段一律保持原样，不会被默认值补掉。
  assert.deepEqual(half.pacing.idleEveryMs, { min: 1000, max: 2000 });

  // 非法输入在增量这一步就拦下，不进 normalize。
  assert.throws(() => behaviorPatchFromFlat({ nope: 1 }), /不支持的行为字段「nope」/);
  assert.throws(() => behaviorPatchFromFlat({ merge: 'yes' }), /「delivery\.merge」必须是 true 或 false/);
  assert.throws(() => behaviorPatchFromFlat({ slang: 'everyone' }), /「delivery\.slang」只能是 none \/ group \/ all/);
  assert.throws(() => behaviorPatchFromFlat({ replyDelayMs_min: -1 }), /「pacing\.replyDelayMs\.min」必须是非负整数（毫秒）/);
  // 空增量合法（调用方据此判断「没有改动」），不产生任何字段。
  assert.deepEqual(behaviorPatchFromFlat({}), {});
});

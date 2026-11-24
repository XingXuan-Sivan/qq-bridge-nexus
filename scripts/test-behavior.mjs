// 行为配置：七组字段的校验、合并、控制台声明与扁平表单往返。
//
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

test('内核兜底：七组齐全、只回直接指向、深冻结', () => {
  assert.deepEqual([...BEHAVIOR_GROUPS], ['wake', 'pacing', 'suppress', 'delivery', 'sticker', 'send', 'deferred']);
  assert.equal(DEFAULT_BEHAVIOR.wake.private, true);
  assert.equal(DEFAULT_BEHAVIOR.wake.at, true);
  assert.equal(DEFAULT_BEHAVIOR.wake.quote, true);
  // 群里的闲话、冷场主动开口、随手冒泡，兜底一律关。
  assert.equal(DEFAULT_BEHAVIOR.wake.backlog, false);
  assert.equal(DEFAULT_BEHAVIOR.wake.idle, false);
  assert.equal(DEFAULT_BEHAVIOR.wake.probability, 0);
  assert.equal(DEFAULT_BEHAVIOR.suppress.idleSkipProbability, 1);
  assert.equal(DEFAULT_BEHAVIOR.delivery.forwardFinal, false);
  assert.equal(DEFAULT_BEHAVIOR[BEHAVIOR_PROMPT_KEY], '');

  // 深冻结：嵌套对象与数组都不能被就地表改。
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR), true);
  for (const group of BEHAVIOR_GROUPS) assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR[group]), true);
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR.wake.keyword), true);
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR.pacing.replyDelayMs), true);
  assert.throws(() => { DEFAULT_BEHAVIOR.wake.at = false; }, TypeError);
  assert.throws(() => { DEFAULT_BEHAVIOR.wake.keyword.push('x'); }, TypeError);
  assert.throws(() => { DEFAULT_BEHAVIOR.pacing.replyDelayMs.min = 1; }, TypeError);
});

test('规范化：缺省补全、未知字段报错、整体形状完整', () => {
  // 完全缺省直接拿内核兜底（同一份引用，不是拷贝）。
  assert.equal(normalizeBehavior(undefined), DEFAULT_BEHAVIOR);
  assert.equal(normalizeBehavior(null), DEFAULT_BEHAVIOR);

  const one = normalizeBehavior({ wake: { at: false } });
  assert.equal(one.wake.at, false);
  assert.equal(one.wake.private, true, '没写的字段取兜底');
  assert.equal(one.pacing.probeAfterMs, 0);
  assert.equal(Object.isFrozen(one), true);
  assert.equal(Object.isFrozen(one.wake), true);

  assert.throws(() => normalizeBehavior('x'), /行为配置 必须是对象/);
  assert.throws(() => normalizeBehavior([]), /行为配置 必须是对象/);
  // 组名写错、字段名写错都要指名道姓，方便定位是哪一层配置文件。
  assert.throws(() => normalizeBehavior({ foo: {} }), /行为配置 不支持字段「foo」/);
  assert.throws(() => normalizeBehavior({ wake: { nope: true } }), /行为配置 不支持字段「wake\.nope」/);
  assert.throws(
    () => normalizeBehavior({ wake: { nope: true } }, { source: 'platform.yml 的 behavior 段' }),
    /platform\.yml 的 behavior 段 不支持字段「wake\.nope」/,
  );
  // 组值不是对象（写成 null / 数组 / 标量）同样是「不支持字段」。
  assert.throws(() => normalizeBehavior({ wake: null }), /不支持字段「wake」/);
  assert.throws(() => normalizeBehavior({ wake: [] }), /不支持字段「wake」/);
  assert.throws(() => normalizeBehavior({ wake: true }), /不支持字段「wake」/);
});

test('字段校验：布尔、概率、毫秒、范围、字符串、数组各自报清楚', () => {
  // wake.private / at / quote … 只接受 true|false。
  assert.throws(() => normalizeBehavior({ wake: { at: 'yes' } }), /「wake\.at」必须是 true 或 false/);
  assert.throws(() => normalizeBehavior({ delivery: { merge: 1 } }), /「delivery\.merge」必须是 true 或 false/);

  // 概率：0~1 的有限数。
  assert.throws(() => normalizeBehavior({ wake: { probability: 1.5 } }), /「wake\.probability」必须是 0~1 的数/);
  assert.throws(() => normalizeBehavior({ wake: { probability: -0.1 } }), /「wake\.probability」必须是 0~1 的数/);
  assert.throws(() => normalizeBehavior({ suppress: { skipProbability: '0.5' } }), /「suppress\.skipProbability」必须是 0~1 的数/);
  assert.equal(normalizeBehavior({ wake: { probability: 1 } }).wake.probability, 1);

  // 毫秒：非负整数。
  assert.throws(() => normalizeBehavior({ pacing: { probeAfterMs: -1 } }), /「pacing\.probeAfterMs」必须是非负整数（毫秒）/);
  assert.throws(() => normalizeBehavior({ pacing: { probeAfterMs: 1.5 } }), /「pacing\.probeAfterMs」必须是非负整数（毫秒）/);
  assert.throws(() => normalizeBehavior({ suppress: { cooldownMs: '60' } }), /「suppress\.cooldownMs」必须是非负整数（毫秒）/);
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

  // 数组：必须是数组、不能有空值、逐项 trim；idArray 统一转字符串。
  assert.throws(() => normalizeBehavior({ wake: { keyword: 'wake' } }), /「wake\.keyword」必须是数组/);
  assert.throws(() => normalizeBehavior({ wake: { keyword: ['ok', '  '] } }), /「wake\.keyword」里不能有空值/);
  assert.deepEqual(normalizeBehavior({ wake: { keyword: [' a ', 'b'] } }).wake.keyword, ['a', 'b']);
  assert.deepEqual(normalizeBehavior({ wake: { speakerIds: [123, '456'] } }).wake.speakerIds, ['123', '456']);

  // prompt 是平台语感提示词：字符串，null 等于「没有」。
  assert.equal(normalizeBehavior({ prompt: '语感' }).prompt, '语感');
  assert.equal(normalizeBehavior({ prompt: null }).prompt, '');
  assert.throws(() => normalizeBehavior({ prompt: 1 }), /「prompt」必须是字符串/);
});

test('合并：逐字段覆盖、数组整体替换、null 回落到上一层', () => {
  const base = normalizeBehavior({
    wake: { keyword: ['a', 'b'], at: false },
    pacing: { replyDelayMs: { min: 10, max: 20 } },
  });

  // 只写一个字段，其余保持 base。
  const merged = mergeBehavior(base, { wake: { anyMessage: true } });
  assert.equal(merged.wake.anyMessage, true);
  assert.equal(merged.wake.at, false, 'base 的 false 不能被兜底 true 冲掉');
  assert.deepEqual(merged.wake.keyword, ['a', 'b']);
  assert.equal(Object.isFrozen(merged), true);
  assert.equal(base.wake.anyMessage, false, '合并不能就地改 base');

  // 数组整体替换，不做并集。
  assert.deepEqual(mergeBehavior(base, { wake: { keyword: ['c'] } }).wake.keyword, ['c']);
  // null 表示「取上一层」，不是「清空」。
  assert.equal(mergeBehavior(base, { wake: { at: null } }).wake.at, false);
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
  assert.throws(() => mergeBehavior(base, { wake: [] }), /「wake」必须是对象/);
  assert.throws(() => mergeBehavior(base, { wake: { nope: 1 } }), /行为覆盖 不支持字段「wake\.nope」/);
  assert.throws(() => mergeBehavior(base, { wake: { at: 'yes' } }), /「wake\.at」必须是 true 或 false/);
});

test('控制台声明：七组标题 + 扁平字段，区间拆成 _min/_max', () => {
  const { groups, fields } = behaviorFieldSpecs();
  assert.deepEqual(groups.map((item) => item.id), ['wake', 'pacing', 'suppress', 'delivery', 'sticker', 'send', 'deferred']);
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
  assert.equal(byName.get('at').type, 'switch');
  assert.equal(byName.get('keyword').type, 'textarea');
  assert.equal(byName.get('speakerIds').type, 'textarea');
  assert.equal(byName.get('slang').type, 'select');
  assert.equal(byName.get('probability').type, 'number');
  assert.deepEqual(byName.get('slang').options.map((option) => option.value), ['none', 'group', 'all']);
  // 数值字段带上下限与步长，控制台不再自己猜。
  assert.deepEqual(
    { min: byName.get('probability').min, max: byName.get('probability').max, step: byName.get('probability').step },
    { min: 0, max: 1, step: 0.05 },
  );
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
    pacing: { ...DEFAULT_BEHAVIOR.pacing, replyDelayMs: { min: 1200, max: 3000 } },
    wake: { ...DEFAULT_BEHAVIOR.wake, poke: true },
  };
  const half = applyBehaviorPatch(base, behaviorPatchFromFlat({ replyDelayMs_min: 500 }));
  assert.deepEqual(half.pacing.replyDelayMs, { min: 500, max: 3000 });
  // 没提交的字段一律保持原样，不会被默认值补掉。
  assert.equal(half.wake.poke, true);
  assert.equal(half.wake.probability, base.wake.probability);

  // 非法输入在增量这一步就拦下，不进 normalize。
  assert.throws(() => behaviorPatchFromFlat({ nope: 1 }), /不支持的行为字段「nope」/);
  assert.throws(() => behaviorPatchFromFlat({ at: 'yes' }), /「wake\.at」必须是 true 或 false/);
  assert.throws(() => behaviorPatchFromFlat({ slang: 'everyone' }), /「delivery\.slang」只能是 none \/ group \/ all/);
  assert.throws(() => behaviorPatchFromFlat({ probability: 2 }), /「wake\.probability」必须是 0~1 的数/);
  assert.throws(() => behaviorPatchFromFlat({ replyDelayMs_min: -1 }), /「pacing\.replyDelayMs\.min」必须是非负整数（毫秒）/);
  // 空增量合法（调用方据此判断「没有改动」），不产生任何字段。
  assert.deepEqual(behaviorPatchFromFlat({}), {});
});

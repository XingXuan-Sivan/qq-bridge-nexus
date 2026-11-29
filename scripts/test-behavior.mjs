// 行为配置：两组字段的校验、合并、控制台声明与扁平表单往返。
//
// 「听什么消息」属于平台调度配置（scheduling.trigger.events），「回复前等多久 / 冷却 / 冷场」
// 也归调度段（scheduling.pacing / scheduling.spin），「延后回话」归 scheduling.turn.deferred。
// 行为层只表达「怎么回、怎么发、表情怎么用」——它没有时间参数，也没有预设：解析永远成功，缺什么往下取。
// 所以测试的重点是「写错要报清楚」和「合并不能丢字段」，而不是「档案存在与否」。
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
  normalizeBehaviorFields,
  normalizeBehaviorOverride,
} from '../src/session/behavior.mjs';

test('内核兜底：两组齐全、深冻结、不含触发面与时间节拍', () => {
  assert.deepEqual([...BEHAVIOR_GROUPS], ['delivery', 'sticker']);
  assert.equal('wake' in DEFAULT_BEHAVIOR, false, '触发面已归调度配置');
  assert.equal('pacing' in DEFAULT_BEHAVIOR, false, '时间与节拍已归调度段');
  assert.equal('deferred' in DEFAULT_BEHAVIOR, false, '延后回话的时长边界归调度段 turn.deferred');
  assert.equal('merge' in DEFAULT_BEHAVIOR.delivery, false, '合批改为调度段的 trigger.events.backlog');
  assert.equal(DEFAULT_BEHAVIOR.delivery.slang, 'none');
  assert.deepEqual(Object.keys(DEFAULT_BEHAVIOR.sticker).sort(), ['collectNudgeChance', 'enabled', 'nudgeChance', 'sampleEveryWakes', 'samplePerTurn']);
  assert.equal(DEFAULT_BEHAVIOR.sticker.collectNudgeChance, 0.3);
  assert.equal(DEFAULT_BEHAVIOR.sticker.nudgeChance, 0.2);
  assert.equal(DEFAULT_BEHAVIOR.sticker.samplePerTurn, 8);
  assert.equal(DEFAULT_BEHAVIOR.sticker.sampleEveryWakes, 4);
  assert.equal(DEFAULT_BEHAVIOR[BEHAVIOR_PROMPT_KEY], '');

  // 深冻结：嵌套对象与数组都不能被就地改。
  assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR), true);
  for (const group of BEHAVIOR_GROUPS) assert.equal(Object.isFrozen(DEFAULT_BEHAVIOR[group]), true);
  assert.throws(() => { DEFAULT_BEHAVIOR.delivery.slang = 'all'; }, TypeError);
  assert.throws(() => { DEFAULT_BEHAVIOR.sticker.nudgeChance = 1; }, TypeError);
});

test('规范化：缺省补全、未知字段报错、整体形状完整', () => {
  // 完全缺省直接拿内核兜底（同一份引用，不是拷贝）。
  assert.equal(normalizeBehavior(undefined), DEFAULT_BEHAVIOR);
  assert.equal(normalizeBehavior(null), DEFAULT_BEHAVIOR);

  const one = normalizeBehavior({ delivery: { commands: false } });
  assert.equal(one.delivery.commands, false);
  assert.equal(one.delivery.slang, 'none', '没写的字段取兜底');
  assert.equal('deferred' in one, false, '延后回话的开关与时长归调度段');
  assert.equal(one.sticker.nudgeChance, 0.2);
  assert.equal(Object.isFrozen(one), true);
  assert.equal(Object.isFrozen(one.delivery), true);

  assert.throws(() => normalizeBehavior('x'), /行为配置 必须是对象/);
  assert.throws(() => normalizeBehavior([]), /行为配置 必须是对象/);
  // 组名写错、字段名写错都要指名道姓，方便定位是哪一层配置文件。
  assert.throws(() => normalizeBehavior({ foo: {} }), /行为配置 不支持字段「foo」/);
  // 触发面与时间节拍都已经搬走：写进来就是未知字段，不能再假装理解。
  assert.throws(() => normalizeBehavior({ wake: { anyMessage: true } }), /行为配置 不支持字段「wake」/);
  assert.throws(() => normalizeBehavior({ pacing: { replyDelayMs: { min: 1, max: 2 } } }), /行为配置 不支持字段「pacing」/);
  assert.throws(() => normalizeBehavior({ delivery: { merge: true } }), /行为配置 不支持字段「delivery\.merge」/);
  assert.throws(() => normalizeBehavior({ delivery: { nope: 1 } }), /行为配置 不支持字段「delivery\.nope」/);
  assert.throws(
    () => normalizeBehavior({ delivery: { nope: 1 } }, { source: 'platform.yml 的 behavior 段' }),
    /platform\.yml 的 behavior 段 不支持字段「delivery\.nope」/,
  );
  // 组值不是对象（写成 null / 数组 / 标量）同样是「不支持字段」。
  assert.throws(() => normalizeBehavior({ delivery: null }), /不支持字段「delivery」/);
  assert.throws(() => normalizeBehavior({ delivery: [] }), /不支持字段「delivery」/);
  assert.throws(() => normalizeBehavior({ delivery: true }), /不支持字段「delivery」/);
});

test('字段校验：布尔、毫秒、计数、字节、字符串、枚举各自报清楚', () => {
  // 布尔只接受 true|false。
  assert.throws(() => normalizeBehavior({ delivery: { commands: 1 } }), /「delivery\.commands」必须是 true 或 false/);
  assert.throws(() => normalizeBehavior({ sticker: { enabled: 'yes' } }), /「sticker\.enabled」必须是 true 或 false/);

  // 毫秒类字段已经全部搬去调度段：行为层不该再有「非负整数（毫秒）」这条规则。
  assert.throws(() => normalizeBehavior({ deferred: { minQuietMs: -1 } }), /行为配置 不支持字段「deferred」/);
  assert.throws(() => normalizeBehavior({ deferred: { enabled: true } }), /行为配置 不支持字段「deferred」/);

  // 字符串与枚举。
  assert.throws(() => normalizeBehavior({ delivery: { ack: 1 } }), /「delivery\.ack」必须是字符串/);
  assert.throws(() => normalizeBehavior({ delivery: { slang: 'everyone' } }), /「delivery\.slang」只能是 none \/ group \/ all/);
  assert.equal(normalizeBehavior({ delivery: { slang: 'all' } }).delivery.slang, 'all');

  // 计数与百分比：非负整数；百分比越界当场报错（不是静默夹取）。
  assert.throws(() => normalizeBehavior({ sticker: { samplePerTurn: -1 } }), /「sticker\.samplePerTurn」必须是非负整数/);
  assert.throws(() => normalizeBehavior({ sticker: { nudgeChance: 1.5 } }), /「sticker\.nudgeChance」必须是 0~1 的数/);
  assert.throws(() => normalizeBehavior({ sticker: { nudgeChance: '0.5' } }), /「sticker\.nudgeChance」必须是 0~1 的数/);
  assert.equal(normalizeBehavior({ sticker: { nudgeChance: 0 } }).sticker.nudgeChance, 0);
  assert.equal(normalizeBehavior({ sticker: { nudgeChance: 1 } }).sticker.nudgeChance, 1);

  // prompt 是平台语感提示词：字符串，null 等于「没有」。
  assert.equal(normalizeBehavior({ prompt: '语感' }).prompt, '语感');
  assert.equal(normalizeBehavior({ prompt: null }).prompt, '');
  assert.throws(() => normalizeBehavior({ prompt: 1 }), /「prompt」必须是字符串/);
});

test('合并：逐字段覆盖、数组整体替换、null 回落到上一层', () => {
  const base = normalizeBehavior({
    delivery: { slang: 'group', commands: false },
    sticker: { nudgeChance: 0.25 },
  });

  // 只写一个字段，其余保持 base。
  const merged = mergeBehavior(base, { sticker: { nudgeChance: 0.75 } });
  assert.equal(merged.sticker.nudgeChance, 0.75);
  assert.equal(merged.delivery.commands, false, 'base 的 false 不能被兜底冲掉');
  assert.equal(merged.delivery.slang, 'group');
  assert.equal(Object.isFrozen(merged), true);
  assert.equal(base.sticker.nudgeChance, 0.25, '合并不能就地改 base');

  // null 表示「取上一层」，不是「清空」。
  assert.equal(mergeBehavior(base, { delivery: { commands: null } }).delivery.commands, false);
  assert.equal(mergeBehavior(base, { delivery: { slang: null } }).delivery.slang, 'group');
  // 整组覆盖按字段合并，不是整组替换。
  assert.deepEqual(mergeBehavior(base, { delivery: { slang: 'all' } }).delivery, { ack: '', commands: false, slang: 'all' });
  // prompt 同样可覆盖。
  assert.equal(mergeBehavior(base, { prompt: '覆盖后的语感' }).prompt, '覆盖后的语感');
  assert.equal(mergeBehavior(base, { prompt: null }).prompt, base.prompt);

  // 无覆盖就是 base 的规范化结果。
  assert.deepEqual(mergeBehavior(base, null), normalizeBehavior(base));
  assert.deepEqual(mergeBehavior(base, undefined), normalizeBehavior(base));

  // 覆盖层同样要过关：形状、未知字段、已删字段、非法取值都在这里拦。
  assert.throws(() => mergeBehavior(base, 'x'), /行为覆盖必须是对象/);
  assert.throws(() => mergeBehavior(base, []), /行为覆盖必须是对象/);
  assert.throws(() => mergeBehavior(base, { wake: [] }), /行为覆盖 不支持字段「wake」/);
  assert.throws(() => mergeBehavior(base, { pacing: { cooldownMs: 1 } }), /行为覆盖 不支持字段「pacing」/);
  assert.throws(() => mergeBehavior(base, { delivery: { merge: true } }), /行为覆盖 不支持字段「delivery\.merge」/);
  assert.throws(() => mergeBehavior(base, { delivery: { commands: 'yes' } }), /「delivery\.commands」必须是 true 或 false/);
});

test('控制台声明：两组标题 + 扁平字段，不再有 _min/_max 拆半', () => {
  const { groups, fields } = behaviorFieldSpecs();
  assert.deepEqual(groups.map((item) => item.id), ['delivery', 'sticker']);
  for (const group of groups) {
    assert.equal(typeof group.title, 'string');
    assert.equal(typeof group.hint, 'string');
    // 每个分组都有一个分节标题，顺序跟 groups 一致。
    assert.equal(fields.some((field) => field.type === 'section' && field.label === group.title), true);
  }

  const byName = new Map(fields.filter((field) => field.name).map((field) => [field.name, field]));
  const names = [...byName.keys()];
  assert.equal(names.some((name) => /_(min|max)$/.test(name)), false, '时间区间已离开行为层，没有拆半字段');
  assert.deepEqual(names.sort(), behaviorFieldNames().sort());
  // 声明里没有路径，页面不解析路径。
  for (const field of fields.filter((item) => item.name)) assert.equal('path' in field, false);

  // sticker.enabled 与 delivery 里的字段不重名；延后回话已整组搬走，扁平值里没有它。
  assert.equal(byName.get('deferredEnabled'), undefined);
  assert.equal(byName.get('enabled').type, 'switch');
  // 类型映射：开关 / 文本 / 多行 / 下拉 / 数字。
  assert.equal(byName.get('commands').type, 'switch');
  assert.equal(byName.get('slang').type, 'select');
  assert.deepEqual(byName.get('slang').options.map((option) => option.value), ['none', 'group', 'all']);
  assert.equal(byName.get('samplePerTurn').step, 1);
  assert.equal(byName.get('sampleEveryWakes').step, 1);
  assert.equal(byName.get('nudgeChance').min, 0);
  assert.equal(byName.get('nudgeChance').max, 1);
  assert.equal(byName.get('nudgeChance').step, 0.05);
  // 每个字段都有可读标签，不暴露字段名。
  for (const field of fields) assert.equal(typeof field.label, 'string');
});

test('扁平值往返：行为 → 扁平 → 增量 → 合并回原样', () => {
  const flat = behaviorToFlat(DEFAULT_BEHAVIOR);
  // 字段名清单与扁平键是同一套，不多不少。
  assert.deepEqual(Object.keys(flat).sort(), behaviorFieldNames().sort());
  assert.deepEqual(applyBehaviorPatch(DEFAULT_BEHAVIOR, behaviorPatchFromFlat(flat)), DEFAULT_BEHAVIOR);

  // 增量只带提交的字段：没提交的保持盘上的值，不会被默认值补掉。
  const base = {
    ...DEFAULT_BEHAVIOR,
    sticker: { ...DEFAULT_BEHAVIOR.sticker, samplePerTurn: 4 },
  };
  const bump = applyBehaviorPatch(base, behaviorPatchFromFlat({ samplePerTurn: 12 }));
  assert.equal(bump.sticker.samplePerTurn, 12);
  assert.equal(bump.sticker.nudgeChance, DEFAULT_BEHAVIOR.sticker.nudgeChance);

  // 非法输入在增量这一步就拦下，不进 normalize。
  assert.throws(() => behaviorPatchFromFlat({ nope: 1 }), /不支持的行为字段「nope」/);
  // 已删键走的是「未知字段」，不会静默忽略：表单里残留旧名字会当场报错。
  assert.throws(() => behaviorPatchFromFlat({ merge: 'yes' }), /不支持的行为字段「merge」/);
  assert.throws(() => behaviorPatchFromFlat({ probeAfterMs: 1 }), /不支持的行为字段「probeAfterMs」/);
  assert.throws(() => behaviorPatchFromFlat({ replyDelayMs_min: -1 }), /不支持的行为字段「replyDelayMs_min」/);
  assert.throws(() => behaviorPatchFromFlat({ slang: 'everyone' }), /「delivery\.slang」只能是 none \/ group \/ all/);
  assert.throws(() => behaviorPatchFromFlat({ samplePerTurn: -1 }), /「sticker\.samplePerTurn」必须是非负整数/);
  assert.throws(() => behaviorPatchFromFlat({ nudgeChance: 2 }), /「sticker\.nudgeChance」必须是 0~1 的数/);
  // 空增量合法（调用方据此判断「没有改动」），不产生任何字段。
  assert.deepEqual(behaviorPatchFromFlat({}), {});
});

test('平台自定义字段：声明、存储、表单与门控都按声明走', () => {
  const fields = normalizeBehaviorFields([
    { name: 'replyStyle', group: 'delivery', label: '回复风格', type: 'enum', values: ['简洁', '详细'], default: '简洁' },
    { name: 'voiceTag', group: 'delivery', type: 'string', default: '' },
    { name: 'hotwords', group: 'delivery', type: 'stringArray', default: [] },
    { name: 'whisper', group: 'sticker', type: 'probability', default: 0.2, requires: { capability: 'voice' } },
  ]);
  assert.equal(fields.length, 4);
  assert.equal(Object.isFrozen(fields), true);
  assert.deepEqual(fields[0].values, ['简洁', '详细']);
  assert.deepEqual({ ...fields[3].requires }, { capability: 'voice' });

  // 声明写错在启动/读档案时就报清楚，不留到模型读到怪值。
  assert.throws(() => normalizeBehaviorFields([{ name: 'Bad-Name', type: 'string' }]), /name 必须是小写字母开头/);
  assert.throws(() => normalizeBehaviorFields([{ name: 'ok', type: 'string' }]), /group 只能是/);
  assert.throws(() => normalizeBehaviorFields([{ name: 'ok', group: 'delivery', type: 'range' }]), /type 只能是/);
  assert.throws(() => normalizeBehaviorFields([{ name: 'ok', group: 'delivery', type: 'enum' }]), /type: enum 时必须给 values/);
  assert.throws(() => normalizeBehaviorFields([{ name: 'dup', group: 'delivery', type: 'string' }, { name: 'dup', group: 'delivery', type: 'string' }]), /字段名重复/);

  // 存储：`behavior.platform.<name>`，缺的按声明 default 补。
  const behavior = normalizeBehavior({ platform: { replyStyle: '详细', hotwords: ['甲', '乙'] }, sticker: { enabled: true } }, { fields });
  assert.deepEqual({ ...behavior.platform }, { replyStyle: '详细', voiceTag: '', hotwords: ['甲', '乙'], whisper: 0.2 });
  assert.throws(() => normalizeBehavior({ platform: { nope: 1 } }, { fields }), /不支持字段「platform\.nope」/);
  assert.throws(() => normalizeBehavior({ platform: { replyStyle: '随便' } }, { fields }), /「platform\.replyStyle」只能是 简洁 \/ 详细/);
  assert.throws(() => normalizeBehavior({ platform: { hotwords: '不是数组' } }, { fields }), /「platform\.hotwords」必须是数组/);
  // 没有声明的平台档案仍能读：platform 段只做「标量或字符串列表」的通用校验。
  assert.deepEqual({ ...normalizeBehavior({ platform: { anything: 1 } }).platform }, { anything: 1 });

  // 覆盖只带写了的键，且要过声明校验。
  const override = normalizeBehaviorOverride({ platform: { voiceTag: '轻声' } }, { fields });
  assert.deepEqual({ ...override.platform }, { voiceTag: '轻声' });
  assert.deepEqual({ ...mergeBehavior(behavior, override, { fields }).platform }.voiceTag, '轻声');
  assert.throws(() => normalizeBehaviorOverride({ platform: { nope: 1 } }, { fields }), /不支持字段「platform\.nope」/);

  // 表单：自定义字段统一带 `platform.` 前缀，和内置字段同一层。
  const flat = behaviorToFlat(behavior, { fields });
  assert.equal(flat['platform.replyStyle'], '详细');
  assert.deepEqual(flat['platform.hotwords'], ['甲', '乙']);
  assert.deepEqual(behaviorPatchFromFlat({ 'platform.voiceTag': '轻声' }, { fields }), { platform: { voiceTag: '轻声' } });
  assert.throws(() => behaviorPatchFromFlat({ 'platform.nope': 1 }, { fields }), /不支持的行为字段「platform\.nope」/);

  const spec = behaviorFieldSpecs({ fields });
  const names = spec.fields.filter((item) => item.type !== 'section').map((item) => item.name);
  assert.ok(names.includes('platform.replyStyle'), '自定义字段进表单');
  assert.equal(spec.fields.find((item) => item.name === 'platform.replyStyle').type, 'select');
  assert.equal(spec.fields.find((item) => item.name === 'platform.hotwords').type, 'textarea');
  // 自定义字段落在它声明的那张卡里，不另开分类。
  const sections = spec.fields.map((item, index) => (item.type === 'section' ? { index, label: item.label } : null)).filter(Boolean);
  assert.deepEqual(sections.map((item) => item.label), ['发出去的方式', '表情包']);
  const styleIndex = spec.fields.findIndex((item) => item.name === 'platform.replyStyle');
  assert.ok(styleIndex > sections[0].index && styleIndex < sections[1].index, '回复风格落在「发出去的方式」卡里');
  const whisperIndex = spec.fields.findIndex((item) => item.name === 'platform.whisper');
  assert.ok(whisperIndex > sections[1].index, '表情概率落在「表情包」卡里');

  // 门控：能力缺失时内置表情组整组收起；自定义字段按 requires 单独收。
  const gated = behaviorFieldSpecs({ fields, gates: { capabilities: ['quote'] } });
  const gatedNames = gated.fields.filter((item) => item.type !== 'section').map((item) => item.name);
  assert.equal(gatedNames.includes('enabled'), false, '没有 sticker 能力就不显示表情组');
  assert.equal(gatedNames.includes('platform.whisper'), false, 'requires 不满足的自定义字段不出现');
  assert.ok(gatedNames.includes('platform.replyStyle'), '没有 requires 的自定义字段照常出现');
  // 老档案（能力清单为空）一律放行。
  const legacy = behaviorFieldSpecs({ fields, gates: { capabilities: [] } });
  assert.ok(legacy.fields.some((item) => item.name === 'enabled'));
  assert.ok(legacy.fields.some((item) => item.name === 'platform.whisper'));
});

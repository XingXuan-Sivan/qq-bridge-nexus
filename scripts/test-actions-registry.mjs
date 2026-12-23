// 动作注册表：组顺序、能力位状态、提示词三档投影与工具投影都从同一份声明派生。
import assert from 'node:assert/strict';
import '../src/user-side/adapters/qq/actions.mjs';
import { registerGroup, resolve, reportDeclaredIssues, withPresencePolicy } from '../src/actions/registry.mjs';
import { promptProjection, toolSpecs } from '../src/actions/project.mjs';
import { readPlatformActions } from '../src/platforms/index.mjs';
import { PLATFORMS_ROOT } from '../src/profiles/paths.mjs';

const QQ = () => resolve({ platform: 'qq', cfg: {} });

{
  const fields = (flags, presence) => {
    const declared = withPresencePolicy({ flags: new Set(flags), defaultOff: new Set(), supports: [], reactions: [] }, presence);
    const specs = toolSpecs(resolve({ platform: 'qq', declared }));
    return key => specs.find(s => s.name === key).ops[0].params;
  };
  const basic = fields(['say', 'inbox']);
  assert.ok(!basic('say').finish && !basic('inbox_snapshot').waitMs);
  const enabled = fields(['say', 'inbox', 'turnFinish'], { requestMs: 30000, shortWaitMs: 1500 });
  assert.ok(enabled('say').finish && enabled('say').presence && enabled('inbox_snapshot').waitMs);
  assert.ok(enabled('turn_finish').presence);
  const disabled = fields(['say', 'inbox', 'turnFinish'], { requestMs: 30000, shortWaitMs: 0 });
  assert.ok(disabled('say').presence && !disabled('inbox_snapshot').waitMs);
}

const NAMES = 'inbox_snapshot / media / say / turn_finish / admin / poke / sticker';
const GROUPS = [
  'inbox_snapshot：读 since 之后的入站事件与已读水位',
  'media：取回、处理或生成媒体。遇到分享页，自行获取目标文件后用 process 处理工作区 path 或文件直链 url',
  'say：发文本/媒体/引用/@，返回发送句柄',
  'turn_finish：交代去向（说了/不说/稍后说）',
  'admin：读当前规则正文',
  'poke：戳一下、提醒、回应别人的拍一拍。',
  'sticker：表情包：看收藏、看图像、收藏、加备注、发出去。',
];
const FULL = [
  'inbox_snapshot：读 since 之后的入站事件与已读水位',
  'media：取回、处理或生成媒体。遇到分享页，自行获取目标文件后用 process 处理工作区 path 或文件直链 url · catalog / generate / process / inspect / open / read / save',
  'say：发文本/媒体/引用/@，返回发送句柄 · send / status / retry',
  'turn_finish：交代去向（说了/不说/稍后说）',
  'admin：读当前规则正文 · get_prompt / report_feedback / get_self_image / cross_group_query / schedule_create / schedule_list / schedule_update / schedule_delete',
  'poke：戳一下、提醒、回应别人的拍一拍。',
  'sticker：表情包：看收藏、看图像、收藏、加备注、发出去。 · list_stickers / get_sticker_image / collect_sticker / sticker_note / send_sticker',
];

// 探针平台：不声明任何能力位，用来验证 unsupported 状态。
registerGroup('probe', {
  key: 'probe',
  label: '探针',
  summary: '只有未声明能力位的组。',
  order: 300,
  ops: [{
    op: 'probe_op',
    label: '探针动作',
    summary: '探针动作',
    requires: ['ghostFlag'],
    params: {},
    call: async () => ({ content: [] }),
  }],
});

let failures = 0;
let tests = 0;
function test(name, run) {
  tests++;
  try {
    run();
    console.log(`PASS ${name}`);
  } catch (error) {
    failures++;
    console.error(`FAIL ${name}: ${error.stack ?? error}`);
  }
}

test('qq 解析出 8 组，核心 6 组共 28 个 op，反应面为 poke/sticker', () => {
  const resolved = QQ();
  assert.equal(resolved.groups.length, 8, `组数应为 8，实际 ${resolved.groups.length}`);
  const core = resolved.groups.filter((group) => group.source === 'core');
  const platform = resolved.groups.filter((group) => group.source === 'platform');
  assert.equal(core.length, 6, '核心组应为 6 个');
  assert.equal(platform.length, 2, '平台组应为 2 个');
  assert.deepEqual(
    core.map((group) => [group.key, group.ops.length]),
    [
      ['inbox_snapshot', 1], ['media', 8], ['say', 6], ['turn_finish', 1], ['presence', 2], ['admin', 10],
    ],
    '核心组 op 数不符合声明',
  );
  const total = core.reduce((sum, group) => sum + group.ops.length, 0);
  assert.equal(total, 28, `核心 op 总数应为 28，实际 ${total}`);
  assert.deepEqual(resolved.reactions, ['poke', 'sticker'], '反应面应为 poke/sticker');
});

test('组顺序按 order 升序排列', () => {
  const resolved = QQ();
  assert.deepEqual(
    resolved.groups.map((group) => group.order),
    [110, 115, 120, 130, 150, 170, 200, 210],
    '组 order 序列不符合声明',
  );
  const keys = resolved.groups.map((group) => group.key);
  assert.deepEqual(keys, [
    'inbox_snapshot', 'media', 'say', 'turn_finish',
    'presence', 'admin', 'poke', 'sticker',
  ], '组顺序必须与 order 一致');
});

test('未声明能力位为 unsupported，defaultOff 为 off', () => {
  const probe = resolve({ platform: 'probe', cfg: {} }).groups.find((group) => group.key === 'probe');
  assert.ok(probe, '探针平台缺少 probe 组');
  assert.equal(probe.ops[0].state, 'unsupported', '未声明能力位必须是 unsupported');
  assert.match(probe.ops[0].why, /平台未声明/, 'unsupported 原因必须说明平台未声明');
  assert.match(probe.ops[0].why, /ghostFlag/, 'unsupported 原因必须带上能力位名字');

  assert.ok(!QQ().groups.find(group => group.key === 'say').ops.some(op => op.op.includes('voice')));
});

test('promptProjection 三档输出与黄金字符串逐字相等', () => {
  const resolved = QQ();
  const names = promptProjection(resolved, 'names');
  assert.equal(names.list, NAMES, 'names 投影不一致');
  assert.equal(names.list.split(' / ').length, 7, 'names 必须是组名以 / 连接');

  const groups = promptProjection(resolved, 'groups');
  assert.equal(groups.list, GROUPS.join('\n'), 'groups 投影不一致');
  const groupLines = groups.list.split('\n');
  assert.equal(groupLines.length, 7, 'groups 每行一个组');
  const visibleGroups = resolved.groups.filter((group) => group.ops.some((op) => op.state !== 'unsupported' && op.state !== 'off'));
  groupLines.forEach((line, index) => {
    assert.ok(line.startsWith(`${visibleGroups[index].key}：`), `groups 第 ${index + 1} 行必须以组名和全角冒号开头`);
    assert.ok(!line.includes(' · '), `groups 第 ${index + 1} 行不得列出 op`);
  });

  const full = promptProjection(resolved, 'full');
  assert.equal(full.list, FULL.join('\n'), 'full 投影不一致');
  const fullLines = full.list.split('\n');
  for (const line of fullLines) {
    const key = line.slice(0, line.indexOf('：'));
    const visible = resolved.groups.find((group) => group.key === key).ops.filter((op) => op.state === 'on');
    if (visible.length === 1) assert.ok(!line.includes(' · '), `${key} 只有 1 个可见 op，不得出现 · `);
    else assert.match(line, / · /, `${key} 有多个可见 op，必须用 · 列出`);
  }
});

test('callShape 使用首个可见 op 的必填参数且不含 undefined', () => {
  const shape = promptProjection(QQ(), 'full').callShape('turn_finish');
  assert.equal(shape, 'turn_finish（terminal=…）', 'turn_finish 的调用形态不一致');
  assert.ok(!shape.includes('undefined'), 'callShape 不得出现 undefined');
  assert.ok(!shape.includes('key=') && !shape.includes('token='), '会话身份两件套不进入 callShape');
});

test('toolSpecs 只保留有可见 op 的组，并裁掉不可用 op', () => {
  const resolved = QQ();
  const specs = toolSpecs(resolved);
  assert.deepEqual(
    specs.map((spec) => spec.name),
    ['inbox_snapshot', 'media', 'say', 'turn_finish', 'admin', 'poke', 'sticker'],
    'toolSpecs 组集合不一致',
  );
  const media = specs.find(spec => spec.name === 'media');
  for (const op of media.ops.filter(item => ['process', 'inspect'].includes(item.op))) {
    assert.ok(op.params.path && op.params.url && op.params.kind);
    assert.ok(!op.required.includes('id'));
  }
  assert.ok(media.ops.find(item => item.op === 'open').required.includes('id'));
  for (const spec of specs) {
    assert.ok(spec.ops.length > 0, `${spec.name} 不应出现空工具`);
    for (const op of spec.ops) assert.equal(op.state, 'on', `${spec.name}.${op.op} 不可用却进了工具面`);
  }
  assert.deepEqual(
    specs.find((spec) => spec.name === 'say').ops.map((op) => op.op),
    ['send', 'status', 'retry'],
    'say 应同时提供发送、回执查询和续发',
  );
  assert.deepEqual(
    specs.find((spec) => spec.name === 'admin').ops.map((op) => op.op),
    ['get_prompt', 'report_feedback', 'get_self_image', 'cross_group_query',
      'schedule_create', 'schedule_list', 'schedule_update', 'schedule_delete'],
    'admin 工具必须裁掉 owner 专属 op',
  );
});

test('toolSpecs 排除整组不可用的组，声明视图与实际可见 op 一致', () => {
  registerGroup('qq', {
    key: 'shadow',
    label: '影子',
    summary: '只有默认关闭的 op。',
    order: 300,
    ops: [{
      op: 'shadow_op',
      label: '影子动作',
      summary: '影子动作',
      requires: ['webImage'],
      params: {},
      call: async () => ({ content: [] }),
    }],
  });
  registerGroup('qq', {
    key: 'mixed',
    label: '混合',
    summary: '同时有可用与不可用的 op。',
    order: 310,
    ops: [
      {
        op: 'keep_op',
        label: '保留动作',
        summary: '保留动作',
        requires: ['say'],
        params: {},
        call: async () => ({ content: [] }),
      },
      {
        op: 'drop_op',
        label: '裁掉动作',
        summary: '裁掉动作',
        requires: ['webImage'],
        params: {},
        call: async () => ({ content: [] }),
      },
    ],
  });
  const resolved = QQ();
  const specs = toolSpecs(resolved);
  const names = specs.map((spec) => spec.name);
  assert.ok(!names.includes('shadow'), '整组没有可见 op 时不得生成工具');
  assert.ok(names.includes('mixed'), '有可见 op 的组必须生成工具');
  assert.deepEqual(
    specs.find((spec) => spec.name === 'mixed').ops.map((op) => op.op),
    ['keep_op'],
    'mixed 工具只能包含 keep_op',
  );
  assert.deepEqual(
    names,
    promptProjection(resolved, 'full').available.map((group) => group.key),
    '工具面与提示词可见组必须一致',
  );
});

test('平台组重名会被拒绝', () => {
  assert.throws(
    () => registerGroup('qq', {
      key: 'poke',
      label: '重复',
      summary: '重复的组。',
      ops: [{
        op: 'send_poke',
        label: '重复动作',
        summary: '重复动作',
        requires: ['sendPoke'],
        params: {},
        call: async () => ({ content: [] }),
      }],
    }),
    /平台 qq 的动作组 poke 声明了两次/,
    '同平台重复 key 必须抛错',
  );
});

test('自检使用派生声明，presence 不再误报', () => {
  const declared = readPlatformActions({ root: PLATFORMS_ROOT, id: 'qq' });
  const derived = {
    ...declared,
    supports: [...declared.supports, { id: 'presence', label: '在场' }],
    flags: new Set([...declared.flags, 'presence']),
  };
  assert.deepEqual(reportDeclaredIssues({ platform: 'qq', cfg: {}, declared: derived }), []);
});

console.log(`actions registry: ${tests - failures}/${tests} passed`);
process.exit(failures ? 1 : 0);

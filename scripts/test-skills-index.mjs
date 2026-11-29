// 技能清单（路线图 §9.2）：只验「provider 归一化 + 固定行数渲染 + 缓存」这几件事。
// 清单不读目录：来源由调用方给的 provider 决定，真机由 test-core-prompt-blocks 的注入断言覆盖。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createSkillIndex, formatSkillLine, SKILL_SOURCES, sourceLabelOf } from '../src/skills/index.mjs';

/** 造一个 provider：返回固定条目，并记录被调用次数。 */
function provider(items) {
  const state = { calls: 0 };
  state.list = () => {
    state.calls += 1;
    return items;
  };
  return state;
}

test('formatSkillLine 单行、按字数截断描述、无描述只留名字', () => {
  assert.equal(formatSkillLine({ name: 'a', description: '短' }), '- a：短');
  const long = formatSkillLine({ name: 'b', description: 'x'.repeat(100) }, { maxDescriptionChars: 10 });
  assert.equal(long.length, '- b：'.length + 10);
  assert.ok(long.endsWith('…'));
  assert.equal(formatSkillLine({ name: 'c', description: '' }), '- c');
});

test('provider 条目归一化：id 去重、name 缺省用 id、source 缺省 internal、active 缺省启用', () => {
  const index = createSkillIndex({
    skills: provider([
      { id: 'a', name: 'A 技能', description: '甲', path: 'C:/s/a' },
      { id: 'a', name: '重复的 a' },
      { id: '', name: '没有 id 的会被丢掉' },
      { id: 'b', name: 'B 技能', active: false, source: 'plugin' },
      { id: 'c', name: 'C 技能', source: 'unknown-host' },
    ]).list,
    ttlMs: 0,
  });
  assert.deepEqual(index.list().map((entry) => entry.id), ['a', 'c']);
  assert.equal(index.list()[0].source, 'internal');
  const all = index.list({ includeInactive: true });
  assert.deepEqual(all.map((entry) => entry.id), ['a', 'b', 'c']);
  assert.equal(all[1].source, 'plugin');
  assert.equal(all[1].active, false);
  // 展示名只由来源登记表翻译：页面不维护第二份，未知来源回落成原始 id。
  assert.deepEqual(all.map((entry) => entry.sourceLabel), ['内部', '插件', 'unknown-host']);
});

test('来源登记表是唯一出处：internal/plugin 有中文名，未知来源回落 id', () => {
  assert.deepEqual({ ...SKILL_SOURCES }, { internal: '内部', plugin: '插件' });
  assert.equal(sourceLabelOf('internal'), '内部');
  assert.equal(sourceLabelOf('plugin'), '插件');
  assert.equal(sourceLabelOf(''), '内部');
  assert.equal(sourceLabelOf('somewhere-else'), 'somewhere-else');
});

test('provider 抛错时按空清单处理并记一条日志，不把异常抛给调用方', () => {
  const logs = [];
  const index = createSkillIndex({
    skills: () => { throw new Error('技能库坏了'); },
    ttlMs: 0,
    log: (line) => logs.push(line),
  });
  assert.deepEqual(index.list(), []);
  assert.equal(index.render(), '');
  assert.ok(logs.some((line) => line.includes('技能库坏了')));
});

test('渲染行数固定：1 行标题 + maxEntries + 1 行溢出提示', () => {
  const items = Array.from({ length: 20 }, (_, i) => ({ id: `s${i}`, name: `s${i}`, description: `描述${i}` }));
  const index = createSkillIndex({ skills: provider(items).list, maxEntries: 5, ttlMs: 0 });
  const lines = index.render().split('\n');
  assert.equal(lines.length, 7);
  assert.match(lines[0], /可用技能/);
  assert.match(lines[6], /另有 15 个技能未列出/);
});

test('字数预算收紧时先丢尾部条目、并计入溢出提示', () => {
  const items = [
    { id: 'a', name: 'a', description: '甲' },
    { id: 'b', name: 'b', description: '乙' },
    { id: 'c', name: 'c', description: '丙' },
  ];
  const index = createSkillIndex({ skills: provider(items).list, ttlMs: 0 });
  const header = index.render().split('\n')[0];
  const lines = index.render({ maxChars: header.length + 8 }).split('\n');
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^- a：甲$/);
  assert.match(lines[2], /未列出/);
});

test('缓存：ttl 内只问一次 provider，invalidate 后重新问', () => {
  const source = provider([{ id: 'a', name: 'a', description: '甲' }]);
  let clock = 1000;
  const index = createSkillIndex({ skills: source.list, ttlMs: 5000, now: () => clock });
  index.list();
  index.list();
  assert.equal(source.calls, 1);
  clock += 6000;
  index.list();
  assert.equal(source.calls, 2);
  index.invalidate();
  index.list();
  assert.equal(source.calls, 3);
});

test('status 给出条目摘要，不含清单正文', () => {
  const index = createSkillIndex({
    skills: provider([{ id: 'a', name: 'A', description: '甲', path: 'C:/s/a', editable: true }]).list,
    ttlMs: 0,
  });
  assert.deepEqual(index.status(), {
    count: 1,
    entries: [{ id: 'a', name: 'A', dir: 'C:/s/a', source: 'internal', editable: true, active: true }],
  });
});

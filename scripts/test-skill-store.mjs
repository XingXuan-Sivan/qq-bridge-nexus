import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSkillStore, parseSkillDocument, validateSkillText } from '../src/extensions/skill-store.mjs';

function tempRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-store-'));
  return {
    base,
    root: path.join(base, 'skills'),
    state: path.join(base, 'state', 'skills-state.json'),
    cleanup() { fs.rmSync(base, { recursive: true, force: true }); },
  };
}

function skillText(name, description = '测试技能') {
  return `---\nname: ${name}\ndescription: ${description}\nversion: 1.0.0\ntags: [test]\n---\n\n正文 ${name}\n`;
}

test('frontmatter 校验与字段解析', () => {
  const parsed = parseSkillDocument(skillText('alpha', '甲'));
  assert.equal(parsed.name, 'alpha');
  assert.equal(parsed.description, '甲');
  assert.equal(parsed.version, '1.0.0');
  assert.deepEqual(parsed.tags, ['test']);
  assert.match(parsed.body, /正文 alpha/);
  assert.throws(() => parseSkillDocument('no frontmatter'), /frontmatter/);
  assert.throws(() => validateSkillText('---\nname: x\n---\nbody'), /description/);
  assert.equal(validateSkillText(skillText('alpha')).size > 0, true);
});

test('外部技能写入、读取、启停、删除与备份', () => {
  const tmp = tempRoot();
  try {
    const store = createSkillStore({ root: tmp.root, stateFile: tmp.state, fs });
    const created = store.write('alpha', skillText('alpha'));
    assert.equal(created.id, 'alpha');
    assert.equal(store.list()[0].active, true);
    assert.equal(store.read('alpha').name, 'alpha');
    assert.equal(store.setActive('alpha', false).active, false);
    assert.equal(store.list()[0].active, false);
    store.write('alpha', skillText('alpha', '第二版'));
    assert.equal(store.read('alpha').description, '第二版');
    const backups = fs.readdirSync(path.join(path.dirname(tmp.state), 'skill-backups'));
    assert.equal(backups.some((name) => name.startsWith('alpha.')), true);
    assert.deepEqual(store.remove('alpha'), { id: 'alpha', deleted: true });
    assert.equal(store.list().length, 0);
  } finally {
    tmp.cleanup();
  }
});

test('install 落盘技能目录，并在 replace 时备份旧版本', () => {
  const tmp = tempRoot();
  try {
    const store = createSkillStore({ root: tmp.root, stateFile: tmp.state, fs });
    const installed = store.install('alpha', [
      { rel: 'SKILL.md', data: skillText('alpha') },
      { rel: 'refs/tip.txt', data: 'tip' },
    ]);
    assert.equal(installed.id, 'alpha');
    assert.equal(store.read('alpha').name, 'alpha');
    assert.equal(fs.readFileSync(path.join(tmp.root, 'alpha', 'refs', 'tip.txt'), 'utf8'), 'tip');
    assert.throws(() => store.install('alpha', [{ rel: 'SKILL.md', data: skillText('alpha') }]), /已存在/);
    const replaced = store.install('alpha', [{ rel: 'SKILL.md', data: skillText('alpha', '第二版') }], { replace: true });
    assert.equal(replaced.description, '第二版');
    assert.equal(fs.existsSync(path.join(tmp.root, 'alpha', 'refs', 'tip.txt')), false);
    const backups = fs.readdirSync(path.join(path.dirname(tmp.state), 'skill-backups'));
    assert.equal(backups.some((name) => name.startsWith('alpha.')), true);
  } finally {
    tmp.cleanup();
  }
});

test('install 拒绝路径穿越与缺少 SKILL.md', () => {
  const tmp = tempRoot();
  try {
    const store = createSkillStore({ root: tmp.root, stateFile: tmp.state, fs });
    assert.throws(() => store.install('beta', [
      { rel: '../escape.md', data: 'x' },
      { rel: 'SKILL.md', data: skillText('beta') },
    ]), /非法路径/);
    assert.throws(() => store.install('beta', [{ rel: 'readme.md', data: 'x' }]), /缺少 SKILL.md/);
  } finally {
    tmp.cleanup();
  }
});

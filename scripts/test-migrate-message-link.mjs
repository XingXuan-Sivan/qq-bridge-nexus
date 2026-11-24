// 迁移脚本自检：旧状态文件 → 新结构；幂等；--dry-run 不写盘；备份带时间戳。
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(ROOT, 'scripts', 'migrate-message-link.mjs');

const OLD_PLATFORM_YML = `# 平台声明：迁移脚本必须保住这一行注释与顺序
id: qq
label: QQ
prompt:
  active: prompt.md
  default: prompt.default.md
behavior:
  prompt: behavior.md
  wake:
    anyMessage: true
  wait:
    minQuietMs: 1000
    maxQuietMs: 2000
  legacyFlag:
    a: 1
`;

function makeFixture({ platformYml = OLD_PLATFORM_YML, conversations = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'b7-migrate-'));
  fs.mkdirSync(path.join(dir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'profiles', 'platforms', 'qq'), { recursive: true });
  const state = {
    paused: false,
    conversations: conversations ?? {
      'qq:group:1': {
        recentMessages: [],
        unread: [],
        lastWakeReason: 'atMention',
        agentToken: 'token-1',
        lastReadThroughSeq: 7,
        preSleepWaitSatisfiedAt: 111,
        preSleepWaitObservedAt: 222,
        preSleepWaitAccumMs: 333,
        wakeOverflow: { at: 1 },
        pendingAmbient: { reason: 'ambient' },
        pendingWakeReasons: ['atMention'],
        wakeConfig: { mode: 'always', triggers: { atMention: true } },
      },
    },
  };
  fs.writeFileSync(path.join(dir, 'state', 'session-runtime.json'), `${JSON.stringify(state, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, 'profiles', 'platforms', 'qq', 'platform.yml'), platformYml);
  return dir;
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

function backupsIn(dir) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.bak-\d{14}$/.test(entry.name)) out.push(full);
    }
  };
  walk(dir);
  return out;
}

test('旧状态文件被清成新结构，保留字段原样，注释与顺序不动', () => {
  const dir = makeFixture();
  try {
    const res = run(['--root', dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /改了什么/);
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'state', 'session-runtime.json'), 'utf8'));
    const conv = state.conversations['qq:group:1'];
    for (const gone of ['preSleepWaitSatisfiedAt', 'preSleepWaitObservedAt', 'preSleepWaitAccumMs', 'wakeOverflow', 'pendingAmbient', 'pendingWakeReasons']) {
      assert.ok(!(gone in conv), `${gone} 应被删除`);
    }
    assert.equal(conv.lastReadThroughSeq, 7, '有读取方的字段必须原样保留');
    assert.equal(conv.agentToken, 'token-1');
    assert.deepEqual(conv.wakeConfig, { mode: 'always' }, 'wakeConfig.triggers 应被清掉');

    const yml = fs.readFileSync(path.join(dir, 'profiles', 'platforms', 'qq', 'platform.yml'), 'utf8');
    assert.match(yml, /^# 平台声明：迁移脚本必须保住这一行注释与顺序$/m);
    const parsed = YAML.parse(yml);
    assert.equal(parsed.prompt.active, 'mechanics.md');
    assert.equal(parsed.prompt.default, 'mechanics.default.md');
    assert.equal(parsed.behavior.prompt, 'style.md');
    assert.equal(parsed.behavior.wake.anyMessage, true);
    assert.ok(!('wait' in parsed.behavior), 'behavior.wait 必须消失');
    assert.ok(!('legacyFlag' in parsed.behavior), 'schema 外的键必须消失');
    assert.equal(backupsIn(dir).length, 2, '两个文件各留一份备份');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('幂等：第二次跑不写盘、不再留备份', () => {
  const dir = makeFixture();
  try {
    assert.equal(run(['--root', dir]).status, 0);
    const before = backupsIn(dir).length;
    const stateText = fs.readFileSync(path.join(dir, 'state', 'session-runtime.json'), 'utf8');
    const ymlText = fs.readFileSync(path.join(dir, 'profiles', 'platforms', 'qq', 'platform.yml'), 'utf8');
    const second = run(['--root', dir]);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /跳过什么/);
    assert.match(second.stdout, /没有可删的旧字段/);
    assert.match(second.stdout, /已是新结构/);
    assert.equal(backupsIn(dir).length, before, '没有改动就不该再备份');
    assert.equal(fs.readFileSync(path.join(dir, 'state', 'session-runtime.json'), 'utf8'), stateText);
    assert.equal(fs.readFileSync(path.join(dir, 'profiles', 'platforms', 'qq', 'platform.yml'), 'utf8'), ymlText);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('--dry-run 只打印计划，不写文件也不备份', () => {
  const dir = makeFixture();
  try {
    const before = fs.readFileSync(path.join(dir, 'state', 'session-runtime.json'), 'utf8');
    const res = run(['--root', dir, '--dry-run']);
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /dry-run/);
    assert.match(res.stdout, /preSleepWaitSatisfiedAt/);
    assert.equal(fs.readFileSync(path.join(dir, 'state', 'session-runtime.json'), 'utf8'), before);
    assert.equal(backupsIn(dir).length, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('已是新结构的平台声明不被重写（YAML 格式稳定）', () => {
  const clean = 'id: qq\nprompt:\n  active: mechanics.md\n  default: mechanics.default.md\nbehavior:\n  prompt: style.md\n  deferred:\n    enabled: true\n    minQuietMs: 60000\n    maxQuietMs: 600000\n';
  const dir = makeFixture({ platformYml: clean, conversations: { 'qq:group:1': { recentMessages: [], unread: [], agentToken: 't' } } });
  try {
    const res = run(['--root', dir]);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'profiles', 'platforms', 'qq', 'platform.yml'), 'utf8'), clean);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

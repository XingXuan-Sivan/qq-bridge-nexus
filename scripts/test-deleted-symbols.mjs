// 删除台账：B7 之后这些符号不许再出现在代码里（SPEC §9 + 收尾提醒机制）。
// 只扫代码树，docs 是叙述，不在此列。命中即失败，并在失败信息里逐条给出 file:line。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ROOTS = ['src', 'public', 'scripts', 'profiles'];
const SELF = path.join(ROOT, 'scripts', 'test-deleted-symbols.mjs');

// 迁移脚本与它自己的夹具必须写出旧名字：那是它要清理的东西，不是残留。
// 改造前控制台快照同理：docs/guides/CONSOLE-UI-TESTING.md 明确声明随仓库保留、仅用于对照预览，
// 普通回归不依赖它。它是历史录像，不是活代码。
const EXEMPT = new Set([
  path.join(ROOT, 'scripts', 'migrate-message-link.mjs'),
  path.join(ROOT, 'scripts', 'test-migrate-message-link.mjs'),
  path.join(ROOT, 'scripts', 'fixtures', 'console.before.html'),
]);

// 名字写一遍就够：正则由它派生，避免台账自己制造双份命中。
const FORBIDDEN = [
  'wait_for_messages',
  'waitMessages',
  'preSleepWait',
  'preSleepMs',
  'activeWaits',
  'sendChain',
  'behavior.wait',
  'prompt.md',
  'behavior.md',
  'core-wake-task',
  'core-action',
  'core-reminder',
  'core-platform-prompt',
  'core-behavior-prompt',
  'qq_get_unread_messages',
  'qq_get_recent_messages',
  'qq_mark_read',
  'qq_set_wake_config',
  'qq_wait_messages',
  'wakeConfigMissCount',
  'buildWakeReminderPromptV2',
  'maxWakeConfigReminders',
  'unsettledTurn',
];

const PATTERNS = FORBIDDEN.map((name) => {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // core-action 必须整词：core-actions 是新块 id，不是残留。
  return [name, new RegExp(name === 'core-action' ? `${escaped}\\b` : escaped)];
});

const TEXT_EXT = new Set(['.js', '.mjs', '.cjs', '.html', '.yml', '.yaml', '.json', '.md']);

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile() && TEXT_EXT.has(path.extname(entry.name))) yield full;
  }
}

test('已删符号在所有代码树里为 0 命中', () => {
  const hits = [];
  for (const root of ROOTS) {
    const dir = path.join(ROOT, root);
    if (!fs.existsSync(dir)) continue;
    for (const file of walk(dir)) {
      if (file === SELF || EXEMPT.has(file)) continue;
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      lines.forEach((line, index) => {
        for (const [name, pattern] of PATTERNS) {
          if (pattern.test(line)) hits.push(`${path.relative(ROOT, file)}:${index + 1}  ${name}  ${line.trim()}`);
        }
      });
    }
  }
  assert.deepEqual(hits, [], `仍有已删符号残留：\n${hits.join('\n')}`);
});

test('豁免名单指向的文件真实存在（豁免不许变成永久盲区）', () => {
  for (const file of EXEMPT) assert.ok(fs.existsSync(file), `豁免项已不存在，删掉这条豁免：${path.relative(ROOT, file)}`);
});

#!/usr/bin/env node
// 消息链路重构（B7）状态迁移：把旧状态文件与旧平台声明清成新结构。
// 幂等：没有可改的东西就不写盘、不备份。--dry-run 只打印计划。
//
//   node scripts/migrate-message-link.mjs [--dry-run] [--root <dir>]
//
// 判定依据不是「猜哪些字段是旧的」，而是当前的读取方：
//   · state/session-runtime.json：loadSocialV2State() 只读下面 KEPT 里这些键，
//     saveSocialV2State() 也只写这些键。其余键没有任何读取方，删掉不会丢信息。
//   · platform.yml：behavior 段只认 src/session/behavior.mjs 的 BEHAVIOR_GROUPS + prompt；
//     prompt 段的文件引用只认 mechanics.md / style.md 两套名字。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const DRY_RUN = args.includes('--dry-run');
const rootFlag = args.indexOf('--root');
const ROOT = path.resolve(rootFlag >= 0 ? args[rootFlag + 1] : path.join(HERE, '..'));

const STATE_FILE = path.join(ROOT, 'state', 'session-runtime.json');
const PLATFORMS_DIR = path.join(ROOT, 'profiles', 'platforms');

// 会话字段：只保留这些（与 loadSocialV2State / saveSocialV2State 一一对应）。
const KEPT_SESSION_KEYS = [
  'recentMessages',
  'unread',
  'lastWakeReason',
  'lastAiReplyAt',
  'lastActionAt',
  'agentToken',
  'bootstrapSent',
  'backlogSinceWake',
  'sendTimes',
  'stickerCollectTimes',
  'lastIncomingAt',
  'lastUnreadSeq',
  'lastReadThroughSeq',
  'pace',
  'seenForwardIds',
  // 加载期的回退读点：档案里没有 wake.config 时读它，所以留着。
  'wakeConfig',
];

// 平台行为段只认这些组（src/session/behavior.mjs 的 BEHAVIOR_GROUPS）+ prompt 文件引用。
const ALLOWED_BEHAVIOR_KEYS = ['wake', 'pacing', 'suppress', 'delivery', 'sticker', 'send', 'deferred', 'prompt'];

// 旧文件名 → 新文件名（prompt.active / prompt.default / behavior.prompt 共用）。
const FILE_RENAMES = new Map([
  ['prompt.md', 'mechanics.md'],
  ['prompt.default.md', 'mechanics.default.md'],
  ['behavior.md', 'style.md'],
  ['behavior.default.md', 'style.default.md'],
]);

function stamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

function backupOf(file) {
  return `${file}.bak-${stamp()}`;
}

function writeAtomic(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, text);
  fs.renameSync(tmp, file);
}

/** 行级删除/替换，保持其余行的顺序、缩进与注释不变。 */
function rewriteYaml(text, plan) {
  const lines = text.split('\n');
  const dropped = new Set();
  const replaced = new Map();
  for (const op of plan) {
    if (op.kind === 'remove') {
      for (let i = op.start; i <= op.end; i += 1) dropped.add(i);
    } else {
      replaced.set(op.line, { from: lines[op.line], to: op.text });
    }
  }
  return lines
    .map((line, index) => (replaced.has(index) ? replaced.get(index).to : line))
    .filter((_, index) => !dropped.has(index))
    .join('\n');
}

function lineIndent(line) {
  return line.length - line.trimStart().length;
}

/** 从 start 之后找到第一个缩进 <= indent 的非空行，返回它的前一行下标。 */
function blockEnd(lines, start, indent) {
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    if (lineIndent(line) <= indent) return i - 1;
  }
  return lines.length - 1;
}

function planPlatformYml(text) {
  const lines = text.split('\n');
  const plan = [];
  const notes = { renamed: [], removed: [], droppedKeys: [] };
  let section = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim() || line.trimStart().startsWith('#')) continue;
    const indent = lineIndent(line);
    if (indent === 0) {
      section = line.split(':')[0].trim();
      continue;
    }
    if (indent !== 2) continue;
    const key = line.split(':')[0].trim();
    const rawValue = line.slice(line.indexOf(':') + 1).trim();
    if (section === 'behavior') {
      if (key === 'wait') {
        plan.push({ kind: 'remove', start: i, end: blockEnd(lines, i, indent) });
        notes.removed.push('behavior.wait');
        continue;
      }
      if (!ALLOWED_BEHAVIOR_KEYS.includes(key)) {
        const end = blockEnd(lines, i, indent);
        plan.push({ kind: 'remove', start: i, end });
        notes.droppedKeys.push(`behavior.${key}`);
        i = end;
        continue;
      }
      const renamed = FILE_RENAMES.get(rawValue);
      if (key === 'prompt' && renamed) {
        plan.push({ kind: 'replace', line: i, text: line.slice(0, line.indexOf(':') + 1) + ` ${renamed}` });
        notes.renamed.push(`behavior.prompt: ${rawValue} → ${renamed}`);
      }
      continue;
    }
    if (section === 'prompt' && (key === 'active' || key === 'default')) {
      const renamed = FILE_RENAMES.get(rawValue);
      if (renamed) {
        plan.push({ kind: 'replace', line: i, text: line.slice(0, line.indexOf(':') + 1) + ` ${renamed}` });
        notes.renamed.push(`prompt.${key}: ${rawValue} → ${renamed}`);
      }
    }
  }
  return { plan, notes };
}

function migrateStateFile(report) {
  if (!fs.existsSync(STATE_FILE)) {
    report.skipped.push(`${path.relative(ROOT, STATE_FILE)} 不存在，跳过`);
    return;
  }
  const raw = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  const conversations = raw && typeof raw.conversations === 'object' ? raw.conversations : null;
  if (!conversations) {
    report.skipped.push(`${path.relative(ROOT, STATE_FILE)} 没有 conversations 段，跳过`);
    return;
  }
  const removed = new Map();
  let conversationsTouched = 0;
  for (const value of Object.values(conversations)) {
    if (!value || typeof value !== 'object') continue;
    let touched = false;
    for (const key of Object.keys(value)) {
      if (KEPT_SESSION_KEYS.includes(key)) continue;
      delete value[key];
      removed.set(key, (removed.get(key) || 0) + 1);
      touched = true;
    }
    // wakeConfig.triggers：触发条件已归平台行为，加载期本来就丢弃，这里一并清掉。
    if (value.wakeConfig && typeof value.wakeConfig === 'object' && 'triggers' in value.wakeConfig) {
      delete value.wakeConfig.triggers;
      removed.set('wakeConfig.triggers', (removed.get('wakeConfig.triggers') || 0) + 1);
      touched = true;
    }
    if (touched) conversationsTouched += 1;
  }
  for (const key of Object.keys(raw)) {
    if (key === 'paused' || key === 'conversations') continue;
    report.skipped.push(`${path.relative(ROOT, STATE_FILE)} 顶层键 "${key}" 不在迁移范围，保留`);
  }
  const entries = [...removed.entries()];
  if (!entries.length) {
    report.skipped.push(`${path.relative(ROOT, STATE_FILE)} 没有可删的旧字段`);
    return;
  }
  const lines = entries.map(([key, count]) => `  - ${key} ×${count}`).join('\n');
  if (DRY_RUN) {
    report.planned.push(`[dry-run] ${path.relative(ROOT, STATE_FILE)}：将删除 ${conversationsTouched} 个会话里的旧字段\n${lines}`);
    return;
  }
  const bak = backupOf(STATE_FILE);
  fs.copyFileSync(STATE_FILE, bak);
  writeAtomic(STATE_FILE, `${JSON.stringify(raw, null, 2)}\n`);
  report.changed.push(`${path.relative(ROOT, STATE_FILE)}：删除 ${conversationsTouched} 个会话里的旧字段\n${lines}`);
  report.backups.push(path.relative(ROOT, bak));
}

function migratePlatforms(report) {
  if (!fs.existsSync(PLATFORMS_DIR)) {
    report.skipped.push('profiles/platforms 不存在，跳过平台声明迁移');
    return;
  }
  for (const id of fs.readdirSync(PLATFORMS_DIR)) {
    const file = path.join(PLATFORMS_DIR, id, 'platform.yml');
    if (!fs.existsSync(file)) continue;
    const text = fs.readFileSync(file, 'utf8');
    const { plan, notes } = planPlatformYml(text);
    const rel = path.relative(ROOT, file);
    if (!plan.length) {
      report.skipped.push(`${rel} 已是新结构，没有可改的键`);
      continue;
    }
    const next = rewriteYaml(text, plan);
    try {
      YAML.parse(next);
    } catch (error) {
      report.skipped.push(`${rel} 改写后 YAML 无法解析，已放弃本次改动：${error?.message ?? error}`);
      continue;
    }
    const detail = [
      notes.renamed.length ? `  改名：${notes.renamed.join('；')}` : '',
      notes.removed.length ? `  删除段：${notes.removed.join('、')}` : '',
      notes.droppedKeys.length ? `  删除 schema 外的键：${notes.droppedKeys.join('、')}` : '',
    ].filter(Boolean).join('\n');
    if (DRY_RUN) {
      report.planned.push(`[dry-run] ${rel}\n${detail}`);
      continue;
    }
    const bak = backupOf(file);
    fs.copyFileSync(file, bak);
    writeAtomic(file, next);
    report.changed.push(`${rel}\n${detail}`);
    report.backups.push(path.relative(ROOT, bak));
  }
}

const report = { changed: [], planned: [], skipped: [], backups: [] };
migrateStateFile(report);
migratePlatforms(report);

const heading = DRY_RUN ? '将要做的事（--dry-run，未写盘）' : '改了什么';
for (const line of report.changed.length ? report.changed : report.planned) console.log(`\n[${heading}]\n${line}`);
if (!report.changed.length && !report.planned.length) console.log(`\n[${heading}]\n  （无）`);
if (report.skipped.length) console.log(`\n[跳过什么]\n${report.skipped.map((line) => `  - ${line}`).join('\n')}`);
if (report.backups.length) console.log(`\n[备份]\n${report.backups.map((line) => `  - ${line}`).join('\n')}`);
if (DRY_RUN) console.log('\n--dry-run：没有写任何文件。');

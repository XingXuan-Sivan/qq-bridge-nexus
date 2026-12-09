#!/usr/bin/env node
// 一次性迁移：核心人物库 → 人物插件状态。
// 只写 state/plugins/people/people.json；不删旧库、不改核心接线。
// 真正切换前先跑；--enable 会同时改 config.json 的 plugins.people。
import fs from 'node:fs';
import path from 'node:path';

import { migrateLegacyPeople } from '../builtin-plugins/people/store.mjs';

const args = new Set(process.argv.slice(2));
const stateDir = path.resolve(process.env.QQ_BRIDGE_STATE_DIR || 'state');
const legacyFile = path.join(stateDir, 'social', 'people.json');
const pluginDir = path.join(stateDir, 'plugins', 'people');
const targetFile = path.join(pluginDir, 'people.json');
const configFile = path.resolve('config.json');

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(temp, file);
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${file}.bak-people-p2-${stamp}`;
  fs.copyFileSync(file, dest);
  return dest;
}

if (!fs.existsSync(legacyFile)) {
  console.error(`没有找到旧人物库：${legacyFile}`);
  process.exit(1);
}
if (fs.existsSync(targetFile) && !args.has('--force')) {
  console.error(`插件人物状态已存在：${targetFile}（确认要覆盖时加 --force）`);
  process.exit(1);
}

const legacy = readJson(legacyFile);
const migrated = migrateLegacyPeople(legacy);
const stats = {
  people: Object.keys(migrated.people).length,
  notes: Object.values(migrated.people).reduce((sum, person) => sum + (person.notes?.length ?? 0), 0),
};
console.log(`旧库：${legacyFile}`);
console.log(`将写入：${targetFile}`);
console.log(`人物 ${stats.people} 人 / 笔记 ${stats.notes} 条 / 会话 ${Object.keys(migrated.conversations).length} 个`);

if (args.has('--dry-run')) {
  console.log('dry-run：未写任何文件');
  process.exit(0);
}

const backupLegacy = backup(legacyFile);
const backupTarget = fs.existsSync(targetFile) ? backup(targetFile) : null;
writeJsonAtomic(targetFile, migrated);
console.log(`已写插件状态；旧库备份 ${backupLegacy ?? '（无）'}${backupTarget ? `；旧插件状态备份 ${backupTarget}` : ''}`);

if (args.has('--enable')) {
  const cfg = readJson(configFile);
  cfg.plugins = cfg.plugins && typeof cfg.plugins === 'object' ? cfg.plugins : {};
  cfg.plugins.plugins = cfg.plugins.plugins && typeof cfg.plugins.plugins === 'object' ? cfg.plugins.plugins : {};
  cfg.plugins.plugins.people = {
    ...(cfg.plugins.plugins.people ?? {}),
    enabled: true,
    config: { ...(cfg.plugins.plugins.people?.config ?? {}), enabled: true },
  };
  const configBackup = backup(configFile);
  writeJsonAtomic(configFile, cfg);
  console.log(`已在 config.json 启用 plugins.plugins.people（备份 ${configBackup ?? '（无）'}）`);
}
console.log('下一步：重启桥接，确认插件人物页/命令；确认无误后再删核心人物接线。');

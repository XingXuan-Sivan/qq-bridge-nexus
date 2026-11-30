// 「动作」页单测：/api/actions 的行形状、档位字数口径、以及控制台三处注册同源。
// 这一页的价值是「同一份声明」——它若自己维护一份动作表，这里就会红。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { actionList, describeActions } from '../src/tools/actions.mjs';
import '../src/user-side/adapters/qq/action-groups.mjs';
import { actionGroupsOf } from '../src/user-side/action-groups.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');

const GROUPS = actionGroupsOf('qq');
const FLAGS = {
  inboxSnapshot: true,
  say: true,
  act: true,
  turnFinish: true,
  memory: true,
  slang: true,
  crossGroup: true,
  schedule: true,
  sendPoke: true,
  listStickers: true,
  getStickerImage: true,
  collectSticker: true,
  stickerNote: true,
  setStickerRemark: true,
  sendSticker: true,
};

test('describeActions 每个组一行，核心组与平台组同构', () => {
  const out = describeActions({ flags: FLAGS }, GROUPS, 'groups');
  assert.equal(out.mode, 'groups');
  assert.ok(out.groups.length >= 9, '核心 8 组 + 平台至少 1 组');
  for (const row of out.groups) {
    assert.equal(typeof row.key, 'string');
    assert.ok(row.source === 'core' || row.source === 'platform');
    assert.ok(Array.isArray(row.ops) && row.ops.length > 0);
    assert.equal(typeof row.chars, 'number');
    assert.equal(typeof row.inPrompt, 'boolean');
    assert.ok(Array.isArray(row.missing));
  }
  assert.ok(out.groups.some((row) => row.source === 'platform' && row.key === 'sticker'));
});

test('能力位缺失时组仍列出来，标出缺哪个 flag 且不算字', () => {
  const flags = { ...FLAGS };
  delete flags.sendPoke;
  const out = describeActions({ flags }, GROUPS, 'full');
  const poke = out.groups.find((row) => row.key === 'poke');
  assert.equal(poke.inPrompt, false);
  assert.equal(poke.chars, 0);
  assert.ok(poke.missing.includes('sendPoke'));
  assert.ok(poke.ops.every((op) => op.inPrompt === false));
});

test('档位字数：names < groups < full，total 与提示词侧 actionList 同口径', () => {
  const stickerChars = (mode) => {
    const out = describeActions({ flags: FLAGS }, GROUPS, mode);
    return out.groups.find((row) => row.key === 'sticker').chars;
  };
  const names = stickerChars('names');
  const groups = stickerChars('groups');
  const full = stickerChars('full');
  assert.ok(names < groups, `names ${names} < groups ${groups}`);
  assert.ok(groups < full, `groups ${groups} < full ${full}`);

  const out = describeActions({ flags: FLAGS }, GROUPS, 'groups');
  const visible = out.groups.filter((row) => row.inPrompt);
  assert.equal(out.visible, visible.length);
  assert.equal(out.total, actionList(visible, 'groups').length);
});

test('/api/actions 与提示词动作清单读同一份声明', () => {
  const bridge = read('src/bridge.js');
  assert.ok(bridge.includes("'/api/actions'"), '缺 GET /api/actions');
  assert.ok(bridge.includes('describeActions('), '端点没走 describeActions');
  assert.ok(bridge.includes('actionsHint(mode)'), '端点没带档位说明');
  assert.ok(bridge.includes("act.list': actionList(available, mode)"), '提示词侧动作清单不见了');
});

test('控制台三处注册齐全，页面只调 /api/actions', () => {
  const index = read('public/console/index.html');
  assert.ok(index.includes('data-view="actions"'), '侧栏缺「动作」入口');
  assert.ok(index.includes('id="section-actions" data-page="actions"'), '缺页面占位');
  assert.ok(read('public/console/js/router.js').includes("actions: ['动作'"), '路由表缺 actions');
  const page = read('public/console/pages/actions/page.js');
  assert.ok(page.includes("api('/api/actions')"));
  assert.ok(page.includes('dataTableHtml'));
  assert.ok(!page.includes('sticker'), '页面不该硬编码平台动作名');
});

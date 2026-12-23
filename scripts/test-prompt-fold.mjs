import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import './fixtures/session-grammar.mjs';
import { createFoldLedger, assetFingerprint, FOLD_TEXT } from '../src/runtime/prompt-fold.mjs';
import { createPromptRegistry } from '../src/runtime/prompt-nodes.mjs';
import { buildPromptTree } from '../src/runtime/prompt-tree.mjs';
import { assemblePrompt } from '../src/runtime/prompt-assemble.mjs';

const KEY = 'qq:group:456';

function tempFile(name = 'prompt-structure.json') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fold-'));
  return { dir, file: path.join(dir, 'state', name) };
}

test('台账：首次 full、不变 ref、变化/换会话/满次数/满时间/forget 后 full', () => {
  const { dir, file } = tempFile();
  try {
    let t = 1000;
    const ledger = createFoldLedger({ file, refreshWakes: 3, refreshHours: 10_000 / 3_600_000, now: () => t });
    const A = '【黑话表】甲：乙';
    const take = (nodeId, text, sessionId = 's1') => {
      const plan = ledger.decide({ key: KEY, sessionId, nodeId, text });
      ledger.markRendered({ key: KEY, sessionId, plans: [{ nodeId, ...plan }] });
      return plan;
    };
    const d = ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: A });
    assert.equal(d.mode, 'full');
    ledger.markRendered({ key: KEY, sessionId: 's1', plans: [{ nodeId: 'slang', ...d }] });
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: A }).mode, 'ref');
    take('slang', A);
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: `${A}改` }).mode, 'full');
    assert.equal(ledger.decide({ key: KEY, sessionId: 's2', nodeId: 'slang', text: A }).mode, 'full');
    take('slang', A);
    take('slang', A);
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: A }).mode, 'full', '满 3 次');
    take('slang', A);
    t += 11_000;
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: A }).mode, 'full', '满 10 秒');
    take('slang', A);
    ledger.forget(KEY);
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: A }).mode, 'full');
    assert.equal(ledger.decide({ key: KEY, sessionId: 's1', nodeId: 'slang', text: '' }).mode, 'omit');
    ledger.markRendered({ key: KEY, sessionId: 's1', plans: [{ nodeId: 'mechanics', mode: 'omit', fp: 'x' }, null] });
    take('sticker', 'X');
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.ok(!fs.readFileSync(file, 'utf8').includes('黑话'), '不存正文');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('assets'), '新键只写 nodes');
    assert.equal(createFoldLedger({ file, now: () => t }).decide({ key: KEY, sessionId: 's1', nodeId: 'sticker', text: 'X' }).mode, 'ref', '重启读回');
    assert.equal(assetFingerprint('a'), assetFingerprint('a'));
    assert.equal(FOLD_TEXT, '和上次一样，没有变化。');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeTree() {
  const registry = createPromptRegistry();
  registry.register({ id: 'identity', render: () => '身份' }, 'core');
  registry.register({ id: 'situation', render: () => '情境' }, 'core');
  registry.register({ id: 'situation.participation', parent: 'situation', delivery: { fold: 'auto' }, render: () => '参与' }, 'core');
  return buildPromptTree({ nodes: registry.list(), profiles: ['wake'] });
}

test('装配 + 提交：首轮 full，提交后第二轮 ref，预览不写台账', () => {
  const { dir, file } = tempFile();
  try {
    const ledger = createFoldLedger({ file, refreshWakes: 30, now: () => 1000 });
    const tree = makeTree();
    const config = { autoFold: true, refreshWakes: 30 };
    const first = assemblePrompt({ tree, config, fold: ledger, key: KEY, sessionId: 's1' });
    assert.ok(first.text.includes('参与'));
    assert.equal(ledger.get(KEY), null, '未 commit 不写');
    const preview = assemblePrompt({ tree, config, fold: ledger, key: KEY, sessionId: 's1' });
    assert.ok(preview.text.includes('参与'), '预览不消费台账');
    first.commit();
    const second = assemblePrompt({ tree, config, fold: ledger, key: KEY, sessionId: 's1' });
    assert.ok(second.text.includes(FOLD_TEXT));
    assert.ok(!second.text.includes('参与'));
    second.commit();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('autoFold=false：auto 节点每轮全文，恢复折叠时沿用已受理正文', () => {
  const { dir, file } = tempFile();
  try {
    const ledger = createFoldLedger({ file, now: () => 1000 });
    const tree = makeTree();
    const config = { autoFold: false, refreshWakes: 30 };
    for (let i = 0; i < 2; i += 1) {
      const result = assemblePrompt({ tree, config, fold: ledger, key: KEY, sessionId: 's1' });
      assert.ok(result.text.includes('参与'));
      result.commit();
    }
    assert.ok(assemblePrompt({ tree, config: {}, fold: ledger, key: KEY, sessionId: 's1' }).text.includes(FOLD_TEXT));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

import { bridgeHarness } from './audit-bridge-harness.mjs';

test('同一会话只按原文折叠一次，续谈与唤醒共用到期和增长基准', async () => {
  const h = await bridgeHarness({config:{prompt:{refreshWakes:3, nodes:{persona:{enabled:false}}}}});
  try {
    h.setMode('reserved2');
    const sid = await h.ensureSession(KEY);
    const send = async (reason) => {
      const continuity = reason === 'continuity' ? { lastLine:'在这' } : undefined;
      await h.deliverPrompt(KEY, '', { wakeReason:reason, continuity });
      const t = h.calls.prompts.at(-1).content[0].text;
      return ['mechanics','style'].map(id => {
        const body = t.split('<'+id+'>')[1]?.split('</'+id+'>')[0]?.trim();
        return body ? body === FOLD_TEXT ? 'ref' : 'full' : 'omit';
      });
    };
    h.sessionLastInput.set(sid, 1000);
    const full = ['full','full'], ref = ['ref','ref'], omit = ['omit','omit'];
    assert.deepEqual(await send('bootstrap'),full);
    assert.deepEqual(await send('atMention'),ref);
    assert.deepEqual(await send('atMention'),ref);
    assert.deepEqual(await send('continuity'),omit);
    assert.deepEqual(await send('continuity'),full);
    h.sessionLastInput.set(sid, 12999);
    assert.deepEqual(await send('continuity'),omit);
    h.sessionLastInput.set(sid, 13000);
    assert.deepEqual(await send('continuity'),full);
    assert.deepEqual(await send('atMention'),ref);
    h.noteCompaction(KEY,'request');
    assert.deepEqual(await send('continuity'),full);
    assert.deepEqual(await send('atMention'),ref);
  } finally { await h.close(); }
});

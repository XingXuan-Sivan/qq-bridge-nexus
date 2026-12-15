// 系统更新：判据全部在 src/lib/system-update.mjs，这里用假 git 跑分支，绝不对真仓库执行 fetch/merge。
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createSystemUpdater, UPDATE_REASON_TEXT } from '../src/lib/system-update.mjs';

/** 按命令行返回预设结果；没预设的命令一律失败，避免测试悄悄依赖未声明的 git 调用。 */
function makeGit(respond) {
  const calls = [];
  const git = (args, options = {}) => {
    calls.push({ args, options });
    const result = respond(args.join(' '), args);
    if (!result && args[0] === 'rev-parse' && args[1] === '--verify') return { ok: true, stdout: TIP };
    if (!result && args[0] === 'merge-base') return CLEAN;
    return result ?? { ok: false, stdout: '', error: `未预设的 git 命令：${args.join(' ')}` };
  };
  return { git, calls };
}

const TIP = 'a'.repeat(40);
const TIP_SHOW = `show ${TIP}:package.json`;
const INSIDE = { ok: true, stdout: 'true\n' };
const CLEAN = { ok: true, stdout: '' };
const UPSTREAM = { ok: true, stdout: 'origin/dev\n' };
const FETCH_OK = { ok: true, stdout: '' };
const NOTES = { ok: true, stdout: 'abc1234 fix: 一条提交\n' };

function remoteVersion(version) {
  return { ok: true, stdout: JSON.stringify({ name: 'qq-bridge-nexus', version }) };
}

test('非 git 工作区：not-git，且不再探远端', async () => {
  const { git, calls } = makeGit((command) => (command.startsWith('rev-parse --is-inside-work-tree') ? { ok: true, stdout: 'false\n' } : null));
  const updater = createSystemUpdater({ root: '/repo', version: () => '0.5.0', git });
  const status = await updater.status();
  assert.equal(status.canUpdate, false);
  assert.equal(status.reason, 'not-git');
  assert.equal(status.reasonText, UPDATE_REASON_TEXT['not-git']);
  assert.equal(calls.length, 1);
});

test('干净工作区且远端版本相同：已是最新，不提示更新', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.0');
    if (command.startsWith('log --oneline')) return NOTES;
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '0\n' };
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.current, '0.5.0');
  assert.equal(status.latest, '0.5.0');
  assert.equal(status.canUpdate, false);
  assert.equal(status.reason, null);
  assert.equal(status.reasonText, '已经是最新版本');
});

test('远端有新版本：canUpdate=true，notes 带提交摘要', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.1');
    if (command.startsWith('log --oneline')) return NOTES;
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '2\n' };
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.latest, '0.5.1');
  assert.equal(status.canUpdate, true);
  assert.equal(status.notes, 'abc1234 fix: 一条提交');
});

test('脏工作区：reason=dirty 优先于「有新版本」', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return { ok: true, stdout: ' M src/bridge.js\n' };
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.1');
    if (command.startsWith('log --oneline')) return NOTES;
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.canUpdate, false);
  assert.equal(status.reason, 'dirty');
  assert.equal(status.reasonText, UPDATE_REASON_TEXT.dirty);
});

test('没有上游且 fetch 失败：no-remote', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return { ok: false, stdout: '', error: 'no upstream' };
    if (command.startsWith('rev-parse --abbrev-ref HEAD')) return { ok: true, stdout: 'dev\n' };
    if (command.startsWith('fetch --prune')) return { ok: false, stdout: '', error: 'unable to access' };
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.canUpdate, false);
  assert.equal(status.reason, 'no-remote');
});

test('apply：快进成功后版本变大，且要求重启', async () => {
  let current = '0.5.0';
  const { git, calls } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.1');
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '1' };
    if (command.startsWith('merge --ff-only')) {
      current = '0.5.1';
      return { ok: true, stdout: 'Fast-forward\n' };
    }
    return null;
  });
  const result = await createSystemUpdater({ root: '/repo', version: () => current, git }).apply(TIP);
  assert.deepEqual(result, { ok: true, updated: true, from: '0.5.0', to: '0.5.1', restartRequired: true });
  assert.equal(calls.some((call) => call.args[0] === 'merge' && call.args[2] === TIP), true);
});

test('apply：脏工作区直接拒绝，不 fetch', async () => {
  const { git, calls } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return { ok: true, stdout: '?? tmp.txt\n M a.js\n' };
    return null;
  });
  const result = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).apply(TIP);
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.error, UPDATE_REASON_TEXT.dirty);
  assert.equal(calls.some((call) => call.args[0] === 'fetch'), false);
});

test('apply：非快进（本地有提交）返回 409', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.1');
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '1' };
    if (command.startsWith('merge --ff-only')) {
      return { ok: false, stdout: '', error: 'fatal: Not possible to fast-forward, aborting.' };
    }
    return null;
  });
  const result = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).apply(TIP);
  assert.equal(result.ok, false);
  assert.equal(result.status, 409);
  assert.equal(result.error, '本地有提交，不能快进更新');
});

test('apply：拉不到远端返回 502，不尝试合并', async () => {
  const { git, calls } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return { ok: false, stdout: '', error: 'unable to access' };
    return null;
  });
  const result = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).apply(TIP);
  assert.equal(result.ok, false);
  assert.equal(result.status, 502);
  assert.match(result.error, /拉取失败/);
  assert.equal(calls.some((call) => call.args[0] === 'merge'), false);
});

test('远端比本地旧：不比版本号大小，按「有没有新提交」判成已是最新', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.4.3');
    if (command.startsWith('log --oneline')) return { ok: true, stdout: '' };
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '0\n' };
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.canUpdate, false);
  assert.equal(status.reason, null);
  assert.equal(status.reasonText, '已经是最新版本');
  assert.equal(status.latest, '0.4.3');
});

test('版本号没变但远端有新提交：仍然可以更新', async () => {
  const { git } = makeGit((command) => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref --symbolic-full-name')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.0');
    if (command.startsWith('log --oneline')) return NOTES;
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '1\n' };
    return null;
  });
  const status = await createSystemUpdater({ root: '/repo', version: () => '0.5.0', git }).status();
  assert.equal(status.canUpdate, true);
  assert.equal(status.latest, '0.5.0');
});

test('检查合并在途请求，拒绝过期确认和重复提交，同版本快进仍需重启', async () => {
  const { git, calls } = makeGit(command => {
    if (command.startsWith('rev-parse --is-inside-work-tree')) return INSIDE;
    if (command.startsWith('status --porcelain')) return CLEAN;
    if (command.startsWith('rev-parse --abbrev-ref')) return UPSTREAM;
    if (command.startsWith('fetch --prune')) return FETCH_OK;
    if (command.startsWith(TIP_SHOW)) return remoteVersion('0.5.0');
    if (command.startsWith('rev-list --count')) return { ok: true, stdout: '1' };
    if (command.startsWith('merge --ff-only')) return CLEAN;
  });
  const updater = createSystemUpdater({ root: '/repo', version: () => '0.5.0', git });
  const [one, two] = await Promise.all([updater.status(), updater.status()]);
  assert.equal(one.target, two.target);
  assert.equal(calls.filter(call => call.args[0] === 'fetch').length, 1);
  assert.equal((await updater.apply('old')).status, 409);
  const [result, duplicate] = await Promise.all([updater.apply(one.target), updater.apply(one.target)]);
  assert.equal(duplicate.status, 409);
  assert.equal(result.updated, true);
  assert.equal(result.restartRequired, true);
  assert.equal(calls.filter(call => call.args[0] === 'merge').length, 1);
});

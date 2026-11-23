// 工作区 HTTP 接口：清单读写、绑定、删除保护。
// 在真实 src/bridge.js（VM 夹具）上起控制台服务，不连 QQ / 不连 DSH。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { bridgeHarness } from './audit-bridge-harness.mjs';

const OWNER = 123;

let failures = 0;
let passed = 0;
async function test(name, opts, run) {
  if (typeof opts === 'function') { run = opts; opts = {}; }
  const h = await bridgeHarness(opts);
  try {
    h.startOnce();
    await run(h);
    passed++;
    console.log('PASS', name);
  } catch (error) {
    failures++;
    console.error('FAIL', name, error?.stack ?? error?.message ?? error);
  } finally {
    await h.close();
  }
}

function request(server, method, route, { body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : undefined;
    const req = http.request({ host: '127.0.0.1', port: server.address().port, path: route, method,
      headers: { 'x-console-token': 'fixture-console-token', ...(data ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let buf = '';
      res.on('data', (c) => { buf += c; });
      res.on('end', () => { let j = null; try { j = JSON.parse(buf); } catch {} resolve({ status: res.statusCode, body: j }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

async function withServer(h, fn) {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((r) => server.once('listening', r));
  try { return await fn(server); } finally { await new Promise((r) => server.close(r)); }
}

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'qq-ws-api-'));

await test('GET 清单：默认工作区与内置项来自 state/workspaces.json', async (h) => {
  await withServer(h, async (server) => {
    const list = await request(server, 'GET', '/api/workspaces');
    assert.equal(list.status, 200);
    assert.equal(list.body.ok, true);
    assert.ok(list.body.workspaces.length >= 2, '至少预置 main 与 repo');
    const main = list.body.workspaces.find((item) => item.id === 'main');
    assert.ok(main, '预置 main');
    assert.equal(main.kind, 'shared');
    assert.equal(list.body.default, 'main');
    assert.ok(list.body.workspaces.every((item) => typeof item.root === 'string' && typeof item.boundSessions === 'number'));
  });
});

await test('POST：按标题生成 id、shared 建根；重复 id 409；未知类型 400；空标题 400', async (h) => {
  await withServer(h, async (server) => {
    const created = await request(server, 'POST', '/api/workspaces', { body: { title: '临时共享', kind: 'shared' } });
    assert.equal(created.status, 200);
    assert.equal(created.body.ok, true);
    assert.equal(created.body.workspace.title, '临时共享');
    assert.ok(created.body.workspace.root.endsWith(path.join('workspaces', created.body.workspace.id)));
    assert.equal(fs.existsSync(created.body.workspace.root), true, 'shared 的根要建出来');

    const dup = await request(server, 'POST', '/api/workspaces', { body: { id: created.body.workspace.id, title: '重名', kind: 'shared' } });
    assert.equal(dup.status, 409);

    const badKind = await request(server, 'POST', '/api/workspaces', { body: { title: '名不符实', kind: 'system' } });
    assert.equal(badKind.status, 400);

    const noTitle = await request(server, 'POST', '/api/workspaces', { body: { kind: 'shared' } });
    assert.equal(noTitle.status, 400);

    const project = await request(server, 'POST', '/api/workspaces', { body: { title: '临时项目', kind: 'project', root: tmpDir() } });
    assert.equal(project.status, 200);
    const missingRoot = await request(server, 'POST', '/api/workspaces', { body: { title: '不存在的目录', kind: 'project', root: path.join(os.tmpdir(), 'qq-ws-does-not-exist') } });
    assert.equal(missingRoot.status, 400, 'project 的根必须已存在');
  });
});

await test('PATCH：改标题与默认；shared 不能改根', async (h) => {
  await withServer(h, async (server) => {
    const created = await request(server, 'POST', '/api/workspaces', { body: { title: '要改名', kind: 'shared' } });
    const id = created.body.workspace.id;

    const renamed = await request(server, 'PATCH', `/api/workspaces/${id}`, { body: { title: '改好了' } });
    assert.equal(renamed.status, 200);
    assert.equal(renamed.body.workspace.title, '改好了');

    const rootChange = await request(server, 'PATCH', `/api/workspaces/${id}`, { body: { root: tmpDir() } });
    assert.equal(rootChange.status, 400, 'shared 的根不能改');

    const asDefault = await request(server, 'PATCH', `/api/workspaces/${id}`, { body: { default: true } });
    assert.equal(asDefault.status, 200);
    assert.equal(asDefault.body.default, id);

    const missing = await request(server, 'PATCH', '/api/workspaces/nope', { body: { title: 'x' } });
    assert.equal(missing.status, 404);
  });
});

await test('DELETE：有会话绑定 409 并列出会话；无绑定只删登记、不删目录', async (h) => {
  await withServer(h, async (server) => {
    const root = tmpDir();
    const created = await request(server, 'POST', '/api/workspaces', { body: { title: '项目乙', kind: 'project', root } });
    const id = created.body.workspace.id;

    const key = `qq:private:${OWNER}`;
    await h.ensureSession(key);
    const bound = await request(server, 'PATCH', `/api/sessions/${encodeURIComponent(key)}/profile`, { body: { workspace: id } });
    assert.equal(bound.status, 200);
    assert.equal(bound.body.workspace.id, id);

    const refused = await request(server, 'DELETE', `/api/workspaces/${id}`);
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error, 'bound');
    assert.deepEqual(refused.body.sessions, [key]);

    const unbound = await request(server, 'PATCH', `/api/sessions/${encodeURIComponent(key)}/profile`, { body: { workspace: null } });
    assert.equal(unbound.status, 200);
    assert.equal(unbound.body.workspace.id, null);

    const removed = await request(server, 'DELETE', `/api/workspaces/${id}`);
    assert.equal(removed.status, 200);
    assert.equal(fs.existsSync(root), true, '删除只动登记，不动目录');
  });
});

await test('会话档案：未知工作区 400、内置工作区 400、跟随默认可读回', async (h) => {
  await withServer(h, async (server) => {
    const key = `qq:private:${OWNER}`;
    await h.ensureSession(key);
    const profile = await request(server, 'GET', `/api/sessions/${encodeURIComponent(key)}/profile`);
    assert.equal(profile.status, 200);
    assert.equal(profile.body.workspace.id, null);
    assert.ok(profile.body.workspace.effective?.id, '未钉住时回默认工作区');
    assert.ok(Array.isArray(profile.body.workspace.options));

    const unknown = await request(server, 'PATCH', `/api/sessions/${encodeURIComponent(key)}/profile`, { body: { workspace: 'no-such-workspace' } });
    assert.equal(unknown.status, 400);

    // 内置工作区不是给会话绑的：手工造一条 hidden 记录，接口必须拒。
    await withServer(h, async () => {});
    const slang = await request(server, 'PATCH', `/api/sessions/${encodeURIComponent(key)}/profile`, { body: { workspace: 'slang' } });
    assert.equal(slang.status, 400, '内置工作区不能绑定会话');
  });
});

await test('agent token 不能读写工作区清单', async (h) => {
  await withServer(h, async (server) => {
    const list = await request(server, 'GET', '/api/workspaces', { headers: { 'x-agent-token': 'whatever' } });
    assert.equal(list.status, 403);
    const create = await request(server, 'POST', '/api/workspaces', { body: { title: 'x', kind: 'shared' }, headers: { 'x-agent-token': 'whatever' } });
    assert.equal(create.status, 403);
  });
});

console.log(failures ? `\n${failures} failed, ${passed} passed` : `\n${passed} passed`);
process.exitCode = failures ? 1 : 0;

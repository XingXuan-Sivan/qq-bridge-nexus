import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import http from 'node:http';

let failures = 0;
async function test(name, run, options) {
  const h = await bridgeHarness(options);
  try { await run(h); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
  finally { await h.close(); }
}
await test('同一会话连续模型失败只提醒一次，请求正常提交且重复日志汇总', async h => {
  h.setReady(true);
  const key='qq:private:123';
  let calls=0;
  const submit=()=>h.deliverPromptNow(key, '在吗', {wakeReason:'private'});
  h.api.sessions.prompt=async () => {
    calls++;
    return {result:{ok:false,error:{code:'INSUFFICIENT_BALANCE',message:'余额不足 token=privateValue'}}};
  };
  for (let i=0;i<3;i++) await submit();
  assert.equal(calls,3,'不能拦截接下来的正常请求');
  assert.equal(h.calls.outbound.length,1);
  assert.equal(String(h.calls.outbound[0].id),'123');
  assert.doesNotMatch(h.calls.outbound[0].text,/余额|私钥|token|INSUFFICIENT/);
  const failed=await h.logRows('model.error');
  assert.equal(failed.length,1);
  assert.doesNotMatch(JSON.stringify(failed),/privateValue/);
  h.api.sessions.prompt = async () => ({ result:{ok:true,value:{}} });
  assert.ok((await submit()).ok);
  const active = h.turns.get(key);
  assert.ok(active);
  await h.noteModelEnd(key,{kind:'error',error:{code:'HTTP_429'}},true);
  assert.equal(h.calls.outbound.length,1,'仅受理不能算恢复');
  await h.noteModelEnd(key,{kind:'completed'});
  assert.equal((await h.logRows('model.recovered')).length,1);
  await h.noteModelEnd(key,{kind:'error',error:{code:'HTTP_429'}},false);
  assert.equal(h.calls.outbound.length,1,'后台任务不发聊天提醒');
  await h.noteModelEnd(key,{kind:'error',error:{code:'HTTP_429'}},true);
  assert.equal(h.calls.outbound.length,2,'成功后的下一轮失败可以提醒');
});

await test('behavior is hot-read (changing it keeps the session); the session model is what retires it', async (h) => {
  // 旧的「换平台默认行为（defaultBehavior 档案）旧会话必须退役」随行为档案层删除：
  // 行为四组现在是桥接侧热读策略，不进执行体会话指纹（src/session/policy.mjs 的
  // 指纹只有 mode / preset / model）。仍然要退役的是指纹里那些量 —— 会话级模型。
  const before = await h.ensureSession('qq:private:123');
  assert.equal(h.calls.created.at(-1).agentPreset, 'bridge');
  h.setMode('reserved');
  assert.equal(h.triggerEventsOf('qq:private:123').probability, 0.1, '平台调度段改完立刻生效（热读）');
  assert.equal(await h.ensureSession('qq:private:123'), before, '改行为不退役会话');

  h.state.profiles['qq:private:123'] = { ...(h.state.profiles['qq:private:123'] ?? {}), model: { provider: 'fixture', model: 'model-a' } };
  const after = await h.ensureSession('qq:private:123');
  assert.notEqual(after, before, '换会话级模型要退役重建');
  assert.equal(h.calls.created.at(-1).agentPreset, 'bridge');
  assert.ok(h.calls.cancelled.includes(before));
});
await test('unavailable preset catalogue fails closed for QQ sessions', async (h) => {
  h.setPresets([]);
  assert.equal(h.resolvePresetName('missing', { strict: true }), '');
  await assert.rejects(h.ensureSession('qq:group:456'));
  assert.equal(h.calls.created.length, 0);
});
await test('session creation crossing a model change never accepts the stale session', async (h) => {
  const key = 'qq:private:123';
  let release;
  const original = h.api.sessions.create;
  h.api.sessions.create = async (params) => {
    const result = await original(params);
    await new Promise((resolve) => { release = resolve; });
    return result;
  };
  const pending = h.ensureSession(key);
  while (!release) await new Promise((resolve) => setImmediate(resolve));
  // 创建途中换掉指纹里的量（会话级模型）：对不上，新会话不得登记成当前映射。
  // （旧用例换的是平台默认行为；行为已退出指纹，见 src/session/policy.mjs。）
  h.state.profiles[key] = { ...(h.state.profiles[key] ?? {}), model: { provider: 'fixture', model: 'model-b' } };
  release();
  await assert.rejects(pending);
  assert.equal(h.state.sessions[key], undefined);
});
await test('queued send rechecks allowlist at actual transport time', async (h) => {
  const sending = h.sendToQQ('qq:group:456', 'fixture');
  // P1 起准入是全局名单：把被动轴清空成白名单，等价于「发送途中把会话移出白名单」。
  h.state.defaults.passive = { mode: 'allow', entries: [] };
  await sending;
  assert.equal(h.calls.outbound.length, 0);
});
await test('old prompt completion cannot delete replacement queue after reset', async (h) => {
  const release = [];
  h.api.sessions.prompt = async () => {
    await new Promise((resolve) => release.push(resolve));
    return { result: { ok: true, value: {} } };
  };
  const first = h.deliverPrompt('qq:group:456', 'first');
  while (release.length < 1) await new Promise((resolve) => setImmediate(resolve));
  h.drainPromptQueue('qq:group:456', 'reset');
  const second = h.deliverPrompt('qq:group:456', 'second');
  while (release.length < 2) await new Promise((resolve) => setImmediate(resolve));
  const replacement = h.promptQueues.get('qq:group:456');
  release[0](); await first;
  assert.equal(h.promptQueues.get('qq:group:456'), replacement);
  release[1](); await second;
});
await test('same-policy sessions are reused but legacy unlabelled sessions are replaced', async (h) => {
  const first = await h.ensureSession('qq:private:123');
  assert.equal(await h.ensureSession('qq:private:123'), first);
  delete h.state.sessionPolicies['qq:private:123'];
  assert.notEqual(await h.ensureSession('qq:private:123'), first);
});
await test('reset during model selection cannot return a detached session', async (h) => {
  h.api.sessions.selectModel = async () => {
    h.resetEpoch();
    return { result: { ok: true, value: { selected: {} } } };
  };
  await assert.rejects(h.ensureSession('qq:private:123'));
  assert.equal(h.state.sessions['qq:private:123'], undefined);
});
await test('malformed HTTP request targets return 400 without hanging', async (h) => {
  const server = h.startConsoleServer();
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  try {
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: 'http://[', method: 'GET' }, (response) => {
        response.resume(); response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(1500, () => request.destroy(new Error('request hung')));
      request.end();
    });
    assert.equal(status, 400);
  } finally { await new Promise((resolve) => server.close(resolve)); }
});
{ // 控制台重置路径必须与 retireSession 一样：清掉权限元数据并终止 DSH 侧排队的工作。
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const sessionId = await h.ensureSession('qq:private:123');
    assert.ok(h.calls.follows.includes(sessionId), '新建会话必须订阅事件流，否则收不到 turn 事件');
    assert.ok(h.state.sessionPolicies['qq:private:123'], 'policy should exist before reset');
    h.calls.cancelled.length = 0;
    const status = await new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/session/reset', method: 'POST',
        // v0.3.0：API 只认 x-console-token 请求头（?token= 只用于打开控制台页面）
        headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' } }, (response) => {
        response.resume();
        response.on('end', () => resolve(response.statusCode));
      });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('reset request hung')));
      request.end(JSON.stringify({ key: 'qq:private:123' }));
    });
    assert.equal(status, 200);
    assert.equal(h.state.sessions['qq:private:123'], undefined);
    assert.equal(h.state.sessionPolicies['qq:private:123'], undefined, 'policy must not be orphaned by reset');
    assert.ok(h.calls.cancelled.includes(sessionId), 'reset must stop the retired DSH session');
    assert.ok(h.calls.forgets.includes(sessionId), '退役会话必须退订事件流，否则每次重连都会重放整份快照');
    console.log('PASS console reset drops the session policy and stops the retired DSH session');
  } catch (error) { failures++; console.error('FAIL console reset cleanup:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
{ // 控制台改名：标题在桥接侧归一化（折叠空白、去控制字符、限长），只把结果交给 DSH 的 session.rename，
  // 桥接自己**不存**第二份标题——存了就会和 DSH 侧栏打架。
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const sessionId = await h.ensureSession('qq:private:123');
    const postRename = (payload) => new Promise((resolve, reject) => {
      const request = http.request({ host: '127.0.0.1', port: server.address().port, path: '/api/session/rename', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-console-token': 'fixture-console-token' } }, (response) => {
        let text = '';
        response.setEncoding('utf8');
        response.on('data', (chunk) => { text += chunk; });
        response.on('end', () => resolve({ status: response.statusCode, body: text ? JSON.parse(text) : null }));
      });
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('rename request hung')));
      request.end(JSON.stringify(payload));
    });
    assert.equal((await postRename({ key: 'qq:private:123', title: '   ' })).status, 400, '空标题必须 400');
    assert.equal((await postRename({ key: 'qq:private:123', title: 'x'.repeat(61) })).status, 400, '超过 60 字必须 400');
    assert.equal((await postRename({ key: 'qq:private:404', title: 'ok' })).status, 404, '不存在的会话必须 404');

    h.calls.cancelled.length = 0;
    const ok = await postRename({ key: 'qq:private:123', title: '  群聊·喵喵屋\n｜星苒  ' });
    assert.equal(ok.status, 200);
    const call = h.calls.renames.at(-1);
    assert.ok(call, 'rename must call DSH session.rename');
    assert.equal(call.sessionId, sessionId);
    assert.equal(call.title, '群聊·喵喵屋 ｜星苒', '换行与多余空白要折叠成单空格');
    assert.equal(ok.body.title, '群聊·喵喵屋 ｜星苒');
    console.log('PASS console rename normalizes the title and only asks DSH to rename');
  } finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
{
  const image = Buffer.from('89504e470d0a1a0a00000000', 'hex');
  let body;
  let fetchLimit;
  const h = await bridgeHarness({ globals: {
    safeFetchBuffer: async (_url, maxBytes) => { fetchLimit = maxBytes; return { buffer: image }; },
    validateFetchUrl: async () => { throw new Error('must fetch validated bytes instead of passing a URL'); },
    fetch: async (_url, init) => {
      body = JSON.parse(init.body);
      return { ok: true, json: async () => ({ status: 'ok', retcode: 0, data: { message_id: 1 } }) };
    },
  }, behavior: { sticker: { enabled: true, nudgeChance: 1 } } });
  try {
    await h.callStickerAct('sticker', 'send_sticker', { ref: 'fixture-sticker' }, { key: 'qq:group:456' });
    assert.equal(body.message.find((part) => part.type === 'image').data.file, 'base64://' + image.toString('base64'));
    assert.equal(fetchLimit, 10 * 1024 * 1024, '发送表情按平台档案行为字段 stickerMaxBytes（默认 10MB）限制下载大小');
    console.log('PASS sticker sending gives OneBot validated bytes, never a URL to refetch');
  } catch (error) { failures++; console.error('FAIL safe sticker sending:', error.message); }
  finally { await h.close(); }
}
await test('语音发送受素材开关与平台能力双重限制', async h => {
  assert.equal(h.canUseAudio(), false);
  h.cfg.media.audio.enabled = true;
  assert.equal(h.canUseAudio(), false);
  await assert.rejects(h.prepareAudio('qq:group:456', { file: '../outside.wav' }), /不存在|只能发/);
});

{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data, headers:response.headers }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const adminOnly = { 'x-console-token': 'fixture-console-token' };
    h.operatorReplies.note({role:'示例角色',text:'这本书好有趣。'});
    const local = await call('/api/ops/operator-replies','GET',adminOnly);
    assert.equal(JSON.parse(local.body).rows[0].text,'这本书好有趣。');
    assert.match(local.headers['cache-control'],/no-store/);
    assert.equal((await call('/api/ops/operator-replies','GET',{...adminOnly,'x-agent-call':'1'})).status,403);
    for (const [url,method,body] of [['/api/ops/operator-replies','GET'],['/api/ops/conversations','POST',{}],['/api/ops/logs/storage','POST',{}],['/api/ops/logs/query','POST',{limit:1}]]) {
      const r=await call(url,method,adminOnly,body);
      assert.equal(r.status,200,url+' '+r.body.slice(0,120));
      assert.equal(JSON.parse(r.body).ok,true);
      const denied=await call(url,method,{...adminOnly,'x-agent-token':'fixture-agent-token'},body);
      assert.equal(denied.status,403);
    }
    await h.handleIncoming('group',456,{ post_type:'message',message_type:'group',group_id:456,user_id:11,
      message_id:7755, sender:{nickname:'例子'}, message:[{type:'text',data:{text:'测试对话'}}] },h.cfg);
    await h.sendToQQ('qq:group:456', '测试回执');
    const transcript = await call('/api/ops/conversations','POST',adminOnly,{key:'qq:group:456'});
    assert.match(transcript.body,/测试对话/);
    assert.match(transcript.body,/测试回执/);
    const diagnostics = await call('/api/ops/logs/query','POST',adminOnly,{search:'测试对话'});
    assert.equal(JSON.parse(diagnostics.body).rows.length,0);
    const payload = JSON.parse((await call('/api/commands', 'GET', adminOnly)).body);
    const entry = payload.groups.find(item => item.enabled);
    assert.ok(entry);
    const update = await call('/api/commands', 'POST', adminOnly, { changes: [{ id: entry.id, enabled: false }] });
    assert.equal(update.status, 200, update.body);
    const saved = JSON.parse((await call('/api/commands', 'GET', adminOnly)).body);
    assert.equal(saved.groups.find(item => item.id === entry.id).enabled, false);
    const asAgent = { ...adminOnly, 'x-agent-token': 'fixture-agent-token' };
    const mustDeny = [
      ['GET', '/api/roles'], ['GET', '/api/roles/content?name=x'], ['GET', '/api/roles?x=1'],
      ['POST', '/api/roles/create'], ['POST', '/api/roles/update'],
      ['POST', '/api/roles/rename'], ['POST', '/api/roles/delete'],
      // 人格目录的写口：改名与单卡正文同样属于控制台管理面。
      ['POST', '/api/roles/rename'], ['GET', '/api/roles/content?name=x'],
      ['GET', '/api/platforms/registry/agent/dsh/models'], ['PATCH', '/api/platforms/registry/agent/dsh/config'],
      ['GET', '/api/platforms/registry'],
      ['GET', '/api/whitelist'], ['POST', '/api/whitelist'], ['POST', '/api/restart'],
      ['POST', '/api/console/token'], ['GET', '/api/role'], ['POST', '/api/role'],
      // 花多少钱是管理信息：价目表读口与写口都不能对 agent token 开放。
      ['GET', '/api/pricing'], ['PUT', '/api/pricing'], ['DELETE', '/api/pricing'],
    ];
    for (const [method, path] of mustDeny) {
      const res = await call(path, method, asAgent, method === 'POST' ? {} : undefined);
      assert.equal(res.status, 403, `${method} ${path} 必须对 agent token 拒绝，实际 HTTP ${res.status}`);
    }
    // 绕过尝试：路径穿越与重复斜杠在 URL 解析后仍需被拒
    for (const path of ['/api/roles/../roles', '/api//roles', '/api/./roles', '/api/roles/']) {
      const res = await call(path, 'GET', asAgent);
      assert.notEqual(res.status, 200, `${path} 不得绕过 agent token 限制（实际 HTTP ${res.status}）`);
    }
    // 允许面：AI 真正需要的只读接口不应被误伤
    const allowed = await call('/api/status', 'GET', asAgent);
    assert.equal(allowed.status, 200, '/api/status 应对 agent token 放行');
    // 同一批管理端点，管理员（仅控制台令牌）应可正常访问
    const adminOk = await call('/api/platforms/registry/agent/dsh/models', 'GET', adminOnly);
    assert.equal(adminOk.status, 200, '管理员应能访问模型目录读口');
    console.log('PASS agent token cannot reach persona/prompt/effort/whitelist admin endpoints');
  } catch (error) { failures++; console.error('FAIL agent token admin isolation:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}
// ── 控制台入口的传输层防护：Host 头 + 令牌定长比较 + /api/authorize/read 鉴权 ──
// 这三条都是「审计发现 → 加固」的结果，钉住它们以防以后被无意改回去。
{
  const h = await bridgeHarness();
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const port = server.address().port;
    const call = (path, method = 'GET', headers = {}, body) => new Promise((resolve, reject) => {
      const request = http.request(
        { host: '127.0.0.1', port, path, method, headers: { 'content-type': 'application/json', ...headers } },
        (response) => {
          let data = '';
          response.on('data', (chunk) => { data += chunk; });
          response.on('end', () => resolve({ status: response.statusCode, body: data }));
        },
      );
      request.on('error', reject);
      request.setTimeout(3000, () => request.destroy(new Error('request hung')));
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    const admin = { 'x-console-token': 'fixture-console-token' };

    // ① DNS rebinding 硬化：非本机 Host 一律拒绝（即使带着正确的控制台令牌）。
    // 注意 Host 必须走 headers（Node 会用 options.host 覆盖它，那样测不到伪造 Host）。
    const foreign = await call('/api/status', 'GET', { ...admin, host: 'evil.example.com:' + port });
    assert.equal(foreign.status, 403, `伪造 Host 必须被拒绝，实际 HTTP ${foreign.status}`);
    // 回环只认主机名、不看端口：本地反代（Host 不带端口）与端口转发（Host 端口与绑定端口不同）都必须放行。
    for (const host of ['127.0.0.1:1', 'localhost', '[::1]']) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 200, `Host=${host} 是本机，应被接受，实际 HTTP ${res.status}`);
    }
    // 合法的三个 Host 都要放行（127.0.0.1 / localhost / [::1] 加实际端口）
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]) {
      const res = await call('/api/status', 'GET', { ...admin, host });
      assert.equal(res.status, 200, `Host=${host} 应被接受，实际 HTTP ${res.status}`);
    }

    // ② 令牌比较必须是定长：错长度/错内容的令牌都不得通过（不能因为"前缀对"就放行）。
    // 注意 Node 的 HTTP 客户端会自动裁掉自定义头的首尾空白，所以"带尾空格"这一类
    // 必须用 ?token= 传（控制台本来就接受这种入口，它才是真实的攻击面）。
    for (const token of ['fixture-console-token-x', 'fixture-console-toke', 'FIXTURE-CONSOLE-TOKEN', 'fixture-console-token ']) {
      const res = await call(`/api/status?token=${encodeURIComponent(token)}`, 'GET');
      assert.equal(res.status, 401, `令牌「${token}」不得通过鉴权，实际 HTTP ${res.status}`);
    }
    const noHeader = await call('/api/status', 'GET');
    assert.equal(noHeader.status, 401, '不带令牌必须被拒绝');

    // ③ /api/authorize/read 不再接受空令牌（它曾对 agent 流量开放 ⇒ 成为免鉴权入口）。
    const noToken = await call('/api/authorize/read', 'POST', { ...admin, 'x-agent-token': 'x' }, { key: 'qq:group:456' });
    assert.equal(noToken.status, 403, '空会话令牌必须被拒绝');
    console.log('PASS console rejects foreign Host headers, non-exact tokens and token-less authorize/read');
  } catch (error) { failures++; console.error('FAIL console transport guards:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// 启动信息不能包含登录凭据。
{
  const lines = [];
  const captureConsole = { log: (...a) => lines.push(a.join(' ')), error: () => {} };
  const h = await bridgeHarness({ globals: { console: captureConsole } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    lines.push(...(await h.logRows('runtime')).map(row=>row.message));
    const text = lines.join('\n');
    // 地址是「一条记录」：标题行 + 制表符缩进的入口行，来自同一次输出。
    const addressBlocks = lines.filter((line) => line.includes('WebUI 地址：'));
    assert.equal(addressBlocks.length, 1, `地址块只该输出一次，实际 ${addressBlocks.length} 次`);
    assert.match(addressBlocks[0], /^WebUI 地址：\n\t内网：http:\/\/127\.0\.0\.1:\d+/, '标题行只有时钟与标签，内网行缩进一个制表符');
    assert.equal(lines.filter((line) => line.includes('?token=')).length, 0, '地址里不得带令牌');
    const tokenLines = lines.filter((line) => line.includes('控制台令牌保存在'));
    assert.equal(tokenLines.length, 1, `首次启动应单独打印一行令牌位置，实际 ${tokenLines.length} 行`);
    assert.ok(tokenLines[0].endsWith('state/console-token'));
    assert.ok(!text.includes('fixture-console-token'));
    console.log('PASS startup log prints one address line and one token line');
  } catch (error) { failures++; console.error('FAIL startup log prints one address line and one token line:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// 再次启动只报告令牌位置。
{
  const lines = [];
  const captureConsole = { log: (...a) => lines.push(a.join(' ')), error: () => {} };
  const h = await bridgeHarness({ globals: { console: captureConsole } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    lines.push(...(await h.logRows('runtime')).map(row=>row.message));
    const text = lines.join('\n');
    assert.match(text, /WebUI 地址：\n\t内网：http:\/\/127\.0\.0\.1:\d+/, '地址块任何时候都要有');
    const tokenLines = lines.filter((line) => line.includes('控制台令牌保存在'));
    assert.equal(tokenLines.length, 1, `同一令牌第二次启动只说存放位置，实际 ${tokenLines.length} 行`);
    assert.ok(tokenLines[0].endsWith('state/console-token'));
    assert.ok(!text.includes('fixture-console-token'), '第二次启动不得再出现令牌原文');
    console.log('PASS console never prints credential values');
  } catch (error) { failures++; console.error('FAIL console never prints credential values:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// 出站复检只针对「被改造过的文本」：桥接自产的告警、回执、定时消息本来就不走插件，
// 拿改造后的规则再卡一次，会让一条提到本机路径的提示被静默吞掉（调用方还以为发出去了）。
await test('未被改造的出站文本不复检敏感词', async (h) => {
  await h.sendToQQ('qq:group:456', '产物在 C:\\Users\\demo\\secret.txt');
  assert.equal(h.calls.outbound.length, 1, '没被改造的文本照发');
  assert.match(h.calls.outbound[0].text, /secret\.txt/);
});
await test('插件改造后注入的敏感文本仍被拦下', async (h) => {
  await h.sendToQQ('qq:group:456', '正常文本');
  assert.equal(h.calls.outbound.length, 0, '改造后的文本过不了复检');
}, {
  outboundTransform: ({ segments }) => ({
    segments: [...segments, { type: 'text', data: { text: 'C:\\Users\\demo\\secret.txt' } }],
    dropped: false,
    changedBy: 'fixture',
  }),
});

// 登记了多个公网入口时：内网一行；公网只有第一行带标签，其余行缩进对齐到第一个地址；
// 令牌仍然只有一行（首次启动）。
{
  const lines = [];
  const captureConsole = { log: (...a) => lines.push(a.join(' ')), error: () => {} };
  const h = await bridgeHarness({
    config: { access: { publicHosts: ['nexus.example.com:8443', 'proxy.example.com'], publicScheme: 'https' } },
    globals: { console: captureConsole },
  });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    lines.push(...(await h.logRows('runtime')).map(row=>row.message));
    const text = lines.join('\n');
    const blocks = lines.filter((line) => line.includes('WebUI 地址：'));
    assert.equal(blocks.length, 1, `地址块只该输出一次，实际 ${blocks.length} 次`);
    const blockRows = blocks[0].split('\n');
    assert.match(blockRows[0], /^WebUI 地址：$/, '标题行只有时钟与标签，不带地址');
    assert.match(blockRows[1], /^\t内网：http:\/\/127\.0\.0\.1:\d+$/, '内网行缩进一个制表符');
    const publicRows = blockRows.filter((line) => line.includes('公网：'));
    assert.equal(publicRows.length, 2, `两个公网入口各占一行，实际 ${publicRows.length} 行`);
    assert.ok(publicRows.every((line) => line.startsWith('\t公网：')), '每个公网入口都带标签且缩进一致');
    assert.equal(publicRows.filter((line) => line.includes('https://nexus.example.com:8443')).length, 1, '第一个入口要出现且只出现一次');
    assert.equal(publicRows.filter((line) => line.includes('https://proxy.example.com')).length, 1, '第二个入口要出现且只出现一次');
    assert.equal(lines.filter((line) => line.includes('控制台令牌保存在')).length, 1, '多个入口也只打印一行令牌');
    console.log('PASS startup log lists local and public addresses');
  } catch (error) { failures++; console.error('FAIL startup log lists local and public addresses:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

if (failures) process.exitCode = 1;

import assert from 'node:assert/strict';
import { bridgeHarness } from './audit-bridge-harness.mjs';
import http from 'node:http';
import crypto from 'node:crypto';

let failures = 0;
async function test(name, run, options) {
  const h = await bridgeHarness(options);
  try { await run(h); console.log('PASS', name); }
  catch (error) { failures++; console.error('FAIL', name, error.message); }
  finally { await h.close(); }
}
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
    // 回合契约：没有进行中的回合就没有发送许可，这里先开一轮再发。
    h.openTurn('qq:group:456');
    await h.callStickerAct('sticker', 'send_sticker', { ref: 'fixture-sticker' }, { key: 'qq:group:456' });
    assert.equal(body.message.find((part) => part.type === 'image').data.file, 'base64://' + image.toString('base64'));
    assert.equal(fetchLimit, 10 * 1024 * 1024, '发送表情按平台档案行为字段 stickerMaxBytes（默认 10MB）限制下载大小');
    console.log('PASS sticker sending gives OneBot validated bytes, never a URL to refetch');
  } catch (error) { failures++; console.error('FAIL safe sticker sending:', error.message); }
  finally { await h.close(); }
}
// ── 语音发送（AI 通道）的安全边界 ────────────────────────────────────────────
// 语音比文本更"重"（真的会说话、不可撤回），所以这里逐条钉住它的闸门：
// 来源只能是语音库、白名单必须命中、限流要生效、文件名审计要拦住本机路径。
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  // 默认出厂配置是 voice.enabled=false（AI 不能发语音）；这里显式打开，
  // 才能测"打开之后"的各项闸门。关闭时的行为单独在下面钉一条。
  const voiceOn = { socialV2: { voice: { enabled: true } } };
  const h = await bridgeHarness({ config: voiceOn });
  try {
    // 语音库 fixture：临时 config 的 ROOT 之下，voice.dir 默认 'audio'
    const audioDir = path.join(h.temp, 'audio');
    fs.mkdirSync(audioDir, { recursive: true });
    fs.writeFileSync(path.join(audioDir, 'hello.mp3'), Buffer.alloc(1024, 1));
    // 库外的文件（模拟"随便一个本地文件"）
    const outside = path.join(h.temp, 'outside-secret.mp3');
    fs.writeFileSync(outside, Buffer.alloc(1024, 1));

    const names = h.voiceLibrary().map((v) => v.name);
    assert.ok(names.includes('hello.mp3'), '语音库列出库内音频');
    assert.ok(!names.some((n) => n.includes(h.temp)), '语音库不返回绝对路径');

    // 1) AI 只能按语音库名字取文件
    const okPath = h.resolveVoicePathForV2('hello');
    assert.equal(okPath.path, path.join(audioDir, 'hello.mp3'), 'AI 省略扩展名也能命中语音库文件');

    // 2) 绝对路径默认被拒（防 prompt injection 拿任意本地文件外发）
    assert.throws(() => h.resolveVoicePathForV2(outside), /语音库|绝对路径/, 'AI 传库外绝对路径被拒');
    assert.throws(() => h.resolveVoicePathForV2('C:\\Windows\\Media\\Alarm01.wav'), /语音库|绝对路径/, 'AI 传系统绝对路径被拒');

    // 3) 远程/内联来源被拒（体积与来源都不可控）
    for (const bad of ['https://example.com/a.mp3', 'base64://AAAA', 'data:audio/mp3;base64,AAAA']) {
      assert.throws(() => h.resolveVoicePathForV2(bad), /不接受|只能/, `AI 传 ${bad.split(':')[0]} 来源被拒`);
    }

    // 4) 真发一条（虚拟网关）：必须是 record 段、且 file 指向库内文件
    // 回合契约：没有进行中的回合就没有发送许可，这里先开一轮再发。
    h.openTurn('qq:group:456');
    const sent = await h.sendVoiceForV2('qq:group:456', 'hello.mp3', { readback: false });
    const call = h.calls.http.find((c) => c.url.endsWith('/send_group_msg'));
    assert.ok(call, '语音走 send_group_msg');
    assert.equal(call.body.group_id, 456, '语音发给正确群');
    assert.equal(call.body.message.length, 1, '语音只发一个段');
    assert.equal(call.body.message[0].type, 'record', '段类型是 record');
    assert.equal(call.body.message[0].data.file, path.join(audioDir, 'hello.mp3'), 'record 段指向库内绝对路径');
    assert.equal(sent.messageId, 9001, '返回网关 message_id');
    assert.equal(sent.readback, null, '显式关掉回读时不调 fetch_ptt_text');

    // 5) 落地校验：默认用 get_msg 回读确认这条消息真的带 record 段
    const h2 = await bridgeHarness({ config: voiceOn });
    try {
      const dir2 = path.join(h2.temp, 'audio');
      fs.mkdirSync(dir2, { recursive: true });
      fs.writeFileSync(path.join(dir2, 'hi.mp3'), Buffer.alloc(512, 1));
      h2.openTurn('qq:group:456');
      const sent2 = await h2.sendVoiceForV2('qq:group:456', 'hi.mp3');
      // 注意：这些对象来自 vm realm，deepEqual 会因原型不同而失败 → 逐字段断言
      assert.equal(sent2.verification?.confirmed, true, '默认回读 get_msg 确认 record 段');
      assert.equal(sent2.verification?.duration, 3, '回读到语音时长');
      // 校验结果**不能**把源文件路径回传给 AI（私聊 get_msg 会把本机路径塞进 record.url）
      assert.equal(sent2.verification?.file, undefined, '校验结果不回传文件路径（防路径泄露进模型上下文）');
      assert.ok(h2.calls.http.some((c) => c.url.endsWith('/get_msg')), '校验走 get_msg');
      assert.equal(sent2.readback, null, '默认不索取转写（自己发的语音没有转写）');
      // 关掉校验时不发 get_msg
      const h2b = await bridgeHarness({ config: voiceOn });
      try {
        const dir2b = path.join(h2b.temp, 'audio');
        fs.mkdirSync(dir2b, { recursive: true });
        fs.writeFileSync(path.join(dir2b, 'hi.mp3'), Buffer.alloc(512, 1));
        h2b.openTurn('qq:group:456');
        const sent2b = await h2b.sendVoiceForV2('qq:group:456', 'hi.mp3', { verify: false });
        assert.equal(sent2b.verification, null, 'verify=false 时不做回读校验');
        assert.ok(!h2b.calls.http.some((c) => c.url.endsWith('/get_msg')), 'verify=false 时不发 get_msg');
      } finally { await h2b.close(); }
    } finally { await h2.close(); }

    // 6) 文件名审计：含本机路径特征的名字不许外发。
    //    resolveVoicePathForV2 允许绝对路径的"文件名形态"由 allowAbsolutePath 管；
    //    这里直接喂一个**看起来就像本机路径**的名字，验证审计层会拦下来。
    await assert.rejects(
      () => h.sendVoiceForV2('qq:group:456', 'C:\\Users\\somebody\\secret-voice.mp3', { readback: false }),
      /敏感信息|语音库|绝对路径/,
      '文件名含本机路径特征被审计/来源校验拦截'
    );

    // 7) 限流：语音额度独立计数，超限拒绝
    const h3 = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, maxPerMinute: 1, maxPerHour: 2 } } } });
    try {
      const dir3 = path.join(h3.temp, 'audio');
      fs.mkdirSync(dir3, { recursive: true });
      fs.writeFileSync(path.join(dir3, 'a.mp3'), Buffer.alloc(512, 1));
      h3.openTurn('qq:group:456');
      await h3.sendVoiceForV2('qq:group:456', 'a.mp3', { readback: false });
      await assert.rejects(
        () => h3.sendVoiceForV2('qq:group:456', 'a.mp3', { readback: false }),
        /频率超限|每分钟/,
        '同一分钟内第二条语音被限流（每分钟 1 条）'
      );
      // 额度只在发出后才记账：参数错误不应吃掉配额
      const h4 = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, maxPerMinute: 1, maxPerHour: 2 } } } });
      try {
        const dir4 = path.join(h4.temp, 'audio');
        fs.mkdirSync(dir4, { recursive: true });
        fs.writeFileSync(path.join(dir4, 'a.mp3'), Buffer.alloc(512, 1));
        h4.openTurn('qq:group:456');
        await assert.rejects(() => h4.sendVoiceForV2('qq:group:456', 'nope.mp3'), /找不到/, '不存在的音频被拒');
        // 失败没有消耗额度 → 紧接着真发一条应当成功
        const ok2 = await h4.sendVoiceForV2('qq:group:456', 'a.mp3', { readback: false });
        assert.equal(ok2.messageId, 9001, '失败不吃额度：随后发送成功');
      } finally { await h4.close(); }
    } finally { await h3.close(); }

    // 8) 语音功能总开关关闭时，**AI 通道**彻底拒绝
    const h5 = await bridgeHarness({ config: { socialV2: { voice: { enabled: false } } } });
    try {
      await assert.rejects(() => h5.sendVoiceForV2('qq:group:456', 'a.mp3'), /已关闭/, 'voice.enabled=false 时 AI 通道拒绝发送');
    } finally { await h5.close(); }

    // 9) 但**操作者通道**不受这个开关影响：否则"默认不启用"会变成"连手动试发都做不了"
    const h6 = await bridgeHarness({ config: { socialV2: { voice: { enabled: false } } } });
    try {
      const dir6 = path.join(h6.temp, 'audio');
      fs.mkdirSync(dir6, { recursive: true });
      fs.writeFileSync(path.join(dir6, 'a.mp3'), Buffer.alloc(512, 1));
      const sent6 = await h6.sendVoiceV2('qq:group:456', path.join(dir6, 'a.mp3'), { guard: false, audit: true });
      assert.equal(sent6.messageId, 9001, 'voice.enabled=false 时操作者仍能发（AI 开关不该封死手动路径）');
    } finally { await h6.close(); }

    // 10) 音量：倍数会传给音频处理，并原样回报给调用方
    const h7 = await bridgeHarness({ config: voiceOn });
    try {
      const dir7 = path.join(h7.temp, 'audio');
      fs.mkdirSync(dir7, { recursive: true });
      fs.writeFileSync(path.join(dir7, 'a.mp3'), Buffer.alloc(512, 1));
      h7.openTurn('qq:group:456');
      const loud = await h7.sendVoiceV2('qq:group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true, audio: { volume: 2.5 } });
      assert.equal(loud.volume, 2.5, '音量倍数透传到音频处理');
      assert.equal(loud.audioMode, 'volume', 'mode 标为 volume');
      assert.match(loud.audioProcessing, /250%/, '处理说明含百分比');
      const normal = await h7.sendVoiceV2('qq:group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true });
      assert.equal(normal.audioMode, 'original', '不传音量时保持原样（不转码）');
      assert.equal(normal.audioProcessing, '原始音量', '原样时说明为"原始音量"');
      const smart = await h7.sendVoiceV2('qq:group:456', path.join(dir7, 'a.mp3'), { guard: false, audit: true, audio: { normalize: true, loudness: 'loud' } });
      assert.equal(smart.audioMode, 'loudnorm', '智能音量 mode=loudnorm');
      assert.match(smart.audioProcessing, /-13/, '智能音量按档位给出目标 LUFS');
      // 非法音量必须被拦下（而不是把奇怪的值丢给 ffmpeg）
      await assert.rejects(
        () => h7.sendVoiceForV2('qq:group:456', 'a.mp3', { verify: false, audio: { volume: 99 } }),
        /0\.1~4/,
        '越界音量被拒'
      );
      await assert.rejects(
        () => h7.sendVoiceForV2('qq:group:456', 'a.mp3', { verify: false, audio: { normalize: true, loudness: 'nope' } }),
        /未知的响度档位/,
        '未知响度档位被拒'
      );
    } finally { await h7.close(); }

    console.log('PASS voice sending enforces library-only source, whitelist, budget, name audit and volume');
  } catch (error) { failures++; console.error('FAIL voice sending guards:', error.message); }
  finally { await h.close(); }
}

// ── 语音路径：allowAbsolutePath 不再放宽 AI 通道（任意本机音频外发）────────────
// 审计发现：开关打开时 resolveVoicePathForV2 会把 AI 给的绝对路径直接交给
// resolveAudioSource 解析，于是群友用提示注入就能让 AI 把本机任意音频（< 20MB）
// 发到群里；而 inspectAudio 在 ffprobe 不可用时对任何文件都放行。
// 现在即使开了开关，绝对路径也必须落在语音库目录之内。
{
  const fs = await import('node:fs');
  const path = await import('node:path');
  const h = await bridgeHarness({ config: { socialV2: { voice: { enabled: true, allowAbsolutePath: true, maxPerMinute: 50, maxPerHour: 50 } } } });
  try {
    const libraryDir = path.join(h.temp, 'audio');
    const outsideDir = path.join(h.temp, 'outside');
    fs.mkdirSync(libraryDir, { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
    fs.writeFileSync(path.join(libraryDir, 'inside.mp3'), Buffer.alloc(512, 1));
    const outsideFile = path.join(outsideDir, 'secret.mp3');
    fs.writeFileSync(outsideFile, Buffer.alloc(512, 2));

    // 库外的绝对路径必须被拒绝（即使 allowAbsolutePath=true）
    await assert.rejects(
      () => h.sendVoiceForV2('qq:group:456', outsideFile, { readback: false }),
      /语音库/,
      'allowAbsolutePath=true 时库外绝对路径仍必须被拒绝'
    );
    // 相对穿越同样必须被拒绝
    await assert.rejects(
      () => h.sendVoiceForV2('qq:group:456', path.join('..', 'outside', 'secret.mp3'), { readback: false }),
      /语音库|\.\./,
      '相对路径穿越必须被拒绝'
    );
    // 库内的绝对路径应当仍然可用（开关的合理用途）
    h.openTurn('qq:group:456');
    const inside = await h.sendVoiceForV2('qq:group:456', path.join(libraryDir, 'inside.mp3'), { readback: false });
    assert.equal(inside.messageId, 9001, '库内绝对路径仍可发送');
    console.log('PASS voice absolute paths stay confined to the library even when allowAbsolutePath is on');
  } catch (error) { failures++; console.error('FAIL voice library confinement:', error.message); }
  finally { await h.close(); }
}

// agent token 默认拒绝：MCP 的 v2 工具同时携带 x-console-token 与 x-agent-token，
// 因此仅靠控制台令牌挡不住 QQ 群里的 AI。人格/提示词/思考强度/白名单/重启等管理端点
// 必须对 agent token 一律 403，否则 AI 能改写自己的系统提示词或给自己提权。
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
    const adminOnly = { 'x-console-token': 'fixture-console-token' };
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

// 启动日志：内网、公网各一行，令牌不拼进地址，只在「这个令牌第一次出现」时单独打一行。
//
// 令牌行走 log()，所以这里断言它没被 redactSensitiveText 抹成 ***——「令牌」不在凭据
// 关键字里是对的，一旦将来有人把它加进去，屏幕上就再也抄不到令牌了。
{
  const lines = [];
  const captureConsole = { log: (...a) => lines.push(a.join(' ')), error: () => {} };
  const h = await bridgeHarness({ globals: { console: captureConsole } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const text = lines.join('\n');
    // 地址是「一条记录」：标题行 + 制表符缩进的入口行，来自同一次输出。
    const addressBlocks = lines.filter((line) => line.includes('WebUI 地址：'));
    assert.equal(addressBlocks.length, 1, `地址块只该输出一次，实际 ${addressBlocks.length} 次`);
    assert.match(addressBlocks[0], /^\d{2}:\d{2}:\d{2} \[bridge\] WebUI 地址：\n\t内网：http:\/\/127\.0\.0\.1:\d+/, '标题行只有时钟与标签，内网行缩进一个制表符');
    assert.equal(lines.filter((line) => line.includes('?token=')).length, 0, '地址里不得带令牌');
    const tokenLines = lines.filter((line) => line.includes('控制台令牌：'));
    assert.equal(tokenLines.length, 1, `首次启动应单独打印一行令牌，实际 ${tokenLines.length} 行`);
    assert.match(tokenLines[0], /控制台令牌：fixture-console-token（保存在 state\/console-token）$/, '首次给完整令牌并说明存放位置，不能被脱敏成 ***');
    console.log('PASS startup log prints one address line and one token line');
  } catch (error) { failures++; console.error('FAIL startup log prints one address line and one token line:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

// 同一个令牌的下一次启动（标记文件已就位）不再打印令牌，但地址行照旧。
{
  const fingerprint = crypto.createHash('sha256').update('fixture-console-token').digest('hex').slice(0, 16);
  const lines = [];
  const captureConsole = { log: (...a) => lines.push(a.join(' ')), error: () => {} };
  const h = await bridgeHarness({ files: { 'state/console-entry-shown': fingerprint }, globals: { console: captureConsole } });
  const server = h.startConsoleServer();
  try {
    if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
    const text = lines.join('\n');
    assert.match(text, /WebUI 地址：\n\t内网：http:\/\/127\.0\.0\.1:\d+/, '地址块任何时候都要有');
    const tokenLines = lines.filter((line) => line.includes('控制台令牌：'));
    assert.equal(tokenLines.length, 1, `同一令牌第二次启动只说存放位置，实际 ${tokenLines.length} 行`);
    assert.match(tokenLines[0], /控制台令牌：保存在 state\/console-token$/, '第二次只给路径');
    assert.ok(!text.includes('fixture-console-token'), '第二次启动不得再出现令牌原文');
    console.log('PASS console token is printed once per token');
  } catch (error) { failures++; console.error('FAIL console token is printed once per token:', error.message); }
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
    const text = lines.join('\n');
    const blocks = lines.filter((line) => line.includes('WebUI 地址：'));
    assert.equal(blocks.length, 1, `地址块只该输出一次，实际 ${blocks.length} 次`);
    const blockRows = blocks[0].split('\n');
    assert.match(blockRows[0], /^\d{2}:\d{2}:\d{2} \[bridge\] WebUI 地址：$/, '标题行只有时钟与标签，不带地址');
    assert.match(blockRows[1], /^\t内网：http:\/\/127\.0\.0\.1:\d+$/, '内网行缩进一个制表符');
    const publicRows = blockRows.filter((line) => line.includes('公网：'));
    assert.equal(publicRows.length, 2, `两个公网入口各占一行，实际 ${publicRows.length} 行`);
    assert.ok(publicRows.every((line) => line.startsWith('\t公网：')), '每个公网入口都带标签且缩进一致');
    assert.equal(publicRows.filter((line) => line.includes('https://nexus.example.com:8443')).length, 1, '第一个入口要出现且只出现一次');
    assert.equal(publicRows.filter((line) => line.includes('https://proxy.example.com')).length, 1, '第二个入口要出现且只出现一次');
    assert.equal(lines.filter((line) => line.includes('控制台令牌：')).length, 1, '多个入口也只打印一行令牌');
    console.log('PASS startup log lists local and public addresses');
  } catch (error) { failures++; console.error('FAIL startup log lists local and public addresses:', error.message); }
  finally { await new Promise((resolve) => server.close(resolve)); await h.close(); }
}

if (failures) process.exitCode = 1;

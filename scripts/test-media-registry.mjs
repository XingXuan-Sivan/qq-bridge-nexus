import { mediaRefFromSegment } from '../src/user-side/adapters/qq/media-ref.mjs';
// #3 媒体载体与注册表：开放词表、四个注册点、策略收敛，以及 MediaRef 的段归一化。
import assert from 'node:assert/strict';
import test from 'node:test';
import { KNOWN_MEDIA_KINDS, hasReference, makeMediaRef } from '../src/media/types.mjs';
import { createMediaRegistry } from '../src/media/registry.mjs';

function plainRegistry() {
  return createMediaRegistry();
}

test('MediaRef：只留真有值的字段，引用与元数据分离', () => {
  const ref = makeMediaRef({
    kind: 'image',
    origin: 'qq',
    ref: { url: 'https://example.com/a.png', file: '', stickerId: null, faceId: 12 },
    mime: 'image/png',
    bytes: 0,
    width: 640.6,
    summary: '[动画表情]',
  });
  assert.deepEqual(ref, {
    kind: 'image',
    origin: 'qq',
    ref: { url: 'https://example.com/a.png', faceId: '12' },
    mime: 'image/png',
    width: 641,
    summary: '[动画表情]',
  });
  assert.equal(hasReference(ref), true);
  assert.equal(hasReference(makeMediaRef({ kind: 'image' })), false);
  assert.throws(() => makeMediaRef({ kind: '' }), /kind 不能为空/);
});

test('段归一化：图片/表情/系统表情/视频/语音/文件六种，其它段返回 null', () => {
  const image = mediaRefFromSegment({ type: 'image', data: { url: 'u', file: 'f.jpg', sub_type: 0, summary: '[图片]' } }, { origin: 'qq' });
  assert.equal(image.kind, 'image');
  assert.equal(image.origin, 'qq');
  assert.equal(image.summary, '[图片]');

  // 商城表情走的是 image 段，靠 emoji_id 区分 —— 不能只看段名。
  const sticker = mediaRefFromSegment({ type: 'image', data: { file: '68-abc.gif', emoji_id: '6858fce8', emoji_package_id: 249061, key: 'k' } });
  assert.equal(sticker.kind, 'sticker');
  assert.equal(sticker.ref.emojiId, '6858fce8');
  assert.equal(sticker.ref.packageId, '249061');

  // 动画表情（sub_type=1）同样是表情。
  assert.equal(mediaRefFromSegment({ type: 'image', data: { file: 'x.jpg', sub_type: 1 } }).kind, 'sticker');

  // 出站方向：核心自己发的贴纸段（图在手上的那张）也要能认出来。
  const outboundSticker = mediaRefFromSegment({ type: 'sticker', data: { file: 'base64://x', summary: '吃瓜' } });
  assert.equal(outboundSticker.kind, 'sticker');
  assert.equal(outboundSticker.summary, '吃瓜');
  assert.equal(outboundSticker.ref.file, 'base64://x');

  const mface = mediaRefFromSegment({ type: 'mface', data: { emoji_id: 'ab', url: 'https://cdn/x.gif', summary: '[doge]' } });
  assert.equal(mface.kind, 'sticker');
  assert.equal(mface.ref.url, 'https://cdn/x.gif');

  const face = mediaRefFromSegment({ type: 'face', data: { id: 178, summary: '微笑' } });
  assert.equal(face.kind, 'face');
  assert.equal(face.ref.faceId, '178');

  assert.deepEqual(mediaRefFromSegment({ type: 'video', data: { file: 'v.mp4', url: 'https://v' } }).kind, 'video');
  assert.equal(mediaRefFromSegment({ type: 'record', data: { file: 'a.amr' } }).kind, 'audio', 'record 是平台词，中立层只认 audio');
  const file = mediaRefFromSegment({ type: 'file', data: { file: '报告.pdf', file_size: 2048, name: '报告' } });
  assert.equal(file.kind, 'file');
  assert.equal(file.name, '报告');
  assert.equal(file.bytes, 2048);

  assert.equal(mediaRefFromSegment({ type: 'text', data: { text: 'hi' } }), null);
  assert.equal(mediaRefFromSegment(null), null);
});

test('注册表：内置七个 kind，重复注册与非法声明当场报错', () => {
  const registry = plainRegistry();
  for (const kind of KNOWN_MEDIA_KINDS) assert.equal(registry.knows(kind), true, kind);
  assert.throws(() => registry.registerKind({ id: 'image' }), /已经注册过/);
  assert.throws(() => registry.registerResolver({ id: 'x', kinds: [], resolve: () => ({}) }), /kinds 必须是非空数组/);
  assert.throws(() => registry.registerResolver({ id: 'x', kinds: ['image'] }), /resolve 必须是函数/);
  assert.throws(() => registry.registerTransformer({ id: 'x', kinds: ['image'], run: () => ({}) }), /strategy/);
  assert.throws(() => registry.registerRenderer({ agent: 'dsh', kinds: ['image'] }), /render 必须是函数/);
  registry.registerResolver({ id: 'r1', kinds: ['image'], resolve: () => ({}) });
  assert.throws(() => registry.registerResolver({ id: 'r1', kinds: ['image'], resolve: () => ({}) }), /已经注册过/);
});

test('注册表：策略按越直接越优先收敛，且未知 kind 仍能落到地址档', () => {
  const registry = plainRegistry();
  assert.deepEqual(registry.strategiesFor('image'), ['address', 'hint']);

  registry.registerRenderer({ agent: 'dsh', kinds: ['image'], render: () => ({}) });
  registry.registerTransformer({ id: 'whisper', kinds: ['audio'], strategy: 'transcribe', run: () => ({}) });
  assert.deepEqual(registry.strategiesFor('image', 'dsh'), ['direct', 'address', 'hint']);
  assert.deepEqual(registry.strategiesFor('audio', 'dsh'), ['transcribe', 'address', 'hint']);

  // 可用性为假的组件不参与策略：装了转写但没配端点，就等于没有。
  registry.registerTransformer({ id: 'frames', kinds: ['video'], strategy: 'frames', available: () => false, run: () => ({}) });
  assert.deepEqual(registry.strategiesFor('video', 'dsh'), ['address', 'hint']);

  // 核心不认识的 kind 不报错，走通配 renderer 或给地址。
  assert.deepEqual(registry.strategiesFor('hologram', 'dsh'), ['address', 'hint']);
  registry.registerRenderer({ agent: 'dsh', kinds: '*', render: () => ({}) });
  assert.deepEqual(registry.strategiesFor('hologram', 'dsh'), ['direct', 'address', 'hint']);
});

test('注册表：resolver/renderer 选择遵守 kind 与 agent，注销后立即失效', () => {
  const registry = plainRegistry();
  const plain = registry.registerResolver({ id: 'http', kinds: ['image'], resolve: () => ({}) });
  assert.equal(registry.resolverFor('image').id, 'http');
  plain();
  assert.equal(registry.resolverFor('image'), null);

  const dsh = registry.registerRenderer({ agent: 'dsh', kinds: ['image'], render: () => ({}) });
  const any = registry.registerRenderer({ agent: '*', kinds: ['image'], render: () => ({}) });
  assert.equal(registry.rendererFor('image', 'dsh').agent, 'dsh');
  assert.equal(registry.rendererFor('image', 'acp').agent, '*');
  dsh();
  assert.equal(registry.rendererFor('image', 'dsh').agent, '*');
  any();
  assert.equal(registry.rendererFor('image', 'dsh'), null);
});

test('注册表：同一策略的多个实现按配置清单优先，点名的都不可用时不换人', () => {
  const registry = plainRegistry();
  registry.registerTransformer({ id: 'whisper', kinds: ['audio'], strategy: 'transcribe', run: () => ({ text: 'whisper' }) });
  registry.registerTransformer({ id: 'local', kinds: ['audio'], strategy: 'transcribe', run: () => ({ text: 'local' }) });

  // 同优先级按组件 ID 稳定排序。
  assert.equal(registry.transformerFor('audio', 'transcribe').id, 'local');
  // 清单点名 whisper，就按清单走。
  assert.equal(registry.transformerFor('audio', 'transcribe', ['whisper']).id, 'whisper');
  // 清单里有不认识 / 不匹配的 id 时跳过，继续往后找。
  assert.equal(registry.transformerFor('audio', 'transcribe', ['nope', 'local']).id, 'local');
  // 点名的都不可用时返回 null，绝不悄悄换成用户没选的组件。
  assert.equal(registry.transformerFor('audio', 'transcribe', ['nope']), null);
});

test('注册表：describeAll 给控制台用的清单不外泄函数', () => {
  const registry = plainRegistry();
  registry.registerResolver({ id: 'qq', kinds: ['image'], resolve: () => ({}) });
  registry.registerTransformer({ id: 'whisper', kinds: ['record'], strategy: 'transcribe', available: () => false, run: () => ({}) });
  registry.registerRenderer({ agent: 'dsh', kinds: ['image'], render: () => ({}) });
  const all = registry.describeAll();
  assert.equal(all.kinds.length, KNOWN_MEDIA_KINDS.length);
  assert.deepEqual(all.resolvers, [{ id: 'qq', kinds: ['image'], available: true }]);
  assert.deepEqual(all.transformers, [{ id: 'whisper', kinds: ['record'], strategy: 'transcribe', produces: 'text', available: false }]);
  assert.deepEqual(all.renderers, [{ agent: 'dsh', kinds: ['image'], modalities: ['image'], available: true, limits: null }]);
  assert.equal(JSON.stringify(all).includes('function'), false);
});

test('注册表：renderer 没声明 modalities 时按 kinds 推断，声明了就以声明为准', () => {
  const inferred = plainRegistry();
  inferred.registerRenderer({ agent: 'dsh', kinds: ['image', 'sticker'], render: () => ({}) });
  assert.deepEqual(inferred.describeAll().renderers[0].modalities, ['image']);
  assert.equal(inferred.rendererFor('image', 'dsh').agent, 'dsh');

  // 声明了 modalities 就按声明走：只收图片的执行体不能算「收视频」。
  const narrow = plainRegistry();
  narrow.registerRenderer({ agent: 'acp', kinds: ['video'], modalities: ['image'], render: () => ({}) });
  assert.equal(narrow.rendererFor('video', 'acp'), null);

  // 通配 modality 表示「所有模态都能直入」。
  const omni = plainRegistry();
  omni.registerRenderer({ agent: 'omni', kinds: ['video'], modalities: ['*'], render: () => ({}) });
  assert.equal(omni.rendererFor('video', 'omni').agent, 'omni');
});

test('注册表：transformer 的 produces 只认 text/image，非法值直接报错', () => {
  const registry = plainRegistry();
  assert.throws(
    () => registry.registerTransformer({ id: 'bad', kinds: ['video'], strategy: 'extract', produces: 'frames', run: () => ({}) }),
    /produces/,
  );
  registry.registerTransformer({ id: 'ok', kinds: ['video'], strategy: 'extract', produces: 'image', run: () => ({}) });
  assert.equal(registry.describeAll().transformers[0].produces, 'image');
});

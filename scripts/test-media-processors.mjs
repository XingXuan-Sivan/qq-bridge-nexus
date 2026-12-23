import test from 'node:test';
import assert from 'node:assert/strict';
import { createMediaRegistry } from '../src/media/registry.mjs';

test('媒体处理器按操作和类型组合，生成器可复用，优先级、大小与卸载生效', async () => {
  const registry = createMediaRegistry();
  const input = { kind: 'audio', bytes: Buffer.from('abc') };
  const install = (owner, priority, run) => registry.install(owner, [{ type: 'processor',
    definition: { id: 'normalize', operation: 'prepare', priority, kinds: ['audio'], run } }]);
  const remove = install('base', 0, ({ bytes }) => ({ bytes }));
  const undo = install('extra', 1, async ({ next }) => ({ bytes: Buffer.concat([(await next()).bytes, Buffer.from('!')]) }));
  registry.install('voice', [{ type: 'generator', definition: { id: 'make', kinds: ['audio'],
    run: ({ process }) => process('prepare', input) } }]);
  assert.equal((await registry.generatorFor('voice.make').run({})).bytes.toString(), 'abc!');
  await assert.rejects(registry.processBytes('prepare', input, { maxBytes: 3 }), /结果/);
  await assert.rejects(registry.processBytes('prepare', input, { maxBytes: 2 }), /输入/);
  await assert.rejects(registry.processBytes('prepare', { ...input, kind: 'video' }), /没有/);
  undo();
  assert.deepEqual((await registry.processBytes('prepare', input)).bytes, input.bytes);
  remove();
  await assert.rejects(registry.processBytes('prepare', input), /没有/);
  const started = Promise.withResolvers();
  const stop = install('pending', 1, () => new Promise(() => started.resolve()));
  const result = registry.processBytes('prepare', input);
  await started.promise;
  stop();
  await assert.rejects(result, { name: 'AbortError' });
});

test('等待目标处理器的异步检测，不探测无关组件', async () => {
  let unrelated = 0;
  const entry = { id: 'sample', operation: 'decode', kinds: ['file'], available: async () => true, run: ({ bytes }) => ({ bytes }) };
  const registry = createMediaRegistry({ processors: [entry,
    { ...entry, operation: 'other', id: 'other', available: () => ++unrelated }] });
  const result = await registry.processBytes('decode', { kind: 'file', bytes: Buffer.from('ok') });
  assert.equal(result.bytes.toString(), 'ok');
  assert.equal(unrelated, 0);
});

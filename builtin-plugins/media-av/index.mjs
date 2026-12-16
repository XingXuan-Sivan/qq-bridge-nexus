import { createRuntime } from './runtime.mjs';
import { framesTransformer } from './frames.mjs';
import { prepareAudio } from './audio.mjs';
import { converters } from './convert.mjs';

export function activate(ctx) {
  const runtime = createRuntime(ctx.state.directory, ctx.config);
  const available = () => Boolean(runtime.tools());
  let running = 0;
  const limited = handler => async input => {
    if (running >= 2) throw new Error('音视频处理繁忙，请稍后重试');
    const tools = runtime.tools();
    if (!tools) throw new Error('音视频工具暂不可用');
    running++;
    try { return await handler(input, tools, ctx.config); }
    finally { running--; }
  };
  const frames = framesTransformer({ tools: runtime.tools, settings: ctx.config });
  ctx.media.transformer({ ...frames, run: limited(frames.run) });
  const processors = [
    { id: 'audio', operation: 'audio.prepare', kinds: ['audio'], run: prepareAudio },
    ...converters(),
  ];
  for (const processor of processors) ctx.media.processor({ ...processor, available, run: limited(processor.run) });

  const status = () => ({ status: 200, json: { ok: true, ...runtime.status() } });
  ctx.console.route({ method: 'GET', path: '/state', handler: status });
  for (const action of ['detect', 'install']) {
    ctx.console.route({ method: 'POST', path: '/' + action, handler: () => {
      runtime.start(action);
      return status();
    } });
  }
  runtime.start('startup').then(() => {
    const state = runtime.status();
    if (state.error) ctx.log('音视频工具未就绪，仍可引用原件。' + state.error);
  });
  return { dispose: runtime.dispose };
}

import { framesTransformer } from './frames.mjs';
import { prepareAudio } from './audio.mjs';
import { converters } from './convert.mjs';

// 内核用入口 URL 的查询串区分重载实例，工具管理模块也随入口刷新。
const runtimeUrl = new URL('./runtime.mjs', import.meta.url);
runtimeUrl.search = new URL(import.meta.url).search;
const { createRuntime } = await import(runtimeUrl);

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
  ctx.media.transformer({ ...frames, inspect: limited(frames.inspect), run: limited(frames.run) });
  const processors = [
    { id: 'audio', operation: 'audio.prepare', kinds: ['audio'], run: prepareAudio },
    ...converters(),
  ];
  for (const processor of processors) ctx.media.processor({ ...processor, available, run: limited(processor.run) });

  const status = () => ({ status: 200, json: { ok: true, ...runtime.status() } });
  ctx.console.route({ method: 'GET', path: '/state', handler: status });
  ctx.console.route({ method: 'POST', path: '/cancel', handler: () => {
    runtime.cancel();
    return status();
  } });
  for (const action of ['detect', 'install', 'uninstall']) {
    ctx.console.route({ method: 'POST', path: '/' + action, handler: ({ body }) => {
      if (runtime.status().busy) return status();
      if (action === 'uninstall' && running) return { status: 409, json: { ok: false, error: '正在处理媒体，请稍后再卸载' } };
      runtime.start(action, body?.mirror === true);
      return status();
    } });
  }
  runtime.start('startup').then(() => {
    const state = runtime.status();
    if (state.error) ctx.log('音视频工具未就绪，仍可引用原件。' + state.error);
  });
  return { dispose: runtime.dispose };
}

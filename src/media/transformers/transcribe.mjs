/**
 * 语音转写：把一段语音交给用户配置的转写服务，换回文字。
 *
 * 只做「有端点就用、没端点就不注册」，不猜任何模型能力：端点必须是 OpenAI 兼容的
 * `/audio/transcriptions`（`multipart/form-data`，`file` + `model`，回 `{ text }`）。
 */

const MAX_TEXT_CHARS = 4000;

/**
 * @param {object} options
 * @param {() => object} options.settings  每次调用都读当前配置（控制台改完立即生效）
 * @param {typeof fetch} [options.fetchImpl]  测试用
 */
export function transcribeTransformer({ settings, fetchImpl = fetch } = {}) {
  const current = () => (typeof settings === 'function' ? settings() ?? {} : {});
  return {
    id: 'whisper',
    kinds: ['audio'],
    strategy: 'transcribe',
    produces: 'text',
    available: () => Boolean(String(current().endpoint ?? '').trim()),
    async run({ materialized, name, signal } = {}) {
      const conf = current();
      const endpoint = String(conf.endpoint ?? '').trim();
      if (!endpoint) throw new Error('没有配置转写端点');
      const bytes = materialized?.bytes;
      if (!bytes || !bytes.length) throw new Error(materialized?.reason || '没有取到语音字节');
      const form = new FormData();
      const type = String(materialized.mime || 'application/octet-stream');
      form.append('file', new Blob([bytes], { type }), String(name || 'audio'));
      form.append('model', String(conf.model ?? '').trim() || 'whisper-1');
      const headers = {};
      const key = String(conf.apiKey ?? '').trim();
      if (key) headers.Authorization = `Bearer ${key}`;
      let response;
      try {
        response = await fetchImpl(endpoint, { method: 'POST', headers, body: form, signal, redirect: 'error' });
      } catch (error) {
        throw new Error(`转写服务连不上：${error?.message ?? error}`);
      }
      const payload = await response.json().catch(() => null);
      if (!response.ok) {
        throw new Error(`转写服务返回 ${response.status}${payload?.error?.message ? `：${payload.error.message}` : ''}`);
      }
      const text = String(payload?.text ?? '').trim();
      if (!text) throw new Error('转写服务没有返回文字');
      return { text: text.slice(0, MAX_TEXT_CHARS) };
    },
  };
}

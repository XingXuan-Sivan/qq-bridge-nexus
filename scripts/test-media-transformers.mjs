import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';

import { transcribeTransformer } from '../src/media/transformers/transcribe.mjs';

function startServer(handler) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => handler(req, res, Buffer.concat(chunks)));
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('转写：端点空着就不可用，也不会偷偷发请求', async () => {
  const transformer = transcribeTransformer({ settings: () => ({ endpoint: '' }) });
  assert.equal(transformer.available(), false);
  await assert.rejects(() => transformer.run({ materialized: { bytes: new Uint8Array([1]) } }), /没有配置转写端点/);
});

test('转写：把字节按 multipart 送出去，取回 text', async (t) => {
  let seen = null;
  const { server, port } = await startServer((req, res, body) => {
    seen = { url: req.url, auth: req.headers.authorization, type: req.headers['content-type'], body: body.toString('latin1') };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: '今晚八点见' }));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const transformer = transcribeTransformer({
    settings: () => ({ endpoint: `http://127.0.0.1:${port}/audio/transcriptions`, model: 'whisper-1', apiKey: 'k-test' }),
  });
  assert.equal(transformer.available(), true);
  const result = await transformer.run({ materialized: { bytes: new Uint8Array([1, 2, 3]), mime: 'audio/amr' }, name: 'a.amr' });
  assert.equal(result.text, '今晚八点见');
  assert.equal(seen.url, '/audio/transcriptions');
  assert.equal(seen.auth, 'Bearer k-test');
  assert.match(seen.type, /^multipart\/form-data/);
  assert.match(seen.body, /name="model"/);
  assert.match(seen.body, /whisper-1/);
});

test('转写：状态码与空结果都要如实报错，不能当成「没说话」', async (t) => {
  const { server, port } = await startServer((req, res) => {
    if (req.url === '/boom') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: '模型不存在' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ text: '   ' }));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const boom = transcribeTransformer({ settings: () => ({ endpoint: `http://127.0.0.1:${port}/boom` }) });
  await assert.rejects(() => boom.run({ materialized: { bytes: new Uint8Array([1]) } }), /转写服务返回 500：模型不存在/);

  const empty = transcribeTransformer({ settings: () => ({ endpoint: `http://127.0.0.1:${port}/ok` }) });
  await assert.rejects(() => empty.run({ materialized: { bytes: new Uint8Array([1]) } }), /没有返回文字/);
});

test('转写：连不上时说清楚是连接问题', async () => {
  const transformer = transcribeTransformer({ settings: () => ({ endpoint: 'http://127.0.0.1:1/audio/transcriptions' }) });
  await assert.rejects(() => transformer.run({ materialized: { bytes: new Uint8Array([1]) } }), /转写服务连不上/);
});

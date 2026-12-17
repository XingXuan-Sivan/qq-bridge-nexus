import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { describeAgentError, agentErrorCode } from '../src/lib/agent-errors.mjs';

const winPath = ['C:', 'Users', 'someone', 'secret.txt'].join(path.win32.sep);

test('缺凭据：识别错误码与类别，日志可读，不再被整条隐藏', () => {
  const d = describeAgentError({ message: `llm-deepseek: no API key for provider route "deepseek-official" (${winPath}) code "MISSING_CREDENTIAL" token=abcdef123456` });
  assert.equal(d.code, 'MISSING_CREDENTIAL');
  assert.equal(d.kind, 'credential');
  assert.match(d.logText, /MISSING_CREDENTIAL/);
  assert.match(d.logText, /no API key/, '保留能定位问题的文字');
  assert.ok(!d.logText.includes('abcdef123456'), '凭据值被抹掉');
  assert.ok(!d.logText.includes('someone'), '本机路径被抹掉');
  assert.match(d.hint, /API Key/);
});

test('不把限流、输入错误和模糊消息误判为欠费', () => {
  for (const message of ['HTTP 403', 'quota', 'model unavailable', 'insufficient context', 'balance']) {
    assert.equal(describeAgentError({ message }).kind, 'other');
  }
  const d = describeAgentError({ code: 429, message: 'quota', retryAfter: 12 });
  assert.equal(d.kind, 'rate');
  assert.equal(d.retryAfterMs, 12000);
});

test('明确的计费错误优先于通用 HTTP 状态，并保留服务端等待时间', () => {
  const nested = describeAgentError({ code: 429, data: { error: { code:'insufficient_quota' } },
    headers: { 'Retry-After':'250' } });
  assert.equal(nested.kind, 'quota');
  assert.equal(nested.retryAfterMs, 250000);
  assert.equal(describeAgentError({ status:429, message:'Too many requests' }).kind,'rate');
  assert.equal(describeAgentError({ code:429, message:'insufficient balance' }).kind,'quota');
  assert.equal(describeAgentError({ code:'RATE_LIMIT_EXCEEDED', message:'insufficient balance' }).kind,'rate');
  assert.equal(describeAgentError({ code:503, error:{message:'模型不存在'} }).kind,'model');
});

test('已知会话令牌精确抹掉；各类错误分类', () => {
  const tok = 'a'.repeat(32);
  assert.ok(!describeAgentError({ message: `bad token ${tok}` }, { secrets: [tok] }).detail.includes(tok));
  assert.equal(describeAgentError({ message: 'HTTP 402 Insufficient Balance' }).kind, 'quota');
  assert.equal(describeAgentError({ message: '429 Too Many Requests' }).kind, 'rate');
  assert.equal(describeAgentError({ message: 'fetch failed ECONNREFUSED' }).kind, 'network');
  assert.equal(describeAgentError({ message: 'something odd' }).kind, 'other');
  assert.equal(agentErrorCode({ code: 503 }), 'HTTP_503');
  assert.equal(agentErrorCode(undefined), 'UNKNOWN');
});

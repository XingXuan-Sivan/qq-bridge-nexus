// act 组 op 枚举的防回归测试：MCP 工具面必须与平台声明完全一致。
// 背景：act 的 op 曾经是手写 defineOp，表情行为声明里多了 send_sticker，
// 模型照着提示词调用却收到 MCP -32602（Invalid option），于是学会“不要发表情”。
// 现在 op 清单只来自 actOpsOf()，本测试用真实 stdio 握手核对两边没有分叉。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { actOpsOf } from '../src/tools/actions.mjs';
import { declaredToolFlags } from '../src/tools/catalog.mjs';
import { readPlatformTools } from '../src/platforms/index.mjs';
import '../src/user-side/builtin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

const QQ_TOOLS = readPlatformTools({ root: path.join(ROOT, 'profiles', 'platforms'), id: 'qq' });
const expected = actOpsOf({ flags: declaredToolFlags(QQ_TOOLS) }).map((item) => item.op).sort();

let failures = 0;
const check = (condition, message, detail = '') => {
  if (condition) {
    console.log(`✅ ${message}`);
  } else {
    failures += 1;
    console.log(`❌ ${message}${detail ? `\n   ${detail}` : ''}`);
  }
};

check(expected.includes('send_sticker'), '平台声明 + 能力位：send_sticker 在 act 清单里');

// 未命中（ok:false + miss:true + text 候选）是正常业务结果：封装不能把它当错误抛掉，
// 否则候选被吞，模型只看到「未说明原因」，会以为发送通道坏了。
const mcpSource = fs.readFileSync(path.join(ROOT, 'src', 'mcp-snowluma-safe.js'), 'utf8');
check(mcpSource.includes('body.miss === true'), 'MCP 封装把 miss 识别为软结果而不是错误');
check(mcpSource.includes('data?.miss === true'), 'send_sticker 把候选文本原样回给模型');

const transport = new StdioClientTransport({
  command: NODE,
  args: [path.join(ROOT, 'src', 'mcp-snowluma-safe.js')],
  cwd: ROOT,
  stderr: 'pipe'
});
const client = new Client({ name: 'act-ops-probe', version: '0.0.0' });
try {
  await client.connect(transport);
  const { tools } = await client.listTools();
  const act = tools.find((tool) => tool.name === 'act');
  check(Boolean(act), 'MCP 暴露了 act 工具');
  const enumOps = (act?.inputSchema?.properties?.op?.enum ?? []).slice().sort();
  check(
    enumOps.join(',') === expected.join(','),
    `act 的 op 枚举与声明一致（${expected.join(', ')}）`,
    `实际：${enumOps.join(', ')}`
  );
  check(enumOps.includes('send_sticker'), 'act 枚举包含 send_sticker（模型真的能调）');
  check(enumOps.includes('list_stickers'), 'act 枚举包含 list_stickers');
  check(String(act?.description ?? '').includes('发表情'), 'act 描述里写明可以发表情');
  const messageId = act?.inputSchema?.properties?.messageId;
  check(Boolean(messageId), 'act 参数里有 messageId（收藏用）');
  check(/省略/.test(String(messageId?.description ?? '')), 'messageId 描述写明可以省略');
  check(!(act?.inputSchema?.required ?? []).includes('messageId'), 'messageId 不再被 schema 强制要求');
} catch (error) {
  failures += 1;
  console.log(`❌ 启动 MCP server 失败：${error?.message ?? error}`);
} finally {
  try { await client.close(); } catch {}
}

console.log(failures === 0 ? '\nact 枚举与平台声明一致' : `\n${failures} 项不一致`);
process.exit(failures === 0 ? 0 : 1);

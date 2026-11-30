// 动作组 op 枚举的防回归测试：MCP 工具面必须与平台声明完全一致。
// 背景：act 的 op 曾经是手写 defineOp，表情行为声明里多了 send_sticker，
// 模型照着提示词调用却收到 MCP -32602（Invalid option），于是学会“不要发表情”。
// 现在 op 清单只来自平台声明的动作组（actionGroupsOf），本测试用真实 stdio 握手核对两边没有分叉。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { actionsForPlatform } from '../src/tools/actions.mjs';
import { actionGroupsOf } from '../src/user-side/action-groups.mjs';
import { declaredToolFlags } from '../src/tools/catalog.mjs';
import { readPlatformTools } from '../src/platforms/index.mjs';
import '../src/user-side/builtin.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NODE = process.execPath;

const QQ_TOOLS = readPlatformTools({ root: path.join(ROOT, 'profiles', 'platforms'), id: 'qq' });
// 平台动作组由适配器声明，MCP 只按声明注册；这里取「实际会注册成工具」的那一部分。
const declared = actionGroupsOf('qq');
const expected = actionsForPlatform({ flags: declaredToolFlags(QQ_TOOLS) }, declared)
  .filter((group) => group.key === 'sticker')
  .flatMap((group) => group.ops.map((item) => item.op))
  .sort();
const pokeOps = (actionsForPlatform({ flags: declaredToolFlags(QQ_TOOLS) }, declared)
  .find((group) => group.key === 'poke')?.ops ?? []).map((item) => item.op).sort();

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
const stickerSource = fs.readFileSync(path.join(ROOT, 'src', 'user-side', 'adapters', 'qq', 'action-groups.mjs'), 'utf8');
check(mcpSource.includes('body.miss === true'), 'MCP 封装把 miss 识别为软结果而不是错误');
check(stickerSource.includes('data?.miss === true'), 'send_sticker 把候选文本原样回给模型');

// act 入口（src/bridge.js）用请求体里的 key 定位会话、用 body.token 校验 agent：
// 声明里的 call 少写一个，工具就会以「key、group 和 op 不能为空」或「agent token 无效」失败。
const leakyActCalls = declared
  .flatMap((group) => group.ops.map((op) => ({ group: group.key, op: op.op, call: op.call })))
  .filter((item) => typeof item.call === 'function')
  .filter(({ call }) => {
    const request = call({ key: 'probe-key', token: 'probe-token' });
    if (request?.path !== '/api/socialV2/act') return false;
    const body = request.body ?? {};
    return body.key !== 'probe-key' || body.token !== 'probe-token' || !body.group || !body.op;
  })
  .map((item) => `${item.group}.${item.op}`);
check(leakyActCalls.length === 0, '每个 act 动作的请求体都带 key/token/group/op', leakyActCalls.join('、'));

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
  const sticker = tools.find((tool) => tool.name === 'sticker');
  const poke = tools.find((tool) => tool.name === 'poke');
  check(Boolean(sticker), 'MCP 暴露了 sticker 工具');
  check(Boolean(poke), 'MCP 暴露了 poke 工具');
  const enumOps = (sticker?.inputSchema?.properties?.op?.enum ?? []).slice().sort();
  check(
    enumOps.join(',') === expected.join(','),
    `sticker 的 op 枚举与声明一致（${expected.join(', ')}）`,
    `实际：${enumOps.join(', ')}`
  );
  check(enumOps.includes('send_sticker'), 'sticker 枚举包含 send_sticker（模型真的能调）');
  check(enumOps.includes('list_stickers'), 'sticker 枚举包含 list_stickers');
  check(String(sticker?.description ?? '').includes('表情'), 'sticker 描述里写明是表情');
  const messageId = sticker?.inputSchema?.properties?.messageId;
  check(Boolean(messageId), 'sticker 参数里有 messageId（收藏用）');
  check(/省略/.test(String(messageId?.description ?? '')), 'messageId 描述写明可以省略');
  check(!(sticker?.inputSchema?.required ?? []).includes('messageId'), 'messageId 不再被 schema 强制要求');
  const pokeEnum = (poke?.inputSchema?.properties?.op?.enum ?? []).slice().sort();
  check(pokeEnum.join(',') === pokeOps.join(','), `poke 的 op 枚举与声明一致（${pokeOps.join(', ')}）`, `实际：${pokeEnum.join(', ')}`);
} catch (error) {
  failures += 1;
  console.log(`❌ 启动 MCP server 失败：${error?.message ?? error}`);
} finally {
  try { await client.close(); } catch {}
}

console.log(failures === 0 ? '\nact 枚举与平台声明一致' : `\n${failures} 项不一致`);
process.exit(failures === 0 ? 0 : 1);

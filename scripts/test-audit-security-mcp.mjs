// Exercise MCP callbacks with a fake transport: no network, config or stdio server.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { test } from 'node:test';
import { z } from 'zod';
// mcp-snowluma-safe.js 会剥掉 import：它现在自己 configureKeys，这两个符号得注入 VM。
// platformOfConfig 已随统一会话文法删除：平台改为 activeUserPlatformId(cfg) + configureKeys({ platform, types })。
import { configureKeys, key as skillKey } from '../src/session/key.mjs';
import { accessState, normalizeAccessConfig } from '../src/session/access.mjs';
// 配置 v2 的派生视图同样是剥掉 import 后的外部依赖；它是纯函数（入参是解析后的配置对象，
// 不读盘），所以直接注入真模块即可，夹具配置照样能算出扁平视图。
import { platformViews, readPlatforms } from '../src/config/platforms.mjs';
// 工具面由目录推导：8 组 + 组内 op。vm 里剥掉了 import，这几个纯函数要注入。
import { PLATFORM_TOOLS, TOOL_GROUPS, catalogEntry, declaredToolFlags, describeToolGroups, toolGroup } from '../src/tools/catalog.mjs';
import { actionsForPlatform, capabilityIssues } from '../src/tools/actions.mjs';
import { actionGroupsOf } from '../src/user-side/action-groups.mjs';
import '../src/user-side/adapters/qq/action-groups.mjs';
import '../src/user-side/builtin.mjs';
import { TOKEN_FIELD_HINT as IDENTITY_TOKEN_FIELD_HINT } from '../src/runtime/prompt-texts/notices/identity.mjs';
import './fixtures/session-grammar.mjs';

function loadWebTools({ safeFetch, webSearch }) {
  const tools = new Map();
  const source = fs.readFileSync(new URL('../src/mcp-web-search-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    tool(name, description, schema, callback) { tools.set(name, { schema, callback }); }
    connect() {}
  }
  vm.runInNewContext(source, {
    safeFetch,
    webSearch,
    McpServer,
    StdioServerTransport: class {},
    productVersion: () => '0.0.0-test',
    z,
    URL,
    path,
    process,
  });
  return async (name, arguments_) => {
    const tool = tools.get(name);
    return tool.callback(z.object(tool.schema).parse(arguments_));
  };
}

test('MCP search sanitizes the query and delegates to the shared web-search module', async () => {
  const calls = [];
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('web_search 不应绕开 webSearch() 直接抓 Bing'); },
    webSearch: async (query, options) => {
      calls.push({ query, options });
      return { query, provider: 'deepseek', results: [{ title: 'Fixture title', url: 'https://example.com/', snippet: 'Fixture summary' }] };
    }
  });
  const result = await callTool('web_search', { query: '  fixture [CQ:at,qq=1]\n phrase  ' });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.query, 'fixture phrase');
  assert.equal(parsed.provider, 'deepseek');
  assert.equal(parsed.results[0].title, 'Fixture title');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].query, 'fixture phrase', '查询词必须先清洗再交给搜索模块');
  assert.ok(calls[0].options?.root, '必须把项目根目录传给搜索模块（用于读 config.json）');
});

test('MCP fetch uses shared transport and exposes rejection as a tool error', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { throw new Error('fixture: internal redirect rejected'); },
    webSearch: async () => { throw new Error('fixture: internal redirect rejected'); },
  });
  for (const [name, args] of [['web_fetch', { url: 'http://example.com' }], ['web_search', { query: 'fixture' }]]) {
    const result = await callTool(name, args);
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /internal redirect rejected/);
  }
});

test('empty searches are rejected without calling the transport', async () => {
  const callTool = loadWebTools({
    safeFetch: async () => { assert.fail('Unexpected transport call'); },
    webSearch: async () => { assert.fail('Unexpected search call'); },
  });
  const result = await callTool('web_search', { query: '[CQ:at,qq=1]\n ' });
  assert.equal(result.isError, true);
});

/**
 * 用假 transport 加载 mcp-snowluma-safe.js，拿到它的工具回调。
 * 只需要把 fetch（桥接 API / OneBot HTTP）、http（长轮询）、McpServer、zod、两个本地纯模块塞进上下文。
 */
function loadSnowlumaTools(fetchImpl, fixtureConfig = null, httpImpl = null) {
  const tools = new Map();
  // vm 里没有 ESM 的 import.meta，把模块顶部的 __dirname 推导整段替换成固定值。
  const source = fs.readFileSync(new URL('../src/mcp-snowluma-safe.js', import.meta.url), 'utf8')
    .replace(/^import .*;\r?\n/gm, '')
    .replace("const __dirname = path.dirname(fileURLToPath(import.meta.url));", "const __dirname = '/fixture/src';")
    .replace('await server.connect(new StdioServerTransport());', 'server.connect(new StdioServerTransport());');
  class McpServer {
    constructor() {
      this.tool = () => {};
      this.registerTool = (name, config, callback) => tools.set(name, { schema: config.inputSchema, callback });
    }
    connect() {}
  }
  const fixtureFs = fixtureConfig === null ? fs : {
    ...fs,
    readFileSync(file, ...args) {
      if (path.basename(String(file)) === 'config.json' && String(file).includes('fixture')) {
        return JSON.stringify(fixtureConfig);
      }
      return fs.readFileSync(file, ...args);
    },
  };
  vm.runInNewContext(source, {
    McpServer,
    StdioServerTransport: class {},
    productVersion: () => '0.0.0-test',
    z,
    URL,
    URLSearchParams,
    fetch: fetchImpl,
    AbortSignal,
    http: httpImpl ?? { request: () => { throw new Error('test did not inject http'); } },
    process,
    setTimeout,
    clearTimeout,
    console,
    Buffer,
    path,
    fs: fixtureFs,
    SENSITIVE_RE: { test: () => false },
    serializeModelData: (value) => JSON.stringify(value),
    // 真实模块从平台声明推导注册面；vm 里剥掉了 import，用夹具声明的开关表代替。
    declaredToolFlags: () => declaredToolFlags(PLATFORM_TOOLS.map((tool) => ({ flag: tool.flag, names: tool.names }))),
    // 平台动作组由适配器声明；vm 剥掉 import 后注入真实现与注册表。
    actionsForPlatform,
    capabilityIssues,
    actionGroupsOf,
    userPlatform: () => ({ id: 'qq' }),
    // 工具面住在平台声明（profiles/platforms/<id>/tools.yml）：vm 里用目录里的 QQ 声明代替读盘。
    readPlatformTools: () => PLATFORM_TOOLS.map((tool) => ({ flag: tool.flag, names: tool.names })),
    PLATFORMS_ROOT: '/fixture/profiles/platforms',
    // 平台会话类型表同理住在平台声明（profiles/platforms/<id>/platform.yml）：夹具声明 group/private。
    readPlatformConversationTypes: () => ({ group: 'group', private: 'direct' }),
    // 注册面由目录推导（8 组）；这些是纯函数，直接把真实现注入。
    TOOL_GROUPS,
    toolGroup,
    catalogEntry,
    describeToolGroups,
    // 令牌参数的说明文案住在机制文案目录里：vm 剥掉 import 后要单独注入。
    IDENTITY_TOKEN_FIELD_HINT,
    // 会话 key 与准入：模块加载期就会跑 configureKeys，白名单判定用同一个 key 构造出口。
    configureKeys,
    platformViews,
    readPlatforms,
    skillKey,
    accessState,
    normalizeAccessConfig,
  });
  return async (name, arguments_ = {}) => {
    const tool = tools.get(name);
    assert.ok(tool, `tool ${name} should be registered`);
    return tool.callback(await tool.schema.parseAsync(arguments_));
  };
}

// 读消息不再提供「挂着等」这个 op：回合的去向只能由 turn_finish（op=finish）交代。
// 这里钉住三件事：读取面只剩 snapshot；收尾打 /api/turn/finish；旧组名不再注册。
test('inbox_snapshot rejects unknown ops; 收尾 posts /api/turn/finish', async () => {
  const seen = [];
  const callTool = loadSnowlumaTools(async (url, init) => {
    seen.push({ url: String(url), init });
    return Response.json({ ok: true, key: 'qq:group:1', terminal: 'silent', readThroughSeq: 3, deferred: null });
  });
  await assert.rejects(
    () => callTool('inbox_snapshot', { op: 'no_such_op', key: 'qq:group:1', token: 'fixture-token' }),
    (error) => /invalid_value|invalid_enum|Invalid option/i.test(String(error?.message ?? error)),
    '未知 op 必须被参数校验挡下'
  );
  for (const legacy of ['read_messages', 'conversation_state', 'send']) {
    await assert.rejects(callTool(legacy, {}), /should be registered/, `${legacy} 不应再注册`);
  }
  const result = await callTool('turn_finish', { op: 'finish', key: 'qq:group:1', token: 'fixture-token', terminal: 'silent', readThroughSeq: 3 });
  assert.notEqual(result.isError, true, result.content?.[0]?.text);
  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /\/api\/turn\/finish$/);
  assert.equal(seen[0].init.method, 'POST');
  assert.match(String(seen[0].init.body), /"terminal":"silent"/);
  assert.equal(JSON.parse(result.content[0].text).terminal, 'silent');
});

// 回归：桥接个别分支会把 error 回成**对象**。直接 `new Error(obj)` 会变成
// "[object Object]"（线上曾有工具调用把整条错误回成 `error: "\"Error: [object Object]\""`）。
// 必须序列化成可读文本。
test('object-shaped bridge errors are rendered readably, not as [object Object]', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json(
    { ok: false, error: { code: 'send/rejected', message: '消息含敏感信息，已阻止发送' } },
    { status: 200 },
  ));
  const result = await callTool('say', { op: 'send', key: 'qq:group:456', token: 'fixture-token', messages: ['fixture'] });
  assert.equal(result.isError, true);
  const text = String(result.content[0].text);
  assert.ok(!/\[object Object\]/.test(text), `错误文本不得是不可读的对象：${text}`);
  assert.match(text, /send\/rejected|阻止发送/, `应带出对象里的原因：${text}`);
});

// 回归：桥接用 200 + {ok:false} 表达业务失败（例如发送被安全审计拦截）。
// agentApi 若不检查 body.ok，就会把「被拦截」当成「发送成功」报给模型 ——
// 模型据此认为消息已发出，既不再重试也不告诉用户，是典型的静默错误。
test('a bridge 200 with ok:false is reported to the model as a failure', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json(
    { ok: false, error: '消息含敏感信息，已阻止发送' },
    { status: 200 },
  ));
  const result = await callTool('say', { op: 'send', key: 'qq:group:456', token: 'fixture-token', messages: ['fixture'] });
  assert.equal(result.isError, true, 'ok:false 必须作为工具错误返回');
  assert.match(result.content[0].text, /阻止发送/);
});

// 回归：旧的无令牌只读工具（qq_list_groups / qq_get_group_members / qq_get_group_history）已下线。
// 群名与成员名单只能经带会话令牌的桥接接口读，准入与可见范围由桥接一侧判定。
// 这条断言防的是「顺手把旧工具加回来」：它们没有令牌，会把白名单群名与群成员名单
// 直接注入模型上下文。
test('legacy token-less group read tools are not registered', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json({ status: 'ok', retcode: 0, data: [] }));
  for (const name of ['qq_list_groups', 'qq_get_group_members', 'qq_get_group_history']) {
    await assert.rejects(callTool(name, {}), /should be registered/, `${name} 不应再注册`);
  }
});

// 工具面是目录的 8 组：宿主名（qq_*）不再作为工具出现，组内动作走 op。
test('tools/list 只有目录里的组与平台声明的动作组', async () => {
  const callTool = loadSnowlumaTools(async () => Response.json({ status: 'ok', retcode: 0, data: [] }));
  for (const name of ['inbox_snapshot', 'say', 'turn_finish', 'get_member', 'poke', 'sticker', 'memory', 'slang', 'admin']) {
    const error = await callTool(name, { op: 'no_such_op' }).then(() => null, (cause) => cause);
    assert.ok(error, `${name} 应已注册`);
    assert.doesNotMatch(String(error.message ?? error), /should be registered/, `${name} 应已注册`);
  }
  for (const name of ['read_messages', 'send', 'conversation_state', 'qq_status', 'qq_send_message']) {
    await assert.rejects(callTool(name, {}), /should be registered/, `${name} 不应再作为工具注册`);
  }
});

// 会话令牌只有一条传递路径：桥接只从 x-agent-token 头读。请求体里的 token 不再参与认证，
// 唯一允许保留的 body.token 是 rotate-token 的「新令牌」输入（它不是凭据，是要写入的值）。
test('bridge reads the agent token only from x-agent-token', () => {
  const source = fs.readFileSync(new URL('../src/bridge.js', import.meta.url), 'utf8');
  assert.match(source, /const agentTokenOf = \(req\) => String\(req\.headers\?\.\['x-agent-token'\] \?\? ''\)\.trim\(\)/);
  const bodyReads = source.match(/body\.token\b/g) ?? [];
  assert.equal(bodyReads.length, 1, `body.token 只剩 rotate 新令牌那一处，实际 ${bodyReads.length} 处`);
});

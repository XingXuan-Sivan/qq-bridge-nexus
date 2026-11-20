import test from 'node:test';
import assert from 'node:assert/strict';
import { createExtensionHub, HubError } from '../src/extensions/hub.mjs';

// 可用性只看启停：MCP 服务器 enabled、技能 active；Hub 不再认识任何预设策略。
function setup() {
  const catalog = {
    async snapshot() {
      return { skills: [
        { id: 'demo-skill', name: '演示技能', description: '', active: true },
        { id: 'parked-skill', name: '停用技能', description: '', active: false },
      ] };
    },
  };
  const calls = [];
  const runtime = {
    list: () => [
      {
        id: 'demo', name: '演示 MCP', description: '演示用', transport: 'stdio',
        enabled: true, status: 'running', error: null,
        tools: [{ name: 'echo', description: '回显' }, { name: 'danger', description: '危险' }],
      },
      {
        id: 'off', name: '停用 MCP', description: '停用中', transport: 'stdio',
        enabled: false, status: 'stopped', error: null, tools: [],
      },
    ],
    listTools: async () => [],
    call: async (id, tool, args) => {
      calls.push({ id, tool, args });
      return { content: [{ type: 'text', text: 'ok' }] };
    },
  };
  return { hub: createExtensionHub({ catalog, runtime }), calls };
}

test('Hub：list 只出启用的服务器与技能，并按 kind 裁剪', async () => {
  const { hub } = setup();
  const all = await hub.list();
  assert.deepEqual(all.mcp.map((item) => item.id), ['demo']);
  assert.deepEqual(all.skills.map((item) => item.id), ['demo-skill']);
  assert.deepEqual(all.summary, { servers: 1, tools: 2, skills: 1 });

  const skillsOnly = await hub.list({ kind: 'skills' });
  assert.deepEqual(skillsOnly.mcp, []);
  assert.deepEqual(skillsOnly.summary, { servers: 0, tools: 0, skills: 1 });

  const mcpOnly = await hub.list({ kind: 'mcp' });
  assert.deepEqual(mcpOnly.skills, []);
  assert.deepEqual(mcpOnly.summary, { servers: 1, tools: 2, skills: 0 });

  const hit = await hub.list({ query: '演示' });
  assert.deepEqual(hit.mcp.map((item) => item.id), ['demo']);
  assert.deepEqual(hit.skills.map((item) => item.id), ['demo-skill']);
  const miss = await hub.list({ query: '不存在' });
  assert.deepEqual(miss.summary, { servers: 0, tools: 0, skills: 0 });
});

test('Hub：describe 返回真实工具 schema，停用/缺失的服务器与工具都拒', async () => {
  let probes = 0;
  const catalog = { async snapshot() { return { skills: [] }; } };
  const runtime = {
    list: () => [{
      id: 'demo', name: '演示 MCP', description: '', transport: 'stdio',
      enabled: true, status: 'stopped', error: null, tools: [],
    }],
    listTools: async () => {
      probes++;
      runtime.list = () => [{
        id: 'demo', name: '演示 MCP', description: '', transport: 'stdio',
        enabled: true, status: 'running', error: null,
        tools: [{ name: 'echo', description: '回显' }],
      }];
      return [];
    },
    call: async () => ({}),
  };
  const hub = createExtensionHub({ catalog, runtime });
  const described = await hub.describe({ server: 'demo', tool: 'echo' });
  assert.equal(probes, 1, 'describe 前必须先按需拉起一次，拿真实工具表');
  assert.equal(described.server, 'demo');
  assert.equal(described.tool.name, 'echo');
  await assert.rejects(() => hub.describe({ server: 'demo', tool: 'danger' }), /没有工具/);
  await assert.rejects(() => hub.describe({ server: 'missing' }), HubError);

  const off = createExtensionHub({
    catalog,
    runtime: { list: () => [{ id: 'off', name: '停用', enabled: false, tools: [] }], listTools: async () => [], call: async () => ({}) },
  });
  await assert.rejects(() => off.describe({ server: 'off' }), /已停用/);
  await assert.rejects(() => off.call({ server: 'off', tool: 'echo' }), /已停用/);
});

test('Hub：call 透传结果，缺参报错；技能正文按 id 读且停用不可见', async () => {
  const { hub, calls } = setup();
  const result = await hub.call({ server: 'demo', tool: 'echo', args: { text: 'hi' } });
  assert.deepEqual(calls, [{ id: 'demo', tool: 'echo', args: { text: 'hi' } }]);
  assert.equal(result.content[0].text, 'ok');
  assert.equal(result.isError, false);
  await assert.rejects(() => hub.call({ tool: 'echo' }), /缺少 server 或 tool/);

  const withSkill = createExtensionHub({
    catalog: { async snapshot() { return { skills: [{ id: 'alpha', name: '甲', description: '', active: true }] }; } },
    runtime: { list: () => [], listTools: async () => [], call: async () => ({}) },
    readSkill: (id) => `正文 ${id}`,
  });
  const described = await withSkill.describe({ skill: 'alpha' });
  assert.equal(described.skill.id, 'alpha');
  assert.equal(described.skill.content, '正文 alpha');
  await assert.rejects(() => withSkill.describe({ skill: 'beta' }), /不存在或已停用/);

  const parked = createExtensionHub({
    catalog: { async snapshot() { return { skills: [{ id: 'beta', name: '乙', active: false }] }; } },
    runtime: { list: () => [], listTools: async () => [], call: async () => ({}) },
    readSkill: () => 'x',
  });
  await assert.rejects(() => parked.describe({ skill: 'beta' }), /不存在或已停用/);

  const noReader = createExtensionHub({
    catalog: { async snapshot() { return { skills: [{ id: 'alpha', name: '甲', active: true }] }; } },
    runtime: { list: () => [], listTools: async () => [], call: async () => ({}) },
  });
  await assert.rejects(() => noReader.describe({ skill: 'alpha' }), /技能正文读取未配置/);
});

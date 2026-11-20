// 扩展 Hub 的聚合逻辑：MCP 服务器与技能哪些可用，由 MCP 页与技能页的启用状态决定。
// 真正的连接与调用在 mcp-runtime；这里不碰文件、不执行命令。
export class HubError extends Error {
  constructor(message, code = 'hub_error') {
    super(message);
    this.name = 'HubError';
    this.code = code;
  }
}

export function createExtensionHub({ catalog, runtime, readSkill = null }) {
  if (!catalog) throw new Error('createExtensionHub: 缺少 catalog');
  if (!runtime) throw new Error('createExtensionHub: 缺少 runtime');

  function mcpView(item) {
    const tools = item.tools ?? [];
    return {
      id: item.id,
      name: item.name,
      description: item.description ?? '',
      source: 'external',
      transport: item.transport,
      enabled: item.enabled !== false,
      status: item.status,
      error: item.error ?? null,
      toolCount: tools.length,
      tools,
    };
  }

  async function list({ kind = 'all', query = '' } = {}) {
    const snapshot = await catalog.snapshot();
    const q = String(query ?? '').trim().toLowerCase();
    const servers = runtime.list()
      .filter((item) => item.enabled !== false)
      .map((item) => mcpView(item))
      .filter((item) => !q
        || item.id.toLowerCase().includes(q)
        || item.name.toLowerCase().includes(q)
        || item.description.toLowerCase().includes(q));
    const skills = (snapshot.skills ?? [])
      .filter((item) => item.active !== false)
      .filter((item) => !q || item.id.toLowerCase().includes(q) || item.name.toLowerCase().includes(q));
    return {
      mcp: kind === 'skills' ? [] : servers,
      skills: kind === 'mcp' ? [] : skills,
      summary: {
        servers: kind === 'skills' ? 0 : servers.length,
        tools: kind === 'skills' ? 0 : servers.reduce((sum, item) => sum + item.toolCount, 0),
        skills: kind === 'mcp' ? 0 : skills.length,
      },
    };
  }

  function findServer(id) {
    const item = runtime.list().find((server) => server.id === id);
    if (!item) throw new HubError(`外部 MCP「${id}」不存在`, 'not_found');
    if (item.enabled === false) throw new HubError(`外部 MCP「${id}」已停用`, 'forbidden');
    return item;
  }

  async function describe({ server, tool, skill } = {}) {
    if (skill) {
      const id = String(skill).trim();
      const snapshot = await catalog.snapshot();
      const entry = (snapshot.skills ?? []).find((item) => item.id === id);
      if (!entry || entry.active === false) throw new HubError(`技能「${id}」不存在或已停用`, 'not_found');
      if (typeof readSkill !== 'function') throw new HubError('技能正文读取未配置', 'unavailable');
      const content = await readSkill(id);
      return { skill: { ...entry, content } };
    }
    const item = findServer(server);
    // 描述必须拿到真实 schema：未连接时按需拉起一次，不能把 stopped 的空工具表当成“没有工具”。
    await runtime.listTools(server);
    const connected = runtime.list().find((entry) => entry.id === server) ?? item;
    const view = mcpView(connected);
    if (!tool) return { server: { ...view, tools: view.tools } };
    const detail = view.tools.find((entry) => entry.name === tool);
    if (!detail) throw new HubError(`外部 MCP「${server}」没有工具「${tool}」`, 'not_found');
    return { server, tool: detail };
  }

  async function call({ server, tool, args = {} } = {}) {
    if (!server || !tool) throw new HubError('缺少 server 或 tool', 'invalid');
    findServer(server);
    const result = await runtime.call(server, tool, args ?? {});
    return {
      server,
      tool,
      isError: Boolean(result?.isError),
      content: result?.content ?? [],
      structuredContent: result?.structuredContent ?? null,
    };
  }

  return { list, describe, call };
}

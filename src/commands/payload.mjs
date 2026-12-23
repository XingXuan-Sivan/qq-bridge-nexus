// 命令清单接口：控制台按注册表自动渲染，接口只负责把扁平节点拼成树。
//
// 输出里没有别的东西：命令清单之外的能力（工具、执行体自己的命令）不属于这张表。

export function buildCommandsPayload(registry) {
  const flat = registry.list();
  const parentOf = new Map(flat.map((entry) => [entry.id, entry.parentId]));
  const nodes = new Map(flat.map((entry) => {
    const { parentId, ...rest } = entry;
    return [entry.id, { ...rest, children: [] }];
  }));
  const groups = [];
  for (const [id, node] of nodes) {
    const host = nodes.get(parentOf.get(id));
    if (host) host.children.push(node);
    else groups.push(node);
  }
  const stats = { commands: 0, groups: 0, disabled: 0 };
  for (const node of nodes.values()) {
    if (node.type === 'group') stats.groups += 1;
    else {
      stats.commands += 1;
      if (!node.effectiveEnabled) stats.disabled += 1;
    }
  }
  return { ok: true, groups, stats };
}

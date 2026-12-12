// 三个投影：同一份声明分别变成「模型手里的工具」「提示词里的一行」「控制台的一张表」。
//
// 三者都只读注册表的产物，谁也不保存自己的清单。工具与提示词对「哪些 op 可见」的判定
// 完全一致（`state === 'on'`），差别只在提示词多一条 `listed !== false`：探活这类 op
// 只进工具，不占提示词的字。
import { z } from './schema.mjs';
import { SESSION_FIELDS } from './schema.mjs';
import { runDeclaredAction } from './execute.mjs';
import { publicView } from './registry.mjs';

export const pluginToolName = (key) => `nexus__${key}`;

function promptOps(group) {
  return group.ops.filter((op) => op.state === 'on' && op.listed !== false);
}

function requiredOf(op) {
  return Object.entries(op.params ?? {})
    .filter(([, field]) => !field?.isOptional?.())
    .map(([name]) => name);
}

/**
 * 组内参数的并集：同名参数保留首个 schema（类型不同则并成 union），统一放宽为可选。
 * MCP 的 inputSchema 必须是 object，互斥关系写不进 schema，所以「这个 op 要哪些参数」
 * 由 `required` 表在调用期校验。
 */
function mergeShapes(ops) {
  const merged = new Map();
  for (const op of ops) {
    for (const [name, schema] of Object.entries(op.params ?? {})) {
      const prev = merged.get(name);
      if (!prev) {
        merged.set(name, { schema, ops: [op.op] });
        continue;
      }
      if (prev.schema?._def?.type !== schema?._def?.type) prev.schema = z.union([prev.schema, schema]);
      prev.ops.push(op.op);
    }
  }
  return merged;
}

/** 工具描述：组的一句话 + 这句工具自己做不到什么（op 目录在 op 参数的说明里）。 */
function describeGroup(group) {
  const missing = new Set();
  const closed = new Set();
  for (const op of group.ops) {
    if (op.state === 'on') continue;
    const target = op.state === 'unsupported' ? missing : closed;
    for (const flag of op.requires) target.add(flag);
  }
  const parts = [group.summary];
  if (missing.size) parts.push(`本平台未声明：${[...missing].join('、')}——这些动作不会出现在 op 里。`);
  if (closed.size) parts.push(`本平台已关闭：${[...closed].join('、')}——这些动作不会出现在 op 里。`);
  return parts.join('\n');
}

/**
 * 工具视图：一个组一个工具，`op` 是枚举，参数是组内并集。
 * 返回的每一项都自带调用所需的 op 表（含 required），注册时不再回查声明。
 */
export function toolSpecs(resolved) {
  const specs = [];
  for (const group of resolved.groups) {
    const ops = group.ops.filter((op) => op.state === 'on');
    if (!ops.length) continue;
    specs.push({
      source: group.source,
      name: group.source === 'plugin' ? pluginToolName(group.key) : group.key,
      title: group.label,
      description: describeGroup(group),
      ops: ops.map((op) => ({
        ...op,
        required: requiredOf(op)
      }))
    });
  }
  return specs;
}

/**
 * 把工具投影注册到 MCP server 上。
 *
 * 注册发生在模块加载期：工具描述与参数 schema 每次请求都会重发，关掉却仍注册等于白烧 token。
 */
export function registerTools(server, specs) {
  for (const spec of specs) {
    // 独立 stdio 没有可信执行身份，插件工具只由带执行上下文的 Agent 适配器注册。
    if (spec.source === 'plugin') continue;
    const catalogue = spec.ops
      .map((op) => `· ${op.op}（${op.label}）— ${op.description || op.summary}`)
      .join('\n');
    const props = { op: z.enum(spec.ops.map((op) => op.op)).describe(`要执行的动作：\n${catalogue}`) };
    for (const [name, merged] of mergeShapes(spec.ops)) {
      const base = merged.schema?.isOptional?.() ? merged.schema : merged.schema?.optional?.();
      if (!base) continue;
      const scope = merged.ops.length >= spec.ops.length ? '' : `（${merged.ops.join(' / ')}）`;
      const label = `${merged.schema?.description ?? ''}${scope}`.trim();
      props[name] = label ? base.describe(label) : base;
    }
    server.registerTool(spec.name, {
      title: spec.title,
      description: spec.description,
      inputSchema: z.object({ ...SESSION_FIELDS, ...props })
    }, async (args = {}) => {
      const { op, ...rest } = args;
      const found = spec.ops.find((item) => item.op === op);
      if (!found) {
        return {
          content: [{ type: 'text', text: `未知操作：${op}（${spec.name} 支持：${spec.ops.map((item) => item.op).join('、')}）` }],
          isError: true
        };
      }
      const missing = found.required.filter((param) => rest[param] === undefined);
      if (missing.length) {
        return { content: [{ type: 'text', text: `op=${op} 缺少必需参数：${missing.join('、')}` }], isError: true };
      }
      if (found.run) return found.run(rest);
      return runDeclaredAction(found, rest);
    });
  }
}

/**
 * 提示词视图：三档细度，格式与工具面同源。
 *
 * `full` 把 op 名列出来（对端拿不到本 MCP 工具面时靠它知道能做什么）；
 * `groups` 只留组名与一句说明（op 名由工具的 schema 自己说）；
 * `names` 只留组名（上下文最紧张时）。
 */
export function promptProjection(resolved, mode = 'full') {
  const available = resolved.groups.filter((group) => promptOps(group).length > 0);
  const byKey = new Map(available.map((group) => [group.key, group]));

  // 核心组的提示词说明取第一个可见 op 的 summary（读者要知道「这个组现在能做什么」），
  // 平台组取组自己的 summary（平台用一句话概括一组能力，op 名交给工具 schema）。
  const summaryOf = (group) => {
    if (group.source !== 'core') return group.summary;
    const first = promptOps(group)[0];
    return first?.summary || first?.description || group.summary;
  };

  const displayName = (group) => group.source === 'plugin' ? pluginToolName(group.key) : group.key;
  const lineOf = (group) => {
    const ops = promptOps(group);
    const names = ops.length > 1 ? ` · ${ops.map((op) => op.op).join(' / ')}` : '';
    return `${displayName(group)}：${summaryOf(group)}${names}`;
  };

  const list = mode === 'names'
    ? available.map(displayName).join(' / ')
    : mode === 'groups'
      ? available.map((group) => `${displayName(group)}：${summaryOf(group)}`).join('\n')
      : available.map(lineOf).join('\n');

  return {
    mode,
    list,
    reactions: resolved.reactions,
    available,
    byKey,
    nameOf: (key) => byKey.get(key)?.key ?? '',
    opName: (key, op) => (byKey.get(key)?.ops.some((item) => item.op === op && item.listed !== false) ? `${key}（op=${op}）` : ''),
    callShape: (key) => {
      const group = byKey.get(key);
      if (!group) return '';
      const op = promptOps(group)[0];
      const required = requiredOf(op).filter((name) => !(name in SESSION_FIELDS)).map((name) => `${name}=…`);
      return required.length ? `${key}（${required.join('，')}）` : key;
    }
  };
}

/** 控制台视图：与 `GET /api/actions` 同形，页面不维护第二份动作表。 */
export function consoleProjection(resolved) {
  return publicView(resolved);
}

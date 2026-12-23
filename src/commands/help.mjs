// 命令帮助文本：由注册表渲染，命令作者只描述自己，不手写总表。
//
// 列表按「当前用户可用」过滤：权限、能力、控制台关闭状态任一不满足就不出现，也不解释原因。
// 会话类型不参与过滤——同一句话在私聊和群里看到的清单一致，执行时再按 scope 判定。

const PERMISSION_LEVEL = { all: 0, admin: 1, owner: 2 };
const ROLE_LEVEL = { user: 0, member: 0, admin: 1, owner: 2 };

export function isAvailable(entry, ctx = {}) {
  if (entry.effectiveEnabled === false) return false;
  if ((ROLE_LEVEL[ctx?.actor?.role] ?? 0) < (PERMISSION_LEVEL[entry.permission] ?? 0)) return false;
  return (entry.capabilities ?? []).every((cap) => ctx?.actor?.can?.(cap));
}

function lineOf(entry, { indent, top }) {
  const prefix = '  '.repeat(indent);
  const args = entry.type === 'command' ? String(entry.args ?? '').trim() : '';
  const tail = [args, entry.help].filter(Boolean).join('　');
  return `${prefix}${top ? '/' : ''}${entry.name}${tail ? `　${tail}` : ''}`;
}

/**
 * 渲染一段命令清单。
 *
 * 每行只显示这一段的名字，层级靠缩进表达（与控制台的树一致）；顶层带 `/`。
 * rootId 给定时只渲染该组及其子孙，且不重复根行。
 *
 * @param {object[]} entries registry.list() 的扁平结果（含组行）
 * @param {{rootId?: string, ctx?: object}} [options]
 * @returns {{title:string, lines:string[]}}
 */
export function renderHelp(entries, { rootId = '', ctx = {} } = {}) {
  const usable = entries.filter((entry) => isAvailable(entry, ctx));
  const scoped = rootId ? usable.filter((entry) => entry.id === rootId || entry.id.startsWith(`${rootId}.`)) : usable;
  const root = rootId ? scoped.find((entry) => entry.id === rootId) : null;
  const base = root ? root.path.length : 0;
  const body = root ? scoped.filter((entry) => entry.id !== rootId) : scoped;
  const lines = body.map((entry) => lineOf(entry, {
    indent: entry.path.length - base - 1 + (root ? 1 : 0),
    top: !root && entry.path.length === 1,
  }));
  return { title: root ? `${root.name}　${root.help}` : '可用命令', lines };
}

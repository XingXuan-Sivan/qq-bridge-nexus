import { CORE_BLOCK_NODE_MAP } from './prompt-core-map.mjs';
import { CORE_NODES } from './prompt-core-nodes.mjs';

const CATALOG = new Map(CORE_NODES.map((node) => [node.id, node]));

function parentOf(id) {
  const at = id.lastIndexOf('.');
  return at === -1 ? null : id.slice(0, at);
}

function normalizeRender(render) {
  return (ctx) => {
    const value = render(ctx);
    if (value == null) return '';
    if (typeof value === 'string') return value;
    return value.text ?? '';
  };
}

/**
 * 把旧 registerCoreBlocks() 的定义转成节点定义。只做结构映射，不碰正文：
 * render 原样包一层，避免在 bridge 里重写 26 个闭包。
 */
export function coreNodeDefinitions(legacyDefinitions) {
  const defs = [];
  for (const legacy of legacyDefinitions) {
    if (legacy.id === 'core-persona-refresh') continue;
    const id = CORE_BLOCK_NODE_MAP[legacy.id];
    if (!id) continue;
    const meta = CATALOG.get(id);
    const parent = parentOf(id);
    const custom = id === 'notice.persona-refresh';
    defs.push({
      id,
      parent,
      order: meta?.order ?? legacy.priority ?? 100,
      label: meta?.label ?? legacy.label ?? id,
      when: { profiles: meta?.profiles ?? legacy.profiles ?? ['wake'] },
      delivery: { fold: custom ? 'custom' : (['mechanics', 'style', 'resources.stickers'].includes(id) ? 'auto' : 'full') },
      deliver: custom ? ({ text }) => (String(text ?? '').trim() ? 'full' : 'omit') : undefined,
      render: normalizeRender(legacy.render),
      sectionAttrs: id === 'actions' ? (ctx) => ({ mode: ctx.promptVars?.['act.mode'] ?? 'full' }) : undefined,
    });
  }
  return defs;
}

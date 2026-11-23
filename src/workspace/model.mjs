// 工作区模型：纯函数，不读盘、不碰网络。
// 清单形状、校验文案与解析顺序都集中在这里，桥接、控制台与测试共用同一套判据。
import path from 'node:path';

export const WORKSPACES_VERSION = 1;
export const WORKSPACE_KINDS = Object.freeze(['shared', 'project', 'custom']);
export const WORKSPACE_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
export const MAX_WORKSPACES = 20;
export const MAX_TITLE_CHARS = 60;

const KIND_LABELS = { shared: '桥接分配', project: '项目目录', custom: '自定义目录' };

export function workspaceKindLabel(kind) {
  return KIND_LABELS[kind] ?? kind;
}

/** 桥接分配的工作区根：`<repoRoot>/workspaces/<id>`。 */
export function sharedRootOf(repoRoot, id) {
  return path.join(repoRoot, 'workspaces', String(id));
}

/** 标题去空白并截断；缺省用 id。 */
export function workspaceTitleOf(item) {
  const raw = String(item?.title ?? '').trim().replace(/\s+/g, ' ');
  if (raw) return raw.slice(0, MAX_TITLE_CHARS);
  return String(item?.id ?? '');
}

function slugIdOf(title, index) {
  const slug = String(title ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
  if (WORKSPACE_ID_RE.test(slug)) return slug;
  return `ws-${Math.max(1, Number(index) + 1)}`;
}

/**
 * 按形状裁剪一条记录：不做语义校验（缺 root、id 非法都原样保留），
 * 由 validateWorkspaces 统一给出用户可读的拒绝文案。
 */
export function normalizeWorkspace(raw, { index = 0 } = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const kind = WORKSPACE_KINDS.includes(raw.kind) ? raw.kind : '';
  const idText = String(raw.id ?? '').trim();
  const id = idText || (kind === 'shared' ? slugIdOf(raw.title, index) : '');
  const item = { id, title: workspaceTitleOf({ id, title: raw.title }), kind };
  item.root = String(raw.root ?? '').trim();
  if (raw.hidden === true) item.hidden = true;
  return item;
}

/** 初始清单：默认工作区 + 预置的项目工作区（指向本仓库，不自动绑定）。 */
export function defaultWorkspaces(repoRoot) {
  return {
    version: WORKSPACES_VERSION,
    default: 'main',
    items: [
      { id: 'main', title: '桥接工作区', kind: 'shared' },
      {
        id: 'repo',
        title: path.basename(String(repoRoot ?? '')) || '仓库',
        kind: 'project',
        root: String(repoRoot ?? ''),
      },
    ],
  };
}

/**
 * 校验整份清单。
 * @returns {{ ok: boolean, errors: Array<{path: string, message: string}>, value: object|null }}
 */
export function validateWorkspaces(raw, { repoRoot, exists, isDirectory } = {}) {
  const errors = [];
  const push = (pathText, message) => errors.push({ path: pathText, message });
  const fileExists = typeof exists === 'function' ? exists : () => true;
  const fileIsDir = typeof isDirectory === 'function' ? isDirectory : () => true;

  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.items)) {
    return { ok: false, errors: [{ path: 'items', message: '工作区清单缺少 items 数组' }], value: null };
  }
  if (raw.items.length > MAX_WORKSPACES) {
    return { ok: false, errors: [{ path: 'items', message: `最多 ${MAX_WORKSPACES} 个工作区` }], value: null };
  }

  const items = [];
  const seen = new Set();
  raw.items.forEach((entry, index) => {
    const item = normalizeWorkspace(entry, { index });
    if (!item) {
      push(`items[${index}]`, '工作区条目必须是对象');
      return;
    }
    if (!item.kind) {
      push(`items[${index}].kind`, `未知类型：${String(entry?.kind ?? '')}`);
      return;
    }
    if (!WORKSPACE_ID_RE.test(item.id)) {
      push(`items[${index}].id`, 'id 只能是小写字母、数字与连字符，且不超过 32 字');
      return;
    }
    if (seen.has(item.id)) {
      push(`items[${index}].id`, `工作区 id 重复：${item.id}`);
      return;
    }
    seen.add(item.id);
    if (item.kind === 'shared') {
      if (item.root) push(`items[${index}].root`, 'shared 工作区的根由桥接分配，不能填路径');
      items.push({ id: item.id, title: item.title, kind: item.kind, ...(item.hidden ? { hidden: true } : {}) });
      return;
    }
    if (!item.root) {
      push(`items[${index}].root`, `${item.kind} 工作区必须填绝对路径`);
      return;
    }
    if (!path.isAbsolute(item.root)) {
      push(`items[${index}].root`, `${item.kind} 工作区必须填绝对路径`);
      return;
    }
    if (!fileExists(item.root) || !fileIsDir(item.root)) {
      push(`items[${index}].root`, `目录不存在：${item.root}`);
      return;
    }
    items.push({
      id: item.id,
      title: item.title,
      kind: item.kind,
      root: path.resolve(item.root),
      ...(item.hidden ? { hidden: true } : {}),
    });
  });

  const wanted = String(raw.default ?? '').trim();
  if (wanted && !items.some((item) => item.id === wanted)) {
    push('default', `默认工作区「${wanted}」不存在`);
  }
  if (!wanted && items.length > 0) {
    return { ok: errors.length === 0, errors, value: errors.length ? null : { version: WORKSPACES_VERSION, default: items[0].id, items } };
  }
  if (errors.length > 0) return { ok: false, errors, value: null };
  if (items.length === 0) {
    return { ok: false, errors: [{ path: 'items', message: '至少要有一个工作区' }], value: null };
  }
  void repoRoot;
  return { ok: true, errors: [], value: { version: WORKSPACES_VERSION, default: wanted, items } };
}

/**
 * 解析会话该落哪个工作区：显式绑定 → 平台默认 → 清单首项。
 * 显式绑定的 id 不在清单里时回落并置 fellBack，调用方据此提示用户。
 */
export function resolveWorkspace({ profile, platformDefault, store } = {}) {
  if (!store) return null;
  const wanted = String(profile?.workspace?.id ?? '').trim();
  const materialize = (item) => ({
    id: item.id,
    title: workspaceTitleOf(item),
    kind: item.kind,
    root: store.rootOf(item.id),
  });

  if (wanted) {
    const hit = store.get(wanted);
    if (hit) return { ...materialize(hit), fellBack: false };
  }
  const fallbacks = [platformDefault].filter((id) => typeof id === 'string' && id);
  for (const id of fallbacks) {
    const hit = store.get(id);
    if (hit) return { ...materialize(hit), fellBack: Boolean(wanted) };
  }
  const first = store.list()[0];
  if (first) return { ...materialize(first), fellBack: Boolean(wanted) };
  return null;
}

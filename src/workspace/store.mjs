// 工作区清单的持久化：一个 JSON 文件 + 内存快照，读写都走同一套校验。
// 文件权限 0600、原子写、损坏时先留证再按默认值重建——与 state/ 下其它运行态文件同一套语义。
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { atomicWriteJsonFile } from '../lib/json-store.js';
import {
  MAX_WORKSPACES, WORKSPACES_VERSION, defaultWorkspaces, sharedRootOf, validateWorkspaces, workspaceTitleOf,
} from './model.mjs';

function stamp(ms) {
  return new Date(ms).toISOString().replace(/[:.]/g, '-');
}

export function createWorkspaceStore({
  file, repoRoot, log = () => {}, now = Date.now, fs = nodeFs, path = nodePath,
} = {}) {
  if (!file) throw new Error('createWorkspaceStore: 缺少 file');
  if (!repoRoot) throw new Error('createWorkspaceStore: 缺少 repoRoot');
  let data = null;

  const checker = {
    exists: (target) => fs.existsSync(target),
    isDirectory: (target) => {
      try { return fs.statSync(target).isDirectory(); } catch { return false; }
    },
  };

  function write(value) {
    atomicWriteJsonFile(file, value);
    data = value;
  }

  function check(raw) {
    return validateWorkspaces(raw, { repoRoot, ...checker });
  }

  function load() {
    let text = null;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if (error?.code !== 'ENOENT') log(`工作区清单读取失败：${error?.message ?? error}`);
      write(defaultWorkspaces(repoRoot));
      return data;
    }
    let parsed = null;
    try {
      parsed = JSON.parse(text.charCodeAt(0) === 0xFEFF ? text.slice(1) : text);
    } catch (error) {
      log(`工作区清单不是合法 JSON（${error?.message ?? error}），已备份后按默认值重建`);
      parsed = null;
    }
    if (parsed === null) {
      const backup = `${file}.${stamp(now())}.bak`;
      try { fs.renameSync(file, backup); log(`原清单已备份到 ${path.basename(backup)}`); } catch {}
      write(defaultWorkspaces(repoRoot));
      return data;
    }
    const result = check(parsed);
    if (result.ok) {
      data = result.value;
      return data;
    }
    // 校验不过时不静默改动用户数据：只剔除坏条目，剩下的原样保留。
    const kept = [];
    for (const item of Array.isArray(parsed.items) ? parsed.items : []) {
      const single = check({ version: WORKSPACES_VERSION, default: item?.id, items: [item] });
      if (single.ok) kept.push(single.value.items[0]);
      else for (const e of single.errors) log(`工作区条目已跳过（${e.path}）：${e.message}`);
    }
    const fallback = defaultWorkspaces(repoRoot);
    const merged = kept.length > 0 ? kept : fallback.items;
    const defaultId = merged.some((item) => item.id === parsed.default) ? parsed.default : merged[0].id;
    const rebuilt = check({ version: WORKSPACES_VERSION, default: defaultId, items: merged });
    const final = rebuilt.ok ? rebuilt.value : fallback;
    const backup = `${file}.${stamp(now())}.bak`;
    try { fs.renameSync(file, backup); log(`原清单已备份到 ${path.basename(backup)}`); } catch {}
    write(final);
    return data;
  }

  function ensureLoaded() {
    if (!data) load();
    return data;
  }

  function snapshot() {
    const current = ensureLoaded();
    return {
      version: current.version,
      default: current.default,
      items: current.items.map((item) => ({ ...item })),
    };
  }

  function list() {
    return ensureLoaded().items.map((item) => ({ ...item }));
  }

  function get(id) {
    const text = String(id ?? '').trim();
    if (!text) return null;
    const hit = ensureLoaded().items.find((item) => item.id === text);
    return hit ? { ...hit } : null;
  }

  function rootOf(id) {
    const item = get(id);
    if (!item) return null;
    return item.kind === 'shared' ? sharedRootOf(repoRoot, item.id) : item.root;
  }

  function commit(candidate) {
    const result = check(candidate);
    if (!result.ok) return { ok: false, errors: result.errors, value: null };
    write(result.value);
    return { ok: true, errors: [], value: { ...result.value } };
  }

  function upsert(raw) {
    const current = ensureLoaded();
    const items = current.items.filter((item) => item.id !== raw?.id);
    if (items.length >= MAX_WORKSPACES) {
      return { ok: false, errors: [{ path: 'items', message: `最多 ${MAX_WORKSPACES} 个工作区` }], value: null };
    }
    const candidate = { version: WORKSPACES_VERSION, default: current.default, items: [...items, raw] };
    return commit(candidate);
  }

  function remove(id) {
    const current = ensureLoaded();
    const rest = current.items.filter((item) => item.id !== id);
    if (rest.length === current.items.length) {
      return { ok: false, errors: [{ path: 'id', message: `没有这个工作区：${id}` }], value: null };
    }
    if (rest.length === 0) {
      return { ok: false, errors: [{ path: 'items', message: '至少要有一个工作区' }], value: null };
    }
    const defaultId = current.default === id ? rest[0].id : current.default;
    const result = commit({ version: WORKSPACES_VERSION, default: defaultId, items: rest });
    if (result.ok && defaultId !== current.default) log(`默认工作区已改为「${workspaceTitleOf(rest[0])}」`);
    return result;
  }

  function setDefault(id) {
    const current = ensureLoaded();
    if (!current.items.some((item) => item.id === id)) {
      return { ok: false, errors: [{ path: 'default', message: `默认工作区「${id}」不存在` }], value: null };
    }
    return commit({ version: WORKSPACES_VERSION, default: id, items: current.items });
  }

  return { file, load, snapshot, list, get, remove, setDefault, rootOf, upsert, ensureLoaded };
}

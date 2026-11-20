// 内部技能存储：extensions/skills/<id>/SKILL.md 的新建、启停、删除，以及从仓库安装后的落盘。
//
// 设计边界：
// - 只管理内部目录 extensions/skills；DSH_HOME/skills 与配置里的额外目录是只读来源。
// - 技能是提示词资产，不执行 SKILL.md 里的脚本；落盘的每一个文件都先过路径与大小校验。
// - 所有写入先校验 frontmatter，再备份旧文件；路径必须落在技能根内，拒绝穿越。
import fs from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';

const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_SKILL_BYTES = 256 * 1024;

export class SkillStoreError extends Error {
  constructor(message, code = 'skill_error') {
    super(message);
    this.name = 'SkillStoreError';
    this.code = code;
  }
}

function assertSkillId(id) {
  const text = String(id ?? '').trim();
  if (!SKILL_ID_RE.test(text)) throw new SkillStoreError('技能 id 只能是小写字母/数字/点/下划线/短横线（1–64 位）', 'invalid_id');
  return text;
}

function safeRelPath(name) {
  const text = String(name ?? '').replace(/\\/g, '/').replace(/^\/+/, '');
  const parts = text.split('/').filter(Boolean);
  if (!parts.length || parts.some((part) => part === '..' || part === '.')) {
    throw new SkillStoreError('压缩包包含非法路径', 'invalid_path');
  }
  return parts.join('/');
}

/** 解析 SKILL.md 的 YAML frontmatter（只认文件开头），返回元数据与正文。 */
export function parseSkillDocument(text) {
  const source = String(text ?? '').replace(/^\uFEFF/, '');
  if (!source.startsWith('---')) throw new SkillStoreError('SKILL.md 必须以 --- frontmatter 开头', 'invalid_frontmatter');
  const end = source.indexOf('\n---', 3);
  if (end < 0) throw new SkillStoreError('SKILL.md 的 frontmatter 没有结束标记', 'invalid_frontmatter');
  let meta;
  try {
    meta = parseYaml(source.slice(3, end)) ?? {};
  } catch (error) {
    throw new SkillStoreError(`frontmatter YAML 解析失败：${error?.message ?? error}`, 'invalid_frontmatter');
  }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw new SkillStoreError('frontmatter 必须是对象', 'invalid_frontmatter');
  const name = String(meta.name ?? '').trim();
  const description = String(meta.description ?? '').trim();
  if (!name) throw new SkillStoreError('frontmatter 缺少 name', 'invalid_frontmatter');
  if (!description) throw new SkillStoreError('frontmatter 缺少 description', 'invalid_frontmatter');
  const tags = Array.isArray(meta.tags) ? meta.tags.map((tag) => String(tag).trim()).filter(Boolean) : [];
  return {
    name,
    description,
    version: String(meta.version ?? '').trim(),
    tags,
    body: source.slice(end + 4),
  };
}

export function validateSkillText(text) {
  const source = String(text ?? '');
  if (Buffer.byteLength(source, 'utf8') > MAX_SKILL_BYTES) throw new SkillStoreError('SKILL.md 超过 256KB', 'too_large');
  const parsed = parseSkillDocument(source);
  return { ...parsed, size: Buffer.byteLength(source, 'utf8') };
}

/**
 * @param {object} opts
 * @param {string} opts.root 外部技能根 extensions/skills
 * @param {string} opts.stateFile 启停状态 state/extensions/skills-state.json
 * @param {object} [opts.fs]
 * @param {(line:string)=>void} [opts.log]
 * @param {()=>number} [opts.now]
 */
export function createSkillStore({ root, stateFile, fs: fsImpl = fs, log = () => {}, now = Date.now } = {}) {
  if (!root || !stateFile) throw new SkillStoreError('缺少技能根目录或状态文件', 'misconfigured');
  const rootDir = path.resolve(root);
  const statePath = path.resolve(stateFile);
  const backupDir = path.join(path.dirname(statePath), 'skill-backups');

  function ensureRoot() {
    fsImpl.mkdirSync(rootDir, { recursive: true });
  }

  function dirFor(id) {
    const safe = assertSkillId(id);
    const dir = path.resolve(rootDir, safe);
    if (!dir.startsWith(rootDir + path.sep)) throw new SkillStoreError('技能路径越界', 'invalid_id');
    return dir;
  }

  function readState() {
    try {
      const parsed = JSON.parse(fsImpl.readFileSync(statePath, 'utf8'));
      return {
        active: parsed?.active && typeof parsed.active === 'object' ? parsed.active : {},
      };
    } catch {
      return { active: {} };
    }
  }

  function writeState(state) {
    fsImpl.mkdirSync(path.dirname(statePath), { recursive: true });
    const tmp = `${statePath}.${process.pid}.tmp`;
    fsImpl.writeFileSync(tmp, `${JSON.stringify({ active: state.active }, null, 2)}\n`, 'utf8');
    fsImpl.renameSync(tmp, statePath);
  }

  function list() {
    ensureRoot();
    const state = readState();
    let names = [];
    try {
      names = fsImpl.readdirSync(rootDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink?.())
        .map((entry) => entry.name)
        .filter((name) => SKILL_ID_RE.test(name))
        .sort();
    } catch (error) {
      log(`[skills] 读取外部技能目录失败：${error?.message ?? error}`);
      return [];
    }
    const out = [];
    for (const id of names) {
      const file = path.join(rootDir, id, 'SKILL.md');
      let text;
      try {
        text = fsImpl.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      try {
        const meta = parseSkillDocument(text);
        out.push({
          id,
          name: meta.name,
          description: meta.description,
          version: meta.version,
          tags: meta.tags,
          path: path.join(rootDir, id).replace(/\\/g, '/'),
          source: 'internal',
          editable: true,
          active: state.active[id] !== false,
          size: Buffer.byteLength(text, 'utf8'),
        });
      } catch (error) {
        log(`[skills] 跳过损坏技能 ${id}：${error?.message ?? error}`);
      }
    }
    return out;
  }

  function read(id) {
    const dir = dirFor(id);
    const file = path.join(dir, 'SKILL.md');
    const text = fsImpl.readFileSync(file, 'utf8');
    const meta = validateSkillText(text);
    const state = readState();
    return {
      id: assertSkillId(id),
      ...meta,
      source: 'internal',
      editable: true,
      active: state.active[id] !== false,
      path: dir.replace(/\\/g, '/'),
      content: text,
    };
  }

  function backup(id, content) {
    try {
      fsImpl.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      const file = path.join(backupDir, `${assertSkillId(id)}.${stamp}.md`);
      fsImpl.writeFileSync(file, content, 'utf8');
      return file;
    } catch (error) {
      log(`[skills] 备份 ${id} 失败：${error?.message ?? error}`);
      return '';
    }
  }

  function write(id, content) {
    const safe = assertSkillId(id);
    const text = String(content ?? '');
    const meta = validateSkillText(text);
    const dir = dirFor(safe);
    const file = path.join(dir, 'SKILL.md');
    if (fsImpl.existsSync(file)) backup(safe, fsImpl.readFileSync(file, 'utf8'));
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fsImpl.writeFileSync(tmp, text, 'utf8');
    fsImpl.renameSync(tmp, file);
    const state = readState();
    if (state.active[safe] === false) state.active[safe] = true;
    writeState(state);
    return { id: safe, ...meta, active: true, path: dir.replace(/\\/g, '/'), content: text };
  }

  function remove(id) {
    const dir = dirFor(id);
    if (!fsImpl.existsSync(dir)) throw new SkillStoreError('技能不存在', 'not_found');
    fsImpl.rmSync(dir, { recursive: true, force: true });
    const state = readState();
    if (Object.hasOwn(state.active, id)) {
      delete state.active[id];
      writeState(state);
    }
    return { id, deleted: true };
  }

  /**
   * 任意技能的启停（用户目录与只读来源共用一份状态）：键就是技能 id。
   * 只读来源没有本地目录，写入时用 allowMissing 跳过存在性校验。
   */
  function isActive(id) {
    const safe = String(id ?? '').trim();
    if (!safe) return true;
    return readState().active[safe] !== false;
  }

  function setActive(id, active, { allowMissing = false } = {}) {
    const safe = assertSkillId(id);
    if (!allowMissing && !fsImpl.existsSync(path.join(dirFor(safe), 'SKILL.md'))) {
      throw new SkillStoreError('技能不存在', 'not_found');
    }
    const state = readState();
    state.active[safe] = active !== false;
    writeState(state);
    return { id: safe, active: state.active[safe] };
  }

  /**
   * 落盘从仓库安装的技能：先写进临时目录，整体改名到 extensions/skills/<id>。
   * 同名技能已存在时默认拒绝；replace 时把旧目录挪进备份，避免新旧文件混在一起。
   */
  function install(id, files, { replace = false } = {}) {
    const safe = assertSkillId(id);
    const dir = dirFor(safe);
    const list = Array.isArray(files) ? files : [];
    const skillFile = list.find((entry) => String(entry?.rel ?? '') === 'SKILL.md');
    if (!skillFile) throw new SkillStoreError('技能缺少 SKILL.md', 'missing_skill');
    const skillText = Buffer.isBuffer(skillFile.data) ? skillFile.data.toString('utf8') : String(skillFile.data ?? '');
    const meta = validateSkillText(skillText);
    if (fsImpl.existsSync(dir)) {
      if (!replace) throw new SkillStoreError(`技能 ${safe} 已存在`, 'exists');
      fsImpl.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
      fsImpl.renameSync(dir, path.join(backupDir, `${safe}.${stamp}`));
    }
    const staging = path.join(rootDir, `.install-${safe}-${process.pid}-${now()}`);
    fsImpl.mkdirSync(staging, { recursive: true });
    try {
      for (const entry of list) {
        const rel = safeRelPath(entry?.rel);
        const dest = path.resolve(staging, rel);
        if (!dest.startsWith(path.resolve(staging) + path.sep)) throw new SkillStoreError('技能路径越界', 'invalid_path');
        fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
        const data = Buffer.isBuffer(entry?.data) ? entry.data : Buffer.from(String(entry?.data ?? ''), 'utf8');
        fsImpl.writeFileSync(dest, data);
      }
      fsImpl.renameSync(staging, dir);
    } catch (error) {
      fsImpl.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    const state = readState();
    state.active[safe] = true;
    writeState(state);
    return { id: safe, ...meta, active: true, path: dir.replace(/\\/g, '/') };
  }

  return { root: rootDir, list, read, write, remove, isActive, setActive, install };
}

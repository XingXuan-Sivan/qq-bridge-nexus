// 技能来源（仓库安装）：把「一个仓库地址」变成「可安装的技能清单」，再把选中的技能抓下来。
//
// 口径与生态对齐（vercel-labs/skills 的 `npx skills add`）：
// - 地址：owner/repo、https://github.com/owner/repo、…/tree/<ref>/<子目录>、gitee 同形、.git 结尾；
// - 发现：仓库根 SKILL.md → skills/<name>/SKILL.md → dist/skills/<name>/SKILL.md；
// - 安装：逐个文件从 raw 下拉，只取选中技能目录里的文件，拒绝符号链接/子模块/路径穿越。
//
// 安全边界：只读网络与本地磁盘，不执行仓库里的脚本；只允许 github/gitee 两个域，
// 不跟随重定向，单文件与总量都有上限。抓到的内容一律经过 validateSkillText 才会落盘。
import fs from 'node:fs';
import path from 'node:path';

const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]{0,98}[A-Za-z0-9])?$/;
const REF_RE = /^[A-Za-z0-9._-][A-Za-z0-9._/-]{0,199}$/;
const SKILL_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_SKILL_BYTES = 25 * 1024 * 1024;
const MAX_SKILL_FILES = 1000;
const MAX_DISCOVERED = 24;
const DEFAULT_TIMEOUT_MS = 15000;

const HOSTS = {
  github: {
    api: 'https://api.github.com',
    raw: 'https://raw.githubusercontent.com',
    label: 'GitHub',
  },
  gitee: {
    api: 'https://gitee.com/api/v5',
    raw: 'https://gitee.com',
    label: 'Gitee',
  },
};

export class SkillSourceError extends Error {
  constructor(message, code = 'skill_source_error') {
    super(message);
    this.name = 'SkillSourceError';
    this.code = code;
  }
}

/**
 * 解析仓库地址，返回 host / owner / repo / ref / subdir。
 * tree 地址的 ref 可能带斜杠（分支名里允许 /），所以这里保留 treePath 原文，
 * 由 discover() 逐个候选拆分尝试，直到仓库树能取到。
 */
export function parseSource(input) {
  const text = String(input ?? '').trim();
  if (!text) throw new SkillSourceError('请填写仓库地址', 'invalid_source');
  if (text.length > 300) throw new SkillSourceError('仓库地址过长', 'invalid_source');

  const short = text.match(/^([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/);
  if (short && !text.includes('://') && !text.includes('@')) {
    return buildSource('github', short[1], short[2], null, '');
  }

  const ssh = text.match(/^git@(github\.com|gitee\.com):([A-Za-z0-9._-]+)\/([A-Za-z0-9._-]+?)(?:\.git)?$/);
  if (ssh) return buildSource(hostOf(ssh[1]), ssh[2], ssh[3], null, '');

  let url;
  try {
    url = new URL(text);
  } catch {
    throw new SkillSourceError('不认识的仓库地址：' + text, 'invalid_source');
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new SkillSourceError('仓库地址必须是 http(s) 或 git@ 形式', 'invalid_source');
  }
  const host = hostOf(url.hostname);
  const parts = url.pathname.split('/').filter(Boolean);
  if (parts.length < 2) throw new SkillSourceError('仓库地址缺少 owner/repo', 'invalid_source');
  const owner = parts[0];
  const repo = parts[1].replace(/\.git$/, '');
  if (parts.length === 2) return buildSource(host, owner, repo, null, '');
  if (parts[2] !== 'tree') {
    throw new SkillSourceError('只支持仓库根或 /tree/<ref>/<子目录> 地址', 'invalid_source');
  }
  const treePath = parts.slice(3).join('/');
  if (!treePath) throw new SkillSourceError('tree 地址缺少分支名', 'invalid_source');
  return buildSource(host, owner, repo, null, '', treePath);
}

function hostOf(hostname) {
  const name = String(hostname ?? '').toLowerCase().replace(/^www\./, '');
  if (name === 'github.com') return 'github';
  if (name === 'gitee.com') return 'gitee';
  throw new SkillSourceError('只支持 GitHub 与 Gitee 仓库：' + hostname, 'invalid_source');
}

function buildSource(host, owner, repo, ref, subdir, treePath = '') {
  if (!OWNER_RE.test(owner)) throw new SkillSourceError('owner 不合法：' + owner, 'invalid_source');
  if (!OWNER_RE.test(repo)) throw new SkillSourceError('仓库名不合法：' + repo, 'invalid_source');
  return {
    host,
    owner,
    repo,
    ref: ref ?? null,
    subdir: subdir ?? '',
    treePath,
    label: `${HOSTS[host].label} ${owner}/${repo}`,
    url: `https://${host === 'github' ? 'github.com' : 'gitee.com'}/${owner}/${repo}`,
  };
}

/** tree 地址拆成候选：优先「第一个斜杠前是分支」，再逐步把斜杠并进分支名。 */
function refCandidates(source, fallbackRef) {
  if (!source.treePath) return [{ ref: fallbackRef, subdir: source.subdir ?? '' }];
  const segments = source.treePath.split('/').filter(Boolean);
  const out = [];
  for (let i = segments.length - 1; i >= 1; i -= 1) {
    out.push({ ref: segments.slice(0, i).join('/'), subdir: segments.slice(i).join('/') });
  }
  return out;
}

async function fetchWithPolicy(url, { fetchImpl, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const target = new URL(url);
  if (target.protocol !== 'https:') throw new SkillSourceError('只允许 https 请求', 'blocked_host');
  const allowed = ['api.github.com', 'raw.githubusercontent.com', 'gitee.com', 'api.gitee.com'];
  if (!allowed.includes(target.hostname)) throw new SkillSourceError('不允许的域名：' + target.hostname, 'blocked_host');
  const impl = fetchImpl ?? globalThis.fetch;
  if (typeof impl !== 'function') throw new SkillSourceError('当前运行时不支持 fetch', 'no_fetch');
  let response;
  try {
    response = await impl(target.toString(), {
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        accept: 'application/vnd.github+json, */*',
        'user-agent': 'qq-bridge-nexus',
      },
    });
  } catch (error) {
    throw new SkillSourceError('请求失败：' + (error?.message ?? error), 'network');
  }
  if (!response.ok) {
    const hint = response.status === 404 ? '（仓库或分支不存在，或需要登录）' : '';
    throw new SkillSourceError(`仓库返回 ${response.status}${hint}`, response.status === 404 ? 'not_found' : 'upstream');
  }
  return response;
}

async function fetchJson(url, options) {
  const response = await fetchWithPolicy(url, options);
  try {
    return await response.json();
  } catch {
    throw new SkillSourceError('仓库返回的不是 JSON', 'upstream');
  }
}

async function fetchText(url, options) {
  const response = await fetchWithPolicy(url, options);
  const buffer = Buffer.from(await response.arrayBuffer());
  return { buffer, text: buffer.toString('utf8') };
}

async function fetchBinary(url, options) {
  const response = await fetchWithPolicy(url, options);
  return Buffer.from(await response.arrayBuffer());
}

function apiUrl(source, suffix) {
  return `${HOSTS[source.host].api}${suffix}`;
}

function rawUrl(source, ref, filePath) {
  const encoded = String(filePath).split('/').map(encodeURIComponent).join('/');
  if (source.host === 'gitee') return `https://gitee.com/${source.owner}/${source.repo}/raw/${encodeURIComponent(ref)}/${encoded}`;
  return `https://raw.githubusercontent.com/${source.owner}/${source.repo}/${encodeURIComponent(ref)}/${encoded}`;
}

async function repoDefaultBranch(source, options) {
  const url = source.host === 'gitee'
    ? apiUrl(source, `/repos/${source.owner}/${source.repo}`)
    : apiUrl(source, `/repos/${source.owner}/${source.repo}`);
  const info = await fetchJson(url, options);
  return String(info?.default_branch ?? 'main');
}

async function repoTree(source, ref, options) {
  const url = source.host === 'gitee'
    ? apiUrl(source, `/repos/${source.owner}/${source.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`)
    : apiUrl(source, `/repos/${source.owner}/${source.repo}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
  const data = await fetchJson(url, options);
  if (!Array.isArray(data?.tree)) throw new SkillSourceError('仓库树为空或不可读', 'upstream');
  return { sha: String(data.sha ?? ''), tree: data.tree };
}

/** 从文件清单里挑出技能目录：根 SKILL.md、skills/<name>/SKILL.md、dist/skills/<name>/SKILL.md。 */
export function pickSkillDirs(tree, { scope = '', repo = '' } = {}) {
  const prefix = scope ? `${String(scope).replace(/\/+$/, '')}/` : '';
  const blobs = tree.filter((node) => node?.type === 'blob' && typeof node.path === 'string');
  const found = new Map();
  const add = (dir, id) => {
    const key = dir.replace(/\/+$/, '');
    if (found.has(key)) return;
    if (!SKILL_ID_RE.test(id)) return;
    found.set(key, { dir: key, id });
  };
  const rootSkill = `${prefix}SKILL.md`;
  if (blobs.some((node) => node.path === rootSkill)) {
    const id = String(repo || path.basename(prefix || 'skill')).toLowerCase().replace(/[^a-z0-9._-]/g, '-');
    add(prefix.replace(/\/+$/, ''), id || 'skill');
  }
  const nestedRe = /(?:^|\/)(?:dist\/skills|skills)\/([A-Za-z0-9._-]{1,64})\/SKILL\.md$/;
  for (const node of blobs) {
    if (prefix && !node.path.startsWith(prefix)) continue;
    const match = node.path.match(nestedRe);
    if (!match) continue;
    const dir = node.path.slice(0, -'/SKILL.md'.length);
    add(dir, match[1]);
  }
  return [...found.values()]
    .map((entry) => {
      const files = blobs.filter((node) => node.path.startsWith(`${entry.dir}/`));
      const bytes = files.reduce((sum, node) => sum + (Number(node.size) || 0), 0);
      return { ...entry, files: files.length, bytes };
    })
    .sort((left, right) => left.id.localeCompare(right.id));
}

/**
 * 读取仓库并列出可安装的技能。
 * @returns {Promise<{source:object, ref:string, sha:string, skills:Array}>}
 */
export async function discover(input, options = {}) {
  const source = typeof input === 'string' ? parseSource(input) : input;
  const fallbackRef = source.ref ?? await repoDefaultBranch(source, options);
  const candidates = refCandidates(source, fallbackRef);
  let lastError = null;
  for (const candidate of candidates) {
    if (!REF_RE.test(candidate.ref)) continue;
    let tree;
    try {
      tree = await repoTree(source, candidate.ref, options);
    } catch (error) {
      lastError = error;
      continue;
    }
    const skills = pickSkillDirs(tree.tree, { scope: candidate.subdir, repo: source.repo }).slice(0, MAX_DISCOVERED);
    const withMeta = [];
    for (const skill of skills) {
      const filePath = `${skill.dir}/SKILL.md`;
      const node = tree.tree.find((item) => item?.path === filePath && item?.type === 'blob');
      const head = await fetchText(rawUrl(source, candidate.ref, filePath), options)
        .then(({ text }) => parseFrontmatter(text))
        .catch(() => null);
      withMeta.push({
        ...skill,
        name: head?.name || skill.id,
        description: head?.description || '',
        blob: String(node?.sha ?? ''),
      });
    }
    return {
      source: { ...source, ref: candidate.ref, subdir: candidate.subdir },
      ref: candidate.ref,
      sha: tree.sha,
      tree: tree.tree,
      skills: withMeta,
    };
  }
  throw lastError ?? new SkillSourceError('没有找到可读的仓库树', 'not_found');
}

function parseFrontmatter(text) {
  const source = String(text ?? '');
  const name = source.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  const description = source.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '';
  return { name, description };
}

/** 下选中技能的每个文件（用 tree 的逐文件清单，不整仓下载）。 */
export async function fetchSkillFiles(source, ref, dir, tree, options = {}) {
  const prefix = `${dir.replace(/\/+$/, '')}/`;
  const nodes = tree.filter((node) => node?.type === 'blob' && node.path.startsWith(prefix));
  if (!nodes.length) throw new SkillSourceError('技能目录里没有文件', 'not_found');
  if (nodes.length > MAX_SKILL_FILES) throw new SkillSourceError(`技能文件过多（${nodes.length} > ${MAX_SKILL_FILES}）`, 'too_many_files');
  const total = nodes.reduce((sum, node) => sum + (Number(node.size) || 0), 0);
  if (total > MAX_SKILL_BYTES) throw new SkillSourceError(`技能内容超过 ${MAX_SKILL_BYTES / 1024 / 1024}MB`, 'too_large');
  const files = [];
  for (const node of nodes) {
    const size = Number(node.size) || 0;
    if (size > MAX_FILE_BYTES) throw new SkillSourceError(`单个文件超过 ${MAX_FILE_BYTES / 1024}KB：${node.path}`, 'too_large');
    const rel = node.path.slice(prefix.length);
    if (!rel || rel.split('/').includes('..')) throw new SkillSourceError('技能包含非法路径', 'invalid_path');
    const data = await fetchBinary(rawUrl(source, ref, node.path), options);
    files.push({ rel, data });
  }
  if (!files.some((file) => file.rel === 'SKILL.md')) throw new SkillSourceError('技能目录缺少 SKILL.md', 'missing_skill');
  return files;
}

/** 安装技能的来源记录：state/extensions/skill-sources.json。 */
export function readOriginIndex(file, fsImpl = fs) {
  try {
    const parsed = JSON.parse(fsImpl.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeOriginIndex(file, map, fsImpl = fs) {
  const target = path.resolve(file);
  fsImpl.mkdirSync(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  const sorted = Object.fromEntries(Object.entries(map ?? {}).sort(([left], [right]) => left.localeCompare(right)));
  fsImpl.writeFileSync(tmp, `${JSON.stringify(sorted, null, 2)}\n`, 'utf8');
  fsImpl.renameSync(tmp, target);
}

/** 来源记录里保存一份可读标签，列表直接展示，不必再请求网络。 */
export function originLabel(origin) {
  if (!origin?.host || !origin?.owner || !origin?.repo) return '';
  const sha = String(origin.blob ?? origin.sha ?? '').slice(0, 7);
  const where = `@${sha}`;
  return `${HOSTS[origin.host]?.label ?? origin.host} ${origin.owner}/${origin.repo}${where}`;
}

export { HOSTS, MAX_SKILL_BYTES, MAX_SKILL_FILES, MAX_FILE_BYTES };

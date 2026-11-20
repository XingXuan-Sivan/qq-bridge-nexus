import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  discover,
  fetchSkillFiles,
  originLabel,
  parseSource,
  pickSkillDirs,
  readOriginIndex,
  writeOriginIndex,
} from '../src/extensions/skill-source.mjs';

function skillText(name) {
  return `---\nname: ${name}\ndescription: ${name} 的说明\n---\n\n正文 ${name}\n`;
}

function jsonResponse(body, status = 200) {
  return {
    ok: status < 400,
    status,
    json: async () => body,
    arrayBuffer: async () => Buffer.from(JSON.stringify(body)),
  };
}

function textResponse(text) {
  const buffer = Buffer.from(text, 'utf8');
  return { ok: true, status: 200, json: async () => ({}), arrayBuffer: async () => buffer };
}

/** 一个最小的假仓库：repo 信息 + 树 + raw 文件，够覆盖发现与抓取两条链路。 */
function mockRepo({ files } = {}) {
  const contents = files ?? {
    'SKILL.md': skillText('root-skill'),
    'skills/alpha/SKILL.md': skillText('alpha'),
    'skills/alpha/refs/tip.txt': 'tip',
    'skills/beta/SKILL.md': skillText('beta'),
    'dist/skills/gamma/SKILL.md': skillText('gamma'),
  };
  const tree = Object.entries(contents).map(([file, text]) => ({
    path: file,
    type: 'blob',
    size: Buffer.byteLength(text),
    sha: `blob-${file.length}`,
  }));
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes('api.github.com/repos/o/r/git/trees/')) return jsonResponse({ sha: 'treesha', tree });
    if (url.endsWith('api.github.com/repos/o/r')) return jsonResponse({ default_branch: 'main' });
    if (url.includes('raw.githubusercontent.com')) {
      const marker = '/main/';
      const rel = decodeURIComponent(url.slice(url.indexOf(marker) + marker.length));
      if (contents[rel] === undefined) return { ok: false, status: 404 };
      return textResponse(contents[rel]);
    }
    return { ok: false, status: 404 };
  };
  return { fetchImpl, calls, tree };
}

test('parseSource：短名 / URL / tree 子目录 / gitee / git@', () => {
  assert.deepEqual(
    parseSource('vercel-labs/skills'),
    {
      host: 'github',
      owner: 'vercel-labs',
      repo: 'skills',
      ref: null,
      subdir: '',
      treePath: '',
      label: 'GitHub vercel-labs/skills',
      url: 'https://github.com/vercel-labs/skills',
    },
  );
  assert.equal(parseSource('https://github.com/o/r.git').repo, 'r');
  assert.equal(parseSource('git@github.com:o/r.git').owner, 'o');
  const tree = parseSource('https://github.com/o/r/tree/main/skills/alpha');
  assert.equal(tree.treePath, 'main/skills/alpha');
  const gitee = parseSource('https://gitee.com/o/r');
  assert.equal(gitee.host, 'gitee');
  assert.equal(gitee.label, 'Gitee o/r');
  assert.throws(() => parseSource(''), /请填写仓库地址/);
  assert.throws(() => parseSource('https://gitlab.com/o/r'), /只支持 GitHub 与 Gitee/);
  assert.throws(() => parseSource('https://github.com/o/r/blob/main/x'), /tree/);
});

test('pickSkillDirs：根目录、skills/、dist/skills/ 与子目录范围', () => {
  const { tree } = mockRepo();
  const all = pickSkillDirs(tree, { repo: 'demo-repo' });
  assert.deepEqual(all.map((item) => item.id), ['alpha', 'beta', 'demo-repo', 'gamma']);
  assert.equal(all.find((item) => item.id === 'alpha').files, 2);
  const scoped = pickSkillDirs(tree, { scope: 'skills', repo: 'demo-repo' });
  assert.deepEqual(scoped.map((item) => item.id), ['alpha', 'beta']);
});

test('discover：读仓库树、识别技能、带上 SKILL.md 的 blob', async () => {
  const { fetchImpl, calls } = mockRepo();
  const result = await discover('o/r', { fetchImpl });
  assert.equal(result.ref, 'main');
  assert.equal(result.sha, 'treesha');
  assert.deepEqual(result.skills.map((skill) => skill.id), ['alpha', 'beta', 'gamma', 'r']);
  const alpha = result.skills.find((skill) => skill.id === 'alpha');
  assert.equal(alpha.name, 'alpha');
  assert.equal(alpha.description, 'alpha 的说明');
  assert.match(alpha.blob, /^blob-/);
  assert.equal(alpha.dir, 'skills/alpha');
  assert.equal(calls.some((url) => url.includes('/git/trees/main?recursive=1')), true);
});

test('discover：tree 地址把子目录当作用户指定的范围', async () => {
  const { fetchImpl } = mockRepo();
  const result = await discover('https://github.com/o/r/tree/main/skills', { fetchImpl });
  assert.equal(result.ref, 'main');
  assert.deepEqual(result.skills.map((skill) => skill.id), ['alpha', 'beta']);
});

test('discover：仓库取不到时报 not_found', async () => {
  const fetchImpl = async () => ({ ok: false, status: 404, json: async () => ({}) });
  await assert.rejects(() => discover('o/r', { fetchImpl }), /404/);
});

test('fetchSkillFiles：只取选中目录、校验路径与大小', async () => {
  const { fetchImpl, tree } = mockRepo();
  const source = parseSource('o/r');
  const files = await fetchSkillFiles(source, 'main', 'skills/alpha', tree, { fetchImpl });
  assert.deepEqual(files.map((file) => file.rel).sort(), ['SKILL.md', 'refs/tip.txt']);
  assert.match(files.find((file) => file.rel === 'SKILL.md').data.toString('utf8'), /name: alpha/);

  const escapeTree = [
    { path: 'skills/alpha/SKILL.md', type: 'blob', size: 10, sha: 'a' },
    { path: 'skills/alpha/../../evil.txt', type: 'blob', size: 10, sha: 'b' },
  ];
  await assert.rejects(() => fetchSkillFiles(source, 'main', 'skills/alpha', escapeTree, { fetchImpl }), /非法路径/);

  const hugeTree = [{ path: 'skills/alpha/SKILL.md', type: 'blob', size: 2 * 1024 * 1024, sha: 'c' }];
  await assert.rejects(() => fetchSkillFiles(source, 'main', 'skills/alpha', hugeTree, { fetchImpl }), /单个文件超过/);

  const noSkillTree = [{ path: 'skills/alpha/readme.txt', type: 'blob', size: 10, sha: 'd' }];
  const readmeOnly = mockRepo({ files: { 'skills/alpha/readme.txt': '只有一个说明文件' } });
  await assert.rejects(
    () => fetchSkillFiles(source, 'main', 'skills/alpha', noSkillTree, { fetchImpl: readmeOnly.fetchImpl }),
    /缺少 SKILL.md/,
  );
});

test('来源记录：读写状态文件并生成可读标签', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-source-'));
  try {
    const file = path.join(base, 'extensions', 'skill-sources.json');
    assert.deepEqual(readOriginIndex(file), {});
    writeOriginIndex(file, {
      beta: { host: 'github', owner: 'o', repo: 'r', ref: 'main', blob: 'abcdef123456', source: 'o/r' },
      alpha: { host: 'gitee', owner: 'o', repo: 'r', ref: 'main', blob: '1234567890', source: 'https://gitee.com/o/r' },
    });
    const map = readOriginIndex(file);
    assert.deepEqual(Object.keys(map), ['alpha', 'beta']);
    assert.equal(originLabel(map.beta), 'GitHub o/r@abcdef1');
    assert.equal(originLabel(map.alpha), 'Gitee o/r@1234567');
    assert.equal(originLabel(null), '');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

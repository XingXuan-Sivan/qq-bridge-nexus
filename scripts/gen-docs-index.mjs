#!/usr/bin/env node
// 生成 docs/README.md（文档索引）。单一来源是各篇文档的标题与首段，不另存一份清单。
// 用法：node scripts/gen-docs-index.mjs [--check]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOCS = path.join(ROOT, 'docs');
const INDEX = path.join(DOCS, 'README.md');
const check = process.argv.includes('--check');

/** 目录 → 一句话用途。顺序即索引顺序。 */
const SECTIONS = [
  ['spec', '现行契约：系统现在是这样工作的。改代码前先看这里，代码与它不一致时以它为准再改代码。'],
  ['guides', '操作指南：怎么装、怎么配、怎么部署、怎么加一个平台。'],
  ['release', '版本说明：每个已发布版本改了什么、怎么升级。'],
  ['design', '过程稿：设计、规格、基线、任务清单与复核记录。解释「为什么变成现在这样」，不描述当下的契约。'],
  ['archive', '已废弃：被新文档取代的旧稿，只作历史参照。'],
];

const GROUPS = [
  ['ACTION', '动作'], ['PLATFORM', '平台'], ['SESSION', '会话'], ['PRESENCE', '在场'],
  ['MESSAGE', '消息'], ['SCHEDULING', '调度'], ['PROMPT', '提示词'], ['PERMISSION', '权限'],
  ['CONSOLE', '控制台'], ['MEDIA', '媒体'], ['STICKER', '表情'], ['MEMORY', '记忆'],
  ['WORKSPACE', '工作区'], ['OPS', '运维'], ['EXTENSION', '扩展'], ['PROFILE', '档案'],
  ['COMMAND', '命令'], ['HTTP', '接口'], ['PERSONA', '人格'], ['FOLDER', '仓库'],
  ['DEVELOPMENT', '开发'], ['QUESTIONS', '提问'], ['AGENT', 'Agent'], ['DSH', '部署'],
];

function listMarkdown(dir, base = '') {
  const abs = path.join(dir, base);
  if (!fs.existsSync(abs)) return [];
  const out = [];
  for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) { out.push(...listMarkdown(dir, rel)); continue; }
    if (!entry.name.endsWith('.md') || entry.name === 'README.md') continue;
    out.push(rel);
  }
  return out.sort();
}

function readDoc(rel) {
  const text = fs.readFileSync(path.join(DOCS, rel), 'utf8');
  const lines = text.split(/\r?\n/);
  let title = '';
  let start = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const m = /^#\s+(.+?)\s*$/.exec(lines[i]);
    if (m) { title = m[1].replace(/[（(].*?[）)]\s*$/, '').trim(); start = i + 1; break; }
  }
  if (!title) title = path.basename(rel, '.md');
  let summary = '';
  let fence = false;
  const META = /^(状态|日期|更新时间|更新|版本|适用|目标读者|读者|本文|范围)[：:]/;
  for (let i = start; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line.startsWith('```')) { fence = !fence; continue; }
    if (fence || !line) continue;
    if (line.startsWith('#') || line.startsWith('|') || line.startsWith('---')) continue;
    const plain = line.replace(/^>\s*/, '').replace(/^[-*]\s+/, '').replace(/^\*\*([^*]+)\*\*[：:]?/, '$1：');
    if (META.test(plain)) continue;
    if (/^[-*•]/.test(line) || /[：:]$/.test(plain)) continue;
    if (/^(规格稿|设计稿|设计规格|关系[：:]|配套|相关[：:]|历史批次|本文档|文档间|分工[：:]|涉及[：:])/.test(plain)) continue;
    summary = line
      .replace(/^>\s*/, '')
      .replace(/`([^`]*)`/g, '$1')
      .replace(/\*\*([^*]*)\*\*/g, '$1')
      .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/[\u{1F300}-\u{1FAFF}\u2600-\u27BF]/gu, '')
      .trim();
    const cut = summary.search(/[。！？!?]/);
    if (cut > 0) summary = summary.slice(0, cut + 1);
    if (summary.length > 80) summary = `${summary.slice(0, 78)}…`;
    break;
  }
  return { title, summary, updated: mtime(rel) };
}

function mtime(rel) {
  const d = fs.statSync(path.join(DOCS, rel)).mtime;
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function groupOf(name) {
  const key = name.split('_')[0].toUpperCase();
  const hit = GROUPS.find(([prefix]) => prefix === key);
  return hit ? hit[1] : '其它';
}

function render() {
  const parts = [];
  parts.push('# 文档索引');
  parts.push('');
  parts.push('这份文件由 `scripts/gen-docs-index.mjs` 生成，内容来自各篇文档的标题与首段，请改文档本身而不是改这里。');
  parts.push('新增一篇文档后跑一次 `npm run docs:index`；`npm run docs:index:check` 在提交前确认索引没有过期。');
  parts.push('');
  parts.push('## 目录约定');
  parts.push('');
  parts.push('| 目录 | 放什么 |');
  parts.push('| --- | --- |');
  for (const [dir, desc] of SECTIONS) parts.push(`| \`docs/${dir}/\` | ${desc} |`);
  parts.push(`| \`docs/_internal/\` | 仅在本地存在的工作笔记（已被 gitignore），不参与索引。 |`);
  parts.push('');

  for (const [dir] of SECTIONS) {
    const files = listMarkdown(DOCS, dir);
    if (!files.length) continue;
    parts.push(`## ${dir}/`);
    parts.push('');
    if (dir === 'spec' || dir === 'design') {
      const groups = new Map();
      for (const rel of files) {
        const name = path.basename(rel);
        const g = groupOf(name);
        if (!groups.has(g)) groups.set(g, []);
        groups.get(g).push(rel);
      }
      const ordered = GROUPS.map(([, label]) => label).filter((label) => groups.has(label));
      if (groups.has('其它')) ordered.push('其它');
      for (const label of ordered) {
        parts.push(`### ${label}`);
        parts.push('');
        parts.push('| 文档 | 说明 | 更新 |');
        parts.push('| --- | --- | --- |');
        for (const rel of groups.get(label)) {
          const { title, summary, updated } = readDoc(rel);
          parts.push(`| [${title}](<${rel}>) | ${summary || '—'} | ${updated} |`);
        }
        parts.push('');
      }
    } else {
      parts.push('| 文档 | 说明 | 更新 |');
      parts.push('| --- | --- | --- |');
      for (const rel of files) {
        const { title, summary, updated } = readDoc(rel);
        parts.push(`| [${title}](<${rel}>) | ${summary || '—'} | ${updated} |`);
      }
      parts.push('');
    }
  }

  parts.push('## 想找什么');
  parts.push('');
  parts.push('| 想做的事 | 看哪篇 |');
  parts.push('| --- | --- |');
  const SEEK = [
    ['把桥接跑到能收发消息', 'guides/DSH_SETUP.md'],
    ['部署到自己的机器 / 升级到新版本', 'guides/DSH_DEPLOYMENT.md'],
    ['加一个新的聊天平台', 'guides/ADD_USER_PLATFORM.md'],
    ['写第一个插件 / 给插件加能力', 'guides/PLUGIN_AUTHORING.md'],
    ['理解动作、工具与提示词的关系', 'spec/ACTION_MODEL.md'],
    ['改会话标识、发言准入或投递回执', 'spec/SESSION_ADMISSION.md'],
    ['调度、唤醒、节奏', 'spec/SCHEDULING_SPEC.md'],
    ['阅读整体调度流程图与两代体验对照', 'guides/SCHEDULING_CONVERSATION.md'],
    ['改提示词的分层与投递', 'spec/PROMPT_BUDGET.md'],
    ['改控制台的页面或表单', 'spec/CONSOLE.md'],
    ['加 MCP server、技能或插件', 'spec/EXTENSION_PLATFORM.md'],
    ['看某个版本改了什么', 'release/'],
    ['看某次改造当初为什么这么设计', 'design/'],
  ];
  for (const [need, where] of SEEK) if (fs.existsSync(path.join(DOCS, where))) parts.push(`| ${need} | [\`${where}\`](<${where}>) |`);
  parts.push('');
  return `${parts.join('\n')}`;
}

const next = render();
if (check) {
  const current = fs.existsSync(INDEX) ? fs.readFileSync(INDEX, 'utf8') : '';
  if (current.replace(/\r\n/g, '\n') !== next) {
    console.error('docs/README.md 与文档现状不一致，跑 `npm run docs:index` 重新生成。');
    process.exit(1);
  }
  console.log('docs/README.md 是最新的');
} else {
  fs.writeFileSync(INDEX, next);
  console.log(`docs/README.md 已生成（${next.split('\n').length} 行）`);
}

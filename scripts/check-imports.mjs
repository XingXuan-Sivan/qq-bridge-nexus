#!/usr/bin/env node
// 导入自检：每个 `import { a, b } from './x.mjs'` 里的名字，目标模块必须真的导出。
// 为什么要这道闸：拼错的名字、批量改名留下的双前缀，`node --check` 查不出来，
// 测试也不一定跑到，只有进程真启动时才在链接阶段炸（线上表现是崩溃重启）。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const ROOT = path.resolve(import.meta.dirname, '..');
const SCAN_DIRS = ['src', 'run'];
const IMPORT_RE = /import\s*\{([\s\S]*?)\}\s*from\s*['"]([^'"]+)['"]/g;

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.name.endsWith('.mjs')) yield full;
  }
}

function namesIn(clause) {
  return clause
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => part.replace(/^type\s+/, ''))
    .map((part) => {
      const m = part.match(/^(\S+)(?:\s+as\s+(\S+))?$/);
      return m ? { source: m[1], local: m[2] ?? m[1] } : null;
    })
    .filter(Boolean);
}

export async function checkImports({ root = ROOT, dirs = SCAN_DIRS, log = console.log } = {}) {
  const problems = [];
  let checked = 0;
  let files = 0;
  for (const dir of dirs) {
    const abs = path.join(root, dir);
    if (!fs.existsSync(abs)) continue;
    for (const file of walk(abs)) {
      const text = fs.readFileSync(file, 'utf8');
      if (!text.includes(' from ')) continue;
      files += 1;
      for (const match of text.matchAll(IMPORT_RE)) {
        const spec = match[2];
        if (!spec.startsWith('.')) continue;
        const target = path.resolve(path.dirname(file), spec);
        let mod;
        try {
          mod = await import(pathToFileURL(target).href);
        } catch (error) {
          problems.push(`${path.relative(root, file)} → ${spec}：导入目标失败（${error.message}）`);
          continue;
        }
        for (const name of namesIn(match[1])) {
          checked += 1;
          if (!(name.source in mod)) {
            problems.push(`${path.relative(root, file)} → ${spec}：没有导出 ${name.source}`);
          }
        }
      }
    }
  }
  if (problems.length) {
    log(`❌ 导入自检：${problems.length} 处名字对不上`);
    for (const problem of problems) log(`   - ${problem}`);
    return { ok: false, problems, checked, files };
  }
  log(`✅ 导入自检通过：${files} 个文件、${checked} 个具名导入都有对应导出`);
  return { ok: true, problems: [], checked, files };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const result = await checkImports();
  process.exitCode = result.ok ? 0 : 1;
}

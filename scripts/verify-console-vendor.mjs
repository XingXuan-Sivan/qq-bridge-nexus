// 校验入库的 console vendor 是否与源码一致：逐个重建到 vendor 目录里的临时文件，比 sha256。
// 只报警、不失败——vendor 只在新增能力（新的 CM6 扩展 / 换渲染库）时才需要重建，平时不会变。
import * as esbuild from 'esbuild';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';

const TARGETS = [
  {
    label: '代码编辑器',
    entry: 'public/console/components/code-editor/entry.mjs',
    global: 'ConsoleCM',
    outfile: 'public/console/components/code-editor/vendor/codemirror.js',
    hint: '新增或修改了 CM6 能力时请运行 npm run build:console-vendor',
  },
  {
    label: 'Markdown',
    entry: 'public/console/components/markdown/entry.mjs',
    global: 'ConsoleMarkdown',
    outfile: 'public/console/components/markdown/vendor/markdown.js',
    hint: '换库或升级 marked / DOMPurify 时请运行 npm run build:console-vendor',
  },
];

const sha = (file) => createHash('sha256').update(readFileSync(file)).digest('hex');

for (const target of TARGETS) {
  // 写到仓库内而不是系统临时目录：沙箱下 %TEMP% 可能不可写，工作区一定可写。
  const temp = join('public/console/components', target.entry.split('/')[3], `.verify-${process.pid}.js`);
  try {
    await esbuild.build({
      entryPoints: [target.entry],
      bundle: true,
      format: 'iife',
      globalName: target.global,
      outfile: temp,
      minify: true,
      sourcemap: false,
      target: ['es2020'],
      legalComments: 'none',
      logLevel: 'silent',
    });
    const a = sha(target.outfile);
    const b = sha(temp);
    if (a === b) {
      console.log(`${target.label} vendor OK (${a.slice(0, 12)})`);
    } else {
      console.warn(`[warn] ${target.label} vendor 与源码不一致：入库 ${a.slice(0, 12)} / 重建 ${b.slice(0, 12)}`);
      console.warn(`       ${target.hint}`);
    }
  } finally {
    rmSync(temp, { force: true });
  }
}

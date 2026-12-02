// 构建控制台 vendor：CodeMirror 6（代码编辑器）与 marked + DOMPurify（Markdown 渲染）。
// 源码入口与产物都放在各自组件目录里：public/console/components/<name>/
//   entry.mjs            胶水（只暴露能力，不写死主题与渲染策略）
//   vendor/<file>.js     产物（已入库，运行时不需要 node_modules）
import * as esbuild from 'esbuild';

const TARGETS = [
  {
    entry: 'public/console/components/code-editor/entry.mjs',
    global: 'ConsoleCM',
    outfile: 'public/console/components/code-editor/vendor/codemirror.js',
  },
  {
    entry: 'public/console/components/markdown/entry.mjs',
    global: 'ConsoleMarkdown',
    outfile: 'public/console/components/markdown/vendor/markdown.js',
  },
];

for (const target of TARGETS) {
  await esbuild.build({
    entryPoints: [target.entry],
    bundle: true,
    format: 'iife',
    globalName: target.global,
    outfile: target.outfile,
    minify: true,
    sourcemap: false,
    target: ['es2020'],
    legalComments: 'none',
  });
  console.log(`built ${target.outfile}`);
}

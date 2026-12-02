// 控制台 Markdown vendor 入口（marked + DOMPurify + highlight.js）。
// 只暴露能力：渲染策略、图片解析、代码块的标题栏与复制按钮、样式都在 markdown.js / markdown.css，
// 因此调样式不需要重新构建；只有换库、升级库或增删语言才需要重建。
//
// 构建：npm run build:console-vendor
// 产物：public/console/components/markdown/vendor/markdown.js（已入库，运行时不需要 node_modules）
import { marked } from 'marked';
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/core';
import bash from 'highlight.js/lib/languages/bash';
import css from 'highlight.js/lib/languages/css';
import diff from 'highlight.js/lib/languages/diff';
import ini from 'highlight.js/lib/languages/ini';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import powershell from 'highlight.js/lib/languages/powershell';
import python from 'highlight.js/lib/languages/python';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';

// 控制台里出现的代码块基本就是这些：命令行、配置、前端/脚本。
// 用 lib/core 逐个注册，避免整包（约 400 KB）里塞进用不到的语言。
const LANGUAGES = {
  bash, css, diff, ini, javascript, json, markdown, powershell, python, sql, typescript, xml, yaml,
};

for (const [name, language] of Object.entries(LANGUAGES)) {
  hljs.registerLanguage(name, language);
}
// 常见别名（README 里常写 sh / js / ts / py / yml / html / ps1）
for (const [alias, name] of [['sh', 'bash'], ['js', 'javascript'], ['ts', 'typescript'], ['py', 'python'], ['yml', 'yaml'], ['html', 'xml'], ['ps1', 'powershell'], ['md', 'markdown']]) {
  hljs.registerAliases([alias], { languageName: name });
}

/** 代码高亮：未注册的语言返回 null，由调用方按纯文本处理。 */
export function highlight(code, language) {
  const name = String(language ?? '').trim().toLowerCase();
  if (!name || !hljs.getLanguage(name)) return null;
  return hljs.highlight(code, { language: name, ignoreIllegals: true }).value;
}

export { marked, DOMPurify };

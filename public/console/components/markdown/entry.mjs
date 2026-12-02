// 控制台 Markdown vendor 入口（marked + DOMPurify）。
// 只暴露能力：渲染策略、图片解析与样式都在 markdown.js / markdown.css，
// 因此调样式不需要重新构建；只有换库或升级库版本才需要重建。
//
// 构建：npm run build:console-vendor
// 产物：public/console/components/markdown/vendor/markdown.js（已入库，运行时不需要 node_modules）
import { marked } from 'marked';
import DOMPurify from 'dompurify';

export { marked, DOMPurify };

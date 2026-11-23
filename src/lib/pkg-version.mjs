// 产品版本只有一个来源：package.json。
// 任何需要对外声明“自己是什么版本”的地方（bridge 的 /api/status、MCP 的 serverInfo）
// 都从这里读，发版只改一处。
import fs from 'node:fs';

const PACKAGE_URL = new URL('../../package.json', import.meta.url);

/** @returns {string} package.json 的 version；读不到时返回 'unknown'（不要静默假装成 0.0.0）。 */
export function productVersion() {
  try {
    const text = fs.readFileSync(PACKAGE_URL, 'utf8').replace(/^\uFEFF/, '');
    return String(JSON.parse(text).version ?? 'unknown');
  } catch {
    return 'unknown';
  }
}

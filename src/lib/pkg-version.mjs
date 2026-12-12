// 产品版本只有一个来源：package.json。
// 任何需要对外声明“自己是什么版本”的地方（bridge 的 /api/status、MCP 的 serverInfo）
// 都从这里读，发版只改一处。
import fs from 'node:fs';

const PACKAGE_URL = new URL('../../package.json', import.meta.url);

function readPackage() {
  try {
    return JSON.parse(fs.readFileSync(PACKAGE_URL, 'utf8').replace(/^\uFEFF/, ''));
  } catch {
    return null;
  }
}

/** @returns {string} package.json 的 version；读不到时返回 'unknown'（不要静默假装成 0.0.0）。 */
export function productVersion() {
  return String(readPackage()?.version ?? 'unknown');
}

/**
 * @returns {string | null} package.json 的 repository 地址（字符串写法或 { url } 写法）。
 * 侧栏的「新版本」要读本仓库在 GitHub 上的 Release，地址也只认这一处。
 */
export function productRepository() {
  const repo = readPackage()?.repository;
  const url = typeof repo === 'string' ? repo : repo?.url;
  return typeof url === 'string' && url ? url : null;
}

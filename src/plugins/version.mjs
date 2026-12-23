// 版本口径：插件版本、索引条目里的版本、插件声明的桥接版本区间都在这里判。
//
// 只认严格的 x.y.z；区间是「逗号分隔的且」——`>=0.5.0,<1.0.0`，
// 不带比较符的写法按「等于」处理，空区间表示不限版本。

export const VERSION_RE = /^\d+\.\d+\.\d+$/;

const RANGE_OPS = ['>=', '<=', '>', '<', '='];
const RANGE_MAX_CHARS = 64;
const RANGE_MAX_PARTS = 8;

/**
 * 比较两个 x.y.z 版本。
 * @param {string} left
 * @param {string} right
 * @returns {-1|0|1} 左小于右给 -1，相等给 0
 */
export function compareVersion(left, right) {
  const a = String(left ?? '').split('.');
  const b = String(right ?? '').split('.');
  for (let i = 0; i < 3; i += 1) {
    const x = Number.parseInt(a[i] ?? '0', 10) || 0;
    const y = Number.parseInt(b[i] ?? '0', 10) || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}

/**
 * 解析版本区间。
 * @param {unknown} expr 例如 `>=0.5.0,<1.0.0`
 * @returns {{ ok: true, checks: Array<{ op: string, version: string }> } | { ok: false, reason: string }}
 */
export function parseRange(expr) {
  const raw = typeof expr === 'string' ? expr.trim() : '';
  if (!raw) return { ok: false, reason: '不能为空' };
  if (raw.length > RANGE_MAX_CHARS) return { ok: false, reason: `不超过 ${RANGE_MAX_CHARS} 个字符` };
  const parts = raw.split(',').map((part) => part.trim());
  if (parts.length > RANGE_MAX_PARTS) return { ok: false, reason: `最多 ${RANGE_MAX_PARTS} 段` };
  const checks = [];
  for (const part of parts) {
    const matched = /^(>=|<=|>|<|=)?\s*(\d+\.\d+\.\d+)$/.exec(part);
    if (!matched) {
      return { ok: false, reason: `「${part}」不是「比较符 + x.y.z」的写法` };
    }
    const op = RANGE_OPS.includes(matched[1]) ? matched[1] : '=';
    checks.push({ op, version: matched[2] });
  }
  return { ok: true, checks };
}

/**
 * 版本是否落在区间内。空区间表示不限版本。
 * @param {string} version 当前版本
 * @param {string} expr 版本区间
 * @returns {boolean}
 */
export function satisfiesRange(version, expr) {
  const raw = typeof expr === 'string' ? expr.trim() : '';
  if (!raw) return true;
  const parsed = parseRange(raw);
  if (!parsed.ok) return false;
  return parsed.checks.every(({ op, version: bound }) => {
    const order = compareVersion(version, bound);
    if (op === '>') return order > 0;
    if (op === '>=') return order >= 0;
    if (op === '<') return order < 0;
    if (op === '<=') return order <= 0;
    return order === 0;
  });
}

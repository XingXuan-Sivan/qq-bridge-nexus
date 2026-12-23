// 版本号比较：全仓只有这一份。
// SnowLuma 安装助手与「系统新版本」都靠它判断「谁更新」，避免两处各写一套、对不齐「1.9 vs 1.10」。

/** 比较 1.14.22 这样的版本号（容忍前缀 v 与 - 分段）；返回 -1 / 0 / 1。 */
export function compareVersions(a, b) {
  const pa = String(a ?? '').replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = String(b ?? '').replace(/^v/i, '').split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d) return d > 0 ? 1 : -1;
  }
  return 0;
}

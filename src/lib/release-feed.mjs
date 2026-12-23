// 系统新版本：读本仓库在 GitHub 上的最新 Release（只读、带缓存）。
//
// 与 src/lib/system-update.mjs 的分工：
//   · system-update：判「本地这个 git 工作区能不能安全快进」，管的是代码本身；
//   · 这里：只回答「远端最新发布是哪个版本、正文写了什么」，给侧栏的版本号与更新弹窗用。
// 两者都不下载、不重启，更新动作仍只由用户点「更新」触发（POST /api/system/update）。
//
// fetch 与时钟都从外面注入：测试用假响应，不真的打 GitHub。

import { compareVersions } from './version.mjs';

/** 成功结果缓存时长（GitHub 未鉴权限流 60 次/小时，控制台轮询不该每次都打）。 */
const CACHE_TTL_MS = 10 * 60 * 1000;
/** 失败结果只缓存一小会儿：网络抖动不该让「新版本」标签一直不出现。 */
const FAIL_TTL_MS = 60 * 1000;
const FETCH_TIMEOUT_MS = 8000;
/** Release 正文上限：够放一份完整更新说明，又不至于把响应撑爆。 */
const NOTES_LIMIT = 20000;

/**
 * 从 git remote 地址里认出 GitHub 的 owner/repo。
 * 认 https://github.com/o/r(.git)、git@github.com:o/r(.git)、最后带斜杠的写法；不是 GitHub 返回 null。
 */
export function parseGithubRepo(remote) {
  const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i.exec(String(remote ?? '').trim());
  return m ? { owner: m[1], repo: m[2] } : null;
}

/**
 * @param {{
 *   repo: string | null,
 *   currentVersion: string | (() => string),
 *   fetchImpl?: typeof fetch,
 *   ttlMs?: number,
 *   failTtlMs?: number,
 *   timeoutMs?: number,
 *   now?: () => number,
 * }} deps
 *   currentVersion 可以是函数（更新后现读），只用于算 hasUpdate，不做缓存的一部分。
 */
export function createReleaseFeed({
  repo,
  currentVersion,
  fetchImpl = globalThis.fetch,
  ttlMs = CACHE_TTL_MS,
  failTtlMs = FAIL_TTL_MS,
  timeoutMs = FETCH_TIMEOUT_MS,
  now = Date.now,
} = {}) {
  const current = () => String((typeof currentVersion === 'function' ? currentVersion() : currentVersion) ?? '');
  let cached = null;
  let inflight = null;

  /** 各种失败都收敛成同一个形状，前端只判 ok。 */
  function failed(error) {
    return { ok: false, current: current(), latest: null, hasUpdate: false, name: '', notes: '', url: '', publishedAt: null, error, checkedAt: null };
  }

  async function fetchLatest() {
    const target = parseGithubRepo(repo);
    if (!target) return failed('没有配置 GitHub 仓库地址，读不到发布信息');
    const api = `https://api.github.com/repos/${target.owner}/${target.repo}/releases/latest`;
    try {
      const res = await fetchImpl(api, {
        headers: { accept: 'application/vnd.github+json', 'user-agent': 'qq-bridge-nexus-control-center' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      // 仓库还没发过 Release：这不是错误，只是没有更新说明可看。
      if (res.status === 404) return failed('仓库还没有已发布的 Release');
      if (!res.ok) return failed(`GitHub API 返回 HTTP ${res.status}`);
      const rel = await res.json();
      const latest = String(rel?.tag_name ?? '').replace(/^v/i, '');
      const cur = current();
      return {
        ok: true,
        current: cur,
        latest: latest || null,
        hasUpdate: !!latest && !!cur && compareVersions(latest, cur) > 0,
        name: String(rel?.name ?? '').trim(),
        notes: String(rel?.body ?? '').slice(0, NOTES_LIMIT),
        url: String(rel?.html_url ?? ''),
        publishedAt: rel?.published_at ?? null,
        error: null,
        checkedAt: new Date(now()).toISOString(),
      };
    } catch (error) {
      return failed(`读取发布信息失败：${error?.message ?? error}`);
    }
  }

  /** 读最新发布；`refresh=true` 跳过缓存。同一时刻只发一次请求。 */
  async function read({ refresh = false } = {}) {
    const stamp = now();
    if (!refresh && cached && stamp - cached.at < (cached.value.ok ? ttlMs : failTtlMs)) {
      const cur = current();
      const { latest } = cached.value;
      return { ...cached.value, current: cur, hasUpdate: !!cur && !!latest && compareVersions(latest, cur) > 0 };
    }
    if (inflight) return inflight;
    inflight = fetchLatest()
      .then((value) => { cached = { at: now(), value }; return value; })
      .finally(() => { inflight = null; });
    return inflight;
  }

  return { repo, read };
}

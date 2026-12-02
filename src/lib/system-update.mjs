// 系统更新：只做「安全快进」。
// 本地有未提交的已跟踪改动、本地有提交（非快进）、或拉不到远端时一律拒绝；不装依赖、不碰 state/。
// git 与版本读取都由调用方注入，这个文件只描述顺序与判据（浏览器与测试共用同一份）。

/** `canUpdate=false` 的 reason 闭集与对应的人话。 */
export const UPDATE_REASON_TEXT = {
  'not-git': '这里不是 git 工作区，无法自动更新',
  dirty: '有未提交的已跟踪改动，先提交或还原再更新',
  'no-remote': '拉不到远端分支（没有 origin 或网络不通）',
};

const FETCH_TIMEOUT_MS = 60_000;
const MERGE_TIMEOUT_MS = 60_000;

/**
 * @param {{
 *   root: string,
 *   version: () => string,
 *   git: (args: string[], options?: { timeoutMs?: number }) => { ok: boolean, stdout: string, error?: string },
 * }} deps
 *   root 用于给 git 定工作目录；version 每次现读（合并后要拿到新版本号）；git 的失败只回 ok=false。
 */
export function createSystemUpdater({ root, version, git }) {
  /** 远端跟踪分支（origin/xxx）；没有上游时退回 origin/<当前分支>，detached HEAD 返回空。 */
  function upstreamRef() {
    const upstream = git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (upstream.ok && upstream.stdout.trim()) return upstream.stdout.trim();
    const branch = git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = branch.ok ? branch.stdout.trim() : '';
    return name && name !== 'HEAD' ? `origin/${name}` : '';
  }

  function latestVersion(ref) {
    const show = git(['show', `${ref}:package.json`]);
    if (!show.ok) return null;
    try {
      return String(JSON.parse(show.stdout.replace(/^\uFEFF/, '')).version ?? '') || null;
    } catch {
      return null;
    }
  }

  /** 只读状态：current / latest / notes / canUpdate / reason / reasonText。 */
  function status() {
    const current = version();
    const base = { current, latest: null, notes: '', canUpdate: false, reason: null, reasonText: null };
    const inside = git(['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return { ...base, reason: 'not-git', reasonText: UPDATE_REASON_TEXT['not-git'] };
    }
    const porcelain = git(['status', '--porcelain', '--untracked-files=no']);
    const dirty = porcelain.ok && porcelain.stdout.trim() !== '';
    const ref = upstreamRef();
    if (!ref) {
      const reason = dirty ? 'dirty' : 'no-remote';
      return { ...base, reason, reasonText: UPDATE_REASON_TEXT[reason] };
    }
    if (!git(['fetch', '--prune', 'origin'], { timeoutMs: FETCH_TIMEOUT_MS }).ok) {
      const reason = dirty ? 'dirty' : 'no-remote';
      return { ...base, reason, reasonText: UPDATE_REASON_TEXT[reason] };
    }
    const latest = latestVersion(ref);
    const log = git(['log', '--oneline', '--max-count=20', `HEAD..${ref}`]);
    const notes = log.ok ? log.stdout.trim() : '';
    if (dirty) return { ...base, latest, notes, reason: 'dirty', reasonText: UPDATE_REASON_TEXT.dirty };
    if (!latest) return { ...base, notes, reason: 'no-remote', reasonText: UPDATE_REASON_TEXT['no-remote'] };
    // 有无更新只看「远端分支上有没有本地没有的提交」，不比较版本号大小：
    // 本地领先远端时不提示更新（否则按钮会把已经更新的仓库往旧版本拉）。
    const ahead = git(['rev-list', '--count', `HEAD..${ref}`]);
    const canUpdate = ahead.ok && Number(ahead.stdout.trim()) > 0;
    return { ...base, latest, notes, canUpdate, reasonText: canUpdate ? null : '已经是最新版本' };
  }

  /** 执行一次安全快进；失败带 status（400 客户端可改、409 本地有提交、502 远端问题）。 */
  function apply() {
    const from = version();
    const inside = git(['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') {
      return { ok: false, status: 400, error: UPDATE_REASON_TEXT['not-git'] };
    }
    const porcelain = git(['status', '--porcelain', '--untracked-files=no']);
    if (porcelain.ok && porcelain.stdout.trim() !== '') {
      return { ok: false, status: 400, error: UPDATE_REASON_TEXT.dirty };
    }
    const ref = upstreamRef();
    if (!ref) return { ok: false, status: 400, error: UPDATE_REASON_TEXT['no-remote'] };
    const fetched = git(['fetch', '--prune', 'origin'], { timeoutMs: FETCH_TIMEOUT_MS });
    if (!fetched.ok) return { ok: false, status: 502, error: `拉取失败：${fetched.error || '未知错误'}` };
    const merged = git(['merge', '--ff-only', ref], { timeoutMs: MERGE_TIMEOUT_MS });
    if (!merged.ok) {
      const blocked = /not possible to fast-forward|diverging|需要合并/i.test(merged.error || '');
      return { ok: false, status: 409, error: blocked ? '本地有提交，不能快进更新' : `合并失败：${merged.error || '未知错误'}` };
    }
    const to = version();
    return { ok: true, updated: to !== from, from, to, restartRequired: to !== from };
  }

  return { root, status, apply };
}

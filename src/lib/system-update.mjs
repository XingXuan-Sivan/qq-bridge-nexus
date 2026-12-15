// 系统更新：只做「安全快进」。
// 本地有未提交的已跟踪改动、本地有提交（非快进）、或拉不到远端时一律拒绝；不装依赖、不碰 state/。
// git 与版本读取都由调用方注入，这个文件只描述顺序与判据（浏览器与测试共用同一份）。

/** `canUpdate=false` 的 reason 闭集与对应的人话。 */
export const UPDATE_REASON_TEXT = {
  'not-git': '这里不是 git 工作区，无法自动更新',
  dirty: '有未提交的已跟踪改动，先提交或还原再更新',
  'no-remote': '拉不到远端分支（没有 origin 或网络不通）',
};

const GIT_TIMEOUT_MS = 60_000;

// 检查共享在途请求。确认提交时重新核对工作区和跟踪分支，始终只合并预览过的提交。
export function createSystemUpdater({ root, version, git }) {
  let checking;
  let applying;

  async function upstreamRef() {
    const upstream = await git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
    if (upstream.ok && upstream.stdout.trim()) return upstream.stdout.trim();
    const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
    const name = branch.ok ? branch.stdout.trim() : '';
    return name && name !== 'HEAD' ? `origin/${name}` : '';
  }

  async function inspect() {
    const base = { current: version(), latest: null, notes: '', canUpdate: false, reason: null, reasonText: null };
    const stop = (reason, reasonText = UPDATE_REASON_TEXT[reason]) => ({ ...base, reason, reasonText });
    const inside = await git(['rev-parse', '--is-inside-work-tree']);
    if (!inside.ok || inside.stdout.trim() !== 'true') return stop('not-git');
    const porcelain = await git(['status', '--porcelain', '--untracked-files=no']);
    if (!porcelain.ok) return stop('unavailable', '无法检查工作区，请稍后重试');
    if (porcelain.stdout.trim()) return stop('dirty');
    const ref = await upstreamRef();
    if (!ref || !ref.includes('/')) return stop('no-remote');
    const remote = ref.split('/')[0];
    const fetched = await git(['fetch', '--prune', '--', remote], { timeoutMs: GIT_TIMEOUT_MS });
    if (!fetched.ok) return stop('no-remote', '拉取失败：' + (fetched.error || UPDATE_REASON_TEXT['no-remote']));
    const tip = await git(['rev-parse', '--verify', `${ref}^{commit}`]);
    if (!tip.ok) return stop('no-remote');
    const target = tip.stdout.trim();
    const show = await git(['show', `${target}:package.json`]);
    if (!show.ok) return stop('no-remote');
    try { base.latest = String(JSON.parse(show.stdout.replace(/^\uFEFF/, '')).version || ''); }
    catch { return stop('no-remote'); }
    if (!base.latest) return stop('no-remote');
    base.ref = ref;
    base.target = target;
    const ahead = await git(['rev-list', '--count', `HEAD..${target}`]);
    if (!ahead.ok || !/^\d+$/.test(ahead.stdout.trim())) return stop('unavailable', '无法比较本地与远端提交');
    if (Number(ahead.stdout) === 0) return { ...base, reasonText: '已经是最新版本' };
    const ancestor = await git(['merge-base', '--is-ancestor', 'HEAD', target]);
    if (!ancestor.ok) return stop('diverged', '本地与远端已分叉，无法快进更新');
    const log = await git(['log', '--oneline', '--max-count=20', `HEAD..${target}`]);
    return { ...base, notes: log.ok ? log.stdout.trim() : '', canUpdate: true };
  }

  async function status() {
    if (applying) await applying;
    if (!checking) checking = inspect().finally(() => { checking = null; });
    return checking;
  }

  async function merge(expected) {
    if (checking) await checking;
    const info = await inspect();
    if (info.reason) {
      const code = info.reason === 'no-remote' ? 502 : info.reason === 'diverged' ? 409 : 400;
      return { ok: false, status: code, error: info.reasonText };
    }
    if (!expected || expected !== info.target) return { ok: false, status: 409, error: '更新目标已变化，请重新检查并确认' };
    const from = info.current;
    if (!info.canUpdate) return { ok: true, updated: false, from, to: from, restartRequired: false };
    // fetch 期间用户可能继续编辑，合并前再确认一次。
    const clean = await git(['status', '--porcelain', '--untracked-files=no']);
    if (!clean.ok || clean.stdout.trim()) return { ok: false, status: 409, error: UPDATE_REASON_TEXT.dirty };
    const merged = await git(['merge', '--ff-only', info.target], { timeoutMs: GIT_TIMEOUT_MS });
    if (!merged.ok) {
      const blocked = /not possible to fast-forward|diverging|需要合并/i.test(merged.error || '');
      return { ok: false, status: 409, error: blocked ? '本地有提交，不能快进更新' : `合并失败：${merged.error || '未知错误'}` };
    }
    return { ok: true, updated: true, from, to: version(), restartRequired: true };
  }

  async function apply(expected) {
    if (applying) return { ok: false, status: 409, error: '已有更新正在进行' };
    applying = merge(expected).finally(() => { applying = null; });
    return applying;
  }
  return { root, status, apply };
}

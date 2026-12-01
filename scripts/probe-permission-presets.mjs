// 部署后验证：执行体的权限条目目录与 `/permission` 命令是否符合桥接的假设。
//
// 需要：执行体（DSH）正在运行，且已运行过 `node scripts/setup-dsh.mjs` 并重启。
// 不需要 QQ / SnowLuma。鉴权走 probe-auth.mjs（与其它 probe 相同）。
//
// 它会：
//   1. 读 permissionPresets/catalog，确认目录非空并打印条目名与默认条目；
//   2. 在一个**临时工作区**里建一个会话，用目录里的第一个条目（优先 read-only）验证
//      `/permission <条目名>` 生效、`/permission` 查询返回当前条目、未知条目被拒绝；
//   3. 用 session/prompt 发一条 "/permission <另一个条目>" 文本，确认它**没有被当成命令执行**
//      （执行体的 prompt 不解析斜杠命令）；
//   4. 归档临时会话。不改任何设置，不运行任何工具。
//
// 它**不能**验证的：守卫与闸门是否按沙箱模式放行/拦截（那需要真实模型回合，见
// docs/guides/DSH_DEPLOYMENT.md 与 RULES.md）。
import { PROBE_BASE as BASE, probeCookie, probeRpc, probeWorkspaceDir } from './probe-auth.mjs';
import { randomUUID } from 'node:crypto';

const rpc = probeRpc(probeCookie({ base: BASE }));
let failures = 0;
const ok = (cond, label, extra = '') => {
  console.log(`${cond ? '✅' : '❌'} ${label}${extra ? `：${extra}` : ''}`);
  if (!cond) failures += 1;
};

const cat = await rpc('permissionPresets/catalog', {});
const options = cat?.value?.options ?? [];
const names = options.map((o) => o.value);
const target = names.includes('read-only') ? 'read-only' : names[0];
const other = names.find((name) => name !== target) ?? '';
console.log('权限条目目录：', names.join(', ') || '（空）', '默认：', cat?.value?.defaultPreset);
ok(names.length > 0, '目录里至少有一个权限条目', names.length ? '' : '执行体没有给出任何条目');
ok(target === undefined || names.includes(target), '挑中的条目在目录里', target ?? '');

const ws = await rpc('workspace/create', { request: { path: probeWorkspaceDir('perm-probe') } });
const workspaceId = ws?.value?.workspace?.workspaceId;
ok(!!workspaceId, '临时工作区已创建');
if (workspaceId && names.length > 0) {
  const created = await rpc('session/create', { request: { workspaceId } });
  const sessionId = created?.value?.sessionId;
  ok(!!sessionId, '临时会话已创建');
  if (sessionId) {
    const set = await rpc('commands/execute', { agentId: sessionId, line: `/permission ${target}`, submittedAttachments: [] });
    ok(set?.value?.result?.kind === 'success' && new RegExp(`preset ${target}`).test(set?.value?.result?.text ?? ''), `commands/execute "/permission ${target}" 生效`, JSON.stringify(set?.value?.result));
    const q = await rpc('commands/execute', { agentId: sessionId, line: '/permission', submittedAttachments: [] });
    ok(new RegExp(`current preset ${target}`).test(q?.value?.result?.text ?? ''), '"/permission" 查询返回当前条目', q?.value?.result?.text);
    const bad = await rpc('commands/execute', { agentId: sessionId, line: '/permission no-such-entry', submittedAttachments: [] });
    ok(bad?.value?.result?.kind === 'error', '未知条目被拒绝', bad?.value?.result?.text);
    if (other) {
      const p = await rpc('session/prompt', { request: { sessionId, mode: 'queue', requestId: randomUUID(), content: [{ type: 'text', text: `/permission ${other}` }] } });
      ok(!p?.value?.command, 'session/prompt 不执行斜杠命令（文本只会进模型）', JSON.stringify(p?.value ?? p?.error));
      // 立刻取消这条 prompt，避免真的跑一个模型回合
      await rpc('session/cancel', { request: { sessionId } });
      const after = await rpc('commands/execute', { agentId: sessionId, line: '/permission', submittedAttachments: [] });
      ok(new RegExp(`current preset ${target}`).test(after?.value?.result?.text ?? ''), '经 prompt 发送的 /permission 没有改变权限', after?.value?.result?.text);
    } else {
      console.log('ℹ️ 目录里只有一个条目，跳过「prompt 不执行斜杠命令」这一步');
    }
    await rpc('workspace/archiveSession', { request: { sessionId } });
  }
}
console.log(failures ? `\n❌ ${failures} 项不符合预期 —— 权限条目或 /permission 在这台机器上不符合桥接的假设，请先修复再启用会改权限的入口` : '\n✅ 权限条目与 /permission 行为符合桥接的假设');
process.exit(failures ? 1 : 0);

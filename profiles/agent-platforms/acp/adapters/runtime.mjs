// ACP 运行期适配器的静态部分：能力声明 + 权限条目入口。
//
// 与 dsh 那份（profiles/agent-platforms/dsh/adapters/runtime.mjs）同一个分工：这里只放
// 「平台差异」，会话权限条目的下发与守卫判定都在 src/ 与注入的预设里。
//
// ACP 为什么比 DSH 短很多，三条都是协议决定的，不是没写完：
//
//   1. **没有可安装的东西**：对端是任意实现了 ACP v1 的 Agent 进程，由适配器 spawn 并
//      托管（PLATFORM_UNIFICATION §十一 Q5）。没有 profile 要打补丁，也没有预设要注入，
//      因此这里只有能力位与回执判据。
//   2. **模式名由对端定**：ACP 不规定 `availableModes` 里叫什么（`read-only` 与
//      `readOnly` 都合法）。桥接**不猜**：会话指定的权限条目名要在建立
//      会话时对上对端实时清单，对不上就 fail-closed —— 猜错的代价是「只读被设成一个完全
//      放开的模式」，比拒绝更贵。
//   3. **没有 agent preset 概念**：部分实现用无分类的 `agent` config option 暴露名单
//      （§9.1），那由 port 的 `listPresets` 动态读，桥接不声明静态清单。
//
// 只导出内核确实会读的成员（经 src/agent-side/runtime-registry.mjs）：多导一份没人读的表，
// 下次换平台时就是第二个真源。

export const agentPlatform = 'acp';
export const id = 'acp';
export const label = 'ACP（Agent Client Protocol）';

/**
 * 实现的能力面（声明顺序即控制台展示顺序）。
 *
 * 前三个与 `AgentPort` 的能力位同名（`src/agent-side/port.mjs`），并且是**上限**：
 * port 会在 `initialize` 之后按对端回执收缩 `session` 组（对端没声明 `session/close`
 * 就没有 archiveSession）。没有 rename / settings / workspace / compact / maintenance ——
 * ACP v1 里没有对应方法，不为缺口造伪能力（§十 第 3 条）。
 *
 * `events` 不是调用面：会话事件流经 `onEvent` 出口交给桥接（见 adapters/acp/port.mjs）。
 */
export const capabilities = Object.freeze(['session', 'permission', 'models', 'events']);


/**
 * `applyPermission` 的回执算不算成功。
 *
 * 与 DSH 的差别：ACP 的 `session/set_mode` **没有回执值**，`session/set_config_option`
 * 回的是新的 option。能确认的只有「RPC 成功 + 我们请求的就是这个名字」，
 * `current_mode_update` 是事件，不保证先于响应到达。所以判据是「回执说 ok 且名字一致」，
 * 不假装能读到对端的最终状态（要读就再调 `readPermission`）。
 */
export function permissionCommandSucceeded(result, wanted) {
  const r = result && typeof result === 'object' ? result : {};
  if (r.ok !== true) return false;
  return String(r.modeId ?? '') === String(wanted ?? '');
}

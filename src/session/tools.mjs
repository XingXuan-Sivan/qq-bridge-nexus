// 会话能用的工具：平台在 tools.yml 里声明了什么，就是什么。
//
// 这张卡回答的是「为什么我刚才让它发表情它没发」：模型侧看到的是 8 个中立工具
// （src/tools/catalog.mjs 的 TOOL_GROUPS），每个工具背后是若干平台 flag；一个 flag
// 能不能调，只由平台声明决定 —— 声明了就是有这个能力，`defaultOff` 的默认不注册。
//
// 会话的权限条目不参与这个判定：它是执行体侧的沙箱模式与审批策略（谁能在哪写、要不要问人），
// 与「平台工具有没有」是两件事。桥接自己的工具准入沿用既有的管理命令分级。
//
// 判定函数只有这一份：控制台读的是这里算好的结果，不在页面里再写一遍「谁能不能用」。
import { PLATFORM_TOOLS, TOOL_GROUPS, declaredToolFlags } from '../tools/catalog.mjs';

/**
 * 一条平台工具为什么不可用 —— 只有平台声明这一个原因。
 * 声明了返回空串（可用）。
 */
function unavailableReason(registered) {
  if (registered === undefined) return '平台没有声明这项';
  if (registered === false) return '平台声明里默认关闭';
  return '';
}

/**
 * 会话工具卡：`{ total, permission, note, groups }`。
 *
 * - `total` 是可用工具的条数（卡头括号里那个数）；
 * - `permission` 带上这个会话当前的权限条目名，页面只负责显示；
 * - `groups` 与模型侧 8 个中立工具一一对应，组内再分「可用 / 不可用」，不可用的带原因。
 */
export function sessionToolsCard({ declared = [], permission = '', platform = '平台', actionGroups = [] } = {}) {
  const registered = declaredToolFlags(declared);
  const groups = TOOL_GROUPS.map((group) => {
    const available = [];
    const unavailable = [];
    for (const op of group.ops) {
      const reason = unavailableReason(registered[op.flag]);
      const item = { id: op.flag, label: op.label, risk: op.risk, reason };
      if (reason) unavailable.push(item);
      else available.push({ ...item, reason: '' });
    }
    return { id: group.id, label: group.label, available, unavailable };
  });
  // 平台动作组（拍一拍、表情包）由适配器声明；它们的 flag 与核心组一样按声明判可用。
  for (const group of actionGroups) {
    const flags = [...new Set([
      ...(group.requires ?? []),
      ...group.ops.flatMap((op) => op.requires ?? []),
    ])];
    const available = [];
    const unavailable = [];
    for (const flag of flags) {
      const tool = PLATFORM_TOOLS.find((item) => item.flag === flag);
      const reason = unavailableReason(registered[flag]);
      const item = { id: flag, label: tool?.label ?? flag, risk: tool?.risk ?? 'write', reason };
      if (reason) unavailable.push(item);
      else available.push({ ...item, reason: '' });
    }
    if (available.length || unavailable.length) {
      groups.push({ id: group.key, label: group.label ?? group.key, available, unavailable });
    }
  }
  const total = groups.reduce((sum, group) => sum + group.available.length, 0);
  const note = permission
    ? `来自 平台声明（${platform}）；权限条目「${permission}」由执行体解释（沙箱 + 审批），不过滤平台工具`
    : `来自 平台声明（${platform}）；会话没有单独的权限条目，用执行体当前配置`;
  return { total, permission, note, groups };
}

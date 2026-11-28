// 斜杠命令的唯一判定入口。
//
// 一条 / 文本只有三种结局，全在这里定：
//
//   输入：命令文本 + 已解析的 actor（owner / admin / user）+ 会话形状
//   输出：{ action: 'done' }        命令已执行（handler 自己回话）
//         { action: 'reply' }       拒绝或拦截，附一句给用户的话
//         { action: 'chat' }        未命中任何命令 —— 当普通聊天文本继续往下走
//
// 判定顺序（顺序本身就是规则）：
//   1. 注册表命中 → 按条目申报的 permission（all/admin/owner）与 scope 判定；
//   2. 未命中，但属于管理通道命令或特权斜杠命令 → 拦下，绝不转交执行体；
//   3. 其余 → chat。
//
// 权限只有一条链路：actor.role。bridge 在消息入口解析一次（src/admin/admins.mjs），
// 这里与注册表都只看它，不再出现第二个「是不是 owner」的判据。

import { parseOwnerCommand } from '../admin/owner-commands.js';

const PERMISSION_TEXT = '管理命令仅管理员可用。';
const SCOPE_TEXT = '这条命令不适用于当前会话类型。';
const DISABLED_TEXT = '这条命令已在控制台关闭。';
const PRIVATE_ONLY_TEXT = '管理命令只能在与机器人的私聊里使用。';

/**
 * @param {object} options
 * @param {{ dispatch: (text:string, ctx:object)=>Promise<object> }} options.registry
 * @param {() => boolean} [options.adminEnabled] 管理通道（config.admin.enabled）是否开启
 */
export function createCommandGate({ registry, adminEnabled = () => true }) {
  const adminChannelOpen = () => {
    try {
      return adminEnabled() !== false;
    } catch {
      return false;
    }
  };

  function denyText(reason) {
    if (reason === 'scope') return SCOPE_TEXT;
    if (reason === 'disabled') return DISABLED_TEXT;
    return PERMISSION_TEXT;
  }

  /**
   * 管理通道命令（/status、/whois、/say …）与特权斜杠命令（/permission、/sandbox …）。
   * 两类都不进执行体：前者由 bridge-extensions 在私聊里执行，后者一律拦截。
   */
  function adminCommandText(cmd, ctx) {
    if (cmd.type === 'blocked-slash') {
      const tail = ctx.shape === 'group' ? '；管理命令请在与机器人的私聊里使用。' : '。';
      return `「/${cmd.name}」会影响权限、工具或运行状态，桥接不会把它转交给执行体${tail}`;
    }
    if (ctx.shape === 'group') return PRIVATE_ONLY_TEXT;
    if (!adminChannelOpen()) return '管理通道未启用（config.json 的 admin.enabled=false），模式/权限类命令已拦截。';
    return PERMISSION_TEXT;
  }

  /**
   * @param {string} text 用户原文
   * @param {{key:string, kind:string, id:string, shape:string|null, actor:object, cfg?:object}} ctx
   *   `actor` 由入口统一解析，是唯一的权限判据。
   */
  async function route(text, ctx = {}) {
    const raw = String(text ?? '').trim();
    if (!raw.startsWith('/')) return { action: 'chat' };

    const dispatched = await registry.dispatch(raw, ctx);
    if (dispatched.handled) {
      if (!dispatched.denied) return { action: 'done', commandId: dispatched.matchedId };
      return {
        action: 'reply',
        text: denyText(dispatched.reason),
        reason: dispatched.reason,
        commandId: dispatched.matchedId,
      };
    }

    const adminCmd = parseOwnerCommand(raw);
    if (adminCmd) return { action: 'reply', text: adminCommandText(adminCmd, ctx), reason: adminCmd.type };
    return { action: 'chat' };
  }

  return { route };
}

// 桥接内置命令的组装点：核心命令 + 管理命令 + 定时任务命令，全部交回给调用方注册。
//
// 这里只写「命令元数据 + 对用户的回执文案」；任何需要碰桥接内存态的动作都走 deps 注入。
// 本模块不 import 桥接的任何东西，可以用假 deps 单测。契约见 docs/spec/COMMAND_REGISTRY.md。

import { createAdminCommands } from './admin.mjs';
import { createRemindCommands } from './remind.mjs';

/**
 * @param {{
 *   session: { reset: (key:string, options?:{notify?:boolean}) => Promise<{ok:boolean,note?:string}> },
 *   role: {
 *     read: () => object,
 *     writeFull: (next:object) => void,
 *     withKeyFor: (state:object, key:string, mode:string, name?:string) => object,
 *     nameFor: (state:object, key:string) => string|null,
 *     sourceFor: (state:object, key:string) => string,
 *     setGlobalMode: (mode:'silent'|'active') => void,
 *     resolve: (raw:string) => Promise<{ok:true,uid:string,label:string,source:'local'|'provider'}|{ok:false,error:string,candidates?:string[]}>,
 *     refresh?: (key:string) => unknown,
 *   },
 *   permission?: {
 *     describe: (key:string) => Promise<string>|string,
 *     set: (key:string, level:string) => Promise<{ok:boolean, text?:string, error?:string}>,
 *   },
 *   help?: (ctx:object) => string,
 *   people: object,
 *   audit: object,
 *   approvals: object,
 *   statusText: () => string,
 *   whoisText: (qq:string) => string,
 *   reviewText: () => string,
 *   onPanic: (reason:string) => Promise<{ok:boolean, error?:string}>,
 *   say: (groupId:string, text:string) => Promise<string>,
 *   scheduler: object,
 *   ownerKey: () => string,
 *   tz: () => string,
 *   log?: (msg:string) => void,
 * }} deps
 */
export function createBuiltinCommands(deps) {
  const { session, role, permission, log = () => {} } = deps;

  async function commandReset({ key }) {
    const result = await session.reset(key, { notify: false });
    return { text: result?.note === 'no-session' ? '这个会话还没有上下文，不用重置。' : '已重置本会话上下文，下一条消息会开新会话。' };
  }

  // /role 只对当前所在的会话生效（在群里发切本群，私聊发切这个私聊）；全局默认人格在控制台改。
  async function commandRole({ key, arg }) {
    const wanted = String(arg ?? '').trim();
    const state = role.read();
    const globalText = state.role ? `全局默认是「${state.role}」` : '全局默认不挂角色卡';
    if (!wanted) {
      const source = role.sourceFor(state, key);
      const current = role.nameFor(state, key);
      const nowText = source === 'off' ? '本会话不挂角色卡（单独设置）' : source === 'key' ? `本会话单独用「${current}」` : `本会话跟随全局默认（${state.role ? `「${state.role}」` : '不挂角色卡'}）`;
      return { text: `${nowText}。用法：/role 名字（本会话换卡）、/role off（本会话不挂卡）、/role default（回到全局默认）。全局默认在控制台改。` };
    }
    if (wanted === 'off' || wanted === 'clear') {
      role.writeFull(role.withKeyFor(state, key, 'off'));
      role.refresh?.(key);
      log(`管理员命令：${key} 不挂角色卡`);
      return { text: `已关闭本会话的角色卡，只影响这里（${globalText}）。` };
    }
    if (wanted === 'default') {
      role.writeFull(role.withKeyFor(state, key, 'default'));
      role.refresh?.(key);
      log(`管理员命令：${key} 回到全局默认人格`);
      return { text: `本会话已回到全局默认（${globalText}）。` };
    }
    const target = await role.resolve(wanted);
    if (!target?.ok) {
      const extra = target?.candidates?.length ? `\n可选：${target.candidates.slice(0, 8).join('、')}` : '';
      return { text: `${target?.error ?? `角色「${wanted}」不存在`}${extra}` };
    }
    role.writeFull(role.withKeyFor(state, key, 'role', target.uid));
    role.refresh?.(key);
    log(`管理员命令：${key} 切换角色为 ${target.uid}`);
    return { text: `本会话已切换角色：${target.label || target.uid}${target.source === 'provider' ? '（外部人格）' : ''}，只影响这里（${globalText}）。` };
  }

  async function commandPermission({ key, arg }) {
    if (!permission) return { text: '权限命令不可用：桥接没有注入权限模块' };
    const wanted = String(arg ?? '').trim();
    if (!wanted || wanted === 'show') return { text: await permission.describe(key) };
    const result = await permission.set(key, wanted);
    return { text: result.ok ? (result.text ?? '已切换。') : `切换失败：${result.error ?? '未知原因'}` };
  }

  const core = [
    { path: ['help'], help: '列出你可以使用的命令', args: '[组名]', permission: 'all', scope: 'all', handler: (ctx) => ({ text: deps.help?.(ctx) ?? '帮助不可用。' }) },
    { path: ['reset'], help: '重置本会话上下文，下次消息开新会话', permission: 'admin', scope: 'all', handler: commandReset },
    { path: ['role'], help: '查看或切换本会话的人格卡（off 不挂卡，default 回全局）', args: '[名字|off|default]', permission: 'admin', scope: 'all', handler: commandRole },
    { path: ['silent'], help: '进入静默模式：群友消息不再回复', permission: 'owner', scope: 'all', handler: async () => { role.setGlobalMode('silent'); return { text: '已进入静默模式：群友消息不再回复，仅管理员可对话。' }; } },
    { path: ['active'], help: '退出静默模式', permission: 'owner', scope: 'all', handler: async () => { role.setGlobalMode('active'); return { text: '已退出静默模式，恢复正常回复。' }; } },
    { path: ['perm'], help: '查看或切换本会话的权限条目', args: '[show|条目名]', permission: 'admin', scope: 'all', handler: commandPermission },
  ];

  return [
    ...core,
    ...createAdminCommands(deps),
    ...createRemindCommands({ scheduler: deps.scheduler, ownerKey: deps.ownerKey, tz: deps.tz }),
  ];
}

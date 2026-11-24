// owner / 管理员管理通道的命令解析（纯函数，不执行任何操作）。
//
// 这些命令由桥接在消息交给模型**之前**拦截并直接执行；模型看不到它们，也无法伪造它们。
// 会话权限（/perm）不在这里：它是命令注册表里的一条普通命令（src/commands/builtin.mjs），
// 谁能用由命令自己申报的权限档决定；这里只保留与人物档案、审批、审计、紧急关闭相关的通道命令。

import { adminHelpTitle } from '../runtime/prompt-texts/notices/identity.mjs';

/** 能改变权限/沙箱/preset/运行状态的斜杠命令：一律由桥接接管或拒绝，**绝不**透传给执行体。 */
export const PRIVILEGED_SLASH = new Set([
  'permission', 'permissions', 'sandbox', 'approval', 'preset', 'presets',
  'agent', 'yolo', 'mode', 'level', 'plan', 'goal', 'model', 'export',
]);

/**
 * 解析管理通道消息。返回 null 表示不是管理命令（交给正常流程/模型）。
 * @returns {null|{type:string,[k:string]:any}}
 */
export function parseOwnerCommand(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  const t = raw.replace(/\s+/g, ' ');

  if (/^\/(?:panic|紧急关闭)$/i.test(t) || /^紧急关闭$/.test(t)) return { type: 'panic' };
  if (/^\/(?:status|状态)$/i.test(t)) return { type: 'status' };
  if (/^\/approvals$/i.test(t)) return { type: 'approvals' };
  let m = /^\/audit(?:\s+(\d{1,3}))?$/i.exec(t);
  if (m) return { type: 'audit', count: m[1] ? Number(m[1]) : 10 };
  if (/^\/(?:admin|管理|adminhelp)$/i.test(t)) return { type: 'help' };

  // ── 人物档案 ──
  m = /^\/whois\s+(\d{1,12})$/i.exec(t);
  if (m) return { type: 'whois', userId: m[1] };
  m = /^\/people(?:\s+(.+))?$/i.exec(t);
  if (m) return { type: 'people', query: m[1] ?? '' };
  m = /^\/person\s+(\d{1,12})\s+(name|称呼)\s+(.+)$/i.exec(t);
  if (m) return { type: 'person-name', userId: m[1], name: m[3] };
  m = /^\/person\s+(\d{1,12})\s+(?:level|熟悉度)\s+(listed|observed|talked|familiar)$/i.exec(t);
  if (m) return { type: 'person-acq', userId: m[1], level: m[2].toLowerCase() };
  m = /^\/person\s+(\d{1,12})\s+(?:avoid|不喜欢)\s+(teasing|proactiveChat|poke|recallPast)$/i.exec(t);
  if (m) return { type: 'person-pref', userId: m[1], key: m[2], value: 'avoid' };
  m = /^\/person\s+(\d{1,12})\s+(?:ok|可以)\s+(teasing|proactiveChat|poke|recallPast)$/i.exec(t);
  if (m) return { type: 'person-pref', userId: m[1], key: m[2], value: 'ok' };
  m = /^\/person\s+(\d{1,12})\s+alias\s+(\d{1,12})$/i.exec(t);
  if (m) return { type: 'person-alias', userId: m[1], alias: m[2] };
  m = /^\/person\s+(\d{1,12})\s+(?:forget|删除)$/i.exec(t);
  if (m) return { type: 'person-forget', userId: m[1] };
  m = /^\/note\s+(\d{1,12})\s+(.+)$/i.exec(t);
  if (m) return { type: 'note-global', userId: m[1], text: m[2] };
  m = /^\/note-del\s+(\d{1,12})\s+(n\d+)$/i.exec(t);
  if (m) return { type: 'note-del', userId: m[1], noteId: m[2] };
  m = /^\/share\s+(approve|reject|批准|驳回)\s+(\d{1,12})\s+(n\d+)$/i.exec(t);
  if (m) return { type: 'share-review', approve: /approve|批准/i.test(m[1]), userId: m[2], noteId: m[3] };
  if (/^\/review$/i.test(t)) return { type: 'review' };

  // ── 代为发言（原话转发到白名单群；会在她的记忆里标注「受管理员之托」）──
  m = /^\/say\s+(\d{1,12})\s+([\s\S]+)$/i.exec(raw);
  if (m) return { type: 'say', groupId: m[1], text: m[2].trim() };

  // 其余特权斜杠命令：拦截，不透传（/perm 不在列表里，它由命令注册表执行）。
  m = /^\/([a-z][a-z0-9_-]*)/i.exec(t);
  if (m && PRIVILEGED_SLASH.has(m[1].toLowerCase())) {
    return { type: 'blocked-slash', name: m[1].toLowerCase() };
  }
  return null;
}

export const ADMIN_HELP = [
  adminHelpTitle(),
  '/status —— 运行概览（会话权限分布、待审批、人物库、审计链）',
  '/perm show —— 查看本会话权限；/perm set <条目名> —— 改成执行体目录里的某个权限条目',
  '/panic —— 紧急关闭：全局默认与所有会话降为目录里最严的权限条目，并对运行中的会话即时下发',
  '/approvals —— 查看待审批；回复「通过 #编号」/「拒绝 #编号」',
  '/whois <QQ> · /people [关键词] · /review —— 人物档案与待审核',
  '/person <QQ> name <称呼> | level <熟悉度> | avoid/ok <偏好> | alias <QQ> | forget',
  '/note <QQ> <内容> —— 写一条跨群共享的全局记忆；/note-del <QQ> <编号>',
  '/share approve|reject <QQ> <编号> —— 批准/驳回 AI 提交的跨群共享申请',
  '/say <群号> <内容> —— 以机器人身份在白名单群原话发言',
  '/audit [条数] —— 查看最近的管理审计记录',
].join('\n');

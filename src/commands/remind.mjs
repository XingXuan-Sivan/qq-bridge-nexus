// 定时任务命令（/remind 家族）：桥接直接执行，不交给模型。
//
// 每条子命令自己解析参数，写错只回自己的用法；任务本体与时间换算都在 src/scheduler/。

import { fmtDate, fmtTime, zonedParts } from '../scheduler/time.js';

const TIME_LIST = /^\d{1,2}:\d{2}(,\d{1,2}:\d{2})*$/;
const UNIT_MS = { m: 60_000, h: 3_600_000, d: 86_400_000 };

function contentOf(rest) {
  const text = String(rest ?? '').trim();
  const ai = /^ai\s+([\s\S]+)$/i.exec(text);
  return ai ? { kind: 'ai', instruction: ai[1].trim() } : { kind: 'text', text };
}

/** /remind list 的回复。 */
export function formatList(tasks) {
  if (!tasks.length) return '还没有定时任务。发 /remind add daily 06:00 早上好 试试。';
  return ['定时任务：', ...tasks.map((task) => {
    const state = task.pendingConfirm ? '待确认' : (task.enabled ? '启用' : '暂停');
    const what = task.kind === 'ai' ? `叫 AI：${task.instruction}` : `文字：${task.text}`;
    return `#${task.id} [${state}] ${task.scheduleText} → ${String(what).slice(0, 40)}${task.nextRunText ? `；下次 ${task.nextRunText}` : ''}`;
  })].join('\n');
}

/**
 * @param {object} deps
 * @param {object} deps.scheduler
 * @param {() => string} deps.ownerKey 定时任务的默认发送对象（管理员私聊）
 * @param {() => string} deps.tz
 * @param {() => number} [deps.now] 只要测试需要固定时间；线上用时钟
 */
export function createRemindCommands({ scheduler, ownerKey, tz, now = Date.now }) {
  const commands = [];
  const fail = (message) => ({ text: `⚠️ ${message}` });

  /** 建任务并回执；格式不对时只回这一条命令的用法。 */
  const create = (schedule, rest, usage) => {
    const content = contentOf(rest);
    if (!content.text && !content.instruction) return fail(`${usage}（最后要写上要发的内容）`);
    const task = scheduler.createTask({
      schedule,
      name: (content.text || content.instruction).slice(0, 20),
      ...content,
      targets: [ownerKey()],
    }, { source: 'owner-command' });
    const what = task.kind === 'ai' ? `叫 AI：${task.instruction}` : (task.kind === 'text' ? `文字：${task.text}` : `插件任务：${task.kindLabel || task.kind}`);
    return { text: `✅ 已登记 #${task.id}：${task.scheduleText} → ${what}${task.nextRunText ? `\n下次：${task.nextRunText}` : ''}\n发 /remind del ${task.id} 可删除。` };
  };

  const number = (arg, usage) => {
    const id = Number(String(arg ?? '').trim());
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  commands.push({ path: ['remind'], help: '定时任务（只有 owner 能用）' });
  commands.push({ path: ['remind', 'list'], help: '列出全部定时任务', permission: 'owner', handler: () => ({ text: formatList(scheduler.listTasks()) }) });

  commands.push({
    path: ['remind', 'del'],
    help: '删除任务',
    args: '<编号>',
    permission: 'owner',
    handler: ({ arg }) => {
      const id = number(arg);
      if (!id) return fail('要写任务编号，例如 /remind del 3');
      const task = scheduler.deleteTask(id, { source: 'owner-command' });
      return { text: `🗑 已删除 #${task.id}「${task.name}」` };
    },
  });
  for (const enabled of [true, false]) {
    commands.push({
      path: ['remind', enabled ? 'on' : 'off'],
      help: enabled ? '恢复任务' : '暂停任务',
      args: '<编号>',
      permission: 'owner',
      handler: ({ arg }) => {
        const id = number(arg);
        if (!id) return fail(`要写任务编号，例如 /remind ${enabled ? 'on' : 'off'} 3`);
        const task = scheduler.setEnabled(id, enabled, { source: 'owner-command' });
        return { text: enabled ? `▶️ 已启用 #${task.id}「${task.name}」${task.nextRunText ? `，下次 ${task.nextRunText}` : ''}` : `⏸ 已暂停 #${task.id}「${task.name}」` };
      },
    });
  }
  commands.push({
    path: ['remind', 'run'],
    help: '立即试发一次',
    args: '<编号>',
    permission: 'owner',
    handler: async ({ arg }) => {
      const id = number(arg);
      if (!id) return fail('要写任务编号，例如 /remind run 3');
      const result = await scheduler.runNow(id, { source: 'owner-command' });
      return { text: `🧪 已试发 #${id}：${result.outcomes.map((o) => `${o.target} ${o.status}${o.reason ? `（${o.reason}）` : ''}`).join('；')}` };
    },
  });

  commands.push({ path: ['remind', 'add'], help: '新建任务' });

  commands.push({
    path: ['remind', 'add', 'daily'],
    help: '每天固定时刻提醒',
    args: '<06:00[,22:00]> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [times, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add daily 06:00 早上好';
      if (!TIME_LIST.test(times ?? '')) return fail(usage);
      return create({ type: 'daily', times: times.split(',') }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'workdays'],
    help: '工作日固定时刻提醒',
    args: '<08:00[,18:00]> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [times, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add workdays 08:00 上班提醒';
      if (!TIME_LIST.test(times ?? '')) return fail(usage);
      return create({ type: 'workdays', times: times.split(',') }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'weekly'],
    help: '每周固定星期提醒（1=周一）',
    args: '<1,3,5> <08:00> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [weekdays, times, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add weekly 1,3,5 08:00 健身';
      if (!/^[1-7](,[1-7])*$/.test(weekdays ?? '') || !TIME_LIST.test(times ?? '')) return fail(usage);
      return create({ type: 'weekly', weekdays: weekdays.split(',').map(Number), times: times.split(',') }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'monthly'],
    help: '每月固定日期提醒（-1=最后一天）',
    args: '<1,15,-1> <20:00> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [days, times, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add monthly 1,15,-1 20:00 交房租';
      if (!/^-?\d{1,2}(,-?\d{1,2})*$/.test(days ?? '') || !TIME_LIST.test(times ?? '')) return fail(usage);
      return create({ type: 'monthly', days: days.split(',').map(Number), times: times.split(',') }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'once'],
    help: '某天某时刻提醒一次',
    args: '<2026-10-22> <09:00> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [date, time, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add once 2026-10-22 09:00 交报告';
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !/^\d{1,2}:\d{2}$/.test(time ?? '')) return fail(usage);
      return create({ type: 'once', date, time }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'in'],
    help: '一段时间后提醒一次（m 分钟 / h 小时 / d 天）',
    args: '<30m|2h|1d> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [delay, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add in 30m 喝水';
      const parsed = /^(\d+)([mhd])$/i.exec(delay ?? '');
      if (!parsed) return fail(usage);
      const milliseconds = Number(parsed[1]) * UNIT_MS[parsed[2].toLowerCase()];
      if (milliseconds < 60_000 || milliseconds > 400 * 86_400_000) return fail('时间要在 1 分钟到 400 天之间');
      const parts = zonedParts(now() + milliseconds, tz());
      return create({ type: 'once', date: fmtDate(parts), time: fmtTime(parts) }, rest.join(' '), usage);
    },
  });
  commands.push({
    path: ['remind', 'add', 'random'],
    help: '每天随机几次提醒',
    args: '<次数> <09:00-22:00> <内容>',
    permission: 'owner',
    handler: ({ arg }) => {
      const [count, window, ...rest] = String(arg ?? '').trim().split(/\s+/);
      const usage = '用法：/remind add random 3 09:00-22:00 随便跟我聊一句';
      const range = /^(\d{1,2}:\d{2})-(\d{1,2}:\d{2})$/.exec(window ?? '');
      if (!/^\d+$/.test(count ?? '') || !range) return fail(usage);
      return create({ type: 'dailyRandom', count: Number(count), window: [range[1], range[2]], minGapMin: 60 }, rest.join(' '), usage);
    },
  });

  return commands;
}

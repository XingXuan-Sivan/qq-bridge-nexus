import { SENSITIVE_RE } from '../sensitive.js';

// 只接收已完成回合最后一条可见短句。宁可不展示，也不截断可疑长文后当成回应。
const ttl = 5 * 60_000;
const limit = 12;
function safeLine(value, max, secrets = []) {
  if (typeof value !== 'string') return '';
  value = value.trim();
  if (value.length > max || SENSITIVE_RE.test(value)) return '';
  if (/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>]|^\s*[\[{]|https?:\/\/|[a-z0-9_=-]{24,}|(?:^|\s)(?:analysis|reasoning|thinking|思考|推理|分析|内心独白)\s*[:：]/iu.test(value)) return '';
  for (const secret of secrets) if (secret && value.includes(secret)) return '';
  return value;
}

// 托管模式下 stdout/stderr 会被采集进日志。只能在最终的交互终端写，重定向时放弃回显。
export function printOperatorReply(row, stream = process.stdout) {
  const role = safeLine(row?.role, 32);
  const text = safeLine(row?.text, 160);
  if (!role || !text || !stream?.isTTY || stream.destroyed || stream.writableNeedDrain) return;
  try { stream.write('[本地角色回应 · ' + role + '] ' + text + '\n'); } catch { /* 终端不可用不影响对话 */ }
}

export function createOperatorReplies({ host = process, now = Date.now } = {}) {
  const rows = [];
  let timer;
  function prune() {
    clearTimeout(timer);
    const at = now();
    while (rows.length && rows.at(-1).at + ttl <= at) rows.pop();
    if (rows.length) {
      timer = setTimeout(prune, rows.at(-1).at + ttl - at);
      timer.unref?.();
    }
  }
  return {
    note({ text, role, secrets = [] }) {
      const clean = safeLine(text, 160, secrets);
      if (!clean) return;
      const row = Object.freeze({ at:now(), role:safeLine(role, 32, secrets) || '角色', text:clean });
      rows.unshift(row);
      if (rows.length > limit) rows.pop();
      prune();
      if (host.connected && host.send) {
        try { host.send({ kind:'nexus-operator-reply', row }, () => {}); } catch { /* 不回退到进程日志 */ }
      } else if (host.stdout) printOperatorReply(row, host.stdout);
    },
    read() { prune(); return rows.slice(); },
    close() { clearTimeout(timer); rows.length = 0; },
  };
}

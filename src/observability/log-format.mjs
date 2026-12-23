import { stripVTControlCharacters } from 'node:util';
import { redactCredentials } from '../lib/redact.mjs';

export const levels = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];
export const rank = level => level === 'UNKNOWN' ? 2 : levels.indexOf(level);
export const clean = value => redactCredentials(stripVTControlCharacters(String(value ?? '').replace(/\r\n?/g, '\n'))
  .replace(/\b(Bearer|Basic)\s+\S+/gi, '$1 ***')
  .replace(/((?:cookie|authorization|token|password|secret|api[_-]?key)["']?\s*[:=：]\s*["']?)[^"'\r\n,}]+/ig, '$1***')
  .replace(/(https?:\/\/)[^/\s@]+@/gi, '$1***@')
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')).slice(0, 16384);

export function attributes(input, mask = clean) {
  const out = {};
  for (const [key, value] of Object.entries(input ?? {})) {
    if (/token(?!s)|cookie|password|secret|authorization|credential|api[_-]?key|^(__proto__|constructor|prototype|args|prompt|body|text|content|url|raw|payload|messages)$/i.test(key)) continue;
    if (value == null || ['boolean', 'number'].includes(typeof value)) out[key] = value;
    else if (typeof value === 'string') out[key] = mask(value).slice(0, 512);
    if (Object.keys(out).length === 48) break;
  }
  return out;
}

function parseLevel(value) {
  const candidate = String(value ?? '').toUpperCase();
  if (candidate === 'WARNING') return 'WARN';
  if (candidate === 'ERR') return 'ERROR';
  if (levels.includes(candidate)) return candidate;
  return 'UNKNOWN';
}

export function parseLine(raw, mode = 'auto') {
  let time, level, context, message = raw;
  if (mode !== 'text' && raw.trimStart().startsWith('{')) {
    try {
      const data = JSON.parse(raw);
      level = parseLevel(data.level ?? data.severity);
      context = { scope:data.scope, instance:data.instance, account:data.account };
      const t = data.time ?? data.timestamp;
      if (typeof t === 'number' && t > 1e11 || typeof t === 'string' && /(?:Z|[+-]\d\d:?\d\d)$/.test(t)) {
        const date = new Date(t);
        if (Number.isFinite(date.getTime())) time = date.toISOString();
      }
      if (typeof (data.msg ?? data.message) === 'string') message = data.msg ?? data.message;
    } catch { /* 格式不完整的行按纯文本保留。 */ }
  }
  if (!level && mode === 'auto') {
    const hit = /^(\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:?\d\d))\s+/.exec(raw);
    if (hit && Number.isFinite(Date.parse(hit[1]))) {
      time = new Date(hit[1]).toISOString();
      message = raw.slice(hit[0].length);
    }
    const clock = /^(\d\d):(\d\d):(\d\d)\s+(?=\[|TRACE|DEBUG|INFO|WARN|ERROR|FATAL)/.exec(message);
    if (!time && clock && Number(clock[1]) < 24 && Number(clock[2]) < 60 && Number(clock[3]) < 60) {
      const received = Date.now(), guess = new Date(received);
      guess.setHours(+clock[1],+clock[2],+clock[3],0);
      if (guess.getTime()-received>43200000) guess.setDate(guess.getDate()-1);
      if (received-guess.getTime()>43200000) guess.setDate(guess.getDate()+1);
      time = guess.toISOString();
      message = message.slice(clock[0].length);
    }
    level = parseLevel(/^(?:\d\d:\d\d:\d\d(?:\.\d+)?\s+)?\[?(TRACE|DEBUG|INFO|WARN(?:ING)?|ERR(?:OR)?|FATAL)\b/i.exec(message)?.[1]);
  }
  return { raw, message, time, level: level ?? 'UNKNOWN', context };
}

// 每条流独立维护解码器。CR 用于进度覆盖，CRLF 是普通换行。
export function createLineReader(emit, { encoding = 'utf-8', max = 16384 } = {}) {
  const decoder = new TextDecoder(encoding);
  let line = '', cr = false, skipped = 0, binary = false, wrapped = false;
  function push(progress = false) {
    const flags = { progress, skipped, truncated: wrapped, binary };
    if (!progress || !skipped) emit(binary ? '[二进制输出已省略]' : line + (wrapped ? '…[超长行已截断]' : ''), flags);
    skipped = progress ? skipped + 1 : 0;
    line = '';
    binary = wrapped = false;
  }
  function accept(text) {
    for (const char of text) {
      if (cr) {
        cr = false;
        if (char === '\n') { push(); continue; }
        push(true);
      }
      if (char === '\r') cr = true;
      else if (char === '\n') push();
      else if (char === '\0') binary = true;
      else if (line.length < max) line += char;
      else wrapped = true;
    }
  }
  return {
    feed: bytes => accept(decoder.decode(bytes, { stream: true })),
    end() { accept(decoder.decode()); if (line || cr || binary) push(); },
  };
}

const graphemes = new Intl.Segmenter(undefined, { granularity:'grapheme' });
const wideCell = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}\p{Emoji_Presentation}\u3000-\u303f\uff01-\uff60\uffe0-\uffe6\ufe0f]/u;

function prefixColumns(prefix) {
  if (/^[\x20-\x7e]+$/.test(prefix)) return prefix.length;
  let columns = 0;
  for (const {segment} of graphemes.segment(prefix)) {
    if (segment === '\t') columns += 8 - columns % 8;
    else if (!/^[\p{Mark}\p{Cf}]+$/u.test(segment)) columns += wideCell.test(segment) ? 2 : 1;
  }
  return columns;
}

export function renderLine(row) {
  if (row.format === 'jsonl') return JSON.stringify(row);
  const date = new Date(row.observedAt);
  const offset = row.offset ?? 0;
  const pad = n => String(Math.floor(Math.abs(n))).padStart(2, '0');
  const time = new Date(date.getTime() + offset * 60000).toISOString().slice(0,-1).replace('T', ' ') +
    (offset < 0 ? '-' : '+') + pad(offset / 60) + ':' + pad(offset % 60);
  const tags = ['turnId','serviceId','count']
    .filter(k => row.attributes?.[k] != null).map(k => ' ' + k + '=' + row.attributes[k]).join('');
  const prefix = time + ' ' + (row.level === 'UNKNOWN' ? '-----' : row.level.padEnd(5)) +
    ' [' + (row.source === 'nexus' ? 'Nexus' : row.source) + ' / ' + row.component + '] ';
  if (!row.message.includes('\n')) return prefix + row.message + tags;
  return prefix + row.message.replaceAll('\n', '\n' + ' '.repeat(prefixColumns(prefix))) + tags;
}

export function terminalWriter({ stdout = process.stdout, stderr = process.stderr } = {}) {
  const closed = new WeakSet();
  for (const stream of [stdout, stderr]) stream.on('error', () => closed.add(stream));
  return (row, policy) => {
    const stream = !policy.singleStream && rank(row.level) >= 3 ? stderr : stdout;
    if (closed.has(stream) || stream.destroyed || stream.writableNeedDrain) return false;
    row.format = policy.format === 'auto' ? stream.isTTY ? 'text' : 'jsonl' : policy.format;
    let text = renderLine(row);
    if (row.format === 'text' && stream.isTTY && !process.env.NO_COLOR) {
      text = '\x1b[' + (rank(row.level) >= 4 ? 31 : rank(row.level) === 3 ? 33 : 36) + 'm' + text + '\x1b[0m';
    }
    try { stream.write(text + '\n'); return true; }
    catch { closed.add(stream); return false; }
  };
}

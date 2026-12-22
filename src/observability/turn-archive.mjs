// 行为台账：一个回合一行，只记「可数的指标」，不记任何正文。
//
// 与另外三本账的分工：
//   · turn-log.jsonl：回合骨架（终态、步数、工具调用）；本账在同一回合收尾时再补一段
//     「提示词给了什么、回复长什么样」，两边用 turnId 串得起来；
//   · prompt-budget.jsonl：按唤醒记每块字数；本账只记类别汇总与折叠/截断标记；
//   · outbound.jsonl：只记「引用回没回对」，从来不存正文。
//
// 为什么不存正文：群友的消息与 AI 的回复都属于别人的内容，落盘即扩散。指标在写的那一刻
// 从内存里算出来就够了，事后要看「为什么这么说」再去翻会话，不该靠磁盘留底。

import fs from 'node:fs';
import path from 'node:path';

/** 单个台账文件的上限，超过就轮转到 `<file>.1`（只留一份旧文件）。 */
export const TURN_ARCHIVE_MAX_BYTES = 8 * 1024 * 1024;
/** 一条回复最多留多少个「单条字数」，再多就只统计不细列。 */
export const CHARS_LIST_LIMIT = 20;

/** 客服腔/总结腔的记号：出现这些词说明它在替人收束话题。 */
export const SUMMARY_WORDS = ['总之', '综上', '总的来说', '希望对你有帮助', '希望这些', '如需', '建议你', '总结一下'];
/** 主持人腔的记号：把自己摆到台前招呼众人。 */
export const HOST_WORDS = ['大家', '欢迎', '感谢参与', '有什么问题随时', '都可以问我'];

/** 中文里用空格断句的痕迹：空格出现在两个汉字之间。 */
const CJK_SPACE_RE = /[\u4e00-\u9fa5]\s+[\u4e00-\u9fa5]/g;

function countHits(text, words) {
  let hits = 0;
  for (const word of words) {
    let at = text.indexOf(word);
    while (at !== -1) {
      hits += 1;
      at = text.indexOf(word, at + word.length);
    }
  }
  return hits;
}

/**
 * 把这一轮发出去的文字折成指标。传进来的是文本数组，每条对应一条消息。
 * 只读不写，也不保留原文。
 */
export function summarizeReply(texts = []) {
  const list = texts.map((text) => String(text ?? '')).filter((text) => text.length > 0);
  const charsList = list.map((text) => [...text].length);
  const joined = list.join('\n');
  return {
    segments: list.length,
    chars: charsList.reduce((sum, n) => sum + n, 0),
    maxChars: charsList.length ? Math.max(...charsList) : 0,
    charsList: charsList.slice(0, CHARS_LIST_LIMIT),
    // 空格断句与表情/引用都算「形式痕迹」，只计数不下结论。
    cjkSpaces: (joined.match(CJK_SPACE_RE) ?? []).length,
    summaryHits: countHits(joined, SUMMARY_WORDS),
    hostHits: countHits(joined, HOST_WORDS),
  };
}

/**
 * 把这一次唤醒的块报告折成指标：每个类别多少字、哪些被折叠/截断、机制与语感给的是全文还是一行。
 */
export function summarizePrompt(blocks = []) {
  const tags = {};
  const system = {};
  const collapsed = [];
  const truncated = [];
  const omitted = [];
  for (const block of blocks) {
    const tag = block.tag ?? 'plugin';
    const chars = Number(block.chars) || 0;
    tags[tag] = (tags[tag] ?? 0) + chars;
    if (block.channel === 'system') system[block.id] = { status: block.status, chars: block.systemChars };
    else if (chars === 0) omitted.push(tag);
    else if (block.mode === 'ref') collapsed.push(tag);
    else if (block.status === 'truncated' || block.status === 'budget') truncated.push(tag);
  }
  const mode = {
    mechanics: blocks.find(b => b.id === 'mechanics')?.mode ?? 'omit',
    style: blocks.find(b => b.id === 'style')?.mode ?? 'omit',
  };
  return { tags, ...(Object.keys(system).length ? { system } : {}), collapsed: [...new Set(collapsed)], truncated: [...new Set(truncated)], omitted: [...new Set(omitted)], mode };
}

/**
 * @param {{
 *   file: string,
 *   now?: () => number,
 *   maxBytes?: number,
 *   onError?: (error: Error) => void,
 * }} opts
 */
export function createTurnArchive({
  file,
  now = () => Date.now(),
  maxBytes = TURN_ARCHIVE_MAX_BYTES,
  onError = () => {},
} = {}) {
  const previous = `${file}.1`;

  function rotate() {
    let size = 0;
    try { size = fs.statSync(file).size; } catch (error) { if (error?.code !== 'ENOENT') onError(error); return; }
    if (size < maxBytes) return;
    try { fs.rmSync(previous, { force: true }); } catch (error) { if (error?.code !== 'ENOENT') onError(error); }
    try { fs.renameSync(file, previous); } catch (error) { onError(error); }
  }

  function append(row) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      rotate();
      fs.appendFileSync(file, `${JSON.stringify(row)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      onError(error);
    }
    return row;
  }

  /**
   * 记一个回合。`replyTexts` 只在这一个函数里被读，算完即弃。
   */
  function record({
    turn,
    replyTexts = [],
    promptBlocks = [],
    promptChars = 0,
  } = {}) {
    if (!turn?.turnId) return null;
    const prompt = summarizePrompt(promptBlocks);
    return append({
      at: now(),
      turnId: turn.turnId,
      key: turn.key,
      reason: turn.reason ?? '',
      terminal: turn.terminal ?? 'unknown',
      via: turn.via ?? 'turn/end',
      steps: Number(turn.steps) || 0,
      toolCalls: Number(turn.toolCalls) || 0,
      promptChars: Number(promptChars) || 0,
      prompt,
      reply: summarizeReply(replyTexts),
    });
  }

  return { record };
}

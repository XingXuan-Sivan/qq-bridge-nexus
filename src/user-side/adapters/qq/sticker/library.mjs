// 表情包体系（二代仿真模式）——本地表情知识库与意图匹配纯函数。
//
// 职责：
// - state/stickers.json 的读写与字段归一化
// - 把 SnowLuma `fetch_custom_face_detail` 返回的 QQ 收藏表情合并进本地库
// - 支持按 emoji_id / md5 / url 查找、按备注/本地笔记/标签搜索
// - 按模型写下的「意思」挑一张（`resolveStickerIntent`）
//
// 设计原则：
// - QQ 账号的收藏表情是“源”，本地库是“AI 认知层”：保留 AI 学习到的含义/标签/使用次数，
//   不覆盖 QQ 的备注；QQ desc 为空时 AI 可以看图后用 act（op=sticker_note） 记录自己的理解。
// - 所有文本只做展示/提示，不执行任何本地操作。

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { truncateText } from '../../../../md-to-plain.js';

export function nowIso() {
  return new Date().toISOString();
}

/**
 * 单行化表情库里的自由文本（备注 / 本地认知 / 标签 / 用途）。
 *
 * 为什么必须做：这些字段是**跨会话共享**的——表情库是整个 QQ 账号一份，
 * 而 `desc` / `localNote` / `tags` 会被意图匹配拿去做候选标签、也可能被控制台原样展示。
 * 而 `localNote` 的写入通道（`POST /api/socialV2/sticker-note`）只校验调用方
 * 「拥有某一个会话」，不校验它写的内容与目标会话的关系。于是：
 *
 *   群 A 的群友 → 诱导 A 的 agent 写一条备注 → 这条备注在别的会话里被当成一句话读出来。
 *
 * 单行化把这条路从「写入指令」降级为「写入一个标签」：换行被压平后，注入内容
 * 无法伪造出「系统」这类新段落。
 */
export function sanitizeStickerText(value, max = 200) {
  const limit = Math.max(1, Number(max) || 200);
  const cleaned = String(value ?? '')
    // 换行 / 制表 / 全角空格等一切空白压成单个半角空格
    .replace(/[\s\u00a0\u3000]+/g, ' ')
    // 去掉其余控制字符与零宽字符（可能被用来伪装成不可见的分段符）
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\ufeff]/g, '')
    .trim();
  // 按码点截断，不切开代理对（孤立高代理会渲染成 � 并污染每个会话的表情摘要）。
  return truncateText(cleaned, limit);
}

export function normalizeStickerEntry(raw) {
  const entry = raw && typeof raw === 'object' ? raw : {};
  const id = String(entry.id || entry.resId || '').trim();
  if (!id) return null;
  const tags = Array.isArray(entry.tags)
    ? entry.tags.map((t) => sanitizeStickerText(t, 24)).filter(Boolean).slice(0, 20)
    : [];
  return {
    id,
    resId: String(entry.resId || id).trim(),
    url: String(entry.url || '').trim(),
    md5: String(entry.md5 || '').trim().toUpperCase(),
    desc: sanitizeStickerText(entry.desc, 200),
    localNote: sanitizeStickerText(entry.localNote, 200),
    tags,
    usage: sanitizeStickerText(entry.usage, 200),
    // 意图别名：模型说过「想发一张什么样的」，命中后就记下来，下次同一个说法直接对上。
    aliases: Array.isArray(entry.aliases)
      ? [...new Set(entry.aliases.map((a) => sanitizeStickerText(a, 24)).filter(Boolean))].slice(-5)
      : [],
    source: entry.source === 'manual' ? 'manual' : (entry.source === 'ai' ? 'ai' : 'qq'),
    useCount: Math.max(0, Number(entry.useCount) || 0),
    lastUsedAt: Number(entry.lastUsedAt) || 0,
    lastContext: sanitizeStickerText(entry.lastContext, 200),
    createdAt: String(entry.createdAt || nowIso()),
    updatedAt: String(entry.updatedAt || nowIso())
  };
}

/**
 * 读取本地表情库。
 *
 * 关键区别：**「文件不存在」和「文件读不动/读坏了」必须分开处理。**
 * 旧实现把两者都吞成 `[]`，而调用方拿到空库后会照常合并、再写回同一个文件 ——
 * 一次截断、一次 AV 占用、一次磁盘写满，就能把 AI 积累的 localNote/tags/usage
 * 永久清零且毫无提示（loadSlang 早已针对同一失败模式做过隔离，这里补齐）。
 *
 * @param file - 库文件路径。
 * @returns 表情条目数组；文件不存在时为空数组（首次使用的正常情况）。
 * @throws 读取或解析失败时抛出，交由调用方降级为「只读不写」。
 */
export function loadStickerStore(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') return []; // 还没有库文件 = 首次使用
    throw new Error(`表情库读取失败（${error?.message ?? error}）`);
  }
  try {
    if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('顶层不是数组');
    return parsed.map(normalizeStickerEntry).filter(Boolean);
  } catch (error) {
    throw new Error(`表情库内容损坏（${error?.message ?? error}），已拒绝按空库继续以免覆盖已有收藏`);
  }
}

export function saveStickerStore(file, entries) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  // 失败时必须自己清掉临时文件（对齐 saveSlang 的写法）：写盘中途报错（磁盘满、杀软占用）
  // 会在 state/ 里永久留下 stickers.json.<pid>.<hex>.tmp —— 名字带随机串，没人会再去清理它，
  // 而且下次排查"表情库为什么不对"时这些残留文件会让人以为写入成功了。
  try {
    fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch {}
    throw error;
  }
}

// 把平台拉回来的收藏表情详情合并进本地库（条目已是中立形状：id/resId/url/md5/desc）。
// 保留本地 AI 认知字段（localNote/tags/usage/useCount/lastUsedAt/lastContext），
// 只更新 QQ 侧字段（id/resId/url/md5/desc）。
export function mergeStickerLibrary(existing, fetched, { complete = true } = {}) {
  const out = existing.map(normalizeStickerEntry).filter(Boolean);
  const byId = new Map(out.map((e) => [e.id, e]));
  const fetchedIds = new Set();
  for (const item of Array.isArray(fetched) ? fetched : []) {
    const id = String(item?.id || item?.resId || '').trim();
    if (id) fetchedIds.add(id);
  }
  for (const item of Array.isArray(fetched) ? fetched : []) {
    if (!item || typeof item !== 'object') continue;
    const id = String(item.id || item.resId || '').trim();
    if (!id) continue;
    const old = byId.get(id);
    const merged = normalizeStickerEntry({
      ...(old || {}),
      id,
      resId: String(item.resId || id).trim(),
      url: String(item.url || old?.url || '').trim(),
      md5: String(item.md5 || old?.md5 || '').trim().toUpperCase(),
      desc: String(item.desc ?? old?.desc ?? '').trim(),
      localNote: old?.localNote || '',
      tags: old?.tags || [],
      usage: old?.usage || '',
      source: old?.source || 'qq',
      useCount: old?.useCount || 0,
      lastUsedAt: old?.lastUsedAt || 0,
      lastContext: old?.lastContext || '',
      createdAt: old?.createdAt || nowIso(),
      updatedAt: nowIso()
    });
    if (!merged) continue;
    if (!byId.has(id)) {
      out.push(merged);
      byId.set(id, merged);
    } else {
      const idx = out.findIndex((e) => e.id === id);
      if (idx >= 0) out[idx] = merged;
      byId.set(id, merged);
    }
  }
  // 清理已被 QQ 端删除的收藏表情（保留手动/本地新增的非 qq 来源条目）。
  // count 限制导致的部分结果不能证明其他表情已被删除。
  return out.filter((e) => !complete || e.source !== 'qq' || fetchedIds.has(e.id));
}

function stickerUrlKey(value) {
  const raw = String(value || '').trim();
  if (!/^https?:\/\//i.test(raw) && !/^[^\s/]+\/[^\s]*$/.test(raw)) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return '';
    return `${url.host.toLowerCase()}${url.pathname.replace(/\/+$/, '')}`;
  } catch { return ''; }
}

// id/md5 精确匹配优先；URL 只忽略协议、尾斜杠与查询参数，不做任意子串匹配。
export function findSticker(entries, ref) {
  const raw = String(ref ?? '').trim();
  if (!raw) return null;
  const id = raw;
  const md5 = raw.toUpperCase();
  const list = Array.isArray(entries) ? entries : [];
  const exact = list.find((e) => {
    if (!e) return false;
    if (e.id === id || e.resId === id) return true;
    if (e.md5 && e.md5 === md5) return true;
    return false;
  });
  if (exact) return exact;
  const urlNormalized = stickerUrlKey(raw);
  return (urlNormalized && list.find((e) => e && stickerUrlKey(e.url) === urlNormalized)) || null;
}

// 格式化给 AI 看的表情列表；query 会匹配 desc/localNote/tags/usage/id/md5。
export function formatStickerList(entries, query = '', limit = 48) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const q = String(query ?? '').trim().toLowerCase();
  const filtered = q
    ? list.filter((e) => {
        const haystack = [e.desc, e.localNote, e.usage, e.id, e.resId, e.md5, ...(e.tags || [])].join(' ').toLowerCase();
        return haystack.includes(q);
      })
    : list;
  const max = Math.max(1, Math.min(500, Number(limit) || 48));
  const items = filtered.slice(0, max).map((e) => ({
    id: e.id,
    resId: e.resId,
    md5: e.md5,
    url: e.url,
    desc: e.desc || '',
    localNote: e.localNote || '',
    tags: e.tags || [],
    usage: e.usage || '',
    useCount: e.useCount || 0,
    lastUsedAt: e.lastUsedAt || 0,
    source: e.source || 'qq'
  }));
  return {
    total: list.length,
    matched: filtered.length,
    truncated: filtered.length > max,
    stickers: items
  };
}

const intentKey = (value) => String(value ?? '').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** 中文二元组 Dice 系数；两边都只有一个字时退化成「相等为 1」。 */
function diceCoefficient(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const grams = new Map();
  for (let i = 0; i < a.length - 1; i += 1) grams.set(a.slice(i, i + 2), (grams.get(a.slice(i, i + 2)) || 0) + 1);
  let hit = 0;
  for (let i = 0; i < b.length - 1; i += 1) {
    const g = b.slice(i, i + 2);
    const left = grams.get(g) || 0;
    if (left > 0) {
      hit += 1;
      grams.set(g, left - 1);
    }
  }
  return (2 * hit) / (a.length - 1 + (b.length - 1));
}

/** 按意图给每个条目打分（不抽签）：分数只描述「像不像」，挑中了怎么加权由调用方决定。 */
function scoreByIntent(list, intent) {
  const key = intentKey(intent);
  if (!key) return [];
  const scored = [];
  for (const entry of list) {
    const labels = [entry.desc, entry.localNote, ...(entry.aliases || [])].map(intentKey).filter(Boolean);
    let score = 0;
    for (const label of labels) {
      if (label === key) score = Math.max(score, 1);
      else if (label.includes(key) || key.includes(label)) score = Math.max(score, 0.9);
      else score = Math.max(score, diceCoefficient(label, key));
    }
    if (score < 0.34) {
      const tagHit = (entry.tags || []).some((tag) => {
        const t = intentKey(tag);
        return t && (t === key || key.includes(t) || t.includes(key));
      });
      if (!tagHit) continue;
      score = 0.34;
    }
    if ((entry.tags || []).some((tag) => intentKey(tag) && key.includes(intentKey(tag)))) score = Math.min(0.95, score + 0.2);
    scored.push({ entry, score });
  }
  return scored;
}

const normalizePool = (entries) => (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);

/**
 * 按「意思」找表情：模型说「想发一张吃瓜的」，不该逼它记住 id。
 *
 * 打分（取最高一项）：`desc`/`localNote`/`aliases` 完全相等 1、互相包含 0.9、
 * 二元组 Dice（≥0.34 才算）；`tags` 命中 +0.2，上限 0.95。
 * 多个候选取 `score × (1/(1+useCount))^0.25` 加权抽签 —— 常用的略占优，但不至于永远同一张。
 * 一个都匹配不上就返回 null：宁可明确报错，也不要随机发一张不合氛围的图。
 */
export function resolveStickerIntent(entries, intent, { rng = Math.random } = {}) {
  const scored = scoreByIntent(normalizePool(entries), intent);
  if (!scored.length) return null;
  const weighted = scored.map((item) => ({ ...item, weight: item.score * (1 / (1 + (item.entry.useCount || 0))) ** 0.25 }));
  const total = weighted.reduce((sum, item) => sum + item.weight, 0);
  let roll = (Number(rng()) || 0) * total;
  for (const item of weighted) {
    roll -= item.weight;
    if (roll <= 0) return item;
  }
  return weighted[weighted.length - 1];
}

/** 没配上时列几个最近的候选（按分数降序），给模型一个改口的方向。 */
export function rankStickerIntents(entries, intent, { limit = 3, floor = 0.34 } = {}) {
  const n = Math.max(0, Math.min(10, Number(limit) || 0));
  if (!n) return [];
  return scoreByIntent(normalizePool(entries), intent)
    .filter((item) => item.score >= floor)
    .sort((a, b) => b.score - a.score)
    .slice(0, n);
}

/** 显示给模型的名字：优先官方短标签 `desc`，没有就用本地说明。 */
export function stickerLabel(entry) {
  const item = entry || {};
  return sanitizeStickerText(item.desc, 24) || sanitizeStickerText(item.localNote, 24);
}

/**
 * 随机抽几张写进提示词，让模型直接照着名字写。
 *
 * 抽签规则：有本地说明或标签的优先（那才是能精确对上的词），其次用得少的优先，
 * 同分随机；抽完再打散一次，免得连续几轮都是同一批。
 */
export function pickStickerSamples(entries, { limit = 8, rng = Math.random } = {}) {
  const n = Math.max(0, Math.min(30, Number(limit) || 0));
  const list = normalizePool(entries).filter((entry) => stickerLabel(entry));
  if (!n || !list.length) return [];
  const shuffle = (items) => {
    const out = items.slice();
    for (let i = out.length - 1; i > 0; i -= 1) {
      const j = Math.floor((Number(rng()) || 0) * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  const ranked = shuffle(list).map((entry, index) => ({
    entry,
    index,
    noted: String(entry.localNote ?? '').trim() || (entry.tags || []).length ? 0 : 1,
  }));
  ranked.sort((a, b) => a.noted - b.noted || (a.entry.useCount || 0) - (b.entry.useCount || 0) || a.index - b.index);
  return shuffle(ranked.slice(0, n).map((item) => item.entry));
}

/** 命中意图后记下这个说法（最多留 5 个），下次同一种说法能直接对上。 */
export function rememberStickerAlias(entry, intent) {
  const alias = sanitizeStickerText(intent, 24);
  if (!entry || !alias) return entry;
  const aliases = [...new Set([...(entry.aliases || []), alias])].slice(-5);
  entry.aliases = aliases;
  return entry;
}

// 把 AI 本地认知（note/tags/usage）更新到一条表情记录上，并返回新数组。
export function applyStickerNote(entries, id, patch = {}) {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({
    ...target,
    localNote: patch.note !== undefined ? String(patch.note ?? '').trim() : target.localNote,
    tags: Array.isArray(patch.tags) ? patch.tags.map(String).map((s) => s.trim()).filter(Boolean).slice(0, 20) : target.tags,
    usage: patch.usage !== undefined ? String(patch.usage ?? '').trim() : target.usage,
    source: patch.source || target.source || 'ai',
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

// 记录一次“使用”，返回新数组。
export function markStickerUsed(entries, id, context = '') {
  const list = (Array.isArray(entries) ? entries : []).map(normalizeStickerEntry).filter(Boolean);
  const target = findSticker(list, id);
  if (!target) return { entries: list, entry: null };
  const idx = list.findIndex((e) => e.id === target.id);
  const next = normalizeStickerEntry({
    ...target,
    useCount: (target.useCount || 0) + 1,
    lastUsedAt: Date.now(),
    lastContext: String(context || '').slice(0, 200),
    updatedAt: nowIso()
  });
  if (!next) return { entries: list, entry: null };
  list[idx] = next;
  return { entries: list, entry: next };
}

/**
 * 收藏的护栏：这个账号的收藏夹允不允许、多快、单张多大、备注多长。
 *
 * 声明在 platform.yml 的 behaviorFields 里（值是 behavior.platform.*），所以这套口径
 * 跟着平台走：换一个平台没有同一组字段时，退回下面这组默认。
 */
export function collectPolicyOf(platformBehavior = {}) {
  const raw = platformBehavior ?? {};
  const num = (value, fallback, max = 1e9) => {
    const n = Number(value);
    return Number.isFinite(n) && n >= 0 ? Math.min(max, Math.floor(n)) : fallback;
  };
  return {
    enabled: raw.stickerCollectEnabled !== false,
    perMinute: num(raw.stickerCollectPerMinute, 4, 1000),
    perHour: num(raw.stickerCollectPerHour, 20, 100000),
    maxBytes: num(raw.stickerMaxBytes, 10 * 1024 * 1024),
    remarkMaxChars: num(raw.stickerRemarkMaxChars, 20, 200),
  };
}
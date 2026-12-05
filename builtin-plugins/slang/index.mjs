// 黑话词库：收集群聊里反复出现的陌生词，交给管理员确认后注入提示词，
// 同时给智能体两个工具（查词、提交候选）。
//
// 学习与研究靠内核的 ctx.agent：插件不自己建会话，也不碰 DSH 的配置。
import { z } from 'zod';
import {
  SLANG_STATUS,
  SLANG_MAX_ENTRIES,
  normalizeSlangEntry,
  createSlangEntry,
  upsertSlangEntry,
  buildSlangContext,
  buildExtractionPrompt,
  buildResearchPrompt,
  parseExtractionJson,
  parseResearchJson,
  capSlangEntries,
  nowIso
} from './learn.mjs';

const STORE_FILE = 'store';
const LEARN_TIMEOUT_MS = 120000;
const SUBMIT_WINDOW_MS = 60 * 60 * 1000;
const SUBMIT_LIMIT = 10;

function readConfig(ctx) {
  const raw = ctx.config ?? {};
  const thresholds = Array.isArray(raw.inferenceThresholds)
    ? [...new Set(raw.inferenceThresholds.map(Number).filter((n) => Number.isFinite(n) && n >= 1))].sort((a, b) => a - b)
    : [];
  return {
    enabled: raw.enabled !== false,
    injectMax: Math.min(30, Math.max(1, Number(raw.injectMax) || 8)),
    extractMinMessages: Math.max(1, Number(raw.extractMinMessages) || 10),
    extractCooldownMs: Math.max(0, Number(raw.extractCooldownMs) || 0),
    autoResearch: raw.autoResearch !== false,
    inferenceThresholds: thresholds.length ? thresholds : [2, 4, 8],
    maxEntries: Math.min(5000, Math.max(100, Number(raw.maxEntries) || SLANG_MAX_ENTRIES))
  };
}

// 列表不带证据：证据是群聊原文片段，几百条叠起来会把 /state 撑到几百 KB，
// 撞上内核的 256KB 响应上限（列表只需要词条与释义，证据在词条详情里看）。
// 列表只不带证据（evidence）：它是群聊原文片段，667 条叠起来会把 /state 撑过内核 256KB
// 的插件响应上限。释义、用法、示例、风险与参考来源都留在列表里，表格要显示、按 id 取详情时也用得上。
const LIST_CHUNK = 200;

function liteEntry(entry) {
  return {
    id: entry.id,
    content: entry.content,
    meaning: entry.meaning ?? '',
    status: entry.status,
    source: entry.source ?? '',
    usage: entry.usage ?? '',
    example: entry.example ?? '',
    risk: entry.risk ?? '',
    sources: Array.isArray(entry.sources) ? entry.sources : [],
    count: entry.count ?? 1,
    lastGuess: entry.lastGuess ?? null,
    createdAt: entry.createdAt ?? '',
    updatedAt: entry.updatedAt ?? ''
  };
}

function publicEntry(entry) {
  return {
    id: entry.id,
    content: entry.content,
    meaning: entry.meaning ?? '',
    usage: entry.usage ?? '',
    example: entry.example ?? '',
    risk: entry.risk ?? '',
    sources: Array.isArray(entry.sources) ? entry.sources : [],
    evidence: Array.isArray(entry.evidence) ? entry.evidence : [],
    status: entry.status,
    source: entry.source ?? '',
    count: entry.count ?? 1,
    lastGuess: entry.lastGuess ?? null,
    createdAt: entry.createdAt ?? '',
    updatedAt: entry.updatedAt ?? ''
  };
}

export async function activate(ctx) {
  const config = readConfig(ctx);
  const saved = ctx.state.read(STORE_FILE) ?? { version: 1, entries: [] };
  let entries = Array.isArray(saved?.entries) ? saved.entries.map(normalizeSlangEntry).filter(Boolean) : [];

  const windows = new Map();      // key -> [{ sender, text, time }]
  const cooldowns = new Map();    // key -> timestamp
  const submitTimes = new Map();  // key -> [timestamp]
  const researching = new Set();
  let taskChain = Promise.resolve();

  function save() {
    entries = capSlangEntries(entries, config.maxEntries).entries;
    ctx.state.write(STORE_FILE, { version: 1, entries });
  }

  function queue(task) {
    taskChain = taskChain.then(task).catch((error) => ctx.log(`黑话任务失败：${error?.message ?? error}`));
    return taskChain;
  }

  async function askAgent(text, label) {
    const answer = await ctx.agent.ask(text, { key: 'learn', label, timeoutMs: LEARN_TIMEOUT_MS });
    return String(answer?.text ?? '');
  }

  async function runExtraction(key) {
    const messages = windows.get(key) ?? [];
    if (messages.length < config.extractMinMessages) return;
    const output = await askAgent(buildExtractionPrompt(messages), '黑话学习');
    const parsed = parseExtractionJson(output);
    const win = windows.get(key) ?? [];
    windows.set(key, win.slice(messages.length));
    if (!parsed.length) return;

    const candidates = [];
    for (const item of parsed) {
      const evidence = { key, at: nowIso(), text: String(item.evidence ?? '').slice(0, 200) };
      const result = upsertSlangEntry(entries, item.content, {
        meaning: item.meaning ?? '',
        usage: item.usage ?? '',
        example: item.example ?? '',
        risk: item.risk ?? '',
        sources: item.sources ?? [],
        evidence,
        countIncrement: 1
      });
      if (!result) continue;
      const thresholds = config.inferenceThresholds;
      if (
        result.entry &&
        result.entry.status === SLANG_STATUS.CANDIDATE &&
        !String(result.entry.meaning ?? '').trim() &&
        thresholds.includes(result.entry.count)
      ) {
        candidates.push(result.entry);
      }
    }
    save();
    if (candidates.length && config.autoResearch) queue(() => runResearch(candidates));
  }

  async function runResearch(list) {
    const targets = list.filter((entry) => entry && !researching.has(entry.id));
    if (!targets.length) return;
    for (const entry of targets) researching.add(entry.id);
    try {
      const output = await askAgent(buildResearchPrompt(targets), '黑话研究');
      const results = parseResearchJson(output);
      for (const item of results) {
        const entry = entries.find((candidate) => candidate.content === item.content);
        if (!entry) continue;
        if (item.meaning) entry.meaning = String(item.meaning).slice(0, 200);
        if (item.usage) entry.usage = String(item.usage).slice(0, 200);
        if (item.example) entry.example = String(item.example).slice(0, 200);
        if (item.risk) entry.risk = String(item.risk).slice(0, 200);
        entry.updatedAt = nowIso();
      }
      save();
    } finally {
      for (const entry of targets) researching.delete(entry.id);
    }
  }

  function feed(key, sender, text) {
    if (!config.enabled) return;
    const line = String(text ?? '').trim();
    if (!line) return;
    const win = windows.get(key) ?? [];
    win.push({ sender: String(sender ?? ''), text: line.slice(0, 200), time: nowIso() });
    while (win.length > 200) win.shift();
    windows.set(key, win);
    const last = cooldowns.get(key) ?? 0;
    if (Date.now() - last < config.extractCooldownMs) return;
    if (win.length < config.extractMinMessages) return;
    cooldowns.set(key, Date.now());
    queue(() => runExtraction(key));
  }

  ctx.prompt.registerBlock({
    id: 'slang',
    label: '群聊黑话',
    // 插件自有知识进兜底类别 <plugin>，不占用系统记忆块：同一类别里混入别的插件内容，
    // 会把「我记得什么」这条通用段落稀释成插件专属数据。
    tag: 'plugin',
    timing: 'on-change',
    priority: 110,
    profiles: ['context'],
    render: () => (config.enabled ? buildSlangContext(entries, config.injectMax) : '')
  });

  ctx.actions.register({
    key: 'slang_tools',
    label: '黑话',
    summary: '查群黑话，或提交新候选。',
    ops: [
      {
        op: 'slang_query',
        label: '查黑话',
        summary: '查已确认的黑话',
        requires: ['slangQuery'],
        params: { q: z.string().optional().describe('可选搜索词，按词条、含义、用法过滤') },
        run: async ({ q }) => {
          const needle = String(q ?? '').trim();
          const confirmed = entries.filter((entry) => entry.status === SLANG_STATUS.CONFIRMED);
          const matched = needle
            ? confirmed.filter((entry) =>
              [entry.content, entry.meaning, entry.usage, entry.example].some((field) =>
                String(field ?? '').includes(needle)))
            : confirmed;
          const list = matched.slice(0, 30).map((entry) => ({
            content: entry.content,
            meaning: entry.meaning ?? '',
            usage: entry.usage ?? ''
          }));
          const text = list.length
            ? JSON.stringify({ count: list.length, entries: list }, null, 2)
            : (needle ? '没有匹配的黑话词条。' : '词库里还没有已确认的黑话。');
          return { content: [{ type: 'text', text }] };
        }
      },
      {
        op: 'slang_submit',
        label: '提交候选',
        summary: '提交黑话候选给管理员',
        requires: ['slangSubmit'],
        params: {
          content: z.string().describe('要提交的陌生词或梗（最多 50 字）'),
          context: z.string().optional().describe('你是在什么语境或哪条消息里看到的')
        },
        run: async ({ key, content, context }) => {
          const word = String(content ?? '').trim().slice(0, 50);
          if (!word) return { content: [{ type: 'text', text: '提交失败：黑话内容不能为空。' }], isError: true };
          const times = (submitTimes.get(key) ?? []).filter((at) => Date.now() - at < SUBMIT_WINDOW_MS);
          if (times.length >= SUBMIT_LIMIT) {
            return { content: [{ type: 'text', text: '提交过于频繁，请稍后再试。' }], isError: true };
          }
          times.push(Date.now());
          submitTimes.set(key, times);
          const existing = entries.find((entry) => entry.content === word);
          if (existing) {
            const text = JSON.stringify({ duplicate: true, status: existing.status, entry: publicEntry(existing) }, null, 2);
            return { content: [{ type: 'text', text }] };
          }
          const entry = createSlangEntry({
            content: word,
            sources: [],
            evidence: [{ key, at: nowIso(), text: String(context ?? '').slice(0, 200) }],
            source: 'ai'
          });
          entries.push(entry);
          save();
          queue(() => runResearch([entry]));
          return { content: [{ type: 'text', text: JSON.stringify({ duplicate: false, entry: publicEntry(entry) }, null, 2) }] };
        }
      }
    ]
  });

  // ── 控制台接口（/plugin-api/slang/*）─────────────────────────────────────
  const json = (value, status = 200) => ({ status, json: value });
  const bad = (message, status = 400) => ({ status, json: { error: message } });

  // 列表按页取：667 条一次全给会撞内核 256KB 的响应上限，控制台自己按 offset 拉齐。
  ctx.console.route({
    method: 'GET',
    path: '/state',
    handler: ({ query }) => {
      const offset = Math.max(0, Number.parseInt(String(query?.offset ?? '0'), 10) || 0);
      const wanted = Number.parseInt(String(query?.limit ?? '0'), 10) || LIST_CHUNK;
      const limit = Math.min(LIST_CHUNK, Math.max(1, wanted));
      return json({
        ok: true,
        entries: entries.slice(offset, offset + limit).map(liteEntry),
        config: { ...config },
        counts: countByStatus(),
        total: entries.length
      });
    }
  });

  // 单条详情：编辑弹窗要 usage/example/risk/sources，这些字段不进列表接口。
  ctx.console.route({
    method: 'GET',
    path: '/entries',
    handler: ({ query }) => {
      const id = String(query?.id ?? '').trim();
      const entry = entries.find((item) => item.id === id);
      if (!entry) return bad('词条不存在', 404);
      return json({ ok: true, entry: publicEntry(entry) });
    }
  });

  function countByStatus() {
    const counts = { candidate: 0, confirmed: 0, rejected: 0 };
    for (const entry of entries) counts[entry.status] = (counts[entry.status] ?? 0) + 1;
    return counts;
  }

  function readFields(body, entry) {
    if (body.content !== undefined) entry.content = String(body.content).trim().slice(0, 50);
    if (body.meaning !== undefined) entry.meaning = String(body.meaning).trim().slice(0, 200);
    if (body.usage !== undefined) entry.usage = String(body.usage).trim().slice(0, 200);
    if (body.example !== undefined) entry.example = String(body.example).trim().slice(0, 200);
    if (body.risk !== undefined) entry.risk = String(body.risk).trim().slice(0, 200);
    if (body.sources !== undefined) {
      entry.sources = Array.isArray(body.sources)
        ? body.sources.map((item) => String(item).trim()).filter(Boolean).slice(0, 10)
        : [];
    }
    if (body.status !== undefined && Object.values(SLANG_STATUS).includes(body.status)) entry.status = body.status;
    if (String(entry.meaning ?? '').trim()) entry.lastGuess = null;
    entry.updatedAt = nowIso();
  }

  ctx.console.route({
    method: 'POST',
    path: '/entries',
    handler: ({ body }) => {
      const item = body ?? {};
      const content = String(item.content ?? '').trim();
      if (!content) return bad('黑话内容不能为空');
      if (entries.some((entry) => entry.content === content)) return bad(`黑话「${content}」已存在`);
      const entry = createSlangEntry({
        content,
        meaning: item.meaning ?? '',
        usage: item.usage ?? '',
        example: item.example ?? '',
        risk: item.risk ?? '',
        sources: Array.isArray(item.sources) ? item.sources.map(String).filter(Boolean) : [],
        status: item.status === SLANG_STATUS.CANDIDATE ? SLANG_STATUS.CANDIDATE : SLANG_STATUS.CONFIRMED,
        source: 'manual',
        evidence: []
      });
      entries.push(entry);
      save();
      ctx.log(`控制台：新增黑话「${content}」`);
      return json({ ok: true, entry });
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/entries/update',
    handler: ({ body }) => {
      const item = body ?? {};
      const entry = entries.find((candidate) => candidate.id === String(item.id ?? ''));
      if (!entry) return bad('黑话不存在', 404);
      if (item.content !== undefined) {
        const next = String(item.content).trim();
        if (!next) return bad('黑话内容不能为空');
        if (entries.some((other) => other.id !== entry.id && other.content === next)) return bad(`黑话「${next}」已存在`);
      }
      readFields(item, entry);
      save();
      return json({ ok: true, entry });
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/entries/delete',
    handler: ({ body }) => {
      const id = String(body?.id ?? '');
      const index = entries.findIndex((entry) => entry.id === id);
      if (index < 0) return bad('黑话不存在', 404);
      const [removed] = entries.splice(index, 1);
      save();
      return json({ ok: true, removed });
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/entries/clear',
    handler: ({ body }) => {
      const status = String(body?.status ?? '').trim();
      if (status && !Object.values(SLANG_STATUS).includes(status)) return bad(`无效的状态：${status}`);
      const before = entries.length;
      entries = status ? entries.filter((entry) => entry.status !== status) : [];
      if (!status) {
        windows.clear();
        cooldowns.clear();
        submitTimes.clear();
        researching.clear();
      }
      save();
      return json({ ok: true, removedCount: before - entries.length });
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/entries/batch',
    handler: ({ body }) => {
      const action = String(body?.action ?? '');
      const ids = Array.isArray(body?.ids) ? body.ids.map(String).filter(Boolean) : [];
      const status = String(body?.status ?? '').trim();
      if (action === 'delete') {
        if (ids.length) {
          const wanted = new Set(ids);
          const before = entries.length;
          entries = entries.filter((entry) => !wanted.has(entry.id));
          const removed = before - entries.length;
          if (!removed) return bad('没有匹配到要删除的黑话', 404);
          save();
          return json({ ok: true, removedCount: removed });
        }
        if (!status) return bad('请提供 ids 或 status');
        if (!Object.values(SLANG_STATUS).includes(status)) return bad(`无效的状态：${status}`);
        const before = entries.length;
        entries = entries.filter((entry) => entry.status !== status);
        save();
        return json({ ok: true, removedCount: before - entries.length });
      }
      if (action === 'confirm') {
        if (!ids.length) return bad('请选择要确认的黑话');
        const patch = body?.patch && typeof body.patch === 'object' ? body.patch : null;
        let confirmed = 0;
        const skipped = [];
        for (const id of ids) {
          const entry = entries.find((candidate) => candidate.id === id);
          if (!entry) { skipped.push({ id, reason: '不存在' }); continue; }
          if (patch) readFields(patch, entry);
          if (entry.status !== SLANG_STATUS.CANDIDATE) { skipped.push({ id, content: entry.content, reason: '不是候选' }); continue; }
          if (!String(entry.meaning ?? '').trim()) { skipped.push({ id, content: entry.content, reason: '缺少含义' }); continue; }
          entry.status = SLANG_STATUS.CONFIRMED;
          entry.lastGuess = null;
          entry.updatedAt = nowIso();
          confirmed += 1;
        }
        if (confirmed) save();
        return json({ ok: true, confirmedCount: confirmed, skippedCount: skipped.length, skipped: skipped.slice(0, 20) });
      }
      if (action === 'reject') {
        if (!ids.length) return bad('请选择要拒绝的黑话');
        let rejected = 0;
        for (const id of ids) {
          const entry = entries.find((candidate) => candidate.id === id);
          if (!entry || entry.status === SLANG_STATUS.REJECTED) continue;
          entry.status = SLANG_STATUS.REJECTED;
          entry.updatedAt = nowIso();
          rejected += 1;
        }
        if (rejected) save();
        return json({ ok: true, rejectedCount: rejected });
      }
      return bad(`不支持的操作：${action}`);
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/learn/extract',
    handler: ({ body }) => {
      const key = String(body?.key ?? '').trim();
      const target = key && windows.has(key) ? key : windows.keys().next().value;
      if (!target) return bad('当前没有可学习的消息窗口');
      queue(() => runExtraction(target));
      return json({ ok: true, key: target });
    }
  });

  ctx.console.route({
    method: 'POST',
    path: '/learn/research',
    handler: ({ body }) => {
      const ids = Array.isArray(body?.ids) ? body.ids.map(String) : [];
      const candidates = ids.length
        ? entries.filter((entry) => ids.includes(entry.id) && entry.status === SLANG_STATUS.CANDIDATE)
        : entries.filter((entry) => entry.status === SLANG_STATUS.CANDIDATE);
      if (!candidates.length) return bad('没有可研究的候选黑话');
      queue(() => runResearch(candidates));
      return json({ ok: true, count: candidates.length });
    }
  });

  return {
    hooks: {
      onInbound: ({ key, userId, text, backfill }) => {
        if (backfill) return;
        feed(key, userId, text);
      }
    },
    dispose: () => {
      windows.clear();
      cooldowns.clear();
      submitTimes.clear();
      researching.clear();
    }
  };
}

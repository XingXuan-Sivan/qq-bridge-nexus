// QQ 平台的表情行为：收藏表情库、匹配与发送、补说明任务的数据侧。
//
// 职责边界：这个文件拥有「表情」这件事的全部业务规则（怎么算匹配、抽几张写进提示词、
// 收藏的护栏、补说明怎么问怎么读），核心只按契约调用六个动词，不认识备注、标签、补说明
// 这些概念 —— 换一个平台要实现同样的动词，不需要改核心。
//
// ctx（核心装配时传入，每个成员都是一个 IO 原语或只读查询）：
//   stateDir         状态目录绝对路径；库/台账/补说明会话文件都放在它下面
//   callPrimitive(name, args)  调平台动作（sticker.list / sticker.save）
//   fetchImage(url, { maxBytes })  取一张网络图片的字节
//   fetchMedia(media, { maxBytes })  取一条入站媒体的字节与 mime
//   mimeOf(buffer, url)  猜 mime（没有文件头时按扩展名）
//   behaviorOf(key)   该会话合并后的行为配置（sticker.* / platform.*）
//   platformBehavior()  平台默认行为配置（账号级开关）
//   capability(name)  平台能力位查询
//   stateOf(key)      该会话的运行时状态对象（缓存、限频计数挂这里）
//   recentMessages(key)  该会话最近消息（收藏时按 messageId 定位）
//   assertSession(key)  会话当前是否允许执行动作（不允许就抛）
//   deliver(key, segments, { timeoutMs })  把一段出站内容投递到该会话（失败抛错）
//   promptTexts       提示词模板渲染器
//   actionNames()     工具命名器（把 op 名渲染成 `sticker（op=...）`）
//   toolAvailable(flag)  这个会话的工具开关
//   describeRuntime() 补说明依赖的模型是否就绪
//   describeHost      补说明任务的原语集合：ensureSession / invalidateSession / fetchImage /
//                     sendPrompt(content) / activity(line)；任务本身（挑图、拼提示、解析、写库、
//                     进度）由这个文件跑，核心不知道「补说明」是什么
//   log(...args)      日志
//   now()             当前毫秒时间戳
//   random()          随机数（抽签与概率都走它，测试可替换）
import crypto from 'node:crypto';
import path from 'node:path';
import fs from 'node:fs';
import {
  applyStickerNote,
  collectPolicyOf,
  findSticker,
  formatStickerList,
  loadStickerStore,
  markStickerUsed,
  mergeStickerLibrary,
  pickStickerSamples,
  rankStickerIntents,
  rememberStickerAlias,
  resolveStickerIntent,
  saveStickerStore,
  stickerLabel,
} from './library.mjs';
import {
  DESCRIBE_BATCH,
  DESCRIBE_MAX,
  buildDescribePrompt,
  describeSummary,
  isUndescribed,
  parseDescribeOutput,
  pickUndescribed,
} from './describe.mjs';

const SYNC_MAX = 500;
const SYNC_TTL_MS = 60_000;
// AI 主动要求刷新时，两次之间至少隔这么久：模型可以连点两下工具，但不能连打网关。
const FORCED_SYNC_MIN_MS = 10_000;
const LEDGER_MAX_LINES = 20_000;
const LEDGER_COMPACT_BYTES = 1_500_000;
/**
 * 表情备注：QQ 账号侧的字段，平台只认「10 个字符、至少一个字母/数字」。
 * 这是平台语义，所以上限与字符集写在行为里，核心与平台配置文件都不解释它。
 */
const REMARK = {
  maxChars: 10,
  charset: /[\p{L}\p{N}]/u,
  /** 压平空白、按码点截到上限。 */
  sanitize(value) {
    const flat = String(value ?? '').replace(/[\s\u3000]+/gu, ' ').trim();
    return Array.from(flat).slice(0, REMARK.maxChars).join('').trim();
  },
  /** 平台会拒纯标点/纯空白的备注，先在自己这里挡掉。 */
  valid(value) {
    return REMARK.charset.test(String(value ?? ''));
  },
};

/** 归一化指令参数：合并空白、剥掉成对的引号、按码点截到上限。 */
export function normalizeIntent(arg) {
  let text = String(arg ?? '')
    .replace(/[\s\u3000]+/gu, ' ')
    .trim();
  const pairs = [['"', '"'], ['“', '”'], ['「', '」'], ['『', '』'], ["'", "'"], ['‘', '’'], ['《', '》']];
  for (const [open, close] of pairs) {
    if (text.length >= 2 && text.startsWith(open) && text.endsWith(close)) {
      text = text.slice(open.length, text.length - close.length).trim();
      break;
    }
  }
  // 长句子对匹配没有帮助，截断避免把整段回复当成一个意图。
  return Array.from(text).slice(0, 64).join('');
}

const text = (value) => String(value ?? '').trim();
const clamp = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};
/** 概率专用：概率不能取整，0.8 必须还是 0.8。 */
const clamp01 = (value, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(1, Math.max(0, n));
};

/**
 * 造一个 QQ 表情行为实例。
 *
 * 每个桥接进程一个实例；实例内部只持有「库 + 装配好的 IO」，不读环境变量也不连网关。
 */
export function createQqStickerBehavior() {
  const state = {
    rt: null,
    attached: false,
    entries: [],
    writable: true,
    syncedAt: 0,
  };
  // 上一次「模型要求强制刷新」的时间点（毫秒），用于十秒节流。
  let lastForcedSyncAt = 0;

  const dir = () => state.rt?.stateDir ?? process.cwd();
  const fileOf = (name) => path.join(dir(), name);
  const libraryFile = () => fileOf('stickers.json');
  const ledgerFile = () => fileOf('stickers.jsonl');
  const describeSessionFile = () => fileOf('sticker-describe-session.json');

  const now = () => (typeof state.rt?.now === 'function' ? state.rt.now() : Date.now());
  const random = () => (typeof state.rt?.random === 'function' ? state.rt.random() : Math.random());
  const log = (...args) => state.rt?.log?.(...args);

  /** 账本挂平台行为 + 会话覆盖两层：任意一层关掉，这个会话就不发也不提醒。 */
  function platformEnabled() {
    const behavior = state.rt?.platformBehavior?.() ?? {};
    return behavior?.sticker?.enabled !== false;
  }

  function enabledFor(key) {
    if (!platformEnabled()) return false;
    const behavior = state.rt?.behaviorOf?.(key) ?? {};
    return behavior?.sticker?.enabled !== false;
  }

  function capabilityOk() {
    return state.rt?.capability?.('sticker') !== false;
  }

  function save() {
    if (!state.writable) return false;
    try {
      saveStickerStore(libraryFile(), state.entries);
      return true;
    } catch (error) {
      state.writable = false;
      log(`表情库写入失败，转为只读：${error?.message ?? error}`);
      return false;
    }
  }

  /**
   * 装配 IO 原语并读库。
   *
   * 只在第一次装配时读盘：之后的调用只换 IO（测试换实例、平台重连都不该重置库）。
   */
  function bindRuntime(ctx = {}) {
    if (!ctx || typeof ctx.stateDir !== 'string' || !ctx.stateDir) {
      throw new Error('表情行为装配缺少 stateDir');
    }
    state.rt = ctx;
    // 行为对象是账号级单例，库文件却属于进程的 stateDir：换目录（另一份实例）就要重读，
    // 否则第二个实例会拿着上一份目录的库，看起来像「同步没生效」。
    if (state.attached && state.stateDir === ctx.stateDir) return behavior;
    state.attached = true;
    state.stateDir = ctx.stateDir;
    state.writable = true;
    try {
      state.entries = loadStickerStore(libraryFile());
    } catch (error) {
      state.writable = false;
      state.entries = [];
      log(`表情库读取失败，转为只读：${error?.message ?? error}`);
    }
    return behavior;
  }

  /**
   * 同步收藏表情库。
   *
   * `force=false` 时 60 秒内复用上次结果：提示词每轮都要读库，没必要每轮打一次网关。
   */
  async function sync(force = false) {
    if (!platformEnabled() || !capabilityOk()) return null;
    const at = now();
    if (!force && state.syncedAt && at - state.syncedAt < SYNC_TTL_MS) {
      return { entries: state.entries, syncedAt: state.syncedAt, fromCache: true };
    }
    try {
      // 适配器已经把「拿到的比要的少 = 这就是全部」算成 complete；空数组不再清空本地库。
      // 网关没给出明确的 complete 时按「不完整」处理：宁可留着旧条目，也不能把库清空。
      const result = await state.rt.callPrimitive('sticker.list', { count: SYNC_MAX });
      const entries = Array.isArray(result?.entries) ? result.entries : [];
      const complete = result?.complete === true;
      state.entries = mergeStickerLibrary(state.entries, entries, { complete });
      state.syncedAt = now();
      save();
      log(`已同步收藏表情 ${entries.length} 个（本地库 ${state.entries.length} 条）`);
      return { entries: state.entries, syncedAt: state.syncedAt, fromCache: false };
    } catch (error) {
      log(`同步收藏表情失败：${error?.message ?? error}`);
      return null;
    }
  }

  /** 找一条表情；本地没有时强制刷一次再找（收藏可能在会话过程中新增）。 */
  async function requireEntry(stickerId) {
    const ref = text(stickerId);
    if (!ref) throw new Error('stickerId 不能为空');
    await sync(false);
    const hit = findSticker(state.entries, ref);
    if (hit) return hit;
    const forced = await sync(true);
    const again = findSticker(forced?.entries ?? state.entries, ref);
    if (!again) throw new Error(`找不到表情 ${ref}，请先用 sticker（op=list_stickers） 获取有效 id`);
    return again;
  }

  /** 台账：一行一次结果，诊断用。核心不读它，也不靠它驱动提示词。 */
  function record(row = {}) {
    try {
      fs.mkdirSync(dir(), { recursive: true });
      fs.appendFileSync(ledgerFile(), `${JSON.stringify({ at: now(), ...row })}\n`, 'utf8');
      compactLedger();
    } catch (error) {
      log(`表情台账写入失败：${error?.message ?? error}`);
    }
  }

  /** 每轮唤醒前的准备：邀请是「每轮掷一次」，参考名单按唤醒数轮换。 */
  function turn(key) {
    const session = state.rt?.stateOf?.(key);
    if (!session) return;
    session.stickerNudge = null;
    session.stickerWakes = Number(session.stickerWakes ?? 0) + 1;
  }

  function compactLedger() {
    try {
      const file = ledgerFile();
      const size = fs.statSync(file).size;
      if (size <= LEDGER_COMPACT_BYTES) return;
      const lines = fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).slice(-LEDGER_MAX_LINES);
      fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');
    } catch {
      // 台账是诊断数据，压不动就算了，不能因为清理失败影响发送。
    }
  }

  // ── 六个动词 ──────────────────────────────────────────────────────────────

  /** 给模型看的列表：和 sticker（op=list_stickers）同一份裁剪与字段，避免两套口径。 */
  function listForModel({ query = '', limit = 48 } = {}) {
    const result = formatStickerList(state.entries, query, limit);
    return {
      total: result.total,
      matched: result.matched,
      truncated: result.truncated,
      items: result.stickers.map((item) => ({
        id: item.id,
        desc: item.desc,
        localNote: item.localNote,
        tags: item.tags,
        usage: item.usage,
        used: item.useCount,
      })),
    };
  }

  /**
   * 按意思挑一张表情。
   *
   * 不给 io 时是纯函数（只匹配、不取字节）；给了 io 才补上可直接发送的 base64 ——
   * QQ 网关不替我们下载图片，把 URL 丢过去会变成裂图。
   */
  /** 精确匹配优先（id/md5/url），否则按标签/描述打分；不发送、不写库。 */
  function resolve(ref) {
    const wanted = normalizeIntent(ref);
    if (!wanted) return null;
    if (!platformEnabled() || !capabilityOk()) return null;
    return findSticker(state.entries, wanted) ?? resolveStickerIntent(state.entries, wanted, { rng: random })?.entry ?? null;
  }

  /** 记一次使用：同一句话对应到这张图之后，下次这种说法可以直接对上。 */
  function markUsed(entryId, alias = '') {
    const ref = text(entryId);
    if (!ref) return;
    const target = findSticker(state.entries, ref);
    if (!target) return;
    if (alias) rememberStickerAlias(target, normalizeIntent(alias));
    const updated = markStickerUsed(state.entries, target.id);
    if (updated.entry) {
      state.entries = updated.entries;
      save();
    }
  }

  // ── act 的各个 op ────────────────────────────────────────────────────────

  /** 列表：与 listForModel 同源，只是文案面向人/模型阅读。 */
  function actList(args = {}) {
    const result = formatStickerList(state.entries, text(args.query), args.count ?? args.limit ?? 48);
    const lines = result.stickers.map((item, index) => {
      const name = item.desc ? `备注：${item.desc}` : (item.localNote ? `说明：${item.localNote}` : '没说明');
      const tags = item.tags.length ? `｜标签：${item.tags.join('、')}` : '';
      return `${index + 1}. id=${item.id}｜${name}${tags}｜用过 ${item.useCount} 次`;
    });
    return {
      ok: true,
      text: [
        `收藏里共 ${result.total} 个表情${result.matched !== result.total ? `，匹配 ${result.matched} 个` : ''}。`,
        ...lines,
        result.truncated ? '（只列了前面这些，说清楚点能缩小范围）' : '',
      ].filter(Boolean).join('\n'),
      data: result,
    };
  }

  /** 看图：返回图片字节，让模型自己看着说。 */
  async function actImage(args = {}) {
    const entry = await requireEntry(args.stickerId);
    const policy = collectPolicyOf(state.rt.behaviorOf?.(args.key ?? '')?.platform);
    const fetched = await state.rt.fetchImage(entry.url, { maxBytes: policy.maxBytes });
    const buffer = fetched?.buffer ?? fetched;
    if (!buffer?.length) throw new Error(`取表情 ${entry.id} 的图片失败`);
    const mimeType = fetched?.mimeType || state.rt.mimeOf(buffer, entry.url) || 'image/png';
    return {
      ok: true,
      text: `表情 ${entry.id}${entry.desc ? `（备注：${entry.desc}）` : ''} 的图片内容：`,
      data: { sticker: entry, image: { mimeType, data: Buffer.from(buffer).toString('base64') } },
    };
  }

  /** 收藏：从会话里刚看到的那条消息取图，写进 QQ 收藏夹，再顺手记说明。 */
  async function actCollect(args = {}, key = '') {
    if (!key) throw new Error('收藏表情需要会话 key');
    state.rt.assertSession?.(key);
    const policy = collectPolicyOf(state.rt.behaviorOf?.(key)?.platform);
    if (!policy.enabled) throw new Error('这个账号的收藏表情功能被关掉了');
    const messages = state.rt.recentMessages?.(key) ?? [];
    const wanted = text(args.messageId);
    let message = null;
    if (wanted) {
      message = messages.find((m) => String(m.seq) === wanted || String(m.messageId) === wanted) ?? null;
      if (!message) throw new Error(`没找到消息 ${wanted}，先用 inbox_snapshot 看看`);
    } else {
      message = [...messages].reverse().find((m) => m && !m.isSelf && (m.media ?? []).length) ?? null;
      if (!message) throw new Error('最近没有别人发的图片/表情可收藏');
    }
    if (message.isSelf) throw new Error('不能收藏自己发的消息');
    const media = (message.media ?? [])[0];
    if (!media) throw new Error('这条消息里没有图片/表情');
    const fetched = await state.rt.fetchMedia(media, { maxBytes: policy.maxBytes });
    const buffer = fetched?.buffer ?? fetched;
    if (!buffer?.length) throw new Error('取图失败，收藏没做成');
    const mimeType = fetched?.mimeType || state.rt.mimeOf(buffer) || 'image/png';
    const md5 = crypto.createHash('md5').update(buffer).digest('hex').toUpperCase();
    const existing = state.entries.find((entry) => entry.md5 === md5);
    if (existing) {
      return {
        ok: true,
        text: `这张已经收藏过了（id=${existing.id}${existing.desc ? `，备注：${existing.desc}` : ''}），现在共 ${state.entries.length} 张`,
        data: { emojiId: existing.id, duplicate: true, entry: existing, remainingHour: remainingHourOf(key, policy) },
      };
    }
    // 限频按会话算：先占额度再调平台，失败要还回去，否则一次网络抖动就吃掉一次配额。
    const chargedAt = now();
    const times = recentCollectTimes(key);
    if (policy.perHour > 0 && times.length >= policy.perHour) {
      const error = new Error(`收藏表情太频繁了，一小时最多 ${policy.perHour} 张`);
      error.status = 429;
      throw error;
    }
    times.push(chargedAt);
    loadCollectTimes()[key] = times;
    saveCollectTimes();
    const remark = REMARK.sanitize(args.remark);
    let saved;
    try {
      saved = await state.rt.callPrimitive('sticker.save', { bytes: buffer, mimeType, remark });
    } catch (error) {
      // 平台没存成，把刚占的额度还回去。
      const current = loadCollectTimes()[key];
      if (Array.isArray(current)) {
        const idx = current.indexOf(chargedAt);
        if (idx >= 0) current.splice(idx, 1);
        saveCollectTimes();
      }
      throw error;
    }
    const emojiId = String(saved?.id ?? '');
    if (!emojiId) throw new Error('sticker.save 未返回表情 id');
    // 强制刷新本地库，让刚收藏的表情立即可用。
    const synced = await sync(true);
    let entry = findSticker(synced?.entries ?? state.entries, emojiId) || null;
    const note = text(args.note);
    const tags = Array.isArray(args.tags) ? args.tags.map(String) : [];
    if (entry && (note || tags.length)) {
      const noted = applyStickerNote(state.entries, emojiId, { note, tags });
      if (noted.entry) {
        state.entries = noted.entries;
        save();
        entry = noted.entry;
      }
    }
    const appliedRemark = String(saved?.remark ?? '');
    const remarkInfo = remark
      ? {
          requested: remark,
          applied: appliedRemark,
          ...(appliedRemark === remark ? {} : { error: String(saved?.remarkError ?? '平台没有接受这段备注') }),
        }
      : null;
    return {
      ok: true,
      text: `已收进收藏（id=${emojiId}）${remarkInfo ? (remarkInfo.error ? `，备注没写进去（${remarkInfo.error}）` : `，备注：${appliedRemark}`) : ''}${note ? `，说明：${note}` : ''}，现在共 ${state.entries.length} 张`,
      data: { emojiId, duplicate: false, entry, remark: remarkInfo, remainingHour: remainingHourOf(key, policy) },
    };
  }

  // 收藏限频是账号资产：按会话记在本地文件里，重启后照样算数。
  const collectTimesFile = () => fileOf('sticker-collect.json');
  let collectTimes = null;
  function loadCollectTimes() {
    if (collectTimes) return collectTimes;
    collectTimes = {};
    try {
      const raw = JSON.parse(fs.readFileSync(collectTimesFile(), 'utf8'));
      if (raw && typeof raw === 'object') collectTimes = raw;
    } catch {}
    return collectTimes;
  }
  function saveCollectTimes() {
    try {
      const target = collectTimesFile();
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmp = `${target}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(collectTimes ?? {}));
      fs.renameSync(tmp, target);
    } catch (error) {
      state.rt?.log?.(`收藏限频记录写不进去：${error?.message ?? error}`);
    }
  }
  function recentCollectTimes(key) {
    const times = loadCollectTimes()[key];
    return Array.isArray(times) ? times.filter((at) => now() - at < 60 * 60 * 1000) : [];
  }

  /** 这一小时还能收几张（-1 表示不限）：回执里给控制台看，不参与判断。 */
  function remainingHourOf(key, policy) {
    if (!(policy.perHour > 0)) return -1;
    return Math.max(0, policy.perHour - recentCollectTimes(key).length);
  }

  /** 记说明：本地认知，不动账号备注。 */
  function actNote(args = {}) {
    const id = text(args.stickerId);
    if (!id) throw new Error('stickerId 不能为空');
    const patch = {};
    if (args.note !== undefined && args.note !== null) patch.note = String(args.note);
    if (args.tags !== undefined && args.tags !== null) {
      patch.tags = Array.isArray(args.tags) ? args.tags.map(String) : String(args.tags).split(/[,，\s]+/u);
    }
    if (args.usage !== undefined && args.usage !== null) patch.usage = String(args.usage);
    const updated = applyStickerNote(state.entries, id, patch);
    if (!updated.entry) throw new Error(`找不到表情 ${id}`);
    state.entries = updated.entries;
    save();
    return {
      ok: true,
      text: `已记下表情 ${updated.entry.id} 的说明${updated.entry.localNote ? `：${updated.entry.localNote}` : ''}`,
      data: { entry: updated.entry },
    };
  }

  /** 改备注：写 QQ 账号侧字段，再回读本地镜像确认平台真的接受了。 */
  async function actSetRemark(args = {}) {
    const entry = await requireEntry(args.stickerId);
    const remark = REMARK.sanitize(args.remark);
    await state.rt.callPrimitive('sticker.save', { stickerId: entry.id, remark });
    const synced = await sync(true);
    const fresh = findSticker(synced?.entries ?? state.entries, entry.id) || null;
    const applied = String(fresh?.desc ?? '');
    const accepted = applied === remark;
    const remarkInfo = { requested: remark, applied, ...(accepted ? {} : { error: '平台没有接受这段备注' }) };
    return {
      ok: true,
      text: accepted
        ? `已把表情 ${entry.id} 的备注改成：${remark || '（清空）'}`
        : `已请求改备注，但平台没有接受（期望「${remark}」，实际「${applied || '空'}」）`,
      data: { sticker: fresh ?? { ...entry, desc: remark }, remark: remarkInfo },
    };
  }

  /**
   * 发一张表情：解析 → 取字节 → 交给出站队列。
   *
   * 未命中不猜：把候选一起回给模型，让它在同一轮里改口。
   * 表情段发不出去时退回普通图片 —— 部分网关版本不认 `sub_type`，至少把图送到。
   */
  async function actSend(args = {}, key = '') {
    const target = text(key);
    if (!target) throw new Error('send_sticker 需要会话');
    if (!enabledFor(target)) throw new Error('这个会话没有开表情包');
    state.rt.assertSession?.(target);
    try { await sync(true); } catch (error) { log(`表情发送前同步失败：${error?.message ?? error}`); }
    const ref = text(args.ref ?? args.intent ?? args.stickerId);
    const entry = resolve(ref);
    if (!entry) {
      const near = rankStickerIntents(state.entries, normalizeIntent(ref), { limit: 3 }).map(stickerLabel).filter(Boolean);
      record({ key: target, ref, result: 'miss' });
      const line = near.length
        ? `表情库里没有和「${ref}」匹配的图；换一个说法，或从这些里挑：${near.join('、')}。`
        : `表情库里没有和「${ref}」匹配的图；换个更具体的说法。`;
      return { ok: false, miss: true, text: line, data: { near } };
    }
    const policy = collectPolicyOf(state.rt.behaviorOf?.(target)?.platform);
    const fetched = await state.rt.fetchImage(entry.url, { maxBytes: policy.maxBytes });
    const buffer = fetched?.buffer ?? fetched;
    if (!buffer?.length) throw new Error('表情图取不回来（网关没有返回字节）');
    const label = stickerLabel(entry) || entry.id;
    const file = `base64://${Buffer.from(buffer).toString('base64')}`;
    const summary = entry.desc || entry.localNote || '';
    let handle = '';
    try {
      handle = await state.rt.deliver(target, [{ type: 'sticker', data: { file, ...(summary ? { summary } : {}) } }], { timeoutMs: 15000 });
      record({ key: target, ref, result: 'sent', entryId: entry.id });
      markUsed(entry.id, ref);
      return { ok: true, text: `已发送表情「${label}」。`, data: { entry: label, handle } };
    } catch (error) {
      log(`[sticker] 表情段发送失败，退回图片：${error?.message ?? error}`);
      handle = await state.rt.deliver(target, [{ type: 'image', data: { file } }], { timeoutMs: 15000 });
      record({ key: target, ref, result: 'sent-image', entryId: entry.id });
      markUsed(entry.id, ref);
      return { ok: true, text: `已发送表情「${label}」（网关不支持表情子类型，按图片发出）。`, data: { entry: label, handle } };
    }
  }

  async function act(op, args = {}, ctx = {}) {
    const name = text(op);
    if (!platformEnabled()) throw new Error('表情包体系已关闭');
    if (!name) throw new Error('op 不能为空');
    const key = text(ctx?.key);
    switch (name) {
      case 'list_stickers': {
        // refresh 是模型能连点两下的开关：十秒内重复要求也只打一次网关。
        if (args.refresh === true && now() - lastForcedSyncAt >= FORCED_SYNC_MIN_MS) {
          lastForcedSyncAt = now();
          await sync(true);
        } else {
          await sync(false);
        }
        return actList(args);
      }
      case 'get_sticker_image': return actImage(args);
      case 'collect_sticker': return actCollect(args, key);
      case 'sticker_note': return actNote(args);
      case 'set_sticker_remark': return actSetRemark({ ...args, key });
      case 'send_sticker': return actSend(args, key);
      default: throw new Error(`不支持的表情动作：${name}`);
    }
  }

  // ── 提示词 ────────────────────────────────────────────────────────────────

  /** 本轮的参考名单：同一轮内复用，过了 N 轮才重抽（避免每轮提示词都在抖）。 */
  function sampleText(key) {
    const behavior = state.rt.behaviorOf?.(key) ?? {};
    const limit = clamp(behavior?.sticker?.samplePerTurn, 0, 30, 8);
    const everyWakes = clamp(behavior?.sticker?.sampleEveryWakes, 1, 30, 4);
    if (!limit || !state.entries.length) return '';
    const session = state.rt.stateOf?.(key);
    const wake = Number(session?.stickerWakes) || 0;
    const total = state.entries.length;
    const cached = session?.stickerSample;
    if (cached && cached.wake === wake && cached.limit === limit && cached.total === total) return cached.values.join('、');
    const wakes = wake;
    const stale = !cached || wakes - (cached.wake ?? 0) >= everyWakes || cached.limit !== limit || cached.total !== total;
    if (!stale) return cached.values.join('、');
    const values = pickStickerSamples(state.entries, { limit, rng: random }).map(stickerLabel).filter(Boolean);
    if (session) session.stickerSample = { wake, limit, total, values };
    return values.join('、');
  }

  /** 发送动作的名字：提示词里一律现算，不写死工具名。 */
  function sendOpName() {
    const opName = state.rt.actionNames?.()?.opName;
    return typeof opName === 'function' ? String(opName('sticker', 'send_sticker')).trim() : '';
  }

  /** 发送提醒：按概率决定这一轮提不提，命中才渲染；概率值本身进提示词，配置多少就写多少。 */
  function sendNudge(key) {
    const behavior = state.rt.behaviorOf?.(key) ?? {};
    const chance = clamp01(behavior?.sticker?.nudgeChance, 0.2);
    const op = sendOpName();
    if (chance <= 0 || !op) return null;
    const session = state.rt.stateOf?.(key);
    const cached = session?.stickerNudge;
    if (cached && cached.chance === chance) return cached.hit ? { op, chance } : null;
    const hit = chance >= 1 || random() < chance;
    if (session) session.stickerNudge = { chance, hit };
    return hit ? { op, chance } : null;
  }

  /** 收藏动作的名字：与发送一样现算，不写死工具名。 */
  function collectOpName() {
    const opName = state.rt.actionNames?.()?.opName;
    return typeof opName === 'function' ? String(opName('sticker', 'collect_sticker')).trim() : '';
  }

  /**
   * 本轮可收的那张：最近一条别人发的表情，且库里还没有。
   * 同一条只提一次——提过就记在会话状态里，不追着念。
   */
  function collectCandidate(key) {
    const messages = state.rt.recentMessages?.(key) ?? [];
    const latest = [...messages].reverse().find((message) => {
      const media = message?.media?.[0];
      return message && !message.isSelf && media && media.kind === 'sticker';
    });
    if (!latest) return null;
    const messageId = text(latest.messageId ?? latest.seq);
    if (!messageId) return null;
    const session = state.rt.stateOf?.(key);
    if (text(session?.stickerCollectAsked) === messageId) return null;
    const media = latest.media[0];
    const ref = media.ref ?? media;
    const emojiId = text(ref.emojiId ?? ref.stickerId);
    const url = text(ref.url);
    const known = state.entries.some((entry) => (emojiId && entry.id === emojiId) || (url && entry.url === url));
    return known ? null : { messageId };
  }

  /** 收藏提醒：只在「有人刚发了表情、库里还没有」时出现，概率可配；命中才渲染。 */
  function collectNudge(key) {
    const behavior = state.rt.behaviorOf?.(key) ?? {};
    if (!collectPolicyOf(behavior?.platform).enabled) return null;
    const chance = clamp01(behavior?.sticker?.collectNudgeChance, 0.3);
    const op = collectOpName();
    if (chance <= 0 || !op) return null;
    const candidate = collectCandidate(key);
    if (!candidate) return null;
    const session = state.rt.stateOf?.(key);
    const cached = session?.stickerCollectNudge;
    const hit = cached && cached.chance === chance && cached.messageId === candidate.messageId
      ? cached.hit
      : chance >= 1 || random() < chance;
    if (session) session.stickerCollectNudge = { chance, messageId: candidate.messageId, hit };
    if (!hit) return null;
    if (session) session.stickerCollectAsked = candidate.messageId;
    return { op, chance, messageId: candidate.messageId };
  }

  /** 稳定块：常驻协议 + 参考名单 + 收藏提示。 */
  function stableText(key) {
    if (!enabledFor(key) || !capabilityOk() || !state.entries.length) return '';
    let collect = '';
    let send = sendOpName();
    const opName = state.rt.actionNames?.()?.opName;
    if (typeof opName === 'function') {
      collect = `用 ${opName('sticker', 'collect_sticker')} 收进收藏（note 写"什么意思"给自己看、remark 写界面短名取前 10 个汉字/字母/数字、tags 给几个说法），messageId 可省。`;
    }
    return state.rt.promptTexts?.render?.('sticker', {
      'sticker.total': state.entries.length,
      'sticker.sample': sampleText(key),
      'sticker.send': send,
      'sticker.collect': collect,
    }) ?? '';
  }

  /** 活块：这一轮要不要提一句（抽样与概率都在这里）。发送与收藏各掷一次，谁中了提谁。 */
  function liveText(key) {
    if (!enabledFor(key) || !capabilityOk() || !state.entries.length) return '';
    const send = sendNudge(key);
    const collect = collectNudge(key);
    if (!send && !collect) return '';
    return state.rt.promptTexts?.render?.('sticker-live', {
      'sticker.send_on': Boolean(send),
      'sticker.send_op': send?.op ?? '',
      'sticker.send_chance': send ? String(send.chance) : '',
      'sticker.collect_on': Boolean(collect),
      'sticker.collect_op': collect?.op ?? '',
      'sticker.collect_chance': collect ? String(collect.chance) : '',
      'sticker.collect_message_id': collect?.messageId ?? '',
    }) ?? '';
  }

  // ── 补说明任务 ────────────────────────────────────────────────────────────
  // 会话、提示词、解析、落库、进度全在这里；核心只递 IO 原语（ctx.describeHost）。

  const describeJob = { running: false, startedAt: 0, total: 0, done: 0, last: null };

  /** 挑还没说明的表情：先同步一次，避免拿旧库做判断。 */
  const describePick = async (limit) => {
    await sync(false);
    return pickUndescribed(state.entries, limit);
  };

  /** 把补丁写进库：模型给的 tags 直接进本地标签，usage 也留着。 */
  const describeApply = (patches) => {
    let described = 0;
    let failed = 0;
    let flagged = 0;
    for (const patch of Array.isArray(patches) ? patches : []) {
      const updated = applyStickerNote(state.entries, patch.id, {
        note: patch.note,
        tags: patch.tags,
        usage: patch.usage,
        source: 'ai-describe',
      });
      if (!updated.entry) { failed += 1; continue; }
      state.entries = updated.entries;
      described += 1;
      if (patch.tone === 'fierce' || patch.tone === 'rude') flagged += 1;
    }
    if (described) save();
    return { described, failed, flagged };
  };

  const describeRemaining = () => state.entries.filter(isUndescribed).length;

  /** 什么情况下不能跑（返回原因；能跑返回 ''）：库的三条由行为判定，模型就绪由核心报。 */
  const describeBlocker = (ctx = null) => {
    if (!platformEnabled()) return '表情包体系已关闭';
    if (!state.writable) return '表情库处于只读降级状态，写不进去';
    const runtime = ctx?.describeRuntime?.() ?? state.rt?.describeRuntime?.() ?? null;
    if (runtime && runtime.ready === false) return `${runtime.label ?? '模型'} 还没就绪`;
    return '';
  };

  const describe = {
    // 契约里的五个部件：核心若自己排补说明任务，按这几步调；QQ 现在自己跑（run/status），
    // 但形状保留，免得核心与平台对补说明的理解各写一套。
    pick: ({ limit = DESCRIBE_MAX } = {}) => describePick(limit),
    prompt: ({ count } = {}) => buildDescribePrompt(count),
    parse: (output, entries) => parseDescribeOutput(output, entries),
    apply: (patches) => describeApply(patches),
    blocker: (ctx = null) => describeBlocker(ctx),
    remaining: () => describeRemaining(),
    summary: (info) => describeSummary(info),
    limits: { batch: DESCRIBE_BATCH, max: DESCRIBE_MAX },
    sessionFile: () => describeSessionFile(),
    /** 控制台要看的全部状态：进度、上次结果、能不能跑、模型是谁。 */
    status(ctx = null) {
      const runtime = ctx?.describeRuntime?.() ?? state.rt?.describeRuntime?.() ?? null;
      return {
        total: state.entries.length,
        undescribed: describeRemaining(),
        running: describeJob.running,
        progress: { done: describeJob.done, total: describeJob.total },
        last: describeJob.last,
        blocker: describeBlocker(ctx),
        model: runtime?.label ?? '',
        max: DESCRIBE_MAX,
      };
    },
    /** 跑一轮：逐批看图写说明，返回给人看的结论。 */
    async run(ctx = null, { limit = DESCRIBE_MAX } = {}) {
      if (describeJob.running) return { ok: false, text: '已经在补说明了，请等这一轮结束' };
      const blocker = describeBlocker(ctx);
      if (blocker) throw new Error(blocker);
      const host = state.rt?.describeHost ?? null;
      if (!host) throw new Error('表情包体系已关闭');
      const job = describeJob;
      Object.assign(job, { running: true, startedAt: Date.now(), done: 0, total: 0, last: null });
      let described = 0;
      let failed = 0;
      let flagged = 0;
      try {
        const todo = await describePick(limit);
        job.total = todo.length;
        const batchSize = Math.max(1, DESCRIBE_BATCH);
        for (let start = 0; start < todo.length; start += batchSize) {
          const batch = todo.slice(start, start + batchSize);
          const content = [];
          const usable = [];
          for (const entry of batch) {
            try {
              const image = await host.fetchImage(entry.url);
              usable.push(entry);
              content.push({ type: 'text', text: `图${usable.length}` });
              content.push({
                type: 'image',
                mediaType: image.mimeType,
                data: image.data,
                name: `sticker-${start + usable.length}.${image.mimeType.split('/')[1] || 'png'}`,
              });
            } catch (error) {
              failed += 1;
              state.rt?.log?.(`补表情说明：取图失败 ${entry.id}：${error?.message ?? error}`);
            }
          }
          if (!usable.length) { job.done += batch.length; continue; }
          content.unshift({ type: 'text', text: buildDescribePrompt(usable.length) });
          const output = await host.sendPrompt(content);
          const { patches, missing } = parseDescribeOutput(output, usable);
          const applied = describeApply(patches);
          described += applied.described ?? 0;
          flagged += applied.flagged ?? 0;
          failed += (applied.failed ?? 0) + missing.length;
          job.done += batch.length;
        }
        const remaining = describeRemaining();
        const message = describeSummary({ described, failed, remaining, flagged });
        job.last = { ok: true, described, failed, flagged, remaining, at: Date.now(), text: message };
        host.activity?.(`[sticker] 一键补说明：${message}`);
        return { ok: true, text: message };
      } catch (error) {
        const message = `中途出错：${error?.message ?? error}（已补好的 ${described} 张已保存）`;
        if (/会话|session|not found|404/i.test(String(error?.message ?? error))) host.invalidateSession?.();
        job.last = { ok: false, described, failed, flagged, remaining: describeRemaining(), at: Date.now(), text: message };
        state.rt?.log?.(`补表情说明失败：${error?.message ?? error}`);
        return { ok: false, text: message };
      } finally {
        job.running = false;
      }
    },
  };

  // ── 控制台路由（只保留补说明：读进度 / 跑一轮；鉴权在外层） ──────────────

  async function routeDescribe({ req, send }) {
    if (req?.method === 'POST') {
      // 启动型接口只回「开没开起来」：补说明要跑几十秒，等它跑完再回会让调用方一直挂着。
      // 进度与结果都从 GET 的 status() 里取。
      if (describeJob.running) {
        send({ ok: false, started: false, text: '已经在补说明了，请等这一轮结束' }, 409);
        return;
      }
      const blocker = describeBlocker(null);
      if (blocker) {
        send({ ok: false, started: false, error: blocker }, 409);
        return;
      }
      void describe.run(null, { limit: DESCRIBE_MAX }).catch((error) => state.rt?.log?.('[sticker] 补说明失败:', error?.message ?? error));
      send({ ok: true, started: true });
      return;
    }
    send({ ok: true, ...describe.status() });
  }

  /** 行为对象：动词 + 声明；额外带几个探针给核心排程用。 */
  const behavior = {
    id: 'sticker',
    platformId: 'qq',
    bindRuntime,
    available: () => state.entries.length,
    enabledFor,
    platformEnabled,
    writable: () => state.writable,
    formatList: (query = '', count = 48) => formatStickerList(state.entries, query, count),
    find: (stickerId) => findSticker(state.entries, stickerId),
    collectPolicy: (key) => collectPolicyOf(state.rt?.behaviorOf?.(key)?.platform),
    sync,
    listForModel,
    resolve,
    act,
    describe,
    markUsed,
    record,
    turn,
    entries: () => state.entries,
    describeJob,
    files: { library: libraryFile, ledger: ledgerFile, describeSession: describeSessionFile },
    declarations: {
      actOps: [
        { op: 'list_stickers', summary: '看收藏的表情', requires: ['listStickers'] },
        { op: 'get_sticker_image', summary: '看某个表情的图', requires: ['getStickerImage'] },
        { op: 'collect_sticker', summary: '把刚看到的表情收进收藏（可带 note/tags/remark，messageId 可省）', requires: ['collectSticker'] },
        { op: 'sticker_note', summary: '记下表情含义', requires: ['stickerNote'] },
        { op: 'set_sticker_remark', summary: '设置表情备注', requires: ['setStickerRemark'] },
        { op: 'send_sticker', summary: '发一张收藏的表情（ref 写 id 或一句想说意思）', requires: ['sendSticker'] },
      ],
      // 块放在哪个标签、什么顺序由核心的 core-stickers / core-sticker-nudge 决定：
      // 这里只声明「哪段文本」以及它是稳定部分还是每轮会变的部分。
      promptBlocks: [
        { id: 'sticker', role: 'stable', render: ({ key }) => stableText(key) },
        // 收/发表情的概率提醒是「这一轮」的情境，核心把它放进 <situation>。
        { id: 'sticker-live', role: 'live', render: ({ key }) => liveText(key) },
      ],
      // 控制台接口：只保留补说明（读进度 / 起一轮），鉴权在核心。
      httpRoutes: [
        { method: 'GET', path: '/api/platforms/qq/stickers/describe', handler: routeDescribe },
        { method: 'POST', path: '/api/platforms/qq/stickers/describe', handler: routeDescribe },
      ],
    },
  };
  return behavior;
}

/** 单例：模块加载时由适配器注册进核心，桥接只认这一个实例。 */
export const qqStickerBehavior = createQqStickerBehavior();

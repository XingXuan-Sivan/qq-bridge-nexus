// 人物插件状态：只经由 ctx.state 读写插件自己的目录，不碰核心文件。
// P1 只提供可用的读/写原语；从 state/social/people.json 的迁移在 P2 由核心一次性完成。
import { cleanDisplayName } from './people-util.mjs';

const EMPTY = () => ({ version: 2, people: {}, conversations: {}, legacyReview: [], migrations: {}, noteSeq: 0 });

const GROUP_RE = /^group:([1-9]\d{0,11})$/;
const PRIVATE_RE = /^private:([1-9]\d{0,11})$/;

function conversationOfScope(scope) {
  const text = String(scope ?? '');
  const group = GROUP_RE.exec(text);
  if (group) return { type: 'group', id: group[1] };
  const direct = PRIVATE_RE.exec(text);
  if (direct) return { type: 'direct', id: direct[1] };
  return null;
}

function normalizeData(raw) {
  if (!raw || typeof raw !== 'object') return EMPTY();
  if (Number(raw.version) !== 2 || typeof raw.people !== 'object' || !raw.people) {
    throw new Error(`人物状态 version=${raw.version ?? 'missing'}，只支持 2`);
  }
  return {
    version: 2,
    people: raw.people,
    conversations: raw.conversations && typeof raw.conversations === 'object' ? raw.conversations : {},
    legacyReview: Array.isArray(raw.legacyReview) ? raw.legacyReview : [],
    migrations: raw.migrations && typeof raw.migrations === 'object' ? raw.migrations : {},
    noteSeq: Number(raw.noteSeq) || 0,
  };
}

/**
 * 核心 v2 人物库 → 插件 v2 人物库。
 * 只搬字段，不改语义：qq 仍是主键，notes 仍按 scope 存；scope 同时落一份
 * conversationId，方便 P3 页面按会话筛选。
 */
export function migrateLegacyPeople(raw) {
  if (!raw || typeof raw !== 'object' || Number(raw.version) !== 2 || !raw.people) {
    throw new Error('旧人物库不是 version=2 结构');
  }
  const people = {};
  for (const [qq, person] of Object.entries(raw.people)) {
    if (!person || typeof person !== 'object') continue;
    const notes = (Array.isArray(person.notes) ? person.notes : []).map((note) => ({
      ...note,
      conversationId: note.conversationId ?? conversationOfScope(note.scope),
    }));
    people[qq] = {
      ...person,
      qq,
      displayName: person.displayName ?? person.nickname ?? '',
      alias: person.alias ?? person.aliases?.[0] ?? '',
      preferredName: person.preferredName?.value ?? person.preferredName ?? '',
      level: person.level ?? person.acquaintance ?? 'observed',
      notes,
    };
  }
  return {
    version: 2,
    people,
    conversations: raw.conversations ?? {},
    legacyReview: raw.legacyReview ?? [],
    migrations: raw.migrations ?? {},
    noteSeq: Number(raw.noteSeq) || 0,
  };
}

export function createPeopleStore(ctx) {
  let data;
  try {
    data = normalizeData(ctx.state.read('people'));
  } catch (error) {
    ctx.log(`人物状态读取失败，按空库启动：${error.message}`);
    data = EMPTY();
  }
  let dirty = false;
  const log = (message) => ctx.log?.(message);

  function save() {
    if (!dirty) return;
    ctx.state.write('people', data);
    dirty = false;
  }

  function ensure(id) {
    const qq = String(id ?? '').trim();
    if (!/^[1-9]\d{0,11}$/.test(qq)) return null;
    if (!data.people[qq]) {
      data.people[qq] = {
        qq,
        displayName: '',
        alias: '',
        preferredName: '',
        level: 'observed',
        firstSeenAt: null,
        lastSeenAt: null,
        notes: [],
      };
      dirty = true;
    }
    return data.people[qq];
  }

  return {
    // P2：核心在切换时把旧库原文交给插件，插件只做一次结构搬迁。
    migrateFromCore(raw) {
      if (!raw) return { migrated: false, reason: 'no-legacy' };
      data = normalizeData(migrateLegacyPeople(raw));
      dirty = true;
      save();
      return { migrated: true, ...this.stats() };
    },
    stats() {
      const people = Object.values(data.people);
      const conversations = new Set();
      for (const person of people) {
        for (const key of Object.keys(person.conversations ?? {})) conversations.add(key);
      }
      return {
        people: people.length,
        conversations: conversations.size,
        notes: people.reduce((sum, person) => sum + (person.notes?.length ?? 0), 0),
      };
    },
    list(query = '') {
      const needle = String(query ?? '').trim().toLowerCase();
      return Object.values(data.people)
        .filter((person) => {
          if (!needle) return true;
          return [person.qq, person.displayName, person.alias, person.preferredName]
            .some((value) => String(value ?? '').toLowerCase().includes(needle));
        })
        .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0))
        .slice(0, 200);
    },
    getPerson(id) {
      return data.people[String(id ?? '').trim()] ?? null;
    },
    presenceOf(id, groupId) {
      const person = data.people[String(id ?? '').trim()];
      const target = String(groupId ?? '').trim();
      if (!person || !target) return null;
      for (const [sessionKey, conversation] of Object.entries(person.conversations ?? {})) {
        if (sessionKey === `qq:group:${target}` || sessionKey.endsWith(`:group:${target}`)) {
          return { status: conversation.status ?? 'unknown', lastSeenAt: conversation.lastSeenAt ?? null };
        }
      }
      return null;
    },
    updatePerson(id, patch = {}) {
      const person = ensure(id);
      if (!person) return null;
      if (patch.displayName !== undefined) person.displayName = cleanDisplayName(patch.displayName);
      if (patch.alias !== undefined) person.alias = cleanDisplayName(patch.alias);
      if (patch.preferredName !== undefined) person.preferredName = cleanDisplayName(patch.preferredName);
      if (patch.preferred !== undefined) person.preferredName = cleanDisplayName(patch.preferred);
      if (Array.isArray(patch.aliases)) {
        person.aliases = [...new Set([...(person.aliases ?? []), ...patch.aliases.map((item) => cleanDisplayName(item)).filter(Boolean)])];
        person.alias = person.aliases[0] ?? person.alias;
      }
      if (patch.preferences && typeof patch.preferences === 'object') {
        person.preferences = { ...(person.preferences ?? {}), ...patch.preferences };
      }
      if (['listed', 'observed', 'talked', 'familiar'].includes(patch.level)) person.level = patch.level;
      dirty = true;
      save();
      return person;
    },
    recordMemberEvent(event = {}) {
      const id = String(event.member?.id ?? '').trim();
      const sessionKey = String(event.sessionKey ?? '').trim();
      if (!id || !sessionKey) return null;
      // 分类必须在建档之前算：ensure 之后就看不出「以前没见过」了。
      const existed = Boolean(data.people[id]);
      const elsewhere = existed && Object.entries(data.people[id].conversations ?? {})
        .some(([key, item]) => key !== sessionKey && item?.status === 'member');
      const person = ensure(id);
      if (!person) return null;
      const at = Number.isFinite(Number(event.at)) ? Number(event.at) : Date.now();
      const card = cleanDisplayName(event.member?.card || event.member?.displayName || '');
      if (card) person.displayName = card;
      if (Number.isFinite(at)) person.lastSeenAt = at;
      person.conversations = person.conversations ?? {};
      const before = person.conversations[sessionKey] ?? null;
      // 入群分类：没见过 / 退过又回来 / 在别的会话里已经是成员。
      const category = !existed
        ? 'stranger'
        : before?.status === 'left'
          ? 'returning'
          : elsewhere
            ? 'knownElsewhere'
            : 'known';
      const conversation = before ?? { status: 'member', card: '', cardHistory: [], joinedAt: at };
      conversation.lastSeenAt = at;
      if (card && card !== conversation.card) {
        if (conversation.card) conversation.cardHistory = [...new Set([...(conversation.cardHistory ?? []), conversation.card])].slice(-5);
        conversation.card = card;
      }
      if (event.type === 'member.joined') {
        conversation.status = 'member';
        conversation.joinedAt = at;
        if (person.level === 'observed' && !person.firstSeenAt) person.level = 'listed';
        if (!person.firstSeenAt) person.firstSeenAt = at;
      } else if (event.type === 'member.left') {
        conversation.status = 'left';
        conversation.leftAt = at;
      }
      person.conversations[sessionKey] = conversation;
      dirty = true;
      save();
      return { person, conversation, isNew: !before || before.status !== 'member', category };
    },
    addNote(id, text, {
      visibility = 'public', scope = 'global', source = 'witnessed', certainty = 'impression',
      origin = 'ai', share = false, pinned = false, reportedBy = null,
    } = {}) {
      const person = ensure(id);
      if (!person) return null;
      const clean = String(text ?? '').trim().slice(0, 120);
      if (!clean) return null;
      const note = {
        id: `n${++data.noteSeq}`,
        text: clean,
        visibility,
        scope,
        shareStatus: scope === 'global' ? 'approved' : (share ? 'pending' : 'local'),
        source,
        certainty,
        origin,
        pinned: !!pinned,
        reportedBy: reportedBy ? String(reportedBy) : null,
        conversationId: conversationOfScope(scope),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      person.notes.push(note);
      dirty = true;
      save();
      return note;
    },
    deleteNote(id, noteId) {
      const person = data.people[String(id ?? '').trim()];
      if (!person) return false;
      const before = person.notes.length;
      person.notes = person.notes.filter((note) => note.id !== noteId);
      if (person.notes.length === before) return false;
      dirty = true;
      save();
      return true;
    },
    deletePerson(id) {
      const qq = String(id ?? '').trim();
      if (!data.people[qq]) return false;
      delete data.people[qq];
      dirty = true;
      save();
      return true;
    },
    findNote(noteId) {
      for (const person of Object.values(data.people)) {
        const note = (person.notes ?? []).find((item) => item.id === noteId);
        if (note) return { person, note };
      }
      return null;
    },
    reviewNote(noteId, approve) {
      const hit = this.findNote(noteId);
      if (!hit) return null;
      hit.note.shareStatus = approve ? 'approved' : 'rejected';
      dirty = true;
      save();
      return hit.note;
    },
    pendingNotes() {
      const out = [];
      for (const person of Object.values(data.people)) {
        for (const note of person.notes ?? []) {
          if (note.shareStatus === 'pending') out.push({ person, note });
        }
      }
      return out;
    },
    // 供事件观察调用：发送者用的是事件封套里的 author（id + name）。
    observeMessage({ sender, sessionKey } = {}) {
      const id = sender?.id;
      const person = ensure(id);
      if (!person) return;
      person.lastSeenAt = Date.now();
      if (sender?.name) person.displayName = cleanDisplayName(sender.name);
      const conversation = String(sessionKey ?? '');
      if (conversation) {
        person.conversations = person.conversations ?? {};
        person.conversations[conversation] = { lastSeenAt: person.lastSeenAt };
      }
      dirty = true;
      if (dirty) save();
    },
    // 保留策略：只清「只在名单里见过」、没有备注/称呼/偏好/会话名片的记录。
    pruneListed(days = 0, now = Date.now()) {
      const maxAge = Number(days) * 86400000;
      if (!(maxAge > 0)) return 0;
      let removed = 0;
      for (const [id, person] of Object.entries(data.people)) {
        if (person.level !== 'listed') continue;
        if (person.notes?.length || person.preferredName || person.alias || person.preferences) continue;
        const conversations = Object.values(person.conversations ?? {});
        if (conversations.some((conversation) => conversation?.card || conversation?.cardHistory?.length)) continue;
        const seenAt = Number(person.lastSeenAt ?? person.firstSeenAt ?? 0);
        if (!seenAt || now - seenAt < maxAge) continue;
        delete data.people[id];
        removed += 1;
      }
      if (removed) { dirty = true; save(); }
      return removed;
    },
    flush: save,
    get data() { return data; },
  };
}

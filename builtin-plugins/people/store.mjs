// 人物插件状态：只经由 ctx.state 读写插件自己的目录，不碰核心文件。
// P1 只提供可用的读/写原语；从 state/social/people.json 的迁移在 P2 由核心一次性完成。
import { cleanDisplayName } from './people-util.mjs';

const EMPTY = () => ({ version: 2, people: {}, conversations: {}, legacyReview: [] });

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
    // P1 不迁移：P2 由核心把 state/social/people.json 写进本插件目录后再启用。
    migrateFromCore() {
      log('people: P1 骨架不迁移旧库；P2 切换时由核心迁移');
      return { migrated: false, reason: 'P2' };
    },
    stats() {
      const people = Object.values(data.people);
      return {
        people: people.length,
        conversations: Object.keys(data.conversations).length,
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
    updatePerson(id, patch = {}) {
      const person = ensure(id);
      if (!person) return null;
      if (patch.displayName !== undefined) person.displayName = cleanDisplayName(patch.displayName);
      if (patch.alias !== undefined) person.alias = cleanDisplayName(patch.alias);
      if (patch.preferredName !== undefined) person.preferredName = cleanDisplayName(patch.preferredName);
      if (['listed', 'observed', 'talked', 'familiar'].includes(patch.level)) person.level = patch.level;
      dirty = true;
      save();
      return person;
    },
    addNote(id, text, { visibility = 'public', scope = 'global' } = {}) {
      const person = ensure(id);
      if (!person) return null;
      const note = {
        id: `n${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
        text: String(text ?? '').trim().slice(0, 120),
        visibility,
        scope,
        createdAt: Date.now(),
        shareStatus: visibility === 'private' ? 'private' : 'approved',
      };
      if (!note.text) return null;
      person.notes.push(note);
      person.notes = person.notes.slice(-30);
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
    // 供事件钩子调用；P1 只记录最近出现，不做对账/唤醒。
    observeMessage({ sender, sessionKey } = {}) {
      const id = sender?.id;
      const person = ensure(id);
      if (!person) return;
      person.lastSeenAt = Date.now();
      if (sender?.displayName) person.displayName = cleanDisplayName(sender.displayName);
      const conversation = String(sessionKey ?? '');
      if (conversation) {
        person.conversations = person.conversations ?? {};
        person.conversations[conversation] = { lastSeenAt: person.lastSeenAt };
      }
      dirty = true;
      if (dirty) save();
    },
    flush: save,
    get data() { return data; },
  };
}

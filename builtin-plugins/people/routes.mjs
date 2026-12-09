// 人物插件控制台接口：只做页面需要的读写，不复制命令/工具的错误文案。
const LEVELS = ['listed', 'observed', 'talked', 'familiar'];

function asBody(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function cleanText(value, max = 120) {
  return String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);
}

function personSummary(person) {
  return {
    id: person.qq,
    displayName: person.displayName || '',
    alias: person.alias || '',
    preferredName: person.preferredName || '',
    level: person.level || 'observed',
    firstSeenAt: person.firstSeenAt ?? null,
    lastSeenAt: person.lastSeenAt ?? null,
    notes: person.notes?.length ?? 0,
    conversations: Object.keys(person.conversations ?? {}).length,
  };
}

function noteView(note) {
  return {
    id: note.id,
    text: note.text,
    visibility: note.visibility,
    scope: note.scope,
    shareStatus: note.shareStatus,
    source: note.source,
    certainty: note.certainty,
    pinned: note.pinned === true,
    reportedBy: note.reportedBy ?? null,
    createdAt: note.createdAt ?? null,
  };
}

export function registerConsoleRoutes(ctx, store) {
  if (typeof ctx.console?.route !== 'function') return;
  ctx.console.route({
    method: 'GET',
    path: '/overview',
    handler: () => ({
      json: {
        ok: true,
        stats: store.stats(),
        pending: store.pendingNotes().length,
        pendingItems: store.pendingNotes().map(({ person, note }) => ({
          person: personSummary(person),
          note: noteView(note),
        })),
        levels: LEVELS,
        config: {
          inject: ctx.config?.inject ?? {},
          sharePolicy: ctx.config?.sharePolicy ?? 'identity',
          showPrivateNotes: ctx.config?.whois?.showPrivateNotes === true,
        },
      },
    }),
  });

  ctx.console.route({
    method: 'GET',
    path: '/people',
    handler: ({ query }) => {
      const q = cleanText(query?.q, 60);
      const level = LEVELS.includes(String(query?.level ?? '')) ? String(query.level) : '';
      const rows = store.list(q)
        .filter((person) => !level || person.level === level)
        .map(personSummary);
      return { json: { ok: true, people: rows } };
    },
  });

  ctx.console.route({
    method: 'GET',
    path: '/person',
    handler: ({ query }) => {
      const person = store.getPerson(query?.id);
      if (!person) return { status: 404, json: { ok: false, error: '没有这个人物' } };
      return {
        json: {
          ok: true,
          person: personSummary(person),
          preferred: person.preferredName || person.alias || person.displayName || person.qq,
          preferences: person.preferences ?? {},
          notes: (person.notes ?? []).slice().sort((a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0)).map(noteView),
          conversations: Object.entries(person.conversations ?? {})
            .map(([key, value]) => ({ key, ...value }))
            .sort((a, b) => (b.lastSeenAt ?? 0) - (a.lastSeenAt ?? 0)),
        },
      };
    },
  });

  ctx.console.route({
    method: 'PATCH',
    path: '/person',
    handler: ({ body: raw }) => {
      const body = asBody(raw);
      const id = cleanText(body.id, 20);
      const person = store.getPerson(id);
      if (!person) return { status: 404, json: { ok: false, error: '没有这个人物' } };
      const patch = {};
      for (const key of ['displayName', 'alias', 'preferredName']) {
        if (body[key] !== undefined) patch[key] = cleanText(body[key], 40);
      }
      if (body.level !== undefined) {
        if (!LEVELS.includes(body.level)) return { status: 400, json: { ok: false, error: '等级不合法' } };
        patch.level = body.level;
      }
      const updated = store.updatePerson(id, patch);
      return { json: { ok: true, person: personSummary(updated) } };
    },
  });

  ctx.console.route({
    method: 'DELETE',
    path: '/person',
    handler: ({ body: raw }) => {
      const id = cleanText(asBody(raw).id, 20);
      if (!store.deletePerson(id)) return { status: 404, json: { ok: false, error: '没有这个人物' } };
      return { json: { ok: true } };
    },
  });

  ctx.console.route({
    method: 'POST',
    path: '/note',
    handler: ({ body: raw }) => {
      const body = asBody(raw);
      const personId = cleanText(body.personId, 20);
      const text = cleanText(body.text, 120);
      if (!personId || !text) return { status: 400, json: { ok: false, error: '人物和内容都不能为空' } };
      const scope = String(body.scope ?? 'global');
      const note = store.addNote(personId, text, {
        visibility: body.visibility === 'shared' ? 'shared' : 'public',
        scope,
        source: ['witnessed', 'backread', 'hearsay', 'inferred'].includes(body.source) ? body.source : 'witnessed',
        certainty: body.certainty === 'explicit' ? 'explicit' : 'impression',
        origin: 'admin',
        share: body.share === true,
      });
      if (!note) return { status: 400, json: { ok: false, error: '备注没有写入' } };
      return { json: { ok: true, note: noteView(note) } };
    },
  });

  ctx.console.route({
    method: 'DELETE',
    path: '/note',
    handler: ({ body: raw }) => {
      const body = asBody(raw);
      const personId = cleanText(body.personId, 20);
      const noteId = cleanText(body.noteId, 20);
      if (!store.deleteNote(personId, noteId)) return { status: 404, json: { ok: false, error: '没有这条备注' } };
      return { json: { ok: true } };
    },
  });

  ctx.console.route({
    method: 'GET',
    path: '/pending',
    handler: () => ({
      json: {
        ok: true,
        pending: store.pendingNotes().map(({ person, note }) => ({
          person: personSummary(person),
          note: noteView(note),
        })),
      },
    }),
  });

  ctx.console.route({
    method: 'POST',
    path: '/note/review',
    handler: ({ body: raw }) => {
      const body = asBody(raw);
      const note = store.reviewNote(cleanText(body.noteId, 20), body.approve === true);
      if (!note) return { status: 404, json: { ok: false, error: '没有这条备注' } };
      return { json: { ok: true, note: noteView(note) } };
    },
  });
}

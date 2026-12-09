import assert from 'node:assert/strict';
import test from 'node:test';

import { createPeopleStore, migrateLegacyPeople } from '../builtin-plugins/people/store.mjs';

test('核心 v2 人物库能整体搬成插件 v2', () => {
  const legacy = {
    version: 2,
    noteSeq: 7,
    legacyReview: [{ id: 'r1' }],
    conversations: { '123456789': { label: '二群' } },
    people: {
      '10001': {
        qq: '10001',
        nickname: '旧昵称',
        aliases: ['老王'],
        preferredName: { value: '王哥', setBy: 'admin', at: 1 },
        acquaintance: 'talked',
        preferences: { teasing: true },
        conversations: { '123456789': { status: 'member', card: '群名片' } },
        notes: [
          { id: 'n3', text: '喜欢猫', scope: 'group:123456789', visibility: 'group:123456789', shareStatus: 'local', createdAt: 1, updatedAt: 2 },
          { id: 'n4', text: '在写小说', scope: 'global', visibility: 'public', shareStatus: 'approved', pinned: true },
        ],
      },
    },
  };

  const migrated = migrateLegacyPeople(legacy);
  const person = migrated.people['10001'];
  assert.equal(person.displayName, '旧昵称');
  assert.equal(person.alias, '老王');
  assert.equal(person.preferredName, '王哥');
  assert.equal(person.level, 'talked');
  assert.deepEqual(person.preferences, { teasing: true });
  assert.equal(person.notes[0].id, 'n3');
  assert.deepEqual(person.notes[0].conversationId, { type: 'group', id: '123456789' });
  assert.equal(person.notes[1].pinned, true);
  assert.deepEqual(person.conversations, legacy.people['10001'].conversations);
  assert.equal(migrated.noteSeq, 7);
  assert.deepEqual(migrated.legacyReview, [{ id: 'r1' }]);
});

test('迁移经 store 落盘后读回一致', () => {
  const written = [];
  const ctx = {
    id: 'people',
    state: {
      read: () => null,
      write: (name, value) => written.push([name, value]),
    },
    log: () => {},
  };
  const store = createPeopleStore(ctx);
  const result = store.migrateFromCore({
    version: 2,
    people: { '10001': { nickname: '小王', notes: [], conversations: {} } },
    conversations: {},
    legacyReview: [],
  });
  assert.equal(result.migrated, true);
  assert.equal(store.getPerson('10001').displayName, '小王');
  assert.equal(written[0][0], 'people');
  assert.equal(written[0][1].people['10001'].displayName, '小王');
});

test('非 v2 旧库拒绝迁移', () => {
  assert.throws(() => migrateLegacyPeople({ version: 1, people: {} }), /version=2/);
});

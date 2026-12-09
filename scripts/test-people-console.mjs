// 人物插件控制台路由：只测契约（路径、参数、字段），不碰真实插件状态。
import assert from 'node:assert/strict';
import test from 'node:test';
import { registerConsoleRoutes } from '../builtin-plugins/people/routes.mjs';

function fixture() {
  const person = {
    qq: '10001', displayName: '星野', alias: '小星', preferredName: '', level: 'talked',
    firstSeenAt: 1, lastSeenAt: 2,
    notes: [{ id: 'n1', text: '喜欢猫', visibility: 'public', scope: 'global', shareStatus: 'approved', createdAt: 3 }],
    conversations: { 'qq:group:123': { status: 'member', lastSeenAt: 2 } },
    preferences: {},
  };
  let deleted = false;
  const store = {
    stats: () => ({ people: 1, notes: 1, conversations: 1 }),
    pendingNotes: () => [],
    list: (q) => (q && !person.displayName.includes(q) ? [] : [person]),
    getPerson: (id) => (!deleted && id === person.qq ? person : null),
    updatePerson: (id, patch) => Object.assign(person, patch),
    deletePerson: (id) => {
      if (id !== person.qq) return false;
      deleted = true;
      return true;
    },
    addNote: (id, text, opts) => ({ id: 'n2', text, ...opts, createdAt: 4 }),
    deleteNote: (id, noteId) => noteId === 'n1',
    reviewNote: (id, approve) => (id === 'n1' ? { ...person.notes[0], shareStatus: approve ? 'approved' : 'rejected' } : null),
  };
  const routes = [];
  registerConsoleRoutes({ config: { inject: {}, sharePolicy: 'identity', whois: {} }, console: { route: (route) => routes.push(route) } }, store);
  return { routes, person };
}

const call = (routes, method, path, { query, body } = {}) => {
  const route = routes.find((item) => item.method === method && item.path === path);
  assert.ok(route, `${method} ${path} 没注册`);
  return route.handler({ query, body });
};

test('人物控制台：概览、列表与详情', () => {
  const { routes } = fixture();
  const overview = call(routes, 'GET', '/overview');
  assert.equal(overview.json.ok, true);
  assert.equal(overview.json.stats.people, 1);

  const list = call(routes, 'GET', '/people', { query: { q: '星' } });
  assert.equal(list.json.people.length, 1);
  assert.equal(list.json.people[0].id, '10001');

  const detail = call(routes, 'GET', '/person', { query: { id: '10001' } });
  assert.equal(detail.json.person.preferredName, '');
  assert.equal(detail.json.notes.length, 1);
  assert.equal(detail.json.conversations[0].key, 'qq:group:123');
});

test('人物控制台：改名、加备注与删除', () => {
  const { routes } = fixture();
  const updated = call(routes, 'PATCH', '/person', { body: { id: '10001', preferredName: '星野酱', level: 'familiar' } });
  assert.equal(updated.json.person.preferredName, '星野酱');
  assert.equal(updated.json.person.level, 'familiar');

  const note = call(routes, 'POST', '/note', { body: { personId: '10001', text: '会画猫', scope: 'global' } });
  assert.equal(note.json.ok, true);
  assert.equal(note.json.note.text, '会画猫');

  const removed = call(routes, 'DELETE', '/person', { body: { id: '10001' } });
  assert.equal(removed.json.ok, true);
  assert.equal(call(routes, 'GET', '/person', { query: { id: '10001' } }).status, 404);
});

test('人物控制台：非法等级与空备注被拒绝', () => {
  const { routes } = fixture();
  assert.equal(call(routes, 'PATCH', '/person', { body: { id: '10001', level: 'god' } }).status, 400);
  assert.equal(call(routes, 'POST', '/note', { body: { personId: '10001', text: '   ' } }).status, 400);
  assert.equal(call(routes, 'GET', '/person', { query: { id: '999' } }).status, 404);
});

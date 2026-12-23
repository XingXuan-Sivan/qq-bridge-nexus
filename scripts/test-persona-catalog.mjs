import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createRoleCatalog } from '../src/role-catalog.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nexus-cards-'));
const file = (name) => path.join(root, name + '.md');
let current = null;
const open = () => createRoleCatalog({
  index: path.join(root, 'refs.json'), save: fs.writeFileSync, file,
  names: () => fs.readdirSync(root).filter(n => n.endsWith('.md')).map(n => n.slice(0, -3)),
  validateName: n => n, validateContent: t => t.trim(),
  write: (name, content) => fs.writeFileSync(file(name), content),
  rename: (a,b) => fs.renameSync(file(a), file(b)), remove: n => fs.unlinkSync(file(n)),
  selected: () => current, assign: (_, n) => { current = n; }, inUse: n => n === current,
});
try {
  const roles = open();
  const a = roles.create('one', 'book');
  assert.throws(() => roles.create('one', 'new'));
  const b = roles.update(a.ref, 'revised', a.revision);
  assert.throws(() => roles.update(a.ref, 'stale', a.revision));
  const c = roles.rename(a.ref, 'two', b.revision);
  assert.equal(c.ref, a.ref);
  roles.assign('desk', c.ref);
  assert.equal(open().resolve('desk').revision, c.revision);
  assert.throws(() => roles.delete(c.ref, c.revision));
  roles.assign('desk', null);
  roles.delete(c.ref, c.revision);
  const d = roles.create('two', 'other');
  assert.notEqual(d.ref, c.ref);
  assert.equal(roles.read(c.ref), null);
  assert.equal(roles.read(d.ref).content, 'other');
  assert.ok(!fs.readFileSync(path.join(root,'refs.json'),'utf8').includes('other'));
  console.log('PASS local roles CRUD, concurrent edits, identity after rename and recreation');
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}

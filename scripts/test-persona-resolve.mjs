import assert from 'node:assert/strict';
import { createPersonaResolver } from '../src/persona-resolve.mjs';
import { createSessionPolicy } from '../src/session/policy.mjs';
const resolver = createPersonaResolver({
  roleSourceFor: (key) => key === 'off' ? 'off' : key === 'inherit' ? 'global' : 'key',
  roleNameFor: (key) => key, roleCardFor: (name) => name === 'missing' ? null : { text: name },
  globalRoleName: () => 'reader',
});
assert.equal(resolver.resolve('off').kind, 'off');
assert.equal(resolver.resolve('missing').kind, 'none');
assert.equal(resolver.resolve('inherit').name, 'reader');
assert.equal(resolver.resolve('written').text, 'written');
let role = 'one';
const policy = createSessionPolicy({ getMode: () => 'chat', modePreset: () => '', getRole: () => role });
const before = policy.policyOf('desktop');
role = 'two';
assert.notEqual(policy.policyOf('desktop'), before);
console.log('PASS persona selection and session separation');

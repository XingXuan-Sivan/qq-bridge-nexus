// 会话显式选择优先。关闭或选中卡缺失时绝不借用其他身份。
export function createPersonaResolver({ roleSourceFor, roleNameFor, roleCardFor, globalRoleName }) {
  function resolve(key) {
    const override = roleSourceFor(key);
    if (override === 'off') return { kind: 'off', source: 'session' };
    const source = override === 'key' ? 'session' : 'global';
    const name = source === 'session' ? roleNameFor(key) : globalRoleName();
    const card = name && roleCardFor(name);
    return card ? { kind: 'card', source, name, text: card.text, fingerprint: card.fingerprint, ...(card.role && { role:card.role }) }
      : { kind: 'none', source: 'none' };
  }
  return { resolve };
}

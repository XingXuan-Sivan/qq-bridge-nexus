import { cleanDisplayName } from './people-util.mjs';

const HEADING = '在场人物（以用户 id 认人：同名不同号是不同的人；只写本会话可见的信息）';

// 提示词节点：section 由注册时声明，这里只出正文；空列表返回空串，绝不生成空 <people>。
function noteVisible(note, sessionKey, sharePolicy) {
  const scope = String(note.scope ?? '');
  if (scope === 'global') return note.visibility === 'public' && note.shareStatus === 'approved';
  if (scope && scope === sessionKey) return true;
  if (scope.startsWith('private:')) return false;
  return sharePolicy === 'shared' && note.visibility === 'public' && note.shareStatus === 'approved';
}

function visibleNotes(person, sessionKey, sharePolicy) {
  return (person.notes ?? [])
    .filter((note) => noteVisible(note, sessionKey, sharePolicy))
    .sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, 3);
}

export function renderPeople(store, { participants = [], config = {}, sessionKey = '' } = {}) {
  if (config.inject?.enabled === false) return '';
  const maxPeople = Math.max(1, Number(config.inject?.maxPeople) || 8);
  const maxChars = Math.max(200, Number(config.inject?.maxChars) || 1500);
  const sharePolicy = config.sharePolicy ?? 'identity';
  const seen = new Set();
  const lines = [];
  let total = 0;
  for (const raw of participants) {
    const id = String(raw ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const person = store.getPerson(id);
    if (!person) continue;
    const name = cleanDisplayName(person.preferredName || person.alias || person.displayName || '', 30);
    if (!name) continue;
    const level = person.level && person.level !== 'observed' ? ` · ${person.level}` : '';
    const notes = visibleNotes(person, sessionKey, sharePolicy);
    const suffix = notes.length ? `：${notes.map((note) => note.text).join('；')}` : '';
    const line = `- ${name}（${id}）${level}${suffix}`;
    if (total + line.length > maxChars) break;
    lines.push(line);
    total += line.length;
    if (lines.length >= maxPeople) break;
  }
  if (!lines.length) return '';
  return `${HEADING}\n${lines.join('\n')}`;
}

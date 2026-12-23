import { cleanDisplayName } from './people-util.mjs';

const HEADING = '在场人物（以用户 id 认人：同名不同号是不同的人；只写本会话可见的信息）';
const LEVEL_TEXT = { listed: '只在名单里见过', observed: '看过 TA 说话', talked: '直接聊过', familiar: '熟悉' };
const PREF_TEXT = { teasing: '开玩笑', proactiveChat: '被主动搭话', poke: '拍一拍', recallPast: '提起旧事' };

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
    const level = LEVEL_TEXT[person.level] ?? LEVEL_TEXT.observed;
    const notes = visibleNotes(person, sessionKey, sharePolicy);
    const avoid = Object.entries(person.preferences ?? {})
      .filter(([, value]) => value === 'avoid')
      .map(([key]) => PREF_TEXT[key] ?? key);
    const bits = [`${name}（id ${id}）`];
    if (person.preferredName && person.preferredName !== name) bits.push(`称呼「${person.preferredName}」`);
    if (level) bits.push(level);
    if (avoid.length) bits.push(`不喜欢：${avoid.join('、')}`);
    const noteText = notes.map((note) => {
      const cross = note.scope && note.scope !== sessionKey && note.scope !== 'global' ? '〔跨会话〕' : '';
      const hearsay = note.source === 'hearsay' ? '〔转述〕' : '';
      return `${note.text}${cross}${hearsay}`;
    });
    const line = `- ${bits.join('；')}${noteText.length ? `｜记得：${noteText.join('；')}` : ''}`;
    if (total + line.length > maxChars) break;
    lines.push(line);
    total += line.length;
    if (lines.length >= maxPeople) break;
  }
  if (!lines.length) return '';
  return `${HEADING}\n${lines.join('\n')}`;
}

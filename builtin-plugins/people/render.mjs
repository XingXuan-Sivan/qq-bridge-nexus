import { cleanDisplayName } from './people-util.mjs';

const HEADING = '在场人物（以用户 id 认人：同名不同号是不同的人；只写本会话可见的信息）';

// 提示词节点：section 由注册时声明，这里只出正文；空列表返回空串，绝不生成空 <people>。
export function renderPeople(store, { participants = [], config = {} } = {}) {
  if (config.inject?.enabled === false) return '';
  const maxPeople = Math.max(1, Number(config.inject?.maxPeople) || 8);
  const maxChars = Math.max(200, Number(config.inject?.maxChars) || 1500);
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
    const line = `- ${name}（${id}）${level}`;
    if (total + line.length > maxChars) break;
    lines.push(line);
    total += line.length;
    if (lines.length >= maxPeople) break;
  }
  if (!lines.length) return '';
  return `${HEADING}\n${lines.join('\n')}`;
}

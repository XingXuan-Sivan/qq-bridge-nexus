import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';

// 系统授权只绑定管理员确认的文件修订。改名和宿主原子保存保留引用，离线替换产生新引用。
export function createRoleCatalog({ index, save, names, file, validateName, validateContent,
  write, rename, remove, selected, assign, inUse }) {
  let entries = fs.existsSync(index) ? JSON.parse(fs.readFileSync(index, 'utf8')) : [];
  const conflict = (message) => { throw Object.assign(new Error(message), { status: 409 }); };
  function signature(name) {
    const stat = fs.lstatSync(file(name), { bigint: true });
    if (!stat.isFile()) conflict('人格文件不可用');
    return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
  }
  function persist(next) {
    save(index, JSON.stringify(next, null, 2));
    entries = next;
  }
  function track(name, ref = randomUUID()) {
    const item = { name, ref, identity: signature(name) };
    persist([...entries.filter((e) => e.name !== name && e.ref !== ref), item]);
    return item;
  }
  function byName(name) {
    if (!name || name !== validateName(name) || !fs.existsSync(file(name))) return null;
    const identity = signature(name);
    return entries.find((e) => e.name === name && e.identity === identity) ?? track(name);
  }
  function read(ref) {
    const item = entries.find((e) => e.ref === ref);
    if (!item || byName(item.name)?.ref !== ref) return null;
    const content = fs.readFileSync(file(item.name), 'utf8').replace(/\r\n/g, '\n').trim();
    const revision = createHash('sha256').update(JSON.stringify([ref, item.name, content])).digest('hex');
    return { ref, name: item.name, content, revision };
  }
  function summary(card) {
    if (!card) return null;
    const { ref, name, revision } = card;
    return { ref, name, revision };
  }
  function checked(ref, revision) {
    const card = read(ref);
    if (!card || card.revision !== revision) conflict('人格卡已变化，请重新读取');
    return card;
  }
  function create(name, content) {
    if (validateName(name) !== name || fs.existsSync(file(name))) conflict('人格名已占用或无效');
    write(name, validateContent(content));
    return summary(read(track(name).ref));
  }
  function update(ref, content, revision) {
    const card = checked(ref, revision);
    const text = validateContent(content);
    if (card.content === text) return summary(card);
    write(card.name, text);
    track(card.name, ref);
    return summary(read(ref));
  }
  function resolve(key) {
    try {
      const name = selected(key);
      const card = name && read(byName(name)?.ref);
      return card?.content ? { ...summary(card), enabled: true } : null;
    } catch { return null; }
  }
  return {
    list: () => names().map((name) => summary(read(byName(name)?.ref))).filter(Boolean),
    read, create, update, resolve,
    readNamed(name) { return read(byName(name)?.ref); },
    approve({ ref, revision }) {
      checked(ref, revision);
      persist(entries.map(item => item.ref === ref ? { ...item, approved: revision } : item));
    },
    approved(card) {
      return Boolean(card?.revision && entries.some(item => item.ref === card.ref && item.approved === card.revision));
    },
    rename(ref, name, revision) {
      const card = checked(ref, revision);
      if (validateName(name) !== name) conflict('人格名无效');
      const result = rename(card.name, name);
      track(name, ref);
      return { ...summary(read(ref)), ...result };
    },
    delete(ref, revision) {
      const { name } = checked(ref, revision);
      if (inUse(name)) conflict('请先解除正在使用的人格分配');
      const result = remove(name);
      persist(entries.filter((e) => e.ref !== ref));
      return result;
    },
    assign(key, ref) {
      const item = ref === null ? null : read(ref);
      if (!key || (ref !== null && !item)) conflict('目标或人格无效');
      assign(key, item?.name ?? null);
    },
  };
}

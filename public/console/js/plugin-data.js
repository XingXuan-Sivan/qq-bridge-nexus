// 侧栏、清单、设置与市场共用本页会话的快照。写操作后旧请求不能覆盖新状态。
import { api } from './api.js';

const markets = new Map();
let listing = null;
let expires = 0;
let pending = null;

export function invalidatePlugins() {
  expires = 0;
  pending = null;
  markets.clear();
}

export async function pluginListing({ force = false } = {}) {
  if (pending) return pending;
  if (!force && Date.now() < expires) return listing;
  const request = api('/api/plugins').then(data => {
    if (pending !== request) return pluginListing();
    if (!Array.isArray(data?.plugins) || data.ok === false) throw new Error(data?.error || '插件清单不可用');
    const key = value => JSON.stringify([value?.market?.indexes, value?.plugins.map(p => [p.id, p.version, p.status])]);
    if (key(data) !== key(listing)) markets.clear();
    listing = data;
    expires = Date.now() + 20_000;
    return data;
  }).finally(() => {
    if (pending === request) pending = null;
  });
  pending = request;
  return request;
}

// 先交付已有快照，再等同一份刷新结果。wait 只跟进服务端已经启动的刷新，不做轮询。
export async function marketIndex(source, publish, { refresh = false } = {}) {
  if (!source) return;
  let slot = markets.get(source);
  if (!slot) {
    slot = { expires: 0, readers: new Set() };
    markets.set(source, slot);
  }
  if (slot.data) publish(slot.data);
  if (!refresh && Date.now() < slot.expires && !slot.pending) return slot.data;
  slot.readers.add(publish);
  if (slot.pending) return slot.pending;

  async function read(mode) {
    const query = new URLSearchParams({ source });
    if (mode) query.set(mode, '1');
    const data = await api(`/api/plugins/market?${query}`);
    if (markets.get(source) !== slot) return;
    if (data?.ok === false || !Array.isArray(data?.entries) || data.source !== source) {
      throw new Error(data?.error || '市场索引不可用');
    }
    slot.data = data;
    slot.expires = Date.now() + (data.recheckMs ?? 600_000);
    for (const reader of slot.readers) reader(data);
    return data;
  }

  slot.pending = read(refresh ? 'refresh' : '').then(data => data?.refreshing ? read('wait') : data)
    .finally(() => {
      slot.pending = null;
      slot.readers.clear();
    });
  return slot.pending;
}

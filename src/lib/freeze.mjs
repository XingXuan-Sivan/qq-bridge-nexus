/**
 * 深冻结：对象、数组、嵌套值。已冻结的分支直接返回，重复调用无额外开销。
 */
export function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) deepFreeze(child);
  return Object.freeze(value);
}

import { engineeringNumber } from './measurement.ts';

// Ordinary RTUs do not use duplicate JSON members. WTP's named and anonymous
// register banks use their existing protocol-aware decoder instead.
function hasDuplicateMembers(raw: string): boolean {
  const objects: Set<string>[] = [];
  for (const match of raw.matchAll(/"(?:\\.|[^"\\])*"(\s*:)?|[{}]/g)) {
    const [token, colon] = match;
    if (token === '{') objects.push(new Set());
    else if (token === '}') objects.pop();
    else if (colon) {
      const key = (JSON.parse(token.slice(0, -colon.length)) as string).trim().toUpperCase();
      const current = objects.at(-1);
      if (current?.has(key)) return true;
      current?.add(key);
    }
  }
  return false;
}

export function mergePacketFields(entries: [string, unknown][]): Record<string, number | string> {
  const fields: Record<string, number | string> = Object.create(null);
  const conflicts = new Set<string>();
  for (const [name, raw] of entries) {
    const key = name.trim().toUpperCase();
    if (!key || conflicts.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(fields, key) && !Object.is(engineeringNumber(fields[key]), engineeringNumber(raw))) {
      delete fields[key];
      conflicts.add(key);
    } else {
      fields[key] = typeof raw === 'string' || typeof raw === 'number' ? raw : NaN;
    }
  }
  return fields;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function registerEntries(items: unknown[], allowFlatObjects: boolean): Record<string, unknown>[] {
  return items.flatMap(item => {
    if (!isObject(item)) return [];
    const tag = item.name ?? item.tag ?? item.key;
    if (typeof tag !== 'string' || !tag.trim()) {
      return allowFlatObjects && tag === undefined ? [item] : [];
    }
    if (item.err !== undefined && String(item.err) !== '0') return [{ [tag]: NaN }];
    if (Object.prototype.hasOwnProperty.call(item, 'value')) return [{ [tag]: item.value }];
    if (Object.prototype.hasOwnProperty.call(item, 'val')) return [{ [tag]: item.val }];
    return [];
  });
}

export function parsePayload(payload: string): Record<string, unknown>[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return [];
  }
  if (hasDuplicateMembers(payload)) return [];
  if (Array.isArray(parsed)) return registerEntries(parsed, true);
  if (!isObject(parsed)) return [];
  if (isObject(parsed.equipment_data)) return [parsed.equipment_data];

  const rData = (isObject(parsed.params) ? parsed.params.r_data : undefined) ?? parsed.r_data;
  if (Array.isArray(rData)) return registerEntries(rData, false);

  const keys = Object.keys(parsed);
  const tagKey = keys.find(k => k.toUpperCase() === 'TAG');
  const valKey = keys.find(k => k.toUpperCase() === 'VALUE');
  if (tagKey && valKey && keys.length <= 3) {
    const tag = parsed[tagKey];
    const value = parsed[valKey];
    const raw = isObject(value) ? (value.err != null && String(value.err) !== '0' ? NaN : value.value) : value;
    return typeof tag === 'string' && tag.trim() ? [{ [tag]: raw }] : [];
  }
  return Object.entries(parsed).flatMap(([key, value]) => {
    if (key === 'params' || key === 'r_data' || !key.trim()) return [];
    if (!isObject(value)) return [{ [key]: value }];
    if (value.err !== undefined && String(value.err) !== '0') return [{ [key]: NaN }];
    return Object.prototype.hasOwnProperty.call(value, 'value') ? [{ [key]: value.value }] : [];
  });
}

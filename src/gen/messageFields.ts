// Fields taken from a log message at ingest (v1.2.6), as the Site's
// logs_receiving message_fields.go does: a JSON object's keys (nested keys
// joined with "_" down to three levels, deeper objects and arrays as compact
// JSON) or a plain-text message's key=value pairs. At most 64 fields of 1 KB.

const MAX_FIELDS = 64;
const MAX_VALUE_BYTES = 1024;
const MAX_JSON_DEPTH = 3;
const MAX_KV_SCAN_BYTES = 16 * 1024;

/** key=value after a separator, so a URL's ?a=b&c=d isn't split. */
const KV_PAIR =
  /(?:^|[\s,;([{|])([A-Za-z_][A-Za-z0-9_.-]{0,63})=("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;)\]}|]+)/g;

/** What a log already has as columns (a logstash-style line repeats them). */
const SKIPPED = new Set(['message', 'msg', 'level', 'timestamp', '_timestamp', '_version']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Cuts to at most n UTF-8 bytes without splitting a character. */
export function truncateUtf8(s: string, n: number): string {
  if (s.length <= n / 3) return s;
  const bytes = encoder.encode(s);
  if (bytes.length <= n) return s;
  let end = n;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return decoder.decode(bytes.subarray(0, end));
}

/** The one attribute naming rule (attrnames.Normalize). */
export function normalizeName(key: string): string {
  const name = key.replace(/^resource\./, '').replace(/[^a-zA-Z0-9_]/g, '_');
  return /^[0-9]/.test(name) ? `_${name}` : name;
}

/** JSON with object keys sorted, as Go encodes a decoded map. */
export function sortedJson(value: unknown, indent?: number): string {
  const sortKeys = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sortKeys);
    if (v && typeof v === 'object')
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, sortKeys((v as Record<string, unknown>)[k])]),
      );
    return v;
  };
  return JSON.stringify(sortKeys(value), null, indent);
}

function add(dest: Record<string, string>, key: string, value: string) {
  const name = normalizeName(key);
  if (!name || SKIPPED.has(name) || name in dest) return;
  dest[name] = truncateUtf8(value, MAX_VALUE_BYTES);
}

function flatten(
  dest: Record<string, string>,
  prefix: string,
  object: Record<string, unknown>,
  depth: number,
) {
  for (const key of Object.keys(object).sort()) {
    if (Object.keys(dest).length >= MAX_FIELDS) return;
    const name = prefix ? `${prefix}_${key}` : key;
    const value = object[key];
    if (value === null || value === undefined) continue;
    if (Array.isArray(value)) add(dest, name, sortedJson(value));
    else if (typeof value === 'object') {
      if (depth < MAX_JSON_DEPTH) flatten(dest, name, value as Record<string, unknown>, depth + 1);
      else add(dest, name, sortedJson(value));
    } else add(dest, name, String(value));
  }
}

/** A message that is one JSON value starting with { or [, decoded. */
export function decodeJsonMessage(message: string): { value: unknown } | undefined {
  const trimmed = message.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return undefined;
  try {
    return { value: JSON.parse(trimmed) as unknown };
  } catch {
    return undefined;
  }
}

export function jsonMessageFields(value: unknown): Record<string, string> {
  const fields: Record<string, string> = {};
  if (value && typeof value === 'object' && !Array.isArray(value))
    flatten(fields, '', value as Record<string, unknown>, 1);
  return fields;
}

function unquote(value: string): string {
  if (value.length < 2) return value;
  if (value[0] === '"') {
    try {
      return JSON.parse(value) as string;
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value[0] === "'") return value.slice(1, -1);
  return value;
}

export function kvMessageFields(message: string): Record<string, string> {
  const text = truncateUtf8(message, MAX_KV_SCAN_BYTES);
  const fields: Record<string, string> = {};
  for (const match of text.matchAll(KV_PAIR)) {
    if (Object.keys(fields).length >= MAX_FIELDS) break;
    add(fields, match[1], unquote(match[2]));
  }
  return fields;
}

/**
 * The keys a JSON message may carry its level in, in the order they're looked
 * for, case ignored (v1.3.0): logstash/logback, Serilog, Python, ECS's
 * log.level, flat or nested as {"log":{"level":...}}.
 */
const MESSAGE_LEVEL_KEYS = ['level', 'severity', 'loglevel', 'log_level', 'levelname', 'log.level'];

/** pino's and bunyan's numeric levels. */
const PINO_LEVELS: Record<string, string> = {
  '10': 'trace',
  '20': 'debug',
  '30': 'info',
  '40': 'warn',
  '50': 'error',
  '60': 'fatal',
};

function messageLevelValue(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number') return PINO_LEVELS[String(value)] ?? '';
  return '';
}

/** The level a JSON object message names, as sent, or '' (jsonMessageLevel). */
export function jsonMessageLevel(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return '';
  let best = MESSAGE_LEVEL_KEYS.length;
  let level = '';
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    let rank = MESSAGE_LEVEL_KEYS.indexOf(key.toLowerCase());
    let keyValue = raw;
    if (rank < 0 && key.toLowerCase() === 'log' && raw && typeof raw === 'object') {
      rank = MESSAGE_LEVEL_KEYS.length - 1;
      keyValue = (raw as Record<string, unknown>).level;
    }
    if (rank < 0 || rank >= best) continue;
    const found = messageLevelValue(keyValue);
    if (found) {
      best = rank;
      level = found;
    }
  }
  return level;
}

/** A level as the Site stores it (normalizeLogLevel), or '' for one it doesn't know. */
export function normalizeLevel(level: string): string {
  switch (level.trim().toUpperCase()) {
    case 'DEBUG':
    case 'TRACE':
    case 'VERBOSE':
    case 'SILLY':
      return 'debug';
    case 'INFO':
    case 'INFORMATION':
    case 'NOTICE':
      return 'info';
    case 'WARN':
    case 'WARNING':
      return 'warn';
    case 'ERROR':
    case 'ERR':
    case 'PANIC':
    case 'CRITICAL':
    case 'CRIT':
    case 'ALERT':
    case 'EMERG':
    case 'EMERGENCY':
      return 'error';
    case 'FATAL':
      return 'fatal';
    default:
      return '';
  }
}

/**
 * The fields the Site takes from a message with the project's switches:
 * `isJson` says which switch applies (JSON parsing for a JSON message,
 * key=value parsing for any other).
 */
export function messageFields(message: string): {
  isJson: boolean;
  fields: Record<string, string>;
  /** A JSON message's own level, normalized; '' when it names none the Site knows. */
  level: string;
} {
  const json = decodeJsonMessage(message);
  if (json)
    return {
      isJson: true,
      fields: jsonMessageFields(json.value),
      level: normalizeLevel(jsonMessageLevel(json.value)),
    };
  return { isJson: false, fields: kvMessageFields(message.trim()), level: '' };
}

// Project settings › Log parsing (v1.2.6): "Parse JSON messages into fields"
// and "Parse key=value messages into fields", off by default. A switch applies
// to logs received while it is on, so the demo keeps when each was turned on
// and off; generated logs inside those spans get the fields the Site would
// have taken from their messages (gen/messageFields.ts).
import { value } from '../store';

export type ParseMode = 'json' | 'kv';

/** When a switch was on: from, and to (null while it still is). */
export type ParseSpan = [from: number, to: number | null];

export interface ProjectParsing {
  json: ParseSpan[];
  kv: ParseSpan[];
}

/** Older spans are dropped past this many switch flips per mode. */
const MAX_SPANS = 20;

const parsing = value<Record<string, ProjectParsing>>('logParsing', () => ({}));

export const parsingSpans = (projectId: string): ProjectParsing | undefined =>
  parsing.get()[projectId];

export function parsingOn(projectId: string, mode: ParseMode): boolean {
  const spans = parsingSpans(projectId)?.[mode] ?? [];
  return spans.length > 0 && spans[spans.length - 1][1] === null;
}

/** Turns a project's switch on or off from `now`; a no-op when it already is. */
export function setParsing(projectId: string, mode: ParseMode, on: boolean, now = Date.now()) {
  if (parsingOn(projectId, mode) === on) return;
  const all = parsing.get();
  const current = all[projectId] ?? { json: [], kv: [] };
  let spans = current[mode].map(([from, to]): ParseSpan => [from, to]);
  if (on) spans.push([now, null]);
  else spans[spans.length - 1][1] = now;
  spans = spans.slice(-MAX_SPANS);
  parsing.set({ ...all, [projectId]: { ...current, [mode]: spans } });
}

export const inSpans = (spans: ParseSpan[], t: number) =>
  spans.some(([from, to]) => t >= from && (to === null || t < to));

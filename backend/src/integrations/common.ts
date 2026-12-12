import { load } from 'cheerio';
import type { Material, SourceCheck } from '../contracts';
import { webUrl } from '../evidence';

export { webUrl };

export const MAX_PAGES = 3;
export const USER_AGENT = 'script:butcher-hero-digest:0.1 (public content monitor)';
const MAX_RESPONSE = 5 * 1024 * 1024;

export type SourceResult = [Material[], SourceCheck];
export type JsonObject = Record<string, unknown>;

export class HttpError extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`);
  }
}

export class TransportError extends Error {}
export class UndatedPage extends Error {}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function object(value: unknown): JsonObject {
  return isObject(value) ? value : {};
}

export function rows(value: unknown): JsonObject[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw new Error('ожидался список объектов');
  return value;
}

export function string(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function transportError(error: unknown): TransportError {
  const reason = error instanceof Error && ['AbortError', 'TimeoutError'].includes(error.name)
    ? 'тайм-аут' : 'ошибка соединения';
  return new TransportError(reason, { cause: error });
}

async function readResponseBody(response: Response, maxBytes: number): Promise<string> {
  const reader = response.body?.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let bytes = 0;
  if (reader) {
    try {
      for (;;) {
        const { done, value } = await reader.read().catch((error: unknown) => { throw transportError(error); });
        if (done) break;
        bytes += value.byteLength;
        if (bytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error('ответ превышает лимит размера');
        }
        body += decoder.decode(value, { stream: true });
      }
      body += decoder.decode();
    } finally {
      reader.releaseLock();
    }
  }
  return body;
}

export async function fetchText(
  url: string, timeout: number, init: RequestInit = {}, maxBytes = MAX_RESPONSE, maxErrorBytes = 0,
): Promise<{ body: string; url: string; status: number }> {
  const headers = new Headers(init.headers);
  if (!headers.has('User-Agent')) headers.set('User-Agent', USER_AGENT);
  let response: Response;
  try {
    response = await fetch(url, { ...init, headers, signal: AbortSignal.timeout(Math.ceil(timeout * 1000)) });
  } catch (error) {
    throw transportError(error);
  }
  if (!response.ok && !maxErrorBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw new HttpError(response.status);
  }
  const body = response.ok
    ? await readResponseBody(response, maxBytes)
    : await readResponseBody(response, maxErrorBytes).catch(() => '');
  return { body, url: response.url || url, status: response.status };
}

export async function fetchJson(url: string, timeout: number, init?: RequestInit): Promise<JsonObject> {
  const { body } = await fetchText(url, timeout, init);
  const payload: unknown = JSON.parse(body);
  if (!isObject(payload)) throw new Error('ожидался JSON-объект');
  return payload;
}

export function withQuery(url: string, params: Record<string, string>): string {
  return `${url}?${new URLSearchParams(params)}`;
}

export function parseDate(value: unknown): Date | null {
  if (value instanceof Date) return Number.isFinite(value.valueOf()) ? value : null;
  if (typeof value === 'number') {
    const date = new Date(value * 1000);
    return Number.isFinite(date.valueOf()) ? date : null;
  }
  const raw = string(value).trim();
  if (!raw) return null;
  const iso = /^(\d{4}-\d{2}-(\d{2}))(?:[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?)?$/u.exec(raw);
  const rfc = /^(?:[A-Za-z]{3},?\s+)?((\d{1,2})\s+[A-Za-z]{3}\s+\d{2,4})\s+\d{2}:\d{2}/u.exec(raw);
  const parts = iso ?? rfc;
  if (!parts) return null;
  // Date can roll a day into the next month. Validate the calendar date before applying the source's offset.
  const midnight = new Date(iso ? parts[1] : `${parts[1]} 00:00:00 GMT`);
  if (midnight.getUTCDate() !== Number(parts[2])) return null;
  const zoned = /(?:[Zz]|[+-]\d{2}:?\d{2}|\s[A-Z]{1,5})$/u.test(raw);
  const normalized = zoned || raw.length === 10 ? raw : `${raw}${iso ? 'Z' : ' GMT'}`;
  const date = new Date(normalized);
  return Number.isFinite(date.valueOf()) ? date : null;
}

export function stamp(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/u, 'Z');
}

export function recent(value: unknown, since: Date): Date | null {
  const date = parseDate(value);
  return date && date >= since ? date : null;
}

export function plain(value: unknown): string {
  const raw = string(value);
  const decoded = raw.includes('&') ? load(raw.replace(/</g, '&lt;'), {}, false).text() : raw;
  return decoded.replace(/\s+/gu, ' ').trim();
}

export function substantive(text: string): boolean {
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return !!words && !/^(?:1|yes|no|yep|nice|lol|same(?: here)?|me too|this|agree(?:d)?|thanks(?: a lot)?|thank you|да|нет|тоже|согласен|спасибо|удалено)$/u.test(words);
}

export function checked(name: string, status: SourceCheck['status'], detail: string): SourceCheck {
  return { name, status, detail };
}

export function sourceError(error: unknown): string {
  if (error instanceof HttpError || error instanceof TransportError) return error.message;
  if (error instanceof UndatedPage) return 'дата публикации не указана';
  return 'некорректный ответ';
}

export function report(name: string, notes: string[], errors: string[]): SourceCheck {
  const status = errors.length ? (notes.length ? 'partial' : 'unavailable') : 'ok';
  return checked(name, status, [...notes, ...errors].join(' · '));
}

export function host(url: string): string {
  return (webUrl(url)?.hostname ?? '').replace(/^www\./u, '');
}

export function unique(items: Material[]): Material[] {
  const byUrl = new Map<string, Material>();
  for (const item of items) {
    if (!byUrl.has(item.url)) byUrl.set(item.url, item);
  }
  return [...byUrl.values()];
}

export function mechanicsQuery(aliases: readonly string[]): string {
  return `${aliases[0]} Boss Tower`;
}

export function matchesGame(text: string, aliases: readonly string[]): boolean {
  const compact = (value: string) => value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
  const normalized = compact(text);
  return aliases.some((alias) => normalized.includes(compact(alias)));
}

export async function mapConcurrent<T, R>(values: readonly T[], limit: number, run: (value: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(values.length, limit) }, async () => {
    while (next < values.length) {
      const index = next++;
      results[index] = await run(values[index]);
    }
  }));
  return results;
}

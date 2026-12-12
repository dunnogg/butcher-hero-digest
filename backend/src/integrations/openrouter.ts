import { QuotaExceeded, SummaryError } from '../contracts';
import { fetchText, isObject, TransportError } from './common';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_COMPLETION_BYTES = 1024 * 1024;
const MAX_ERROR_BYTES = 8 * 1024;
const VIDEO_BALANCE_MESSAGE = 'This request requires at least $1.00 in balance for video. To increase, visit https://openrouter.ai/settings/credits and add more credits';
export const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';
export const DEFAULT_OPENROUTER_TIMEOUT = 40;
export const FREE_TEXT_MAX_TOKENS = 4096;

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'video_url'; video_url: { url: string } };

interface CompletionRequest {
  model: string;
  max_tokens: number;
  messages: [{ role: 'system'; content: string }, { role: 'user'; content: string | ContentPart[] }];
  provider?: { only: string[]; allow_fallbacks: boolean };
}

function quotaCode(value: unknown): boolean {
  return value === 402 || value === '402' || value === 429 || value === '429';
}

function quota(value: unknown): boolean {
  return isObject(value) && (
    quotaCode(value.code) || (typeof value.message === 'string'
      && /quota|rate limit|insufficient credit|resource exhausted|too many requests/iu.test(value.message))
  );
}

function httpErrorDetails(text: string) {
  try {
    const payload: unknown = JSON.parse(text);
    if (isObject(payload) && isObject(payload.error)) return payload.error;
  } catch {
    // Keep the HTTP status when the response has no usable JSON error.
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SummaryError('OpenRouter вернул некорректный JSON', { cause: error });
  }
}

export async function openRouterJson(body: CompletionRequest, key: string, timeout: number): Promise<unknown> {
  const userContent = body.messages[1].content;
  const request = body.model === DEFAULT_OPENROUTER_MODEL && typeof userContent === 'string'
    ? { ...body, reasoning: { enabled: false } }
    : body;
  let response: Awaited<ReturnType<typeof fetchText>>;
  try {
    response = await fetchText(OPENROUTER_URL, timeout, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(request),
    }, MAX_COMPLETION_BYTES, MAX_ERROR_BYTES);
  } catch (error) {
    if (error instanceof TransportError) throw new Error('OpenRouter недоступен', { cause: error });
    throw new SummaryError('OpenRouter вернул некорректный ответ', { cause: error });
  }

  if (response.status < 200 || response.status >= 300) {
    const details = httpErrorDetails(response.body);
    if (response.status === 402 && details?.message === VIDEO_BALANCE_MESSAGE
      && (details.code === undefined || details.code === 402 || details.code === '402')
      && Array.isArray(userContent) && userContent.some(part => part.type === 'video_url')) {
      throw new SummaryError('OpenRouter требует минимальный баланс для анализа видео');
    }
    if (quotaCode(response.status) || quotaCode(details?.code)) {
      throw new QuotaExceeded('OpenRouter сообщил об исчерпании квоты');
    }
    throw new Error(`OpenRouter недоступен: HTTP ${response.status}`);
  }

  const payload = parseJson(response.body);
  if (!isObject(payload)) throw new SummaryError('OpenRouter вернул некорректный ответ');
  if (quota(payload.error)) throw new QuotaExceeded('OpenRouter сообщил об исчерпании квоты');
  const choices = payload.choices;
  if (payload.error || !Array.isArray(choices) || !isObject(choices[0])) {
    throw new SummaryError('OpenRouter не вернул результат');
  }
  const choice = choices[0];
  if (quota(choice.error)) throw new QuotaExceeded('OpenRouter сообщил об исчерпании квоты');
  if (choice.error || ['length', 'content_filter', 'error'].includes(String(choice.finish_reason)) || !isObject(choice.message)) {
    throw new SummaryError('OpenRouter не завершил ответ');
  }
  const raw = choice.message.content;
  const content = typeof raw === 'string' ? raw.trim() : '';
  if (!content) throw new SummaryError('OpenRouter вернул пустой ответ');
  const fence = /^```(?:json)?\s+(.+?)\s*```$/isu.exec(content);
  return parseJson(fence?.[1] ?? content);
}

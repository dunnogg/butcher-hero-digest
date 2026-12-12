import { QuotaExceeded, SummaryError } from '../contracts';
import { fetchText, HttpError, isObject, TransportError } from './common';

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';
const MAX_COMPLETION_BYTES = 1024 * 1024;
export const DEFAULT_OPENROUTER_MODEL = 'openrouter/free';
export const DEFAULT_OPENROUTER_TIMEOUT = 40;

type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'video_url'; video_url: { url: string } };

interface CompletionRequest {
  model: string;
  max_tokens: number;
  messages: [{ role: 'system'; content: string }, { role: 'user'; content: string | ContentPart[] }];
  provider?: { only: string[]; allow_fallbacks: boolean };
}

function quota(value: unknown): boolean {
  return isObject(value) && (
    ['402', '429'].includes(String(value.code))
    || /quota|rate limit|insufficient credit|resource exhausted|too many requests/iu.test(String(value.message))
  );
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new SummaryError('OpenRouter вернул некорректный JSON', { cause: error });
  }
}

export async function openRouterJson(body: CompletionRequest, key: string, timeout: number): Promise<unknown> {
  let response: string;
  try {
    const result = await fetchText(OPENROUTER_URL, timeout, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }, MAX_COMPLETION_BYTES);
    response = result.body;
  } catch (error) {
    if (error instanceof HttpError) {
      if ([402, 429].includes(error.status)) throw new QuotaExceeded('OpenRouter сообщил об исчерпании квоты');
      throw new Error(`OpenRouter недоступен: ${error.message}`, { cause: error });
    }
    if (error instanceof TransportError) throw new Error('OpenRouter недоступен', { cause: error });
    throw new SummaryError('OpenRouter вернул некорректный ответ', { cause: error });
  }

  const payload = parseJson(response);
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

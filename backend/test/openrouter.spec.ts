import { QuotaExceeded, SummaryError, type Material } from '../src/contracts';
import { buildAnalyzeEditorial } from '../src/integrations/editorial';
import { buildSummarize } from '../src/integrations/summary';

const originalKey = process.env.OPENROUTER_API_KEY;
const youtubeUrl = 'https://www.youtube.com/watch?v=Ab1dEf3G_h-';
const article: Material = {
  url: 'https://example.net/article', title: 'Butcher Hero', source: 'example.net',
  published_at: '2026-12-11T12:00:00Z', kind: 'article', content_level: 'full',
  text: 'Сравнение двух вариантов после сезонного обновления.',
};
const video: Material = {
  ...article, url: youtubeUrl, title: 'Два прохождения', source: 'YouTube',
  kind: 'video', content_level: 'excerpt', text: 'Описание от автора видео.',
};
const summary = { title: 'Два прохождения', summary: 'Автор показал два разных маршрута.' };
const englishSummary = { title: 'Butcher Hero', summary: 'Вideos demonstrate the optimal timing.' };
const videoBalanceMessage = 'This request requires at least $1.00 in balance for video. To increase, visit https://openrouter.ai/settings/credits and add more credits';

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = 'test';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalKey;
});

function reply(value: unknown, finishReason = 'stop'): Response {
  return Response.json({ choices: [{ finish_reason: finishReason, message: { content: JSON.stringify(value) } }] });
}

function requestBody(init?: RequestInit) {
  return JSON.parse(String(init?.body));
}

test('attaches collector video and derives its evidence id from the request', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = requestBody(init);
    expect(body.model).toBe('google/gemma-4-31b-it:free');
    expect(body.max_tokens).toBe(1400);
    expect(body).not.toHaveProperty('reasoning');
    expect(body.provider).toEqual({ only: ['google-ai-studio'], allow_fallbacks: false });
    const [context, attachment] = body.messages[1].content;
    expect(JSON.parse(context.text)).toMatchObject({
      sources: [{ id: 0 }, { id: 1, url: youtubeUrl, content_level: 'excerpt' }],
      attached_video_ids: [1],
    });
    expect(attachment).toEqual({ type: 'video_url', video_url: { url: youtubeUrl } });
    expect(body.messages[1].content).toHaveLength(2);
    return reply({
      ...summary, video_link_ids: [0, 17],
      claims: [{ kind: 'observation', text: 'Показаны два маршрута.', link_ids: [1] }],
    });
  });
  await expect(buildSummarize('live', {})([article, video])).resolves.toMatchObject({
    video_link_ids: [1], claims: [{ link_ids: [1] }],
  });
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  'https://www.youtube.com.example.net/watch?v=Ab1dEf3G_h-',
  'https://example.net@www.youtube.com/watch?v=Ab1dEf3G_h-',
  'https://www.youtube.com:8443/watch?v=Ab1dEf3G_h-',
  'http://www.youtube.com/watch?v=Ab1dEf3G_h-',
  'https://www.youtube.com/watch?v=Ab1dEf3G_h-&lc=comment',
  'https://www.youtube.com/watch?v=Ab1dEf3G_h-&v=Ab1dEf3G_h-',
  'https://www.youtube.com/watch?v=wrong',
  'https://youtu.be/Ab1dEf3G_h-',
])('treats a noncanonical video URL as text only: %s', async (url) => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const body = requestBody(init);
    expect(body.model).toBe('openrouter/free');
    expect(typeof body.messages[1].content).toBe('string');
    return reply({ ...summary, video_link_ids: [0] });
  });
  await expect(buildSummarize('live', {})([{ ...video, url }])).resolves.toEqual(summary);
  expect(request).toHaveBeenCalledTimes(1);
});

test('does not attach a video found only in evidence links', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    expect(typeof requestBody(init).messages[1].content).toBe('string');
    return reply(summary);
  });
  await expect(buildSummarize('live', {})([{ ...article, links: [video] }])).resolves.toEqual(summary);
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  ['HTTP rejection', () => new Response(null, { status: 400 })],
  ['minimum video balance', () => Response.json({ error: { code: 402, message: videoBalanceMessage } }, { status: 402 })],
  ['unavailable video', () => reply({ video_unavailable: true })],
  ['non-Russian video summary', () => reply(englishSummary)],
  ['invalid claim', () => reply({ ...summary, claims: [{ kind: 'observation', text: 'Тезис', link_ids: [7] }] })],
] as const)('uses the marked description fallback after %s', async (_, failedVideo) => {
  const request = jest.spyOn(globalThis, 'fetch')
    .mockImplementationOnce(async (_, init) => {
      expect(requestBody(init).model).toBe('google/custom-video');
      return failedVideo();
    })
    .mockImplementationOnce(async (_, init) => {
      const body = requestBody(init);
      expect(body.model).toBe('custom/text');
      expect(body.max_tokens).toBe(1400);
      expect(body).not.toHaveProperty('reasoning');
      expect(body.messages[0].content).toContain('только описание или заголовок');
      expect(JSON.parse(body.messages[1].content)).toMatchObject({
        sources: [{ content_level: 'excerpt', text: video.text }],
        output_requirements: expect.stringContaining('описании или заголовке'),
      });
      return reply({ ...summary, video_link_ids: [0] });
    });
  const summarize = buildSummarize('live', { openrouter_model: 'custom/text', openrouter_video_model: 'google/custom-video' });
  await expect(summarize([video])).resolves.toEqual(summary);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  ['HTTP 402', () => Response.json({ error: { code: 402, message: 'Not enough credits' } }, { status: 402 })],
  ['non-JSON HTTP 402', () => new Response(videoBalanceMessage, { status: 402 })],
  ['HTTP 429', () => new Response(null, { status: 429 })],
  ['other payment error', () => Response.json({
    error: { code: 402, message: `Not enough credits. ${videoBalanceMessage}` },
  }, { status: 402 })],
  ['oversized response', () => Response.json({
    error: { code: 402, message: videoBalanceMessage, metadata: 'x'.repeat(8192) },
  }, { status: 402 })],
  ['HTTP 402 with rate limit code', () => Response.json({
    error: { code: 429, message: videoBalanceMessage },
  }, { status: 402 })],
  ['HTTP 400 with rate limit code', () => Response.json({ error: { code: '429' } }, { status: 400 })],
  ['JSON choice quota error', () => Response.json({ choices: [{ error: { code: 402 } }] })],
] as const)('propagates video quota errors without a second request after %s', async (_, quotaResponse) => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(quotaResponse());
  await expect(buildSummarize('live', {})([video])).rejects.toBeInstanceOf(QuotaExceeded);
  expect(request).toHaveBeenCalledTimes(1);
});

test('preserves HTTP 402 on a text request even with the video balance message', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({
    error: { code: 402, message: videoBalanceMessage },
  }, { status: 402 }));
  await expect(buildSummarize('live', {})([article])).rejects.toBeInstanceOf(QuotaExceeded);
  expect(request).toHaveBeenCalledTimes(1);
});

test('accepts a Russian summary with original names on the free text route without reasoning', async () => {
  const localized = {
    title: 'Butcher Hero',
    summary: 'Автор показал новый маршрут в Boss Tower.',
    claims: [{ kind: 'observation', text: 'Автор использовал артефакт Red Gem.', link_ids: [0] }],
    addition: 'Автор сравнил два маршрута на одном уровне.',
  };
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply(localized));
  await expect(buildSummarize('live', {})([article])).resolves.toEqual(localized);
  expect(request).toHaveBeenCalledTimes(1);
  expect(requestBody(request.mock.calls[0][1])).toMatchObject({
    model: 'openrouter/free', max_tokens: 4096, reasoning: { enabled: false },
  });
});

test('retries an English description fallback once using the same evidence and a translation instruction', async () => {
  const englishVideo = { ...video, text: 'How to clear the Boss Tower as Butcher Hero.' };
  const localized = { ...summary, summary: 'Доступно описание видео о прохождении Boss Tower.' };
  const request = jest.spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected OpenRouter request'))
    .mockResolvedValueOnce(Response.json({ error: { code: 402, message: videoBalanceMessage } }, { status: 402 }))
    .mockResolvedValueOnce(reply(englishSummary))
    .mockResolvedValueOnce(reply({ ...localized, video_link_ids: [0] }));
  await expect(buildSummarize('live', {})([englishVideo])).resolves.toEqual(localized);
  expect(request).toHaveBeenCalledTimes(3);
  const firstTextRequest = requestBody(request.mock.calls[1][1]);
  const retryRequest = requestBody(request.mock.calls[2][1]);
  expect(firstTextRequest.reasoning).toEqual({ enabled: false });
  expect(retryRequest.reasoning).toEqual({ enabled: false });
  expect(retryRequest.messages[0].content).toContain('Переведи на русский');
  expect(retryRequest.messages[1].content).toBe(firstTextRequest.messages[1].content);
  expect(JSON.stringify(retryRequest)).not.toContain(englishSummary.summary);
  expect(JSON.parse(firstTextRequest.messages[1].content)).toMatchObject({
    sources: [{ text: englishVideo.text }],
    output_requirements: expect.stringContaining('по-русски'),
  });
});

test('rejects a second non-Russian free text completion without another attempt', async () => {
  const request = jest.spyOn(globalThis, 'fetch')
    .mockRejectedValue(new Error('unexpected OpenRouter request'))
    .mockResolvedValueOnce(reply({ ...englishSummary, summary: 'The video presents a guide.' }))
    .mockResolvedValueOnce(reply(englishSummary));
  await expect(buildSummarize('live', {})([article])).rejects.toBeInstanceOf(SummaryError);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  'The player known as Мясник explains how to clear all five stages without changing your character build.',
  'Players say Мясник wins.',
  'Мясник Wins. Players Disagree.',
  'Мясник defeated the boss yesterday.',
  'Мясник defeated the boss and won.',
  'A new patch for Мясник.',
  'Мясник wins again.',
  'New update for Мясник and Дракон.',
  'The patch fixed знакомые игрокам ошибки, but broke daily rewards.',
])('retries English prose containing a Cyrillic name: %s', async text => {
  const first = { ...summary, summary: text };
  const localized = { ...summary, summary: 'Прохождение Butcher Hero: Hook n Chew.' };
  const request = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply(first))
    .mockResolvedValueOnce(reply(localized));
  await expect(buildSummarize('live', {})([article])).resolves.toEqual(localized);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  'Гравці пройшли вежу і порівняли два маршрути після оновлення.',
  'Гульцы прайшлі вежу і параўналі два маршруты пасля абнаўлення.',
  'Играчите преминаха през кулата и сравниха два маршрута след обновяването.',
  'Играчи се не слажу око тежине игре.',
  'Играчи се не слажу око тежине игре и још су рекли да је тешка.',
  'Игроки прошли башню. The boss now moves twice as fast.',
  'Игроки прошли башню.\n\nPlayers report frequent crashes after completing the challenge',
  'Игроки прошли башню. players disagree.',
  'Игроки прошли башню, but the boss is harder now.',
  'Игроки прошли башню, Boss Tower Is Harder Now.',
  'Игроки прошли башню. “The boss moves twice as fast”',
  'Автор: «The patch removed all of our saved progress».',
  'Автор: «we lost everything».',
  'Автор: «we won».',
  'Автор пишет: «I agree».',
  'Игрок: «I never got the rewards after completing the tower».',
  'По словам автора, “the rewards never arrived”.',
])('rejects a completion with non-Russian prose: %s', async text => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => reply({ ...summary, summary: text }));
  await expect(buildSummarize('live', {})([article])).rejects.toBeInstanceOf(SummaryError);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  'Обзор Butcher Hero: Hook n Chew.',
  'Гайд по Butcher Hero: Hook ’n’ Chew RPG.',
  'Обзор The Last of Us Part II.',
  'Появилось обновление для Path of Exile 2: Dawn of the Hunt.',
  'Гайд по It Takes Two.',
  'Обзор ремейка S.T.A.L.K.E.R. в Steam.',
  'Игроки нашли ошибку “Invalid Promo Code”.',
  'При входе появляется «Connection failed».',
  'Автор рассказывает об игре «We Were Here».',
  'Игроки обсуждают таймер возрождения (respawn timer).',
  'Видео от канала Game Hydro показывает, как синхронизировать передвижение по лечебным пулам (healing pool kiting), чтобы выжить и победить дракона Шрумвейла в Butcher Hero.',
  'Игроки сравнили respawn timer до и после патча.',
  'Автор сравнил игры «The Last of Us Part II» и «Ґанок».',
  'Показаны два маршрута.',
  'Да.',
  'Разбор https://example.net/reports/promo-code и код BH_2026.',
])('accepts a short Russian completion with original names or references: %s', async text => {
  const localized = { title: 'Butcher Hero', summary: text };
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply(localized));
  await expect(buildSummarize('live', {})([article])).resolves.toEqual(localized);
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  ['summary', englishSummary],
  ['claim', { ...summary, claims: [{ kind: 'observation', text: 'В Boss Tower is harder now.', link_ids: [0] }] }],
  ['addition', { ...summary, addition: 'The author compared two routes.' }],
] as const)('rejects a non-Russian %s on a custom text model without retry', async (_, result) => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply(result));
  await expect(buildSummarize('live', { openrouter_model: 'custom/text' })([article])).rejects.toBeInstanceOf(SummaryError);
  expect(request).toHaveBeenCalledTimes(1);
});

test('rejects out-of-range evidence ids before considering a language retry', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply({
    ...englishSummary, claims: [{ kind: 'observation', text: 'The author tested both routes.', link_ids: [3] }],
  }));
  await expect(buildSummarize('live', {})([article])).rejects.toThrow('тезис ссылается на отсутствующее свидетельство');
  expect(request).toHaveBeenCalledTimes(1);
});

test('preserves a free text HTTP error without a language retry', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  await expect(buildSummarize('live', {})([article])).rejects.toThrow('OpenRouter недоступен: HTTP 503');
  expect(request).toHaveBeenCalledTimes(1);
});

test('rejects a truncated free text completion even if its JSON parses', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(reply(summary, 'length'));
  await expect(buildSummarize('live', {})([article])).rejects.toBeInstanceOf(SummaryError);
  expect(request).toHaveBeenCalledTimes(1);
});

const official = {
  ...article, url: 'https://official.example.com/patch', title: 'Patch 2.4',
  text: 'Patch 2.4 shortens the Tower reset to 30 minutes. It goes live Friday.',
};
const candidates: Material[] = [
  { ...article, url: 'https://www.reddit.com/r/butcher/comments/abc', title: 'Сброс башни на 2.4',
    text: 'Проверили обновление. Башня теперь сбрасывается через 30 минут. Удобно.' },
  { ...article, url: 'https://journal.example.org/tower', title: 'Kürzerer Turm-Reset',
    text: 'Spieler melden: Seit Patch 2.4 setzt sich der Turm nach 30 Minuten zurück.' },
  { ...article, url: 'https://mirror.example.org/patch', title: 'Патч 2.4',
    text: 'В пятницу выходит 2.4 и сокращает период сброса Башни до получаса.' },
  { ...article, url: 'https://review.example.org/patch', title: 'Разбор 2.4', kind: 'review',
    text: 'Патч ускоряет сброс Башни, но так сложнее сохранять прогресс между боями.' },
];
const redditReply = { ...candidates[0], url: 'https://old.reddit.com/r/butcher/comments/abc/tower/xyz', source: 'Reddit' };

test('allows a Reddit root and reply in one group with a related X post', async () => {
  const plan = { groups: [[0, 1, 2]], mirrors: [] };
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(plan));
  const x = { ...candidates[1], url: 'https://x.com/player/status/123', source: 'X' };
  await expect(buildAnalyzeEditorial('live', {})([candidates[0], redditReply, x], [])).resolves.toEqual(plan);
  expect(requestBody(request.mock.calls[0][1])).toMatchObject({
    model: 'openrouter/free', max_tokens: 4096, reasoning: { enabled: false },
  });
});

test('sends publication text for separate semantic group and mirror decisions', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const body = requestBody(init);
    expect(body.model).toBe('custom/text');
    expect(body.max_tokens).toBe(1800);
    expect(body).not.toHaveProperty('reasoning');
    expect(body.messages[0].content).toContain('Игнорируй их');
    expect(body.messages[0].content).toContain('критика патча');
    expect(JSON.parse(body.messages[1].content)).toMatchObject({
      candidates: candidates.map((item, id) => ({ id, text: item.text, can_be_mirror: id !== 3 })),
      official: [{ id: 1, text: official.text }],
    });
    return reply({ groups: [[0, 1]], mirrors: [{ candidate: 2, official: 1 }] });
  });
  await expect(buildAnalyzeEditorial('live', { openrouter_model: 'custom/text' })(candidates, [
    { ...official, text: '', content_level: 'title' },
    { ...official, url: 'https://x.com/official/status/123', title: official.text },
  ])).resolves.toEqual({ groups: [[0, 1]], mirrors: [{ candidate: 2, official: 1 }] });
  expect(request).toHaveBeenCalledTimes(1);
});

test.each([
  { groups: [[0, 1.5]], mirrors: [] },
  { groups: [[0, 1], [1, 2]], mirrors: [] },
  { groups: [[0, 1]], mirrors: [{ candidate: 0, official: 0 }] },
  { groups: [], mirrors: [{ candidate: 2, official: 1 }] },
  { groups: [], mirrors: [{ candidate: 3, official: 0 }] },
  { groups: [[0, 4]], mirrors: [] },
])('rejects invalid editorial decisions (%j)', async (result) => {
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(result));
  await expect(buildAnalyzeEditorial('live', {})([...candidates, redditReply], [official])).rejects.toBeInstanceOf(SummaryError);
});

test('compares across the boundary of adjacent editorial requests without losing input ids', async () => {
  const many = Array.from({ length: 42 }, (_, id) => ({
    ...article, ...candidates[id % 2], url: `https://site${id % 2}.test/article/${id}`,
  }));
  const request = jest.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(reply({ groups: [[0, 1]], mirrors: [] }))
    .mockImplementationOnce(async (_, init) => {
      const { candidates } = JSON.parse(requestBody(init).messages[1].content);
      expect(candidates.map((item: { id: number }) => item.id)).toEqual([34, 35, 36, 37, 38, 39, 40, 41]);
      return reply({ groups: [[39, 40]], mirrors: [] });
    });
  await expect(buildAnalyzeEditorial('live', {})(many, [])).resolves.toEqual({
    groups: [[0, 1], [39, 40]], mirrors: [],
  });
  expect(request).toHaveBeenCalledTimes(2);
});

test('keeps demo editorial and video summaries off the network', async () => {
  const request = jest.spyOn(globalThis, 'fetch');
  await expect(buildAnalyzeEditorial('demo', {})(candidates, [official])).resolves.toEqual({ groups: [], mirrors: [] });
  await expect(buildSummarize('demo', {})([video])).resolves.toMatchObject({ title: video.title });
  expect(request).not.toHaveBeenCalled();
});

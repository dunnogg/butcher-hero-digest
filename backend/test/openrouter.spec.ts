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

beforeEach(() => {
  process.env.OPENROUTER_API_KEY = 'test';
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
  else process.env.OPENROUTER_API_KEY = originalKey;
});

function reply(value: unknown): Response {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });
}

function requestBody(init?: RequestInit) {
  return JSON.parse(String(init?.body));
}

test('attaches collector video and derives its evidence id from the request', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    const body = requestBody(init);
    expect(body.model).toBe('google/gemma-4-31b-it:free');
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
  ['unavailable video', () => reply({ video_unavailable: true })],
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
      expect(body.messages[0].content).toContain('только описание или заголовок');
      expect(JSON.parse(body.messages[1].content)).toMatchObject({
        sources: [{ content_level: 'excerpt', text: video.text }],
      });
      return reply({ ...summary, video_link_ids: [0] });
    });
  const summarize = buildSummarize('live', { openrouter_model: 'custom/text', openrouter_video_model: 'google/custom-video' });
  await expect(summarize([video])).resolves.toEqual(summary);
  expect(request).toHaveBeenCalledTimes(2);
});

test.each([
  () => new Response(null, { status: 429 }),
  () => Response.json({ choices: [{ error: { code: 402 } }] }),
])('propagates video quota errors without a second request', async (quotaResponse) => {
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(quotaResponse());
  await expect(buildSummarize('live', {})([video])).rejects.toBeInstanceOf(QuotaExceeded);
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
  jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(reply(plan));
  const x = { ...candidates[1], url: 'https://x.com/player/status/123', source: 'X' };
  await expect(buildAnalyzeEditorial('live', {})([candidates[0], redditReply, x], [])).resolves.toEqual(plan);
});

test('sends publication text for separate semantic group and mirror decisions', async () => {
  const request = jest.spyOn(globalThis, 'fetch').mockImplementation(async (_, init) => {
    const body = requestBody(init);
    expect(body.model).toBe('custom/text');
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

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Material } from '../src/contracts';

const since = new Date('2026-12-08T00:00:00Z');
const envKeys = [
  'REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'REDDIT_USER_AGENT', 'YOUTUBE_API_KEY',
  'X_BEARER_TOKEN', 'BRAVE_SEARCH_API_KEY', 'OPENROUTER_API_KEY',
] as const;
const initialEnv = envKeys.map((key) => process.env[key]);

beforeEach(() => {
  envKeys.forEach((key) => delete process.env[key]);
});

afterEach(() => {
  jest.restoreAllMocks();
  envKeys.forEach((key, index) => {
    const value = initialEnv[index];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  });
});

const integration = () => import('../src/integrations');
const listing = (...children: unknown[]) => Response.json({ data: { children, after: null } });

function item(title: string, url: string): Material {
  return { title, url, source: 'example.net', published_at: since.toISOString(), text: title };
}

test('reads the demo fixture on each run and filters historical dates', async () => {
  const { buildCollect } = await integration();
  const dir = await mkdtemp(join(tmpdir(), 'digest-fixture-'));
  try {
    const path = join(dir, 'items.json');
    const old = { ...item('Old', 'https://example.net/old'), published_at: '2026-12-07T08:00:00Z' };
    const fresh = item('Fresh', 'https://example.net/fresh');
    const collect = buildCollect('demo', {}, path);
    await writeFile(path, JSON.stringify({ items: [old] }));
    await expect(collect(since)).resolves.toEqual([
      [], [{ name: 'example.net', status: 'fixture', detail: 'сохранённые данные' }],
    ]);
    await writeFile(path, JSON.stringify({ items: [old, fresh], sources: [
      { name: 'External archive', status: 'ok', detail: 'archived' },
    ] }));
    await expect(collect(since)).resolves.toEqual([
      [fresh], [{ name: 'External archive', status: 'fixture', detail: 'archived' }],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('retains a fresh Reddit comment with its old thread when Reddit search fails', async () => {
  const { buildCollect } = await integration();
  const permalink = '/r/ButcherHero_HooknChew/comments/thread/boss/';
  const title = 'Butcher Hero: Boss Tower chest after reset';
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/search.json') return new Response(null, { status: 403 });
    if (url.pathname.endsWith('/comments.json')) {
      return listing(...['The reset restored the chest.', 'Same here!'].map((body, index) => ({
        kind: 't1', data: {
          link_id: 't3_thread', author: 'player', created_utc: since.valueOf() / 1000 + 3600,
          permalink: `${permalink}comment${index}/`, body, link_title: title,
        },
      })));
    }
    if (url.pathname === '/api/info.json' && url.searchParams.get('id') === 't3_thread') {
      return listing({ kind: 't3', data: {
        name: 't3_thread', author: 'earlier', created_utc: since.valueOf() / 1000 - 86400,
        permalink, title, selftext: 'The chest was missing.',
      } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const [items, checks] = await buildCollect('live', { game_sites: [] }, '')(since);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({
    published_at: '2026-12-08T01:00:00Z', title, url: `https://www.reddit.com${permalink}comment0/`,
    thread_url: `https://www.reddit.com${permalink}`,
    links: [{ url: `https://www.reddit.com${permalink}`, author: 'earlier', text: 'The chest was missing.' }],
  });
  expect(checks).toContainEqual(expect.objectContaining({ name: 'Reddit', status: 'partial' }));
});

test('retains YouTube description evidence when another source returns malformed data', async () => {
  const { buildCollect } = await integration();
  process.env.YOUTUBE_API_KEY = 'test';
  const snippet = {
    title: 'Butcher Hero &amp; Boss Tower', description: 'Detailed walkthrough.',
    publishedAt: '2026-12-08T09:00:00Z', channelTitle: 'Player', channelId: 'UCchannel',
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return Response.json({ data: ['invalid'] });
    if (url.pathname.endsWith('/search') && url.searchParams.get('publishedAfter') === '2026-12-08T00:00:00Z') {
      return Response.json({ items: [{ id: { videoId: 'clip' }, snippet: { ...snippet, description: '' } }] });
    }
    if (url.pathname.endsWith('/videos') && url.searchParams.get('id') === 'clip') {
      return Response.json({ items: [{ id: 'clip', snippet }] });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  const [items, checks] = await buildCollect('live', { game_sites: [] }, '')(since);
  expect(items).toEqual([expect.objectContaining({
    title: 'Butcher Hero & Boss Tower', account: 'UCchannel', content_level: 'excerpt', text: 'Detailed walkthrough.',
  })]);
  expect(checks.map(({ name, status }) => [name, status])).toEqual([
    ['Reddit', 'unavailable'], ['YouTube', 'ok'], ['X', 'unavailable'], ['Brave Search', 'unavailable'],
  ]);
});

test('fetches new X replies for known conversations and keeps the expanded root as evidence', async () => {
  const { buildCollect } = await integration();
  process.env.X_BEARER_TOKEN = 'test';
  const start = new Date(Date.now() - 86400 * 1000);
  const root = { id: '123', author_id: '71', text: 'Butcher Hero: how do I open the chest?' };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return new Response(null, { status: 403 });
    const query = url.searchParams.get('query');
    if (url.hostname !== 'api.x.com' || !query) throw new Error(`Unexpected request: ${url}`);
    if (query.startsWith('(')) return Response.json({ meta: { result_count: 0 } });
    if (query !== 'conversation_id:123 OR conversation_id:119') throw new Error('Invalid conversation query');
    return Response.json({
      data: [{
        id: '124', author_id: '72', text: 'I unlocked it after the reset.',
        created_at: new Date(start.valueOf() + 3600 * 1000).toISOString(), conversation_id: '123',
        referenced_tweets: [{ type: 'replied_to', id: '123' }],
      }],
      meta: { result_count: 1 },
      includes: { tweets: [root], users: [{ id: '71', username: 'earlier' }, { id: '72', username: 'later' }] },
    });
  });
  const [items, checks] = await buildCollect('live', { game_sites: [] }, '')(start, ['123', 'no', '119', '123']);
  expect(items).toEqual([expect.objectContaining({
    url: 'https://x.com/later/status/124', thread_url: 'https://x.com/i/web/status/123',
    links: [expect.objectContaining({ url: 'https://x.com/i/web/status/123', text: root.text, author: 'earlier' })],
  })]);
  expect(checks).toContainEqual(expect.objectContaining({ name: 'X', status: 'ok' }));
});

test('keeps publication dates from article metadata and includes namespaced RSS entries', async () => {
  const { buildCollect } = await integration();
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return new Response(null, { status: 403 });
    if (url.pathname === '/sitemap.xml') return new Response(`<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
      <url><loc>https://pup10.com/review/butcher-hero/</loc><lastmod>2026-12-09</lastmod></url></urlset>`);
    if (url.pathname === '/review/butcher-hero/') return new Response(`<head><title>Review: Butcher Hero</title>
      <meta property="article:published_time" content="2026-12-07T04:00:00Z"></head><main>The hook feels satisfying.</main>`);
    if (url.pathname === '/rss.xml') return new Response(`<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
        xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
      <item><title>Butcher Hero companion guide</title><link>https://games.test/butcher-hero/</link>
        <description>Details &lt;b&gt;from the guide&lt;/b&gt;.</description>
        <dc:date>2026-12-08T03:00:00Z</dc:date><dc:creator>Player</dc:creator></item></rdf:RDF>`);
    throw new Error(`Unexpected request: ${url}`);
  });
  const [items, checks] = await buildCollect('live', {
    game_sites: ['https://pup10.com/sitemap.xml', 'https://games.test/rss.xml'],
  }, '')(since);
  expect(items).toEqual([expect.objectContaining({
    author: 'Player', published_at: '2026-12-08T03:00:00Z', text: 'Details from the guide .',
  })]);
  expect(checks.filter(({ status }) => status === 'ok').map(({ name }) => name)).toEqual(['pup10.com', 'games.test']);
});

test('validates source calendar dates before converting their times to UTC', async () => {
  const { parseDate } = await import('../src/integrations/common');
  expect(parseDate('2028-02-29')?.toISOString()).toBe('2028-02-29T00:00:00.000Z');
  expect(parseDate('2028-03-01T00:30:00+02:00')?.toISOString()).toBe('2028-02-29T22:30:00.000Z');
  expect(parseDate('2028-03-01T00:30:00')?.toISOString()).toBe('2028-03-01T00:30:00.000Z');
  expect(parseDate('29 Feb 2028 23:30:00 -0200')?.toISOString()).toBe('2028-03-01T01:30:00.000Z');
  expect(parseDate('31 Feb 2027 01:00:00 GMT')).toBeNull();
  expect(parseDate('2027-02-29')).toBeNull();
});

test('reports undated Brave results as partial while retaining valid game articles', async () => {
  const { buildCollect } = await integration();
  process.env.BRAVE_SEARCH_API_KEY = 'test';
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return new Response(null, { status: 403 });
    if (url.hostname !== 'api.search.brave.com' || !url.searchParams.get('freshness')?.startsWith('2026-12-08to')) {
      throw new Error(`Unexpected request: ${url}`);
    }
    return Response.json({ query: { more_results_available: false }, web: { results: [
      { url: 'https://games.test/guide', title: 'Butcher Hero guide', page_age: '2026-12-09T01:00:00Z' },
      { url: 'https://games.test/old', title: 'Butcher Hero review' },
      { url: 'https://games.test/impossible', title: 'Butcher Hero review', page_age: '2027-02-31T01:00:00Z' },
      { url: 'https://www.reddit.com/r/thread', title: 'Butcher Hero post', page_age: '2026-12-09T01:00:00Z' },
    ] } });
  });
  const [items, checks] = await buildCollect('live', { game_sites: [] }, '')(since);
  expect(items.map(({ url }) => url)).toEqual(['https://games.test/guide']);
  expect(checks).toContainEqual(expect.objectContaining({
    name: 'Brave Search', status: 'partial', detail: expect.stringContaining('без точной даты: 2'),
  }));
});

test('marks truncated XML as unavailable even when its root names a supported source', async () => {
  const { buildCollect } = await integration();
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return new Response(null, { status: 403 });
    return new Response('<urlset><url></urlset>');
  });
  const [items, checks] = await buildCollect('live', { game_sites: ['https://games.test/sitemap.xml'] }, '')(since);
  expect(items).toEqual([]);
  expect(checks).toContainEqual(expect.objectContaining({ name: 'games.test', status: 'unavailable' }));
});

test('accepts a fenced OpenRouter response and deduplicates repeated valid citation IDs', async () => {
  const { buildSummarize } = await integration();
  process.env.OPENROUTER_API_KEY = 'test';
  const content = `\`\`\`json\n${JSON.stringify({
    title: ' Тема ', summary: 'Кратко.', claims: [{ kind: 'opinion', text: 'Мнение.', link_ids: [0, 0] }],
  })}\n\`\`\``;
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ choices: [{ finish_reason: 'stop', message: { content } }] }));
  await expect(buildSummarize('live', {})([item('Article', 'https://example.net/article')]))
    .resolves.toEqual({ title: 'Тема', summary: 'Кратко.', claims: [{ kind: 'opinion', text: 'Мнение.', link_ids: [0] }] });
});

test('remaps prepared demo claims to the evidence ordering of the whole group', async () => {
  const { buildSummarize } = await integration();
  const prepared = {
    ...item('Article', 'https://example.net/article'),
    links: [{ title: 'Comment', url: 'https://example.net/comment' }],
    demo_summary: { title: 'Пример', summary: 'Проверка ссылки.', claims: [
      { kind: 'opinion' as const, text: 'Мнение.', link_ids: [1] },
    ] },
  };
  await expect(buildSummarize('demo', {})([item('Thread', 'https://example.net/thread'), prepared])).resolves.toMatchObject({
    title: 'Пример', claims: [{ link_ids: [2] }],
  });
});

test('passes evidence to OpenRouter and rejects a citation to a missing source', async () => {
  const { buildSummarize, SummaryError } = await integration();
  process.env.OPENROUTER_API_KEY = 'test';
  const request = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
      title: 'Тема', summary: 'Кратко.', claims: [{ kind: 'observation', text: 'Проверка.', link_ids: [1] }],
    }) } }] }),
  );
  await expect(buildSummarize('live', {})([item('Article', 'https://example.net/article')]))
    .rejects.toBeInstanceOf(SummaryError);
  expect(request).toHaveBeenCalledTimes(1);
  const [input, init] = request.mock.calls[0];
  const body = JSON.parse(String(init?.body));
  expect(String(input)).toBe('https://openrouter.ai/api/v1/chat/completions');
  expect(JSON.parse(body.messages[1].content)).toEqual({
    sources: [expect.objectContaining({
      id: 0, url: 'https://example.net/article', text: 'Article', content_level: 'full',
    })],
    output_requirements: expect.stringMatching(/по-русски.+описании или заголовке/u),
  });
});

test.each([402, 429])('classifies OpenRouter HTTP %i as quota exhaustion', async (status) => {
  const { buildSummarize, QuotaExceeded } = await integration();
  process.env.OPENROUTER_API_KEY = 'test';
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status }));
  await expect(buildSummarize('live', {})([item('Article', 'https://example.net/article')]))
    .rejects.toBeInstanceOf(QuotaExceeded);
});

test('keeps an OpenRouter outage separate from a malformed summary', async () => {
  const { buildSummarize, SummaryError, QuotaExceeded } = await integration();
  process.env.OPENROUTER_API_KEY = 'test';
  jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 503 }));
  const result = buildSummarize('live', {})([item('Article', 'https://example.net/article')]);
  await expect(result).rejects.toThrow('HTTP 503');
  await expect(result).rejects.not.toBeInstanceOf(SummaryError);
  await expect(result).rejects.not.toBeInstanceOf(QuotaExceeded);
});

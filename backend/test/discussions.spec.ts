import { buildCollect } from '../src/integrations';

const since = new Date('2026-12-08T00:00:00Z');
const envKeys = ['REDDIT_CLIENT_ID', 'REDDIT_CLIENT_SECRET', 'X_BEARER_TOKEN', 'YOUTUBE_API_KEY', 'BRAVE_SEARCH_API_KEY'] as const;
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

const listing = (...children: unknown[]) => ({ data: { children, after: null } });
const redditUrl = 'https://www.reddit.com';
const aliases = ['Butcher Hero', 'Hook and Chew RPG', 'Бутчер Хиро'];

test('finds a fresh nested reply in a previously known Reddit thread outside the game subreddit', async () => {
  const permalink = '/r/MobileGaming/comments/abc123/tower_reset/';
  const title = 'Hook and Chew RPG: Boss Tower chest after reset';
  const rootDate = '2026-11-18T07:00:00Z';
  const replyDate = '2026-12-08T01:00:00Z';
  const rootText = 'The chest was missing after I changed my equipment.';
  const replyText = 'Resetting the tower brought it back with the same equipment.';
  const root = { kind: 't3', data: {
    name: 't3_abc123', permalink, title, created_utc: Date.parse(rootDate) / 1000, author: 'early_player', selftext: rootText,
  } };
  const replies = listing({ kind: 't1', data: {
    permalink: `${permalink}old1/`, link_id: 't3_abc123', author: 'early_player', created_utc: Date.parse(rootDate) / 1000,
    body: 'I was missing the chest for two days.', replies: listing(...[replyText, 'Same here!'].map((body, index) => ({
      kind: 't1', data: { permalink: `${permalink}reply${index}/`, link_id: 't3_abc123', author: 'another_player',
        created_utc: Date.parse(replyDate) / 1000, body, replies: '' },
    }))),
  } });
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/search.json') return Response.json(listing());
    if (url.pathname === '/r/ButcherHero_HooknChew/comments.json') return Response.json(listing());
    if (url.pathname === '/comments/abc123.json') return Response.json([listing(root), replies]);
    if (url.pathname === '/comments/def456.json') return new Response(null, { status: 403 });
    throw new Error(`Unexpected request: ${url}`);
  });

  const [items, checks] = await buildCollect('live', { aliases, game_sites: [] }, '')(since, [], [
    `${redditUrl}${permalink}`, `https://old.reddit.com${permalink}?utm_source=test`,
    `${redditUrl}/comments/def456/`, 'https://example.net/r/MobileGaming/comments/gh789/ignored/',
    `${redditUrl}/r/MobileGaming/comments/jkl789/slug/reply99/`,
  ]);

  expect(items).toEqual([expect.objectContaining({
    published_at: replyDate, title, text: replyText, account: 'another_player',
    url: `${redditUrl}${permalink}reply0/`, thread_url: `${redditUrl}${permalink}`,
    links: [{ url: `${redditUrl}${permalink}`, title, text: rootText, author: 'early_player', published_at: rootDate }],
  })]);
  expect(checks).toContainEqual(expect.objectContaining({ name: 'Reddit', status: 'partial', detail: expect.stringContaining('HTTP 403') }));
  const requests = fetch.mock.calls.map(([input]) => new URL(String(input)));
  expect(requests.map((url) => url.pathname).sort()).toEqual([
    '/comments/abc123.json', '/comments/def456.json', '/r/ButcherHero_HooknChew/comments.json', '/search.json',
  ]);
  expect(requests.find((url) => url.pathname === '/search.json')?.searchParams.get('q'))
    .toBe('"Butcher Hero" OR "Hook and Chew RPG" OR "Бутчер Хиро" OR (Butcher Hero Boss Tower)');
  expect(requests.find((url) => url.pathname === '/comments/abc123.json')?.searchParams.get('sort')).toBe('new');
});

test('bounds OAuth requests for known Reddit threads and reports an incomplete comment tree', async () => {
  process.env.REDDIT_CLIENT_ID = 'test-client';
  process.env.REDDIT_CLIENT_SECRET = 'test-secret';
  let inFlight = 0;
  let peak = 0;
  const ids = Array.from({ length: 14 }, (_, index) => `article${index}`);
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/access_token') return Response.json({ access_token: 'reddit-token' });
    if (url.pathname === '/search') return Response.json(listing());
    const id = url.pathname.split('/').pop();
    if (!id || !ids.includes(id)) throw new Error(`Unexpected request: ${url}`);
    inFlight++;
    peak = Math.max(peak, inFlight);
    await new Promise<void>((resolve) => setImmediate(resolve));
    inFlight--;
    const root = { kind: 't3', data: { name: `t3_${id}`, permalink: `/comments/${id}/`, title: 'Butcher Hero' } };
    const replies = id === ids[0] ? listing({ kind: 'more', data: { children: ['comment1'] } }) : listing();
    return Response.json([listing(root), replies]);
  });

  const [items, checks] = await buildCollect('live', { game_sites: [], reddit_subreddits: [] }, '')(
    since, [], ids.map((id) => `${redditUrl}/r/MobileGaming/comments/${id}/`),
  );

  expect(items).toEqual([]);
  const reddit = checks.find(({ name }) => name === 'Reddit');
  expect(reddit?.status).toBe('partial');
  expect(reddit?.detail).toContain('12 из 14 веток');
  expect(reddit?.detail).toContain('ветка article0: дерево комментариев получено частично');
  const requests = fetch.mock.calls.filter(([input]) => new URL(String(input)).pathname.startsWith('/comments/'));
  expect(requests.map(([input]) => new URL(String(input)).pathname)).toEqual(ids.slice(0, 12).map((id) => `/comments/${id}`));
  expect(peak).toBe(3);
  for (const [input, init] of requests) {
    expect(new URL(String(input)).hostname).toBe('oauth.reddit.com');
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer reddit-token');
  }
});

test('finds a recent X reply from another player when the known root is older than seven days', async () => {
  process.env.X_BEARER_TOKEN = 'test';
  const start = new Date(Date.now() - 86400 * 1000);
  const rootDate = new Date(start.valueOf() - 10 * 86400 * 1000).toISOString();
  const replyDate = new Date(start.valueOf() + 3600 * 1000).toISOString();
  const root = { id: '123', author_id: '71', text: 'Butcher Hero: how do I open the chest?', created_at: rootDate };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.hostname === 'www.reddit.com') return Response.json(listing());
    expect(url.hostname).toBe('api.x.com');
    const query = url.searchParams.get('query');
    if (query?.startsWith('(')) {
      expect(query).toBe('("Butcher Hero" OR "Hook and Chew RPG" OR "Бутчер Хиро" OR ("Butcher Hero" ("Boss Tower" OR "Soul Tree")))');
      return Response.json({ meta: { result_count: 0 } });
    }
    expect(query).toBe('conversation_id:123');
    return Response.json({
      data: [root, {
        id: '124', author_id: '72', text: 'I unlocked it after the tower reset.',
        created_at: replyDate, conversation_id: '123', referenced_tweets: [{ type: 'replied_to', id: '123' }],
      }],
      meta: { result_count: 2 },
      includes: { tweets: [root], users: [{ id: '71', username: 'earlier' }, { id: '72', username: 'later' }] },
    });
  });

  const [items, checks] = await buildCollect('live', { aliases, game_sites: [], reddit_subreddits: [] }, '')(start, ['123']);
  expect(items).toEqual([expect.objectContaining({
    url: 'https://x.com/later/status/124', thread_url: 'https://x.com/i/web/status/123', account: 'later',
    published_at: replyDate.replace(/\.\d{3}Z$/u, 'Z'), links: [expect.objectContaining({
      url: 'https://x.com/i/web/status/123', text: root.text, author: 'earlier', published_at: rootDate.replace(/\.\d{3}Z$/u, 'Z'),
    })],
  })]);
  expect(checks).toContainEqual(expect.objectContaining({ name: 'X', status: 'ok' }));
});

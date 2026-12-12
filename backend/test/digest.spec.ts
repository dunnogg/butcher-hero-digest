import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  QuotaExceeded, SummaryError, type AnalyzeEditorial, type Collect, type Config, type Material, type SourceCheck, type Summarize,
} from '../src/contracts';
import { Digest, RunBusy } from '../src/digest';
import { canonicalUrl, evidenceLinks } from '../src/evidence';
import { fingerprint } from '../src/materials';
import { dueDate } from '../src/time';

const day = '2026-12-10';
const tomorrow = '2026-12-11';
const checked: SourceCheck[] = [{ name: 'Reddit', status: 'ok', detail: '' }];
const config: Config = {
  timezone: 'Europe/Moscow',
  demo_date: day,
  aliases: ['Butcher Hero', 'Герой Мясник'],
  excluded_terms: ['Butcher Hero VR'],
  official_domains: ['multicastgames.com'],
  official_accounts: { '*': ['Multicast Games'], X: ['multicast_games'] },
  official_url_prefixes: ['https://store.steampowered.com/news/app/4744010/'],
  topics: { tower: ['tower difficulty', 'сложность башни'] },
};

function material(url: string, fields: Partial<Material> = {}): Material {
  return {
    url, source: 'Reddit', title: 'Butcher Hero: первый забег',
    text: 'Текст автора', kind: 'discussion', author: 'player',
    content_level: 'full', published_at: day + 'T10:00:00Z', ...fields,
  };
}

const summarize: Summarize = async ([first]) => ({
  title: first.title, summary: first.text || 'По заголовку',
});

describe('digest', () => {
  let directory: string;
  let path: string;
  let items: Material[];
  let statuses: SourceCheck[];
  let collect: Collect;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'butcher-digest-'));
    path = join(directory, 'saved.sqlite3');
    items = [];
    statuses = checked;
    collect = async () => [items, statuses];
  });

  afterEach(() => rmSync(directory, { recursive: true, force: true }));

  test('excludes studio channels, an official mirror, and a bare official repost', async () => {
    const body = 'Studio confirms that new swords are available in Butcher Hero today.';
    const official = 'https://store.steampowered.com/news/app/4744010/view/5';
    const independent = 'https://independent.example/multicastgames';
    items = [
      material('https://mirror.example/announcement', { text: body }),
      material(official, { text: body }),
      material('https://news.multicastgames.com/announcement'),
      material('https://twitter.com/Multicast_Games/status/9'),
      material('https://site.example/studio-hosted', { author: 'Multicast Games' }),
      material('https://reddit.com/r/hero/comments/abc', { target_url: official, text: '' }),
      material(independent),
      material('https://elsewhere.example/same-name', { title: 'Butcher Hero VR' }),
    ];
    const release = await new Digest(path, 'live', collect, summarize, config).run(day);
    expect(release.cards.map(card => card.links[0].url)).toEqual([independent]);
  });

  test('keeps an independent review of the official announcement with its addition', async () => {
    const official = 'https://multicastgames.com/announcement';
    const review = 'https://authors.example/own-review';
    items = [
      material(official),
      material(review, { kind: 'review', text: 'Автор сравнил урон до и после патча.', links: [{ url: official }] }),
    ];
    const digest = new Digest(path, 'live', collect, async () => ({
      title: 'Изменения урона', summary: 'Автор проверил две сборки.',
      addition: 'Сравнение урона на практике.',
    }), config);
    const release = await digest.run(day);
    expect(release.cards).toHaveLength(1);
    expect(release.cards[0]).toMatchObject({
      kind: 'review', addition: 'Сравнение урона на практике.',
      links: [{ url: review }, { url: official }],
    });
  });

  test('summarizes videos, reviews and snippets quoting the official text despite a mistaken mirror plan', async () => {
    const text = 'Butcher Hero patch changes several Tower encounters and restores the missing seasonal chest. The developers also restored all missing rewards from last Friday.';
    const official = material('https://multicastgames.com/patch', { kind: 'news', text });
    const video = material('https://www.youtube.com/watch?v=Ab1dEf3G_h-', {
      title: 'Butcher Hero: тест на старой и новой сборке', source: 'YouTube', kind: 'video', content_level: 'excerpt', text,
    });
    const review = material('https://authors.example/review', { kind: 'review', text });
    const snippet = material('https://blog.example/trials', { kind: 'article', content_level: 'excerpt', text });
    const mirror = material('https://other.example/repost', { kind: 'news', text });
    items = [official, video, review, snippet, mirror];
    const summarizeOnce = jest.fn(summarize);
    const digest = new Digest(path, 'live', collect, summarizeOnce, config, undefined, async candidates => ({
      groups: [], mirrors: candidates.map((_, candidate) => ({ candidate, official: 0 })),
    }));
    const first = await digest.run(day);
    expect(first.cards.map(card => card.links[0].url)).toEqual([video.url, review.url, snippet.url]);
    expect(summarizeOnce).toHaveBeenCalledWith([video]);
    expect((await digest.run(day)).cards).toEqual(first.cards);
  });

  test.each(['video', 'excerpt'] as const)('does not use a historical %s fingerprint as proof of a copied article', async (kind) => {
    const text = 'Butcher Hero patch changes several Tower encounters and restores the missing seasonal chest. The developers also restored all missing rewards from last Friday.';
    const earlier = material('https://author.example/first', {
      kind: kind === 'video' ? 'video' : 'article', content_level: kind === 'video' ? 'full' : 'excerpt', text,
    });
    items = [earlier];
    const digest = new Digest(path, 'live', collect, summarize, config);
    expect((await digest.run(day)).cards).toHaveLength(1);
    const db = new DatabaseSync(path);
    try {
      // Earlier archive versions indexed descriptions and excerpts at the same level as full publications.
      db.prepare('UPDATE items SET fingerprint = ? WHERE item_key = ?').run(fingerprint(earlier), canonicalUrl(earlier.url));
    } finally {
      db.close();
    }

    const next = material('https://news.example/complete', { kind: 'article', text, published_at: tomorrow + 'T09:00:00Z' });
    items = [next, { ...next, url: 'https://news.example/complete-copy' }];
    const release = await digest.run(tomorrow);
    expect(release.cards.map(card => card.links[0].url)).toEqual([next.url]);
  });

  test('uses archived official evidence for paraphrases and preserves a review containing the announcement', async () => {
    const official = 'https://multicastgames.com/tower-patch';
    const nearCopy = 'https://news.example/patch';
    const mirror = 'https://mirror.example/patch';
    const review = 'https://authors.example/tower-review';
    const report = 'https://reddit.com/r/hero/comments/abc/';
    const body = 'В обновлении Butcher Hero изменили порядок появления противников на нижних этажах башни и добавили новые награды за зачистку этажей без потери здоровья. Автоматические сохранения теперь срабатывают перед входом на очередной этаж.';
    const analyze = jest.fn<ReturnType<AnalyzeEditorial>, Parameters<AnalyzeEditorial>>(async (candidates, originals) => {
      expect(originals).toMatchObject([{ url: official, text: body }]);
      expect(candidates.map(item => item.url)).toEqual([mirror, review, report]);
      return { groups: [], mirrors: [{ candidate: 0, official: 2 }, { candidate: 0, official: 0 }] };
    });
    const digest = new Digest(path, 'live', collect, summarize, config, undefined, analyze);
    items = [material(official, { text: body })];
    expect(await digest.run(day)).toMatchObject({ status: 'ok', cards: [], ai: { status: 'idle' } });

    const published_at = tomorrow + 'T09:00:00Z';
    items = [
      material(nearCopy, { text: `${body.replace('противников', 'противнников')} Читайте далее.`, published_at }),
      material(mirror, { text: 'Создатели Butcher Hero перенастроили врагов и награждают за прохождение этажей без урона. Игра сохраняется перед переходом.', published_at }),
      material(review, { kind: 'review', text: `${body} Я сравнил три сборки до патча и после него.`, published_at }),
      material(report, { text: `${body} Не работает.`, published_at }),
    ];
    const reopened = new Digest(path, 'live', collect, summarize, config, undefined, analyze);
    const release = await reopened.run(tomorrow);
    expect(release.cards).toMatchObject([{ kind: 'review', links: [{ url: review }] }, { links: [{ url: report }] }]);
    expect((await reopened.run(tomorrow)).cards).toEqual(release.cards);
    expect(analyze).toHaveBeenCalledTimes(1);
  });

  test('matches configured internationalized studio domains, subdomains and independent game hosts', async () => {
    const guide = 'https://игры.рф/гайд';
    const independent = 'https://independent.example/review';
    items = [
      material('https://студия.рф/новость'),
      material(new URL('https://новости.студия.рф/анонс').href),
      material(guide, { title: 'Как пройти башню' }),
      material(independent),
    ];
    const digest = new Digest(path, 'live', collect, summarize, {
      ...config, official_domains: [' WWW.СТУДИЯ.РФ. ', 'independent.example/path'], game_hosts: ['игры.рф'],
    });
    const release = await digest.run(day);
    expect(release.cards.map(card => card.links[0].url).sort()).toEqual([guide, independent].sort());
  });

  test('reopens the archive and deduplicates URL aliases across runs and days', async () => {
    items = [material('https://www.reddit.com/r/hero/comments/a1/post/')];
    const digest = new Digest(path, 'live', collect, summarize, config);
    const first = await digest.run(day);
    items = [material('https://old.reddit.com/r/hero/comments/a1/edited/?utm_source=feed')];
    const reopened = new Digest(path, 'live', collect, summarize, config);
    expect((await reopened.run(day)).cards).toEqual(first.cards);
    items[0].published_at = tomorrow + 'T10:00:00Z';
    expect((await reopened.run(tomorrow)).cards).toEqual([]);
    expect(reopened.state(day).release?.cards).toEqual(first.cards);
  });

  test.each([false, true])('retains the Python archive card for encoded URLs (pending alias: %s)', async (pendingAlias) => {
    const url = 'https://игры.рф/гайд';
    const encoded = new URL(url).href.replace(/%[A-F0-9]{2}/g, hex => hex.toLowerCase());
    items = [material(url)];
    const first = await new Digest(path, 'live', collect, summarize, config).run(day);
    const db = new DatabaseSync(path);
    try {
      // Python kept the original Unicode hostname and path in the primary key.
      const historicalId = 'c95aa56e99d704867597';
      first.cards[0].id = historicalId;
      db.prepare('UPDATE items SET item_key = ?, card_id = ?').run('игры.рф/гайд?', historicalId);
      db.prepare('UPDATE releases SET payload = ?').run(JSON.stringify(first));
      if (pendingAlias) {
        db.prepare('INSERT INTO items (mode, item_key, first_seen, payload) VALUES (?, ?, ?, ?)')
          .run('live', canonicalUrl(url), day, JSON.stringify(material(encoded)));
      }
      db.exec('PRAGMA user_version = 0');
    } finally {
      db.close();
    }

    items = [material(encoded), material(url)];
    const migrated = new Digest(path, 'live', collect, summarize, config);
    expect(migrated.state(day).release).toEqual(first);
    expect((await migrated.run(day)).cards).toEqual(first.cards);
    items = [material(encoded, { published_at: tomorrow + 'T09:00:00Z' })];
    expect((await migrated.run(tomorrow)).cards).toEqual([]);
  });

  test('preserves previous cards and retries persisted pending items after a quota failure', async () => {
    const original = 'https://example.com/previous';
    const pending = 'https://site.example/pending';
    items = [material(original)];
    const digest = new Digest(path, 'live', collect, summarize, config);
    const published = await digest.run(day);
    items = [material(pending)];
    const limited = new Digest(path, 'live', collect, async () => {
      throw new QuotaExceeded('Суточная квота');
    }, config);
    expect(await limited.run(day)).toMatchObject({
      status: 'partial', ai: { status: 'quota', detail: 'Суточная квота' }, cards: published.cards,
    });
    items = [];
    expect((await digest.run(tomorrow)).cards.map(card => card.links[0].url)).toEqual([pending]);
    expect(digest.state(day).release?.cards).toEqual(published.cards);
  });

  test('retries editorial quota without publishing unreviewed materials or replacing the saved release', async () => {
    const original = 'https://example.com/published';
    const pending = 'https://site.example/next';
    const summarizeOnce = jest.fn(summarize);
    const analyze = jest.fn<ReturnType<AnalyzeEditorial>, Parameters<AnalyzeEditorial>>(async () => ({ groups: [], mirrors: [] }));
    const digest = new Digest(path, 'live', collect, summarizeOnce, config, undefined, analyze);
    items = [material(original)];
    const published = await digest.run(day);
    items = [material(pending)];
    analyze.mockRejectedValueOnce(new QuotaExceeded('Суточная квота'));
    expect(await digest.run(day)).toMatchObject({
      status: 'partial', ai: { status: 'quota', detail: 'Суточная квота' }, cards: published.cards,
    });
    expect(summarizeOnce).toHaveBeenCalledTimes(1);

    items = [];
    expect((await digest.run(tomorrow)).cards).toMatchObject([{ links: [{ url: pending }] }]);
    expect(digest.state(day).release?.cards).toEqual(published.cards);
    await digest.run(tomorrow);
    expect(analyze).toHaveBeenCalledTimes(3);
    expect(summarizeOnce).toHaveBeenCalledTimes(2);
  });

  test('marks a release incomplete after an editorial error with no saved cards', async () => {
    items = [material('https://authors.example/test')];
    const summarizeOnce = jest.fn(summarize);
    const digest = new Digest(path, 'live', collect, summarizeOnce, config, undefined, async () => {
      throw new SummaryError();
    });
    expect(await digest.run(day)).toMatchObject({ status: 'partial', ai: { status: 'unavailable' }, cards: [] });
    expect(summarizeOnce).not.toHaveBeenCalled();
  });

  test('publishes the healthy groups when one summary fails validation', async () => {
    const first = material('https://example.com/invalid');
    const second = material('https://example.com/valid');
    items = [first, second];
    const digest = new Digest(path, 'live', collect, async (group) => {
      if (group[0].url === first.url) throw new SummaryError();
      return summarize(group);
    }, config);
    expect(await digest.run(day)).toMatchObject({
      status: 'partial', ai: { status: 'unavailable' }, cards: [{ links: [{ url: second.url }] }],
    });
  });

  test('reports failed collection instead of a verified empty issue', async () => {
    statuses = [{ name: 'YouTube', status: 'unavailable', detail: 'Нет ответа' }];
    const digest = new Digest(path, 'live', collect, summarize, config);
    expect(await digest.run(day)).toMatchObject({ status: 'failed', cards: [], sources: statuses });
  });

  test('merges bilingual topics across sources and indexes only collector evidence', async () => {
    const reddit = 'https://reddit.com/r/hero/comments/abc/';
    const x = 'https://x.com/player/status/3';
    items = [
      material(reddit, { title: 'Butcher Hero tower difficulty' }),
      material(x, { source: 'X', title: 'Герой Мясник: сложность башни' }),
    ];
    const digest = new Digest(path, 'live', collect, async (group) => ({
      ...await summarize(group),
      claims: [
        { kind: 'report', text: 'Жалоба', link_ids: [1, 21, -1, 1] },
        { kind: 'observation', text: 'Без источника', link_ids: [3] },
      ],
    }), config);
    expect((await digest.run(day)).cards).toMatchObject([{
      links: [{ url: reddit }, { url: x }],
      claims: [{ kind: 'report', text: 'Жалоба', link_ids: [1] }],
    }]);
  });

  test('adds differently titled evidence across platforms under the first card ID', async () => {
    const reddit = 'https://reddit.com/r/hero/comments/abc/';
    const x = 'https://x.com/player/status/3';
    const otherReddit = 'https://old.reddit.com/r/hero/comments/def/';
    const analyze = jest.fn<ReturnType<AnalyzeEditorial>, Parameters<AnalyzeEditorial>>();
    analyze.mockResolvedValueOnce({ groups: [], mirrors: [] });
    const digest = new Digest(path, 'live', collect, summarize, config, undefined, analyze);
    items = [material(reddit, { title: 'Butcher Hero: кто пережил переход на третий этаж?' })];
    const first = await digest.run(day);

    items = [
      material(otherReddit, { source: 'Unreliable label', title: 'Butcher Hero: три места для улучшений' }),
      material(x, { source: 'X', title: 'Butcher Hero: резкий скачок числа врагов после лестницы' }),
    ];
    analyze.mockResolvedValueOnce({ groups: [[0, 7], [0, 2], [2, 1, 1]], mirrors: [] });
    const second = await digest.run(day);
    expect(second.cards).toMatchObject([
      { id: first.cards[0].id, links: [{ url: reddit }, { url: x }] },
      { links: [{ url: otherReddit }] },
    ]);
    expect((await digest.run(day)).cards).toEqual(second.cards);
    expect(analyze).toHaveBeenCalledTimes(2);
  });

  test('marks only referenced video evidence as watched', async () => {
    const video = 'https://youtu.be/abcd1234ABC';
    const page = 'https://authors.example/notes';
    const reddit = 'https://reddit.com/r/hero/comments/screen/';
    items = [
      material(video, { source: 'YouTube', kind: 'video', content_level: 'title', links: [{ url: page, content_level: 'excerpt' }] }),
      material(reddit, { content_level: 'title' }),
    ];
    const digest = new Digest(path, 'live', collect, async () => ({
      title: 'Разбор ролика', summary: 'Автор показывает прохождение.', video_link_ids: [0, 1, 2, 3, -1, 0],
    }), config, undefined, async () => ({ groups: [[0, 1]], mirrors: [] }));
    const release = await digest.run(day);
    expect(release.cards).toMatchObject([{
      content_level: 'full', links: [
        { url: video, content_level: 'full', content_basis: 'video' },
        { url: page, content_level: 'excerpt' },
        { url: reddit, content_level: 'title' },
      ],
    }]);
    expect(release.cards[0].links.slice(1).map(link => link.content_basis)).toEqual([undefined, undefined]);
  });

  test('publishes a fresh Reddit reply with the stored old thread as context', async () => {
    const parent = 'https://www.reddit.com/r/hero/comments/a1/tower/';
    const reply = 'https://www.reddit.com/r/hero/comments/a1/tower/b2/';
    items = [material(parent)];
    const followReplies: Collect = async (_since, _xThreads, redditThreads) => [
      items.filter(item => item.url !== reply || redditThreads?.includes(parent)), statuses,
    ];
    const digest = new Digest(path, 'live', followReplies, summarize, config);
    const initial = await digest.run(day);
    items = [material(reply, { title: 'Новый аргумент', published_at: tomorrow + 'T10:00:00Z' })];
    const followup = await digest.run(tomorrow);
    expect(followup.cards).toMatchObject([{ links: [{ url: reply }, { url: parent }] }]);
    expect(followup.cards[0].id).not.toBe(initial.cards[0].id);
  });

  test.each(['Reddit', 'X'])('reports limited coverage of %s threads on the next run', async (limitedSource) => {
    const sources: SourceCheck[] = ['Reddit', 'X', 'YouTube'].map(name => ({ name, status: 'ok', detail: 'поиск проверен' }));
    const otherSource = limitedSource === 'X' ? 'Reddit' : 'X';
    for (const source of ['Reddit', 'X']) {
      const count = source === limitedSource ? 11 : 10;
      for (let index = 0; index < count; index++) {
        const id = 100 + index;
        const root = source === 'X' ? `https://x.com/player/status/${id}` : `https://www.reddit.com/comments/${id}/slug/`;
        items.push(material(root, { source }));
        const reply = source === 'X' ? `https://x.com/friend/status/9${id}` : `${root}reply/`;
        items.push(material(reply, { source, thread_url: root }));
      }
    }
    const fetch = jest.fn<ReturnType<Collect>, Parameters<Collect>>(async () => [items, sources]);
    const digest = new Digest(path, 'live', fetch, summarize, config);
    expect((await digest.run(day)).status).toBe('ok');
    items = [];
    for (let attempt = 0; attempt < 2; attempt++) {
      const release = await digest.run(tomorrow);
      expect(release).toMatchObject({ status: 'partial', cards: [] });
      expect(release.sources).toContainEqual({
        name: limitedSource, status: 'partial', detail: expect.stringMatching(/поиск проверен.*только 10/),
      });
      for (const name of [otherSource, 'YouTube']) {
        expect(release.sources).toContainEqual({ name, status: 'ok', detail: 'поиск проверен' });
      }
      const [, xRoots, redditRoots] = fetch.mock.lastCall!;
      expect(xRoots).toHaveLength(10);
      expect(redditRoots).toHaveLength(10);
    }
    expect((await digest.run('2026-12-24')).status).toBe('ok');
  });

  test('carries known X roots into future collection and isolates unrelated replies', async () => {
    const parent = 'https://x.com/player/status/101';
    const reply = 'https://x.com/friend/status/103';
    const xCollect: Collect = async (_since, threadIds) => [threadIds?.includes('101')
      ? [
        material(reply, { source: 'X', title: 'Новый аргумент', thread_url: parent, published_at: tomorrow + 'T10:00:00Z' }),
        material('https://x.com/elsewhere/status/202', {
          source: 'X', title: 'Чужой ответ', thread_url: 'https://x.com/elsewhere/status/201',
          published_at: tomorrow + 'T10:00:00Z',
        }),
      ]
      : [material(parent, { source: 'X' })], checked];
    const digest = new Digest(path, 'live', xCollect, summarize, config);
    await digest.run(day);
    expect((await digest.run(tomorrow)).cards).toMatchObject([{ links: [{ url: reply }, { url: parent }] }]);
  });

  test('reserves one writer while state continues returning the committed release', async () => {
    items = [material('https://example.com/first')];
    const reader = new Digest(path, 'live', collect, summarize, config);
    const before = await reader.run(day);
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    const writer = new Digest(path, 'live', async () => { await pending; return [items, checked]; }, summarize, config);
    const run = writer.run(day);
    try {
      expect(reader.state(day).release).toEqual(before);
      expect(() => reader.run(day)).toThrow(RunBusy);
    } finally {
      resume();
      await run;
    }
  });

  test('uses the configured demo day and excludes material past its timezone cutoff', async () => {
    const demo: Collect = async (since) => [
      [material('https://example.com/historical', { text: since.toISOString() }),
        material('https://example.com/future', { published_at: tomorrow + 'T01:00:00Z' })],
      [{ name: 'Reddit', status: 'fixture', detail: '' }],
    ];
    const analyze = jest.fn<ReturnType<AnalyzeEditorial>, Parameters<AnalyzeEditorial>>();
    const digest = new Digest(path, 'demo', demo, summarize, config, undefined, analyze);
    expect(await digest.run()).toMatchObject({
      date: day, status: 'ok', ai: { status: 'fixture' },
      cards: [{ links: [{ url: 'https://example.com/historical' }], summary: '2026-12-09T21:00:00.000Z' }],
    });
    expect(analyze).not.toHaveBeenCalled();
  });
});

test('canonical identities keep platform reply IDs and ignore URL trackers', () => {
  expect(canonicalUrl('https://old.reddit.com/r/hero/comments/AbC/tower/B23/?utm_source=f')).toBe('reddit:abc:b23');
  expect(canonicalUrl('https://twitter.com/player/status/109?ref_src=search')).toBe('x:109');
  expect(canonicalUrl('http://www.example.com/post/?b=~&utm_medium=a&a=hello%20world')).toBe('example.com/post?a=hello+world&b=~');
  expect(canonicalUrl('https://user:pass@example.com/')).toBeNull();
});

test('keeps first evidence order, removes unsafe URLs and preserves comment links', () => {
  const video = 'https://youtu.be/abcd?si=tracker';
  const comment = 'https://www.youtube.com/watch?v=abcd&lc=comment';
  const links = evidenceLinks([
    material(video, { content_level: 'title', links: [{ url: 'javascript:alert(1)' }, { url: comment }] }),
    material('https://www.youtube.com/watch?v=abcd'),
  ]);
  expect(links).toMatchObject([{ url: video, content_level: 'title' }, { url: comment }]);
});

test('only schedules a missing local date after the configured local time', () => {
  const schedule = { hour: 9, minute: 5, timezone: 'Europe/Moscow' };
  expect(dueDate(new Date('2026-12-10T06:04:59Z'), schedule, null)).toBeNull();
  expect(dueDate(new Date('2026-12-10T06:06:00Z'), schedule, '2026-12-09')).toBe(day);
  expect(dueDate(new Date('2026-12-10T14:00:00Z'), schedule, day)).toBeNull();
});

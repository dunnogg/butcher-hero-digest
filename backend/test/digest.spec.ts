import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { QuotaExceeded, SummaryError, type Collect, type Config, type Material, type SourceCheck, type Summarize } from '../src/contracts';
import { Digest, RunBusy } from '../src/digest';
import { canonicalUrl, evidenceLinks } from '../src/evidence';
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

  test('publishes a fresh Reddit reply with the stored old thread as context', async () => {
    const parent = 'https://www.reddit.com/r/hero/comments/a1/tower/';
    const reply = 'https://www.reddit.com/r/hero/comments/a1/tower/b2/';
    items = [material(parent)];
    const digest = new Digest(path, 'live', collect, summarize, config);
    const initial = await digest.run(day);
    items = [material(reply, { title: 'Новый аргумент', published_at: tomorrow + 'T10:00:00Z' })];
    const followup = await digest.run(tomorrow);
    expect(followup.cards).toMatchObject([{ links: [{ url: reply }, { url: parent }] }]);
    expect(followup.cards[0].id).not.toBe(initial.cards[0].id);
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
    const digest = new Digest(path, 'demo', demo, summarize, config);
    expect(await digest.run()).toMatchObject({
      date: day, status: 'ok', ai: { status: 'fixture' },
      cards: [{ links: [{ url: 'https://example.com/historical' }], summary: '2026-12-09T21:00:00.000Z' }],
    });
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

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Material, Summary } from '../src/contracts';
import { Digest } from '../src/digest';
import { buildSummarize } from '../src/integrations/summary';

const day = '2026-12-10';
const tower: Material = {
  url: 'https://example.net/tower', source: 'example.net', title: 'Butcher Hero: Tower guide',
  published_at: `${day}T12:00:00Z`, kind: 'guide', content_level: 'full',
  text: 'Players recommend changing equipment before fighting at the tower.',
};
const rewards: Material = {
  url: 'https://example.net/rewards', source: 'example.net', title: 'Butcher Hero: Seasonal rewards',
  published_at: `${day}T10:00:00Z`, kind: 'article', content_level: 'full',
  text: 'The author compared rewards for two seasonal challenges.',
};
const towerRussian: Summary = {
  title: 'Tower guide', summary: 'Игроки обсуждают сложность башни и советуют сменить снаряжение перед боем.',
};
const towerUkrainian: Summary = {
  ...towerRussian, summary: 'Гравці обговорюють складність вежі та радять змінити спорядження перед боєм.',
};
const rewardsRussian: Summary = {
  title: 'Seasonal rewards', summary: 'Автор сравнил награды за два сезонных испытания.',
};

function reply(value: Summary): Response {
  return Response.json({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(value) } }] });
}

function requestedUrls(request: jest.SpiedFunction<typeof fetch>): string[][] {
  return request.mock.calls.map(([, init]) => {
    const { messages } = JSON.parse(String(init?.body));
    const { sources } = JSON.parse(messages[1].content) as { sources: Pick<Material, 'url'>[] };
    return sources.map(source => source.url);
  });
}

describe('live digest language validation', () => {
  const originalKey = process.env.OPENROUTER_API_KEY;
  let directory: string;
  let request: jest.SpiedFunction<typeof fetch>;

  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'digest-language-'));
    process.env.OPENROUTER_API_KEY = 'test';
    request = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected OpenRouter request'));
  });

  afterEach(() => {
    jest.restoreAllMocks();
    if (originalKey === undefined) delete process.env.OPENROUTER_API_KEY;
    else process.env.OPENROUTER_API_KEY = originalKey;
    rmSync(directory, { recursive: true, force: true });
  });

  function openDigest(materials: Material[]): Digest {
    const config = { timezone: 'UTC' };
    return new Digest(join(directory, 'saved.sqlite3'), 'live',
      async () => [materials, [{ name: 'example.net', status: 'ok', detail: '' }]],
      buildSummarize('live', config), config);
  }

  test('keeps a twice-rejected summary pending while publishing the independent group', async () => {
    request.mockResolvedValueOnce(reply(towerUkrainian))
      .mockResolvedValueOnce(reply(towerUkrainian))
      .mockResolvedValueOnce(reply(rewardsRussian));

    const partial = await openDigest([tower, rewards]).run(day);
    expect(partial).toMatchObject({
      status: 'partial', ai: { status: 'unavailable' },
      cards: [{ ...rewardsRussian, links: [{ url: rewards.url }] }],
    });
    expect(requestedUrls(request)).toEqual([[tower.url], [tower.url], [rewards.url]]);

    request.mockResolvedValueOnce(reply(towerRussian));
    const reopened = openDigest([]);
    const complete = await reopened.run(day);
    expect(complete).toMatchObject({
      status: 'ok', ai: { status: 'ok' },
      cards: [{ ...towerRussian, links: [{ url: tower.url }] }, partial.cards[0]],
    });
    expect((await reopened.run(day)).cards).toEqual(complete.cards);
    expect(requestedUrls(request)).toEqual([[tower.url], [tower.url], [rewards.url], [tower.url]]);
  });

  test('reports quota exhaustion from the retry after rejecting a summary by language', async () => {
    request.mockResolvedValueOnce(reply(towerUkrainian))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));

    expect(await openDigest([tower, rewards]).run(day)).toMatchObject({
      status: 'partial', ai: { status: 'quota' }, cards: [],
    });
    expect(requestedUrls(request)).toEqual([[tower.url], [tower.url]]);
  });
});

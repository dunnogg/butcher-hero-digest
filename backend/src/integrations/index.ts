import { readFile } from 'node:fs/promises';
import type { Collect, Config, Material, Mode, SourceCheck } from '../contracts';
import { checked, host, mapConcurrent, recent, sourceError, unique, type SourceResult } from './common';
import { collectReddit, collectX, collectYouTube } from './community';
import { collectBrave, collectSite } from './sites';

export { QuotaExceeded, SummaryError } from '../contracts';
export { buildAnalyzeEditorial } from './editorial';
export { buildSummarize } from './summary';

const DEFAULT_ALIASES = ['Butcher Hero', 'ButcherHero', 'Hook and Chew RPG', 'Бутчер Хиро'];
const DEFAULT_SITES = [
  'https://butcher-hero.wiki/sitemap.xml', 'https://butcherhero.wiki/sitemap.xml',
  'https://butcherhero.com/sitemap-index.xml', 'https://pup10.com/sitemap.xml',
];

async function collectDemo(since: Date, path: string): Promise<[Material[], SourceCheck[]]> {
  const fixture = JSON.parse(await readFile(path, 'utf8')) as { items: Material[]; sources?: SourceCheck[] };
  const checks = fixture.sources ?? [...new Set(fixture.items.map((item) => item.source))].sort().map(
    (name) => checked(name, 'fixture', 'сохранённые данные'),
  );
  return [fixture.items.filter((item) => recent(item.published_at, since)), checks.map((status) => ({
    ...status, status: 'fixture',
  }))];
}

export function buildCollect(mode: Mode, config: Config, fixturePath: string): Collect {
  if (mode === 'demo') return (since) => collectDemo(since, fixturePath);
  if (mode !== 'live') throw new Error(`неизвестный режим сбора: ${mode}`);
  const timeout = config.http_timeout ?? 8;
  const aliases = config.aliases?.length ? config.aliases : DEFAULT_ALIASES;
  const sites = config.game_sites ?? DEFAULT_SITES;
  const subreddits = config.reddit_subreddits ?? ['ButcherHero_HooknChew'];

  return async (since, xThreads = [], redditThreads = []) => {
    const tasks: [name: string, collect: () => Promise<SourceResult>][] = [
      ['Reddit', () => collectReddit(since, timeout, aliases, subreddits, redditThreads)],
      ['YouTube', () => collectYouTube(since, timeout, aliases)],
      ['X', () => collectX(since, timeout, aliases, xThreads)],
      ...sites.map((site): [string, () => Promise<SourceResult>] => [host(site), () => collectSite(site, since, timeout, aliases)]),
      ['Brave Search', () => collectBrave(since, timeout, aliases)],
    ];
    const results = await mapConcurrent(tasks, 12, async ([name, collect]): Promise<SourceResult> => {
      try {
        return await collect();
      } catch (error) {
        return [[], checked(name, 'unavailable', sourceError(error))];
      }
    });
    return [unique(results.flatMap(([items]) => items)), results.map(([, check]) => check)];
  };
}

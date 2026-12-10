import { load, type CheerioAPI } from 'cheerio';
import { SaxesParser } from 'saxes';
import type { ContentLevel, Material, MaterialKind } from '../contracts';
import {
  checked, fetchJson, fetchText, host, isObject, mapConcurrent, matchesGame, mechanicsQuery,
  object, parseDate, plain, report, rows, sourceError, stamp, string, UndatedPage, unique, webUrl,
  withQuery, MAX_PAGES, type JsonObject, type SourceResult,
} from './common';

const WIKI_DOMAINS = new Set(['butcher-hero.wiki', 'butcherhero.wiki', 'butcherhero.com']);
const MAX_SITE_PAGES = 100;
const IGNORED = 'script,style,nav,footer,noscript';

function articleKind(title: string, url: URL, domain: string): MaterialKind {
  const text = `${title} ${url.pathname}`.toLowerCase();
  if (/review|обзор/u.test(text)) return 'review';
  if (/guide|walkthrough|гайд|руководство/u.test(text) || WIKI_DOMAINS.has(domain)) {
    return /\/news\/|\/changelog\//u.test(text) ? 'news' : 'guide';
  }
  return /patch notes|\/news\/|\/changelog\/|новости/u.test(text) ? 'news' : 'article';
}

function article(url: string, title: string, text: string, author: string, date: Date, options: {
  level?: ContentLevel; updated?: boolean;
} = {}): Material {
  const parsed = webUrl(url);
  if (!parsed) throw new Error('некорректная ссылка публикации');
  const source = host(url);
  return {
    source, kind: articleKind(title, parsed, source), title, url, author: author || source,
    publisher_url: `${parsed.protocol}//${source}`, published_at: stamp(date), text: text.slice(0, 4500),
    content_level: text ? options.level ?? 'excerpt' : 'title', ...(options.updated ? { date_basis: 'updated' } : {}),
  };
}

function articleSchemas(value: unknown): JsonObject[] {
  if (Array.isArray(value)) return value.flatMap(articleSchemas);
  if (!isObject(value)) return [];
  const types = Array.isArray(value['@type']) ? value['@type'] : [value['@type']];
  const articleType = types.some((type) => /(?:Article|Posting|Review|WebPage)$/u.test(string(type)));
  return [...(articleType ? [value] : []), ...articleSchemas(value['@graph'])];
}

function schemaAuthor(value: unknown): string {
  if (Array.isArray(value)) return value.map(schemaAuthor).filter(Boolean).join(', ');
  return isObject(value) ? string(value.name) : string(value);
}

function firstDate(values: unknown[]): Date | null {
  for (const value of values) {
    const date = parseDate(value);
    if (date) return date;
  }
  return null;
}

function contentText($: CheerioAPI, selector: string): string {
  const nodes = $(selector).filter((_, node) => !$(node).parents(`${selector},${IGNORED}`).length).toArray().reverse();
  const words: string[] = [];
  while (nodes.length) {
    const node = nodes.pop()!;
    for (const child of $(node).contents().toArray().reverse()) {
      if (child.type === 'text' || !$(child).is(IGNORED)) nodes.push(child);
    }
    if (node.type === 'text') words.push(node.data);
  }
  return plain(words.join(' '));
}

async function sitePage(url: string, hint: Date | null, since: Date, timeout: number): Promise<Material | null> {
  const response = await fetchText(url, timeout);
  const $ = load(response.body);
  const meta = new Map<string, string>();
  $('meta').each((_, node) => {
    const attrs = $(node);
    const key = (attrs.attr('property') || attrs.attr('name') || attrs.attr('itemprop'))?.toLowerCase();
    const value = attrs.attr('content');
    if (key && value && !meta.has(key)) meta.set(key, value);
  });
  const schemas = $('script[type="application/ld+json"]').toArray().flatMap((node) => {
    try { return articleSchemas(JSON.parse($(node).text())); } catch { return []; }
  });
  const times = $('main time[datetime], article time[datetime]').toArray().map((node) => ({
    date: $(node).attr('datetime'), property: $(node).attr('itemprop')?.toLowerCase(),
  }));
  const metaDate = (key: string, field: string) => firstDate([
    meta.get(key), meta.get(field.toLowerCase()), ...schemas.map((row) => row[field]),
    ...times.filter(({ property }) => property === field.toLowerCase()).map(({ date }) => date),
  ]);
  const published = metaDate('article:published_time', 'datePublished');
  let updated = metaDate('article:modified_time', 'dateModified');
  if (!updated && WIKI_DOMAINS.has(host(url))) updated = times.length === 1 ? parseDate(times[0].date) : hint;
  const date = published || updated;
  if (!date) throw new UndatedPage();
  if (date < since) return null;

  const title = plain(meta.get('og:title') || $('title').first().text());
  if (!title) throw new Error('игровая страница не содержит заголовка');
  const body = contentText($, 'main,article');
  const excerpt = plain(meta.get('description') || meta.get('og:description'));
  const author = plain(meta.get('author') || schemas.map((row) => schemaAuthor(row.author)).find(Boolean));
  return article(response.url, title, body || excerpt, author, date, {
    level: body && body.length <= 4500 ? 'full' : 'excerpt', updated: !published,
  });
}

function localName(node: { name?: string }): string | undefined {
  return node.name?.split(':').at(-1);
}

type XmlElement = ReturnType<ReturnType<CheerioAPI>['children']>;

function child($: CheerioAPI, parent: XmlElement, ...names: string[]): string {
  const children = parent.children().toArray();
  for (const name of names) {
    for (const node of children) {
      if (localName(node) !== name) continue;
      const text = $(node).contents().toArray()
        .filter((entry) => entry.type === 'text' || entry.type === 'cdata')
        .map((entry) => $(entry).text()).join('').trim();
      if (text) return text;
    }
  }
  return '';
}

function feedEntries($: CheerioAPI, root: XmlElement, url: string, since: Date, aliases: readonly string[]) {
  const entries = root.find('*').filter((_, node) => localName(node) === 'item').toArray();
  entries.push(...root.children().filter((_, node) => localName(node) === 'entry').toArray());
  const items: Material[] = [];
  let undated = 0;
  for (const node of entries) {
    const entry = $(node);
    const title = plain(child($, entry, 'title'));
    const raw = child($, entry, 'encoded', 'content', 'description', 'summary');
    const text = contentText(load(`<main>${raw}</main>`), 'main');
    if (!title || (!WIKI_DOMAINS.has(host(url)) && !matchesGame(`${title} ${text}`, aliases))) continue;
    const alternate = entry.children().toArray().find((node) => localName(node) === 'link'
      && $(node).attr('href') && ($(node).attr('rel') ?? 'alternate') === 'alternate');
    const link = (alternate && $(alternate).attr('href')) || child($, entry, 'link');
    const permalink = link && URL.parse(link, url)?.href;
    if (!permalink || !webUrl(permalink)) continue;
    const published = child($, entry, 'pubDate', 'published', 'date');
    const date = parseDate(published || child($, entry, 'updated'));
    if (!date) undated++;
    else if (date >= since) {
      const authorElement = entry.children().filter((_, node) => localName(node) === 'author');
      const author = child($, entry, 'author', 'creator') || child($, authorElement, 'name');
      items.push(article(permalink, title, text, author, date, { updated: !published }));
    }
  }
  return { items, undated };
}

function sitemapCandidate(url: string, domain: string, aliases: readonly string[]): boolean {
  const parsed = webUrl(url);
  if (!parsed || host(url) !== domain) return false;
  const path = parsed.pathname.replace(/^\/+|\/+$/gu, '');
  const ignored = ['about', 'contact', 'privacy', 'terms', 'wiki', 'editorial-policy', 'disambiguation'];
  if (!path || ignored.includes(path.split('/').at(-1)!) || /^[a-z]{2}(?:-[a-z]{2})?\//iu.test(path)) return false;
  return WIKI_DOMAINS.has(domain) || matchesGame(path, aliases);
}

export async function collectSite(url: string, since: Date, timeout: number, aliases: readonly string[]): Promise<SourceResult> {
  const domain = host(url);
  const visited = new Set<string>();
  const notes: string[] = [];
  const errors: string[] = [];
  const pages = new Map<string, Date | null>();
  const items: Material[] = [];
  const midnight = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth(), since.getUTCDate()));

  async function walk(feedUrl: string, depth = 0): Promise<void> {
    if (visited.has(feedUrl)) return;
    if (visited.size >= 20 || depth > 3) {
      errors.push('достигнут лимит вложенных карт сайта');
      return;
    }
    visited.add(feedUrl);
    try {
      if (!webUrl(feedUrl)) throw new Error('некорректный адрес источника');
      const response = await fetchText(feedUrl, timeout);
      new SaxesParser({ xmlns: true }).write(response.body).close();
      const $ = load(response.body, { xml: true });
      const root = $.root().children();
      const first = root.get(0);
      if (!first || root.length !== 1) throw new Error('некорректный XML');
      const tag = localName(first);
      if (tag === 'sitemapindex') {
        notes.push('индекс sitemap проверен');
        for (const node of root.children().toArray()) {
          const loc = child($, $(node), 'loc');
          const link = loc && URL.parse(loc, response.url)?.href;
          if (link && host(link) === domain) await walk(link, depth + 1);
        }
      } else if (tag === 'urlset') {
        notes.push('sitemap проверен');
        for (const node of root.children().toArray()) {
          const link = child($, $(node), 'loc');
          if (sitemapCandidate(link, domain, aliases)) {
            const hint = parseDate(child($, $(node), 'lastmod'));
            if (!hint || hint >= midnight) pages.set(link, hint);
          }
        }
      } else if (tag === 'rss' || tag === 'feed' || tag === 'RDF') {
        const found = feedEntries($, root, response.url, since, aliases);
        notes.push('лента проверена');
        items.push(...found.items);
        if (found.undated) errors.push(`публикаций без даты: ${found.undated}`);
      } else throw new Error('неизвестный формат RSS или sitemap');
    } catch (error) {
      errors.push(`${webUrl(feedUrl)?.pathname ?? feedUrl}: ${sourceError(error)}`);
    }
  }

  await walk(url);
  const recent = [...pages].sort(([, left], [, right]) => (right ?? since).valueOf() - (left ?? since).valueOf());
  if (recent.length > MAX_SITE_PAGES) errors.push(`проверено до ${MAX_SITE_PAGES} из ${recent.length} страниц по sitemap`);
  const checkedPages = await mapConcurrent(recent.slice(0, MAX_SITE_PAGES), 8, async ([link, hint]) => {
    try {
      return { item: await sitePage(link, hint, since, timeout) };
    } catch (error) {
      return { error: `${webUrl(link)?.pathname}: ${sourceError(error)}` };
    }
  });
  for (const page of checkedPages) {
    if (page.item) items.push(page.item);
    if (page.error) errors.push(page.error);
  }
  const found = unique(items);
  if (notes.length) notes.push(`материалов: ${found.length}`);
  const details = errors.length > 5 ? [...errors.slice(0, 5), `прочих проблем: ${errors.length - 5}`] : errors;
  return [found, report(domain, [...new Set(notes)], details)];
}

export async function collectBrave(since: Date, timeout: number, aliases: readonly string[]): Promise<SourceResult> {
  const name = 'Brave Search';
  const key = process.env.BRAVE_SEARCH_API_KEY;
  if (!key) return [[], checked(name, 'unavailable', 'для поиска по игровым сайтам вне списка нужен BRAVE_SEARCH_API_KEY')];
  const query = [...aliases.map((alias) => `"${alias}"`), mechanicsQuery(aliases)].join(' OR ');
  const freshness = `${since.toISOString().slice(0, 10)}to${new Date().toISOString().slice(0, 10)}`;
  const excluded = new Set(['reddit.com', 'youtube.com', 'youtu.be', 'x.com', 'twitter.com']);
  const items: Material[] = [];
  const errors: string[] = [];
  let searched = false;
  let undated = 0;
  try {
    for (let page = 0; page < MAX_PAGES; page++) {
      const url = withQuery('https://api.search.brave.com/res/v1/web/search', {
        q: query, freshness, count: '20', offset: String(page), result_filter: 'web', text_decorations: 'false',
      });
      const payload = await fetchJson(url, timeout, { headers: { Accept: 'application/json', 'X-Subscription-Token': key } });
      if (!isObject(payload.query)) throw new Error('Brave не вернул метаданные поиска');
      for (const row of rows(object(payload.web).results ?? [])) {
        const link = string(row.url);
        const title = plain(row.title);
        const text = plain(row.description);
        if (!title || !webUrl(link) || excluded.has(host(link))) continue;
        if (!matchesGame(`${link} ${title} ${text}`, aliases)) continue;
        const date = parseDate(row.page_age);
        if (!date) undated++;
        else if (date >= since) items.push(article(link, title, text, '', date));
      }
      searched = true;
      if (!payload.query.more_results_available) break;
      if (page === MAX_PAGES - 1) errors.push('достигнут лимит страниц');
    }
  } catch (error) {
    errors.push(`поиск: ${sourceError(error)}`);
  }
  if (undated) errors.push(`результатов без точной даты: ${undated}`);
  const found = unique(items);
  return [found, report(name, searched ? ['поиск проверен', `материалов: ${found.length}`] : [], errors)];
}

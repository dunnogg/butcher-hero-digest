import type { Material } from '../contracts';
import { canonicalUrl } from '../evidence';
import {
  checked, fetchJson, fetchText, host, HttpError, isObject, mapConcurrent, mechanicsQuery, object, parseDate, plain, recent,
  report, rows, sourceError, stamp, string, substantive, unique, USER_AGENT, webUrl, withQuery, MAX_PAGES,
  type JsonObject, type SourceResult,
} from './common';

const REDDIT = 'https://www.reddit.com';
const MAX_REDDIT_THREADS = 12;
const REDDIT_THREAD_CONCURRENCY = 3;
const YOUTUBE = 'https://www.googleapis.com/youtube/v3';
const X_SEARCH = 'https://api.x.com/2/tweets/search/recent';
const X_THREAD_ID = /^\d{1,20}$/u;
const MAX_X_THREADS = 12;

function redditPermalink(value: unknown): string {
  const raw = string(value);
  const parsed = URL.parse(raw, REDDIT);
  if (!parsed || !['reddit.com', 'old.reddit.com', 'oauth.reddit.com', 'm.reddit.com', 'new.reddit.com'].includes(host(parsed.href))) return '';
  const url = REDDIT + parsed.pathname;
  return canonicalUrl(url)?.startsWith('reddit:') ? url : '';
}

function redditThreadId(url: string): string {
  const direct = webUrl(url);
  if (direct?.hostname === 'oauth.reddit.com') direct.hostname = 'www.reddit.com';
  const identity = canonicalUrl(direct?.href);
  return /^reddit:([a-z0-9]+)$/u.exec(identity ?? '')?.[1] ?? '';
}

function redditChildren(listing: unknown): JsonObject[] {
  return rows(object(object(listing).data).children);
}

function redditReplies(listing: unknown): { comments: JsonObject[]; truncated: boolean } {
  const comments: JsonObject[] = [];
  let truncated = false;
  function visit(tree: unknown): void {
    for (const row of redditChildren(tree)) {
      if (row.kind === 'more') truncated = true;
      if (row.kind !== 't1') continue;
      comments.push(row);
      const replies = object(row.data).replies;
      if (replies) visit(replies);
    }
  }
  visit(listing);
  return { comments, truncated };
}

function redditItem(row: JsonObject, since: Date, threads: Map<string, JsonObject>): Material | null {
  const data = object(row.data);
  const date = recent(data.created_utc, since);
  const url = redditPermalink(data.permalink);
  if (!date || !url) return null;
  const title = plain(string(data.title) || data.link_title);
  const body = plain(string(data.selftext) || data.body);
  const text = ['[removed]', '[deleted]'].includes(body) ? '' : body;
  const author = string(data.author);
  const item: Material = {
    source: 'Reddit', kind: 'discussion', title, url, author, account: author,
    published_at: stamp(date), text, content_level: text ? 'full' : 'title',
  };
  if (row.kind === 't1') {
    if (!substantive(text)) return null;
    const parent = threads.get(string(data.link_id)) ?? {};
    const parentUrl = redditPermalink(parent.permalink) || url.replace(/\/[^/]+\/?$/u, '/');
    const parentTitle = plain(parent.title) || title || 'Обсуждение Butcher Hero в Reddit';
    const parentDate = parseDate(parent.created_utc);
    item.title = parentTitle;
    item.thread_url = parentUrl;
    item.links = [{
      url: parentUrl, title: parentTitle, author: string(parent.author), text: plain(parent.selftext),
      ...(parentDate ? { published_at: stamp(parentDate) } : {}),
    }];
  } else {
    item.thread_url = url;
    const target = string(data.url_overridden_by_dest) || string(data.url);
    if (data.crosspost_parent && !text) item.repost = true;
    if (webUrl(target) && !['reddit.com', 'old.reddit.com', 'redd.it'].includes(host(target))) {
      item.target_url = target;
      if (text) item.links = [{ url: target, title: 'Ссылка автора публикации' }];
    }
  }
  return item.title ? item : null;
}

export async function collectReddit(
  since: Date, timeout: number, aliases: readonly string[], subreddits: readonly string[], redditThreads: readonly string[] = [],
): Promise<SourceResult> {
  const notes: string[] = [];
  const errors: string[] = [];
  const headers = { 'User-Agent': process.env.REDDIT_USER_AGENT || USER_AGENT };
  const clientId = process.env.REDDIT_CLIENT_ID;
  const clientSecret = process.env.REDDIT_CLIENT_SECRET;
  let token = '';
  if (clientId && clientSecret) {
    try {
      const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64');
      const payload = await fetchJson(`${REDDIT}/api/v1/access_token`, timeout, {
        method: 'POST', body: 'grant_type=client_credentials',
        headers: { ...headers, Authorization: `Basic ${basic}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      });
      token = string(payload.access_token);
      if (!token) throw new Error('Reddit не выдал OAuth-токен');
    } catch (error) {
      errors.push(`OAuth: ${sourceError(error)}`);
    }
  } else if (clientId || clientSecret) {
    errors.push('для OAuth нужны REDDIT_CLIENT_ID и REDDIT_CLIENT_SECRET');
  }

  async function request(path: string, query: Record<string, string>): Promise<unknown> {
    const params = { raw_json: '1', ...query };
    if (token) {
      try {
        const { body } = await fetchText(withQuery(`https://oauth.reddit.com${path}`, params), timeout, {
          headers: { ...headers, Authorization: `Bearer ${token}` },
        });
        return JSON.parse(body) as unknown;
      } catch (error) {
        if (!(error instanceof HttpError) || ![401, 403, 429].includes(error.status)) throw error;
      }
    }
    const { body } = await fetchText(withQuery(`${REDDIT}${path}.json`, params), timeout, { headers });
    return JSON.parse(body) as unknown;
  }

  async function listing(name: string, path: string, params: Record<string, string> = {}): Promise<JsonObject[]> {
    const found: JsonObject[] = [];
    let fetched = false;
    let after = '';
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const payload = object(object(await request(path, { ...params, limit: '100', ...(after ? { after } : {}) })).data);
        const children = rows(payload.children);
        fetched = true;
        found.push(...children);
        after = string(payload.after);
        if (!after || children.some((row) => {
          const date = parseDate(object(row.data).created_utc);
          return date && date < since;
        })) break;
        if (page === MAX_PAGES - 1) errors.push(`${name}: достигнут лимит страниц`);
      }
    } catch (error) {
      errors.push(`${name}: ${sourceError(error)}`);
    }
    if (fetched) notes.push(`${name} проверен`);
    return found;
  }

  const q = [...aliases.map((alias) => `"${alias}"`), `(${mechanicsQuery(aliases)})`].join(' OR ');
  const posts = await listing('глобальный поиск', '/search', { q, sort: 'new', type: 'link' });
  const comments: JsonObject[] = [];
  for (const sub of subreddits) {
    if (!/^[A-Za-z0-9_]+$/u.test(sub)) {
      errors.push('некорректное имя сабреддита');
      continue;
    }
    comments.push(...await listing(`комментарии r/${sub}`, `/r/${sub}/comments`));
  }

  const threads = new Map<string, JsonObject>();
  const remember = (row: JsonObject) => {
    const data = object(row.data);
    const name = string(data.name);
    if (name) threads.set(name, data);
  };
  posts.forEach(remember);
  const ids = [...new Set(redditThreads.map(redditThreadId).filter(Boolean))];
  const selected = ids.slice(0, MAX_REDDIT_THREADS);
  if (selected.length < ids.length) errors.push(`ответы проверяются в ${selected.length} из ${ids.length} веток`);
  const results = await mapConcurrent(selected, REDDIT_THREAD_CONCURRENCY, async (id) => {
    try {
      const payload = await request(`/comments/${id}`, { sort: 'new', limit: '100', depth: '8' });
      if (!Array.isArray(payload) || payload.length !== 2) throw new Error('некорректное дерево комментариев');
      const root = redditChildren(payload[0]).find((row) => row.kind === 't3' && object(row.data).name === `t3_${id}`);
      if (!root) throw new Error('корень ветки отсутствует');
      const { comments: replies, truncated } = redditReplies(payload[1]);
      return { root, replies, truncated };
    } catch (error) {
      return { error: sourceError(error) };
    }
  });
  let fetchedThreads = 0;
  results.forEach((result, index) => {
    const id = selected[index];
    if (result.root) {
      fetchedThreads++;
      remember(result.root);
      comments.push(...result.replies);
      if (result.truncated) errors.push(`ветка ${id}: дерево комментариев получено частично`);
    } else {
      errors.push(`ветка ${id}: ${result.error}`);
    }
  });
  if (fetchedThreads) notes.push(`проверено известных веток: ${fetchedThreads}`);

  const missing = [...new Set(comments.map((row) => object(row.data))
    .filter((data) => recent(data.created_utc, since)).map((data) => string(data.link_id)))].filter(
      (id) => id && !threads.has(id),
    );
  for (let offset = 0; offset < missing.length; offset += 100) {
    try {
      const payload = await request('/api/info', { id: missing.slice(offset, offset + 100).join(',') });
      redditChildren(payload).forEach(remember);
    } catch (error) {
      errors.push(`контекст старых веток: ${sourceError(error)}`);
      break;
    }
  }
  const items = unique([...posts, ...comments].map((row) => redditItem(row, since, threads))
    .filter((item) => item !== null));
  if (notes.length) notes.push(`материалов: ${items.length}`);
  return [items, report('Reddit', notes, errors)];
}

export async function collectYouTube(since: Date, timeout: number, aliases: readonly string[]): Promise<SourceResult> {
  const key = process.env.YOUTUBE_API_KEY;
  if (!key) return [[], checked('YouTube', 'unavailable', 'нужен YOUTUBE_API_KEY')];
  const snippets = new Map<string, JsonObject>();
  const notes: string[] = [];
  const errors: string[] = [];
  for (const query of [aliases.join('|'), mechanicsQuery(aliases)]) {
    let token = '';
    let fetched = false;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = withQuery(`${YOUTUBE}/search`, {
          part: 'snippet', type: 'video', q: query, order: 'date', publishedAfter: stamp(since),
          maxResults: '50', key, ...(token ? { pageToken: token } : {}),
        });
        const payload = await fetchJson(url, timeout);
        for (const row of rows(payload.items)) {
          const id = string(object(row.id).videoId);
          if (id && isObject(row.snippet)) snippets.set(id, row.snippet);
        }
        fetched = true;
        token = string(payload.nextPageToken);
        if (!token) break;
        if (page === MAX_PAGES - 1) errors.push('достигнут лимит страниц YouTube');
      }
    } catch (error) {
      errors.push(`поиск: ${sourceError(error)}`);
    }
    if (fetched) notes.push(`поиск «${query}» проверен`);
  }

  const ids = [...snippets.keys()];
  for (let offset = 0; offset < ids.length; offset += 50) {
    try {
      const url = withQuery(`${YOUTUBE}/videos`, { part: 'snippet', key, id: ids.slice(offset, offset + 50).join(',') });
      const payload = await fetchJson(url, timeout);
      for (const row of rows(payload.items)) {
        const id = string(row.id);
        if (snippets.has(id) && isObject(row.snippet)) snippets.set(id, row.snippet);
      }
    } catch (error) {
      errors.push(`описания роликов: ${sourceError(error)}`);
      break;
    }
  }

  const items: Material[] = [];
  for (const [id, snippet] of snippets) {
    const published = recent(snippet.publishedAt, since);
    if (!published) continue;
    const text = plain(snippet.description);
    items.push({
      source: 'YouTube', kind: 'video', title: plain(snippet.title), url: withQuery('https://www.youtube.com/watch', { v: id }),
      author: string(snippet.channelTitle), account: string(snippet.channelId), published_at: stamp(published),
      text, content_level: text ? 'excerpt' : 'title',
    });
  }
  if (notes.length) notes.push(`роликов: ${items.length}`);
  return [items, report('YouTube', notes, errors)];
}

const xPermalink = (id: string, author?: string) => `https://x.com/${author || 'i/web'}/status/${id}`;

function xItem(row: JsonObject, posts: Map<string, JsonObject>, users: Map<string, string>, since: Date): Material | null {
  const date = recent(row.created_at, since);
  const id = string(row.id);
  const text = plain(row.text);
  if (!date || !X_THREAD_ID.test(id) || !text) return null;
  const conversation = string(row.conversation_id) || id;
  if (!X_THREAD_ID.test(conversation) || (conversation !== id && !substantive(text))) return null;
  const authorId = string(row.author_id);
  const author = users.get(authorId) || authorId;
  const references = rows(row.referenced_tweets ?? []);
  const related = new Map<string, string>();
  for (const ref of references) {
    const refId = string(ref.id);
    if (X_THREAD_ID.test(refId) && (ref.type === 'quoted' || ref.type === 'replied_to')) {
      related.set(refId, 'Связанный пост в X');
    }
  }
  if (conversation !== id) related.set(conversation, 'Начало обсуждения в X');
  const links = [...related].map(([ref, label]) => {
    const original = posts.get(ref) ?? {};
    const originalText = plain(original.text);
    const originalDate = parseDate(original.created_at);
    return {
      url: xPermalink(ref), title: originalText.slice(0, 180) || label, text: originalText,
      author: users.get(string(original.author_id)) ?? '',
      ...(originalDate ? { published_at: stamp(originalDate) } : {}),
    };
  });
  return {
    source: 'X', kind: 'discussion', title: text.slice(0, 180), url: xPermalink(id, author !== authorId ? author : ''),
    author, account: author, published_at: stamp(date), text, links, thread_url: xPermalink(conversation),
    content_level: 'full', repost: references.some((ref) => ref.type === 'retweeted'),
  };
}

export async function collectX(
  since: Date, timeout: number, aliases: readonly string[], xThreads: readonly string[],
): Promise<SourceResult> {
  const token = process.env.X_BEARER_TOKEN;
  if (!token) return [[], checked('X', 'unavailable', 'нужен X_BEARER_TOKEN')];
  const oldest = new Date(Date.now() - 7 * 86400 * 1000 + 30000);
  const start = since > oldest ? since : oldest;
  const errors = start > since ? ['интервал ограничен семью днями'] : [];
  const notes: string[] = [];
  const found: Material[] = [];
  const threads = new Set<string>();
  const safeAliases = aliases.map((alias) => alias.replace(/"/gu, '').replace(/'/gu, ' '));
  const query = [
    ...safeAliases.map((alias) => `"${alias}"`), `("${safeAliases[0]}" ("Boss Tower" OR "Soul Tree"))`,
  ].join(' OR ');

  async function search(term: string, label: string): Promise<void> {
    let pagination = '';
    let fetched = false;
    try {
      for (let page = 0; page < MAX_PAGES; page++) {
        const url = withQuery(X_SEARCH, {
          query: term, start_time: stamp(start), max_results: '100',
          'tweet.fields': 'created_at,author_id,referenced_tweets,conversation_id',
          expansions: 'author_id,referenced_tweets.id,referenced_tweets.id.author_id', 'user.fields': 'username',
          ...(pagination ? { next_token: pagination } : {}),
        });
        const payload = await fetchJson(url, timeout, { headers: { Authorization: `Bearer ${token}` } });
        if (!isObject(payload.meta)) throw new Error('X не вернул метаданные поиска');
        if (Array.isArray(payload.errors) ? payload.errors.length : payload.errors) {
          errors.push(`${label}: API вернул неполные данные`);
        }
        const includes = object(payload.includes);
        const users = new Map(rows(includes.users ?? []).map((user) => [string(user.id), string(user.username)]));
        const posts = new Map(rows(includes.tweets ?? []).map((post) => [string(post.id), post]));
        for (const row of rows(payload.data ?? [])) {
          const item = xItem(row, posts, users, since);
          if (item) {
            found.push(item);
            const conversation = string(row.conversation_id);
            if (X_THREAD_ID.test(conversation)) threads.add(conversation);
          }
        }
        fetched = true;
        pagination = string(payload.meta.next_token);
        if (!pagination) break;
        if (page === MAX_PAGES - 1) errors.push(`${label}: достигнут лимит страниц`);
      }
    } catch (error) {
      errors.push(`${label}: ${sourceError(error)}`);
    }
    if (fetched) notes.push(`${label} проверен`);
  }

  await search(`(${query})`, 'поиск');
  const known = new Set(xThreads.filter((id) => typeof id === 'string' && X_THREAD_ID.test(id)));
  const newThreads = [...threads].filter((id) => !known.has(id)).sort((left, right) => {
    if (BigInt(left) === BigInt(right)) return 0;
    return BigInt(left) > BigInt(right) ? -1 : 1;
  });
  const threadIds = [...known, ...newThreads];
  if (threadIds.length > MAX_X_THREADS) errors.push(`ответы проверяются в ${MAX_X_THREADS} из ${threadIds.length} веток`);
  const selected = threadIds.slice(0, MAX_X_THREADS);
  if (selected.length) {
    await search(selected.map((id) => `conversation_id:${id}`).join(' OR '), `поиск ответов в ${selected.length} ветках`);
  }
  const items = unique(found);
  if (notes.length) notes.push(`постов: ${items.length}`);
  return [items, report('X', notes, errors)];
}

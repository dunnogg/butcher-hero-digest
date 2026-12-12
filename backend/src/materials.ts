import { createHash } from 'node:crypto';
import type { Config, EvidenceLinkInput, Material } from './contracts';
import { canonicalUrl, contentLevels, host, normalizeHost, pathParts, platform, webUrl } from './evidence';

export function words(value: string | undefined): string {
  return (value || '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е')
    .replace(/ß/g, 'ss').replace(/ς/g, 'σ').match(/[\p{L}\p{N}]+/gu)?.join(' ') ?? '';
}

function contains(text: string, terms: readonly string[]): boolean {
  return terms.some(term => ` ${text} `.includes(` ${term} `));
}

function textOf(item: EvidenceLinkInput): string {
  return words(`${item.title ?? ''} ${item.text ?? ''}`);
}

export function sourceName(value?: string): string {
  const normalized = words(value);
  return normalized === 'twitter' || normalized === 'x twitter' ? 'x' : normalized;
}

function account(value?: string): string {
  return (value ?? '').trim().toLowerCase().replace(/^@+/, '').replace(/^(r|u)\//, '');
}

function urlAccount(url: URL, site: string | undefined): string {
  const [name, next] = pathParts(url);
  if (!name) return '';
  if (site === 'reddit' && ['r', 'u', 'user'].includes(name.toLowerCase())) return account(next);
  if (site === 'x' && next && ['status', 'statuses'].includes(next.toLowerCase())) return account(name);
  if (site === 'youtube' && ['channel', 'c', 'user'].includes(name.toLowerCase())) return account(next);
  if ((site === 'youtube' || site === 'tiktok') && name.startsWith('@')) return account(name);
  if (site === 'facebook' || site === 'instagram') {
    return account(site === 'instagram' && name.toLowerCase() === 'stories' && next ? next : name);
  }
  return '';
}

function prefixMatches(url: URL, prefix: URL): boolean {
  if (host(url) !== host(prefix)) return false;
  const path = prefix.pathname.replace(/\/+$/, '');
  const matchesPath = url.pathname.replace(/\/+$/, '') === path || url.pathname.startsWith(path + '/');
  return matchesPath && [...prefix.searchParams].every(([key, value]) => url.searchParams.getAll(key).includes(value));
}

export function threadKey(item: Material): string | null {
  const key = canonicalUrl(item.url);
  if (key?.startsWith('reddit:')) return key.split(':', 2).join(':');
  if (key?.startsWith('x:')) {
    const root = canonicalUrl(item.thread_url);
    return root?.startsWith('x:') ? root : key;
  }
  return null;
}

export function fingerprint(item: Material): string | null {
  const body = words(item.text);
  return body.length >= 35 && body.split(' ').length >= 6 ? createHash('sha256').update(body).digest('hex') : null;
}

export function quality(item: Material): number {
  const level = item.content_level ? contentLevels.indexOf(item.content_level) : -1;
  return level >= 0 ? level : Number(Boolean(item.text));
}

export function materialPlatform(item: Material): string {
  const url = webUrl(item.url);
  return url ? platform(url) ?? host(url) : sourceName(item.source);
}

export function hasEditorialText(item: Material): boolean {
  return quality(item) > 0 && Boolean(fingerprint(item));
}

export function almostCopy(item: Material, official: Material): boolean {
  if (item.kind === 'review') return false;
  const boilerplate = /(?: (?:read more|continue reading|читайте далее|читать полностью))+$/;
  const compared = words(item.text).replace(boilerplate, '').split(' ');
  const original = words(official.text).replace(boilerplate, '').split(' ');
  if (compared.length !== original.length || original.length < 20 || new Set(original).size < 12) return false;

  const differences = compared.map((token, index) => token === original[index] ? -1 : index).filter(index => index >= 0);
  if (!differences.length) return true;
  if (differences.length > 1) return false;
  const [index] = differences;
  const [shorter, longer] = [compared[index], original[index]].sort((left, right) => left.length - right.length);
  // A repeated letter can be a typo. Keep other substitutions for editorial review.
  return shorter.length >= 7 && longer.length - shorter.length === 1
    && [...longer.matchAll(/([\p{L}])(?=\1)/gu)].some(match =>
      longer.slice(0, match.index) + longer.slice(match.index + match[0].length) === shorter);
}

export function redditThreadUrl(item: Material): string | null {
  const key = threadKey(item);
  if (!key || !/^reddit:[a-z0-9]+$/.test(key)) return null;
  for (const candidate of [item.thread_url, item.url, ...(item.links ?? []).map(link => link.url)]) {
    const url = webUrl(candidate);
    if (url && canonicalUrl(url.href) === key && /\/comments\/[a-z\d]+(?:\/|$)/i.test(url.pathname)) {
      return `https://www.reddit.com${url.pathname}`;
    }
  }
  return `https://www.reddit.com/comments/${key.slice(7)}/`;
}

function terms(values: readonly string[]): string[] {
  return values.map(words).filter(Boolean);
}

export class MaterialSelection {
  private readonly gameTerms: string[];
  private readonly gameHosts: Set<string>;
  private readonly gameSubreddits: Set<string>;
  private readonly excludedTerms: string[];
  private readonly topics: Map<string, string[]>;
  private readonly officialDomains: string[];
  private readonly officialPrefixes: URL[];
  private readonly officialAccounts: Map<string, string[]>;

  constructor(config: Config) {
    this.gameTerms = terms([...(config.aliases ?? ['Butcher Hero']), ...(config.game_context ?? [])]);
    this.gameHosts = new Set((config.game_hosts ?? []).map(normalizeHost));
    this.gameSubreddits = new Set((config.reddit_subreddits ?? []).map(account));
    this.excludedTerms = terms(config.excluded_terms ?? []);
    this.topics = new Map(Object.entries(config.topics ?? {}).map(([topic, values]) => [topic, terms(values)]));
    this.officialDomains = (config.official_domains ?? []).map(normalizeHost).filter(Boolean);
    this.officialPrefixes = (config.official_url_prefixes ?? []).map(webUrl).filter((url): url is URL => Boolean(url));
    const accounts = Array.isArray(config.official_accounts) ? { '*': config.official_accounts } : config.official_accounts;
    this.officialAccounts = new Map(Object.entries(accounts ?? {}).map(([source, names]) => [
      sourceName(source), names.map(account).filter(Boolean),
    ]));
  }

  isOfficial(item: Partial<Material>): boolean {
    for (const value of [item.url, item.publisher_url]) {
      const url = webUrl(value);
      if (!url) continue;
      const domain = host(url);
      if (this.officialDomains.some(official => domain === official || domain.endsWith('.' + official))) return true;
      if (this.officialPrefixes.some(prefix => prefixMatches(url, prefix))) return true;
      const site = platform(url) || sourceName(item.source);
      const authors = [account(item.account), account(item.author), urlAccount(url, site)];
      const official = [...(this.officialAccounts.get(site) ?? []), ...(this.officialAccounts.get('') ?? [])];
      if (authors.some(author => official.includes(author))) return true;
    }
    return false;
  }

  hasExcludedTerms(item: EvidenceLinkInput): boolean {
    return contains(textOf(item), this.excludedTerms);
  }

  isRelevant(item: Material, knownThreads: ReadonlySet<string>): boolean {
    if (this.hasExcludedTerms(item)) return false;
    if (contains(textOf(item), this.gameTerms) || this.gameLocation(item.url)) return true;
    const thread = threadKey(item);
    if (!thread) return false;
    if (thread.startsWith('x:') && knownThreads.has(thread.slice(2))) return true;
    return (item.links ?? []).some(link => canonicalUrl(link.url) === thread && !this.hasExcludedTerms(link)
      && (this.gameLocation(link.url) || contains(textOf(link), this.gameTerms)));
  }

  private gameLocation(value: string): boolean {
    const url = webUrl(value);
    if (!url) return false;
    if (this.gameHosts.has(host(url))) return true;
    if (platform(url) !== 'reddit') return false;
    const [label, name] = pathParts(url);
    return Boolean(name && label.toLowerCase() === 'r' && this.gameSubreddits.has(account(name)));
  }

  topic(item: Material): string | null {
    if (item.topic && this.topics.has(item.topic)) return 'topic:' + item.topic;
    const title = words(item.title);
    for (const text of [title, words(item.text)]) {
      const matches = [...this.topics].filter(([, values]) => contains(text, values));
      if (matches.length) return matches.length === 1 ? 'topic:' + matches[0][0] : null;
    }
    return title.split(' ').length >= 5 ? 'headline:' + title : null;
  }
}

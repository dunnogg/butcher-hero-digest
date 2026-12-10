import { domainToASCII } from 'node:url';
import type { ContentLevel, Link, Material } from './contracts';

const platforms: Record<string, string[]> = {
  reddit: ['reddit.com', 'old.reddit.com', 'new.reddit.com', 'm.reddit.com', 'redd.it'],
  x: ['x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com'],
  youtube: ['youtube.com', 'm.youtube.com', 'youtu.be'],
  facebook: ['facebook.com', 'm.facebook.com', 'mbasic.facebook.com'],
  instagram: ['instagram.com', 'm.instagram.com'],
  tiktok: ['tiktok.com', 'm.tiktok.com'],
};
const tracking = new Set(['fbclid', 'gclid', 'dclid', 'ref_src', 'mc_cid', 'mc_eid', 'si']);
export const contentLevels: readonly ContentLevel[] = ['title', 'excerpt', 'full'];

export function webUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || !/^https?:\/\/[^/]/i.test(value)
    || /[\s\u0000-\u001f\u007f\\]/u.test(value) || /^https?:\/\/[^/?#]*@/i.test(value)) {
    return null;
  }
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

export function normalizeHost(value: string): string {
  const hostname = value.trim();
  // domainToASCII accepts a path or fragment and silently keeps only the host.
  if (/[\s\u0000-\u001f\u007f/\\?#@%]/u.test(hostname)) return '';
  return domainToASCII(hostname).toLowerCase().replace(/^www\./, '').replace(/\.+$/, '');
}

export function host(url: URL): string {
  return normalizeHost(url.hostname);
}

export function platform(url: URL): string | undefined {
  const domain = host(url);
  return Object.keys(platforms).find(name => platforms[name].includes(domain));
}

export function pathParts(url: URL): string[] {
  return url.pathname.split('/').filter(Boolean).map(part => {
    try {
      return decodeURIComponent(part);
    } catch {
      return part;
    }
  });
}

function platformIdentity(url: URL): string | null {
  const site = platform(url);
  if (site === 'reddit') {
    if (host(url) === 'redd.it' && pathParts(url)[0]) return 'reddit:' + pathParts(url)[0].toLowerCase();
    const match = url.pathname.match(/^\/(?:r\/[^/]+\/|u\/[^/]+\/|user\/[^/]+\/)?comments\/([a-z0-9]+)(?:\/[^/]*\/([a-z0-9]+))?(?:\/|$)/i);
    if (match) {
      const comment = match[2] || url.searchParams.get('comment') || url.searchParams.get('commentId')
        || url.hash.match(/^#(?:t1_|comment-)(.+)$/)?.[1];
      const post = 'reddit:' + match[1].toLowerCase();
      return comment ? post + ':' + comment.toLowerCase().replace(/^t1_/, '') : post;
    }
  }
  if (site === 'x') {
    const id = url.pathname.match(/\/status(?:es)?\/(\d+)(?:\/|$)/)?.[1];
    if (id) return 'x:' + id;
  }
  if (site === 'youtube') {
    const [page, identifier] = pathParts(url);
    let video = url.pathname === '/watch' ? url.searchParams.get('v') : null;
    if (host(url) === 'youtu.be' && page) video = page;
    if (['shorts', 'live', 'embed'].includes(page) && identifier) video = identifier;
    const comment = url.searchParams.get('lc');
    if (video) return comment ? `youtube:${video}:${comment}` : `youtube:${video}`;
  }
  return null;
}

function encodeQuery(value: string): string {
  return encodeURIComponent(value)
    .replace(/[!'()*]/g, character => '%' + character.charCodeAt(0).toString(16).toUpperCase())
    .replace(/%20/g, '+');
}

export function canonicalUrl(value: unknown): string | null {
  const url = webUrl(value);
  if (!url) return null;
  const identity = platformIdentity(url);
  if (identity) return identity;

  const port = url.port && url.port !== '80' && url.port !== '443' ? ':' + url.port : '';
  const query = [...url.searchParams]
    .filter(([key]) => !key.toLowerCase().startsWith('utm_') && !tracking.has(key.toLowerCase()))
    .sort(([leftKey, leftValue], [rightKey, rightValue]) => {
      if (leftKey !== rightKey) return leftKey < rightKey ? -1 : 1;
      if (leftValue === rightValue) return 0;
      return leftValue < rightValue ? -1 : 1;
    })
    .map(([key, parameter]) => encodeQuery(key) + '=' + encodeQuery(parameter))
    .join('&');
  const path = url.pathname.replace(/\/+$/, '').replace(/%[\da-f]{2}/gi, hex => hex.toUpperCase());
  return `${host(url)}${port}${path}?${query}`;
}

export function evidenceLinks(items: readonly Material[]): Link[] {
  const found = new Map<string, Link>();
  for (const item of items) {
    for (const input of [item, ...(item.links ?? [])]) {
      const key = canonicalUrl(input.url);
      if (!key || found.has(key)) continue;
      const link: Link = {
        url: input.url,
        title: input.title || input.url,
        author: input.author || '',
        source: input.source || item.source,
        published_at: input.published_at || '',
      };
      if (input.date_basis === 'updated') link.date_basis = input.date_basis;
      if (input.content_level && contentLevels.includes(input.content_level)) link.content_level = input.content_level;
      found.set(key, link);
    }
  }
  return [...found.values()];
}

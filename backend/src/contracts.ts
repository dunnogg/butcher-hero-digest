export type Mode = 'demo' | 'live';
export type ContentLevel = 'title' | 'excerpt' | 'full';
export type MaterialKind = 'discussion' | 'article' | 'video' | 'review' | 'guide' | 'news';
export type ClaimKind = 'observation' | 'opinion' | 'report';
export type SourceStatus = 'ok' | 'unavailable' | 'partial' | 'fixture';
export type ReleaseStatus = 'ok' | 'partial' | 'failed';
export type AiStatus = 'fixture' | 'idle' | 'ok' | 'quota' | 'unavailable';

export interface Config {
  timezone?: string;
  schedule_hour?: number;
  schedule_minute?: number;
  lookback_hours?: number;
  live_lookback_hours?: number;
  demo_date?: string;
  demo_archive_days?: number;
  http_timeout?: number;
  openrouter_model?: string;
  openrouter_video_model?: string;
  openrouter_timeout?: number;
  aliases?: string[];
  game_context?: string[];
  game_hosts?: string[];
  excluded_terms?: string[];
  official_domains?: string[];
  official_accounts?: Record<string, string[]> | string[];
  official_url_prefixes?: string[];
  topics?: Record<string, string[]>;
  reddit_subreddits?: string[];
  game_sites?: string[];
}

export interface EvidenceLinkInput {
  url: string;
  title?: string;
  source?: string;
  published_at?: string;
  author?: string;
  text?: string;
  content_level?: ContentLevel;
  date_basis?: 'published' | 'updated';
}

export interface Material extends EvidenceLinkInput {
  title: string;
  source: string;
  published_at: string;
  kind?: MaterialKind;
  links?: EvidenceLinkInput[];
  account?: string;
  publisher_url?: string;
  target_url?: string;
  thread_url?: string;
  repost?: boolean;
  topic?: string;
  demo_summary?: Summary;
}

export interface Link {
  url: string;
  title: string;
  source: string;
  published_at: string;
  author: string;
  content_level?: ContentLevel;
  content_basis?: 'video';
  date_basis?: 'updated';
}

export interface Claim {
  kind: ClaimKind;
  text: string;
  link_ids: number[];
}

export interface Summary {
  title: string;
  summary: string;
  claims?: Claim[];
  addition?: string;
  video_link_ids?: number[];
}

export interface SourceCheck {
  name: string;
  status: SourceStatus;
  detail: string;
}

export interface Card extends Summary {
  id: string;
  kind: MaterialKind;
  content_level: ContentLevel;
  claims: Claim[];
  links: Link[];
  published_at: string;
  date_basis?: 'updated';
}

export interface Release {
  date: string;
  checked_at: string;
  status: ReleaseStatus;
  sources: SourceCheck[];
  cards: Card[];
  ai: { status: AiStatus; detail: string };
}

export interface ArchiveEntry {
  date: string;
  status: ReleaseStatus;
  count: number;
}

export interface DigestState {
  mode: Mode;
  releases: ArchiveEntry[];
  release: Release | null;
  fallback: Release | null;
}

export interface EditorialPlan {
  groups: number[][];
  mirrors: { candidate: number; official: number }[];
}

export type Collect = (since: Date, xThreads?: readonly string[], redditThreads?: readonly string[]) => Promise<[Material[], SourceCheck[]]>;
export type AnalyzeEditorial = (candidates: readonly Material[], official: readonly Material[]) => Promise<EditorialPlan>;
export type Summarize = (items: Material[]) => Promise<Summary>;

export class QuotaExceeded extends Error {}
export class SummaryError extends Error {}

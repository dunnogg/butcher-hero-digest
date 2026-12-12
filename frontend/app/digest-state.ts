export type ReleaseStatus = "ok" | "partial" | "failed";

export interface PublicationLink {
  url: string;
  title?: string;
  author?: string;
  source?: string;
  published_at?: string;
  date_basis?: "updated";
  content_level?: "title" | "excerpt" | "full";
  content_basis?: "video";
}

export interface Claim {
  kind: "observation" | "opinion" | "report";
  text: string;
  link_ids: number[];
}

export interface Card {
  id: string;
  title: string;
  kind: "discussion" | "article" | "video" | "review" | "guide" | "news";
  published_at?: string;
  date_basis?: PublicationLink["date_basis"];
  content_level?: PublicationLink["content_level"];
  summary?: string;
  claims?: Claim[];
  addition?: string;
  links?: PublicationLink[];
}

export interface SourceStatus {
  name?: string;
  status: "ok" | "fixture" | "partial" | "unavailable" | "quota" | "idle";
  detail?: string;
}

export interface Release {
  date: string;
  status: ReleaseStatus;
  checked_at?: string;
  cards: Card[];
  sources?: SourceStatus[];
  ai?: SourceStatus;
}

export interface DigestState {
  mode: "demo" | "live";
  releases: { date: string; status: ReleaseStatus; count: number }[];
  release: Release | null;
  fallback: Release | null;
  run: { status: "idle" | "running" | "error"; generation: number };
  schedule: { time: string; timezone: string } | null;
  timezone: string;
}

export function validDate(value: unknown): string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    return "";
  }
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value ? "" : value;
}

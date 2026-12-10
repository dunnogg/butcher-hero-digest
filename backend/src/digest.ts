import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  QuotaExceeded, SummaryError, type ArchiveEntry, type Card, type ClaimKind, type Collect,
  type Config, type DigestState, type Material, type MaterialKind, type Mode, type Release,
  type SourceCheck, type SourceStatus, type Summarize,
} from './contracts';
import { canonicalUrl, contentLevels, evidenceLinks } from './evidence';
import { MaterialSelection, fingerprint, quality, sourceName, threadKey, words } from './materials';
import { defaultTimezone, isDate, localDate, localMidnight, localStamp, shiftDate, timestamp } from './time';

const kinds: MaterialKind[] = ['discussion', 'article', 'video', 'review', 'guide', 'news'];
const claimKinds: ClaimKind[] = ['observation', 'opinion', 'report'];
const sourceStatuses: SourceStatus[] = ['ok', 'unavailable', 'partial', 'fixture'];
const sqliteBusyCodes = new Set([5, 6]); // SQLITE_BUSY and SQLITE_LOCKED, without extended bits.

interface Group {
  id: string;
  items: Material[];
  pending: string[];
}

interface Candidate {
  key: string;
  fingerprint: string | null;
  item: Material;
}

// Python archives kept raw Unicode hosts and paths in item_key. Historical card IDs and
// release payloads are independent of that lookup key and must survive the transition.
function migrateItemKeys(db: DatabaseSync): void {
  if (Number(db.prepare('PRAGMA user_version').get()?.user_version) >= 1) return;
  const changes: { mode: string; key: string; canonical: string }[] = [];
  for (const row of db.prepare('SELECT mode, item_key, payload FROM items').iterate()) {
    const canonical = canonicalUrl(JSON.parse(row.payload as string).url);
    if (canonical && canonical !== row.item_key) {
      changes.push({ mode: row.mode as string, key: row.item_key as string, canonical });
    }
  }
  const find = db.prepare('SELECT released, first_seen, payload, fingerprint FROM items WHERE mode = ? AND item_key = ?');
  const rename = db.prepare('UPDATE items SET item_key = ? WHERE mode = ? AND item_key = ?');
  const remove = db.prepare('DELETE FROM items WHERE mode = ? AND item_key = ? AND released IS NULL');
  const merge = db.prepare(`UPDATE items SET first_seen = MIN(first_seen, ?), payload = ?, fingerprint = ?
    WHERE mode = ? AND item_key = ?`);
  for (const { mode, key, canonical } of changes) {
    const target = find.get(mode, canonical);
    if (target) {
      const old = find.get(mode, key);
      if (!old) continue;
      if (target.released !== null) {
        remove.run(mode, key);
        continue;
      }
      if (old.released === null) {
        const best = quality(JSON.parse(old.payload as string)) > quality(JSON.parse(target.payload as string)) ? old : target;
        merge.run(old.first_seen, best.payload, best.fingerprint, mode, canonical);
        remove.run(mode, key);
        continue;
      }
      remove.run(mode, canonical);
    }
    rename.run(canonical, mode, key);
  }
  db.exec('PRAGMA user_version = 1');
}

export class RunBusy extends Error {
  constructor() {
    super('Обновление уже выполняется.');
  }
}

export class Digest {
  private readonly selection: MaterialSelection;
  private readonly zone: string;
  private readonly lookbackMs: number;
  private readonly demoDate?: string;

  constructor(
    private readonly path: string,
    readonly mode: Mode,
    private readonly collect: Collect,
    private readonly summarize: Summarize,
    config: Config,
  ) {
    this.selection = new MaterialSelection(config);
    this.zone = config.timezone ?? defaultTimezone;
    const hours = config.lookback_hours ?? 24;
    this.lookbackMs = (mode === 'live' ? config.live_lookback_hours ?? hours : hours) * 3_600_000;
    this.demoDate = config.demo_date;
    mkdirSync(dirname(path), { recursive: true });

    const db = this.open();
    try {
      if (db.prepare('PRAGMA journal_mode').get()?.journal_mode !== 'wal') {
        db.exec('PRAGMA journal_mode = WAL');
      }
      db.exec(`
        CREATE TABLE IF NOT EXISTS releases (
          mode TEXT NOT NULL, day TEXT NOT NULL, status TEXT NOT NULL,
          count INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (mode, day)
        );
        CREATE TABLE IF NOT EXISTS items (
          mode TEXT NOT NULL, item_key TEXT NOT NULL, first_seen TEXT NOT NULL,
          released TEXT, card_id TEXT, fingerprint TEXT, payload TEXT NOT NULL,
          PRIMARY KEY (mode, item_key)
        );
        CREATE INDEX IF NOT EXISTS items_release ON items (mode, released, first_seen);
        CREATE INDEX IF NOT EXISTS items_fingerprint ON items (mode, fingerprint);
        CREATE TABLE IF NOT EXISTS official_content (
          mode TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (mode, fingerprint)
        );
      `);
    } finally {
      db.close();
    }
  }

  private open(): DatabaseSync {
    const db = new DatabaseSync(this.path);
    db.exec('PRAGMA busy_timeout = 150');
    return db;
  }

  lastRunDate(): string | null {
    const db = this.open();
    try {
      const row = db.prepare('SELECT MAX(day) AS day FROM releases WHERE mode = ?').get(this.mode);
      return typeof row?.day === 'string' ? row.day : null;
    } finally {
      db.close();
    }
  }

  state(selected?: string): DigestState {
    const db = this.open();
    try {
      db.exec('BEGIN');
      const releases = db.prepare(
        'SELECT day AS date, status, count FROM releases WHERE mode = ? ORDER BY day DESC',
      ).all(this.mode).map(row => ({
        date: row.date as string, status: row.status as ArchiveEntry['status'], count: Number(row.count),
      }));
      const day = selected ?? releases[0]?.date;
      const release = day ? this.release(db, day) : null;
      const previous = release && release.status !== 'ok' && release.cards.length === 0
        ? releases.find(entry => entry.date < release.date && entry.count > 0) : undefined;
      const fallback = previous ? this.release(db, previous.date) : null;
      db.exec('COMMIT');
      return { mode: this.mode, releases, release, fallback };
    } finally {
      db.close();
    }
  }

  private release(db: DatabaseSync, day: string): Release | null {
    const row = db.prepare('SELECT payload FROM releases WHERE mode = ? AND day = ?').get(this.mode, day);
    return row ? JSON.parse(row.payload as string) as Release : null;
  }

  run(date?: string): Promise<Release> {
    const started = new Date();
    const requested = date ?? (this.mode === 'demo' ? this.demoDate : undefined);
    if (requested !== undefined && !isDate(requested)) throw new RangeError('Укажите дату в формате ГГГГ-ММ-ДД.');
    const day = requested ?? localDate(started, this.zone);
    const cutoff = requested ? localMidnight(shiftDate(day, 1), this.zone) : started;
    return this.writeRelease(this.lock(), day, cutoff);
  }

  runScheduled(day: string): Promise<Release> | null {
    const now = new Date();
    if (day !== localDate(now, this.zone)) return null;
    const db = this.lock();
    try {
      if (!this.release(db, day)) return this.writeRelease(db, day, now);
    } catch (error) {
      db.close();
      throw error;
    }
    db.close();
    return null;
  }

  private lock(): DatabaseSync {
    const db = this.open();
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      db.close();
      if (error && typeof error === 'object' && 'errcode' in error && typeof error.errcode === 'number'
        && sqliteBusyCodes.has(error.errcode & 0xff)) throw new RunBusy();
      throw error;
    }
    return db;
  }

  private async writeRelease(db: DatabaseSync, day: string, cutoff: Date): Promise<Release> {
    try {
      migrateItemKeys(db);
      const since = new Date(cutoff.getTime() - this.lookbackMs);
      const xThreads = this.recentXThreads(db, day);
      let incoming: Material[];
      let sources: SourceCheck[];
      try {
        const [materials, checks] = await this.collect(since, xThreads);
        incoming = [...materials];
        sources = checks.map(source => ({
          name: source.name || 'Источник',
          status: sourceStatuses.includes(source.status) ? source.status : 'unavailable',
          detail: source.detail || '',
        }));
      } catch {
        incoming = [];
        sources = [{ name: 'Сбор источников', status: 'unavailable', detail: 'Сбор завершился ошибкой.' }];
      }
      this.storeItems(db, day, since, cutoff, incoming, xThreads);

      const previous = this.release(db, day);
      const cards = new Map((previous?.cards ?? []).map(card => [card.id, card]));
      let ai: Release['ai'] = { status: this.mode === 'demo' ? 'fixture' : 'idle', detail: '' };
      const markReleased = db.prepare('UPDATE items SET released = ?, card_id = ? WHERE mode = ? AND item_key = ?');
      for (const group of this.groups(db, day, cards)) {
        if (!group.pending.length) continue;
        try {
          cards.set(group.id, await this.summarizeGroup(group));
        } catch (error) {
          if (error instanceof QuotaExceeded) {
            ai = { status: 'quota', detail: error.message || 'Исчерпана квота ИИ.' };
            break;
          }
          if (error instanceof SummaryError) {
            ai = { status: 'unavailable', detail: 'Некорректная выжимка. Материал ожидает повторной обработки.' };
            continue;
          }
          ai = { status: 'unavailable', detail: 'Не удалось получить выжимку ИИ.' };
          break;
        }
        for (const key of group.pending) markReleased.run(day, group.id, this.mode, key);
        if (ai.status === 'idle') ai.status = 'ok';
      }

      const checked = (source: SourceCheck) => source.status === 'ok' || (this.mode === 'demo' && source.status === 'fixture');
      let status: Release['status'] = 'failed';
      if (sources.length && sources.every(checked) && ai.status !== 'quota' && ai.status !== 'unavailable') {
        status = 'ok';
      } else if (cards.size || sources.some(source => checked(source) || source.status === 'partial')) {
        status = 'partial';
      }
      const orderedCards = [...cards.values()].sort((first, second) =>
        timestamp(second.published_at) - timestamp(first.published_at));
      const release: Release = {
        date: day, checked_at: localStamp(new Date(), this.zone), status,
        sources, cards: orderedCards, ai,
      };
      db.prepare('INSERT OR REPLACE INTO releases (mode, day, status, count, payload) VALUES (?, ?, ?, ?, ?)')
        .run(this.mode, day, status, cards.size, JSON.stringify(release));
      db.exec('COMMIT');
      return release;
    } finally {
      // Closing also rolls back the transaction when a write fails.
      db.close();
    }
  }

  private recentXThreads(db: DatabaseSync, day: string): string[] {
    const rows = db.prepare(`SELECT payload FROM items WHERE mode = ? AND item_key GLOB 'x:[0-9]*'
      AND first_seen BETWEEN ? AND ? ORDER BY first_seen DESC, rowid DESC`).iterate(this.mode, shiftDate(day, -13), day);
    const roots = new Set<string>();
    for (const { payload } of rows) {
      const root = threadKey(JSON.parse(payload as string));
      if (root?.startsWith('x:')) roots.add(root.slice(2));
      if (roots.size === 10) break;
    }
    return [...roots];
  }

  private independentCandidates(db: DatabaseSync, since: Date, cutoff: Date, incoming: Material[]): Candidate[] {
    const candidates: Candidate[] = [];
    const rememberOfficial = db.prepare('INSERT OR IGNORE INTO official_content (mode, fingerprint) VALUES (?, ?)');
    const knownOfficial = db.prepare('SELECT 1 FROM official_content WHERE mode = ? AND fingerprint = ?');
    for (const item of incoming) {
      const key = canonicalUrl(item.url);
      const published = timestamp(item.published_at);
      if (!key || !Number.isFinite(published) || published >= cutoff.getTime()) continue;
      const hash = fingerprint(item);
      if (this.selection.isOfficial(item)) {
        if (hash) rememberOfficial.run(this.mode, hash);
        continue;
      }
      if (published < since.getTime() || item.repost) continue;
      if (item.target_url && !item.text?.trim() && this.selection.isOfficial({ url: item.target_url })) continue;
      candidates.push({ key, item, fingerprint: hash });
    }
    return candidates.filter(candidate => !candidate.fingerprint || !knownOfficial.get(this.mode, candidate.fingerprint));
  }

  private storeItems(
    db: DatabaseSync, day: string, since: Date, cutoff: Date, incoming: Material[], xThreads: readonly string[],
  ): void {
    const candidates = this.independentCandidates(db, since, cutoff, incoming);
    const trusted = new Set(xThreads);
    const roots = new Map<string, Material>();
    const noKnownThreads = new Set<string>();
    for (const { key, item } of candidates) {
      if (!key.startsWith('x:')) continue;
      const thread = threadKey(item);
      if (!thread) continue;
      if (this.selection.isRelevant(item, noKnownThreads)) trusted.add(thread.slice(2));
      if (key === thread && !this.selection.hasExcludedTerms(item)) roots.set(key, item);
    }
    for (const key of roots.keys()) {
      if (!trusted.has(key.slice(2))) roots.delete(key);
    }

    const findItem = db.prepare('SELECT released, payload FROM items WHERE mode = ? AND item_key = ?');
    const updatePending = db.prepare('UPDATE items SET payload = ?, fingerprint = ? WHERE mode = ? AND item_key = ?');
    const findCopy = db.prepare('SELECT 1 FROM items WHERE mode = ? AND fingerprint = ?');
    const insert = db.prepare('INSERT INTO items (mode, item_key, first_seen, fingerprint, payload) VALUES (?, ?, ?, ?, ?)');
    for (const candidate of candidates) {
      const { key, fingerprint: hash } = candidate;
      const item = this.withThreadContext(db, candidate.item, key, roots);
      if (!this.selection.isRelevant(item, trusted)) continue;
      const existing = findItem.get(this.mode, key);
      if (existing) {
        if (existing.released === null && quality(item) > quality(JSON.parse(existing.payload as string))) {
          updatePending.run(JSON.stringify(item), hash, this.mode, key);
        }
        continue;
      }
      if (hash && words(item.text).length >= 120 && findCopy.get(this.mode, hash)) continue;
      insert.run(this.mode, key, day, hash, JSON.stringify(item));
    }
    // A later official result may identify a mirror still waiting for its summary.
    db.prepare(`DELETE FROM items WHERE mode = ? AND released IS NULL AND fingerprint IN (
      SELECT fingerprint FROM official_content WHERE mode = ?)`).run(this.mode, this.mode);
  }

  private withThreadContext(db: DatabaseSync, item: Material, key: string, roots: Map<string, Material>): Material {
    const thread = threadKey(item);
    if (!thread || thread === key) return item;
    const links = [...(item.links ?? [])];
    const position = links.findIndex(link => canonicalUrl(link.url) === thread);
    if (position >= 0 && links[position].text) return item;
    let parent = roots.get(thread);
    if (!parent) {
      const row = db.prepare('SELECT payload FROM items WHERE mode = ? AND item_key = ?').get(this.mode, thread);
      if (!row) return item;
      parent = JSON.parse(row.payload as string) as Material;
    }
    const { url, source, title, text, author, published_at, content_level, date_basis } = parent;
    const evidence = { url, source, title, text, author, published_at, content_level, date_basis };
    if (position < 0) links.push(evidence);
    else links[position] = evidence;
    return { ...item, links };
  }

  private groups(db: DatabaseSync, day: string, cards: Map<string, Card>): Group[] {
    const groups = new Map<string, Group>([...cards.keys()].map(id => [id, { id, items: [], pending: [] }]));
    const released = db.prepare('SELECT card_id, payload FROM items WHERE mode = ? AND released = ? ORDER BY rowid');
    for (const row of released.iterate(this.mode, day)) {
      groups.get(row.card_id as string)?.items.push(JSON.parse(row.payload as string));
    }

    const pending = db.prepare(`SELECT item_key, payload FROM items
      WHERE mode = ? AND released IS NULL AND first_seen <= ? ORDER BY first_seen, rowid`);
    for (const row of pending.iterate(this.mode, day)) {
      const item = JSON.parse(row.payload as string) as Material;
      const itemKey = row.item_key as string;
      let group = this.matchingGroup(item, [...groups.values()]);
      if (!group) {
        const id = createHash('sha256').update(`${day}|${itemKey}`).digest('hex').slice(0, 20);
        group = { id, items: [], pending: [] };
        groups.set(id, group);
      }
      group.items.push(item);
      group.pending.push(itemKey);
    }
    return [...groups.values()];
  }

  private matchingGroup(item: Material, groups: Group[]): Group | undefined {
    const thread = threadKey(item);
    if (thread) {
      const match = groups.find(group => group.items.some(other => threadKey(other) === thread));
      if (match) return match;
    }
    const topic = this.selection.topic(item);
    if (!topic) return undefined;
    const source = sourceName(item.source);
    const candidates = groups.filter(group => group.items.length > 0 && group.items.every(other =>
      this.selection.topic(other) === topic && sourceName(other.source) !== source));
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private async summarizeGroup(group: Group): Promise<Card> {
    const links = evidenceLinks(group.items);
    const result = await this.summarize(group.items);
    const title = typeof result?.title === 'string' ? result.title.trim() : '';
    const summary = typeof result?.summary === 'string' ? result.summary.trim() : '';
    if (!title || !summary) throw new SummaryError();

    const claims: Card['claims'] = [];
    for (const claim of result.claims ?? []) {
      const text = typeof claim.text === 'string' ? claim.text.trim() : '';
      const linkIds = [...new Set((claim.link_ids ?? []).filter(id => Number.isInteger(id) && id >= 0 && id < links.length))];
      if (claimKinds.includes(claim.kind) && text && linkIds.length) {
        claims.push({ kind: claim.kind, text, link_ids: linkIds });
      }
    }

    const first = group.items[0];
    const latest = group.items.reduce((highest, current) =>
      timestamp(current.published_at) > timestamp(highest.published_at) ? current : highest, first);
    const card: Card = {
      id: group.id, title, summary, claims, links,
      kind: first.kind && kinds.includes(first.kind) ? first.kind : 'article',
      content_level: contentLevels[Math.max(...group.items.map(quality))],
      published_at: latest.published_at,
    };
    if (latest.date_basis === 'updated') card.date_basis = latest.date_basis;
    if (typeof result.addition === 'string' && result.addition.trim()) card.addition = result.addition.trim();
    return card;
  }
}

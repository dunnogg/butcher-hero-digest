import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  QuotaExceeded, SummaryError, type AnalyzeEditorial, type ArchiveEntry, type Card, type ClaimKind, type Collect,
  type Config, type DigestState, type EditorialPlan, type Material, type MaterialKind, type Mode, type Release,
  type SourceCheck, type SourceStatus, type Summarize,
} from './contracts';
import { canonicalUrl, contentLevels, evidenceLinks } from './evidence';
import {
  MaterialSelection, almostCopy, fingerprint, hasEditorialText, materialPlatform, quality,
  redditThreadUrl, sourceName, threadKey, words,
} from './materials';
import { defaultTimezone, isDate, localDate, localMidnight, localStamp, shiftDate, timestamp } from './time';

const kinds: MaterialKind[] = ['discussion', 'article', 'video', 'review', 'guide', 'news'];
const claimKinds: ClaimKind[] = ['observation', 'opinion', 'report'];
const sourceStatuses: SourceStatus[] = ['ok', 'unavailable', 'partial', 'fixture'];
const sqliteBusyCodes = new Set([5, 6]); // SQLITE_BUSY and SQLITE_LOCKED, without extended bits.
const officialArchiveDays = 30;
const officialArchiveLimit = 100;
const knownThreadLimit = 10;

interface Group {
  id: string;
  items: Material[];
  pending: string[];
}

interface EditorialItem {
  key: string;
  item: Material;
  cardId?: string;
}

function comparableText(item: Material): boolean {
  return item.content_level === 'full' && item.kind !== 'video' && item.kind !== 'review';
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
    private readonly clock: () => Date = () => new Date(),
    private readonly analyzeEditorial?: AnalyzeEditorial,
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
        CREATE TABLE IF NOT EXISTS official_full_text (
          mode TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (mode, fingerprint)
        );
        CREATE TABLE IF NOT EXISTS official_materials (
          mode TEXT NOT NULL, item_key TEXT NOT NULL, last_seen TEXT NOT NULL,
          published INTEGER NOT NULL, payload TEXT NOT NULL, PRIMARY KEY (mode, item_key)
        );
        CREATE TABLE IF NOT EXISTS editorial_mirrors (
          mode TEXT NOT NULL, item_key TEXT NOT NULL, fingerprint TEXT NOT NULL, PRIMARY KEY (mode, item_key)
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
    const started = this.clock();
    const requested = date ?? (this.mode === 'demo' ? this.demoDate : undefined);
    if (requested !== undefined && !isDate(requested)) throw new RangeError('Укажите дату в формате ГГГГ-ММ-ДД.');
    const day = requested ?? localDate(started, this.zone);
    const cutoff = requested ? localMidnight(shiftDate(day, 1), this.zone) : started;
    return this.writeRelease(this.lock(), day, cutoff);
  }

  runScheduled(day: string): Promise<Release> | null {
    const now = this.clock();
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
      const xThreads = this.recentThreads(db, day, 'x');
      const redditThreads = this.recentThreads(db, day, 'reddit');
      let incoming: Material[];
      let sources: SourceCheck[];
      try {
        const [materials, checks] = await this.collect(since, xThreads.roots, redditThreads.roots);
        incoming = [...materials];
        sources = checks.map(source => ({
          name: source.name || 'Источник',
          status: sourceStatuses.includes(source.status) ? source.status : 'unavailable',
          detail: source.detail || '',
        }));
        if (this.mode === 'live') {
          for (const source of sources) {
            const name = sourceName(source.name);
            const limited = (name === 'x' && xThreads.limited) || (name === 'reddit' && redditThreads.limited);
            if (limited && (source.status === 'ok' || source.status === 'partial')) {
              source.status = 'partial';
              const detail = `из известных веток за 14 дней в проверку вошли только ${knownThreadLimit}`;
              source.detail = [source.detail, detail].filter(Boolean).join(' · ');
            }
          }
        }
      } catch {
        incoming = [];
        sources = [{ name: 'Сбор источников', status: 'unavailable', detail: 'Сбор завершился ошибкой.' }];
      }
      const official = this.storeItems(db, day, since, cutoff, incoming, xThreads.roots);

      const previous = this.release(db, day);
      const cards = new Map((previous?.cards ?? []).map(card => [card.id, card]));
      let ai: Release['ai'] = { status: this.mode === 'demo' ? 'fixture' : 'idle', detail: '' };
      const items = this.editorialItems(db, day, cards);
      let plan: EditorialPlan | null = null;
      let editorialFailed = false;
      if (items.length && this.mode === 'live' && this.analyzeEditorial) {
        try {
          plan = await this.analyzeEditorial(items.map(({ item }) => item), official);
          if (!Array.isArray(plan?.groups) || !Array.isArray(plan?.mirrors)) throw new SummaryError();
          ai.status = 'ok';
        } catch (error) {
          editorialFailed = true;
          ai = error instanceof QuotaExceeded
            ? { status: 'quota', detail: error.message || 'Исчерпана квота ИИ.' }
            : { status: 'unavailable', detail: 'Не удалось проанализировать материалы. Они ожидают повторной обработки.' };
        }
      }

      const mirrors = plan && !editorialFailed ? this.removeEditorialMirrors(db, items, official, plan) : new Set<number>();
      const groups = editorialFailed ? [] : this.groups(day, cards, items, mirrors, plan);
      const markReleased = db.prepare('UPDATE items SET released = ?, card_id = ? WHERE mode = ? AND item_key = ?');
      for (const group of groups) {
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
        date: day, checked_at: localStamp(this.clock(), this.zone), status,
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

  private recentThreads(db: DatabaseSync, day: string, platform: 'x' | 'reddit') {
    const pattern = platform === 'x' ? 'x:[0-9]*' : 'reddit:*';
    const rows = db.prepare(`SELECT payload FROM items WHERE mode = ? AND item_key GLOB ?
      AND first_seen BETWEEN ? AND ? ORDER BY first_seen DESC, rowid DESC`).iterate(this.mode, pattern, shiftDate(day, -13), day);
    const roots = new Map<string, string>();
    for (const { payload } of rows) {
      const item = JSON.parse(payload as string) as Material;
      const key = threadKey(item);
      if (!key || roots.has(key)) continue;
      const value = platform === 'x' ? key.slice(2) : redditThreadUrl(item);
      if (!value) continue;
      if (roots.size === knownThreadLimit) return { roots: [...roots.values()], limited: true };
      roots.set(key, value);
    }
    return { roots: [...roots.values()], limited: false };
  }

  private storeItems(
    db: DatabaseSync, day: string, since: Date, cutoff: Date, incoming: Material[], xThreads: readonly string[],
  ): Material[] {
    const candidates: (EditorialItem & { hash: string | null })[] = [];
    // Older official_content hashes do not record whether the original was only a snippet.
    const rememberOfficial = db.prepare('INSERT OR IGNORE INTO official_full_text (mode, fingerprint) VALUES (?, ?)');
    const rememberMaterial = db.prepare(`INSERT INTO official_materials (mode, item_key, last_seen, published, payload)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (mode, item_key) DO UPDATE SET
      last_seen = MAX(last_seen, excluded.last_seen), published = excluded.published, payload = excluded.payload`);
    for (const item of incoming) {
      const key = canonicalUrl(item.url);
      const published = timestamp(item.published_at);
      if (!key || !Number.isFinite(published) || published >= cutoff.getTime()) continue;
      const hash = comparableText(item) ? fingerprint(item) : null;
      if (this.selection.isOfficial(item)) {
        if (hash) rememberOfficial.run(this.mode, hash);
        if (hasEditorialText(item)) {
          const { url, title, source, author, published_at, kind, content_level, text } = item;
          rememberMaterial.run(this.mode, key, day, published, JSON.stringify({
            url, title: title.slice(0, 500), source, author, published_at, kind,
            content_level: (text?.length ?? 0) > 6_000 ? 'excerpt' : content_level, text: text?.slice(0, 6_000),
          }));
        }
        continue;
      }
      if (published < since.getTime() || item.repost) continue;
      if (item.target_url && !item.text?.trim() && this.selection.isOfficial({ url: item.target_url })) continue;
      candidates.push({ key, item, hash });
    }
    const official = this.officialArchive(db, day, cutoff);

    const trusted = new Set(xThreads);
    const roots = new Map<string, Material>();
    const noKnownThreads = new Set<string>();
    for (const { key, item } of candidates) {
      const thread = threadKey(item);
      if (!thread || this.selection.hasExcludedTerms(item)) continue;
      if (thread.startsWith('x:') && this.selection.isRelevant(item, noKnownThreads)) trusted.add(thread.slice(2));
      if (key === thread) roots.set(key, item);
    }
    for (const key of roots.keys()) {
      if (key.startsWith('x:') && !trusted.has(key.slice(2))) roots.delete(key);
    }

    const findItem = db.prepare('SELECT released, payload FROM items WHERE mode = ? AND item_key = ?');
    const updatePending = db.prepare('UPDATE items SET payload = ?, fingerprint = ? WHERE mode = ? AND item_key = ?');
    const findCopies = db.prepare('SELECT payload FROM items WHERE mode = ? AND fingerprint = ?');
    const findMirror = db.prepare('SELECT 1 FROM editorial_mirrors WHERE mode = ? AND item_key = ? AND fingerprint = ?');
    const insert = db.prepare('INSERT INTO items (mode, item_key, first_seen, fingerprint, payload) VALUES (?, ?, ?, ?, ?)');
    for (const candidate of candidates) {
      const { key, hash } = candidate;
      if (hash && findMirror.get(this.mode, key, hash)) continue;
      const item = this.withThreadContext(db, candidate.item, key, roots);
      if (!this.selection.isRelevant(item, trusted)) continue;
      const existing = findItem.get(this.mode, key);
      if (existing) {
        if (existing.released === null && quality(item) > quality(JSON.parse(existing.payload as string))) {
          updatePending.run(JSON.stringify(item), hash, this.mode, key);
        }
        continue;
      }
      if (hash && words(item.text).length >= 120 && findCopies.all(this.mode, hash)
        .some(row => comparableText(JSON.parse(row.payload as string)))) continue;
      insert.run(this.mode, key, day, hash, JSON.stringify(item));
    }
    // A later official result may identify a mirror still waiting for its summary.
    const pending = db.prepare(`SELECT item_key, fingerprint, payload FROM items WHERE mode = ? AND released IS NULL
      AND first_seen <= ? AND fingerprint IS NOT NULL`);
    const officialCopy = db.prepare('SELECT 1 FROM official_full_text WHERE mode = ? AND fingerprint = ?');
    const remove = db.prepare('DELETE FROM items WHERE mode = ? AND item_key = ?');
    const fullOriginals = official.filter(comparableText);
    for (const row of pending.all(this.mode, day)) {
      const item = JSON.parse(row.payload as string) as Material;
      if (comparableText(item) && (officialCopy.get(this.mode, row.fingerprint)
        || fullOriginals.some(original => almostCopy(item, original)))) remove.run(this.mode, row.item_key);
    }
    return official;
  }

  private officialArchive(db: DatabaseSync, day: string, cutoff: Date): Material[] {
    const oldest = shiftDate(day, 1 - officialArchiveDays);
    db.prepare('DELETE FROM official_materials WHERE mode = ? AND last_seen < ?').run(this.mode, oldest);
    db.prepare(`DELETE FROM official_materials WHERE mode = ? AND item_key IN (
      SELECT item_key FROM official_materials WHERE mode = ? ORDER BY last_seen DESC, published DESC, item_key
      LIMIT -1 OFFSET ?)`).run(this.mode, this.mode, officialArchiveLimit);
    return db.prepare(`SELECT payload FROM official_materials WHERE mode = ? AND last_seen <= ? AND published < ?
      ORDER BY last_seen DESC, published DESC, item_key`).all(this.mode, day, cutoff.getTime())
      .map(row => JSON.parse(row.payload as string) as Material);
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

  private editorialItems(db: DatabaseSync, day: string, cards: Map<string, Card>): EditorialItem[] {
    const pending = db.prepare(`SELECT item_key, payload FROM items
      WHERE mode = ? AND released IS NULL AND first_seen <= ? ORDER BY first_seen, rowid`);
    const items: EditorialItem[] = pending.all(this.mode, day).map(row => ({
      key: row.item_key as string, item: JSON.parse(row.payload as string) as Material,
    }));
    if (!items.length || !cards.size) return items;

    const released = db.prepare('SELECT item_key, card_id, payload FROM items WHERE mode = ? AND released = ? ORDER BY rowid');
    for (const row of released.iterate(this.mode, day)) {
      const cardId = row.card_id as string;
      if (cards.has(cardId)) items.push({ key: row.item_key as string, cardId, item: JSON.parse(row.payload as string) });
    }
    return items;
  }

  private removeEditorialMirrors(
    db: DatabaseSync, items: EditorialItem[], official: Material[], plan: EditorialPlan,
  ): Set<number> {
    const mirrors = new Set<number>();
    const remember = db.prepare('INSERT OR REPLACE INTO editorial_mirrors (mode, item_key, fingerprint) VALUES (?, ?, ?)');
    const remove = db.prepare('DELETE FROM items WHERE mode = ? AND item_key = ? AND released IS NULL');
    for (const mirror of plan.mirrors) {
      if (!Number.isInteger(mirror?.candidate) || !Number.isInteger(mirror?.official)) continue;
      const candidate = items[mirror.candidate];
      const original = official[mirror.official];
      if (!candidate || candidate.cardId || !original || mirrors.has(mirror.candidate)
        || !comparableText(candidate.item) || !hasEditorialText(candidate.item) || !hasEditorialText(original)) continue;
      remember.run(this.mode, candidate.key, fingerprint(candidate.item));
      remove.run(this.mode, candidate.key);
      mirrors.add(mirror.candidate);
    }
    return mirrors;
  }

  private groups(
    day: string, cards: Map<string, Card>, items: EditorialItem[], mirrors: Set<number>, plan: EditorialPlan | null,
  ): Group[] {
    const groups = new Map<string, Group>();
    const owners = new Map<number, Group>();
    const records = items.map((record, index) => ({ ...record, index }));
    const active = [...records.filter(record => record.cardId),
      ...records.filter(record => !record.cardId && !mirrors.has(record.index))];
    for (const { key, item, cardId, index } of active) {
      let group = cardId ? groups.get(cardId) : this.matchingGroup(item, [...groups.values()], !plan);
      if (!group) {
        const id = cardId ?? createHash('sha256').update(`${day}|${key}`).digest('hex').slice(0, 20);
        group = { id, items: [], pending: [] };
        groups.set(id, group);
      }
      owners.set(index, group);
      group.items.push(item);
      if (!cardId) group.pending.push(key);
    }

    // Keep an existing card ID when adding evidence to today's release. A new item cannot
    // retrospectively merge two cards, and overlapping plans cannot build a chain of topics.
    const merged = new Set<Group>();
    for (const cluster of plan?.groups ?? []) {
      if (!Array.isArray(cluster) || cluster.some(index => !Number.isInteger(index) || index < 0 || index >= items.length)) continue;
      const indices = [...new Set(cluster)].filter(index => !mirrors.has(index)).sort((left, right) => left - right);
      if (new Set(indices.map(index => materialPlatform(items[index].item))).size < 2) continue;
      const members = [...new Set(indices.map(index => owners.get(index)!))];
      const published = members.filter(group => cards.has(group.id));
      if (members.length < 2 || published.length > 1 || members.some(group => merged.has(group))) continue;
      const target = published[0] ?? members[0];
      for (const group of members) {
        merged.add(group);
        if (group === target) continue;
        target.items.push(...group.items);
        target.pending.push(...group.pending);
        groups.delete(group.id);
      }
    }
    return [...groups.values()];
  }

  private matchingGroup(item: Material, groups: Group[], useConfiguredTopic: boolean): Group | undefined {
    const thread = threadKey(item);
    if (thread) {
      const match = groups.find(group => group.items.some(other => threadKey(other) === thread));
      if (match) return match;
    }
    if (!useConfiguredTopic) return undefined;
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

    const videos = new Set(group.items.filter(item => item.kind === 'video').map(item => canonicalUrl(item.url)));
    for (const index of result.video_link_ids ?? []) {
      if (!Number.isInteger(index) || index < 0 || index >= links.length) continue;
      const link = links[index];
      const key = canonicalUrl(link.url);
      if (!key || (!/^youtube:[^:]+$/.test(key) && !videos.has(key))) continue;
      link.content_level = 'full';
      link.content_basis = 'video';
    }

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
      content_level: links.some(link => link.content_basis === 'video')
        ? 'full' : contentLevels[Math.max(...group.items.map(quality))],
      published_at: latest.published_at,
    };
    if (latest.date_basis === 'updated') card.date_basis = latest.date_basis;
    if (typeof result.addition === 'string' && result.addition.trim()) card.addition = result.addition.trim();
    return card;
  }
}

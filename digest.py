"""Select independent materials and store daily digests in SQLite."""

import hashlib
import json
import re
import sqlite3
import unicodedata
from contextlib import closing
from dataclasses import dataclass
from datetime import date as calendar_date, datetime, time, timedelta, timezone
from pathlib import Path
from urllib.parse import parse_qsl, unquote, urlencode, urlsplit
from zoneinfo import ZoneInfo


class QuotaExceeded(RuntimeError):
    """The summarizer has exhausted its provider quota."""


class RunBusy(RuntimeError):
    """Another process or thread is already updating the database."""


KINDS = {'discussion', 'article', 'video', 'review', 'guide', 'news'}
CLAIM_KINDS = {'observation', 'opinion', 'report'}
SOURCE_STATUSES = {'ok', 'unavailable', 'partial', 'fixture'}
CONTENT_LEVELS = {'title': 0, 'excerpt': 1, 'full': 2}
REDDIT_HOSTS = {'reddit.com', 'old.reddit.com', 'new.reddit.com', 'm.reddit.com'}
X_HOSTS = {'x.com', 'twitter.com', 'mobile.twitter.com', 'mobile.x.com'}
YOUTUBE_HOSTS = {'youtube.com', 'm.youtube.com', 'youtu.be'}
TRACKING_PARAMS = {'fbclid', 'gclid', 'dclid', 'ref_src', 'mc_cid', 'mc_eid', 'si'}


def _words(text):
    normalized = unicodedata.normalize('NFKC', str(text or '')).casefold().replace('ё', 'е')
    return ' '.join(re.findall(r'[^\W_]+', normalized))


def _contains(words, terms):
    return any(f' {term} ' in f' {words} ' for term in terms)


def _url(value):
    if not isinstance(value, str) or re.search(r'[\s\x00-\x1f\x7f\\]', value):
        return None
    try:
        parsed = urlsplit(value)
        if (parsed.scheme.lower() in {'http', 'https'} and parsed.hostname
                and parsed.username is None and parsed.password is None):
            parsed.port  # Validate the port before returning a link to the browser.
            return parsed
    except ValueError:
        pass
    return None


def _host(url):
    return url.hostname.lower().rstrip('.').removeprefix('www.')


def _platform(url):
    host = _host(url)
    if host in REDDIT_HOSTS or host == 'redd.it':
        return 'reddit'
    if host in X_HOSTS:
        return 'x'
    if host in YOUTUBE_HOSTS:
        return 'youtube'
    if host in {'facebook.com', 'm.facebook.com', 'mbasic.facebook.com'}:
        return 'facebook'
    if host in {'instagram.com', 'm.instagram.com'}:
        return 'instagram'
    if host in {'tiktok.com', 'm.tiktok.com'}:
        return 'tiktok'
    return None


def _source_name(name):
    name = _words(name)
    return 'x' if name in {'twitter', 'x twitter'} else name


def _parts(url):
    return [unquote(part) for part in url.path.strip('/').split('/') if part]


def canonical_url(value):
    """Return a stable identity for an HTTP(S) link, including comment IDs."""
    url = _url(value)
    if not url:
        return None
    parts = _parts(url)
    query = parse_qsl(url.query, keep_blank_values=True)
    params = dict(query)
    platform = _platform(url)
    if platform == 'reddit':
        if _host(url) == 'redd.it' and parts:
            return 'reddit:' + parts[0].lower()
        match = re.match(r'^/(?:r/[^/]+/|u/[^/]+/|user/[^/]+/)?comments/([a-z0-9]+)'
                         r'(?:/[^/]*/([a-z0-9]+))?(?:/|$)', url.path, re.IGNORECASE)
        if match:
            comment = match[2] or params.get('comment') or params.get('commentId')
            if not comment and url.fragment.startswith(('t1_', 'comment-')):
                comment = re.split(r'[_-]', url.fragment, maxsplit=1)[-1]
            key = 'reddit:' + match[1].lower()
            return f'{key}:{comment.lower().removeprefix("t1_")}' if comment else key
    if platform == 'x':
        match = re.search(r'/status(?:es)?/(\d+)(?:/|$)', url.path)
        if match:
            return 'x:' + match[1]
    if platform == 'youtube':
        video = params.get('v') if url.path == '/watch' else None
        if _host(url) == 'youtu.be' and parts:
            video = parts[0]
        elif len(parts) >= 2 and parts[0] in {'shorts', 'live', 'embed'}:
            video = parts[1]
        if video:
            return f'youtube:{video}:{params["lc"]}' if params.get('lc') else f'youtube:{video}'
    port = f':{url.port}' if url.port is not None and url.port not in {80, 443} else ''
    useful_query = sorted((key, val) for key, val in query
                          if not key.lower().startswith('utm_') and key.lower() not in TRACKING_PARAMS)
    return f'{_host(url)}{port}{url.path.rstrip("/")}?{urlencode(useful_query)}'


def _timestamp(value):
    if not isinstance(value, str):
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed.replace(tzinfo=timezone.utc) if parsed.tzinfo is None else parsed


def evidence_links(items):
    """Return collector evidence in the same order used for claim indices."""
    found = {}
    for item in items:
        for link in (item, *(item.get('links') or ())):
            url = link.get('url')
            key = canonical_url(url)
            if not key or key in found:
                continue
            evidence = {
                'url': url,
                'title': link.get('title') or url,
                'author': link.get('author') or '',
                'source': link.get('source') or item.get('source') or '',
                'published_at': link.get('published_at') or '',
            }
            if link.get('date_basis') == 'updated':
                evidence['date_basis'] = 'updated'
            if link.get('content_level') in CONTENT_LEVELS:
                evidence['content_level'] = link['content_level']
            found[key] = evidence
    return list(found.values())


def _account(value):
    return str(value or '').strip().casefold().lstrip('@').removeprefix('r/').removeprefix('u/')


def _url_accounts(url):
    parts = _parts(url)
    platform = _platform(url)
    if platform == 'reddit' and len(parts) >= 2 and parts[0].lower() in {'r', 'u', 'user'}:
        return {_account(parts[1])}
    if platform == 'x' and len(parts) >= 2 and parts[1].lower() in {'status', 'statuses'}:
        return {_account(parts[0])}
    if platform == 'youtube' and parts:
        if parts[0].startswith('@'):
            return {_account(parts[0])}
        if len(parts) >= 2 and parts[0].lower() in {'channel', 'c', 'user'}:
            return {_account(parts[1])}
    if platform in {'facebook', 'instagram'} and parts:
        if platform == 'instagram' and parts[0].lower() == 'stories' and len(parts) >= 2:
            return {_account(parts[1])}
        return {_account(parts[0])}
    if platform == 'tiktok' and parts and parts[0].startswith('@'):
        return {_account(parts[0])}
    return set()


def _prefix_matches(url, prefix):
    if _host(url) != _host(prefix):
        return False
    path = prefix.path.rstrip('/')
    if url.path.rstrip('/') != path and not url.path.startswith(path + '/'):
        return False
    query = set(parse_qsl(url.query, keep_blank_values=True))
    return query.issuperset(parse_qsl(prefix.query, keep_blank_values=True))


def _thread(item):
    key = canonical_url(item['url'])
    if key and key.startswith('reddit:'):
        return ':'.join(key.split(':', 2)[:2])
    if key and key.startswith('x:'):
        root = canonical_url(item.get('thread_url'))
        return root if root and root.startswith('x:') else key
    return None


def _item_text(item):
    return _words(f'{item.get("title", "")} {item.get("text", "")}')


def _fingerprint(item):
    body = _words(item.get('text'))
    if len(body) >= 35 and len(body.split()) >= 6:
        return hashlib.sha256(body.encode()).hexdigest()
    return None


def _quality(item):
    return CONTENT_LEVELS.get(item.get('content_level'), bool(item.get('text')))


@dataclass
class _Group:
    card_id: str
    items: list
    pending: list


class Digest:
    def __init__(self, db_path, mode, collect, summarize, config):
        self.path = Path(db_path)
        self.mode = mode
        self.collect = collect
        self.summarize = summarize
        self.zone = ZoneInfo(config.get('timezone', 'Europe/Moscow'))
        lookback = config.get('lookback_hours', 24)
        self.lookback = timedelta(hours=config.get('live_lookback_hours', lookback) if mode == 'live' else lookback)
        self.demo_date = config.get('demo_date')
        self.aliases = self._terms(config.get('aliases', ['Butcher Hero']))
        self.game_context = self._terms(config.get('game_context', []))
        self.game_hosts = {host.lower().strip().removeprefix('www.').rstrip('.')
                           for host in config.get('game_hosts', [])}
        self.game_subreddits = {_account(name) for name in config.get('reddit_subreddits', [])}
        self.excluded_terms = self._terms(config.get('excluded_terms', []))
        self.topics = {topic: self._terms(terms) for topic, terms in config.get('topics', {}).items()}
        self.official_domains = {domain.casefold().strip().removeprefix('www.').rstrip('.')
                                 for domain in config.get('official_domains', []) if domain.strip()}
        self.official_prefixes = tuple(filter(None, map(_url, config.get('official_url_prefixes', []))))
        accounts = config.get('official_accounts', {})
        if isinstance(accounts, list):
            accounts = {'*': accounts}
        self.official_accounts = {
            _source_name(source): set(filter(None, map(_account, names)))
            for source, names in accounts.items()
        }
        self._initialize()

    @staticmethod
    def _terms(terms):
        return tuple(filter(None, map(_words, terms)))

    def _initialize(self):
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with closing(self._connect()) as db:
            if db.execute('PRAGMA journal_mode').fetchone()[0] != 'wal':
                db.execute('PRAGMA journal_mode = WAL')
            db.executescript('''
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
            ''')

    def _connect(self):
        return sqlite3.connect(self.path, timeout=0.15)

    def last_run_date(self):
        with closing(self._connect()) as db:
            return db.execute('SELECT MAX(day) FROM releases WHERE mode = ?', (self.mode,)).fetchone()[0]

    def state(self, date=None):
        with closing(self._connect()) as db, db:
            db.execute('BEGIN')
            archive = [dict(date=day, status=status, count=count) for day, status, count in db.execute(
                'SELECT day, status, count FROM releases WHERE mode = ? ORDER BY day DESC', (self.mode,)
            )]
            chosen = date if date is not None else (archive[0]['date'] if archive else None)
            release = self._release(db, chosen)
        return {'mode': self.mode, 'releases': archive, 'release': release}

    def _release(self, db, day):
        row = db.execute('SELECT payload FROM releases WHERE mode = ? AND day = ?', (self.mode, day)).fetchone()
        return json.loads(row[0]) if row else None

    def run(self, date=None):
        started = datetime.now(self.zone)
        requested = date or (self.demo_date if self.mode == 'demo' else None)
        day = calendar_date.fromisoformat(requested) if requested else started.date()
        cutoff = (datetime.combine(day + timedelta(days=1), time.min, self.zone)
                  if requested else started).astimezone(timezone.utc)
        with closing(self._connect()) as db, db:
            try:
                db.execute('BEGIN IMMEDIATE')
            except sqlite3.OperationalError as error:
                if 'locked' in str(error).lower() or 'busy' in str(error).lower():
                    raise RunBusy('Обновление уже выполняется.') from error
                raise
            return self._run(db, day.isoformat(), cutoff)

    def _run(self, db, day, cutoff):
        since = cutoff - self.lookback
        x_threads = self._recent_x_threads(db, day)
        try:
            incoming, sources = self.collect(since, x_threads)
            incoming = list(incoming)
            sources = [self._source_status(source) for source in sources]
        except Exception:
            incoming = []
            sources = [{'name': 'Сбор источников', 'status': 'unavailable',
                        'detail': 'Сбор завершился ошибкой.'}]
        self._store_items(db, day, since, cutoff, incoming, x_threads)
        previous = self._release(db, day)
        cards = {card['id']: card for card in previous['cards']} if previous else {}
        ai = {'status': 'fixture' if self.mode == 'demo' else 'idle', 'detail': ''}
        for group in self._groups(db, day, cards):
            if not group.pending:
                continue
            try:
                cards[group.card_id] = self._summarize(group)
            except QuotaExceeded as error:
                ai = {'status': 'quota', 'detail': str(error) or 'Исчерпана квота ИИ.'}
                break
            except ValueError:
                ai = {'status': 'unavailable', 'detail': 'Некорректная выжимка. Материал ожидает повторной обработки.'}
                continue
            except Exception:
                ai = {'status': 'unavailable', 'detail': 'Не удалось получить выжимку ИИ.'}
                break
            db.executemany('UPDATE items SET released = ?, card_id = ? WHERE mode = ? AND item_key = ?',
                           [(day, group.card_id, self.mode, key) for key in group.pending])
            if ai['status'] == 'idle':
                ai['status'] = 'ok'

        checked = {'ok', 'fixture'} if self.mode == 'demo' else {'ok'}
        all_checked = bool(sources) and all(source['status'] in checked for source in sources)
        if all_checked and ai['status'] not in {'quota', 'unavailable'}:
            status = 'ok'
        elif cards or any(source['status'] in checked | {'partial'} for source in sources):
            status = 'partial'
        else:
            status = 'failed'
        ordered_cards = sorted(cards.values(), key=lambda card: _timestamp(card['published_at']), reverse=True)
        release = {
            'date': day,
            'checked_at': datetime.now(self.zone).isoformat(timespec='seconds'),
            'status': status,
            'sources': sources,
            'cards': ordered_cards,
            'ai': ai,
        }
        db.execute('INSERT OR REPLACE INTO releases VALUES (?, ?, ?, ?, ?)',
                   (self.mode, day, status, len(cards), json.dumps(release, ensure_ascii=False)))
        return release

    @staticmethod
    def _source_status(source):
        return {
            'name': source.get('name') or 'Источник',
            'status': source['status'] if source.get('status') in SOURCE_STATUSES else 'unavailable',
            'detail': source.get('detail') or '',
        }

    def _official(self, item):
        author = {_account(item.get('account')), _account(item.get('author'))} - {''}
        for value in (item.get('url'), item.get('publisher_url')):
            url = _url(value)
            if not url:
                continue
            host = _host(url)
            if any(host == domain or host.endswith('.' + domain) for domain in self.official_domains):
                return True
            if any(_prefix_matches(url, prefix) for prefix in self.official_prefixes):
                return True
            platform = _platform(url) or _source_name(item.get('source'))
            accounts = self.official_accounts.get(platform, set()) | self.official_accounts.get('', set())
            if accounts & (author | _url_accounts(url)):
                return True
        return False

    def _recent_x_threads(self, db, day):
        earliest = (calendar_date.fromisoformat(day) - timedelta(days=13)).isoformat()
        rows = db.execute('''SELECT payload FROM items WHERE mode = ? AND item_key GLOB 'x:[0-9]*'
                             AND first_seen BETWEEN ? AND ? ORDER BY first_seen DESC, rowid DESC''',
                          (self.mode, earliest, day))
        observed = {}
        for (payload,) in rows:
            thread = _thread(json.loads(payload))
            if thread and thread.startswith('x:'):
                observed[thread.removeprefix('x:')] = None
                if len(observed) == 10:
                    break
        return tuple(observed)

    def _relevant(self, item, x_threads):
        words = _item_text(item)
        if _contains(words, self.excluded_terms):
            return False
        if _contains(words, self.aliases + self.game_context):
            return True
        if self._game_location(item['url']):
            return True
        thread = _thread(item)
        if not thread:
            return False
        if thread.startswith('x:') and thread.removeprefix('x:') in x_threads:
            return True
        for link in item.get('links') or ():
            if canonical_url(link.get('url')) != thread:
                continue
            context = _item_text(link)
            if not _contains(context, self.excluded_terms) and (
                self._game_location(link['url']) or _contains(context, self.aliases + self.game_context)
            ):
                return True
        return False

    def _game_location(self, value):
        url = _url(value)
        if not url:
            return False
        if _host(url) in self.game_hosts:
            return True
        if _platform(url) == 'reddit':
            parts = _parts(url)
            return len(parts) >= 2 and parts[0].lower() == 'r' and _account(parts[1]) in self.game_subreddits
        return False

    def _with_thread_context(self, db, item, key, batch_roots):
        thread = _thread(item)
        if not thread or thread == key:
            return item
        links = list(item.get('links') or ())
        position = next((index for index, link in enumerate(links)
                         if canonical_url(link.get('url')) == thread), None)
        if position is not None and links[position].get('text'):
            return item
        parent = batch_roots.get(thread)
        if parent is None:
            row = db.execute('SELECT payload FROM items WHERE mode = ? AND item_key = ?',
                             (self.mode, thread)).fetchone()
            if not row:
                return item
            parent = json.loads(row[0])
        evidence = {field: parent[field] for field in
                    ('url', 'source', 'title', 'text', 'author', 'published_at', 'content_level')
                    if field in parent}
        if position is None:
            links.append(evidence)
        else:
            links[position] = evidence
        return {**item, 'links': links}

    def _independent_candidates(self, db, since, cutoff, incoming):
        candidates = []
        for item in incoming:
            key = canonical_url(item.get('url'))
            published = _timestamp(item.get('published_at'))
            if not key or published is None or published >= cutoff:
                continue
            fingerprint = _fingerprint(item)
            if self._official(item):
                if fingerprint:
                    db.execute('INSERT OR IGNORE INTO official_content VALUES (?, ?)', (self.mode, fingerprint))
                continue
            if published < since or item.get('repost'):
                continue
            target = item.get('target_url')
            if target and not (item.get('text') or '').strip() and self._official({'url': target}):
                continue
            candidates.append((key, fingerprint, item))

        independent = []
        for key, fingerprint, item in candidates:
            if fingerprint and db.execute('SELECT 1 FROM official_content WHERE mode = ? AND fingerprint = ?',
                                          (self.mode, fingerprint)).fetchone():
                continue
            independent.append((key, fingerprint, item))
        return independent

    def _store_items(self, db, day, since, cutoff, incoming, x_threads):
        candidates = self._independent_candidates(db, since, cutoff, incoming)
        trusted = set(x_threads)
        roots = {}
        for key, _, item in candidates:
            if not key.startswith('x:'):
                continue
            thread = _thread(item)
            if self._relevant(item, ()):
                trusted.add(thread.removeprefix('x:'))
            if key == thread and not _contains(_item_text(item), self.excluded_terms):
                roots[key] = item
        roots = {key: root for key, root in roots.items() if key.removeprefix('x:') in trusted}

        for key, fingerprint, item in candidates:
            item = self._with_thread_context(db, item, key, roots)
            if not self._relevant(item, trusted):
                continue
            existing = db.execute('SELECT released, payload FROM items WHERE mode = ? AND item_key = ?',
                                  (self.mode, key)).fetchone()
            if existing:
                released, payload = existing
                old = json.loads(payload)
                if released is None and _quality(item) > _quality(old):
                    db.execute('UPDATE items SET payload = ?, fingerprint = ? WHERE mode = ? AND item_key = ?',
                               (json.dumps(item, ensure_ascii=False), fingerprint, self.mode, key))
                continue
            if fingerprint and len(_words(item.get('text'))) >= 120 and db.execute(
                'SELECT 1 FROM items WHERE mode = ? AND fingerprint = ?', (self.mode, fingerprint)
            ).fetchone():
                continue
            db.execute('INSERT INTO items VALUES (?, ?, ?, NULL, NULL, ?, ?)',
                       (self.mode, key, day, fingerprint, json.dumps(item, ensure_ascii=False)))

        # A late official source can expose a mirror collected on an earlier run.
        db.execute('''DELETE FROM items WHERE mode = ? AND released IS NULL AND fingerprint IN (
                          SELECT fingerprint FROM official_content WHERE mode = ?
                      )''', (self.mode, self.mode))

    def _topic(self, item):
        explicit = item.get('topic')
        if explicit in self.topics:
            return explicit
        headline = _words(item.get('title'))
        for words in (headline, _words(item.get('text'))):
            matches = [topic for topic, terms in self.topics.items() if _contains(words, terms)]
            if matches:
                return matches[0] if len(matches) == 1 else None
        return ('headline', headline) if len(headline.split()) >= 5 else None

    def _groups(self, db, day, cards):
        groups = {card_id: _Group(card_id, [], []) for card_id in cards}
        for card_id, payload in db.execute('''SELECT card_id, payload FROM items
                                             WHERE mode = ? AND released = ? ORDER BY rowid''', (self.mode, day)):
            groups[card_id].items.append(json.loads(payload))

        for key, payload in db.execute('''SELECT item_key, payload FROM items
                                         WHERE mode = ? AND released IS NULL AND first_seen <= ?
                                         ORDER BY first_seen, rowid''', (self.mode, day)):
            item = json.loads(payload)
            group = self._matching_group(item, groups.values())
            if group is None:
                card_id = hashlib.sha256(f'{day}|{key}'.encode()).hexdigest()[:20]
                group = groups[card_id] = _Group(card_id, [], [])
            group.items.append(item)
            group.pending.append(key)
        return groups.values()

    def _matching_group(self, item, groups):
        thread = _thread(item)
        if thread:
            for group in groups:
                if any(_thread(other) == thread for other in group.items):
                    return group
        topic = self._topic(item)
        if not topic:
            return None
        source = _source_name(item.get('source'))
        candidates = [group for group in groups
                      if {self._topic(other) for other in group.items} == {topic}
                      and source not in {_source_name(other.get('source')) for other in group.items}]
        return candidates[0] if len(candidates) == 1 else None

    def _summarize(self, group):
        links = evidence_links(group.items)
        result = self.summarize(group.items)
        title, summary = result['title'].strip(), result['summary'].strip()
        if not title or not summary:
            raise ValueError('The summarizer returned an empty title or summary')
        claims = []
        for claim in result.get('claims') or ():
            kind = claim.get('kind')
            text = claim.get('text')
            indices = list(dict.fromkeys(index for index in claim.get('link_ids') or ()
                                         if type(index) is int and 0 <= index < len(links)))
            if kind in CLAIM_KINDS and isinstance(text, str) and text.strip() and indices:
                claims.append({'kind': kind, 'text': text.strip(), 'link_ids': indices})
        latest = max(group.items, key=lambda item: _timestamp(item['published_at']))
        kind = group.items[0].get('kind')
        level = max(_quality(item) for item in group.items)
        card = {
            'id': group.card_id,
            'title': title,
            'summary': summary,
            'kind': kind if kind in KINDS else 'article',
            'content_level': ('title', 'excerpt', 'full')[level],
            'claims': claims,
            'links': links,
            'published_at': latest['published_at'],
        }
        if latest.get('date_basis') == 'updated':
            card['date_basis'] = 'updated'
        if isinstance(result.get('addition'), str) and result['addition'].strip():
            card['addition'] = result['addition'].strip()
        return card

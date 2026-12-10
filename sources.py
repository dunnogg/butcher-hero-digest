"""Network and saved-data sources for the Butcher Hero digest."""

import base64
import json
import os
import re
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone
from email.utils import parsedate_to_datetime
from html import unescape
from html.parser import HTMLParser
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode, urljoin, urlsplit
from urllib.request import Request, urlopen


USER_AGENT = "script:butcher-hero-digest:0.1 (public content monitor)"
DEFAULT_ALIASES = ("Butcher Hero", "ButcherHero", "Hook and Chew RPG", "Бутчер Хиро")
DEFAULT_SITES = (
    "https://butcher-hero.wiki/sitemap.xml",
    "https://butcherhero.wiki/sitemap.xml",
    "https://butcherhero.com/sitemap-index.xml",
    "https://pup10.com/sitemap.xml",
)
WIKI_DOMAINS = {"butcher-hero.wiki", "butcherhero.wiki", "butcherhero.com"}
HTTP_ERRORS = (OSError, ValueError, UnicodeError, ET.ParseError)
MAX_RESPONSE = 5 * 1024 * 1024
MAX_PAGES = 3
MAX_SITE_PAGES = 100
# One recent-search query fits 12 conversation operators, including 20-digit IDs.
MAX_X_THREADS = 12
X_THREAD_ID = re.compile(r"[0-9]{1,20}")


class _UndatedPage(ValueError):
    pass


def _fetch(url, *, timeout, headers=None, data=None):
    request = Request(url, headers={"User-Agent": USER_AGENT, **(headers or {})}, data=data)
    with urlopen(request, timeout=timeout) as response:
        body = response.read(MAX_RESPONSE + 1)
        if len(body) > MAX_RESPONSE:
            raise ValueError("ответ превышает лимит размера")
        return body, response.url


def _json(url, **kwargs):
    body, _ = _fetch(url, **kwargs)
    result = json.loads(body)
    if not isinstance(result, dict):
        raise ValueError("ожидался JSON-объект")
    return result


def _url(base, **params):
    return f"{base}?{urlencode(params)}"


def _utc(value):
    try:
        if isinstance(value, datetime):
            date = value
        elif isinstance(value, str) and value.strip():
            try:
                date = datetime.fromisoformat(value.strip().replace("Z", "+00:00"))
            except ValueError:
                date = parsedate_to_datetime(value.strip())
        elif isinstance(value, (int, float)):
            date = datetime.fromtimestamp(value, timezone.utc)
        else:
            return None
        return date.replace(tzinfo=date.tzinfo or timezone.utc).astimezone(timezone.utc)
    except (ValueError, TypeError, OSError, OverflowError):
        return None


def _stamp(date):
    return date.isoformat(timespec="seconds").replace("+00:00", "Z")


def _recent(value, since):
    date = _utc(value)
    return date if date and date >= since else None


def _plain(value):
    return " ".join(unescape(value or "").split())


def _substantive(text):
    words = " ".join(re.findall(r"[^\W_]+", text.casefold()))
    return bool(words) and not re.fullmatch(
        r"1|yes|no|yep|nice|lol|same(?: here)?|me too|this|agree(?:d)?|"
        r"thanks(?: a lot)?|thank you|да|нет|тоже|согласен|спасибо|удалено",
        words,
    )


def _status(name, status, detail):
    return {"name": name, "status": status, "detail": detail}


def _error(error):
    if isinstance(error, HTTPError):
        return f"HTTP {error.code}"
    if isinstance(error, URLError):
        reason = error.reason
        return "тайм-аут" if isinstance(reason, TimeoutError) else "ошибка соединения"
    if isinstance(error, TimeoutError):
        return "тайм-аут"
    if isinstance(error, _UndatedPage):
        return "дата публикации не указана"
    if isinstance(error, OSError):
        return "ошибка соединения"
    return "некорректный ответ"


def _report(name, notes, errors):
    status = ("partial" if notes else "unavailable") if errors else "ok"
    return _status(name, status, " · ".join([*notes, *errors]))


def _host(url):
    return (urlsplit(url).hostname or "").lower().removeprefix("www.")


def _web_url(url):
    parts = urlsplit(url)
    return parts.scheme in {"http", "https"} and bool(parts.hostname) and parts.username is None


def _unique(items):
    unique = {}
    for item in items:
        unique.setdefault(item["url"], item)
    return list(unique.values())


def _mechanics_query(aliases):
    return f"{aliases[0]} Boss Tower"


def _reddit_rows(payload):
    data = payload.get("data") or {}
    if not isinstance(data, dict) or not isinstance(data.get("children"), list):
        raise ValueError("Reddit не вернул листинг")
    return data["children"], data.get("after")


def _reddit_permalink(path):
    if not path:
        return ""
    parsed = urlsplit(path)
    if parsed.scheme and _host(path) not in {"reddit.com", "old.reddit.com", "oauth.reddit.com"}:
        return ""
    return "https://www.reddit.com" + parsed.path if parsed.path.startswith("/r/") else ""


def _reddit_item(row, since, thread=None):
    data = row.get("data") or {}
    date = _recent(data.get("created_utc"), since)
    permalink = _reddit_permalink(data.get("permalink"))
    if not date or not permalink:
        return None
    title = _plain(data.get("title") or data.get("link_title"))
    text = _plain(data.get("selftext") or data.get("body"))
    if text in {"[removed]", "[deleted]"}:
        text = ""
    author = data.get("author") or ""
    item = {
        "source": "Reddit", "kind": "discussion", "title": title,
        "url": permalink, "author": author, "account": author,
        "published_at": _stamp(date), "text": text,
        "content_level": "full" if text else "title",
    }
    if row.get("kind") == "t1":
        if not _substantive(text):
            return None
        parent = thread or {}
        parent_url = _reddit_permalink(parent.get("permalink"))
        if not parent_url:
            parent_url = permalink.rstrip("/").rsplit("/", 1)[0] + "/"
        parent_title = _plain(parent.get("title")) or title
        if not parent_title:
            parent_title = "Обсуждение Butcher Hero в Reddit"
        link = {"url": parent_url, "title": parent_title, "author": parent.get("author") or "",
                "text": _plain(parent.get("selftext"))}
        parent_date = _utc(parent.get("created_utc"))
        if parent_date:
            link["published_at"] = _stamp(parent_date)
        item.update(title=parent_title, thread_url=parent_url, links=[link])
    else:
        external = data.get("url_overridden_by_dest") or data.get("url") or ""
        if data.get("crosspost_parent") and not text:
            item["repost"] = True
        if _web_url(external) and _host(external) not in {"reddit.com", "old.reddit.com", "redd.it"}:
            item["target_url"] = external
            if text:
                item["links"] = [{"url": external, "title": "Ссылка автора публикации"}]
    return item if item["title"] else None


def _reddit(since, timeout, aliases, subreddits):
    notes, errors, items, comments = [], [], [], []
    user_agent = os.environ.get("REDDIT_USER_AGENT") or USER_AGENT
    headers = {"User-Agent": user_agent}
    client_id = os.environ.get("REDDIT_CLIENT_ID")
    client_secret = os.environ.get("REDDIT_CLIENT_SECRET")
    token = ""
    if client_id and client_secret:
        basic = base64.b64encode(f"{client_id}:{client_secret}".encode()).decode("ascii")
        try:
            payload = _json(
                "https://www.reddit.com/api/v1/access_token", timeout=timeout,
                headers={**headers, "Authorization": f"Basic {basic}",
                         "Content-Type": "application/x-www-form-urlencoded"},
                data=b"grant_type=client_credentials",
            )
            token = payload.get("access_token") or ""
            if not token:
                raise ValueError("Reddit не выдал OAuth-токен")
        except HTTP_ERRORS as error:
            errors.append(f"OAuth: {_error(error)}")
    elif client_id or client_secret:
        errors.append("для OAuth нужны REDDIT_CLIENT_ID и REDDIT_CLIENT_SECRET")

    def request(path, **params):
        if token:
            try:
                return _json(_url(f"https://oauth.reddit.com{path}", raw_json=1, **params),
                             timeout=timeout, headers={**headers, "Authorization": f"Bearer {token}"})
            except HTTPError as error:
                if error.code not in {401, 403, 429}:
                    raise
        return _json(_url(f"https://www.reddit.com{path}.json", raw_json=1, **params),
                     timeout=timeout, headers=headers)

    def fetch_listing(name, path, sink, **params):
        after = None
        fetched = False
        try:
            for _ in range(MAX_PAGES):
                page = {**params, "limit": 100}
                if after:
                    page["after"] = after
                rows, after = _reddit_rows(request(path, **page))
                fetched = True
                sink.extend(rows)
                dates = [_utc((row.get("data") or {}).get("created_utc")) for row in rows]
                if not after or any(date and date < since for date in dates):
                    break
            else:
                errors.append(f"{name}: достигнут лимит страниц")
        except HTTP_ERRORS as error:
            errors.append(f"{name}: {_error(error)}")
        if fetched:
            notes.append(f"{name} проверен")

    search_term = " OR ".join([*(f'"{alias}"' for alias in aliases), f'({_mechanics_query(aliases)})'])
    posts = []
    fetch_listing("глобальный поиск", "/search", posts, q=search_term, sort="new", type="link")
    for sub in subreddits:
        if not re.fullmatch(r"[A-Za-z0-9_]+", sub):
            errors.append("некорректное имя сабреддита")
            continue
        fetch_listing(f"комментарии r/{sub}", f"/r/{sub}/comments", comments)

    threads = {row["data"].get("name"): row["data"] for row in posts if row.get("data")}
    recent_comments = [
        row for row in comments if _recent((row.get("data") or {}).get("created_utc"), since)
    ]
    missing = list(dict.fromkeys(
        row["data"].get("link_id") for row in recent_comments
        if row["data"].get("link_id") and row["data"]["link_id"] not in threads
    ))
    for offset in range(0, len(missing), 100):
        try:
            parents, _ = _reddit_rows(request("/api/info", id=",".join(missing[offset:offset + 100])))
            threads.update({row["data"].get("name"): row["data"] for row in parents if row.get("data")})
        except HTTP_ERRORS as error:
            errors.append(f"контекст старых веток: {_error(error)}")
            break
    for row in posts + recent_comments:
        data = row.get("data") or {}
        item = _reddit_item(row, since, threads.get(data.get("link_id")))
        if item:
            items.append(item)
    items = _unique(items)
    if notes:
        notes.append(f"материалов: {len(items)}")
    return items, _report("Reddit", notes, errors)


def _youtube(since, timeout, aliases):
    key = os.environ.get("YOUTUBE_API_KEY")
    if not key:
        return [], _status("YouTube", "unavailable", "нужен YOUTUBE_API_KEY")
    endpoint = "https://www.googleapis.com/youtube/v3"
    snippets = {}
    notes, errors = [], []
    for query in ("|".join(aliases), _mechanics_query(aliases)):
        token = None
        fetched = False
        try:
            for _ in range(MAX_PAGES):
                params = {"part": "snippet", "type": "video", "q": query, "order": "date",
                          "publishedAfter": _stamp(since), "maxResults": 50, "key": key}
                if token:
                    params["pageToken"] = token
                payload = _json(_url(f"{endpoint}/search", **params), timeout=timeout)
                if not isinstance(payload.get("items"), list):
                    raise ValueError("YouTube не вернул результаты поиска")
                fetched = True
                for row in payload["items"]:
                    video_id = (row.get("id") or {}).get("videoId")
                    if video_id and row.get("snippet"):
                        snippets[video_id] = row["snippet"]
                token = payload.get("nextPageToken")
                if not token:
                    break
            else:
                errors.append("достигнут лимит страниц YouTube")
        except HTTP_ERRORS as error:
            errors.append(f"поиск: {_error(error)}")
        if fetched:
            notes.append(f"поиск «{query}» проверен")

    video_ids = list(snippets)
    for offset in range(0, len(video_ids), 50):
        try:
            payload = _json(_url(f"{endpoint}/videos", part="snippet", key=key,
                                 id=",".join(video_ids[offset:offset + 50])), timeout=timeout)
            if not isinstance(payload.get("items"), list):
                raise ValueError("YouTube не вернул метаданные роликов")
            for row in payload["items"]:
                if row.get("id") in snippets and row.get("snippet"):
                    snippets[row["id"]] = row["snippet"]
        except HTTP_ERRORS as error:
            errors.append(f"описания роликов: {_error(error)}")
            break
    items = []
    for video_id, snippet in snippets.items():
        published = _recent(snippet.get("publishedAt"), since)
        if not published:
            continue
        text = _plain(snippet.get("description"))
        items.append({
            "source": "YouTube", "kind": "video", "title": _plain(snippet.get("title")),
            "url": _url("https://www.youtube.com/watch", v=video_id),
            "author": snippet.get("channelTitle") or "", "account": snippet.get("channelId") or "",
            "published_at": _stamp(published), "text": text,
            "content_level": "excerpt" if text else "title",
        })
    if notes:
        notes.append(f"роликов: {len(items)}")
    return items, _report("YouTube", notes, errors)


def _x(since, timeout, aliases, x_threads=()):
    token = os.environ.get("X_BEARER_TOKEN")
    if not token:
        return [], _status("X", "unavailable", "нужен X_BEARER_TOKEN")
    oldest = datetime.now(timezone.utc) - timedelta(days=7) + timedelta(seconds=30)
    start = max(since, oldest)
    errors = ["интервал ограничен семью днями"] if start > since else []
    notes, items, threads = [], [], set()
    safe_aliases = [alias.replace('"', "").replace("'", " ") for alias in aliases]
    query = " OR ".join([*(f'"{alias}"' for alias in safe_aliases),
                         f'("{safe_aliases[0]}" ("Boss Tower" OR "Soul Tree"))'])

    def search(term, label):
        pagination = None
        fetched = False
        try:
            for _ in range(MAX_PAGES):
                params = {
                    "query": term, "start_time": _stamp(start), "max_results": 100,
                    "tweet.fields": "created_at,author_id,referenced_tweets,conversation_id",
                    "expansions": "author_id,referenced_tweets.id,referenced_tweets.id.author_id",
                    "user.fields": "username",
                }
                if pagination:
                    params["next_token"] = pagination
                payload = _json(_url("https://api.x.com/2/tweets/search/recent", **params),
                                timeout=timeout, headers={"Authorization": f"Bearer {token}"})
                if not isinstance(payload.get("meta"), dict):
                    raise ValueError("X не вернул метаданные поиска")
                fetched = True
                if payload.get("errors"):
                    errors.append(f"{label}: API вернул неполные данные")
                included = payload.get("includes") or {}
                users = {user.get("id"): user.get("username") for user in included.get("users", [])}
                posts = {post.get("id"): post for post in included.get("tweets", [])}
                for row in payload.get("data", []):
                    item = _x_item(row, posts, users, since)
                    if item:
                        items.append(item)
                        conversation_id = row.get("conversation_id")
                        if isinstance(conversation_id, str) and X_THREAD_ID.fullmatch(conversation_id):
                            threads.add(conversation_id)
                pagination = payload["meta"].get("next_token")
                if not pagination:
                    break
            else:
                errors.append(f"{label}: достигнут лимит страниц")
        except HTTP_ERRORS as error:
            errors.append(f"{label}: {_error(error)}")
        if fetched:
            notes.append(f"{label} проверен")

    search(f"({query})", "поиск")
    known_threads = dict.fromkeys(number for number in x_threads
                                  if isinstance(number, str) and X_THREAD_ID.fullmatch(number))
    new_threads = sorted(threads.difference(known_threads), key=int, reverse=True)
    thread_ids = [*known_threads, *new_threads]
    if len(thread_ids) > MAX_X_THREADS:
        errors.append(f"ответы проверяются в {MAX_X_THREADS} из {len(thread_ids)} веток")
    if thread_ids:
        selected = thread_ids[:MAX_X_THREADS]
        search(" OR ".join(f"conversation_id:{number}" for number in selected),
               f"поиск ответов в {len(selected)} ветках")
    items = _unique(items)
    if notes:
        notes.append(f"постов: {len(items)}")
    return items, _report("X", notes, errors)


def _x_item(row, posts, users, since):
    date = _recent(row.get("created_at"), since)
    text = _plain(row.get("text"))
    post_id = row.get("id")
    if not date or not post_id or not text:
        return None
    conversation_id = row.get("conversation_id") or post_id
    if conversation_id != post_id and not _substantive(text):
        return None
    author_id = row.get("author_id") or ""
    author = users.get(author_id) or author_id
    references = row.get("referenced_tweets") or []
    related = {ref["id"]: "Связанный пост в X" for ref in references
               if ref.get("id") and ref.get("type") in {"quoted", "replied_to"}}
    if conversation_id != post_id:
        related[conversation_id] = "Начало обсуждения в X"
    links = []
    for ref, label in related.items():
        original = posts.get(ref) or {}
        original_text = _plain(original.get("text"))
        original_date = _utc(original.get("created_at"))
        link = {"url": f"https://x.com/i/web/status/{ref}", "title": original_text[:180] or label,
                "text": original_text, "author": users.get(original.get("author_id")) or ""}
        if original_date:
            link["published_at"] = _stamp(original_date)
        links.append(link)
    return {
        "source": "X", "kind": "discussion", "title": text[:180],
        "url": f"https://x.com/{author}/status/{post_id}" if author and author != author_id
        else f"https://x.com/i/web/status/{post_id}",
        "author": author, "account": author, "published_at": _stamp(date), "text": text,
        "links": links, "thread_url": f"https://x.com/i/web/status/{conversation_id}",
        "content_level": "full", "repost": any(ref.get("type") == "retweeted" for ref in references),
    }


class _Page(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.meta = {}
        self.schemas = []
        self.times = []
        self.title = []
        self.body = []
        self._title = False
        self._content = 0
        self._ignored = []
        self._schema = None

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag in {"script", "style", "nav", "footer", "noscript"}:
            self._ignored.append(tag)
            if tag == "script" and attrs.get("type") == "application/ld+json":
                self._schema = []
        elif tag in {"main", "article"}:
            self._content += 1
        elif tag == "title":
            self._title = True
        elif tag == "meta":
            key = attrs.get("property") or attrs.get("name") or attrs.get("itemprop")
            if key and attrs.get("content"):
                self.meta.setdefault(key.lower(), attrs["content"])
        elif tag == "time" and self._content and attrs.get("datetime"):
            self.times.append((attrs["datetime"], attrs.get("itemprop") or ""))

    def handle_endtag(self, tag):
        if self._ignored and self._ignored[-1] == tag:
            self._ignored.pop()
            if tag == "script" and self._schema is not None:
                try:
                    self.schemas.append(json.loads("".join(self._schema)))
                except ValueError:
                    pass
                self._schema = None
        elif tag in {"main", "article"}:
            self._content = max(0, self._content - 1)
        elif tag == "title":
            self._title = False

    def handle_data(self, data):
        if self._schema is not None:
            self._schema.append(data)
        elif not self._ignored:
            if self._title:
                self.title.append(data)
            if self._content:
                self.body.append(data)


def _article_schemas(value):
    if isinstance(value, dict):
        article_types = value.get("@type", [])
        if isinstance(article_types, str):
            article_types = [article_types]
        if isinstance(article_types, list) and any(
            isinstance(kind, str) and kind.endswith(("Article", "Posting", "Review", "WebPage"))
            for kind in article_types
        ):
            yield value
        yield from _article_schemas(value.get("@graph"))
    elif isinstance(value, list):
        for row in value:
            yield from _article_schemas(row)


def _schema_author(author):
    if isinstance(author, list):
        return ", ".join(filter(None, map(_schema_author, author)))
    if isinstance(author, dict):
        return author.get("name") or ""
    return author if isinstance(author, str) else ""


def _meta_date(page, schemas, keys, field):
    values = [page.meta.get(key) for key in keys]
    values.extend(row.get(field) for row in schemas)
    values.extend(date for date, prop in page.times if prop.lower() == field.lower())
    return next((date for value in values if (date := _utc(value))), None)


def _kind(title, url):
    text = f"{title} {urlsplit(url).path}".lower()
    if re.search(r"review|обзор", text):
        return "review"
    if re.search(r"guide|walkthrough|гайд|руководство", text) or _host(url) in WIKI_DOMAINS:
        return "news" if re.search(r"/news/|/changelog/", text) else "guide"
    if re.search(r"patch notes|/news/|/changelog/|новости", text):
        return "news"
    return "article"


def _article(url, title, text, author, date, *, level="excerpt", date_basis=None):
    host = _host(url)
    item = {
        "source": host, "kind": _kind(title, url), "title": title, "url": url,
        "author": author or host, "publisher_url": f"{urlsplit(url).scheme}://{host}",
        "published_at": _stamp(date), "text": text[:4500],
        "content_level": level if text else "title",
    }
    if date_basis:
        item["date_basis"] = date_basis
    return item


def _site_page(url, hint, since, timeout):
    payload, final_url = _fetch(url, timeout=timeout)
    page = _Page()
    page.feed(payload.decode("utf-8", errors="replace"))
    schemas = list(_article_schemas(page.schemas))
    published = _meta_date(page, schemas, ("article:published_time", "datepublished"), "datePublished")
    updated = _meta_date(page, schemas, ("article:modified_time", "datemodified"), "dateModified")
    wiki = _host(url) in WIKI_DOMAINS
    if not updated and wiki:
        updated = _utc(page.times[0][0]) if len(page.times) == 1 else hint
    basis = "updated" if updated and not published else None
    date = published or updated
    if not date:
        raise _UndatedPage
    if date < since:
        return None
    title = _plain(page.meta.get("og:title") or "".join(page.title))
    if not title:
        raise ValueError("игровая страница не содержит заголовка")
    body = _plain(" ".join(page.body))
    excerpt = _plain(page.meta.get("description") or page.meta.get("og:description"))
    author = _plain(page.meta.get("author") or
                    next(filter(None, (_schema_author(row.get("author")) for row in schemas)), ""))
    level = "full" if body and len(body) <= 4500 else "excerpt"
    return _article(final_url, title, body or excerpt, author, date, level=level, date_basis=basis)


def _feed_text(value):
    parser = _Page()
    parser.feed(f"<main>{value or ''}</main>")
    return _plain(" ".join(parser.body))


def _local(tag):
    return tag.rsplit("}", 1)[-1]


def _child(node, *tags):
    for tag in tags:
        for child in node:
            if _local(child.tag) == tag and child.text:
                return child.text.strip()
    return ""


def _feed_entries(root, url, since, aliases):
    entries = root.findall(".//{*}item") + root.findall("{*}entry")
    result = []
    undated = 0
    for entry in entries:
        title = _plain(_child(entry, "title"))
        raw_text = _child(entry, "encoded", "content", "description", "summary")
        text = _feed_text(raw_text)
        if not title or (_host(url) not in WIKI_DOMAINS and not _matches_game(f"{title} {text}", aliases)):
            continue
        link = next((el.attrib["href"] for el in entry.findall("{*}link")
                     if el.get("href") and el.get("rel", "alternate") == "alternate"),
                    _child(entry, "link"))
        permalink = urljoin(url, link)
        if not link or not _web_url(permalink):
            continue
        published = _child(entry, "pubDate", "published", "date")
        date = _utc(published or _child(entry, "updated"))
        if not date:
            undated += 1
        elif date >= since:
            author = _child(entry, "author", "creator") or entry.findtext("{*}author/{*}name") or ""
            result.append(_article(permalink, title, text, author, date,
                                   date_basis=None if published else "updated"))
    return result, undated


def _matches_game(text, aliases):
    compact = re.sub(r"[\W_]+", "", text.casefold())
    return any(re.sub(r"[\W_]+", "", alias.casefold()) in compact for alias in aliases)


def _sitemap_candidate(url, host, aliases):
    if not _web_url(url) or _host(url) != host:
        return False
    path = urlsplit(url).path.strip("/")
    if not path or path.split("/")[-1] in {
        "about", "contact", "privacy", "terms", "wiki", "editorial-policy", "disambiguation",
    }:
        return False
    if re.match(r"^[a-z]{2}(?:-[a-z]{2})?/", path, re.I):
        return False
    return host in WIKI_DOMAINS or _matches_game(path, aliases)


def _game_site(url, since, timeout, aliases):
    host = _host(url)
    visited = set()
    items, notes, errors, pages = [], [], [], {}

    def walk(feed_url, depth=0):
        if feed_url in visited:
            return
        if len(visited) >= 20 or depth > 3:
            errors.append("достигнут лимит вложенных карт сайта")
            return
        visited.add(feed_url)
        try:
            body, final_url = _fetch(feed_url, timeout=timeout)
            root = ET.fromstring(body)
            tag = _local(root.tag)
            if tag == "sitemapindex":
                notes.append("индекс sitemap проверен")
                for child in root:
                    link = urljoin(final_url, _child(child, "loc"))
                    if _web_url(link) and _host(link) == host:
                        walk(link, depth + 1)
            elif tag == "urlset":
                notes.append("sitemap проверен")
                for child in root:
                    link = _child(child, "loc")
                    if _sitemap_candidate(link, host, aliases):
                        hint = _utc(_child(child, "lastmod"))
                        if hint is None or hint >= since.replace(hour=0, minute=0, second=0, microsecond=0):
                            pages[link] = hint
            elif tag in {"rss", "feed", "RDF"}:
                found, undated = _feed_entries(root, final_url, since, aliases)
                notes.append("лента проверена")
                items.extend(found)
                if undated:
                    errors.append(f"публикаций без даты: {undated}")
            else:
                raise ValueError("неизвестный формат RSS или sitemap")
        except HTTP_ERRORS as error:
            errors.append(f"{urlsplit(feed_url).path}: {_error(error)}")

    walk(url)
    recent = sorted(pages.items(), key=lambda row: row[1] or since, reverse=True)
    if len(recent) > MAX_SITE_PAGES:
        errors.append(f"проверено до {MAX_SITE_PAGES} из {len(recent)} страниц по sitemap")
    if recent:
        with ThreadPoolExecutor(max_workers=8) as pool:
            futures = {pool.submit(_site_page, link, hint, since, timeout): link
                       for link, hint in recent[:MAX_SITE_PAGES]}
            for future, link in futures.items():
                try:
                    item = future.result()
                    if item:
                        items.append(item)
                except HTTP_ERRORS as error:
                    errors.append(f"{urlsplit(link).path}: {_error(error)}")
    items = _unique(items)
    if notes:
        notes.append(f"материалов: {len(items)}")
    if len(errors) > 5:
        errors = [*errors[:5], f"прочих проблем: {len(errors) - 5}"]
    return items, _report(host, list(dict.fromkeys(notes)), errors)


def _brave(since, timeout, aliases):
    name = "Brave Search"
    key = os.environ.get("BRAVE_SEARCH_API_KEY")
    if not key:
        return [], _status(name, "unavailable", "для поиска по игровым сайтам вне списка нужен BRAVE_SEARCH_API_KEY")
    search_term = " OR ".join([*(f'"{alias}"' for alias in aliases), _mechanics_query(aliases)])
    freshness = f"{since.date().isoformat()}to{datetime.now(timezone.utc).date().isoformat()}"
    excluded = {"reddit.com", "youtube.com", "youtu.be", "x.com", "twitter.com"}
    items = []
    undated = 0
    errors = []
    notes = []
    try:
        for page in range(MAX_PAGES):
            endpoint = "https://api.search.brave.com/res/v1/web/search"
            payload = _json(_url(endpoint, q=search_term, freshness=freshness, count=20, offset=page,
                                 result_filter="web", text_decorations="false"), timeout=timeout,
                            headers={"Accept": "application/json", "X-Subscription-Token": key})
            query = payload.get("query")
            if not isinstance(query, dict):
                raise ValueError("Brave не вернул метаданные поиска")
            notes = ["поиск проверен"]
            for row in (payload.get("web") or {}).get("results", []):
                url = row.get("url") or ""
                title = _plain(row.get("title"))
                text = _plain(row.get("description"))
                if not title or not _web_url(url) or _host(url) in excluded:
                    continue
                if not _matches_game(f"{url} {title} {text}", aliases):
                    continue
                date = _utc(row.get("page_age"))
                if not date:
                    undated += 1
                elif date >= since:
                    items.append(_article(url, title, text, "", date))
            if not query.get("more_results_available"):
                break
        else:
            errors.append("достигнут лимит страниц")
    except HTTP_ERRORS as error:
        errors.append(f"поиск: {_error(error)}")
    if undated:
        errors.append(f"результатов без точной даты: {undated}")
    items = _unique(items)
    if notes:
        notes.append(f"материалов: {len(items)}")
    return items, _report(name, notes, errors)


def build_collect(mode, config, fixture_path):
    """Create the date-window collector used by the command-line runner."""
    if mode == "demo":
        def demo(since, x_threads=()):
            since = _utc(since)
            fixture = json.loads(Path(fixture_path).read_text(encoding="utf-8"))
            items = [item for item in fixture["items"] if _recent(item.get("published_at"), since)]
            statuses = fixture.get("sources")
            if statuses is None:
                statuses = [_status(name, "fixture", "сохранённые данные")
                            for name in sorted({item["source"] for item in fixture["items"]})]
            return items, [{**status, "status": "fixture"} for status in statuses]

        return demo
    if mode != "live":
        raise ValueError(f"неизвестный режим сбора: {mode}")

    timeout = float(config.get("http_timeout", 8))
    aliases = tuple(config.get("aliases") or DEFAULT_ALIASES)
    sites = config.get("game_sites", DEFAULT_SITES)
    subreddits = config.get("reddit_subreddits", ["ButcherHero_HooknChew"])

    def live(since, x_threads=()):
        since = _utc(since)
        tasks = [("Reddit", _reddit, (since, timeout, aliases, subreddits)),
                 ("YouTube", _youtube, (since, timeout, aliases)),
                 ("X", _x, (since, timeout, aliases, x_threads)),
                 *((_host(site), _game_site, (site, since, timeout, aliases)) for site in sites),
                 ("Brave Search", _brave, (since, timeout, aliases))]
        items, statuses = [], []
        with ThreadPoolExecutor(max_workers=min(12, len(tasks))) as pool:
            futures = [(name, pool.submit(collector, *args)) for name, collector, args in tasks]
            for name, future in futures:
                try:
                    found, status = future.result()
                except (*HTTP_ERRORS, AttributeError, IndexError, KeyError, TypeError) as error:
                    found, status = [], _status(name, "unavailable", _error(error))
                items.extend(found)
                statuses.append(status)
        return _unique(items), statuses

    return live

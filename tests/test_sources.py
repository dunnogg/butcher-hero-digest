import importlib
import json
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit


SINCE = datetime(2026, 12, 8, tzinfo=timezone.utc)


def listing(children):
    return {"data": {"children": children, "after": None}}


class SourceTests(unittest.TestCase):
    def setUp(self):
        self.sources = importlib.import_module("sources")

    def test_demo_uses_disk_and_since_for_historical_runs(self):
        def item(day):
            return {"source": "YouTube", "published_at": f"2026-12-{day}T08:00:00Z"}

        with tempfile.TemporaryDirectory() as directory:
            fixture = Path(directory) / "items.json"
            fixture.write_text(json.dumps({"items": [item("07"), item("08")]}))
            with patch.object(self.sources, "urlopen", side_effect=AssertionError):
                items, status = self.sources.build_collect("demo", {}, fixture)(SINCE, ("123",))
        self.assertEqual(items, [item("08")])
        self.assertEqual(status[0]["status"], "fixture")

    def test_reddit_reports_fresh_comment_under_old_thread_when_search_fails(self):
        comment_time = SINCE.timestamp() + 3600
        fresh = {
            "id": "testcomment", "name": "t1_testcomment", "link_id": "t3_thread",
            "author": "players", "created_utc": comment_time,
            "permalink": "/r/ButcherHero_HooknChew/comments/thread/boss/testcomment/",
            "body": "The Boss Tower reset restored the chest after yesterday's run.",
            "link_title": "Butcher Hero: Boss Tower chest after reset",
        }

        def request(url, **kwargs):
            path = urlsplit(url).path
            if path == "/search.json":
                raise HTTPError(url, 403, "Blocked", None, None)
            if path.endswith("/comments.json"):
                return listing([{"kind": "t1", "data": fresh}])
            if path == "/api/info.json":
                return listing([{"kind": "t3", "data": {
                    "id": "thread", "name": "t3_thread", "author": "earlier",
                    "created_utc": SINCE.timestamp() - 86400,
                    "permalink": "/r/ButcherHero_HooknChew/comments/thread/boss/",
                    "title": fresh["link_title"], "selftext": "The chest was missing.",
                }}])
            self.fail(f"unexpected Reddit request: {path}")

        with patch.dict("os.environ", {}, clear=True), patch.object(self.sources, "_json", request):
            items, statuses = self.sources.build_collect("live", {"game_sites": []}, None)(SINCE)
        self.assertEqual(len(items), 1)
        self.assertTrue(items[0]["url"].endswith("/boss/testcomment/"))
        self.assertTrue(items[0]["links"][0]["url"].endswith("/thread/boss/"))
        self.assertEqual(items[0]["published_at"], "2026-12-08T01:00:00Z")
        self.assertEqual(next(row for row in statuses if row["name"] == "Reddit")["status"], "partial")

    def test_reddit_drops_simple_reactions_and_keeps_external_link_target(self):
        comment = {"kind": "t1", "data": {
            "id": "testcomment", "created_utc": SINCE.timestamp(),
            "permalink": "/r/ButcherHero_HooknChew/comments/thread/boss/testcomment/",
            "body": "Same here!", "author": "player",
        }}
        self.assertIsNone(self.sources._reddit_item(comment, SINCE))
        post = {"kind": "t3", "data": {
            "id": "thread", "created_utc": SINCE.timestamp(),
            "permalink": "/r/ButcherHero_HooknChew/comments/thread/boss/",
            "title": "Butcher Hero patch", "url_overridden_by_dest": "https://multicastgames.com/patch/",
        }}
        self.assertEqual(self.sources._reddit_item(post, SINCE)["target_url"], "https://multicastgames.com/patch/")

    def test_sitemap_does_not_replace_original_publication_date(self):
        sitemap = b"""<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
          <url><loc>https://pup10.com/review/butcher-hero/</loc>
          <lastmod>2026-12-09</lastmod></url></urlset>"""
        article = b"""<head><title>Review: Butcher Hero</title>
          <meta property="article:published_time" content="2026-12-07T04:00:00Z">
          </head><main><p>The hook feels satisfying.</p></main>"""
        with patch.object(self.sources, "_fetch", side_effect=[
            (sitemap, "https://pup10.com/sitemap.xml"),
            (article, "https://pup10.com/review/butcher-hero/"),
        ]):
            items, status = self.sources._game_site(
                "https://pup10.com/sitemap.xml", SINCE, 1, ("Butcher Hero",),
            )
        self.assertEqual(items, [])
        self.assertEqual(status["status"], "ok")

    def test_youtube_keeps_channel_identifier_and_description_evidence(self):
        snippet = {
            "title": "Butcher Hero &amp; Boss Tower", "description": "Detailed walkthrough.",
            "publishedAt": "2026-12-08T09:00:00Z", "channelTitle": "Player",
            "channelId": "UCchannel",
        }

        def request(url, **kwargs):
            path = urlsplit(url).path
            if path.endswith("/search"):
                query = parse_qs(urlsplit(url).query)
                self.assertEqual(query["publishedAfter"], ["2026-12-08T00:00:00Z"])
                return {"items": [{"id": {"videoId": "clip"}, "snippet": snippet}]}
            if path.endswith("/videos"):
                return {"items": [{"id": "clip", "snippet": snippet}]}
            self.fail(f"unexpected YouTube request: {path}")

        with patch.dict("os.environ", {"YOUTUBE_API_KEY": "test"}, clear=True):
            with patch.object(self.sources, "_json", request):
                items, statuses = self.sources._youtube(SINCE, 1, ("Butcher Hero",))
        self.assertEqual(statuses["status"], "ok")
        self.assertEqual(items[0]["account"], "UCchannel")
        self.assertEqual(items[0]["title"], "Butcher Hero & Boss Tower")
        self.assertEqual(items[0]["content_level"], "excerpt")

    def test_failed_or_unconfigured_sources_are_visible(self):
        def blocked(url, **kwargs):
            raise HTTPError(url, 403, "Blocked", None, None)

        with patch.dict("os.environ", {}, clear=True), patch.object(self.sources, "_json", blocked):
            items, statuses = self.sources.build_collect("live", {"game_sites": []}, None)(SINCE)
        self.assertEqual(items, [])
        self.assertEqual({row["name"]: row["status"] for row in statuses}, {
            "Reddit": "unavailable", "YouTube": "unavailable",
            "X": "unavailable", "Brave Search": "unavailable",
        })

    def test_bad_payload_from_one_source_preserves_other_sources(self):
        broken_reddit = {"data": ["unexpected response"]}
        with patch.dict("os.environ", {}, clear=True), patch.object(
            self.sources, "_json", return_value=broken_reddit,
        ):
            _, statuses = self.sources.build_collect("live", {"game_sites": []}, None)(SINCE)
        self.assertEqual({row["name"] for row in statuses}, {"Reddit", "YouTube", "X", "Brave Search"})
        self.assertEqual(statuses[0]["status"], "unavailable")

    def test_x_replies_have_a_stable_conversation_and_cite_the_expanded_root(self):
        start = datetime.now(timezone.utc) - timedelta(days=1)
        root = {"id": "123", "author_id": "71", "text": "Butcher Hero: how do I open the chest?",
                "created_at": (start - timedelta(days=1)).isoformat()}
        reply = {
            "id": "124", "author_id": "72", "text": "I unlocked it after the reset.",
            "created_at": (start + timedelta(hours=3)).isoformat(),
            "conversation_id": "123", "referenced_tweets": [{"type": "replied_to", "id": "123"}],
        }

        def request(url, **kwargs):
            query = parse_qs(urlsplit(url).query)["query"][0]
            row = reply if "conversation_id:123" in query else {
                **root, "created_at": (start + timedelta(hours=1)).isoformat(), "conversation_id": "123",
            }
            return {"data": [row], "meta": {"result_count": 1},
                    "includes": {"tweets": [root], "users": [{"id": "71", "username": "earlier"},
                                                           {"id": "72", "username": "later"}]}}

        with patch.dict("os.environ", {"X_BEARER_TOKEN": "test"}, clear=True):
            with patch.object(self.sources, "_json", request):
                items, status = self.sources._x(start, 1, ("Butcher Hero",))
        self.assertEqual(status["status"], "ok")
        self.assertEqual(len(items), 2)
        self.assertTrue(all(item["thread_url"] == "https://x.com/i/web/status/123" for item in items))
        self.assertEqual(items[1]["links"][0]["text"], root["text"])
        self.assertEqual(items[1]["links"][0]["author"], "earlier")

    def test_x_collects_fresh_reply_in_known_conversation_without_new_search_matches(self):
        start = datetime.now(timezone.utc) - timedelta(days=1)
        known = tuple(str(number) for number in range(110, 120))
        reply = {
            "id": "900", "author_id": "72", "text": "The chest became available after the reset.",
            "created_at": (start + timedelta(hours=3)).isoformat(),
            "conversation_id": "119", "referenced_tweets": [{"type": "replied_to", "id": "119"}],
        }

        def request(url, **kwargs):
            if urlsplit(url).hostname == "www.reddit.com":
                raise HTTPError(url, 403, "Blocked", None, None)
            self.assertEqual(urlsplit(url).hostname, "api.x.com")
            query = parse_qs(urlsplit(url).query)["query"][0]
            if "conversation_id:" not in query:
                return {"meta": {"result_count": 0}}
            self.assertEqual(query.split(" OR "), [f"conversation_id:{number}" for number in known])
            return {"data": [reply], "meta": {"result_count": 1}}

        with patch.dict("os.environ", {"X_BEARER_TOKEN": "test"}, clear=True):
            with patch.object(self.sources, "_json", request):
                collect = self.sources.build_collect("live", {"game_sites": []}, None)
                items, statuses = collect(start, known)
        self.assertEqual(next(row for row in statuses if row["name"] == "X")["status"], "ok")
        self.assertEqual(len(items), 1)
        self.assertEqual(items[0]["text"], reply["text"])
        self.assertEqual(items[0]["thread_url"], "https://x.com/i/web/status/119")

    def test_rss_rdf_item_is_collected_from_a_namespaced_feed(self):
        rss = b"""<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
          xmlns="http://purl.org/rss/1.0/" xmlns:dc="http://purl.org/dc/elements/1.1/">
          <item><title>Butcher Hero companion guide</title>
          <link>https://games.test/butcher-hero/</link>
          <description>Details &amp;lt;b&amp;gt;from the guide&amp;lt;/b&amp;gt;.</description>
          <dc:date>2026-12-08T03:00:00Z</dc:date><dc:creator>Player</dc:creator></item>
          </rdf:RDF>"""
        with patch.object(self.sources, "_fetch", return_value=(rss, "https://games.test/feed.xml")):
            items, status = self.sources._game_site("https://games.test/feed.xml", SINCE, 1, ("Butcher Hero",))
        self.assertEqual(status["status"], "ok")
        self.assertEqual(items[0]["author"], "Player")
        self.assertEqual(items[0]["published_at"], "2026-12-08T03:00:00Z")


class SummaryTests(unittest.TestCase):
    def setUp(self):
        self.summarizer = importlib.import_module("summarizer")

    def test_demo_preserves_claims_and_shifts_prepared_sources_past_other_items(self):
        first = {"title": "Thread", "url": "https://example.net/thread", "text": "Thread"}
        prepared = {
            "title": "Article", "url": "https://example.net/article",
            "links": [{"title": "Comment", "url": "https://example.net/comment"}],
            "demo_summary": {
                "title": "Пример", "summary": "Проверка ссылки.",
                "claims": [{"kind": "opinion", "text": "Мнение.", "link_ids": [1]}],
            },
        }
        with patch.object(self.summarizer, "urlopen", side_effect=AssertionError):
            result = self.summarizer.build_summarize("demo", {})([first, prepared])
        self.assertEqual(result["title"], "Пример")
        self.assertEqual(result["claims"][0]["link_ids"], [2])

    def test_model_response_rejects_nonexistent_citation(self):
        digest = {"title": "Тема", "summary": "Кратко.",
                  "claims": [{"kind": "observation", "text": "Проверка.", "link_ids": [1]}]}
        with self.assertRaises(ValueError):
            self.summarizer._validate(digest, 1)

    def test_openrouter_429_raises_shared_quota_error(self):
        from digest import QuotaExceeded

        with patch.dict("os.environ", {"OPENROUTER_API_KEY": "test"}, clear=True):
            summarize = self.summarizer.build_summarize("live", {})
            with patch.object(self.summarizer, "urlopen", side_effect=HTTPError(
                "https://openrouter.ai/api/v1/chat/completions", 429, "Too Many Requests", None, None,
            )):
                with self.assertRaises(QuotaExceeded):
                    summarize([{"title": "Article", "url": "https://example.net/article"}])


if __name__ == "__main__":
    unittest.main()

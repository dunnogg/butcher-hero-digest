import json
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from threading import Event, Thread
import unittest

from digest import Digest, QuotaExceeded, RunBusy, evidence_links
from sources import _article


DAY = '2026-12-10'
NEXT_DAY = '2026-12-11'
CONFIG = {
    'aliases': ['Butcher Hero', 'Герой Мясник'],
    'game_context': ['Multicast Games', 'Blood Tower'],
    'game_hosts': ['hero-wiki.example'],
    'excluded_terms': ['Butcher Hero VR', 'на кухне'],
    'official_domains': ['multicast.example'],
    'official_accounts': {'X': ['@Studio'], 'YouTube': ['UC-Studio'], 'Reddit': ['r/Studio']},
    'official_url_prefixes': ['https://store.example/game?id=official'],
    'reddit_subreddits': ['Hero_Community'],
    'topics': {'tower-difficulty': ['tower difficulty', 'сложность башни']},
    'timezone': 'Europe/Moscow',
    'demo_date': DAY,
}
OK = [{'name': 'Reddit', 'status': 'ok', 'detail': ''}]


def item(url, *, source='Reddit', title='Butcher Hero: мой первый забег',
         text='В моём забеге усиление защиты помогло пережить второй бой.', **fields):
    return {
        'url': url, 'source': source, 'title': title, 'text': text,
        'published_at': f'{DAY}T10:00:00+00:00', 'kind': 'discussion',
        'author': 'player', 'content_level': 'full', **fields,
    }


def summarize(items):
    return {
        'title': items[0]['title'],
        'summary': items[0]['text'],
        'claims': [{'kind': 'opinion', 'text': 'Наблюдение автора', 'link_ids': [0]}],
    }


class DigestTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.path = Path(temporary.name) / 'digest.sqlite'
        self.items = []
        self.sources = OK

    def digest(self, *, summarizer=summarize, mode='live'):
        return Digest(self.path, mode, lambda since, x_threads: (self.items, self.sources), summarizer, CONFIG)

    def test_excludes_official_accounts_domains_and_copied_mirrors(self):
        official = item('https://x.com/studio/status/1', source='X', account='STUDIO')
        self.items = [
            item('https://mirror.example/post', text=official['text']),
            official,
            item('https://updates.multicast.example/devlog'),
            item('https://youtube.com/watch?v=studio', source='YouTube', account='UC-Studio'),
            item('https://reddit.com/r/Studio/comments/123/studio'),
            item('https://store.example/game?id=official&utm_source=feed'),
            item('https://reddit.com/r/hero/comments/xyz/', repost=True),
        ]
        release = self.digest().run(DAY)
        self.assertEqual('ok', release['status'])
        self.assertEqual([], release['cards'])

    def test_preserves_independent_review_of_an_official_announcement(self):
        official = item('https://x.com/studio/status/2', source='X', account='@studio')
        independent_url = 'https://review.example/butcher-hero-patch'
        self.items = [
            official,
            item(independent_url, source='Blog', kind='review', title=official['title'],
                 text=official['text'] + ' Я сравнил три сборки до патча и после. Скорость не изменилась.',
                 links=[{'url': official['url'], 'title': official['title']}]),
        ]
        digest = self.digest(summarizer=lambda group: {**summarize(group), 'addition': 'Сравнил три сборки.'})
        cards = digest.run(DAY)['cards']
        self.assertEqual(1, len(cards))
        self.assertEqual('review', cards[0]['kind'])
        self.assertEqual('Сравнил три сборки.', cards[0]['addition'])
        self.assertEqual(independent_url, cards[0]['links'][0]['url'])

    def test_web_search_excludes_configured_social_accounts_by_post_url(self):
        config = json.loads((Path(__file__).resolve().parents[1] / 'config.json').read_text())
        official = [
            'https://facebook.com/ButcherHeroOfficial/posts/9876',
            'https://m.facebook.com/ButcherHeroOfficial/posts/9876',
            'https://tiktok.com/@multicast_games/video/123',
            'https://www.instagram.com/butcher_official_hero/reel/321/',
        ]
        independent = [
            'https://facebook.com/ButcherHeroOfficialFan/posts/9876',
            'https://www.tiktok.com/@independent/video/123',
            'https://instagram.com/independent/reel/321/?mentions=butcher_official_hero',
        ]
        published = datetime.fromisoformat(f'{DAY}T10:00:00+00:00')
        self.items = [_article(url, 'Butcher Hero: подборка', f'Заметка номер {index}', '', published)
                      for index, url in enumerate(official + independent)]
        digest = Digest(self.path, 'live', lambda since, x_threads: (self.items, self.sources), summarize, config)
        cards = digest.run(DAY)['cards']
        self.assertEqual(independent, [card['links'][0]['url'] for card in cards])

    def test_link_to_official_announcement_requires_independent_text(self):
        studio_url = 'https://x.com/Studio/status/774'
        fan_url = 'https://reddit.com/r/gaming/comments/c31/commentary/'
        self.items = [
            item('https://reddit.com/r/gaming/comments/a10/link/', target_url=studio_url, text=''),
            item('https://reddit.com/r/gaming/comments/b20/link/', target_url='https://multicast.example/update',
                 text='  '),
            item(fan_url, target_url=studio_url, text='I compared farming before and after the patch.'),
        ]
        cards = self.digest(summarizer=lambda group: {'title': group[0]['title'], 'summary': 'Анонс.'}
                            ).run(DAY)['cards']
        self.assertEqual([fan_url], [card['links'][0]['url'] for card in cards])

    def test_shipped_game_context_excludes_other_games_from_same_developer(self):
        config = json.loads((Path(__file__).resolve().parents[1] / 'config.json').read_text())
        self.items = [
            item('https://blog.example/other', title='Multicast Games releases an unrelated puzzle game',
                 text='The studio discusses the puzzles in its new release.'),
            item('https://blog.example/hero', title='Demonic Geodes: a farming guide',
                 text='I compared the drop rates.'),
        ]
        digest = Digest(self.path, 'live', lambda since, x_threads: (self.items, self.sources), summarize, config)
        cards = digest.run(DAY)['cards']
        self.assertEqual(['https://blog.example/hero'], [card['links'][0]['url'] for card in cards])

    def test_x_replies_inherit_only_their_own_conversation_context(self):
        parent = 'https://twitter.com/player/status/73'
        root = 'https://x.com/i/web/status/73'
        self.items = [item(parent, source='X')]
        digest = self.digest()
        digest.run(DAY)

        def reply(key, thread_url, **fields):
            return item(f'https://x.com/fan/status/{key}', source='X', title='Here are the timings',
                        text='I timed each round again.', thread_url=thread_url,
                        published_at=f'{NEXT_DAY}T10:00:00Z', **fields)

        self.items = [reply(74, root), reply(75, root), reply(76, 'https://x.com/i/web/status/53',
                          links=[{'url': parent, 'title': 'Butcher Hero: tower timings'}]),
                      reply(77, 'https://unrelated.example',
                            links=[{'url': 'https://unrelated.example', 'title': 'Butcher Hero'}])]
        cards = digest.run(NEXT_DAY)['cards']
        self.assertEqual(1, len(cards))
        self.assertIn('https://x.com/fan/status/74', [link['url'] for link in cards[0]['links']])
        self.assertIn('https://x.com/fan/status/75', [link['url'] for link in cards[0]['links']])
        self.assertIn(parent, [link['url'] for link in cards[0]['links']])

    def test_x_parent_and_response_group_without_explicit_root_on_parent(self):
        parent = 'https://twitter.com/player/status/73'
        self.items = [item(parent, source='X'),
                      item('https://x.com/player2/status/75', source='X', title='Another observation',
                           thread_url='https://x.com/i/web/status/73',
                           links=[{'url': parent, 'title': 'Butcher Hero', 'text': 'I timed the drops.'}])]
        cards = self.digest().run(DAY)['cards']
        self.assertEqual(1, len(cards))
        self.assertEqual(2, len(cards[0]['links']))

    def test_followup_run_collects_replies_in_previously_discovered_x_conversation(self):
        requests = []
        root = 'https://x.com/i/web/status/71'
        first = item('https://x.com/a/status/72', source='X', thread_url=root)
        reply = item('https://x.com/b/status/73', source='X', title='Another observation',
                     text='I compared these timings in three trials.', thread_url=root,
                     published_at=f'{NEXT_DAY}T10:00:00Z', links=[{'url': root, 'title': 'Conversation'}])

        def collect(since, x_threads=()):
            requests.append(x_threads)
            if len(requests) == 1:
                return [first], OK
            return ([reply] if '71' in x_threads else []), OK

        digest = Digest(self.path, 'live', collect, summarize, CONFIG)
        digest.run(DAY)
        cards = digest.run(NEXT_DAY)['cards']
        self.assertEqual([(), ('71',)], requests)
        self.assertEqual([reply['url']], [card['links'][0]['url'] for card in cards])
        digest.run('2027-01-05')
        self.assertEqual((), requests[-1])

    def test_batch_x_context_handles_nested_replies_in_both_orders_without_leaking_to_other_threads(self):
        root = item('https://x.com/observer/status/101', source='X',
                    text='I compared Butcher Hero timings over three runs.')
        intermediate = 'https://x.com/i/web/status/102'

        def nested(number, conversation):
            return item(f'https://x.com/fan/status/{number}', source='X', title='My measurements',
                        text='A second round took two minutes on my phone.',
                        thread_url=f'https://x.com/i/web/status/{conversation}',
                        links=[{'url': intermediate, 'title': 'A previous response'},
                               {'url': f'https://x.com/i/web/status/{conversation}', 'title': 'Conversation'}])

        reply = nested(103, 101)
        irrelevant = item('https://x.com/puzzle/status/201', source='X',
                          title='Race times in another game', text='These are unrelated time trials.')
        official = item('https://x.com/studio/status/301', source='X',
                        text='The studio has published a Butcher Hero patch with new timers.')
        mirror = item('https://x.com/copy/status/401', source='X', text=official['text'])
        namesake = item('https://x.com/vr/status/501', source='X', title='Butcher Hero VR')
        batch = [reply, nested(203, 201), nested(303, 301), nested(403, 401), nested(503, 501),
                 root, irrelevant, mirror, namesake, official]

        for index, material in enumerate((batch, list(reversed(batch)))):
            with self.subTest(root_first=bool(index)):
                digest = Digest(self.path.with_suffix(f'.{index}'), 'live',
                                lambda since, threads: (material, OK), summarize, CONFIG)
                cards = digest.run(DAY)['cards']
                self.assertEqual(1, len(cards))
                self.assertEqual({reply['url'], intermediate, root['url']},
                                 {link['url'] for link in cards[0]['links']})
                primary = {link['url']: link for link in cards[0]['links']}[root['url']]
                self.assertEqual(root['author'], primary['author'])
                followed = []
                def collect_next_day(since, threads):
                    followed.extend(threads)
                    return [], OK

                digest.collect = collect_next_day
                digest.run(NEXT_DAY)
                self.assertEqual(['101'], followed)

    def test_malformed_summary_retries_while_other_topics_publish_once(self):
        first = item('https://example.com/first')
        second = item('https://example.com/second')
        self.items = [first, second]
        attempted = []

        def summarize_with_one_failure(group):
            url = group[0]['url']
            attempted.append(url)
            if url == first['url'] and attempted.count(url) == 1:
                raise ValueError('Malformed summary')
            return summarize(group)

        digest = self.digest(summarizer=summarize_with_one_failure)
        incomplete = digest.run(DAY)
        self.assertEqual('partial', incomplete['status'])
        self.assertEqual('unavailable', incomplete['ai']['status'])
        self.assertEqual([second['url']], [card['links'][0]['url'] for card in incomplete['cards']])
        complete = digest.run(DAY)
        self.assertEqual('ok', complete['status'])
        self.assertEqual({first['url'], second['url']}, {card['links'][0]['url'] for card in complete['cards']})
        self.assertEqual([first['url'], second['url'], first['url']], attempted)

    def test_repeat_run_keeps_card_id_and_deduplicates_across_days(self):
        primary = 'https://www.reddit.com/r/hero/comments/a1/post/'
        self.items = [item(primary)]
        digest = self.digest()
        first_card = digest.run(DAY)['cards'][0]
        self.items = [item('https://old.reddit.com/r/hero/comments/a1/other/?utm_source=feed')]
        second = digest.run(DAY)
        self.assertEqual([first_card], second['cards'])
        self.items = [item(primary, published_at=f'{NEXT_DAY}T10:00:00+00:00')]
        self.assertEqual([], digest.run(NEXT_DAY)['cards'])
        self.assertEqual([first_card], digest.state(DAY)['release']['cards'])

    def test_quota_preserves_previous_cards_and_retries_pending_next_day(self):
        self.items = [item('https://alpha.example/first')]
        digest = self.digest()
        original = digest.run(DAY)['cards'][0]
        new_url = 'https://beta.example/next'
        self.items = [item(new_url)]

        def quota(items):
            raise QuotaExceeded('Суточная квота')

        limited = self.digest(summarizer=quota).run(DAY)
        self.assertEqual('quota', limited['ai']['status'])
        self.assertEqual('partial', limited['status'])
        self.assertEqual([original], limited['cards'])
        self.items = []
        cards = digest.run(NEXT_DAY)['cards']
        self.assertEqual([new_url], [card['links'][0]['url'] for card in cards])
        self.assertEqual(DAY, digest.state(DAY)['release']['date'])

    def test_unavailable_source_cannot_produce_a_verified_empty_release(self):
        self.sources = [{'name': 'Reddit', 'status': 'unavailable', 'detail': 'Нет ответа'}]
        release = self.digest().run(DAY)
        self.assertEqual('failed', release['status'])
        self.assertEqual([], release['cards'])
        self.assertEqual(self.sources, release['sources'])

    def test_bilingual_topic_merges_independent_sources_and_grounds_claim_links(self):
        self.items = [
            item('https://reddit.com/r/hero/comments/abc/', title='Butcher Hero tower difficulty'),
            item('https://x.com/player/status/3', source='X', title='Герой Мясник: сложность башни'),
            item('https://elsewhere.example/review', source='Blog', title='Butcher Hero: обзор оружия'),
        ]

        def with_claims(group):
            return {
                **summarize(group), 'links': [{'url': 'https://invented.example/'}],
                'claims': [{'kind': 'report', 'text': 'Жалоба', 'link_ids': [1, 21, -1]},
                           {'kind': 'observation', 'text': 'Без источника', 'link_ids': [3]}],
            }

        cards = self.digest(summarizer=with_claims).run(DAY)['cards']
        self.assertEqual(2, len(cards))
        discussion = next(card for card in cards if len(card['links']) == 2)
        self.assertEqual({'https://reddit.com/r/hero/comments/abc/', 'https://x.com/player/status/3'},
                         {link['url'] for link in discussion['links']})
        self.assertEqual([{'kind': 'report', 'text': 'Жалоба', 'link_ids': [1]}], discussion['claims'])

    def test_distinctive_matching_headlines_group_new_topics_across_sources(self):
        headline = 'Butcher Hero — новый маршрут через восточные ворота'
        self.items = [
            item('https://x.com/first/status/106', source='X', title=headline),
            item('https://site.example/route', source='Site', title=headline.upper().replace('—', ':')),
            item('https://site.example/review', source='Site', title='Butcher Hero: обзор'),
            item('https://x.com/first/status/107', source='X', title='Butcher Hero: обзор'),
        ]
        cards = self.digest().run(DAY)['cards']
        self.assertEqual([1, 1, 2], sorted(len(card['links']) for card in cards))

    def test_rejects_namesake_and_accepts_relevant_game_context(self):
        self.items = [
            item('https://other.example/vr', title='Butcher Hero VR обновился'),
            item('https://unrelated.example/butcher', title='Butcher Hero на кухне',
                 text='Советы по нарезке мяса', kind='news'),
            item('https://reviews.example/tower', title='Blood Tower: прокачка защиты',
                 text='Сравнил сборки в игре Multicast Games.', kind='guide'),
        ]
        cards = self.digest().run(DAY)['cards']
        urls = [card['links'][0]['url'] for card in cards]
        self.assertNotIn('https://other.example/vr', urls)
        self.assertNotIn('https://unrelated.example/butcher', urls)
        self.assertIn('https://reviews.example/tower', urls)

    def test_discovers_unnamed_posts_in_configured_game_communities_only(self):
        posts = [
            'https://www.reddit.com/r/Hero_Community/comments/a1/post/',
            'https://hero-wiki.example/chests',
        ]
        unrelated = [
            'https://reddit.com/r/Other_Hero_Community/comments/a2/post/',
            'https://hero-wiki.example.mirror.example/chests',
            'https://mirror.example/hero-wiki.example/chests',
        ]
        self.items = [item(url, title='What does this mean?', text='В списке указаны два ключа.')
                      for url in posts + unrelated]
        cards = self.digest().run(DAY)['cards']
        self.assertEqual(posts, [card['links'][0]['url'] for card in cards])

    def test_old_thread_releases_fresh_comment_with_parent_evidence(self):
        parent = 'https://www.reddit.com/r/hero/comments/a1/tower/'
        comment = 'https://www.reddit.com/r/hero/comments/a1/tower/b2/'
        self.items = [item(parent)]
        digest = self.digest()
        first = digest.run(DAY)['cards'][0]
        self.items = [item(comment, title='Новый аргумент', text='Защита помогает и в другом режиме.',
                           published_at=f'{NEXT_DAY}T10:00:00+00:00', thread_url=parent,
                           links=[{'url': parent, 'title': 'Butcher Hero: первый забег'}])]
        cards = digest.run(NEXT_DAY)['cards']
        self.assertEqual(1, len(cards))
        self.assertNotEqual(first['id'], cards[0]['id'])
        self.assertEqual([comment, parent], [link['url'] for link in cards[0]['links']])

    def test_same_day_topics_accumulate_links_with_stable_card_identity(self):
        first = item('https://x.com/player/status/3', source='X', title='Butcher Hero tower difficulty')
        second = item('https://example.com/tower', source='Blog', title='Butcher Hero: сложность башни')
        self.items = [first]
        digest = self.digest()
        original = digest.run(DAY)['cards'][0]
        self.items = [second]
        cards = digest.run(DAY)['cards']
        self.assertEqual(1, len(cards))
        self.assertEqual(original['id'], cards[0]['id'])
        self.assertEqual([first['url'], second['url']], [link['url'] for link in cards[0]['links']])

    def test_demo_uses_configured_day_and_historical_cutoff(self):
        self.items = [item('https://example.com/historical'),
                      item('https://example.com/future', published_at=f'{NEXT_DAY}T10:00:00+00:00')]
        self.sources = [{'name': 'Reddit', 'status': 'fixture', 'detail': ''}]
        cutoffs = []

        def collect(since, x_threads):
            cutoffs.append(since)
            return self.items, self.sources

        digest = Digest(self.path, 'demo', collect, summarize, CONFIG)
        release = digest.run()
        self.assertEqual(DAY, release['date'])
        self.assertEqual([datetime(2026, 12, 9, 21, tzinfo=timezone.utc)], cutoffs)
        self.assertEqual('fixture', release['ai']['status'])
        self.assertEqual(1, len(release['cards']))
        self.assertEqual(DAY, digest.last_run_date())
        self.assertEqual([], self.digest().state()['releases'])

    def test_concurrent_writer_reports_busy_while_readers_see_previous_state(self):
        self.items = [item('https://example.com/first')]
        original = self.digest()
        before = original.run(DAY)
        collecting = Event()
        resume = Event()
        result = []

        def collect(since, x_threads):
            collecting.set()
            if not resume.wait(3):
                raise RuntimeError('Test collector timed out')
            return self.items, self.sources

        worker = Digest(self.path, 'live', collect, summarize, CONFIG)

        def run():
            result.append(worker.run(DAY))

        thread = Thread(target=run)
        thread.start()
        try:
            self.assertTrue(collecting.wait(2))
            self.assertEqual(before, original.state(DAY)['release'])
            with self.assertRaises(RunBusy):
                self.digest().run(DAY)
        finally:
            resume.set()
            thread.join(3)
        self.assertEqual(1, len(result))

    def test_evidence_keeps_relative_order_and_drops_unsafe_urls(self):
        source = 'https://youtu.be/abcd?si=tracker'
        comment = 'https://www.youtube.com/watch?v=abcd&lc=comment'
        items = [item(source, links=[{'url': 'javascript:alert(1)'}, {'url': comment}]),
                 item('https://www.youtube.com/watch?v=abcd')]
        self.assertEqual([source, comment], [link['url'] for link in evidence_links(items)])

    def test_evidence_deduplicates_x_aliases_and_keeps_source_content_level(self):
        source = 'https://twitter.com/player/status/109?ref_src=search'
        items = [item(source, content_level='title'), item('https://x.com/i/web/status/109')]
        links = evidence_links(items)
        self.assertEqual([source], [link['url'] for link in links])
        self.assertEqual('title', links[0]['content_level'])


if __name__ == '__main__':
    unittest.main()

import http.client
import json
import threading
import unittest
from datetime import datetime
from zoneinfo import ZoneInfo

from server import DigestServer, RunController, due_date


class FixtureDigest:
    def __init__(self):
        self.started = threading.Event()
        self.finish = threading.Event()
        self.releases = {
            "2026-12-10": {"date": "2026-12-10", "status": "failed", "cards": []},
            "2026-12-09": {"date": "2026-12-09", "status": "ok", "cards": [{"id": "p1"}]},
        }

    def run(self):
        self.started.set()
        if not self.finish.wait(3):
            raise RuntimeError("The test did not release the update")

    def state(self, date=None):
        return {
            "mode": "demo",
            "releases": [
                {"date": day, "status": item["status"], "count": len(item["cards"])}
                for day, item in self.releases.items()
            ],
            "release": self.releases.get(date or next(iter(self.releases))),
        }


class ServerTests(unittest.TestCase):
    def setUp(self):
        self.digest = FixtureDigest()
        self.runs = RunController(self.digest)
        self.server = DigestServer(("127.0.0.1", 0), self.digest, self.runs, schedule=None)
        self.host = f"127.0.0.1:{self.server.server_port}"
        self.thread = threading.Thread(target=self.server.serve_forever, kwargs={"poll_interval": 0.02})
        self.thread.start()

    def tearDown(self):
        self.digest.finish.set()
        self.server.shutdown()
        self.thread.join()
        self.server.server_close()

    def request(self, method, path, headers=None):
        connection = http.client.HTTPConnection(self.host, timeout=1)
        try:
            connection.request(method, path, headers=headers or {})
            response = connection.getresponse()
            body = response.read()
            if response.getheader("Content-Type").startswith("application/json"):
                body = json.loads(body)
            return response.status, body
        finally:
            connection.close()

    def test_manual_update_returns_before_collection_and_blocks_duplicate(self):
        self.assertEqual(self.request("POST", "/api/runs")[0], 202)
        self.assertTrue(self.digest.started.wait(1))
        self.assertEqual(self.request("GET", "/api/state")[1]["run"]["status"], "running")
        self.assertEqual(self.request("POST", "/api/runs")[0], 409)

    def test_manual_update_rejects_cross_origin_and_rebound_host(self):
        self.assertEqual(self.request("POST", "/api/runs", {"Host": "rebound.test"})[0], 403)
        self.assertEqual(self.request("POST", "/api/runs", {"Origin": "https://other.test"})[0], 403)
        self.assertEqual(self.request("POST", "/api/runs", {"Origin": "null"})[0], 403)
        self.assertFalse(self.digest.started.is_set())
        self.assertEqual(self.request("POST", "/api/runs", {"Origin": f"http://{self.host}"})[0], 202)

    def test_old_content_is_returned_alongside_failed_check(self):
        status, state = self.request("GET", "/api/state")
        self.assertEqual(status, 200)
        self.assertEqual(state["release"]["date"], "2026-12-10")
        self.assertEqual(state["fallback"]["date"], "2026-12-09")

    def test_successful_empty_archive_uses_no_fallback(self):
        self.digest.releases["2026-12-11"] = {"date": "2026-12-11", "status": "ok", "cards": []}
        status, state = self.request("GET", "/api/state?date=2026-12-11")
        self.assertEqual(status, 200)
        self.assertEqual(state["release"]["cards"], [])
        self.assertIsNone(state["fallback"])
        self.assertEqual(self.request("GET", "/api/state?date=20261211")[0], 400)


class ScheduleTests(unittest.TestCase):
    def test_schedule_catches_up_after_local_due_time_once_per_day(self):
        zone = ZoneInfo("Europe/Moscow")
        before = datetime(2026, 12, 10, 8, 59, tzinfo=zone)
        after = datetime(2026, 12, 10, 9, 0, tzinfo=zone)
        self.assertIsNone(due_date(before, 9, 0, None))
        self.assertEqual(due_date(after, 9, 0, "2026-12-09"), "2026-12-10")
        self.assertIsNone(due_date(after, 9, 0, "2026-12-10"))


if __name__ == "__main__":
    unittest.main()

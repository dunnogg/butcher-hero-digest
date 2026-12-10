"""Локальная страница, ручной запуск и ежедневная проверка дайджеста."""

import argparse
import json
import logging
import threading
from datetime import date, datetime, timedelta
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs
from zoneinfo import ZoneInfo


ROOT = Path(__file__).resolve().parent
HOST = "127.0.0.1"
DEFAULT_TIMEZONE = "Europe/Moscow"
STATIC_FILES = {
    "/": ("index.html", "text/html; charset=utf-8"),
    "/favicon.ico": ("favicon.ico", "image/x-icon"),
    "/style.css": ("style.css", "text/css; charset=utf-8"),
    "/app.js": ("app.js", "text/javascript; charset=utf-8"),
}
LOG = logging.getLogger(__name__)


class RunController:
    """Reserve the run before returning control to the HTTP handler."""

    def __init__(self, digest):
        self.digest = digest
        self.lock = threading.Lock()
        self.running = False
        self.failed = False
        self.generation = 0

    def start(self):
        with self.lock:
            if self.running:
                return False
            self.running = True
            self.failed = False
            threading.Thread(target=self._run, daemon=True).start()
            return True

    def state(self):
        with self.lock:
            status = "running" if self.running else "error" if self.failed else "idle"
            return {"status": status, "generation": self.generation}

    def _run(self):
        failed = False
        try:
            self.digest.run()
        except Exception:
            failed = True
            LOG.exception("Сбой при обновлении выпуска")
        finally:
            with self.lock:
                self.failed = failed
                self.running = False
                self.generation += 1


def due_date(now, hour, minute, previous):
    day = now.date().isoformat()
    if (now.hour, now.minute) >= (hour, minute) and (previous is None or day > previous):
        return day
    return None


class DailySchedule:
    def __init__(self, config, digest, runs):
        self.zone = ZoneInfo(config.get("timezone", DEFAULT_TIMEZONE))
        self.hour = int(config.get("schedule_hour", 9))
        self.minute = int(config.get("schedule_minute", 0))
        if not (0 <= self.hour <= 23 and 0 <= self.minute <= 59):
            raise ValueError("Расписание должно содержать время от 00:00 до 23:59")
        self.digest = digest
        self.runs = runs
        self.stop_event = threading.Event()
        self.thread = threading.Thread(target=self._poll, daemon=True)

    def start(self):
        self.thread.start()

    def close(self):
        self.stop_event.set()
        self.thread.join()

    def state(self):
        return {"time": f"{self.hour:02}:{self.minute:02}", "timezone": self.zone.key}

    def _poll(self):
        last_attempt = ""
        while not self.stop_event.is_set():
            try:
                previous = max(last_attempt, self.digest.last_run_date() or "") or None
                day = due_date(datetime.now(self.zone), self.hour, self.minute, previous)
                if day and self.runs.start():
                    last_attempt = day
            except Exception:
                LOG.exception("Сбой при проверке расписания")
            self.stop_event.wait(15)


class DigestServer(ThreadingHTTPServer):
    def __init__(self, address, digest, runs, schedule, timezone=DEFAULT_TIMEZONE):
        super().__init__(address, DigestHandler)
        self.digest = digest
        self.runs = runs
        self.schedule = schedule
        self.timezone = timezone

    def state(self, selected):
        run = self.runs.state()
        state = self.digest.state(selected)
        release = state["release"]
        fallback = None
        if release and release["status"] in {"partial", "failed"} and not release["cards"]:
            older = next(
                (item["date"] for item in state["releases"]
                 if item["date"] < release["date"] and item["count"] > 0),
                None,
            )
            if older:
                fallback = self.digest.state(older)["release"]
        return {
            **state,
            "run": run,
            "fallback": fallback,
            "schedule": self.schedule.state() if self.schedule else None,
            "timezone": self.timezone,
        }


class DigestHandler(BaseHTTPRequestHandler):
    def do_GET(self):
        if not self._valid_host():
            self._json(403, {"error": "Доступ разрешён по локальному адресу."})
            return

        path, _, query = self.path.partition("?")
        if path == "/api/state":
            selected = self._selected_date(query)
            if selected is False:
                self._json(400, {"error": "Укажите дату в формате ГГГГ-ММ-ДД."})
                return
            try:
                state = self.server.state(selected)
            except Exception:
                LOG.exception("Сбой при чтении архива")
                self._json(500, {"error": "Не удалось прочитать выпуски."})
                return
            self._json(200, state)
            return

        static = STATIC_FILES.get(path)
        if static:
            name, content_type = static
            try:
                body = (ROOT / "static" / name).read_bytes()
            except FileNotFoundError:
                self._json(404, {"error": "Страница не найдена."})
                return
            self._send(200, content_type, body)
            return
        self._json(404, {"error": "Страница не найдена."})

    def do_HEAD(self):
        self.do_GET()

    def do_POST(self):
        if not self._valid_host() or not self._same_origin():
            self._json(403, {"error": "Запустите обновление со страницы дайджеста."})
            return
        if self.path.partition("?")[0] != "/api/runs":
            self._json(404, {"error": "Страница не найдена."})
            return
        if self.server.runs.start():
            self._json(202, {"status": "running"})
        else:
            self._json(409, {"status": "running", "error": "Обновление уже выполняется."})

    def _valid_host(self):
        hosts = self.headers.get_all("Host", [])
        suffix = "" if self.server.server_port == 80 else f":{self.server.server_port}"
        allowed = {f"{host}{suffix}" for host in (HOST, "localhost")}
        if self.server.server_port == 80:
            allowed.update({f"{HOST}:80", "localhost:80"})
        return len(hosts) == 1 and hosts[0].lower() in allowed

    def _same_origin(self):
        origins = self.headers.get_all("Origin", [])
        return (
            self.headers.get("Sec-Fetch-Site") in {None, "same-origin", "none"}
            and (not origins or origins == [f"http://{self.headers['Host'].lower()}"])
        )

    @staticmethod
    def _selected_date(query):
        dates = parse_qs(query, keep_blank_values=True).get("date")
        if dates is None:
            return None
        try:
            if len(dates) == 1 and date.fromisoformat(dates[0]).isoformat() == dates[0]:
                return dates[0]
        except ValueError:
            pass
        return False

    def _json(self, status, payload):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self._send(status, "application/json; charset=utf-8", body)

    def _send(self, status, content_type, body):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
        )
        self.send_header("Referrer-Policy", "no-referrer")
        self.end_headers()
        if self.command != "HEAD":
            try:
                self.wfile.write(body)
            except (BrokenPipeError, ConnectionResetError):
                pass

    def log_message(self, format, *args):
        LOG.debug(format, *args)


def main(argv=None):
    parser = argparse.ArgumentParser(description="Дайджест Butcher Hero")
    parser.add_argument("--mode", choices=("demo", "live"), default="demo")
    parser.add_argument("--config", type=Path, default=ROOT / "config.json")
    parser.add_argument("--fixture", type=Path, default=ROOT / "fixtures" / "demo.json")
    parser.add_argument("--db", type=Path)
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--once", action="store_true", help="Собрать один выпуск и выйти")
    args = parser.parse_args(argv)
    if not 0 <= args.port <= 65535:
        parser.error("--port должен быть числом от 0 до 65535")

    try:
        config = json.loads(args.config.read_text(encoding="utf-8"))
    except (OSError, ValueError) as error:
        parser.error(f"Ошибка чтения конфигурации: {error}")

    from digest import Digest
    from sources import build_collect
    from summarizer import build_summarize

    db_path = args.db or ROOT / "data" / f"{args.mode}.sqlite3"
    db_path.parent.mkdir(parents=True, exist_ok=True)
    digest = Digest(
        db_path,
        args.mode,
        build_collect(args.mode, config, args.fixture),
        build_summarize(args.mode, config),
        config,
    )
    if args.once:
        release = digest.run()
        print(json.dumps(release, ensure_ascii=False))
        return 1 if release["status"] == "failed" else 0

    if args.mode == "demo" and digest.last_run_date() is None:
        latest = date.fromisoformat(config["demo_date"])
        for offset in range(int(config.get("demo_archive_days", 1)) - 1, -1, -1):
            digest.run((latest - timedelta(days=offset)).isoformat())

    runs = RunController(digest)
    schedule = DailySchedule(config, digest, runs) if args.mode == "live" else None
    timezone = config.get("timezone", DEFAULT_TIMEZONE)
    with DigestServer((HOST, args.port), digest, runs, schedule, timezone) as httpd:
        print(f"Дайджест: http://{HOST}:{httpd.server_port} ({args.mode})", flush=True)
        if schedule:
            schedule.start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass
        finally:
            if schedule:
                schedule.close()
    return 0


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    raise SystemExit(main())

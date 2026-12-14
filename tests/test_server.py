"""End-to-end tests for the Homebase server.   Run:  python3 -m unittest discover -s tests -v"""
import base64
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "server" / "app.py"
COOKIE = "__Host-homebase"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Server:
    def __init__(self):
        self.dir = tempfile.TemporaryDirectory()
        self.port = free_port()
        self.origin = f"https://dash.test:{self.port}"
        env = dict(os.environ, HOMEBASE_DATA=self.dir.name, HOMEBASE_PORT=str(self.port),
                   HOMEBASE_ORIGINS=self.origin, HOMEBASE_LINK_HOST="pi.test", HOMEBASE_LINK_USER="tester")
        self.proc = subprocess.Popen([sys.executable, str(APP)], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        for _ in range(100):
            try:
                socket.create_connection(("127.0.0.1", self.port), timeout=0.2).close()
                break
            except OSError:
                time.sleep(0.1)
        self.token = (Path(self.dir.name) / "setup-token").read_text()

    def stop(self):
        self.proc.terminate()
        self.proc.wait(5)
        self.dir.cleanup()

    def call(self, method, path, body=None, cookie=None, headers=None, raw=False):
        h = {"Content-Type": "application/json"}
        if method != "GET":
            h.update({"X-Homebase": "1", "Origin": self.origin})
        if cookie:
            h["Cookie"] = f"{COOKIE}={cookie}"
        h.update(headers or {})
        h = {k: v for k, v in h.items() if v is not None}
        req = urllib.request.Request(f"http://127.0.0.1:{self.port}{path}", method=method, headers=h,
                                     data=None if body is None else json.dumps(body).encode())
        try:
            with urllib.request.urlopen(req, timeout=20) as r:
                data = r.read()
                return r.status, (data if raw else json.loads(data or b"null")), r.headers
        except urllib.error.HTTPError as e:
            data = e.read()
            try:
                return e.code, json.loads(data), e.headers
            except ValueError:
                return e.code, data, e.headers


def cookie_from(headers):
    return headers["Set-Cookie"].split(";")[0].split("=", 1)[1]


class HomebaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.s = Server()
        status, _, headers = cls.s.call("POST", "/api/setup", {"token": cls.s.token, "username": "tester", "password": "correct horse battery"})
        assert status == 200, status
        cls.cookie = cookie_from(headers)
        cls.set_cookie = headers["Set-Cookie"]

    @classmethod
    def tearDownClass(cls):
        cls.s.stop()

    def test_cookie_is_locked_down(self):
        for flag in ("Secure", "HttpOnly", "SameSite=Strict", "Path=/"):
            self.assertIn(flag, self.set_cookie)

    def test_setup_only_once_and_token_removed(self):
        status, body, _ = self.s.call("POST", "/api/setup", {"token": self.s.token, "username": "evil", "password": "another password"})
        self.assertEqual(status, 403)
        self.assertFalse((Path(self.s.dir.name) / "setup-token").exists())

    def test_api_requires_login(self):
        for path in ("/api/state", "/api/doc/vault", "/api/system", "/api/status", "/api/audit", "/api/export", "/api/sessions"):
            self.assertEqual(self.s.call("GET", path)[0], 401, path)
        self.assertEqual(self.s.call("PUT", "/api/doc/board", {"version": 1, "value": {"groups": []}})[0], 401)
        self.assertEqual(self.s.call("GET", "/api/state", cookie="not-a-real-token")[0], 401)

    def test_session_endpoint(self):
        self.assertEqual(self.s.call("GET", "/api/session")[1]["authenticated"], False)
        body = self.s.call("GET", "/api/session", cookie=self.cookie)[1]
        self.assertTrue(body["authenticated"])
        self.assertEqual(body["user"], "tester")
        self.assertFalse(body["setup"])

    def test_login_logout(self):
        status, body, _ = self.s.call("POST", "/api/login", {"username": "tester", "password": "wrong password!"})
        self.assertEqual(status, 401)
        status, _, headers = self.s.call("POST", "/api/login", {"username": "tester", "password": "correct horse battery", "remember": True})
        self.assertEqual(status, 200)
        self.assertIn("Max-Age=", headers["Set-Cookie"])
        cookie = cookie_from(headers)
        self.assertEqual(self.s.call("GET", "/api/state", cookie=cookie)[0], 200)
        self.assertEqual(self.s.call("POST", "/api/logout", {}, cookie=cookie)[0], 200)
        self.assertEqual(self.s.call("GET", "/api/state", cookie=cookie)[0], 401)

    def test_changes_need_header_and_matching_origin(self):
        body = {"version": 0, "value": {"text": "x"}}
        self.assertEqual(self.s.call("PUT", "/api/doc/notes", body, cookie=self.cookie, headers={"X-Homebase": None})[0], 403)
        self.assertEqual(self.s.call("PUT", "/api/doc/notes", body, cookie=self.cookie, headers={"Origin": "https://evil.example"})[0], 403)

    def test_seed_board_and_state(self):
        state = self.s.call("GET", "/api/state", cookie=self.cookie)[1]
        tiles = {t["id"]: t for g in state["board"]["value"]["groups"] for t in g["tiles"]}
        self.assertEqual(tiles["sonarr"]["url"], "http://pi.test:8989")
        self.assertEqual(tiles["ssh"]["url"], "ssh://tester@pi.test")
        self.assertFalse(state["vaultExists"])
        self.assertIn("jellyfin", state["icons"])
        self.assertEqual(state["prefs"]["value"]["accent"], "blue")

    def test_board_validation(self):
        version = self.s.call("GET", "/api/doc/board", cookie=self.cookie)[1]["version"]
        def put(tile):
            return self.s.call("PUT", "/api/doc/board", {"version": version, "value": {"groups": [{"name": "G", "tiles": [tile]}]}}, cookie=self.cookie)
        self.assertEqual(put({"name": "Bad", "url": "javascript:alert(1)"})[0], 400)
        self.assertEqual(put({"name": "Bad", "url": "data:text/html,hi"})[0], 400)
        self.assertEqual(put({"name": "Bad", "url": "https://ok.example", "check": "file:///etc/passwd"})[0], 400)
        self.assertEqual(put({"name": "", "url": "https://ok.example"})[0], 400)
        self.assertEqual(put({"name": "x" * 61, "url": "https://ok.example"})[0], 400)

    def test_board_save_conflict_and_icon_cleaning(self):
        version, board = (lambda d: (d["version"], d["value"]))(self.s.call("GET", "/api/doc/board", cookie=self.cookie)[1])
        board["groups"].append({"name": "New", "tiles": [
            {"name": "Thing", "url": "https://thing.example", "icon": {"type": "image", "value": "data:text/html;base64,AAAA"}},
            {"name": "Emoji", "url": "", "icon": {"type": "emoji", "value": "🚀"}}]})
        status, body, _ = self.s.call("PUT", "/api/doc/board", {"version": version, "value": board}, cookie=self.cookie)
        self.assertEqual(status, 200)
        self.assertEqual(self.s.call("PUT", "/api/doc/board", {"version": version, "value": board}, cookie=self.cookie)[0], 409)
        saved = self.s.call("GET", "/api/doc/board", cookie=self.cookie)[1]["value"]["groups"][-1]["tiles"]
        self.assertEqual(saved[0]["icon"], {"type": "auto", "value": ""})       # bad image dropped
        self.assertEqual(saved[1]["icon"], {"type": "emoji", "value": "🚀"})
        self.assertTrue(saved[0]["id"])

    def test_vault_roundtrip_keeps_previous_copy(self):
        def blob(n):
            return {"v": 1, "kdf": {"name": "PBKDF2", "hash": "SHA-256", "iterations": 600000, "salt": base64.b64encode(bytes(16)).decode()},
                    "iv": base64.b64encode(bytes(12)).decode(), "data": base64.b64encode(bytes([n]) * 64).decode()}
        self.assertEqual(self.s.call("PUT", "/api/doc/vault", {"version": 0, "value": {"data": "plain text"}}, cookie=self.cookie)[0], 400)
        weak = blob(1); weak["kdf"]["iterations"] = 1000
        self.assertEqual(self.s.call("PUT", "/api/doc/vault", {"version": 0, "value": weak}, cookie=self.cookie)[0], 400)
        self.assertEqual(self.s.call("PUT", "/api/doc/vault", {"version": 0, "value": blob(1)}, cookie=self.cookie)[0], 200)
        self.assertEqual(self.s.call("PUT", "/api/doc/vault", {"version": 0, "value": blob(2)}, cookie=self.cookie)[0], 409)
        self.assertEqual(self.s.call("PUT", "/api/doc/vault", {"version": 1, "value": blob(2)}, cookie=self.cookie)[0], 200)
        got = self.s.call("GET", "/api/doc/vault", cookie=self.cookie)[1]
        self.assertEqual(got["version"], 2)
        self.assertEqual(got["value"]["data"], blob(2)["data"])
        self.assertTrue(self.s.call("GET", "/api/state", cookie=self.cookie)[1]["vaultExists"])
        export = self.s.call("GET", "/api/export", cookie=self.cookie)[1]
        self.assertEqual(export["vault"]["data"], blob(2)["data"])

    def test_notes_and_prefs(self):
        self.assertEqual(self.s.call("PUT", "/api/doc/notes", {"version": 0, "value": {"text": "hello"}}, cookie=self.cookie)[0], 200)
        self.assertEqual(self.s.call("GET", "/api/doc/notes", cookie=self.cookie)[1]["value"]["text"], "hello")
        self.s.call("PUT", "/api/doc/prefs", {"version": 0, "value": {"accent": "nonsense", "autoLockMin": 99999, "title": "Mine"}}, cookie=self.cookie)
        prefs = self.s.call("GET", "/api/doc/prefs", cookie=self.cookie)[1]["value"]
        self.assertEqual((prefs["accent"], prefs["autoLockMin"], prefs["title"]), ("blue", 10, "Mine"))

    def test_system_and_status(self):
        time.sleep(2.5)
        snap = self.s.call("GET", "/api/system?full=1", cookie=self.cookie)[1]
        self.assertGreater(snap["mem"]["total"], 0)
        self.assertTrue(snap["disks"])
        self.assertIn("hostname", snap["host"])
        status = self.s.call("POST", "/api/status/refresh", {}, cookie=self.cookie)[1]
        self.assertIn("up", status["sonarr"])

    def test_static_files_and_headers(self):
        status, body, headers = self.s.call("GET", "/", raw=True)
        self.assertEqual(status, 200)
        self.assertIn(b"<html", body)
        self.assertIn("script-src 'self'", headers["Content-Security-Policy"])
        self.assertEqual(headers["X-Frame-Options"], "DENY")
        # A lasting strict-HTTPS rule would cover every port of the host and break the http apps linked from the board.
        self.assertEqual(headers["Strict-Transport-Security"], "max-age=0")
        for path in ("/../server/app.py", "/..%2f..%2fetc/passwd", "/js/../../server/app.py", "/homebase.db", "/%2e%2e/server/app.py"):
            self.assertEqual(self.s.call("GET", path, raw=True)[0], 404, path)

    def test_unread_request_bodies_do_not_break_the_connection(self):
        """Browsers reuse connections; a body the route ignores must not corrupt the next request."""
        import http.client
        conn = http.client.HTTPConnection("127.0.0.1", self.s.port, timeout=10)
        headers = {"Content-Type": "application/json", "X-Homebase": "1", "Origin": self.s.origin, "Cookie": f"{COOKIE}={self.cookie}"}
        for method, path, body in (("POST", "/api/status/refresh", '{"ignored": true}'), ("POST", "/api/sessions/revoke-others", "{}"),
                                   ("PUT", "/api/doc/nope", '{"x": 1}'), ("POST", "/api/login", "not json at all")):
            conn.request(method, path, body=body, headers=headers)
            conn.getresponse().read()
            conn.request("GET", "/api/session", headers={"Cookie": headers["Cookie"]})
            res = conn.getresponse()
            self.assertEqual((res.status, json.loads(res.read())["authenticated"]), (200, True), f"after {method} {path}")
        conn.request("POST", "/api/login", body="x", headers={"X-Homebase": None or "0"})     # rejected before the body is used
        self.assertEqual(conn.getresponse().read() and 1, 1)
        conn.request("GET", "/api/session")
        self.assertEqual(conn.getresponse().status, 200)
        conn.close()

    def test_password_change_signs_out_other_devices(self):
        other = cookie_from(self.s.call("POST", "/api/login", {"username": "tester", "password": "correct horse battery"})[2])
        self.assertEqual(self.s.call("POST", "/api/password", {"current": "nope nope nope", "new": "a brand new password"}, cookie=self.cookie)[0], 403)
        self.assertEqual(self.s.call("POST", "/api/password", {"current": "correct horse battery", "new": "short"}, cookie=self.cookie)[0], 400)
        self.assertEqual(self.s.call("POST", "/api/password", {"current": "correct horse battery", "new": "a brand new password"}, cookie=self.cookie)[0], 200)
        self.assertEqual(self.s.call("GET", "/api/state", cookie=other)[0], 401)
        self.assertEqual(self.s.call("GET", "/api/state", cookie=self.cookie)[0], 200)
        self.assertEqual(self.s.call("POST", "/api/password", {"current": "a brand new password", "new": "correct horse battery"}, cookie=self.cookie)[0], 200)


class ThrottleTests(unittest.TestCase):
    def test_repeated_wrong_passwords_lock_out(self):
        s = Server()
        try:
            s.call("POST", "/api/setup", {"token": s.token, "username": "tester", "password": "correct horse battery"})
            codes = [s.call("POST", "/api/login", {"username": "tester", "password": f"wrong guess {i}"})[0] for i in range(7)]
            self.assertEqual(codes[:5], [401] * 5)
            self.assertEqual(codes[5], 429)
            self.assertEqual(s.call("POST", "/api/login", {"username": "tester", "password": "correct horse battery"})[0], 429)
            wrong = [s.call("POST", "/api/setup", {"token": "guess", "username": "a", "password": "b"})[0]]
            self.assertEqual(wrong, [403])
        finally:
            s.stop()


if __name__ == "__main__":
    unittest.main()

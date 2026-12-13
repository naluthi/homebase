#!/usr/bin/env python3
"""Drives the real interface in headless Chromium against a throwaway server.

    python3 tests/ui_check.py [folder-for-screenshots]

Needs the `chromium-headless-shell` (or chromium) package. Uses only the standard
library: a tiny WebSocket client speaks the Chrome DevTools Protocol directly.
Exits non-zero if any step fails or the page logs a JavaScript error.
"""
import base64
import json
import os
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
SHOTS = Path(sys.argv[1] if len(sys.argv) > 1 else tempfile.mkdtemp(prefix="homebase-shots-"))
PASSWORD = "ui-check password 123"
PASSPHRASE = "correct horse battery staple"


def free_port():
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


class Chrome:
    """Just enough of the DevTools protocol: send a command, collect errors."""

    def __init__(self, port):
        for _ in range(100):
            try:
                pages = json.load(urllib.request.urlopen(f"http://127.0.0.1:{port}/json", timeout=2))
                target = next(p for p in pages if p["type"] == "page")
                break
            except Exception:
                time.sleep(0.1)
        else:
            raise RuntimeError("Chromium did not start")
        path = target["webSocketDebuggerUrl"].split(f":{port}", 1)[1]
        self.sock = socket.create_connection(("127.0.0.1", port), timeout=60)
        key = base64.b64encode(os.urandom(16)).decode()
        self.sock.sendall((f"GET {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n"
                           f"Sec-WebSocket-Key: {key}\r\nSec-WebSocket-Version: 13\r\n\r\n").encode())
        buf = b""
        while b"\r\n\r\n" not in buf:
            buf += self.sock.recv(4096)
        assert b" 101 " in buf.split(b"\r\n", 1)[0], buf[:200]
        self.buf = buf.split(b"\r\n\r\n", 1)[1]
        self.next_id = 0
        self.errors = []
        for domain in ("Page", "Runtime", "Log", "Network"):
            self.send(domain + ".enable")

    def _read(self, n):
        while len(self.buf) < n:
            chunk = self.sock.recv(65536)
            if not chunk:
                raise ConnectionError("browser closed")
            self.buf += chunk
        out, self.buf = self.buf[:n], self.buf[n:]
        return out

    def _recv(self):
        message = b""
        while True:
            b1, b2 = self._read(2)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack(">H", self._read(2))[0]
            elif length == 127:
                length = struct.unpack(">Q", self._read(8))[0]
            payload = self._read(length)
            if b1 & 0x0F in (0x1, 0x0):
                message += payload
                if b1 & 0x80:
                    return json.loads(message)

    def _send_frame(self, text):
        data = text.encode()
        mask = os.urandom(4)
        head = bytes([0x81])
        if len(data) < 126:
            head += bytes([0x80 | len(data)])
        elif len(data) < 65536:
            head += bytes([0x80 | 126]) + struct.pack(">H", len(data))
        else:
            head += bytes([0x80 | 127]) + struct.pack(">Q", len(data))
        self.sock.sendall(head + mask + bytes(b ^ mask[i % 4] for i, b in enumerate(data)))

    def _event(self, msg):
        method, p = msg.get("method"), msg.get("params", {})
        if method == "Runtime.exceptionThrown":
            d = p["exceptionDetails"]
            self.errors.append("exception: " + (d.get("exception", {}).get("description") or d.get("text", "")))
        elif method == "Runtime.consoleAPICalled" and p["type"] in ("error", "assert"):
            self.errors.append("console.error: " + " ".join(str(a.get("value", a.get("description", ""))) for a in p["args"]))
        elif method == "Log.entryAdded" and p["entry"]["level"] == "error":
            e = p["entry"]
            if "favicon" not in e.get("url", "") and not self.expect_http_errors:
                self.errors.append(f"log: {e['text']} {e.get('url', '')}")

    expect_http_errors = False

    def send(self, method, **params):
        self.next_id += 1
        self._send_frame(json.dumps({"id": self.next_id, "method": method, "params": params}))
        while True:
            msg = self._recv()
            if msg.get("id") == self.next_id:
                if "error" in msg:
                    raise RuntimeError(f"{method}: {msg['error']}")
                return msg.get("result", {})
            self._event(msg)

    def js(self, expression):
        """Evaluates in the page (await allowed) and returns the value."""
        r = self.send("Runtime.evaluate", expression=f"(async () => {{ {expression} }})()", awaitPromise=True, returnByValue=True)
        if "exceptionDetails" in r:
            d = r["exceptionDetails"]
            raise RuntimeError("page script failed: " + (d.get("exception", {}).get("description") or d.get("text", "")))
        return r["result"].get("value")

    def wait(self, condition, what, seconds=15):
        end = time.time() + seconds
        while time.time() < end:
            if self.js(f"return !!({condition})"):
                return
            time.sleep(0.15)
        raise AssertionError(f"timed out waiting for: {what}")

    def shot(self, name, full=True):
        data = self.send("Page.captureScreenshot", format="png", captureBeyondViewport=full)["data"]
        (SHOTS / f"{name}.png").write_bytes(base64.b64decode(data))

    def size(self, width, height, mobile=False):
        self.send("Emulation.setDeviceMetricsOverride", width=width, height=height, deviceScaleFactor=2 if mobile else 1, mobile=mobile)


# Small page-side helpers, defined once per page load.
HELPERS = r"""
window.T = {
  q: (s) => document.querySelector(s),
  all: (s) => [...document.querySelectorAll(s)],
  byText: (sel, text) => [...document.querySelectorAll(sel)].find((e) => e.textContent.trim() === text || e.textContent.trim().startsWith(text)),
  type: (el, value) => { el.focus(); el.value = value; el.dispatchEvent(new Event('input', {bubbles: true})); el.dispatchEvent(new Event('change', {bubbles: true})); },
  dlg: () => document.querySelector('dialog[open]'),
  field: (label) => { const d = document.querySelector('dialog[open]') || document; const l = [...d.querySelectorAll('.field')].find((f) => f.querySelector(':scope > span')?.textContent.trim() === label); return l?.querySelector('input, textarea, select'); },
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
};
"""


def main():
    SHOTS.mkdir(parents=True, exist_ok=True)
    binary = shutil.which("chromium-headless-shell") or shutil.which("chromium") or sys.exit("Install chromium-headless-shell first.")
    data, profile = tempfile.mkdtemp(prefix="homebase-ui-data-"), tempfile.mkdtemp(prefix="homebase-ui-chrome-")
    port, debug = free_port(), free_port()
    base = f"http://127.0.0.1:{port}"
    env = dict(os.environ, HOMEBASE_DATA=data, HOMEBASE_PORT=str(port), HOMEBASE_ORIGINS=base,
               HOMEBASE_LINK_HOST="pi.example.ts.net", HOMEBASE_LINK_USER="tester")
    server = subprocess.Popen([sys.executable, "-I", str(ROOT / "server" / "app.py")], env=env, stdout=subprocess.DEVNULL, stderr=subprocess.PIPE)
    browser = subprocess.Popen([binary, f"--remote-debugging-port={debug}", f"--user-data-dir={profile}", "--no-sandbox",
                                "--disable-gpu", "--hide-scrollbars", "--window-size=1440,900", "about:blank"],
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    steps = []

    def step(name):
        steps.append(name)
        print(f"  ok  {name}", flush=True)

    try:
        for _ in range(100):
            if (Path(data) / "setup-token").exists():
                break
            time.sleep(0.1)
        token = (Path(data) / "setup-token").read_text()
        c = Chrome(debug)
        c.size(1440, 900)
        c.send("Page.addScriptToEvaluateOnNewDocument", source=HELPERS)

        # ── account creation ────────────────────────────────────────────────
        c.send("Page.navigate", url=f"{base}/?setup={token}")
        c.wait("T.q('.auth-card form')", "setup page")
        assert c.js("return T.q('.auth-card h1').textContent") == "Create your account"
        assert c.js("return T.q('.auth-card input').value") == token, "setup code not pre-filled"
        assert "setup=" not in c.js("return location.href"), "setup code left in the address bar"
        c.shot("01-setup")
        c.js(f"const i = T.all('.auth-card input'); T.type(i[1], 'tester'); T.type(i[2], {PASSWORD!r}); T.type(i[3], 'different'); T.q('form').requestSubmit();")
        c.wait("T.q('.error').textContent.includes('do not match')", "password mismatch message")
        c.js(f"T.type(T.all('.auth-card input')[3], {PASSWORD!r}); T.q('form').requestSubmit();")
        c.wait("T.q('header.top') && T.all('.tile').length", "dashboard after setup")
        step("create account, land on dashboard")

        # ── apps ────────────────────────────────────────────────────────────
        tiles = c.js("return T.all('.tile .name').map((e) => e.textContent)")
        assert "Sonarr" in tiles and "Jellyfin" in tiles and len(tiles) >= 15, tiles
        assert c.js("return T.q('[data-tile=sonarr]').getAttribute('href')") == "http://pi.example.ts.net:8989"
        assert c.js("return T.q('[data-tile=sonarr]').target") == "_blank"
        assert c.js("return T.q('[data-tile=ssh]').getAttribute('href')") == "ssh://tester@pi.example.ts.net"
        assert c.js("return T.q('[data-tile=ssh]').target") == ""
        c.wait("T.all('.tile img').every((i) => i.complete)", "icons to finish loading")
        broken = c.js("return T.all('.tile img').filter((i) => !i.naturalWidth).map((i) => i.getAttribute('src'))")
        assert not broken, f"icons failed to load: {broken}"
        c.wait("T.all('#chips .chip').length >= 4", "stat chips")
        c.wait("T.all('.dot.up, .dot.down').length > 3", "status dots")
        time.sleep(0.5)
        c.shot("02-apps")
        step(f"apps screen: {len(tiles)} tiles, icons, chips, status dots")

        c.js("T.type(T.q('.search input'), 'arr')")
        found = c.js("return T.all('.tile .name').map((e) => e.textContent)")
        assert sorted(found) == ["Prowlarr", "Radarr", "Sonarr"], found
        assert c.js("return T.q('.tile').classList.contains('first')")
        c.js("T.type(T.q('.search input'), 'zzzz')")
        assert c.js("return T.q('.empty h3').textContent").startswith("Nothing matches")
        c.js("T.type(T.q('.search input'), '')")
        step("search filters tiles and shows an empty state")

        # edit mode: add, edit, move, delete
        c.js("T.byText('button.btn', 'Edit').click()")
        c.wait("T.q('#view.editing') && T.all('.tile.add').length >= 4", "edit mode")
        c.js("T.all('.tile.add')[0].click()")
        c.wait("T.dlg()", "add-app dialog")
        c.js("T.type(T.field('Name'), 'Home Assistant'); T.type(T.field('Link'), 'ha.example.org:8123'); T.byText('dialog[open] .seg button', 'Library').click();")
        c.wait("T.all('.icon-pick button').length > 50", "icon library")
        c.js("T.type(T.dlg().querySelector('.icon-pick').previousElementSibling, 'home-assistant'); T.q('.icon-pick button').click();")
        c.shot("03-add-app-dialog", full=False)
        c.js("T.byText('.dlg-foot button', 'Add app').click()")
        c.wait("!T.dlg() && T.byText('.tile .name', 'Home Assistant')", "new tile")
        c.js("T.byText('.tile .name', 'Home Assistant').closest('.tile').click()")
        c.wait("T.dlg()", "edit dialog")
        assert c.js("return T.field('Link').value") == "https://ha.example.org:8123", "https:// was not added"
        c.js("T.byText('dialog[open] .seg button', 'Emoji').click()")
        c.js("T.type(T.dlg().querySelector('input[maxlength=\"16\"]'), '🏠'); T.type(T.field('Name'), 'Home'); T.dlg().querySelector('[title=\"Move earlier\"]').click();")
        time.sleep(0.4)
        c.js("T.byText('.dlg-foot button', 'Save').click()")
        c.wait("!T.dlg() && T.byText('.tile .name', 'Home')", "edited tile")
        order = c.js("return T.all('.group')[0].querySelectorAll('.tile:not(.add) .name').length && [...T.all('.group')[0].querySelectorAll('.tile:not(.add) .name')].map((e) => e.textContent)")
        assert order[-2] == "Home", order
        assert c.js("return T.byText('.tile .name', 'Home').closest('.tile').querySelector('.app-icon.emoji').textContent") == "🏠"
        # a bad link is refused
        c.js("T.byText('.tile .name', 'Home').closest('.tile').click()")
        c.wait("T.dlg()", "edit dialog again")
        c.js("T.type(T.field('Link'), 'javascript://alert(1)'); T.byText('.dlg-foot button', 'Save').click()")
        c.wait("T.dlg().querySelector('.error').textContent.length > 5", "bad link error")
        c.js("T.dlg().querySelector('.btn.danger').click()")
        c.wait("T.all('dialog[open]').length === 2", "confirm dialog")
        c.js("T.byText('dialog[open]:last-of-type .dlg-foot button', 'Remove').click()")
        c.wait("!T.dlg() && !T.byText('.tile .name', 'Home')", "tile removed")
        # groups
        c.js("T.byText('button.btn', 'Add group').click()")
        c.wait("T.dlg()", "group dialog")
        c.js("T.type(T.dlg().querySelector('input'), 'Work'); T.byText('.dlg-foot button', 'Save').click()")
        c.wait("!T.dlg() && T.byText('.group-head h2', 'Work')", "new group")
        c.shot("04-edit-mode")
        c.js("T.byText('.banner button', 'Done').click()")
        c.wait("!T.q('#view.editing')", "leave edit mode")
        assert not c.js("return !!T.byText('.group-head h2', 'Work')"), "empty group should hide outside edit mode"
        saved = json.loads(urllib.request.urlopen(urllib.request.Request(f"{base}/api/session")).read())
        assert saved["setup"] is False
        step("edit mode: add, edit, reorder, reject bad link, remove, add group")

        # ── vault ───────────────────────────────────────────────────────────
        c.js("location.hash = '#/vault'")
        c.wait("T.q('.lockbox h1')?.textContent === 'Create your vault'", "vault create screen")
        c.shot("05-vault-create", full=False)
        c.js(f"const i = T.all('.lockbox input'); T.type(i[0], {PASSPHRASE!r}); T.type(i[1], {PASSPHRASE!r}); i[2].checked = true; T.q('.lockbox form').requestSubmit();")
        c.wait("T.q('.entries .entry')", "vault unlocked with starter entry", 40)
        c.js("T.byText('.toolbar .btn', 'New').click()")
        c.wait("T.dlg()", "new entry dialog")
        c.js("T.type(T.field('Name'), 'Build box'); T.type(T.field('Host'), 'build.example.org'); T.type(T.field('User'), 'deploy'); T.type(T.field('Port'), '2222'); T.type(T.field('Key file on your computer'), '~/.ssh/id_ed25519');")
        c.js("T.dlg().querySelector('[title=\"Generate a strong password\"]').click()")
        generated = c.js("return T.dlg().querySelector('.input-group input').value")
        assert len(generated) == 20 and any(ch.isdigit() for ch in generated), generated
        c.shot("06-vault-entry-dialog", full=False)
        c.js("T.byText('.dlg-foot button', 'Add').click()")
        c.wait("!T.dlg() && T.byText('.entry .title', 'Build box')", "ssh entry saved")
        command = c.js("return T.byText('.secret-row .label', 'Command').parentElement.querySelector('code').textContent")
        assert command == "ssh -i ~/.ssh/id_ed25519 -p 2222 deploy@build.example.org", command
        shown = c.js("return T.byText('.secret-row .label', 'Password').parentElement.querySelector('code').textContent")
        assert set(shown) == {"•"}, "password should start hidden"
        # a login entry too
        c.js("T.byText('.toolbar .btn', 'New').click()")
        c.wait("T.dlg()", "dialog")
        c.js("T.byText('dialog[open] .seg button', 'Login').click()")
        c.js("T.type(T.field('Name'), 'Router'); T.type(T.field('Address'), 'router.example.org'); T.type(T.field('Username or email'), 'admin'); T.type(T.dlg().querySelector('.input-group input'), 's3cret-<b>&\"x'); T.byText('.dlg-foot button', 'Add').click()")
        c.wait("!T.dlg() && T.byText('.entry .title', 'Router')", "login entry saved")
        c.shot("07-vault")
        # what the server stores must be unreadable
        stored = c.js("return JSON.stringify((await (await fetch('/api/doc/vault')).json()).value)")
        for secret in (generated, "build.example.org", "s3cret", "Router", "deploy"):
            assert secret not in stored, f"{secret!r} is readable in the stored vault"
        envelope = json.loads(stored)
        assert envelope["kdf"]["iterations"] == 600000 and len(base64.b64decode(envelope["iv"])) == 12
        raw_db = (Path(data) / "homebase.db").read_bytes() + b"".join(p.read_bytes() for p in Path(data).glob("homebase.db-*"))
        assert generated.encode() not in raw_db and b"build.example.org" not in raw_db, "secret found in the database file"
        step("vault: create, add SSH + login entries, server and database hold only ciphertext")

        c.js("T.byText('.toolbar .btn', 'Lock').click()")
        c.wait("T.q('.lockbox h1')?.textContent === 'Vault is locked'", "locked screen")
        assert not c.js("return document.body.textContent.includes('Build box')"), "entry visible while locked"
        c.js("T.type(T.q('.lockbox input'), 'the wrong passphrase'); T.q('.lockbox form').requestSubmit()")
        c.wait("T.q('.lockbox .error').textContent.includes('not correct')", "wrong passphrase message", 40)
        c.js(f"T.type(T.q('.lockbox input'), {PASSPHRASE!r}); T.q('.lockbox form').requestSubmit()")
        c.wait("T.all('.entries .entry').length === 3", "unlock shows 3 entries", 40)
        c.js("T.byText('.entry .title', 'Router').closest('.entry-head').click()")
        c.wait("T.byText('.secret-row .label', 'Password')", "router expanded")
        c.js("T.byText('.secret-row .label', 'Password').parentElement.querySelector('[title=\"Show or hide\"]').click()")
        assert c.js("return T.byText('.secret-row .label', 'Password').parentElement.querySelector('code').textContent") == 's3cret-<b>&"x'
        assert c.js("return T.all('.entry b').length") == 0, "HTML in a secret was rendered"
        c.js("T.type(T.q('.search input'), 'build')")
        assert c.js("return T.all('.entry .title').map((e) => e.textContent)") == ["Build box"]
        c.js("T.type(T.q('.search input'), '')")
        step("vault: lock hides data, wrong passphrase refused, unlock restores, values are text not HTML")

        # change passphrase, then reload the page: vault must be locked again and open with the new one
        c.js("T.byText('.toolbar .btn', 'Passphrase').click()")
        c.wait("T.dlg()", "passphrase dialog")
        c.js(f"const i = T.all('dialog[open] input'); T.type(i[0], {PASSPHRASE!r}); T.type(i[1], 'a brand new long passphrase'); T.type(i[2], 'a brand new long passphrase'); T.byText('.dlg-foot button', 'Change passphrase').click()")
        c.wait("!T.dlg()", "passphrase changed", 60)
        c.send("Page.reload")
        c.wait("T.q('.lockbox h1')?.textContent === 'Vault is locked'", "locked after reload")
        c.js(f"T.type(T.q('.lockbox input'), {PASSPHRASE!r}); T.q('.lockbox form').requestSubmit()")
        c.wait("T.q('.lockbox .error').textContent.includes('not correct')", "old passphrase refused", 40)
        c.js("T.type(T.q('.lockbox input'), 'a brand new long passphrase'); T.q('.lockbox form').requestSubmit()")
        c.wait("T.all('.entries .entry').length === 3", "new passphrase works", 40)
        step("vault: passphrase change, locked after reload, old passphrase no longer works")

        # ── notes ───────────────────────────────────────────────────────────
        c.js("location.hash = '#/notes'")
        c.wait("T.q('.notes textarea')", "notes screen")
        c.js("T.type(T.q('.notes textarea'), 'remember the milk\\n<script>alert(1)</script>')")
        c.wait("T.q('.chip .hint').textContent === 'Saved'", "notes saved", 10)
        c.send("Page.reload")
        c.wait("T.q('.notes textarea')?.value.startsWith('remember the milk')", "notes persisted")
        c.shot("08-notes", full=False)
        step("notes: autosave and reload")

        # ── system ──────────────────────────────────────────────────────────
        c.js("location.hash = '#/system'")
        c.wait("T.all('.card').length >= 8 && T.q('.kv dd') && T.all('.spark path.line')[0].getAttribute('d')", "system cards", 20)
        c.wait("T.all('.list-row').length > 8", "service and activity rows")
        time.sleep(1)
        c.shot("09-system")
        text = c.js("return T.q('#view').textContent")
        for expected in ("Processor", "Memory", "Temperature", "Storage", "Network", "Power", "Apps and services", "Recent activity", "Account created", "This device"):
            assert expected in text, f"missing on system screen: {expected}"
        step("system: all cards filled, sparklines drawn, activity listed")

        # ── settings ────────────────────────────────────────────────────────
        c.js("location.hash = '#/apps'")
        c.wait("T.all('.tile').length", "apps")
        c.js("T.q('[title=Settings]').click()")
        c.wait("T.dlg() && T.all('dialog[open] .list-row').length >= 1", "settings with device list")
        c.shot("10-settings", full=False)
        c.js("T.q('.swatch[data-c=teal]').click()")
        c.wait("document.documentElement.dataset.accent === 'teal'", "accent applied")
        c.js("T.type(T.field('Dashboard name'), 'Mission Control')")
        c.wait("T.q('#brand-name').textContent === 'Mission Control' && document.title === 'Mission Control'", "title applied")
        c.js("T.q('.swatch[data-c=blue]').click()")
        c.wait("document.documentElement.dataset.accent === 'blue'", "accent back")
        c.js("T.dlg().close()")
        step("settings: accent and name apply and save")

        # keyboard shortcut and Enter-to-open is wired
        c.send("Input.dispatchKeyEvent", type="keyDown", key="/", text="/")
        assert c.js("return document.activeElement === T.q('.search input')"), "/ did not focus search"

        # ── phone layout ────────────────────────────────────────────────────
        c.size(390, 844, mobile=True)
        time.sleep(0.4)
        assert c.js("return getComputedStyle(T.q('nav.bottom')).display") == "flex"
        assert c.js("return getComputedStyle(T.q('nav.tabs')).display") == "none"
        assert c.js("return document.documentElement.scrollWidth <= window.innerWidth"), "page scrolls sideways on a phone"
        c.shot("11-phone-apps", full=False)
        c.js("location.hash = '#/system'")
        c.wait("T.all('.card').length >= 8", "system on phone")
        assert c.js("return document.documentElement.scrollWidth <= window.innerWidth"), "system scrolls sideways on a phone"
        c.shot("12-phone-system", full=False)
        c.size(1440, 900)
        step("phone layout: bottom tabs, no sideways scrolling")

        # ── sign out / sign in ──────────────────────────────────────────────
        c.js("T.q('[title=\"Sign out\"]').click()")
        c.wait("T.q('.auth-card h1')?.textContent === 'Welcome back'", "sign-in page")
        time.sleep(0.3)
        c.shot("13-sign-in", full=False)
        c.expect_http_errors = True
        after_logout = c.js("return (await fetch('/api/state')).status")
        assert after_logout == 401, f"API still answers {after_logout} after signing out"
        c.js("const i = T.all('.auth-card input'); T.type(i[0], 'tester'); T.type(i[1], 'not the password'); T.q('form').requestSubmit();")
        c.wait("T.q('.error').textContent.includes('Wrong username or password')", "wrong password message")
        c.expect_http_errors = False
        c.js(f"const i = T.all('.auth-card input'); T.type(i[1], {PASSWORD!r}); T.q('form').requestSubmit();")
        c.wait("T.q('header.top') && T.q('#view h1')", "dashboard after sign-in")
        c.js("location.hash = '#/apps'")
        c.wait("T.all('.tile').length", "apps after sign-in")
        assert c.js("return T.byText('.tile .name', 'Sonarr') !== undefined"), "tiles missing after signing in again"
        step("sign out, wrong password refused, sign in again")

        if c.errors:
            print("\nJavaScript errors seen:")
            for e in dict.fromkeys(c.errors):
                print("   ", e)
            return 1
        print(f"\nAll {len(steps)} interface checks passed. Screenshots: {SHOTS}")
        return 0
    except (AssertionError, RuntimeError) as failure:
        print(f"\nFAILED after '{steps[-1] if steps else 'start'}': {failure}")
        try:
            c.shot("failure", full=False)
            print("  open dialogs:", c.js("return T.all('dialog[open] h2').map((e) => e.textContent)"))
            print("  dialog errors:", c.js("return T.all('dialog[open] .error').map((e) => e.textContent)"))
            print("  toasts:", c.js("return T.all('.toast').map((e) => e.textContent)"))
            print("  headings:", c.js("return T.all('h1, .group-head h2').map((e) => e.textContent)"))
            print("  page errors:", c.errors)
        except Exception as e:
            print("  (could not inspect the page:", e, ")")
        return 1
    finally:
        browser.terminate()
        server.terminate()
        err = server.stderr.read().decode()[-2000:] if server.stderr else ""
        if "Traceback" in err:
            print("\nServer errors:\n" + err)
        for d in (data, profile):
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    sys.exit(main())

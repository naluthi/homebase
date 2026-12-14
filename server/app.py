#!/usr/bin/env python3
"""Homebase: a personal dashboard server. Python standard library only.

    app.py                  run the server
    app.py set-password     create the account or reset its password (run as root on the Pi)
    app.py setup-token      print the one-time code needed to create the first account

The server binds to 127.0.0.1 and is meant to sit behind `tailscale serve`,
which provides HTTPS and limits access to your own tailnet.
"""
import base64
import getpass
import hashlib
import hmac
import http.client
import json
import os
import re
import secrets
import socket
import sqlite3
import ssl
import subprocess
import sys
import threading
import time
import traceback
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

VERSION = "1.0.0"
ROOT = Path(__file__).resolve().parent.parent
STATIC = Path(os.environ.get("HOMEBASE_STATIC", ROOT / "static")).resolve()
DATA = Path(os.environ.get("HOMEBASE_DATA", "/var/lib/homebase"))
HOST = os.environ.get("HOMEBASE_HOST", "127.0.0.1")
PORT = int(os.environ.get("HOMEBASE_PORT", "8787"))
# Exact origins the browser may call the API from, e.g. https://pi.example.ts.net:8443
ORIGINS = {o.strip().rstrip("/") for o in os.environ.get("HOMEBASE_ORIGINS", "").split(",") if o.strip()}
# Host name used in the starter app links ({host} in default_board.json)
LINK_HOST = os.environ.get("HOMEBASE_LINK_HOST", "homeserver.local")
LINK_USER = os.environ.get("HOMEBASE_LINK_USER", "pi")   # {user} in default_board.json

COOKIE = "__Host-homebase"
SESSION_HOURS = 12            # without "keep me signed in"
REMEMBER_DAYS = 30
IDLE_HOURS = 24 * 7           # a remembered session unused this long is dropped
SCRYPT = dict(n=2 ** 15, r=8, p=1, dklen=32, maxmem=2 ** 27)
MAX_BODY = 4 * 1024 * 1024
ID_RE = re.compile(r"^[A-Za-z0-9_-]{1,40}$")
ICON_RE = re.compile(r"^[a-z0-9-]{1,60}$")
IMAGE_RE = re.compile(r"^data:image/(png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$")
B64_RE = re.compile(r"^[A-Za-z0-9+/=]*$")
LINK_SCHEMES = {"http", "https", "ssh", "sftp", "smb", "vnc", "rdp", "afp"}
CHECK_SCHEMES = {"http", "https", "tcp"}
ACCENTS = {"blue", "violet", "teal", "green", "amber", "rose"}

SCHEMA = """
CREATE TABLE IF NOT EXISTS users(
  id INTEGER PRIMARY KEY, username TEXT UNIQUE NOT NULL,
  pw_hash BLOB NOT NULL, pw_salt BLOB NOT NULL, created_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS sessions(
  token_hash TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at REAL NOT NULL, last_seen REAL NOT NULL, expires_at REAL NOT NULL,
  remember INTEGER NOT NULL DEFAULT 0, ip TEXT, ua TEXT);
CREATE TABLE IF NOT EXISTS docs(
  key TEXT PRIMARY KEY, version INTEGER NOT NULL, value TEXT NOT NULL, updated_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS audit(
  id INTEGER PRIMARY KEY, ts REAL NOT NULL, event TEXT NOT NULL, ip TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS throttle(
  key TEXT PRIMARY KEY, fails INTEGER NOT NULL, locked_until REAL NOT NULL);
"""


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status, self.message = status, message


# ── storage ─────────────────────────────────────────────────────────────────
def db():
    c = sqlite3.connect(DATA / "homebase.db", timeout=10, isolation_level=None)
    c.row_factory = sqlite3.Row
    c.execute("PRAGMA journal_mode=WAL")
    c.execute("PRAGMA foreign_keys=ON")
    return c


def init_storage():
    DATA.mkdir(parents=True, exist_ok=True)
    os.chmod(DATA, 0o700)
    with closing(db()) as c:
        c.executescript(SCHEMA)
        if doc_get(c, "board")[0] == 0:
            seed = (ROOT / "server" / "default_board.json").read_text(encoding="utf-8")
            doc_put(c, "board", clean_board(json.loads(seed.replace("{host}", LINK_HOST).replace("{user}", LINK_USER))))
        if c.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0:
            setup_token(create=True)


def doc_get(c, key):
    row = c.execute("SELECT version, value FROM docs WHERE key=?", (key,)).fetchone()
    return (row["version"], json.loads(row["value"])) if row else (0, None)


def doc_put(c, key, value, expect=None):
    """Store a document. With `expect`, refuse if someone else saved in between."""
    c.execute("BEGIN IMMEDIATE")
    try:
        row = c.execute("SELECT version, value FROM docs WHERE key=?", (key,)).fetchone()
        current = row["version"] if row else 0
        if expect is not None and expect != current:
            raise ApiError(409, "This was changed in another window. Reload and try again.")
        if key == "vault" and row:      # keep the previous vault as a safety copy
            c.execute("INSERT OR REPLACE INTO docs VALUES('vault_prev',?,?,?)", (current, row["value"], time.time()))
        c.execute("INSERT OR REPLACE INTO docs VALUES(?,?,?,?)",
                  (key, current + 1, json.dumps(value, separators=(",", ":")), time.time()))
        c.execute("COMMIT")
        return current + 1
    except BaseException:
        c.execute("ROLLBACK")
        raise


def audit(c, event, ip="", detail=""):
    c.execute("INSERT INTO audit(ts,event,ip,detail) VALUES(?,?,?,?)", (time.time(), event, ip, detail[:200]))
    c.execute("DELETE FROM audit WHERE id NOT IN (SELECT id FROM audit ORDER BY id DESC LIMIT 500)")


# ── accounts ────────────────────────────────────────────────────────────────
def hash_password(password, salt):
    return hashlib.scrypt(password.encode("utf-8"), salt=salt, **SCRYPT)


def check_password_rules(password):
    if not isinstance(password, str) or len(password) < 10:
        raise ApiError(400, "Use a password of at least 10 characters.")
    if len(password) > 256:
        raise ApiError(400, "That password is too long.")


def set_password(c, username, password):
    salt = secrets.token_bytes(16)
    digest = hash_password(password, salt)
    row = c.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
    if row:
        c.execute("UPDATE users SET pw_hash=?, pw_salt=? WHERE id=?", (digest, salt, row["id"]))
        return row["id"]
    return c.execute("INSERT INTO users(username,pw_hash,pw_salt,created_at) VALUES(?,?,?,?)",
                     (username, digest, salt, time.time())).lastrowid


_DUMMY_SALT = secrets.token_bytes(16)


def verify_login(c, username, password):
    row = c.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    # Always do the expensive hash so a wrong username costs the same as a wrong password
    digest = hash_password(password, row["pw_salt"] if row else _DUMMY_SALT)
    return row if row and hmac.compare_digest(digest, row["pw_hash"]) else None


def setup_token(create=False):
    path = DATA / "setup-token"
    if create and not path.exists():
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        os.write(fd, secrets.token_urlsafe(18).encode())
        os.close(fd)
    return path.read_text().strip() if path.exists() else None


def throttle_check(c, key):
    row = c.execute("SELECT locked_until FROM throttle WHERE key=?", (key,)).fetchone()
    wait = (row["locked_until"] - time.time()) if row else 0
    if wait > 0:
        raise ApiError(429, f"Too many attempts. Try again in {int(wait // 60) + 1} minute(s).")


def throttle_fail(c, key):
    row = c.execute("SELECT fails FROM throttle WHERE key=?", (key,)).fetchone()
    fails = (row["fails"] if row else 0) + 1
    lock = time.time() + min(900, 30 * 2 ** (fails - 5)) if fails >= 5 else 0
    c.execute("INSERT OR REPLACE INTO throttle VALUES(?,?,?)", (key, fails, lock))


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


# ── validation of what the browser sends ────────────────────────────────────
def text(value, limit, what="value"):
    if value is None:
        return ""
    if not isinstance(value, str):
        raise ApiError(400, f"Invalid {what}.")
    value = value.strip()
    if len(value) > limit:
        raise ApiError(400, f"The {what} is too long.")
    return value


def clean_url(value, schemes, what):
    value = text(value, 2000, what)
    if not value:
        return ""
    try:
        parts = urlsplit(value)
        port = parts.port
    except ValueError:
        raise ApiError(400, f"The {what} is not a valid address.")
    if parts.scheme.lower() not in schemes or not parts.hostname:
        raise ApiError(400, f"The {what} must start with one of: {', '.join(sorted(schemes))}://")
    if parts.scheme.lower() == "tcp" and not port:
        raise ApiError(400, f"The {what} needs a port, e.g. tcp://127.0.0.1:22")
    return value


def clean_id(value):
    return value if isinstance(value, str) and ID_RE.match(value) else secrets.token_urlsafe(8)


def clean_icon(icon):
    if not isinstance(icon, dict):
        return {"type": "auto", "value": ""}
    kind, value = icon.get("type"), icon.get("value")
    if kind == "builtin" and isinstance(value, str) and ICON_RE.match(value):
        return {"type": "builtin", "value": value}
    if kind == "emoji" and isinstance(value, str) and 0 < len(value.strip()) <= 16:
        return {"type": "emoji", "value": value.strip()}
    if kind == "image" and isinstance(value, str) and len(value) <= 200_000 and IMAGE_RE.match(value):
        return {"type": "image", "value": value}
    return {"type": "auto", "value": ""}


def clean_board(board):
    if not isinstance(board, dict) or not isinstance(board.get("groups"), list):
        raise ApiError(400, "Invalid board.")
    if len(board["groups"]) > 40:
        raise ApiError(400, "Too many groups.")
    groups, seen, total = [], set(), 0
    for g in board["groups"]:
        if not isinstance(g, dict) or not isinstance(g.get("tiles", []), list):
            raise ApiError(400, "Invalid group.")
        tiles = []
        for t in g.get("tiles", []):
            if not isinstance(t, dict):
                raise ApiError(400, "Invalid app.")
            tid = clean_id(t.get("id"))
            while tid in seen:
                tid = secrets.token_urlsafe(8)
            seen.add(tid)
            name = text(t.get("name"), 60, "app name")
            if not name:
                raise ApiError(400, "Every app needs a name.")
            tiles.append({"id": tid, "name": name,
                          "url": clean_url(t.get("url"), LINK_SCHEMES, "link"),
                          "desc": text(t.get("desc"), 140, "description"),
                          "check": clean_url(t.get("check"), CHECK_SCHEMES, "status check address"),
                          "icon": clean_icon(t.get("icon"))})
        total += len(tiles)
        gid = clean_id(g.get("id"))
        while gid in seen:
            gid = secrets.token_urlsafe(8)
        seen.add(gid)
        groups.append({"id": gid, "name": text(g.get("name"), 60, "group name") or "Untitled", "tiles": tiles})
    if total > 300:
        raise ApiError(400, "Too many apps.")
    return {"groups": groups}


def clean_vault(v):
    """The vault arrives already encrypted; only its envelope can be checked."""
    try:
        kdf, data = v["kdf"], v["data"]
        out = {"v": 1,
               "kdf": {"name": "PBKDF2", "hash": "SHA-256", "iterations": int(kdf["iterations"]), "salt": kdf["salt"]},
               "iv": v["iv"], "data": data}
        ok = (kdf["name"] == "PBKDF2" and kdf["hash"] == "SHA-256" and 100_000 <= out["kdf"]["iterations"] <= 10_000_000
              and all(isinstance(x, str) and B64_RE.match(x) for x in (kdf["salt"], v["iv"], data))
              and len(base64.b64decode(kdf["salt"])) >= 16 and len(base64.b64decode(v["iv"])) == 12
              and 16 <= len(data) <= 3_000_000)
    except (KeyError, TypeError, ValueError):
        ok = False
    if not ok:
        raise ApiError(400, "Invalid vault data.")
    return out


def clean_prefs(p):
    if not isinstance(p, dict):
        raise ApiError(400, "Invalid settings.")
    lock = p.get("autoLockMin", 10)
    return {"accent": p.get("accent") if p.get("accent") in ACCENTS else "blue",
            "autoLockMin": lock if isinstance(lock, int) and 1 <= lock <= 240 else 10,
            "newTab": bool(p.get("newTab", True)),
            "title": text(p.get("title"), 40, "title") or "Homebase"}


def clean_notes(n):
    if not isinstance(n, dict) or not isinstance(n.get("text", ""), str) or len(n.get("text", "")) > 300_000:
        raise ApiError(400, "Invalid notes.")
    return {"text": n.get("text", "")}


DOCS = {"board": clean_board, "vault": clean_vault, "prefs": clean_prefs, "notes": clean_notes}
DEFAULTS = {"prefs": lambda: clean_prefs({}), "notes": lambda: {"text": ""}}


# ── live status of each app ─────────────────────────────────────────────────
STATUS, STATUS_LOCK = {}, threading.Lock()
_INSECURE_TLS = ssl.create_default_context()
_INSECURE_TLS.check_hostname = False          # internal services often use self-signed certificates
_INSECURE_TLS.verify_mode = ssl.CERT_NONE


def probe(url):
    started, code, up = time.monotonic(), None, False
    try:
        u = urlsplit(url)
        if u.scheme == "tcp":
            socket.create_connection((u.hostname, u.port), timeout=4).close()
            up = True
        else:
            if u.scheme == "https":
                conn = http.client.HTTPSConnection(u.hostname, u.port, timeout=4, context=_INSECURE_TLS)
            else:
                conn = http.client.HTTPConnection(u.hostname, u.port, timeout=4)
            try:
                conn.request("GET", (u.path or "/") + ("?" + u.query if u.query else ""),
                             headers={"User-Agent": "homebase-status"})
                code = conn.getresponse().status
            finally:
                conn.close()
            up = code < 500                    # a login page or redirect still means "running"
    except Exception:
        pass
    return {"up": up, "ms": round((time.monotonic() - started) * 1000), "code": code, "ts": time.time()}


def probe_all():
    with closing(db()) as c:
        board = doc_get(c, "board")[1] or {"groups": []}
    targets = {t["id"]: t["check"] for g in board["groups"] for t in g["tiles"] if t.get("check")}
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = dict(zip(targets, pool.map(probe, targets.values())))
    with STATUS_LOCK:
        STATUS.clear()
        STATUS.update(results)


PROBE_NOW = threading.Event()


def probe_loop():
    while True:
        try:
            probe_all()
        except Exception:
            traceback.print_exc()
        PROBE_NOW.wait(timeout=20)
        PROBE_NOW.clear()


# ── system statistics ───────────────────────────────────────────────────────
HISTORY = deque(maxlen=90)                      # about three minutes at one sample every 2s
LIVE = {"cpu": 0.0, "cores": [], "rx": 0.0, "tx": 0.0}
REAL_FS = {"ext4", "ext3", "ext2", "btrfs", "xfs", "f2fs", "exfat", "vfat", "ntfs3", "ntfs", "fuseblk", "zfs"}
PHYSICAL_NIC = re.compile(r"^(eth|en|wl)")


def read_first(path, default=""):
    try:
        return Path(path).read_text().strip("\x00\n ")
    except OSError:
        return default


def cpu_times():
    out = {}
    for line in read_first("/proc/stat").splitlines():
        if line.startswith("cpu"):
            name, *nums = line.split()
            nums = [int(n) for n in nums]
            out[name] = (sum(nums[:8]), nums[3] + nums[4])      # total, idle + iowait
    return out


def net_bytes():
    rx = tx = 0
    for line in read_first("/proc/net/dev").splitlines()[2:]:
        name, _, rest = line.partition(":")
        if PHYSICAL_NIC.match(name.strip()):
            cols = rest.split()
            rx, tx = rx + int(cols[0]), tx + int(cols[8])
    return rx, tx


def memory():
    info = {}
    for line in read_first("/proc/meminfo").splitlines():
        key, _, rest = line.partition(":")
        info[key] = int(rest.split()[0]) * 1024
    total, avail = info.get("MemTotal", 0), info.get("MemAvailable", 0)
    return {"total": total, "used": total - avail,
            "swapTotal": info.get("SwapTotal", 0), "swapUsed": info.get("SwapTotal", 0) - info.get("SwapFree", 0)}


def temperature():
    raw = read_first("/sys/class/thermal/thermal_zone0/temp")
    return round(int(raw) / 1000, 1) if raw.lstrip("-").isdigit() else None


def sample_loop():
    prev_cpu, prev_net, prev_t = cpu_times(), net_bytes(), time.monotonic()
    while True:
        time.sleep(2)
        try:
            now_cpu, now_net, now_t = cpu_times(), net_bytes(), time.monotonic()
            pct = {}
            for name, (total, idle) in now_cpu.items():
                dt, di = total - prev_cpu.get(name, (0, 0))[0], idle - prev_cpu.get(name, (0, 0))[1]
                pct[name] = round(100 * (1 - di / dt), 1) if dt > 0 else 0.0
            span = max(now_t - prev_t, 0.001)
            LIVE.update(cpu=pct.get("cpu", 0.0),
                        cores=[pct[k] for k in sorted((k for k in pct if k != "cpu"), key=lambda k: int(k[3:]))],
                        rx=round((now_net[0] - prev_net[0]) / span), tx=round((now_net[1] - prev_net[1]) / span))
            mem = memory()
            HISTORY.append([round(time.time()), LIVE["cpu"],
                            round(100 * mem["used"] / mem["total"], 1) if mem["total"] else 0, temperature()])
            prev_cpu, prev_net, prev_t = now_cpu, now_net, now_t
        except Exception:
            traceback.print_exc()


def disks():
    out, seen = [], set()
    for line in read_first("/proc/mounts").splitlines():
        dev, mount, fstype = line.split()[:3]
        mount = mount.replace("\\040", " ")
        if fstype not in REAL_FS or dev in seen or mount.startswith(("/boot", "/var/lib/docker", "/snap")):
            continue
        try:
            st = os.statvfs(mount)
        except OSError:
            continue
        seen.add(dev)
        total = st.f_blocks * st.f_frsize
        if total:
            out.append({"mount": mount, "device": dev, "fs": fstype, "total": total,
                        "used": total - st.f_bfree * st.f_frsize, "free": st.f_bavail * st.f_frsize})
    return out


_CACHE = {}


def cached(key, seconds, fn):
    hit = _CACHE.get(key)
    if hit and time.monotonic() - hit[0] < seconds:
        return hit[1]
    value = fn()
    _CACHE[key] = (time.monotonic(), value)
    return value


def run(cmd):
    try:
        return subprocess.run(cmd, capture_output=True, text=True, timeout=4).stdout
    except (OSError, subprocess.SubprocessError):
        return ""


def addresses():
    try:
        links = json.loads(run(["ip", "-j", "addr"]) or "[]")
    except ValueError:
        links = []
    out = []
    for link in links:
        name = link.get("ifname", "")
        if name == "lo" or name.startswith(("docker", "br-", "veth")):
            continue
        ips = [a["local"] for a in link.get("addr_info", []) if a.get("family") == "inet"]
        if ips:
            out.append({"name": name, "ips": ips, "up": "UP" in link.get("flags", [])})
    return out


def power():
    """Raspberry Pi power health: the supply's negotiated current and under-voltage flags."""
    out = {"supplyMa": None, "undervoltNow": None, "undervoltSeen": None, "throttledNow": None, "throttledSeen": None}
    try:
        out["supplyMa"] = int.from_bytes(Path("/proc/device-tree/chosen/power/max_current").read_bytes()[:4], "big")
    except OSError:
        pass
    match = re.search(r"0x([0-9a-fA-F]+)", run(["vcgencmd", "get_throttled"]))
    if match:
        bits = int(match.group(1), 16)
        out.update(undervoltNow=bool(bits & 1), throttledNow=bool(bits & 0b110),
                   undervoltSeen=bool(bits & 1 << 16), throttledSeen=bool(bits & 0b110 << 16))
    return out


def host_info():
    os_name = ""
    for line in read_first("/etc/os-release").splitlines():
        if line.startswith("PRETTY_NAME="):
            os_name = line.split("=", 1)[1].strip('"')
    return {"hostname": socket.gethostname(), "os": os_name, "kernel": os.uname().release,
            "model": read_first("/proc/device-tree/model") or os.uname().machine, "version": VERSION}


def system_snapshot(full):
    snap = {"cpu": LIVE["cpu"], "cores": LIVE["cores"], "load": [round(x, 2) for x in os.getloadavg()],
            "mem": memory(), "temp": temperature(), "uptime": float(read_first("/proc/uptime", "0").split()[0]),
            "net": {"rx": LIVE["rx"], "tx": LIVE["tx"]}, "disks": cached("disks", 10, disks),
            "power": cached("power", 10, power), "time": time.time()}
    if full:
        snap.update(history=list(HISTORY), addresses=cached("addr", 30, addresses), host=cached("host", 3600, host_info))
    return snap


def builtin_icons():
    return sorted(p.stem for p in (STATIC / "icons").glob("*.svg"))


# ── HTTP ────────────────────────────────────────────────────────────────────
TYPES = {".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
         ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png",
         ".ico": "image/x-icon", ".json": "application/json", ".webmanifest": "application/manifest+json"}
CSP = ("default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; "
       "manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'")


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "Homebase"
    sys_version = ""
    timeout = 30

    def log_message(self, *args):          # quiet: only problems and sign-in events are logged
        pass

    # helpers
    def client_ip(self):
        forwarded = self.headers.get("X-Forwarded-For", "")
        return (forwarded.split(",")[0].strip() or self.client_address[0])[:64]

    def reply(self, status, body=b"", ctype="application/json", extra=()):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Permissions-Policy", "camera=(), microphone=(), geolocation=()")
        # Deliberately switched off (max-age=0 also erases it from browsers that saw the old header).
        # This rule covers a whole host name on every port, so it forced the plain-http apps
        # on this machine (Sonarr, Prowlarr, ...) to https, which they do not speak.
        self.send_header("Strict-Transport-Security", "max-age=0")
        for key, value in extra:
            self.send_header(key, value)
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def json(self, status, payload, extra=()):
        self.reply(status, json.dumps(payload, separators=(",", ":")).encode(), extra=(("Cache-Control", "no-store"), *extra))

    def read_body(self):
        """Always take the request body off the connection, even for routes that ignore it;
        otherwise the leftover bytes would be read as the start of the next request."""
        self.raw = b""
        if self.headers.get("Transfer-Encoding"):
            self.close_connection = True
            raise ApiError(400, "Invalid request.")
        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length < 0:
            self.close_connection = True
            raise ApiError(400, "Invalid request.")
        if length > MAX_BODY:
            self.close_connection = True
            raise ApiError(413, "That is too large to save.")
        if length:
            self.raw = self.rfile.read(length)

    def body(self):
        try:
            data = json.loads(self.raw or b"{}")
        except ValueError:
            raise ApiError(400, "Invalid request.")
        if not isinstance(data, dict):
            raise ApiError(400, "Invalid request.")
        return data

    def cookie_token(self):
        for part in self.headers.get("Cookie", "").split(";"):
            name, _, value = part.strip().partition("=")
            if name == COOKIE:
                return value
        return None

    def session(self, c):
        token = self.cookie_token()
        if not token:
            return None
        now = time.time()
        row = c.execute("SELECT s.*, u.username FROM sessions s JOIN users u ON u.id=s.user_id WHERE token_hash=?",
                        (token_hash(token),)).fetchone()
        if not row or row["expires_at"] < now or now - row["last_seen"] > IDLE_HOURS * 3600:
            return None
        if now - row["last_seen"] > 60:
            c.execute("UPDATE sessions SET last_seen=? WHERE token_hash=?", (now, row["token_hash"]))
        return row

    def start_session(self, c, user_id, remember):
        token = secrets.token_urlsafe(32)
        now = time.time()
        life = REMEMBER_DAYS * 86400 if remember else SESSION_HOURS * 3600
        c.execute("DELETE FROM sessions WHERE expires_at < ?", (now,))
        c.execute("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)",
                  (token_hash(token), user_id, now, now, now + life, int(remember), self.client_ip(),
                   self.headers.get("User-Agent", "")[:200]))
        cookie = f"{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=Strict"
        return ("Set-Cookie", cookie + (f"; Max-Age={life}" if remember else ""))

    def check_origin(self):
        """Changes must come from our own page: custom header plus a matching Origin."""
        if self.headers.get("X-Homebase") != "1":
            raise ApiError(403, "Request blocked.")
        origin = self.headers.get("Origin")
        if origin is None:
            return
        if ORIGINS:
            ok = origin.rstrip("/") in ORIGINS
        else:
            hosts = {self.headers.get("Host"), self.headers.get("X-Forwarded-Host")}
            ok = urlsplit(origin).netloc in hosts
        if not ok:
            raise ApiError(403, "Request blocked (unexpected origin).")

    # routing
    def do_GET(self):
        self.handle_request()

    do_HEAD = do_POST = do_PUT = do_DELETE = do_GET

    def handle_request(self):
        try:
            self.read_body()
            path = urlsplit(self.path).path
            if path.startswith("/api/"):
                if self.command not in ("GET", "HEAD"):
                    self.check_origin()
                with closing(db()) as c:
                    self.api(c, path[5:])
            elif self.command in ("GET", "HEAD"):
                self.static(path)
            else:
                raise ApiError(405, "Not allowed.")
        except ApiError as e:
            self.json(e.status, {"error": e.message})
        except (BrokenPipeError, ConnectionResetError, TimeoutError):
            self.close_connection = True
        except Exception:
            traceback.print_exc()
            try:
                self.json(500, {"error": "Something went wrong on the server."})
            except OSError:
                pass

    def static(self, path):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (STATIC / rel).resolve()
        if STATIC not in target.parents or target.suffix not in TYPES or not target.is_file():
            return self.reply(404, b"Not found", "text/plain; charset=utf-8")
        st = target.stat()
        etag = f'"{st.st_mtime_ns:x}-{st.st_size:x}"'
        cache = (("ETag", etag), ("Cache-Control", "no-cache"))
        if self.headers.get("If-None-Match") == etag:
            return self.reply(304, b"", TYPES[target.suffix], cache)
        self.reply(200, target.read_bytes(), TYPES[target.suffix], cache)

    def api(self, c, route):
        method, ip = self.command, self.client_ip()
        has_user = c.execute("SELECT COUNT(*) FROM users").fetchone()[0] > 0

        # public endpoints
        if route == "session" and method == "GET":
            s = self.session(c)
            return self.json(200, {"authenticated": bool(s), "user": s["username"] if s else None,
                                   "setup": not has_user, "version": VERSION})
        if route == "setup" and method == "POST":
            if has_user:
                raise ApiError(403, "An account already exists.")
            throttle_check(c, "setup")
            data = self.body()
            token = setup_token()
            if not token or not hmac.compare_digest(str(data.get("token", "")).strip(), token):
                throttle_fail(c, "setup")
                raise ApiError(403, "That setup code is not correct.")
            username = text(data.get("username"), 40, "username")
            if not re.match(r"^[A-Za-z0-9._-]{2,40}$", username):
                raise ApiError(400, "Use 2-40 letters, digits, dots, dashes or underscores for the username.")
            check_password_rules(data.get("password"))
            uid = set_password(c, username, data["password"])
            (DATA / "setup-token").unlink(missing_ok=True)
            c.execute("DELETE FROM throttle")
            audit(c, "account created", ip, username)
            return self.json(200, {"ok": True}, extra=(self.start_session(c, uid, False),))
        if route == "login" and method == "POST":
            throttle_check(c, "ip:" + ip)
            throttle_check(c, "all")
            data = self.body()
            username, password = text(data.get("username"), 80, "username"), data.get("password")
            if not isinstance(password, str) or not password or len(password) > 256:
                raise ApiError(400, "Enter your username and password.")
            user = verify_login(c, username, password)
            if not user:
                throttle_fail(c, "ip:" + ip)
                row = c.execute("SELECT fails FROM throttle WHERE key='all'").fetchone()
                fails = (row["fails"] if row else 0) + 1        # global brake against spread-out guessing
                c.execute("INSERT OR REPLACE INTO throttle VALUES('all',?,?)",
                          (fails, time.time() + 300 if fails % 25 == 0 else 0))
                audit(c, "sign-in failed", ip, username)
                print(f"sign-in failed from {ip}", flush=True)
                raise ApiError(401, "Wrong username or password.")
            c.execute("DELETE FROM throttle WHERE key IN (?, 'all')", ("ip:" + ip,))
            audit(c, "signed in", ip, self.headers.get("Tailscale-User-Login", ""))
            return self.json(200, {"ok": True, "user": user["username"]},
                             extra=(self.start_session(c, user["id"], bool(data.get("remember"))),))

        # everything below needs a signed-in session
        s = self.session(c)
        if not s:
            raise ApiError(401, "Please sign in.")

        if route == "logout" and method == "POST":
            c.execute("DELETE FROM sessions WHERE token_hash=?", (s["token_hash"],))
            return self.json(200, {"ok": True}, extra=(("Set-Cookie", f"{COOKIE}=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0"),))
        if route == "state" and method == "GET":
            out = {}
            for key in ("board", "prefs", "notes"):
                version, value = doc_get(c, key)
                out[key] = {"version": version, "value": value if value is not None else DEFAULTS[key]()}
            version, _ = doc_get(c, "vault")
            out.update(vaultExists=version > 0, icons=builtin_icons(), user=s["username"])
            return self.json(200, out)
        if route.startswith("doc/") and route[4:] in DOCS:
            key = route[4:]
            if method == "GET":
                version, value = doc_get(c, key)
                if value is None and key in DEFAULTS:
                    value = DEFAULTS[key]()
                return self.json(200, {"version": version, "value": value})
            if method == "PUT":
                data = self.body()
                expect = data.get("version")
                if not isinstance(expect, int):
                    raise ApiError(400, "Missing version.")
                version = doc_put(c, key, DOCS[key](data.get("value")), expect)
                if key == "board":
                    PROBE_NOW.set()
                return self.json(200, {"version": version})
        if route == "status" and method == "GET":
            with STATUS_LOCK:
                return self.json(200, dict(STATUS))
        if route == "status/refresh" and method == "POST":
            probe_all()
            with STATUS_LOCK:
                return self.json(200, dict(STATUS))
        if route == "system" and method == "GET":
            return self.json(200, system_snapshot("full=1" in urlsplit(self.path).query))
        if route == "audit" and method == "GET":
            rows = c.execute("SELECT ts,event,ip,detail FROM audit ORDER BY id DESC LIMIT 40").fetchall()
            return self.json(200, [dict(r) for r in rows])
        if route == "sessions" and method == "GET":
            rows = c.execute("SELECT token_hash,created_at,last_seen,expires_at,ip,ua FROM sessions "
                             "WHERE user_id=? AND expires_at>? ORDER BY last_seen DESC", (s["user_id"], time.time())).fetchall()
            return self.json(200, [{"current": r["token_hash"] == s["token_hash"], "created": r["created_at"],
                                    "lastSeen": r["last_seen"], "ip": r["ip"], "ua": r["ua"]} for r in rows])
        if route == "sessions/revoke-others" and method == "POST":
            c.execute("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", (s["user_id"], s["token_hash"]))
            audit(c, "other sessions signed out", ip)
            return self.json(200, {"ok": True})
        if route == "password" and method == "POST":
            throttle_check(c, "pw:" + ip)
            data = self.body()
            if not isinstance(data.get("current"), str) or not verify_login(c, s["username"], data["current"]):
                throttle_fail(c, "pw:" + ip)
                raise ApiError(403, "Your current password is not correct.")
            check_password_rules(data.get("new"))
            set_password(c, s["username"], data["new"])
            c.execute("DELETE FROM sessions WHERE user_id=? AND token_hash<>?", (s["user_id"], s["token_hash"]))
            audit(c, "password changed", ip)
            return self.json(200, {"ok": True})
        if route == "export" and method == "GET":
            dump = {"app": "homebase", "version": VERSION, "exported": time.time()}
            for key in ("board", "prefs", "notes", "vault"):
                dump[key] = doc_get(c, key)[1]
            name = time.strftime("homebase-backup-%Y%m%d.json")
            return self.json(200, dump, extra=(("Content-Disposition", f'attachment; filename="{name}"'),))
        raise ApiError(404, "Not found.")


# ── entry points ────────────────────────────────────────────────────────────
def cli_set_password():
    init_storage()
    with closing(db()) as c:
        row = c.execute("SELECT username FROM users ORDER BY id LIMIT 1").fetchone()
        username = row["username"] if row else input("Choose a username: ").strip()
        first, second = getpass.getpass(f"New password for {username}: "), getpass.getpass("Again: ")
        if first != second:
            sys.exit("The passwords do not match. Nothing changed.")
        try:
            check_password_rules(first)
        except ApiError as e:
            sys.exit(e.message)
        uid = set_password(c, username, first)
        c.execute("DELETE FROM sessions WHERE user_id=?", (uid,))
        c.execute("DELETE FROM throttle")
        audit(c, "password reset from the command line")
    (DATA / "setup-token").unlink(missing_ok=True)
    print(f"Password set for {username}. All devices have been signed out.")


def main():
    command = sys.argv[1] if len(sys.argv) > 1 else "serve"
    if command == "set-password":
        return cli_set_password()
    init_storage()
    if command == "setup-token":
        return print(setup_token() or "An account already exists; no setup code is needed.")
    if command != "serve":
        sys.exit(__doc__)
    threading.Thread(target=sample_loop, daemon=True).start()
    threading.Thread(target=probe_loop, daemon=True).start()
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    server.daemon_threads = True
    print(f"Homebase {VERSION} listening on http://{HOST}:{PORT}", flush=True)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass


if __name__ == "__main__":
    main()

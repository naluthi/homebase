# Homebase

`Python`  `SQLite`  `JavaScript`  `Tailscale`

[![Homebase launcher showing ten app tiles and system health](docs/preview.webp)](docs/preview.webp)

The status dots show which services responded. The top row summarizes CPU, memory, temperature and disk usage. This example uses simulated services and readings.

A private, self-hosted dashboard: app launcher (one centred grid) with live status, an encrypted vault for
SSH details and credentials, a notes scratchpad, and live health of the machine it runs on.

- **No dependencies.** The server is one Python file using only the standard library; the
  interface is plain HTML, CSS and JavaScript modules with no build step.
- **Private by design.** The server listens on `127.0.0.1` only. `tailscale serve` puts HTTPS
  in front of it and limits access to your own tailnet.

## Layout

| Path | What it is |
|---|---|
| `server/app.py` | The whole server: accounts, sessions, storage, status checks, system statistics |
| `server/default_board.json` | The starter set of apps (used once, on first start) |
| `static/` | The interface. `js/main.js` is the entry point; one file per screen |
| `static/icons/` | Bundled app icons |
| `deploy/` | `install.sh`, the systemd unit, and the `homebase` helper command |
| `tests/` | `test_server.py` (API tests) and `ui_check.py` (drives the real interface in headless Chromium) |

Data lives outside the repository in `/var/lib/homebase/homebase.db` (SQLite). Machine-specific
settings live in `/etc/homebase.env`.

## Everyday commands

```sh
sudo homebase status         # is it running, and at which address
sudo homebase logs           # recent log lines
sudo homebase restart        # after changing anything in server/
sudo homebase set-password   # forgot the sign-in password
sudo homebase test           # run the API tests
python3 tests/ui_check.py    # run the interface tests (needs chromium-headless-shell)
```

Changes to files in `static/` take effect on the next page reload; no restart needed.
To install on a fresh machine: clone to `/opt/homebase` and run `sudo deploy/install.sh`.

## Security model

- **Sign-in:** one account. Passwords are hashed with scrypt. Five wrong attempts from an
  address start an increasing lockout. Sessions are random tokens stored hashed, sent in a
  `Secure; HttpOnly; SameSite=Strict` cookie.
- **Changes** must carry a custom header and come from the configured origin, which blocks
  cross-site requests. A strict Content-Security-Policy allows scripts from this site only.
- **Vault:** encrypted in the browser with AES-256-GCM. The key is derived from the vault
  passphrase with PBKDF2-SHA-256 (600,000 rounds). The server stores and returns only the
  encrypted envelope; it never receives the passphrase or the contents. A forgotten passphrase
  cannot be recovered. The previous envelope is kept as `vault_prev` in the database.
- **Service:** runs as its own unprivileged user under systemd with a read-only filesystem
  apart from its data folder.
- **Notes and the app list** are not encrypted; they are protected by the sign-in only.

## Backups

Settings → Backup downloads one JSON file with the apps, settings, notes and the encrypted
vault. Keep a copy somewhere other than the Pi.

## Credits

App icons are from [dashboard-icons](https://github.com/homarr-labs/dashboard-icons)
(Apache-2.0). Logos belong to their respective owners.

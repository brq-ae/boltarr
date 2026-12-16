# Boltarr Status Page

A small public status page for [Boltarr](../). Boltarr sends it **only the items you
ticked as public**: their public name, up/down, uptime and history bars. It also sends
your look, notices, "We're on it" notes and planned maintenance. Visitors get a clean,
read-only page that works on phones and follows their light/dark setting.
**No IPs, ports or internal details ever leave Boltarr.**

The page is **display-only**: it has no admin panel and no login, so there's nothing on
it to break into. You manage everything in **Boltarr → Settings → Status page**.

Run it **on a separate host from Boltarr**, such as a small VM, LXC or Raspberry Pi
(images for amd64 and arm64). Boltarr stays internal; only this app faces the internet.

```
Boltarr (internal)  --home network: POST /push (token)-->  status page  --HTTPS-->  visitors
```

## Deploy (Docker)

The compose file pulls a prebuilt image (`brqae/boltarr-statuspage:latest`), so there's
no build step.

```bash
# from this folder
cp .env.example .env
# edit .env and set STATUS_TOKEN (see "Token" below)
docker compose up -d
```

> Prefer to build from source? Comment the `image:` line in `docker-compose.yml`,
> uncomment `build: .`, then run `docker compose up -d --build`.

The app listens on port **12102**. If that port is taken, change the host port in
`docker-compose.yml`.

### Runs as a normal user

The container starts as root only long enough to hand the `data` folder to a normal user.
It then runs as that user: user/group **1000** by default. On **Unraid**, use `99`/`100`
by setting `PUID` and `PGID` in `.env`. Some network shares won't let the folder be handed
over; then the container logs a warning and runs as root.

### Token

`STATUS_TOKEN` is a shared secret. Put the same value in this app's `.env` **and** in
Boltarr (Settings → Status page → Token). To make one, either:

- in Boltarr, press **Generate** in Settings → Status page, then copy the value into `.env`;
- or run `openssl rand -hex 32`.

## Connect Boltarr to it

In Boltarr → **Settings → Status page**:

- **Enabled:** on
- **Status app URL:** `http://<this-host-LAN-IP>:12102`
- **Token:** the same `STATUS_TOKEN` you set in `.env`

Press **Push now**, then open `http://<this-host>:12102/`.

Choose what visitors see with the 🌐 public tick on each service or device in Boltarr.
On the same Settings tab, set the look, notices and history bars.
Boltarr pushes whenever something changes, and once a minute anyway.

**Private things are never sent**, so they can't leak. To check your own private
equipment from outside, use Boltarr itself over a VPN (WireGuard, Tailscale), not
this page.

## What visitors see

- **The answer first:** "Everything is working", "Plex is down" or "Planned maintenance
  in progress".
- **Happening now:** what's down or in maintenance, with your note if you left one.
- **Your notices.**
- **Services, Devices and Network**, each item with its state word, uptime and history
  bars. Tap an item to see its recent outages.
- **Upcoming maintenance** and **past incidents.**

The page never shows green when it doesn't know. If Boltarr stops sending updates
(the minutes under Settings → Status page → Show "Status unknown" after), everything turns grey with
"Status unknown".

Every state has its own shape as well as its own colour, so the page reads without
colour too:

| Shape | State |
|-------|-------|
| ● | working |
| ▲ | down |
| ◐ | part of the time |
| rounded square | maintenance |
| ○ | unknown |
| ‖ | paused |

The fonts (Inter, Cairo) ship inside the image (SIL Open Font License, see
`static/fonts/LICENSE.md`), so nothing loads from outside.

## Expose it publicly (reverse proxy)

Point a subdomain (e.g. `status.example.com`) at this host's `IP:12102` through your
reverse proxy, with HTTPS.

> **Updates are home-network only.** A reverse proxy forwards *all* paths, so
> `status.example.com/push` would reach the app from the internet. The app refuses an
> update that arrives through a proxy (it carries headers such as `X-Forwarded-For`),
> or from a public address, even with the right token.
> Boltarr sends straight to `IP:12102` over your home network, so it keeps working.
>
> For a second layer, block it at the proxy too. In Nginx / Nginx Proxy Manager
> (Advanced tab):
>
> ```nginx
> location /push { deny all; }
> ```

**Built in:**

- No login and no admin panel. Private items are never sent here.
- Updates need the token **and** a home-network address. They're checked before
  they're stored; a broken update is refused and the last good one stays.
- Every update is saved in one step, so a crash or power cut can't leave half a page.
- Logo and tab icon are sent only when they change. SVGs with code are refused.
- Strict security headers on every response: a locked-down `Content-Security-Policy`
  (no inline code, no framing), `X-Content-Type-Options`, `X-Frame-Options: DENY`,
  `Referrer-Policy: no-referrer` and `Permissions-Policy`. API docs are off.
- Optional `STATUS_ALLOWED_HOSTS`: the page answers only to the names you list.

See `.env.example` for every setting.

## Endpoints

| Method | Path                  | Access                | Purpose |
|--------|-----------------------|-----------------------|---------|
| GET    | `/`                   | public                | The status page |
| GET    | `/data`               | public                | What the page shows, built on the server (gzip + ETag) |
| GET    | `/brand/logo`, `/brand/favicon` | public      | Your logo and tab icon |
| GET    | `/healthz`            | public                | `ok` while Boltarr's updates are fresh; `503` before the first one or once they stop. Point an outside monitor here. |
| GET    | `/version`            | public                | `{"format": 2}`. The Docker health check uses it. |
| POST   | `/push`               | token, home network   | Boltarr sends an update |
| POST/DELETE | `/push/asset/{logo,favicon}` | token, home network | Boltarr sends or removes an image |

## Upgrading from an older status page

Older versions had their own admin panel (login, branding, visibility, announcements,
calendar). That's all managed from Boltarr now:

- `STATUS_ADMIN_PASSWORD`, `STATUS_SESSION_SECRET`, `STATUS_COOKIE_SECURE` and
  `TRUST_PROXY` are no longer used. You can delete them from `.env`.
- Your last update carries over. The old settings stay in the database, unused, so
  going back to an older image still works.
- While an **older Boltarr** is still sending, the page keeps your old branding and
  shows only the sections your old visibility made public. A small line asks you to
  update Boltarr.
- A **newer Boltarr** sending to an **older status page** puts "Your status page is an
  older version — update its image" on Boltarr's Problems page.

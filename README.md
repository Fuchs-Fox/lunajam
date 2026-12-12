![LunaJam](./assets/banner.svg)

Shared Jam listening rooms and Discord `Listen Together` inside TIDAL Desktop via [TidaLuna](https://github.com/Inrixia/TidaLuna). Audio streams and TIDAL credentials remain on each listener's machine. Only room state, track IDs, queue actions, and clock-compensated playback positions cross the relay.

## Install

1. Open **TIDAL Settings -> Plugins -> Plugin Store**.
2. Add the store URL:

```text
https://github.com/Fuchs-Fox/lunajam/releases/download/latest/store.json
```

3. Click **Install** on **LunaJam**.

To skip the first two steps, open the store link on the machine running TIDAL. TIDAL asks before adding a store:

```text
tidaLuna://settings/store?installfromurl=https://github.com/Fuchs-Fox/lunajam/releases/download/latest/store.json
```

If the link does nothing, the system has no handler for it: the Flatpak build of TIDAL registers only `tidal://`. Add the store URL by hand as in step 2.

## Capabilities

- **Play queue integration**: A Jam button sits in the footer player bar beside Lyrics and Queue. Active sessions mount directly below TIDAL's Play Queue header with stacked participant avatars, an invite QR/code drawer, and per-track contributor badges on every queue row. Track and playlist context menus also expose `Start a Jam` and `Add to Jam`.
- **Participant controls and permissions**: The host controls room-wide `Let others add tracks` and `Let others change what's playing` switches. Clicking any listener avatar or track contributor badge opens a floating menu with `View profile` (navigates to `/@handle` or `/artist/:id` inside TIDAL when the listener has a public TIDAL profile), a per-listener `Can add tracks` switch, and `Ban from Jam` (removes the listener and blocks reentry until the host ends and recreates the room).
- **Audio modes and drift sync**: Guests switch between `This device` (local TIDAL playback kept in step through clock-offset measurement, small playback-rate nudges and seeks) and `Host speaker` (local player pauses while playback controls forward directly to the host).
- **Discord Rich Presence and Listen Together**: Broadcasts `Listening to TIDAL` activity with track artwork, album tooltip, live progress bar, and a `Listen Together` button. Clicking a solo listener's `Listen Together` link promotes their active queue into a live Jam room automatically.
- **Browser client**: The relay serves a web client at its own address. Anyone with a Jam code can join from a browser, and a Jam can be started there. Tracks can be added by pasting a Spotify, YouTube Music, SoundCloud, Deezer or TIDAL link, an ISRC, or a search term; the relay resolves it to every platform it can find and plays a preview in the browser. `Send to Desktop` hands a Jam over to TIDAL Desktop.

## Discord RPC on Linux and Flatpak

LunaJam connects directly to Discord over native IPC (`\\.\pipe\discord-ipc-*` on Windows, Unix domain sockets on Linux) before falling back to local `arRPC` WebSockets (`127.0.0.1:6463..6472`). On Linux, LunaJam probes `$XDG_RUNTIME_DIR/lunajam-ipc-0..9` first before standard `discord-ipc-*` and `.flatpak` locations.

- **Unboxed or native `tidal-hifi`**: Connects out of the box to native Discord, Flatpak Discord (`app/com.discordapp.Discord`), Vesktop (`.flatpak/dev.vencord.Vesktop/xdg-run` or `app/dev.vencord.Vesktop`), Equibop (`.flatpak/org.equicord.equibop/xdg-run` or `app/org.equicord.equibop`), and Snap Discord (`snap.discord`).
- **Flatpak `tidal-hifi` (`com.mastermindzh.tidal-hifi`) + Flatpak Equibop or Vesktop**: `com.mastermindzh.tidal-hifi` only mounts `xdg-run/app/com.discordapp.Discord` by default and pre-creates `discord-ipc-0..9` symlinks inside its own persistent `.flatpak` runtime directory. Do not expose `--filesystem=xdg-run/discord-ipc-0` to `tidal-hifi`, or Bubblewrap (`bwrap`) fails at startup when overwriting the cached `discord-ipc-0` symlink. Note also that `arRPC-Bun v1.3.4` inside current Equibop builds crashes on incoming WebSocket RPC upgrades on port `6463`, so Unix IPC via a dedicated `lunajam-ipc-0` symlink is required:

1. If `xdg-run/discord-ipc-0` was previously overridden, reset it first so `tidal-hifi` launches cleanly:

```sh
flatpak override --user --reset com.mastermindzh.tidal-hifi
rm -f "/run/user/$(id -u)/discord-ipc-0" ~/.config/user-tmpfiles.d/discord-rpc.conf
```

2. Symlink Equibop's (or Vesktop's) Flatpak IPC socket to `$XDG_RUNTIME_DIR/lunajam-ipc-0` and grant `tidal-hifi` access:

```sh
mkdir -p ~/.config/user-tmpfiles.d
echo 'L %t/lunajam-ipc-0 - - - - .flatpak/org.equicord.equibop/xdg-run/discord-ipc-0' > ~/.config/user-tmpfiles.d/lunajam-rpc.conf
systemctl --user enable --now systemd-tmpfiles-setup.service
flatpak override --user --filesystem=xdg-run/lunajam-ipc-0 com.mastermindzh.tidal-hifi
```

For `dev.vencord.Vesktop`, replace `org.equicord.equibop` with `dev.vencord.Vesktop`.

3. Restart `tidal-hifi`, verify **Settings -> Custom / Vesktop RPC -> Configure Rich Presence** has `arRPC` enabled in Equibop/Vesktop, and disable any separate standalone `DiscordRPC` plugin in TidaLuna so two plugins do not overwrite each other's presence.

## Settings

Configured inside **TIDAL Settings -> Plugins -> LunaJam**:

| Setting | Description | Default |
| --- | --- | --- |
| Discord Rich Presence | Show TIDAL playback and active Jam rooms on Discord, Vesktop and Equibop | `true` |
| Listen Together button in Discord | Add a `Join` button to your Discord activity | `true` |
| Show paused tracks in Discord | Keep Rich Presence visible while paused | `true` |
| Allow guests to add tracks by default | Guests can add music to the queue when you host | `true` |
| Allow guests to control playback by default | Guests can skip, pause, seek and reorder tracks when you host | `true` |
| Default join audio mode | `This device` plays synced audio on the guest; `Host speaker` only forwards controls | `This device` (`synced`) |
| Audio delay | Per output device correction in milliseconds, `-500` to `+500` | `0 ms` |
| Relay server URL | Origin used for rooms, invite links and the browser client | `https://jam.sn0w13.de` |
| Discord Application ID | Leave empty to use the built-in TIDAL application; enter your own Discord Developer Portal application ID to brand the presence | `1130698654987067493` |

If Discord rejects the configured Application ID, LunaJam shows a warning once. Clear the field to return to the built-in ID.

## Self-Hosting the Relay

The relay is a single Node.js process (`apps/relay`): HTTP and WebSocket on one port, rooms, standby links and bans in memory, resolved tracks in an SQLite file. It also serves the browser client when `JAM_WEB_DIST` points to a built `apps/web/dist`.

Run it with Docker Compose:

```sh
npm install && npm run build
docker compose up -d
curl -fsS http://127.0.0.1:8788/health
```

Or run the built bundle directly with Node.js 22.13 or newer:

```sh
npm run build
node apps/relay/dist/server.mjs
```

Put Caddy or another TLS proxy in front of it (`deploy/Caddyfile` has the block used for `jam.sn0w13.de`) and set `JAM_TRUST_PROXY=true` so client IPs are read from `X-Forwarded-For`.

HTTP endpoints exposed by the relay:

- `GET /health` — JSON health check with room and connection counts.
- `GET /api/rooms/:token` — JSON room or standby summary for invite pages and join preflight.
- `POST /api/tracks/resolve` — `{"query": "<link, ISRC or search term>"}` resolves to a track with its platform ids.
- `GET /join/:token` — Invite page with link previews. It hands the join over to TIDAL Desktop through LunaJam's loopback bridge (`127.0.0.1:24860..24869`) before falling back to `tidaluna://`.
- `GET /ws` — WebSocket endpoint speaking protocol v3.

Configuration environment variables (see `docker-compose.yml` and `apps/relay/src/config.ts`):

| Variable | Description | Default |
| --- | --- | --- |
| `PORT` | Listen port for HTTP and WebSocket | `8788` |
| `HOST` | Bind address | `0.0.0.0` |
| `JAM_PUBLIC_URL` | Canonical public URL used in share and Discord links | `https://jam.sn0w13.de` |
| `JAM_DB_PATH` | SQLite file for resolved tracks | `./data/everything-jam.sqlite` |
| `JAM_WEB_DIST` | Directory with the built browser client; auto-detected when unset | unset |
| `JAM_TRUST_PROXY` | Read client IPs from `X-Forwarded-For` | `true` |
| `JAM_ALLOWED_ORIGINS` | Comma-separated extra browser origins allowed to connect; `*` disables the origin check | empty |
| `JAM_MAX_PARTICIPANTS` | Maximum listeners per room | `64` |
| `JAM_HOST_GRACE_MS` | Grace window before ending a room after the host disconnects | `90000` |
| `JAM_ROOM_TTL_MS` | Lifetime of an idle room or of an abandoned standby link | `7200000` |
| `JAM_MAX_ROOMS` | Maximum concurrent rooms | `2000` |
| `JAM_MAX_CONNECTIONS` | Maximum concurrent WebSocket clients | `2048` |
| `JAM_MAX_CONNS_PER_IP` | Maximum concurrent WebSocket clients per IP | `32` |
| `JAM_IDLE_TIMEOUT_MS` | A connection with neither a room nor a standby is closed after this long | `60000` |
| `JAM_RATE_LIMIT_PER_SEC` | Maximum WebSocket messages per connection per second | `120` |
| `ODESLI_API_KEY` | Optional song.link API key, sent as the `key` query parameter. TIDAL and Apple Music links resolve without it | unset |

Browser origins: the relay accepts WebSocket connections and cross-origin API reads from TIDAL (`tidal.com` and its subdomains), from `JAM_PUBLIC_URL`, from the default hub `https://jam.sn0w13.de` and its predecessor `https://lunajam.sn0w13.de`, from loopback addresses during development, and from everything listed in `JAM_ALLOWED_ORIGINS`. Requests without an `Origin` header, such as scripts, are not restricted. When self-hosting under your own domain, set `JAM_PUBLIC_URL` to that domain or list it in `JAM_ALLOWED_ORIGINS`; otherwise the browser client served by the relay is rejected with `403`.

## Development

Requires Node.js 22.22.2 or newer on the 22 line (24.15 or newer also works): the relay's `node:sqlite` needs 22.13 and the current test tooling needs 22.22.2. The repository is an npm workspace: `packages/protocol` and `packages/sync-engine` are shared by the TIDAL plugin (`adapters/tidaluna`), the relay (`apps/relay`) and the browser client (`apps/web`). See [Architecture](./docs/ARCHITECTURE.md) for the wire protocol, relay behaviour, clock synchronization and TIDAL integration.

```sh
npm install
npm run lint
npm test
npm run typecheck
npm run build
npm run dev
```

`npm run build` builds every package and refreshes `dist/`, the plugin artifact that the GitHub release ships. `npm run dev` serves that folder at `http://127.0.0.1:3000/store.json`, so it can be added as a plugin store in TIDAL to test a local build.

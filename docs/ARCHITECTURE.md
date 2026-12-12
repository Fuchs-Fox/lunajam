# LunaJam Architecture

LunaJam is three programs that share two packages: a TIDAL plugin that runs inside TIDAL Desktop through TidaLuna, a relay server, and a browser client. Audio streams, DRM tokens and TIDAL credentials never leave the listener's machine. Only room state, platform track ids, queue actions and playback positions cross the relay.

```mermaid
flowchart LR
  subgraph TIDAL["TIDAL Desktop + TidaLuna"]
    UI["ui/*.tsx"] --> Session["session/client.ts"]
    Session <--> Queue["tidal/queueSync.ts"]
    Session <--> Playback["tidal/playback.ts"]
    Queue <--> Redux["TIDAL Redux (playQueue, content)"]
    Playback <--> Redux
    Presence["discord/presence.ts"] --> Session
    Native["discord/rpc.native.ts & loopback.native.ts"]
    Presence <--> Native
  end

  Discord["Discord / Vesktop / Equibop IPC"]
  Native <--> Discord

  subgraph Relay["Relay (apps/relay)"]
    Hub["hub.ts (HTTP + WebSocket)"]
    Rooms["rooms.ts"]
    Resolver["resolver.ts"]
    Hub <--> Rooms
    Hub <--> Resolver
  end
  Store[("SQLite track cache")]
  Resolver --> Store
  Rooms --> Store

  Web["Browser client (apps/web)"]
  Session <-->|"WSS, protocol v3"| Hub
  Web <-->|"WSS + HTTP"| Hub
  Page["/join/:token page"] -->|"127.0.0.1:24860..24869"| Native
```

## Repository layout

The repository is an npm workspace.

| Path | Contents |
| --- | --- |
| `packages/protocol` | Wire types, validators and constants shared by all three programs |
| `packages/sync-engine` | `ClockSync`, `DriftController` and output-latency helpers shared by the plugin and the browser client |
| `adapters/tidaluna` | The TIDAL plugin (`plugins/lunajam/src`), its luna build (`build.ts`) and its tests |
| `apps/relay` | The relay server and its tests |
| `apps/web` | The browser client built with Vite and React |
| `dist/` | The built plugin artifact that the GitHub release ships; copied from `adapters/tidaluna/dist` by `npm run build` |

## Wire protocol

Defined in `packages/protocol/src`. Every message is a JSON object with `v: 3` and a `t` discriminator. `decodeClientMsg` and `decodeServerMsg` validate each envelope and drop anything that does not match.

- **Limits**: `MAX_QUEUE_TRACKS` 500, `MAX_BATCH_ADD` 100, `MAX_PARTICIPANTS` 64. The relay accepts at most 262,144 characters per WebSocket message.
- **Identifiers**: Room codes are 8 characters from `23456789ABCDEFGHJKLMNPQRSTUVWXYZ`. Standby links use `s_` followed by 8 to 32 characters.
- **Links**: `joinTarget.ts` parses bare codes, `https://<relay>/join/<code>` URLs and `tidaluna://` / `everythingjam:` deep links. A server address taken from a link is only honoured when it is the default hub, the legacy hub or the relay configured in Settings.
- **URL hygiene**: Cover and preview URLs must be `https:` without credentials and come from the domain allow-lists in `constants.ts`.

Client to server: `clock.ping`, `standby.open`, `standby.update`, `standby.close`, `room.create`, `room.join`, `room.leave`, `room.end`, `room.kick`, `room.kickAll`, `room.permissions`, `room.memberPermission`, `room.mode`, `profile.update`, `anchor.update`, `queue.add`, `queue.remove`, `queue.move`, `queue.clear`, `queue.select`, `queue.replace`, `track.enrich`, `peer.telemetry`, `playback.control`.

Server to client: `welcome`, `clock.pong`, `standby.ready`, `standby.promoted`, `room.joined`, `room.state`, `room.ended`, `anchor.broadcast`, `queue.patch`, `track.updated`, `peer.telemetry.broadcast`, `command.execute`, `error`.

## Relay

`apps/relay` is one Node.js process. `main.ts` wires four parts.

### hub.ts

- **Serving**: One HTTP server carries `GET /health`, `GET /api/rooms/:token`, `POST /api/tracks/resolve`, `GET /join/:token`, the static browser client and the WebSocket endpoint (`/` or `/ws`).
- **Origin checks**: A WebSocket upgrade or a cross-origin API read is accepted only from TIDAL (`tidal.com` and subdomains), the public URL, the two hub constants, loopback addresses and `JAM_ALLOWED_ORIGINS`. Requests without an `Origin` header are not restricted. `JAM_ALLOWED_ORIGINS=*` disables the check.
- **Limits**: A token bucket allows `JAM_RATE_LIMIT_PER_SEC` messages per connection. Connection caps are global and per IP. HTTP endpoints are rate limited per IP (80 requests per 10 seconds). A connection whose send backlog exceeds 4 MiB is terminated so one stalled client cannot grow the process.
- **Liveness**: Every 25 seconds the hub pings every socket and terminates the ones that did not answer the previous ping. A connection that holds neither a room membership nor a standby is closed after `JAM_IDLE_TIMEOUT_MS`.
- **Crash safety**: A message handler that throws answers the sender with `internal_error`; a failing HTTP handler answers 500. A throwing room sweep, heartbeat, track-store prune or disconnect cleanup and an unhandled rejection are logged and the process carries on. Rooms live in memory, so the process must keep running.

### rooms.ts

`RoomManager` owns rooms and standby records.

- **Host identity**: A room has a random `hostToken`. Reclaiming a room with `room.create` requires the code and the token, compared through SHA-256 digests with `timingSafeEqual`. When the host socket drops, the room stays for `JAM_HOST_GRACE_MS`. A host that joins its own room again on the same connection keeps the room and its role.
- **Permissions**: Ending, kicking, permissions, member permissions, anchors, clearing and replacing the queue are host-only. Adding, removing, moving and enriching tracks needs the host role, or `allowGuestAdd` together with the member's `canAddTracks`. Selecting a track and playback control need the host role or `allowGuestControl`. The relay enforces all of it; the plugin's own restrictions are only user interface.
- **Standby**: A solo listener with Discord Rich Presence holds a standby (`standby.open`). The first join resolves it into a room (`standby.promoted`) with the listener as host. A standby is never swept while its owner is connected.
- **Queue**: Each change bumps `queueRev` and is broadcast as a `queue.patch` operation, so clients apply the same delta instead of a full snapshot. `track.enrich` only fills fields that are missing on a queue track, lets only the host set `mediaOffsetMs` and never reaches the shared track cache.
- **Bans**: `room.kick` stores the target's IP for the lifetime of the room; the target receives `room.ended` with reason `banned`.

### resolver.ts and store.ts

`TrackResolver` turns a Spotify, TIDAL, YouTube, SoundCloud, Deezer or Apple Music link, an ISRC, or free text into one canonical track with every platform id it can find.

1. Look the query up in the SQLite cache by ISRC, by platform id, or by a Unicode-normalised `artist|title` key.
2. Follow a TIDAL link through TIDAL's public smart-link endpoint to the same track on Apple Music or Spotify, and read an Apple Music link through the iTunes lookup. Both steps need no key.
3. Read oEmbed metadata where the platform offers it (Spotify, YouTube, SoundCloud).
4. Ask song.link for the other platform ids when `ODESLI_API_KEY` is set. The key travels as the `key` query parameter.
5. Search Deezer and iTunes. In the link flow a hit is used only when its title and artist match the known metadata, so an ambiguous match is never cached.

A TIDAL track that TIDAL links to neither Apple Music nor Spotify stays unresolved and the relay answers `404`.

`TrackStore` keeps two tables, `track_mappings` and `platform_links`. Each upsert runs in one transaction with cached prepared statements. Rows that were not updated for 30 days are pruned once a day.

## TIDAL plugin

The plugin source lives in `adapters/tidaluna/plugins/lunajam/src`. luna's build wraps it into one bundle and embeds the two `.native.ts` modules as strings that are registered at runtime with `__Luna.registerNative`.

### Metadata without MusicBrainz

Track data for the queue is read directly from TIDAL's Redux store (`content.mediaItems`): title with version, artists, album, cover, duration and ISRC. TidaLuna's `MediaItem.title()` and `Album.title()` always await a MusicBrainz lookup, serialized at about one request per second. Awaiting them for a queue was the cause of a 10 to 56 second delay before a Jam started; nothing on the start path awaits them any more.

### session/client.ts

`SessionClient` owns the WebSocket and a pending intent (`create`, `join` or `standby`). The intent is replayed on every reconnect, so a host comes back with its code and host token.

- **Reconnect**: Delay doubles from 600 ms up to 8 seconds and resets only when the server confirms a session (`room.joined`, `standby.ready`), never merely because a socket opened.
- **Standby**: `openStandby` is a no-op while a standby for the same relay is pending, which keeps a reconnect backoff intact instead of opening a socket on every presence update.
- **Dead sockets**: Pings carry a sequence number. If the first unanswered ping is older than 10 seconds at the next ping, the socket is closed and the reconnect logic takes over.

### tidal/queueSync.ts

`TidalQueueSync` maps the room queue onto TIDAL's native play queue.

- **Windowing**: A room holds at most the 50 native tracks around the current one at start, and 80 on each host reconciliation, which keeps messages well below the relay's size cap. A native element and a room track are matched by TIDAL id, not by position, so ids stay stable while the window slides.
- **Host**: The native queue is the source of truth and is never reset from the room. Tracks that appear in the room and are missing natively are added with `playQueue/ADD_NEXT` or `playQueue/ADD_LAST`; a removal or a reorder that arrives as a `queue.patch` is replayed with `playQueue/REMOVE_ELEMENT` or `playQueue/MOVE_TRACK`; when the room's current track changes elsewhere, the host moves to it. `PlayState.updatePlayQueue` dispatches `playQueue/RESET`, which can restart playback and used to truncate a long queue to the shared window.
- **Guest**: The native queue is rebuilt from the room.
- **Foreign tracks**: A queue entry without a TIDAL id is resolved through TIDAL's ISRC lookup or search, at most four at a time, with one warning per track and a 60-second pause before a failed lookup is retried.

TIDAL reducer facts this relies on: `ADD_NEXT` and `ADD_LAST` add `priority_keep` items, `ADD_LAST` inserts after the last kept item or right after the current one, `REMOVE_ELEMENT` never removes the current item and keeps `currentIndex` consistent, `MOVE_TO` takes an index.

### tidal/playback.ts

`TidalPlaybackBridge` keeps playback in step.

- **Host**: Anchors name the track TIDAL is really playing (`playbackContext.actualProductId`), not the track the room index expects. While an ad or any track outside the room plays, no anchor is sent, so guests are not pulled to position zero. A beacon goes out every 5 seconds and on every transport action or track transition.
- **Guest**: A 200 ms tick compares the expected position with the real one and asks `DriftController` for a hold, a rate or a seek. An anchor that belongs to another track is ignored until the room catches up. A track that cannot be loaded is tried once per track instead of on every tick.

### UI

`ui/footerButton.tsx` mounts the Jam button into the footer player, `ui/queueHeader.tsx` mounts the session card under TIDAL's Play Queue header, `ui/queueAvatars.ts` adds contributor avatars to queue rows, and `ui/popover.tsx` hosts the start and join form. The popover shows `Connecting...` as soon as Start is pressed, before any network work.

## Clock and drift

- **`ClockSync`**: Six burst pings after connecting, then one every 5 seconds. Each pong must match a pending ping by sequence number and send time. The offset of a sample is `(t1 - t0 + t2 - t3) / 2`; samples are kept for 90 seconds (at most 16) and only those close to the lowest round-trip time are used. Once the samples span 30 seconds, a least-squares slope estimates clock skew, capped at ±500 ppm. A wall-clock jump of more than 2 seconds resets the estimate, which is how suspend and resume are handled.
- **`DriftController`**: Runs every 200 ms with one of three profiles. `pi-rate` (local TIDAL playback) is a PI controller with a dead band of 8 ms that nudges `playbackRate` by at most ±1.5 % and seeks when the error exceeds 350 ms. `seek-only` (exclusive audio devices and Chromecast) only seeks, with drift seeks at most every 4 seconds. `passive` (the `Host speaker` mode) forwards controls instead of correcting.
- **Epochs**: Every host transport action and track transition bumps `anchor.epochSeq`. A new epoch forces a seek when the guest is more than 60 ms off.
- **Latency**: The guest's output latency is `AudioContext.outputLatency` plus a per-device trim from Settings (±500 ms in 5 ms steps).

## Discord RPC and loopback handoff

- **`discord/rpc.native.ts`**: Speaks Discord IPC directly (opcodes handshake, frame, close, ping, pong). On Linux it first probes `lunajam-ipc-0..9` in the runtime and temp directories, then the standard `discord-ipc-*` sockets and their Flatpak and Snap locations, and finally local `arRPC` WebSockets on `127.0.0.1:6463..6472`. Every socket must be owned by the current user. A WebSocket port that closes right after the upgrade is paused for 5 minutes. The close reason of a failed handshake is returned to the presence controller, which warns once per Application ID when Discord answers `Invalid Client ID`.
- **`discord/loopback.native.ts`** and **`apps/relay/src/ogPage.ts`**: The relay's `/join/:token` page posts the token to `127.0.0.1:24860..24869`, where the plugin's loopback server accepts it only from the relay origins in its allow-list, and falls back to a `tidaluna://` link when no TIDAL is running.

## Browser client

`apps/web` is a Vite and React application with its own copy of the protocol client (`src/lib/jamClient.ts`). It joins or hosts a Jam, resolves links through the relay, plays 30-second previews synced with the same `packages/sync-engine` clock and controller, and hands a Jam to TIDAL Desktop through the loopback bridge.

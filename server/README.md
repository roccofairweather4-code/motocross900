# MX server

Backend for the browser motocross game. One Node.js process per region does three things:

- hosts the Unity Web build,
- serves a JSON API under `/api` for rooms, leaderboards, lap times and ghosts,
- runs multiplayer rooms over a WebSocket at `/ws`.

There are no dependencies: it uses only Node built-ins and needs Node 22 or later (developed on 24).

## Start

```
cd M:\server
node server.js            # or: npm start
```

| Env var       | Default         | Meaning |
|---------------|-----------------|---------|
| `PORT`        | `8080`          | HTTP + WebSocket port |
| `REGION`      | `local`         | Region id reported by `/api/health` and stamped on rooms |
| `REGION_NAME` | `Local dev`     | Human-readable region name |
| `WEB_DIR`     | `..\build\web` (that is `M:\build\web`) | Unity Web build folder |
| `TRUST_PROXY` | off             | `1` = take the client IP for rate limiting from `X-Forwarded-For`. Only turn this on behind your own reverse proxy, because otherwise every rider shares the proxy's IP. |

Browsers on an `https://` page may only connect to `wss://`, so production regions should run behind a TLS-terminating proxy (Caddy, nginx, a cloud load balancer) that forwards `/ws` upgrades. `regions.example.json` lists the region endpoints the client pings (eu / Amsterdam, us / Virginia, asia / Singapore, local). The hosts in it are placeholders. A region whose `/api/health` cannot be reached simply shows as unavailable: no server ever reports another region's status.

## Static hosting

- `GET /`, `/ride/:track`, `/room/:code`, `/rooms`, `/leaderboards` and `/how-to-ride` all return `index.html` with `Cache-Control: no-cache`. If the page has no `<base>` tag, the server inserts `<base href="/">`, so Unity's relative `Build/...` and `TemplateData/...` URLs keep working on deep links.
- MIME types are set for `.wasm` (`application/wasm`), `.data`, `.js`, `.json`, images, fonts, audio and video.
- Unity's pre-compressed files are sent with `Content-Encoding: br` or `gzip` and the MIME type of the underlying file, so `x.wasm.br` goes out as `application/wasm`. If a client does not accept that encoding (browsers drop `br` on plain `http://` to a LAN IP), the server decompresses the file on the fly.
- All files are sent with `no-cache` plus an `ETag`, so reloads revalidate with a 304 instead of downloading the build again. Paths outside `WEB_DIR` return 404.

## REST API

Every response is JSON with `Access-Control-Allow-Origin: *`, and `OPTIONS` preflight requests are answered. Errors look like `{"error": "message"}` with status 400, 404, 413, 429 or 503.

| Method and path | Body / query | Response |
|---|---|---|
| `GET /api/health` | | `{ok:true, region, regionName, version, serverTime}` |
| `GET /api/rooms?region=<id\|all>` | | public rooms on this server: `[{code, name, track, visibility, region, players, maxPlayers, race:{state}}]`. Returns `[]` when the region is someone else's. |
| `POST /api/rooms` | `{track, visibility:'public'\|'unlisted', name?}` | `201 {code, joinPath:'/room/CODE', room}` |
| `GET /api/rooms/:code` | | room info, unlisted rooms included; 404 once the room is gone. Codes are case-insensitive. |
| `GET /api/leaderboard` | `track` (required), `style=sim\|arc` (sim), `bike=all\|125\|250\|450f\|250f\|pit` (all), `limit` 1-100 (50) | `{entries:[{rank, name, number, color, bike, style, lapMs, sectorsMs, ghostId, courseVersion, date}]}` |
| `POST /api/times` | see below | `{ok, ghostId, rank, personalBest}` |
| `GET /api/ghosts/:id` | | the ghost object exactly as submitted (gzip if the client accepts it); 404 if missing |

**Rooms.** Rooms can use the tracks `switchback`, `blen-nelen`, `bluebud`, `sorel-point` and `sundown`. Codes are 5 characters from `ABCDEFGHJKMNPQRSTUVWXYZ23456789`, which leaves out the easily confused 0/O and 1/I/L. A room lives while anyone is connected, then 10 more minutes; a room nobody joins expires 10 minutes after it was created. One server holds at most 1000 rooms.

**Leaderboard.** The board shows the best lap per (clientId, bike) for the track and style, across course versions. `bike=all` merges the per-bike boards, so one rider can appear once per bike. Ties go to whoever set the time first. `sundown` is free roam and gets a 400.

**POST /api/times** body:

```json
{ "clientId": "uuid-or-similar", "name": "Rider", "number": 12, "color": "#ff8800",
  "track": "switchback", "courseVersion": 3, "style": "sim", "bike": "450f",
  "lapMs": 61234, "sectorsMs": [20100, 20500, 20634],
  "ghost": { "samples": [ { "t": 0, "...": "..." }, { "t": 61234 } ] } }
```

These checks run at the trust boundary, and any failure returns 400:

- `track` must be ranked, `style` and `bike` must be known.
- `clientId` must be 8-64 characters of `[A-Za-z0-9_-]`.
- `number` must be an integer from 0 to 999.
- `color` must be hex (`#rrggbb`, `#rrggbbaa`, or either without the `#`).
- `courseVersion`, `lapMs` and every entry of `sectorsMs` must be integers.
- `lapMs` must be within [20000, 900000], and the sectors must add up to `lapMs` within 5 ms.
- `ghost.samples` needs at least 2 entries whose `t` (in ms) strictly increases, and the span from the first `t` to the last must be within 2% of `lapMs`.
- `name` has control and format characters stripped and is cut to 20 characters; an empty result is refused.

Two more limits apply: a body over 2 MB gets 413, and each IP gets 30 submissions per minute (counting invalid ones) before a 429.

What gets stored:

- Every valid time is stored.
- A ghost is kept while it is the player's best for its (track, style, bike, courseVersion), or while it is among the 50 fastest times of its (track, style, bike).
- Ghosts that lose their place are deleted, and their `ghostId` becomes `null`.

What the response fields mean:

- `personalBest`: this lap is strictly faster than the player's earlier laps for the same (track, style, bike, courseVersion).
- `rank`: the place this lap takes on the merged `bike=all` board for that track and style, counting the player's own faster entries.
- `ghostId`: `null` when the ghost was not kept.

## WebSocket protocol

Connect to `ws(s)://host/ws?room=CODE`. Every message is a JSON object `{t: ..., ...}` sent as a text frame. Binary frames containing UTF-8 JSON are accepted too. Inbound messages are capped at 1 MB (close code 1009). The server pings every 5 s, and a client that sends nothing at all for 15 s, not even the automatic pong, is dropped. Rooms hold up to 16 riders.

The first message must be `hello`; anything else gets an `error`, then the socket is closed with code 1008 and the error code as the reason. The same happens for `room_not_found` and `room_full`. Player ids are small integers, unique within the room. The server always sets `id` and `from` itself, so clients cannot spoof them. Relayed events (`ruts`, `groom`, `drone`, `crash`, `lap`, `chat`) go to everyone except the sender. `clientId` is never shared with other players.

| Client to server | Effect |
|---|---|
| `hello {name, number, color, bike, cosmetics, clientId}` | Joins the room and gets `welcome`; everyone else gets `join`. Invalid fields fall back to defaults; `cosmetics` is limited to 8 KB of JSON. |
| `state {...any, time}` | The newest state per rider goes out at 20 Hz to the others as `states {list:[{id, ...state}]}`. |
| `ruts {stamps:[[x,z,r,d],...]}` | Appended to the room's ordered rut log (capped at 200k stamps, oldest dropped); others get `ruts {id, seq, stamps}`. |
| `groom {}` | Clears the rut log; others get `groom {id, seq}`. |
| `drone {on, pos, rot}` | Others get `drone {id, on, pos, rot}`. |
| `crash {...}` | Others get `crash {id, ...}`. |
| `lap {lapMs, sectorsMs}` | Others get `lap {id, lapMs, sectorsMs}`; it also counts as a timing-line crossing for the race. |
| `chat {text}` | Control characters are stripped and the text is cut to 200 characters; others get `chat {id, text}`. |
| `ping {ct}` | The sender gets `pong {ct, st}`, where `st` is server time in ms. Use it for clock sync. |
| `voice {to, data}` | Only player `to` gets `voice {from, data}`; this is the WebRTC signalling relay. |
| `race {action, laps?}` | `action` is one of `stage`, `ready`, `unready`, `watch`, `join` or `cancel` (see below). |

| Server to client | |
|---|---|
| `welcome {you, room, players:[{id,name,number,color,bike,cosmetics}], serverTime, ruts:{seq, stamps}, race}` | `players` includes you. `ruts` is the whole current log. |
| `join {player}`, `leave {id}` | |
| `states`, `ruts`, `groom`, `drone`, `crash`, `lap`, `chat`, `pong`, `voice` | as above |
| `race {state, laps, entrants, gateDropAt, startAt, finishBy, results}` | sent after every race change |
| `error {code, message}` | codes: `bad_json`, `bad_message`, `hello_required`, `room_not_found`, `room_full`, `already_joined`, `unknown_type`, `bad_ruts`, `bad_lap`, `no_such_player`, `race_rejected`, `server_error` |

`seq` is a per-room counter that goes up on every `ruts` append and every `groom`. The `seq` in `welcome` is the snapshot's value, and anything that arrives after it is newer.

### Race state machine (server authoritative, times in server ms)

Each entrant looks like `{id, name, number, lane, ready, watching, lapsDone, totalMs, lateJoin, dnf}`. Results look like `[{pos, id, name, number, lapsDone, totalMs, lateJoin, dnf}]`.

1. **idle.** Any rider sends `stage` (optionally with `laps` 1-20, default 3). Every rider in the room becomes an entrant, and lanes are assigned in room join order starting at lane 1. Riders who arrive during staging get the next lane.
2. **staging.** Riders send `ready`, `unready` or `watch`, and a watcher can send `join` to become a rider again. Someone who leaves during staging is simply removed, and the other lanes do not move. The countdown starts when every non-watching entrant is ready, or 20 s after staging began once at least one rider is ready. In the second case, riders who never readied become watchers.
3. **countdown.** The board goes up and `gateDropAt = now + random(3000..6000)`. If every rider leaves, the race goes back to idle.
4. **running.** Starts at `gateDropAt`, with `startAt = gateDropAt`. Each `lap` message from a rider counts one lap, and `totalMs` is the server receive time minus the start.
   - Late joiners send `join` while the race is running. They are flagged `lateJoin`, get no lane, and their race starts at their next timing-line crossing. If their first `lap` message covers a lap that began before they joined, it only marks their start; otherwise it counts as their first lap.
   - Entrants who leave are marked `dnf`.
   - The first rider to complete `laps` opens a 60 s finish window (`finishBy`).
5. **finished.** Reached when every rider has finished or is DNF, or when the window closes. Results are ordered by laps completed, then total time, and exclude watchers.
6. **idle** again 15 s later.

`cancel` (any rider who is not watching, during staging, countdown or running) returns the race to idle. Actions that are not valid in the current state get `error {code:'race_rejected'}`.

## Data files

- `data/times.json`: every valid time, as `{id, clientId, name, number, color, track, courseVersion, style, bike, lapMs, sectorsMs, ghostId, date}`. It is rewritten to `times.json.tmp`, fsynced, then renamed, so a crash leaves either the old file or the new one. If the file cannot be parsed at startup, it is moved aside to `times.json.corrupt-<ms>` rather than overwritten.
- `data/ghosts/<id>.json`: each kept ghost, written before `times.json` references it.

Rooms, rut logs and races live in memory only. They do not survive a restart.

## Tests and demo

```
node --test test/*.test.js     # or: npm test
node tools/two_clients.js      # with the server running; optional base URL argument
```

The tests start in-process servers on random ports, with temporary data and web folders under `test/tmp` that are removed afterwards. They cover:

- static hosting,
- REST validation, the rate limit, ghost retention and persistence across a restart,
- the RFC 6455 layer (handshake, masked fragmented frames with an interleaved ping, 70 KB messages, close codes), tested both with a raw client and with Node's built-in `WebSocket`,
- rooms (unlisted join by code, state relay, rut log for late joiners, relays, heartbeat, expiry),
- the full race flow, with edge cases driven by a fake clock.

`tools/two_clients.js` creates an unlisted room and connects two simulated riders. They ride, lay ruts, chat, ping and race two laps, and each one prints what it receives.

## Layout

```
server.js        config + HTTP server, routes /api, static files and /ws upgrades
lib/ws.js        RFC 6455 endpoint
lib/static.js    Unity Web build hosting
lib/api.js       REST routes, body limits, rate limit
lib/store.js     times + ghosts persistence, leaderboard
lib/rooms.js     rooms, relays, rut log, heartbeat, expiry
lib/race.js      race state machine
lib/common.js    tracks, bikes, styles, limits, string cleaning
```

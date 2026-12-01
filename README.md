# CSE Souls

A cooperative dark fantasy RPG played in the browser. CSE 312 team project at the University at Buffalo.

**Team:** Tabshir Khandaker, Kristian Schuchman and Ryan Chan.

**Deployed app:** <https://csesouls.rocks>

## Run it

```bash
docker compose up
```

Then open <http://localhost:8080>. No other setup is needed: the `.env` file is committed with placeholder values on purpose, and the first start creates the database tables and the JWT signing keys.

Plain `docker compose up` reuses images it has already built. After pulling or changing code, run `docker compose up --build`.

## Project status

The game is a small playable demo: a spawn clearing, woods all around, and one straight path to the arena of Hartlof The Bull.

| Area | State |
|---|---|
| Accounts, profiles, avatars, leaderboard, achievements pages | Working |
| Separate auth service, server-side sessions, security hardening | Working, deployed at <https://csesouls.rocks> |
| Character creation, multiplayer movement, combat, death and respawn | Working |
| The woods map, Binary Graces, map travel from anywhere outside fights | Working |
| Light and heavy attacks for every weapon, effects, impact frames, sounds | Working |
| Fog gate, arena fight that scales with the number of players, Hartlof The Bull and its awakening | Working |
| Ten save slots with delete, Level Up at graces, Settings | Working |

## What exists now

**Accounts.** Register, log in and log out. Each player has a profile at `/character` and a public page at `/players/<username>`. The site also has `/leaderboard`, `/achievements` and `/credits`. A profile picture can be an upload, a built-in emblem, a generated avatar or a GitHub picture.

**Class selection and customization at `/create`.** A new account goes here first. There are four classes (Juggernaut, Duelist, Mage, Ranger), each with its own starting stats. The player then picks a body (male or female), skin tone, hair style, hair color, beard (male bodies only), clothing color, leather and armor color, and, for the Mage only, one of three weapons (the other classes each have one: the Juggernaut a war hammer, the Duelist a katana, the Ranger a longbow), and turns the hood and shoulder armor on or off. The character can be changed again later while the game is in early development.

**Characters.** Players are normally proportioned humans, about 1.75 units tall, built from Quaternius's CC0 packs. Bodies, outfits, hair and animations all share one 65-bone skeleton, so a character is a choice of which parts to show. The free outfit tier only has Ranger and Peasant clothes, so there is no plate armor or robes yet. Weapons are real models from two CC0 packs, attached to the hand bones. See [Rebuilding the models](#rebuilding-the-models).

**Multiplayer at `/play`.** You need to be logged in and have a character. Players share one empty map: ground, rocks with no collision, a painted backdrop and a 20-minute day/night cycle. Each player sees the others with nameplates. Opening the game in a second tab takes over from the first, and position is not saved, so you spawn near the center each time you connect.

| Input | Action |
|---|---|
| `W` `A` `S` `D` | Move |
| Mouse | Look around |
| `Shift` | Run |
| `Space` | Jump |
| `C` | Dodge roll |
| Left click | Attack. Next to a stunned boss's head, a critical hit |
| Right click or `F` (controller: R2 / RT) | Heavy attack. Hold to charge it |
| `1` or `Numpad 1` | Drink a healing potion |
| `E` | Open a chest, or rest at a Binary Grace |
| `Q` or middle mouse button | Lock on to a target, or let go |
| `M` (controller: Share / View) | World map. Pick a lit grace to travel there, from anywhere but a boss fight |
| Scroll | Camera distance |
| `Esc` | Pause, and Settings |

**Binary Graces.** Golden lights around the map, one for each area. Walking near one lights it for good on that save, and `E` beside it sits you down, in one of eight seats so that a group can share it. Sitting refills health, magic, stamina and potions and makes that grace your way back when you fall. A hunter coming near stands you up, and so does moving or being hit. The grace menu has two entries. **Level Up** is one screen: your stats on the left with each value before and after, the cost and your Binary Dust on the right, and a confirm (the cost is `upgradeCost(level)` in `shared/combat.ts`, a stat stops at 40, and each raise adds a level). **Load Save** lists your saves and switches between them. Each account has up to 10 saves, and each one is a whole character with its own class, looks, stats, Binary Dust, lit graces and opened chests. A save can be deleted after a confirm that names the character; the save you are playing can't be. The browser only ever asks: the server checks distance, resting, dust and ownership itself, and the upgrade is one atomic SQL update. The rules are in `shared/graces.ts` and `server/src/app/combat.ts`, the saves are in `server/migrations/003_saves.sql` and `007_ten_saves.sql`, and the look is in `client/src/game/graces.ts`.

**Map travel.** `M` opens the world map from anywhere. Pick a lit grace and confirm to travel there. The server checks that the grace is lit on your save, that you are alive, not in a boss fight, not walking through the fog and not mid-critical, and limits how often you can travel; the map says in plain words why travel is blocked. Travelling to the boss's grace during a fight puts you in the fight.

**Heavy attacks.** Every weapon has a heavy attack, made of binary magic: right click or `F` (R2 / RT on a controller), held to charge it. It costs stamina and magic, and the server runs it with the same rules the browser predicts (`HEAVIES` in `shared/combat.ts`, `shared/sim.ts`). The Juggernaut's war hammer slams down a Bitquake, a ring of runes and cracks. The Duelist's katana throws Crescent Bit, a glowing wave that flies about 15 m and cuts everything in its path. The Ranger's longbow looses Piercing Bit, a shot that passes through several targets. The Mage's staff fires Binary Lance, a beam; the wand and tome send Bit Swarm, homing bolts; the quarterstaff spins Cipher Whirl around the caster. The strongest heavies play the dithered impact frames for the player who landed them.

**Server-authoritative movement.** The server runs the game at 30 ticks per second and sends a snapshot every 2 ticks. Clients send inputs only (sequence number, direction, facing, and run, dodge, jump, potion and attack flags). The server never accepts a position from a client, and an input budget stops a client from moving faster than real time. On top of that, the browser uses three techniques:

- **Prediction:** your inputs apply right away, using the same rules the server runs (`shared/sim.ts`).
- **Reconciliation:** each snapshot says which of your inputs the server has applied. The browser resets to the server's state and replays the inputs not confirmed yet. Small differences fade out over a few frames instead of showing as a jump.
- **Interpolation:** other players are drawn 110 ms in the past, blended between their two nearest snapshots.

The code is in `server/src/app/realtime.ts` and `client/src/game/net.ts`.

**PS1 dither shader.** `client/src/game/psxRenderer.ts` draws the scene to a small render target, 240 to 300 pixels tall. A fragment shader then applies 4x4 Bayer ordered dithering and rounds each color channel to 32 levels. Materials also snap their vertices to a coarse screen grid, which gives the PS1 wobble. `/play` and `/create` both use this renderer.

**Hartlof The Bull.** The Professor of the Binary Arts waits in an arena behind a fog gate at the end of a straight path through the woods, with a grace by the entrance (`shared/boss.ts`, `server/src/app/creatures.ts`). He scales with the number of fighters. Every move is shown on the ground before it lands. Each hit on him also fills a stance meter, the thin gold bar under his health. When the meter fills, his stance breaks: he collapses for a few seconds with a glowing weak point on his head. Attack from near his head then, and you do a critical hit instead of a normal swing: a 2.8 second move for your weapon, during which you can't be hurt and the blow lands for six times your damage. The server checks the stun, the distance, the angle and the line of sight itself, and only ever hears that you pressed attack. In the browser, the critical has its own camera, slow motion, black and white dithered impact frames and sounds (`client/src/game/fx/critical.ts`, `client/src/game/impactFrames.ts`).

At half health he awakens. He roars as binary dust gathers round him, launches straight up out of sight on a pillar of light, and a red-gold warning grows on the ground where he will land, with a rising whistle that leaves time to get out. He crashes down like a falling star: heavy damage in the middle, a knockback further out, and dithered impact frames for everyone in the fight. A glowing crater stays for the rest of the fight, and he fights on awakened, with a pulsing aura and a column of binary dust.

**Boss music.** Made from "Five Armies" by Kevin MacLeod (see Credits) by `tools/build-boss-music-five-armies.py`: the track's climax, 114 BPM in F minor, cut on the bar lines into a seamless 12-bar loop. It plays in four layers that stay in sync (`client/src/sound.ts`): low and main (the climax, split at 160 Hz) from the start, taiko war drums from half health, and a harder phase-two layer after the awakening, with snare rolls, a sub boom on every downbeat, a choir and extra bite. The intro is the two bars that lead into the climax, and the boss's death plays the track's own final hit. It drops away on a stance break and swells back on the critical's blow.

**Settings.** From the pause menu or the site header: graphics (quality preset, render scale, the retro VHS filter, field of view, an FPS counter), effects (screen shake, impact frames), audio (master, music and sound effects volume) and controls (mouse and controller sensitivity, invert Y, controller vibration). They are saved in the browser and apply at once. On a first visit, if the browser is drawing graphics without the graphics card, a notice explains how to turn hardware acceleration on, with a button to switch to low graphics.

**Lock-on camera.** Locking on keeps your camera exactly as it was (distance, height and angle) and only turns it to keep the target in front, with at most a small tilt up at a tall target (`client/src/game/lockCamera.ts`).

### Still to come

The table under Project status lists what's finished. Player snapshots now use spatial interest management: only nearby players are sent to each client (see Objective 4).

The plan for the rest of the game is in [docs/GAME_PLAN.md](docs/GAME_PLAN.md). Prompts for optional art are in [docs/IMAGE_PROMPTS.md](docs/IMAGE_PROMPTS.md). The site works without those images: until a file is added to `client/src/art/`, it shows art drawn in code.

## Architecture

```text
Browser ──> nginx ─┬─ /register /login /logout /auth/xsrf ──> auth (Express)  ─┐
  :8080            │                                                           ├─> Postgres
                   └─ everything else, including /ws ───────> app  (Express)  ─┘
```

| Container | Job | Can read |
|---|---|---|
| `nginx` | Only container with a published port. Routes traffic, rate limits, sets `nosniff`. | |
| `auth` | Registration, login, logout. Issues the JWTs. Serves the page for `/login` and `/register`. | Private signing key |
| `app` | The website, REST API, avatars, WebSocket and game simulation. | Public key only |
| `db` | PostgreSQL, on an internal Docker network. | |

The auth and app containers never talk to each other. The public key reaches the app through a shared volume (read-only on the app side), and the private key sits on a volume only `auth` mounts.

### Code layout

| Path | Contents |
|---|---|
| `client/` | The React website and the Three.js game (`client/src/game/`). |
| `server/src/auth/` | The auth service. Built entry point: `dist/server/src/auth/index.js`. |
| `server/src/app/` | The app service. Built entry point: `dist/server/src/app/index.js`. |
| `server/src/shared/` | Code the two services share: database, JWT checks, HTTP middleware and logging. |
| `server/migrations/` | SQL files applied at startup. |
| `shared/` | Game rules used by both the server and the browser. |
| `nginx/` | nginx config. `nginx.conf` sets the worker and connection limits, `local.conf` and `prod.conf.template` are the local and deployed servers, and `snippets/` holds what they share. |
| `client/public/models/` | Character kits, animation files and weapons, with their licenses in `LICENSES.txt`. |
| `client/public/models/animals`, `client/public/models/world` | Animated animals, forest, castle and props. |
| `client/public/audio/sfx/game`, `client/public/fx` | Combat sounds and effect sprites. |
| `client/src/game/attacks/` | How each weapon family stands and attacks. |
| `client/src/game/fx/` | Particles, slash trails, camera effects and effect sprites. |
| `tools/` | Scripts that rebuild the models, the map and the effect sprites. |

The top-level `shared/` folder holds `classes.ts` (classes, stats and appearance limits), `protocol.ts` (WebSocket messages), `sim.ts` (player rules), `combat.ts` (weapon numbers), `creatures.ts` (animal numbers), `collision.ts` and the generated `mapData.ts`. It is not the same as `server/src/shared/`. The server compiles it too, which is why the build output keeps the full `server/src/...` path, with the game rules at `dist/shared/`.

## Third-party APIs

| Service | Used for | Why | Where it runs |
|---|---|---|---|
| [DiceBear](https://www.dicebear.com) | Generated avatars | Gives players a picture without uploading one. Only CC0 styles are used (`pixel-art`, `identicon`, `rings`, `shapes`). | The browser loads previews using random seeds, so no username or account data is sent. The server downloads the one the player picks. |
| GitHub | Profile picture import | Lets a player reuse the picture from their GitHub account. It uses the public `https://github.com/<login>.png` address, not the REST API, and needs no token. | Server |
| [Have I Been Pwned](https://haveibeenpwned.com/Passwords) | Password breach warning | Warns at registration if a password has appeared in a data breach. The warning does not block signup. | Browser only |

The breach check uses k-anonymity. The browser hashes the password with SHA-1, sends only the first 5 characters of the hash to `api.pwnedpasswords.com`, and compares the returned list itself. The password and the full hash never leave the browser for this check. It runs only on HTTPS or localhost, because browsers don't offer the hashing API elsewhere.

**These are optional.** Everything else works if they are down, none of them needs an API key, and nothing contacts them at startup. During an outage:

- **Have I Been Pwned:** no warning appears, and registration carries on as normal.
- **DiceBear:** previews in the picker's Generated tab don't load. Choosing one shows an error, and the current picture stays.
- **GitHub:** importing a picture shows an error, and the current picture stays.
- **Not affected:** uploads and built-in emblems need no outside service. Saved pictures are stored in our own `avatars` volume, so they keep showing.

The server gives each download request 6 seconds. Each redirect must be HTTPS to an expected host, and every image gets the same size limit and re-encoding as an upload. A download stops as soon as it passes the size limit, so a huge response is never held in memory.

## How the requirements are met

**Authentication.** Passwords are salted and hashed with bcrypt (cost 12). Login sets the JWT in a cookie with `HttpOnly`, `SameSite=Strict` and `Max-Age`, plus `Secure` when deployed. JWTs are signed with RS256 and expire after 12 hours by default (`JWT_TTL_SECONDS`). The app verifies them locally with the public key, pinned to RS256, so `alg: none`, HS256 confusion, bad signatures and expired tokens are all refused without a database lookup. Keys live on volumes, so sessions survive a restart.

Each JWT also carries a random session id (`jti`). The auth service stores only its SHA-256 hash in a `sessions` table at login and registration (`server/migrations/006_sessions.sql`) and deletes that row on logout. The app still verifies every token's signature locally with the public key and takes the identity only from the verified token; the session row is a revocation check on top, for REST requests and the WebSocket handshake. Open game sockets whose session has ended are closed within a few seconds, so logging out really ends the session, even for a copied token. Expired rows are cleaned up periodically.

**XSRF.** Every state-changing request needs a token in the `X-XSRF-Token` header. Before login it is a double-submit token from `/auth/xsrf`. After login it is a per-session random value signed into the JWT as the `xsrf` claim, which ties it to that user and ends with that session. `Origin` is checked as well, as an exact match against the `ALLOWED_ORIGINS` list.

**Other security concerns.** SQL values are always passed as parameters, and the leaderboard's sort order is picked from a fixed list. React escapes rendered text, game nameplates use `textContent`, usernames are alphanumeric, and a strict Content-Security-Policy blocks inline scripts. Appearance choices are small integers checked against fixed limits. Uploads are checked by their first bytes before any decoding, then decoded by content and re-encoded to a fresh PNG, so a disguised script cannot survive. WebSocket handshakes must pass both the `Origin` check and JWT verification, all identity comes from the verified JWT, and a socket is closed when its token expires. The Content-Security-Policy only allows WebSocket connections to the origins in `ALLOWED_ORIGINS`. nginx matches `/register`, `/login` and `/logout` case-insensitively, so no spelling of them reaches the app container. The database publishes no port. `.gitignore` keeps `.env.prod`, certificates and keys out of the repo, and the committed `.env` holds only local placeholders.

**DoS.** nginx enforces header and body timeouts, a body size limit and per-IP request and connection limits. The limits are generous because a whole lecture hall may share one IP during the presentation. For the same reason, static files (`/assets`, `/models`, `/audio`, `/icons`, `/avatars`) skip the request limit, and `nginx/nginx.conf` raises `worker_connections` to 8192. Login brute-force protection counts each attempt before the slow password check, per IP plus username, with a much higher cap for one IP alone. WebSocket messages have a size cap and a per-second cap that also counts pings, inputs out of range are dropped, clients too slow to keep up are dropped, and dead connections are found by ping. Image decoding is capped at 16 megapixels and runs one image at a time.

## Testing

With the stack running:

```bash
cd server && npm install && npm test
```

This runs the test suite against the running app through nginx. `test/security.test.ts` checks forged, expired and wrong-algorithm JWTs, XSRF refusals, SQL injection attempts, disguised uploads, WebSocket hijacking, cookie directives and more. `test/game.test.ts` checks the character API, entering the world, seeing other players, movement, anti-cheat and badly behaved clients. The security tests also call `docker compose` to inspect the containers, so run them on the machine hosting the stack. Every run registers new random accounts. `test/world.test.ts` and `test/combat.test.ts` cover combat, creatures, chests and Binary Graces, including raising stats, travel, and keeping saves apart.

To prove sessions survive a restart: log in, run `docker compose restart`, refresh the page.

Two real browser players were also checked seeing each other on port 8080 with the security headers on.

**Earlier load test (before player interest management).** With 60 simulated players moving at 30 inputs per second, the app container used about 6% CPU on one laptop, each client got 14.8 snapshots per second and 41 KB/s down, and nobody was disconnected. All of this ran on one machine, so it does not measure real network conditions. These numbers have not been remeasured for the spatial filtering implementation. Its savings depend on how spread out players are; a crowd in one arena still needs everyone's nearby updates.

## Frontend development

For hot reload while working on the UI, keep the stack running and start Vite:

```bash
cd client && npm install && npm run dev
```

Open <http://localhost:5173>. Graders and normal runs use port 8080 and do not need this.

- API calls, avatars and the WebSocket go through Vite to the stack on port 8080.
- Vite picks up changes in `shared/` right away, but the server does not. After changing game rules, run `docker compose up --build`, or prediction and the server will disagree.
- Vite does not send the Content-Security-Policy header, so test anything affected by it on port 8080.
- `npm run typecheck` works in both `client/` and `server/`.

## Rebuilding the models

The finished files in `client/public/models/` are all the game needs. To change them, for example to add an outfit or keep another animation, download the raw packs listed at the top of `tools/build-models.mjs`, install the dependencies in the `npm i` line there, and run:

```bash
node tools/build-models.mjs <folder with the unzipped packs> <output folder>
```

The raw packs are large, so they stay out of the repo. The free packs come from the normal download buttons on each itch.io page. The LowPoly Fantasy Weapon Pack is FBX, so convert it to GLB first. The paths in the script match the folders the packs were first unzipped into, so adjust them to suit. The animations to keep are in its `KEEP` list.

## Deployment

Needs a server with Docker, a recent Docker Compose (`compose.prod.yml` uses the `!override` tag), Certbot, and a domain whose DNS record points at it. On the server:

```bash
git clone <this repo> && cd <this repo>
cp .env.prod.example .env.prod   # then edit it: a strong DB_PASSWORD, and your DOMAIN
mkdir -p certbot/www
sudo certbot certonly --standalone -d your.domain   # port 80 must be free the first time
docker compose -f compose.yml -f compose.prod.yml --env-file .env.prod up -d --build
```

In this mode nginx publishes 80 and 443 instead of 8080. Port 80 redirects to the same path on HTTPS, cookies get `Secure` (nginx's `proxy_cookie_flags` also adds it to anything the services send), HSTS is on, and the site's WebSocket connects with `wss://`.

**`ALLOWED_ORIGINS`** is the exact list of origins allowed to make state-changing requests and open the WebSocket. The Content-Security-Policy's WebSocket addresses come from the same list. `compose.prod.yml` sets it to `https://${DOMAIN}` on purpose, rather than reading it from the env file, so a typo there cannot weaken the deployed site. There is no wildcard or partial matching, so to serve the site from a second host name, such as `www`, add that origin to the comma-separated value in `compose.prod.yml` and get a certificate that covers it.

Locally it defaults to `http://localhost:8080,http://127.0.0.1:8080,http://localhost:5173`. To open the local stack from any other address, such as a phone on your network, set `ALLOWED_ORIGINS` in your shell or `.env` with that address included.

Later renewals can use the running server:

```bash
sudo certbot renew --webroot -w ./certbot/www --deploy-hook "docker compose -f compose.yml -f compose.prod.yml --env-file .env.prod exec nginx nginx -s reload"
```

## Objective 4

### Nearby player updates: spatial interest management

The server divides player positions into 64-meter square cells using a uniform spatial hash
(`server/src/app/playerInterest.ts`). Once per tick, it rebuilds the index and packs each player's
state once. For each viewer, it examines only cells intersecting a 120-meter radius, then performs
exact squared-distance checks. This avoids scanning every player for every viewer when players are
spread across the world. Rebuilding costs O(n); a query costs the number of inspected cells and local
candidates. A dense crowd can still require O(n²) total delivery, because all players must see one another.

A new player becomes visible at 100 meters and stays visible until beyond 120 meters. These different
thresholds (hysteresis) prevent repeated appearance/disappearance at the boundary. The welcome message
includes only nearby characters and the viewer. Subsequent ordered `join`/`leave` messages arrive before
the corresponding snapshot, allowing the existing client to load/remove avatars and reset their movement
history. Returning players receive fresh appearance/stats. A skipped network send does not advance visibility.
Each client always receives its own state and input acknowledgement. The game HUD labels its roster
**nearby (including you)**; the website's realm count still reports everyone online.

This is a Systems and Networking / spatial-algorithms feature connected directly to multiplayer movement.
Only player replication is filtered: simulation, combat, boss-fight membership, saved progress, and replay
recording continue independently. Creature and event distance filtering retain their existing rules.
The radii include a full boss arena, so fighters near one another remain visible.

**Verification/demo:** from `server`, run `node --import tsx --test test/interest.test.ts`. Tests cover
negative grid coordinates, distance boundaries, entering/leaving/reentry, disconnects, viewer teleports,
skipped sends, and dense boss groups. A synthetic 50-player test compares serialized player-state arrays:
when 49 players are distant, the viewer's movement payload is about 98% smaller; all 50 are retained when
clustered in an arena. This is a payload comparison, not a measurement of total network traffic or FPS.
For a live demo, connect two accounts, walk more than 120 meters apart and watch their nearby rosters,
then approach within 100 meters and verify movement resumes. Browser WebSocket frames show the changing
`p` array sizes and `join`/`leave` messages.

### Boss fight replays (Databases and Data)

The Great Bull's shared encounter is recorded automatically when it engages a player. When it dies or
resets after everyone leaves or falls, the server saves one recording for the whole encounter. Open
**Replays** in the navigation (`/replays`) to select a recording, orbit/pan/zoom the spectator camera,
pause, seek backward or forward, and play at 0.25x, 0.5x, 1x or 2x speed. Any logged-in player can watch
these public-world encounters. Fights from before this feature was installed cannot be recovered.

The list defaults to **My fights**, which includes encounters containing your account's username
(across your character saves, including group fights). Choose **All players** to browse all retained
encounters; **Filter by player** matches any participant's username, ignoring case and accepting partial
names. Filters remain selected when opening a recording and returning to the list. These are browsing
filters, not private recordings: logged-in players can still open shared replay links.

This implements temporal recording and reconstruction, beyond ordinary CRUD: the authoritative
30 Hz simulation is sampled at 10 Hz, while combat events are timestamped every tick so events between
snapshots are retained. Participants within 65 meters of the arena have their appearance and stats
copied at first observation; later account changes do not rewrite old characters. Full snapshots allow
binary-search seeking without replaying all previous inputs. Playback interpolates positions and angles
and derives temporary effects from recording time, so seeking backward clears later effects. It never
opens a gameplay WebSocket or changes live health, rewards, or progress.

`shared/replay.ts` defines the versioned format and timeline search. `replayRecorder.ts` observes
encounter boundaries; `replayStore.ts` writes metadata and chunks of 100 snapshots with their events in
one PostgreSQL transaction. Migration `005_boss_replays.sql` adds the tables automatically. The GET
endpoints `/api/replays` and `/api/replays/:id` require the existing verified JWT. Completed recordings
persist in the database volume across container restarts. Recordings stop at 15 minutes or approximately
16 MiB of serialized in-memory data, and the latest 100 recordings are retained. A limit ends recording,
not the live fight. Save failures are logged and do not stop the simulation.

The viewer reuses the world and character assets in a separate scene. It reconstructs positions, health,
player actions, and a combat event timeline; it is not a screen recording. Boss animation, warning shapes,
and projectile effects are simplified (including straight visual paths for homing shots). The original
camera, audio, cinematic effects and exact animation poses are not recorded. Scenery uses the current
map, with a warning when its version differs. An unfinished encounter is held in memory and is lost if
the app restarts; a completed recording whose database write fails is also lost.

**Demo:** start with `docker compose up --build`; enter `/play`, follow the westbound trail from
Pilgrim's Rest to Cinderhorn, and fight. Defeat it, or leave/disconnect and allow about six seconds for
the boss to reset. Open `/replays` and refresh. Select the encounter, pause, scrub backward, and change
speed. With two accounts in the arena, verify both are in the same recording. Restart the containers
and reopen the saved replay to demonstrate persistence.

**Automated checks:** from `server`, run `node --import tsx --test test/replay.test.ts test/world.test.ts`.
The opt-in live test creates two accounts and walks them through an actual encounter (about a minute):
in PowerShell, run `$env:RUN_REPLAY_INTEGRATION="1"` followed by
`node --import tsx --test test/replay.integration.test.ts` with the Docker stack running.

### Existing netcode and graphics work

**Category: Systems and Networking. Feature: game netcode**, made up of client-side prediction, server reconciliation and interpolation.

- **Server authority.** The server runs the game at 30 ticks a second and sends snapshots 15 times a second. It alone decides positions, hits, damage and the boss.
- **Client-side prediction.** The browser runs the same movement and combat code as the server (`shared/sim.ts`, `stepPlayer`), so your own character responds instantly instead of waiting a round trip.
- **Server reconciliation.** Every input is numbered. When a snapshot arrives, the client drops the inputs the server has already applied and replays the rest from the server's position, so a wrong guess is corrected smoothly instead of snapping.
- **Interpolation.** Other players and the boss are drawn a little in the past, between two received snapshots, so they move smoothly even though snapshots arrive only 15 times a second.

It powers the Objective 3 feature directly: dodging the boss's attacks, rolling through hits and fighting next to other players only works because your own movement feels instant while everyone stays in sync.

**Also: WebGL rendering with custom PS1 shaders** (Graphics and Interaction): the dither pass, vertex snapping, impact frames and the sky shader, in `client/src/game/psxRenderer.ts`, `client/src/game/impactFrames.ts` and `client/src/game/world.ts`.

To see the netcode, log in with two accounts in separate browsers and open `/play` in both.

## Team note on commits

The course grades individual commits on the default branch, and "If a commit is not in your name, you effectively did not write that code," so each teammate must commit their own work.

## Credits

Made by Tabshir Khandaker, Kristian Schuchman and Ryan Chan.

- **Music:** "Night Vigil" and "Ancient Rite" by Kevin MacLeod ([incompetech.com](https://incompetech.com)), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Re-encoded for the web, with short fades added at each end.
- **Boss music:** made from "Five Armies" by Kevin MacLeod ([incompetech.com](https://incompetech.com)), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), edited and layered into loops by `tools/build-boss-music-five-armies.py` (cut into a 12-bar loop, split into layers, with added war drums, snare, sub booms and a choir pad). The stun stinger and victory pieces are synthesized in code by the same script.
- **Sound effects:** website and most combat sounds generated with ElevenLabs. Check that the account's plan allows sharing them before this repo goes public. Others are from [Impact Sounds](https://kenney.nl/assets/impact-sounds), [RPG Audio](https://kenney.nl/assets/rpg-audio) and [Sci-fi Sounds](https://kenney.nl/assets/sci-fi-sounds) by Kenney, CC0. The boss and critical hit sounds are layered by `tools/build-crit-sfx.py`. The heavy attack and awakening sounds are synthesized in code by `tools/build-heavy-sfx.py` and `tools/build-awaken-sfx.py`.
- **Animals:** [Ultimate Animated Animal Pack](https://quaternius.com/packs/ultimateanimatedanimals.html) by Quaternius, CC0.
- **World:** Quaternius, Kenney, chilly_durango, Screaming Brain Studios and others. Details are in `client/public/models/LICENSES.txt` and on the `/credits` page.
- **Characters:** [Universal Base Characters](https://quaternius.itch.io/universal-base-characters) and [Modular Character Outfits - Fantasy](https://quaternius.itch.io/modular-character-outfits-fantasy) by Quaternius, [CC0](https://creativecommons.org/publicdomain/zero/1.0/). Parts were combined onto one skeleton, with polygon counts and textures reduced.
- **Animations:** [Universal Animation Library](https://quaternius.itch.io/universal-animation-library) and [Universal Animation Library 2](https://quaternius.itch.io/universal-animation-library-2) by Quaternius, CC0. Unused clips were removed and the rest compressed.
- **Weapons:** [PSX Weapon Pack](https://amos-makes.itch.io/psx-weapon-pack) by Amos and [LowPoly Fantasy Weapon Pack](https://cardinalzebra.itch.io/low-poly-fantasy-weapon-pack) by CardinalZebra, both CC0. Combined into one file, with textures reduced. See `client/public/models/LICENSES.txt`.
- **Icons:** from [game-icons.net](https://game-icons.net), by Lorc, Delapouite, Skoll, DarkZaitzev and Caro Asercion, licensed under [CC BY 3.0](https://creativecommons.org/licenses/by/3.0/). Recolored for this site.

The site's `/credits` page also lists the fonts.

## Checking weapon grips

How each weapon is held and swung is set in `client/src/game/armory.ts`. To check a change, run the Vite dev server and open `http://localhost:5173/weapon-lab.html`, then call `lab.show({ classId: 'duelist', variant: 0, animation: 'attack', at: 0.37, angle: -60 })` in the browser console. It returns how far the arms are stretched: above 1 means a hand can't reach its target. This page isn't part of the production build.

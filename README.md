# roblox-treadmill-race

A round-based elimination race. Every player picks one ball from a pool of ten, one body per player
spawns on a treadmill belt, every ball's speed decays toward the exit edge, a pickup and a per-ball
power intervene, and the last body still on the belt wins. A coin economy (chests, fusion, one Robux
chest), a ball picker, a store and an inventory sheet sit around it.

Stack: roblox-ts + Rojo + Flamework. Fusion 3 is imported by **two** controllers — the round-transition
wipe and the store — and big-ui by nothing but the theme push (`shared/ui/big-ui-theme.ts`, whose
`Typography` table the type scale is keyed by). Everything else, including the phase banner, is a
hand-built `Instance` tree; neither library is a framework to build on, so read _Toolchain notes_ before
reaching for one.

**The load-bearing mechanic is the `BALL_SPEED` reference-speed model, whose docblock sits above
`BALL_SPEED_DECAY_RATE` in [`src/shared/tuning.ts`](src/shared/tuning.ts). Read it before believing
anything else here about movement.** The belt is not a physical surface. If any document in this
repo describes it as one, that document is describing a previous version of the game.

## Layout

| Path                                                                                      | What it is                                                                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/server/services/`                                                                    | Nine services: `treadmill`, `ball-spawner`, `pickup`, `round`, `economy`, `leaderboard`, `player-data-store`, `trampoline`, `stat-board`                                                                                                                                                                                                                                       |
| `src/client/controllers/`                                                                 | Thirty-four controllers: belt scroll, marker spin, ball render, wind boost, tail wind, motion blur, pickup sprite, pickup sound, hit effect, elimination splash, decoy outline, round state, phase banner, transition wipe, picker, countdown, shop, leaderboard, payout, reward toast, chest reveal, confetti, round song, lobby song, debug keys, steering hint, stat boards |
| `src/server/powers/`                                                                      | The ten powers — pure rules plus one instance-level wrapper, deliberately a module rather than a service                                                                                                                                                                                                                                                                       |
| `src/server/{round-outcome,debug-balls,decoy-outline,elimination-signal,picker,admin}.ts` | Plain modules with specs beside the code; no Flamework, so a spec can import them                                                                                                                                                                                                                                                                                              |
| `src/shared/`                                                                             | Tag names, attribute names + defaults, remote names, gameplay constants, the economy / powers / models configs and the UI theme                                                                                                                                                                                                                                                |

## Scene ownership

**The scene fixtures are placed by hand in Studio.** `default.project.json` declares nothing under
`Workspace` on purpose: Rojo resets any instance it describes to the project file's values on each
live-sync, so a project-defined belt or spawner would snap back to a hardcoded CFrame every time you
moved it. Leaving `Workspace` childless means Rojo never touches your parts.

Four things are hand-placed and tagged: a `TreadmillBelt`, a `BallSpawner` per lane, an optional wall, and an
`EliminationZone` around the playable area. **A wall needs no tag** — it blocks balls as ordinary scene geometry, and the
only thing that ever looked for a wall tag (an inert "wall assist") was deleted in item 94. Everything else on the belt
is created by code and destroyed with the round: the ball bodies, their **unmodelled-only** markers, one
frictionless floor just above each belt's top face, the pickup pads, and the `decoy` twin. Do not
place those by hand — no service would look for them. The pickup **pad** is an invisible collider; the
sprite above it and the filled disc on the floor under it are both built per client (`PickupSpriteController`), so nothing
about how a pickup looks is in the place file.

**The three stat walls are hand-placed too, and are found by name rather than by tag.** A `Model` named `WinsBoard`,
`EliminationsBoard` or `CoinsBoard` (see `src/shared/stat-board.config.ts`) holding a part named `Cube.011` gets a
`SurfaceGui` on its two large faces — `Left`/`Right`, which are the part's local ±X because its `MeshSize` is
`11.4 x 284.7 x 380`. Nothing is placed by code and nothing is added to the project file; a session with no such models
draws nothing and says so once. `StatBoardController` logs which of the three names it found and which it did not, so a
typo in the Explorer is one line in the output rather than three blank slabs.

Connect with `npm run serve` from your own place. Do **not** open `build/game.rbxlx` for playtesting —
that is a freshly composed place with no parts in it (it exists only to prove the project file
composes).

## Running it

```powershell
npm install            # .npmrc pins legacy-peer-deps, see Toolchain notes
npm run build          # compile TypeScript to Luau in out/
npm run lint           # ESLint over src/ (legacy .eslintrc, see below)
npm run serve          # rojo serve, then connect from your place in Studio
npm test               # pretest builds the place, then jest-roblox runs the suite
npm run build:place    # compose build/game.rbxlx, proving the Rojo tree resolves
```

`npm test` is self-sufficient: its `pretest` step rebuilds TypeScript _and_ the place file, because the
runner launches a place and a stale `build/game.rbxlx` would silently test the previous build. The
`studio-cli` backend starts its own headless Studio and quits it, so an open Studio does not need
closing; a normal run is about ninety seconds.

### Toolchain notes

- **Do not put comments in `default.project.json`.** Rojo accepts JSONC, but roblox-ts reads the
  same file with a strict `JSON.parse` and aborts before compiling. Rationale for the project
  layout belongs in this README, not in that file.
- `build`/`watch` invoke `node node_modules/roblox-ts/out/CLI/cli.js` rather than `rbxtsc`. That is
  not cosmetic: `@isentinel/roblox-ts` also installs an `rbxtsc` bin, so the `.bin` shim now points
  at the fork. Calling the local `roblox-ts` CLI by path pins the compiler the code is written
  against. This is also why `roblox-ts` stays a devDependency.
- `lint` sets `ESLINT_USE_FLAT_CONFIG=false` because the repo's config is `.eslintrc`, and `jiti` is
  what lets ESLint load a TypeScript-aware legacy config. ESLint 10 removed eslintrc support
  entirely, so `eslint` is pinned to `^9`; moving to 10 means migrating to `eslint.config.js`.
- `.npmrc` sets `legacy-peer-deps=true`. `@isentinel/jest-roblox` declares an optional peer on
  `typescript >=7`, while `@typescript-eslint` requires `<6.1`; no single TypeScript version
  satisfies both, so strict peer resolution cannot succeed.
- Flamework is a compile-time transformer that keeps its own build state, and `flamework.build` is
  **merged, not rewritten** — so adding or deleting a service or controller leaves a stale
  registration unless the manifest is regenerated. Delete `flamework.build` and
  `out/tsconfig.tsbuildinfo`, then rebuild. Avoid `npm run clean` (and never delete `out/`) while a
  `rojo serve` is running: that has crashed Rojo 7.7.1 twice in this project, and an incremental
  build is enough for every other change.
- Flamework prints a `TypeScript version differs` warning (project TS vs the 5.5.3 bundled inside
  roblox-ts). It switches to the bundled version and continues; the build is unaffected.

## Fixtures you build in Studio

**You tag the part; the code writes the attributes.** Both fixtures read their attributes from the
part, and fill in any that are missing at the moment the part is bound. So a freshly tagged part
works with no Properties-panel work at all. Anything already set is left alone — override a value in
Studio and it survives re-tagging.

### Belt — any `BasePart` tagged `TreadmillBelt`

| Attribute         | Type                 | Written if absent        |
| ----------------- | -------------------- | ------------------------ |
| `BeltSpeed`       | number, studs/second | **Placeholder** 10       |
| `BeltSpeedActual` | number, studs/second | by the round, each frame |

The part must be `Anchored` with `CanCollide = true`. **Axis semantics, once, for the whole project.** The belt's long
axis is world **X** and its short axis is world **Z**, and the belt's `RightVector` is world `+X` — the along-belt axis,
_not_ the lateral one, which is the naming trap behind every direction comment in `src/`. Looking from the **front toward
the back** (view direction `+X`, up `+Y`), **positive Z is on your right (quad 1) and negative Z on your left (quad 4)**;
the belt spans both because its origin is its centreline in Z. Two frames are in use and every number in this repo says
which: the **code frame** is `PointToObjectSpace` against the belt, measured from its **geometric centre** — a 56×1×12 belt
gives code-frame X `-28 .. +28` and Z `-6 .. +6`, and every `local=` field in the logs is in it — while the **user frame**
is measured from the front edge and one side edge, with **`user-X = code-X + 28`** (so `0` is the very front edge, the belt
runs `0 .. 56`, and **reaching the back is elimination**) and **`user-Z = code-Z + 6`** (the belt runs `0 .. 12`). A ball
spawns at code-X `-23` (user-X `5`) and leaves at code-X `+28` (user-X `56`). **Boost moves a ball toward the front
(`-X`); decay moves it toward the back (`+X`, toward elimination).**

**`BeltSpeed` is a reference number, not a surface velocity, and nothing is dragged along it.** Each ball sets
its own along-belt velocity from its `BALL_SPEED` attribute every frame: `BALL_SPEED - BeltSpeed` is zero at the
start (the ball holds station), negative once decay has begun (it slides toward the back), and positive after a
pickup (it drifts toward the front). A negative `BeltSpeed` flips that comparison, so every ball at rest drifts
toward the front instead — the belt reversed without re-rotating anything.

`BeltSpeedActual` is the **visual** rate: `RoundService` ramps it from 0 to `BeltSpeed` over
`BELT_RAMP_SECONDS`, and only `BeltScrollController` reads it. The two numbers were one for one
round, and that made every ball drift forward during the ramp with no pickup involved; the reference
is therefore constant and only the effect ramps.

The one piece of real geometry the belt owns is a static, anchored, friction-0 floor the service
creates just above the belt's top face — one per belt, removed on unbind. It exists so gravity has
something to settle a ball against, and because it cannot move it cannot fight the model.

### Spawner — any `BasePart` tagged `BallSpawner`

| Attribute      | Type            | Written if absent |
| -------------- | --------------- | ----------------- |
| `KillY`        | number, world Y | derived           |
| `MaxLiveBalls` | number          | 50                |

Anchor it and turn `CanCollide` off — it is only a locator. A lane's pickups are placed at the
spawner's own local `Z`, so the part's position is both where bodies appear and where its lane runs.

`Radius`, `Enabled` and `Rate` are **retired and ignored**, not merely unread: shape and size come
from [`src/shared/shape-pool.ts`](src/shared/shape-pool.ts), and there is no timer left for a rate to
describe. A spawner carrying any of them keeps the value — nothing deletes a designer's data — and
the bind log says once that it does nothing.

`KillY` is derived rather than picked: `Workspace.FallenPartsDestroyHeight + poolMaxExtent()`, one
body-size above the engine's own floor. That keeps this service's cull strictly ahead of the
engine's so the bookkeeping is cleaned deterministically, without deleting balls early.

Bodies are `Part` spheres tagged `Ball`, created on the server only, and parented to a
`SpawnedBalls` folder in `Workspace`. The spawner itself is never reskinned or moved. A body's centre
spawns one _rotated_ half-height plus 0.5 studs above the part's origin, so its lowest point starts
0.5 studs clear and a spawn can never land inside the belt.

`KillY` is recorded per ball at spawn; with several spawners the effective cap is the smallest
`MaxLiveBalls`, because the count it describes is global. Cleanup runs every 0.5 s, and the cap is
also enforced synchronously on each spawn.

## The game loop and the debug keys

Four phases in order: `Intermission` (20 s) → `Waiting` (12 s: the ball picker for 8 s, then a 3-2-1-Start!
countdown) → `Playing` →
`PostGame` (5 s) → `Intermission`. `Playing` has **no time limit**: it ends when one competitor is
left, and that competitor is the winner. A round the player actually races is a full field, because
empty lanes are filled with bots. A competitor is eliminated by its centre leaving
the `EliminationZone`, by falling past its `KillY`, or by the cap destroying it; a whole-belt teardown
is not an elimination and notifies nobody.

Four debug keys drive it, one per phase, in phase order:

| Key | Effect                                                                                                                                                                                                         |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `1` | Force `Intermission` from any phase: belt ramp stops, simulation stops, every body is cleared, the timer re-arms                                                                                               |
| `2` | Force `Waiting`: clears, then spawns one owned competitor per player, opens the picker and fills the empty lanes with bots                                                                                     |
| `3` | Force `Playing`, with bots alongside the players' bodies. From `Playing` it restarts the competitors in place without restarting the round clock; from `PostGame` it refuses while the result is being cleared |
| `4` | Spawn bots into the **free** lanes — one per remaining slot, each with a **different** ball, refused outside `Playing`/`Waiting` and refused with a log line when the round is already at capacity (item 180)  |

The client never decides a phase: every refusal is the server's, logged with the phase that caused
it, so a key that "did nothing" says why in one line rather than looking broken. Input is ignored
when `gameProcessedEvent` is true, so typing a digit into chat does not drive the machine.

The old `SpawnBall` remote and the manual spawn key are **gone**. Bodies are created by the round —
one per player at `Waiting`, plus whatever the debug keys draw — so `4` is the way to put a second
body on the belt for a collision test, and there is no longer a rate limit to hold down.

**A round holds at most one competitor per bound spawner** (item 180). Every spawn path reads
`remainingCompetitorSlots(live, spawners)`, so players enrol first and debug bodies fill only what is
left: one player on an eight-lane belt plus `3` or `4` gives eight bodies, and pressing `4` on a full
belt logs a refusal instead of adding a ninth. `MaxLiveBalls` (50 by default) remains the only other
ceiling.

**A decoy twin is a second body, and it arrives late** (item 183). The twin is scheduled
`DECOY_SPAWN_DELAY_SECONDS` (5 s) after its parent spawns, so the opening field is exactly one
body per lane — one player + `3` on an eight-lane belt is eight bodies — and the twin appears once
the race is running. `MaxLiveBalls` (50 by default) remains the only ceiling on total bodies.

**Every body records the lane it spawned into** (`SpawnLane`), and the debug spawn fills the
**lowest free lanes**, skipping any lane that already holds a body (item 184). So a debug spawn after
the players puts no body on a player's spawn point: one player + `3` gives `lanes=1,2,3,4,5,6,7`, not a
second body at lane `0`. A body whose lane is recorded keeps that lane until it dies, so the check still
answers after the body has ridden away.

## Store, picker and inventory

The UI is hand-built `Instance`s across five screen layers with fixed draw orders
([`src/shared/ui/layers.ts`](src/shared/ui/layers.ts)). Fusion drives two controllers — the store and
the round-transition wipe — and big-ui supplies the theme tokens through the theme push; there is no
component library underneath the rest, and the phase banner is plain labels.

- **Picker** (`Waiting`, first 11 s): three offered balls, rolled on the server and stored there so the timeout
  pick refers to cards that really existed. A 10% chance upgrades the offer to the player's whole
  collection; a re-roll costs 3 coins, and a premium offer refuses one because a fresh premium roll is
  the same set.
- **Countdown** (`Waiting`, last ~3 s): the panel closes, and 3-2-1-Start! sweeps in over the frozen balls. It is
  anchored to the server's published `Playing` deadline, so a client that joins late shows the caption the clock
  says rather than starting its own timer.
- **Store and inventory** (rail tabs, visible only during `Intermission`): a coin chest at 100 coins,
  openable up to ten at a time in one save; one Robux chest whose pool is rare and above, behind a
  `PolicyService` gate; and an inventory with `Balls` and `Fusion` tabs. Fusion takes two balls and
  spends both, win or lose, and every chance shown is derived from the roll rather than written next
  to it. Each chest's prize shelf expands into a **read-only catalog** — one card per ball in that
  chest's pool, with its own probability — via `View All` or any card in the shelf; `Back` returns to
  the chest, which is where buying happens.
- **Profiles** are DataStore-backed behind a per-player session lock: every verb saves _before_ it
  reports, a failed save spends nothing, and a profile that cannot be loaded — or is locked by
  another session — goes read-only rather than retrying into it.
- **`/dev` admin** is a server-side chat command, `/dev setCoins <player> <amount>` or
  `/dev wipeData <player>`, and it is the only way to grant coins today. **It is disarmed on a live
  server until an admin types `/dev arm <token>`** — Studio arrives armed. Disarming is `/dev disarm`,
  and the session disarms itself when the admin who armed it leaves.
- **Bots** fill every empty lane at every `Waiting` entry, on Studio and on live servers alike — a round
  with two humans on an eight-lane belt starts with six bots, each racing a different ball drawn from the
  pool (`decoy_ball` included). A bot's owner id is **negative**, which is what keeps it out of the payout
  and off all three stat walls; its name comes from `shared/bot-names` (`PixelRusher`, `TurboNoodle`, …, with
  a numeric suffix past twenty). `BOTS_ENABLED` in `shared/tuning.ts` is the one switch, and `4` still
  spawns them on demand in any phase bodies can exist.

## Ball powers

**The current shape of all ten powers — the table, the rule that owns each one, the collision groups and the pickup exception —
is [`docs/powers-and-vfx.md`](docs/powers-and-vfx.md).** That document is the briefing a new chat should read first; this section
is the short version.

Every ball races with **exactly one power, fixed**. The table is [`src/shared/powers.config.ts`](src/shared/powers.config.ts) —
one entry per ball id, naming the power and its kind — and the rules are [`src/server/powers/`](src/server/powers/index.ts).

A body's power is written to a `Power` attribute at spawn, derived from the `ChosenBallId` the picker wrote, and rewritten
when the player's pick changes during `Waiting`. Everything else follows from that one attribute: the badge, the collision
group, the aura registration and the collision handler.

**The constraint that shapes all of it:** a ball's velocity is rewritten from its `BALL_SPEED` attribute every tick, so a
power is either a delta to that number, a direct write from a collision handler (safe because nothing writes between
ticks), or a change to the body the model cannot overwrite. A force, or a velocity written by a power, is erased within one
frame. `BALL_SPEED_MAX` in [`src/shared/tuning.ts`](src/shared/tuning.ts) is a safety net against a bully chain
accumulating without bound; it sits above every designed value and never binds in normal play.

| ball            | power      | kind      | what it does                                                                |
| --------------- | ---------- | --------- | --------------------------------------------------------------------------- |
| `bully_ball`    | `bully`    | collision | takes a share of the other ball's `BALL_SPEED` and keeps all of it          |
| `bouncy_ball`   | `bouncy`   | passive   | hops on the belt; the only power that never touches `BALL_SPEED`            |
| `ghost_ball`    | `ghost`    | world     | collides with walls and the belt, but not with other balls                  |
| `heavy_ball`    | `heavy`    | collision | drains more than it keeps, and loses half of what anyone else would         |
| `decoy_ball`    | `decoy`    | world     | spawns an identical twin that cannot win the round                          |
| `magnet_ball`   | `magnet`   | aura      | balls near it decay faster                                                  |
| `rocket_ball`   | `rocket`   | timed     | once per round, at a random moment, its speed snaps to a fixed boost        |
| `recycle_ball`  | `recycle`  | pickup    | takes a pickup's boost and **leaves the pickup in play** for the next taker |
| `eclipse_ball`  | `eclipse`  | timed     | for a window, every opponent's decay is multiplied                          |
| `sprinter_ball` | `sprinter` | event     | a pickup boosts it further than the standard value                          |

**Every ball destroys the pickup on first touch, except `recycle`, which is the one deliberate exception.** Consumption is
the default because a pad that survives a collection re-fires `Touched` on the ball resting on it, the boost is re-applied
every frame, and the ball can never decay off the belt — a Studio run showed one ball held for 71 seconds that way.
`recycle`'s pad is the resource the power is about, so it stays; the reason that is safe is not a guard but arithmetic:
`BALL_SPEED` is raised to the boost once and a second collection computes the same value, so the ball still decays on
schedule. `sprinter`'s higher boost is the only other difference between the pickup kinds.

### What each power is for

The table says what a power does; this says when to want it. Rarity is **not** an ordering — a common ball is the wrong
pick less often than a legendary one in the situations they are built for, and that is the point. Nothing below quotes a
magnitude: those live in the config, and a designer tuning them should read the config.

**`bully`** — _does_ move speed from whatever it touches to itself, keeping all of it.
_Right pick_ when the belt will be crowded, because the power only fires on contact and a crowded field is many contacts.
_Wrong pick_ in a lane of its own, where nothing is ever touched and the ball is plain for the whole ride.

**`bouncy`** — _does_ hop off the belt surface. It is the only power that changes nothing about `BALL_SPEED`.
_Right pick_ — none today: being airborne costs nothing and gains nothing in this model, so the hop is character rather
than advantage. This is the mechanic as built, not a verdict on what the ball should be.
_Wrong pick_ when you are racing to win, for the same reason.

**`ghost`** — _does_ make the body intangible to other balls; walls and the belt still stop it.
_Right pick_ in a field that can only hurt you, because it removes the one interaction that transfers speed away from you.
_Wrong pick_ when you are the one doing the taking, since a ghost cannot collide with anything it would want to drain.

**`heavy`** — _does_ drain more than it keeps, and halves what anyone else drains off it.
_Right pick_ wherever contact happens, because it wins the exchange from both sides — it takes more and loses less.
_Wrong pick_ in an empty lane, where the power never fires and its only remaining property is that it rides like any ball.

**`decoy`** — _does_ put a second body on the belt that looks, moves and collides like the first but can never win.
_Right pick_ in a busy field, where an extra identical body is one more thing for everyone else to react to.
_Wrong pick_ in a small one, where the twin is obvious and the only effect is that a `MaxLiveBalls` slot is gone.

**`magnet`** — _does_ make every ball near it decay faster.
_Right pick_ alongside the field, because the aura is a radius and its whole value is having somebody inside it.
_Wrong pick_ out in front, where nothing is within reach and it races as a plain ball.

**`rocket`** — _does_ snap its speed to a fixed boost once, at a moment drawn at random after the green light.
_Right pick_ in a round that lasts, because one large gift is worth more than a steady trickle and the moment has to arrive
before the race is decided.
_Wrong pick_ in a short round, where the snap can land after the result is settled.

**`recycle`** — _does_ take the standard pickup boost and leave the pad in the world, reusable by the next ball through it.
_Right pick_ in a field where pads are contested, because a pad that survives is worth more to the field than to you — and
in a round that runs long, since one pad can be taken repeatedly instead of once.
_Wrong pick_ in a lane you expect to cross alone, where keeping the pad alive denies nobody and hands the same boost you
just took to whoever follows.

**`eclipse`** — _does_ multiply every opponent's decay for a window that opens partway through the round.
_Right pick_ in a big field, because the effect applies to every opponent and its worth scales with how many there are.
_Wrong pick_ in a field of one, where the window costs the field almost nothing and the ball spends its round as a plain
one.

**`sprinter`** — _does_ take a larger boost from the same pickup.
_Right pick_ in a lane whose pads you expect to reach, since the power is only ever a bigger version of something you have
to touch.
_Wrong pick_ in a lane whose pads you will not reach, where it never fires at all.

### Collision groups — read this before debugging a collision

Every ball is moved into the **`CompetitorBall`** collision group, and a `ghost` ball into **`GhostBall`**. Balls are
therefore **no longer in `Default`**, which is a change to the scene's collision graph: belt, walls, the moving slab and
players stay in `Default` and still collide with both groups; `GhostBall` does not collide with `CompetitorBall` or with
itself. The groups are registered once, on the first spawn, by `src/server/powers/index.ts`.

### The power badge

Every body that carries a power also carries a `PowerBadge` `BillboardGui` naming it in uppercase. It is created on the
server, parented to the body (so `Destroy()` on the ball removes it), fixed-size, `AlwaysOnTop`, and floats
`POWER_BADGE_OFFSET_STUDS` above the ball's radius.

**A `decoy` twin carries all four of these too** — the `Power` attribute, the badge, the same visual (its welded mesh, or the
six face textures when it has no template) and, **only when it has no template**, the three markers (item 243) — because a
decoy that looked different would be identifiable at a glance and the power would deceive nobody. The twin does **not** go
through `spawnBall`, so it builds its own body and asks `attachBallModel` for the mesh itself, reading the ball id off its
**parent**, which is the only body that has one; the same boolean then gates its own markers, so the pair always agree. It
still has **no owner attributes**, and that absence is what makes it an orphan rather than a competitor. The attribute and
the badge are applied through `presentPower`, never `setPower`: `setPower` also fills the aura registries and connects a
`Touched` handler, so a decoy made with it would project a real `magnet` or `eclipse` aura from a body the winner rule
cannot see. The decoy's `Power` attribute is a label; every mechanic that reads one either has no state for the decoy or is
cosmetic.

### The owner's outline

A `decoy` twin is indistinguishable from a real body to everyone — that is the power. Its **owner** is the one person who
cannot tell which of two identical balls they control, so they get a red `Highlight` on the twin and nobody else does.

That asymmetry cannot be an attribute: an attribute on the body replicates to every client, which would announce the twin
to the whole server. So the client invokes `ReplicatedStorage.Remotes.DecoyOutline` — the only `RemoteFunction` in this
tree — on entry to `Playing`, and the server answers **that caller only**, returning the twin's body or `nil`. A spectator
receives `nil`, creates no `Highlight`, and keeps seeing two identical balls.

The server answers from `BallSpawnerService.decoyFor(body)`, a server-side parent → twin map. An `Instance` attribute _can_
hold a reference, but reading one back yields an `InstanceHandle` rather than a `BasePart`, the handle reads `nil` once the
body it points at is destroyed, and the link would replicate to every client — so the map is the shape that answers the
question without any of that. An `OwnerUserId` on the twin is forbidden outright: it is the field `getCompetitors()` filters
on, so it would make the twin a competitor. Every request is logged with its reason (`wrong-phase`, `no-body`, `no-decoy`,
`not-owner`), because a client's `nil` cannot say which of four things happened. The outline is destroyed when the phase
leaves `Playing` and re-requested on the next entry — the previous twin was destroyed with every other body, so a cached
answer would point at nothing.

### The debug spawn (`4`)

`4` during `Playing` spawns one competitor per free lane, each with a synthetic owner (a negative id and a name from `shared/bot-names`) — and each racing a
**different** ball. The four ids are drawn uniformly from `BALL_POOL` and are distinct within one press
([`src/server/debug-balls.ts`](src/server/debug-balls.ts)), so a single keypress exercises four powers at once. The draw is
made in `debugSpawnCompetitors` and nowhere else: `spawnBall`'s treatment of a missing `ChosenBallId` is unchanged, because
a fallback there would hand a power to the `decoy` twin, and a decoy that could project a live aura would freeze the field
from a body the winner rule cannot see.

One line names what you got, so a Studio run can be repeated rather than guessed at:

```
[Round] debug spawn: 4 competitors (PixelRusher..FrostByteX) balls=rocket_ball,magnet_ball,ghost_ball,sprinter_ball, live=5
```

The ids stream from `ChosenBallId` through `setPower`, so the badge, the collision group and the `Touched` connection all
follow automatically — nothing else had to be wired.

**`3` draws too.** `3` forces `Playing`, which is the one path into the round that skips `Waiting` — and `Waiting` is where
the picker writes a pick. Those competitors therefore had no ball id and arrived as powerless bodies. They now get drawn
ids using the same one-draw-of-`count` rule, and each is named by the existing per-body `[Picker] spawn … ball=…` line; a
`3` press does **not** print a `debug spawn:` line, because that line belongs to `4`.

### The model table

[`src/shared/models.config.ts`](src/shared/models.config.ts) maps every ball id to a model, and **every value is
`undefined` today**. Nothing reads it. It exists so a ball id added to `BALL_POOL` without a model fails the suite instead
of quietly drawing the same sphere as every other ball — see
[`src/shared/ball-tables.spec.ts`](src/shared/ball-tables.spec.ts), which cross-checks the pool, the powers and the models
in one pass.

## Studio-only acceptance checks

`npm run build` proves the code compiles and nothing else. These can only be confirmed by running the
place with your own parts:

1. Tag a belt and press `3` — the surface texture starts scrolling and reaches full speed over
   `BELT_RAMP_SECONDS`, while the ball holds station: the ramp is visual and the model's reference
   speed does not move.
2. Rotate the belt 90° in Studio — the drift direction rotates with it. Set `BeltSpeed = 0` and every
   ball rides forward instead, because nothing is subtracted from its `BALL_SPEED`.
3. Press `2` — one competitor per player appears in a lane and the picker opens with a countdown.
   Let the countdown expire and every player races their timeout pick; the panel then closes and 3-2-1-Start!
   plays over the frozen belt before `Playing` begins.
4. Press `3` with one player — `PostGame` names that player a second later. One competitor left is
   the winner, whether the round started with one or with five.
5. Press `4` — one body per bound spawner appears, each with a different power badge, and a single
   `debug spawn:` line names every id it drew.
6. Let a body's centre leave the `EliminationZone`, and separately let one fall past `KillY` — the
   body goes, its owner sees the elimination splash, and the count never exceeds the smallest
   `MaxLiveBalls`. Raise the count past that cap and the oldest body is destroyed first.
7. Spawn a `decoy_ball` — a second ball appears beside it that you cannot tell from the first: same badge, same
   visual, and the same markers (none if the ball is modelled). The decoy still cannot win the round.
8. Spawn a `ghost_ball` and a `bully_ball` — they pass through each other; both still hit the walls.
9. Spawn a `bully_ball` and a `heavy_ball` and let them touch — the heavy ball ends up faster than the
   bully, and the pair's total speed falls.
10. Watch a `rocket_ball` — its badge reads `ROCKET` and its speed jumps once, at a different moment each
    round.
11. Cross a pickup with **any** ball — the pad disappears, the log says `consumed=yes`, and no second
    `collected` line appears for the same ball.
12. Cross one with a `recycle_ball` instead — the pad is **still there**, the log says `consumed=no`, and a
    second ball through it gets the same boost. Its sprite spins once for each real collection and is still
    again afterwards, which is the only thing that distinguishes "a recycle ball just took it" from "nothing
    happened".
13. Spawn a ball whose id has a template in `ServerStorage.BallModels` — it draws the mesh and has **no**
    poles or ring; spawn one whose template is absent from the folder — the log warns
    `[Spawner] model: no "…" in ServerStorage.BallModels` and the body draws its sphere **with** all three
    markers, still spinning.
14. Name three models `WinsBoard`, `EliminationsBoard` and `CoinsBoard`, each holding a part named `Cube.011`, and
    start a session — each slab shows its caption on both large faces within fifteen seconds, laid out as a table:
    **three column headings** (`RANK`, `PLAYER`, and the board's own name) over **up to five rows** of rank, name and
    number. The coins wall is ranked highest-first, your own row is highlighted, nothing overlaps at any font size, and
    nothing is clickable. Rename one model and reload: the log names the unmapped model instead of silently drawing two
    boards.

## Deliberately absent

**This list is the short version; [`docs/powers-and-vfx.md`](docs/powers-and-vfx.md) §8 is the one read from source.** Each line
below was rejected or deferred on purpose, not forgotten — do not offer to add it.

**No global / all-time leaderboard.** The three stat walls rank the players **in this server session**, and the two counts
that are not coins (`wins`, `eliminationsCaused`) are **in memory**: they start at zero when the server starts and are lost
when it stops. There is no ordered DataStore, no cross-server ranking and no lifetime total — `Profile` carries coins, owned
balls, purchases and two reward timestamps and nothing else. Adding lifetime totals is a profile change (two optional-on-disk
fields plus a writer in the payout path) and a global board is a second DataStore; neither is built, and `HANDOFF.md` item 244
records the exact edit list.

**No mesh as the physics body** — every ball's body is still a `Part` sphere. The per-ball meshes are _visual_: templates in
`ServerStorage.BallModels`, welded to the body with `WeldConstraint` and made inert (`CanCollide = false`, `Massless = true`),
then cloned into the client's phantom so they roll. The body's `Size`, collision group, tag, attributes and `Position` are
untouched, and a ball whose template is missing draws its textured sphere and says so once in the log.
No client prediction of **state**: the server owns the velocity and every client sees the
result a round trip later. The one exception is cosmetic - `ball-render-controller` draws the local player's own ball up
to `PREDICTION_LAG_SECONDS` of steering ahead of the server and eases it back, so thumb-to-ball is not a round trip. Audio is **six one-shot UI sounds, one round song and two lobby songs** and nothing else — a button press, a
granted purchase, a coin earn, a ball leaving the belt, a ball-ball hit, and a pickup that actually raised a ball's speed
(`src/shared/sounds.config.ts`) — with no ambience and nothing positional. The two songs are the only sounds with a lifecycle
rather than an event. The round song fades in over two seconds **starting with the 3-2-1 countdown**, loops `0:00 → 1:27` once and then
`0:05 → 1:27` for ever (the intro is **not** part of the loop, which is why it is `Looped = false` and a playhead wrap in
`src/shared/ui/song.ts`), and fades out over two seconds when the phase ends — so its tail runs about two seconds into
`PostGame` rather than stopping dead on the frame the round ends, which is the closest a fade can get when the round's end is
not predictable. The lobby song fills `Intermission` and `Waiting`: one of two clips at random, started at a random offset,
fading in over three seconds, kept playing untouched across the `Intermission → Waiting` change, and faded out over three
seconds so that it is already silent at the gun. It loops `0 → length − 5`, so the clip's last five seconds are never heard
and its opening is heard on every pass after the first, and the first pass is at least ten seconds long — a clip too short to
honour both rules is skipped and logged rather than played badly. The elimination sound is heard only by the player whose ball landed the last
touch on the body that left (or by nobody, if nothing touched it), because the sound means _you_ put that body out. The
hit sound plays on every hit burst the client is told about. Three of them are throttled and with separate slots, so a
hit right after an elimination is still heard: the elimination and the hit at one start per half second, and the pickup at
one per 0.3 s — because a `recycle` ball resting on its surviving pad re-touches it every few milliseconds and re-raises
its decayed speed each time, which without an interval is a buzz rather than a sound. A click, a grant and a coin earn play
every time.
Volume and pitch are per sound in `SOUND_TUNING` next to the ids — the hit is deliberately the quietest, the pickup sits
just above it, and the three songs are quieter still because they are beds — and they are applied when each `Sound` is built, not per
play. A song's row is also the level its fade ramps _to_, which is why a missing row would make it ramp to `1`. No camera work.
**The VFX are five families, and none of them is a world aura:** the power badge, the decoy owner's outline, a ball-ball hit
burst — one clone of the Studio asset `ReplicatedStorage.assets.vfx.hitEffect`, resolved by recursive name, built on each client
at the contact midpoint and destroyed by `Debris` — two per-ball trails (`windBoost` while a ball is at or above belt speed,
`tailWind` while it is in regular motion), the ball phantom that draws each body's spinning skin — its six face textures on an
unmodelled ball, a clone of its welded mesh on a modelled one — (with a pickup sprite and ring
per pad, both built per client), and one arena-wide `motionBlur` overlay: a single clone of
`ReplicatedStorage.assets.vfx.motionBlur` placed at the `EliminationZone`, alive only during `Playing`, with every emitter's `Rate`
ramped from 0 to its authored value over half a second and back down again when the phase leaves. **Two of those families are not
controllers at all** — the badge is built server-side in
[`src/server/powers/index.ts`](src/server/powers/index.ts) and parented to the ball, and the hit burst's _remote_ is created by
`RoundService`. The 2D overlays (elimination splash, countdown, payout, reward toast, chest reveal and its confetti, banner,
leaderboard, picker, wipe) are a separate family: they are `ScreenGui` content, positioned by
[`src/shared/ui/layers.ts`](src/shared/ui/layers.ts), and none of them is in `Workspace`. No per-power aura, because a `magnet` or
`eclipse` aura is a radius in a server-side registry and draws nothing — and no periodic `ghost` toggle. **The full inventory, with
each effect's trigger, asset, home, lifecycle and the trap that breaks it, is
[`docs/powers-and-vfx.md`](docs/powers-and-vfx.md) §6.** No in-round coin
earn path: coins start at 500, are spent by a chest or the picker's re-roll, and are granted only
through `/dev`.

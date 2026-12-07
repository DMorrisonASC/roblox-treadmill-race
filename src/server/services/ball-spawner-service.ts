import { CollectionService, Players, ReplicatedStorage, RunService, ServerStorage, Workspace } from "@rbxts/services";
import { OnStart, Service } from "@flamework/core";
import {
	BALL_SPEED_ATTRIBUTE,
	BELT_SPEED_ATTRIBUTE,
	DEFAULT_BELT_SPEED,
	DEFAULT_MAX_LIVE_BALLS,
	BOOSTED_ATTRIBUTE,
	TAIL_WIND_ATTRIBUTE,
	MARKER_LOCAL_POSITION_ATTRIBUTE,
	MARKER_LOCAL_RIGHT_ATTRIBUTE,
	MARKER_LOCAL_UP_ATTRIBUTE,
	OWNER_DISPLAY_NAME_ATTRIBUTE,
	AVATAR_USER_ID_ATTRIBUTE,
	OWNER_USER_ID_ATTRIBUTE,
	hasOwnerIdentity,
	SPAWN_LANE_ATTRIBUTE,
	CHOSEN_BALL_ID_ATTRIBUTE,
	chosenBallIdOf,
	SPAWNER_KILL_Y_ATTRIBUTE,
	SPAWNER_MAX_LIVE_BALLS_ATTRIBUTE,
	POWER_ATTRIBUTE,
	SPRINTER_AFTERIMAGE_ATTRIBUTE,
	GHOST_ACTIVE_ATTRIBUTE,
} from "shared/attributes";
import { powerForBallId } from "shared/powers.config";
import { colorForBall } from "shared/ball-color";
import { BALL_MODELS, BALL_MODEL_FOLDER_NAME, modelTemplateNameFor } from "shared/models.config";
import {
	BALL_GROUP,
	collisionGroupFor,
	DECOY_OFFSET_STUDS,
	forgetBall as forgetBallPower,
	GHOST_GROUP,
	onRoundActive,
	presentPower,
	setPower,
	setRoundActive as setPowersRoundActive,
	spawnsDecoy,
	tickDelta,
} from "server/powers";
import { ghostActiveAt, GHOST_CYCLE_ENABLED } from "shared/config/ghost.config";

import {
	pickPoolEntry,
	poolMaxExtent,
	randomSpawnRotation,
	rotatedHalfHeight,
	ShapePoolEntry,
} from "shared/shape-pool";
import { TAGS } from "shared/tags";
import {
	BALL_SPEED_DECAY_RATE,
	BALL_SPEED_MAX,
	BALL_SPEED_MIN,
	BALL_SPEED_START,
	BALL_SPEED_START_JITTER,
	BALL_COLOR_FALLBACK,
	BALL_PHYSICAL_DENSITY,
	BALL_PHYSICAL_ELASTICITY,
	BALL_PHYSICAL_FRICTION,
	BALL_TEXTURE_ASSET,
	BALL_TEXTURE_OFFSET_RANGE,
	BALL_TEXTURE_OFFSET_RANGE_V,
	BALL_MODEL_NAME,
	BOOST_HYSTERESIS,
	DECOY_SPAWN_DELAY_SECONDS,
	TAIL_WIND_MIN_BALL_SPEED,
	STEER_SPEED,
	SLOW_DRAIN_RATE,
	JUMP_IMPULSE,
	JUMP_COOLDOWN_SECONDS,
	SWAY_AMPLITUDE,
	SWAY_FREQUENCY_HZ,
	SWAY_FREQUENCY_JITTER,
	SWAY_PHASE_JITTER,
	SWAY_TRACK_SECONDS,
} from "shared/tuning";
import { JUMP_REMOTE_NAME, REMOTES_FOLDER_NAME, STEER_AXIS_REMOTE_NAME } from "shared/remotes";
import { forgetLateralShove, lateralShoveFor } from "server/lateral-shove";
import { TreadmillService } from "./treadmill-service";

const BALL_PHYSICAL_PROPERTIES = new PhysicalProperties(
	BALL_PHYSICAL_DENSITY,
	BALL_PHYSICAL_FRICTION,
	BALL_PHYSICAL_ELASTICITY,
);

/**
 * Three-decimal rounding instead of `string.format`: these numbers span `0.001`-scale local offsets
 * to `500`-scale kill planes, and a fixed decimal count either hides the small ones or pads the
 * large ones. Three decimals keeps `0.05` readable and rounds float noise like `0.5000000001` to
 * `0.5`, which is what makes two log lines comparable by eye.
 */
function formatNumber(value: number): string {
	return tostring(math.round(value * 1000) / 1000);
}

/** A `Vector3` as `(x, y, z)` on one line, so a vector stays greppable instead of wrapping. */
function formatVector(value: Vector3): string {
	return `(${formatNumber(value.X)}, ${formatNumber(value.Y)}, ${formatNumber(value.Z)})`;
}

/**
 * The owner a spawned body competes for.
 *
 * `userId` is the identity and may be negative for a synthetic debug owner; `displayName` is only for the
 * log and a later results screen. Both are written onto the body as attributes at creation, which is the
 * one moment they cannot be forgotten - see `spawnBall`.
 *
 * Declared at module scope rather than inside the class: it is a data shape, and `RoundService` names it in
 * its own signatures. An interface nested in a class is not visible to another file at all.
 */
export interface BallOwner {
	readonly userId: number;
	readonly displayName: string;
	/**
	 * The ball this competitor races as, when a round picked one.
	 *
	 * **Absent for a player who never picked, and for the `decoy` twin.** The attribute is written only when the value
	 * exists, because an empty string is a *value* — it would read as "this body races as nothing", which is a different
	 * statement from "nobody picked for this body".
	 *
	 * **Present for a synthetic debug owner**, which does not pass through the picker: `RoundService.debugSpawnCompetitors`
	 * draws a distinct id per body so a Studio session can exercise several powers in one press. That draw is the debug
	 * path's own; it is *not* a fallback inside `spawnBall`, because a fallback would also hand a power to the decoy.
	 */
	readonly chosenBallId?: string;
}

/** Every `NormalId`, in enum order. Used to paint all six faces of a spawned body. */
const TEXTURE_FACES: ReadonlyArray<Enum.NormalId> = [
	Enum.NormalId.Right,
	Enum.NormalId.Top,
	Enum.NormalId.Back,
	Enum.NormalId.Left,
	Enum.NormalId.Bottom,
	Enum.NormalId.Front,
];

/**
 * TEMPORARY INSTRUMENTATION. How many spawned bodies log their texture creation.
 *
 * Bodies spawn continuously at `Rate` per second, six textures each; logging all of them would bury
 * the belt lines that are the actual subject of this round. Three is the smallest count that can show
 * a repeat (so "deterministic failure" and "first-one-only failure" are distinguishable) and it
 * covers the first run of the stream. Failures past this cap still warn — see `attachBallTexture`.
 */
const BALL_TEXTURE_LOG_LIMIT = 3;

/**
 * How long to wait for `ServerStorage.BallModels` before giving up and saying so; the tree's bounded-wait convention
 * (item 13).
 *
 * **A service, not a replicated instance, so the wait is for the *folder* rather than for replication.** `ServerStorage`
 * exists the moment the server does; a folder inside it either was authored in the scene or was not. The wait is kept
 * anyway because the lookup happens in `onStart`, and `onStart` is not always the first thing a server runs — a Rojo-served
 * place adds the scene's nodes while scripts are already starting, which is the same race every other bounded wait in this
 * tree exists for.
 */
const BALL_MODEL_FOLDER_WAIT_SECONDS = 5;

/** How many missing-template warnings a session may print, so one absent folder cannot bury the log at spawn rate. */
const BALL_MODEL_WARN_LIMIT = 12;

/**
 * **Placeholder.** Pole marker diameter as a fraction of the ball's radius.
 *
 * Arithmetic: a ball of radius 0.5 gets a marker `0.5 × 0.3 = 0.15` studs across, centred on the
 * surface so half of it protrudes — a 0.075-stud bump. Small enough not to read as a different object,
 * large enough to see at a normal camera distance. Larger (0.5) would make the ball look like a
 * sputnik; much smaller and it disappears against the ball's own silhouette at the far end of the belt.
 */
const MARKER_POLE_SIZE_FRACTION = 0.3;

/**
 * **Placeholder.** Thickness of the equatorial ring along its own axis, in studs.
 *
 * This is the `Size.X` of the `Cylinder` part, i.e. the axis length — see `attachBallMarkers` for why
 * a cylinder's size axes are not the intuitive ones. 0.1 studs is a flat band: thick enough to have
 * a visible edge as it turns, thin enough that it never reads as a second ball.
 */
const MARKER_RING_THICKNESS = 0.1;

/**
 * **Placeholder.** Ring diameter as a multiple of the ball's diameter.
 *
 * 2.1 × radius is 1.05× the ball's diameter for the placeholder 0.5 radius, so the band clears the
 * surface by 0.025 studs all round. Slightly over 1 so the ring is never swallowed by z-fighting with
 * the ball's own surface; much higher and it looks like a hula hoop rather than a band painted on.
 */
const MARKER_RING_OVERSIZE = 2.1;

/*
 * The markers have no colours of their own any more (item 226). They take the ball's `Color`, so the one thing a viewer can
 * see at 300 studs - two Neon dots and a Neon band - says *which ball* this is instead of saying "some ball, made by this
 * game". The old pair was a fixed red/blue, deliberately different hues so the band could be told from the poles; that
 * distinction is now carried by shape and by Neon-against-Plastic brightness rather than by hue, and it is the trade this
 * round makes: **identity at distance over internal contrast**. A screenshot decides whether it was the right way round.
 */

/**
 * Half of a body's largest dimension, used only as the "how close is another body" radius.
 *
 * This is not the object's true radius and does not claim to be: the only consumer is the diagnostic
 * occupancy count, which asks a deliberately crude "is something in this lane" question. Using the
 * largest extent means a long body reports a lane wider than its real cross-section, which errs
 * toward counting a neighbour — the direction that makes a stacking problem visible rather than
 * hiding it.
 */
function laneRadius(size: Vector3): number {
	return math.max(size.X, size.Y, size.Z) / 2;
}

/**
 * Cleanup cadence. Every 0.5 s a single loop walks the live-ball list once: kill-plane cull, then
 * cap enforcement. Per-frame per-ball work (a Heartbeat loop touching every ball) would cost
 * nothing at 50 balls and everything at 5000, and the visible difference between a ball being
 * culled after 0 s and after 0.5 s is nil — it is already below the kill plane at that point.
 * The cap is additionally enforced synchronously on every spawn so the live count cannot overshoot
 * between cleanup passes.
 */
const CLEANUP_INTERVAL_SECONDS = 0.5;

/**
 * **Placeholder.** Horizontal speed below which `holdBodies` treats a body as at rest, in studs/second (item 198).
 *
 * `1e-3` is far below anything the eye can see (a stud every thousand seconds) and far above the contact solver's residual on a
 * body resting on the slab, which the `spin-probe` log reports as `~0.003`. It exists so the hold stops writing velocity the
 * moment a body has settled, instead of replicating the same near-zero vector for the rest of the phase.
 */
const HOLD_VELOCITY_EPSILON = 1e-3;

/**
 * Gap between the bottom of a spawned ball and the spawner's own origin Y, in studs. The ball's
 * *centre* is placed at `Radius + clearance` above the spawner, so its lowest point starts
 * `clearance` studs above the spawner origin: enough to avoid spawning inside the belt it is
 * dropped onto (spawn-inside-geometry is the classic cause of a ball being flung, not dropped).
 */
const BALL_SPAWN_CLEARANCE_STUDS = 0.5;

/**
 * Consecutive failures before an already-reported spawner error repeats.
 *
 * Was "50 ticks = 5 s" when failures were counted per stream tick. With the stream gone there is one
 * attempt per spawner per Play session, so this counter now only ever reaches 1 and the repeat branch
 * is unreachable in practice — kept because `reportFailure` is shared and a later round that
 * reintroduces timing would otherwise have to reinvent the throttle.
 */
const FAILURE_REMINDER_EVERY = 50;

/**
 * TEMPORARY INSTRUMENTATION — see the docblock on `BallSpawnerService`.
 *
 * How many balls get a full three-line lifecycle in the log. 20 is an analysis budget, not a
 * service limit: three balls is enough to see one ride, one leave, and one possible anomaly at each
 * stage, and twenty is enough to cover a stream's start, its steady state, and the first couple of
 * cap-evictions — with room for a few balls that never report (spawned above the belt, culled
 * early). At `Rate = 2` that is 10 s of stream, which is one Studio run. Above the cap, balls still
 * spawn exactly as before; they are only silent.
 */
const BALL_LOG_LIMIT = 20;

/**
 * TEMPORARY INSTRUMENTATION. How often tracked balls are inspected, in seconds.
 *
 * This is deliberately faster than the 0.5 s cleanup pass, because "first motion" is a one-shot
 * event that must not be missed: at `BeltSpeed = 10` a ball on a 24-stud belt crosses it in 2.4 s,
 * and a 0.5 s sample would quantise the observed pickup time so coarsely that "riding" and
 * "accelerating very slowly" would look identical. 0.1 s matches `STREAM_TICK_SECONDS`, so the
 * observation cost is the same order as spawning, and it is read-only.
 */
const BALL_OBSERVE_SECONDS = 0.1;

/**
 * TEMPORARY INSTRUMENTATION. Seconds after spawn at which each body reports its spin state, once.
 *
 * Two seconds is chosen against the belt ramp rather than against nothing: `BELT_RAMP_SECONDS` is 3, so
 * at 2 s the belt is at roughly two thirds of `BeltSpeed` and the body has had time to be picked up
 * and to settle into rolling or sliding. Sampling at 0.5 s would catch bodies still falling; sampling
 * after 3 s would report the steady state but miss the difference between "never spun" and "spun and
 * decayed".
 *
 * Once per body, not on a cadence: the question this answers is binary — is the belt physically
 * spinning the body at all — and a cadence would bury the other lines in the same way the texture
 * instrumentation was capped for.
 */
const SPIN_PROBE_SECONDS = 2;

/**
 * TEMPORARY INSTRUMENTATION. Cadence of the rolling sample for ball #1, in seconds.
 *
 * 0.5 s is the same cadence as cleanup and belt-length/velocity gives ~5 samples across a 2.4 s
 * traverse, which is enough to distinguish monotonic acceleration (riding) from a velocity that
 * stays near zero while the ball is stationary in world space (sliding), and to spot oscillation.
 * Faster would multiply lines without adding shapes; slower would let a slide look like a ride for
 * the length of the belt.
 */
const BALL_SAMPLE_SECONDS = 0.5;

/**
 * TEMPORARY INSTRUMENTATION. A ball is "in motion" when its velocity magnitude exceeds this
 * fraction of the belt's speed.
 *
 * The derivation the brief asks for: if a ball is riding, friction should bring it to belt speed
 * within roughly one radius of travel, i.e. `Radius / |BeltSpeed|` seconds — 0.05 s at the
 * placeholders (0.5 studs, 10 studs/s). Any threshold below full belt speed and above
 * solver/settling noise therefore counts as "it moved", so 10% of belt speed is generous enough to
 * fire on the first observation after contact without firing on sub-stud/s jitter.
 */
const FIRST_MOTION_BELT_SPEED_FRACTION = 0.1;

/**
 * TEMPORARY INSTRUMENTATION. Absolute floor for the first-motion threshold, in studs/second.
 *
 * Without it, `BeltSpeed = 0` would set the threshold to 0 and every ball would report "motion" the
 * instant gravity gave it any velocity at all, which is a different event from being dragged. 0.5
 * studs/s is well below the placeholders' 1 stud/s threshold and well above physics jitter.
 */
const FIRST_MOTION_FLOOR_STUDS_PER_SECOND = 0.5;

/**
 * TEMPORARY INSTRUMENTATION. Extra radius, in studs, added to one ball diameter when deciding
 * whether another ball is "in the spawn lane".
 *
 * `2 * Radius` is the touching distance between two ball centres, so a count taken at exactly that
 * distance would miss a pair that is one solver step apart. 0.25 studs is half the placeholder
 * radius: large enough that a ball still falling through the spawn point registers, small enough
 * that a ball already resting on the belt below the spawner (`2.05` studs away vertically in the
 * observed scene) does not. The value is a `Placeholder`, and the log prints the actual threshold so
 * a run cannot be misread against a different radius.
 */
const OCCUPANCY_MARGIN_STUDS = 0.25;

/**
 * TEMPORARY INSTRUMENTATION. Per-ball state for the three-line lifecycle.
 *
 * `belt` is resolved once, at spawn, and named in the spawn line: a ball is measured against exactly
 * one belt, so a scene with two belts can never silently attribute a departure to the wrong one. If
 * the resolved belt is destroyed mid-flight the observation is abandoned rather than re-resolved,
 * because re-resolving would move the reference frame halfway through a measurement.
 */
interface BallObservation {
	id: number;
	spawnedAt: number;
	spawnPosition: Vector3;
	belt: BasePart | undefined;
	firstMotionLogged: boolean;
	leaveLogged: boolean;
	anomalyReported: boolean;
	/** TEMPORARY INSTRUMENTATION. `Touched` events seen since spawn; reported once, at first motion. */
	touchedCount: number;
	touchedConnection: RBXScriptConnection | undefined;
	/** TEMPORARY INSTRUMENTATION. Whether the one-shot spin probe has printed for this body. */
	spinProbeLogged: boolean;
}

/**
 * A spawner's spawn failure, kept so repeated failures degrade into a periodic reminder instead of
 * one warning per tick. `message` is the latest error, not the first — an error that changes shape
 * is more interesting than one that repeats.
 */
interface SpawnerFailure {
	count: number;
	message: string;
}

/**
 * Server-authoritative ball factory driven by parts tagged `BallSpawner`.
 *
 * ## TEMPORARY INSTRUMENTATION — read before touching
 *
 * Added by the "why do balls stack, and why do some never recover belt speed?" diagnostic prompt.
 * This is the second such round; the first ("why do balls leave the belt, and from which end?")
 * established that some balls ride at `BeltSpeed` and some slide backward off the `-RightVector`
 * edge, and left five questions the first log could not answer:
 *
 *  1. **Ownership.** Is each ball `server`-owned or client-owned at spawn, at first motion, and at
 *     leave? A client-owned ball that never receives the belt's `NotReplicated` surface velocity
 *     would be simulated resting on a stationary surface, which would explain a ball that never
 *     recovers belt speed after a backward kick.
 *  2. **Lane occupancy.** At the moment of each spawn, is another `Ball` already within
 *     `2 * Radius + OCCUPANCY_MARGIN_STUDS` of the spawn point? If every wave spawns into a lane
 *     whose previous ball has not cleared, the waves collide by construction.
 *  3. **Spawner phase.** Do the bound spawners share one accumulator or hold one each? A shared
 *     accumulator would be a bug; independent accumulators fed identical `dt` stay in perfect
 *     lockstep by arithmetic alone.
 *  4. **Cap destruction.** When `MaxLiveBalls` destroys a ball, was that ball still over the belt
 *     footprint? A ball destroyed while riding means the game's "elimination" is the cap, not
 *     physics.
 *  5. **The collision.** How many `Touched` events does each ball see in its first second? One
 *     integer per ball, reported once, to confirm or refute a stacking-driven momentum split.
 *
 * Round 2 also turned up a measurement worth stating up front, because it reframes the hypothesis:
 * from the round-1 log, a ball falling from spawn covers 2.045 studs in 1.459 s, where free fall takes
 * 0.144 s, and its velocity at first motion is 10–14% of what free fall predicts. The balls are not
 * "asleep for half a second and then falling normally" — they are being stepped at roughly a tenth of
 * real time throughout. Whatever the fix is, spawn clearance alone would leave a ball still hanging in
 * the air, so the `touches` count and the sample series matter as much as the occupancy count.
 *
 * Nothing here changes behaviour. Balls are created with the same size, material, position, and
 * zero initial velocity as before; no `SetNetworkOwner`, no `WakeUp`, no velocity write, no change to
 * `Rate`, spawn height, friction, or cap. The instrumentation only reads, plus one `Touched`
 * connection per logged ball that it disconnects as soon as the count is reported.
 *
 * ## The one boundary this crosses, and why it is acceptable here
 *
 * This service is documented as knowing nothing about the treadmill. The leave detection breaks that
 * on purpose: "which side of the belt did it leave" cannot be answered without a belt's `CFrame` and
 * `Size`, so `resolveBeltFor` looks up tagged `TreadmillBelt` parts read-only. The alternative —
 * putting the measurement in `TreadmillService` — would make the belt know about balls instead, and
 * would split one ball's three-line lifecycle across two files with two id schemes. The belt is named
 * in every spawn line, so the coupling is visible in the log rather than hidden, and it disappears
 * with the instrumentation.
 *
 * ## Log shapes
 *
 * `[Spawner]` for service-level lines, `[Ball:<id>]` for a ball's lifecycle. Three lifecycle lines
 * per ball at most — spawn, first motion, leave — plus at most one anomaly `warn` (a ball that goes
 * below the belt without ever crossing an edge). The rolling sample is a fourth line but only for
 * ball #1, and only every `BALL_SAMPLE_SECONDS`. `warn` is reserved for genuine anomalies; a clean
 * run with one belt and one spawner should print none.
 *
 * The spawner part is a pure locator: the service reads its position and its attributes and
 * creates balls as children of a `SpawnedBalls` folder in `Workspace`. It never moves, resizes or
 * reskins the locator, and it knows nothing about belts or rounds.
 *
 * ## Why balls are created on the server only
 *
 * **Nothing but `RoundService` asks for a body.** There is no client-facing spawn request any more: the
 * old `1` key spawned from here and is now the round's `Waiting` key, which is why the ghost ball in the
 * 21:20 log existed at all — it was created here, unknown to the round, and survived a teardown that
 * only destroys bodies the round knows about. A single creation path is the whole point of
 * "server-authoritative" here, and it is also the only way the owner contract can hold: every body has an
 * owner because the round is the only thing that makes one.
 *
 * ## Cap semantics
 *
 * `MaxLiveBalls` lives on the spawner, but the count it describes is global — a ball is a ball no
 * matter which locator made it. With several spawners the effective cap is the *smallest*
 * `MaxLiveBalls` among them, which is the only rule that keeps every spawner's stated limit
 * truthful. With the single spawner this slice ships, the distinction never shows up.
 *
 * ## `KillY` semantics
 *
 * Each ball records the kill plane of the spawner that made it. Changing `KillY` therefore applies
 * to balls spawned afterwards and leaves already-falling balls on their old plane; the alternative
 * (one global plane recomputed every pass) would make a mid-flight edit retroactively delete balls
 * the designer was still watching.
 *
 * The value itself is derived, not chosen — `deriveKillY` explains the arithmetic.
 *
 * ## Where the attributes come from
 *
 * Nothing here requires a hand-set attribute. `ensureDerivedAttributes` fills in whatever is absent
 * at bind, so tagging a part is sufficient on its own; anything already set in Studio wins and is
 * never overwritten. The reasoning for that, and the decision it reversed, is at the top of
 * `shared/attributes.ts`.
 */
@Service()
export class BallSpawnerService implements OnStart {
	/**
	 * Injected for the belt readings the reference-speed model needs, and for nothing else now.
	 *
	 * `getReferenceBeltSpeed`, `getBeltRightVector` and `getBeltFrame` are the three reads `stepBallSpeeds` makes. The
	 * belt is otherwise reached through the tag (`nearestBeltTo`, `resolveBeltFor`), and that stays — those lookups answer
	 * "where is the surface under this ball", which is per-ball and positional. Speed is different: `setBeltSpeed` writes
	 * one number on `TreadmillService` that covers every bound belt, so a tag lookup could only ever recover the
	 * designer's attribute, never the value the ramp has driven the constraint to. This is the smallest way to read that
	 * number, and `TreadmillService` does not import this file, so there is no cycle.
	 *
	 * **`getEffectiveBeltSpeed` used to be the fourth read, and both were deleted in item 92** along with the handler that
	 * was their only caller. Nothing in this file asks for the ramped speed any more: the model reads the *reference*
	 * number on purpose, so a ball's `RELATIVE_SPEED` is a fact about the round rather than about the ramp.
	 */
	constructor(private readonly treadmill: TreadmillService) {}

	private readonly spawners = new Set<BasePart>();

	/**
	 * The same spawners, in bind order, so "lane `i`" means one thing.
	 *
	 * `Set` iteration order over instance keys is not a language guarantee — it happens to be insertion
	 * order for a Lua table with reference keys until a rehash moves things around. A round assigns
	 * competitors to lanes by position, and a lane that silently swaps spawners between rounds makes the
	 * spawn log a lie about which lane a body came from. Maintaining an array alongside the set costs one
	 * push and one filter per bind/unbind and makes the mapping stated rather than incidental.
	 */
	private readonly spawnerLanes = new Array<BasePart>();

	/** Spawn order, oldest first — the order the cap evicts in. */
	private liveBalls = new Array<BasePart>();
	private readonly ballKillY = new Map<BasePart, number>();

	/**
	 * Which decoy a body spawned: **parent -> twin**, for the `decoy` power.
	 *
	 * ## Why a map rather than an attribute on the body
	 *
	 * An attribute *can* hold an instance reference — `SetAttributeValue` accepts an `Instance` and `AttributeValue` carries
	 * an `InstanceHandle` — so this was a real choice rather than a forced one. Three things decided it:
	 *
	 * - **The read side is not the write side.** `GetAttribute` returns `AttributeValue`, whose instance member is
	 *   `InstanceHandle`, not `BasePart`: every read would need an unchecked assertion to reach `.Parent`, and nothing in the
	 *   type would prove the handle still points at a live body.
	 * - **A handle to a destroyed instance reads back as `nil`**, which silently erases the link at exactly the moment this
	 *   map has to answer a question about it — a parent culled while its twin is still on the belt.
	 * - **It would replicate.** The link is server-only information; a client that could read it would not need the
	 *   `DecoyOutline` request to be refused at all.
	 *
	 * **An `OwnerUserId` on the decoy was rejected for a different reason:** that is the field `getCompetitors()` filters
	 * on, so writing it would make the twin a competitor and change the winner rule. The link has to live somewhere that is
	 * not the body's identity.
	 *
	 * Cleared in both death paths — the parent's and the twin's — so its size tracks the live set like every other map in
	 * this file. It is tiny (one entry per `decoy` competitor, so at most one per lane) and the reverse scan in
	 * `forgetDecoy` costs nothing at that size.
	 *
	 * **A parent's death takes the twin with it (item 148)**, and that is the difference between this and `decoyIdentities`
	 * below: the link is a record of a *pair*, so it has no meaning once either half is gone, while the identity is a fact
	 * about a body that is still on the belt.
	 */
	private readonly decoysByParent = new Map<BasePart, BasePart>();

	/**
	 * The identity a twin answers with, **copied from its parent at spawn**.
	 *
	 * ## Why the twin remembers this instead of walking `decoysByParent` at read time
	 *
	 * The leaderboard asks "who does this body represent" once per body per second, and the honest answer for a twin is *its
	 * parent's* identity — the twin carries no owner attributes at all, by design. Reading that out of `decoysByParent` needs a
	 * reverse scan of the link on every read, and a scan is the thing item 129 already called the cheaper of two evils only
	 * because it was the only option at the time.
	 *
	 * **Item 129's argument for the copy has since expired, and the copy is kept for a different reason.** It was: the link is
	 * deleted the moment the parent dies, so a reverse lookup would publish the leftover twin as `Decoy B7`. There is no
	 * leftover twin any more — item 148 destroys it with its parent — so the case that motivated the copy cannot happen. What
	 * remains is the plain one: the twin has no owner attributes, so *something* has to answer with its parent's pair for as
	 * long as the twin is on the belt, and a `{userId, name}` snapshot taken at spawn answers in one map read instead of a
	 * scan. It is also immune to the "second index disagrees with the first" hazard `forgetDecoy` warns about, because it is
	 * not an index of the link at all — it is a snapshot of an attribute pair.
	 *
	 * Cleared when the **twin** dies (`forgetDecoy` with the twin as the argument). When a *parent* dies the entry is left
	 * alone and cleared by the twin's own cleanup pass, because deleting it there would be a second writer for a map that has
	 * one, and a dead body is not asked for the name of anything.
	 */
	private readonly decoyIdentities = new Map<BasePart, { userId: number; name: string }>();

	/**
	 * **The player's lateral axis, keyed by `UserId`** (item 220).
	 *
	 * Keyed by *who* rather than by *which body* on purpose: the axis is a fact about the player, it outlives every body they
	 * spawn, and it is read at tick time from the body's `OwnerUserId`. A map keyed by body would need seeding at spawn,
	 * copying on a decoy and deleting on all four death paths - which is exactly the bookkeeping the deleted sway map carried,
	 * and the reason this one has none.
	 *
	 * `lateral` and `slow` are each `-1 .. 1`, `0` for "no key held", both written by the `SteerAxis` remote's handler and
	 * removed on `PlayerRemoving`. **One entry per player holding two numbers** (item 222): two maps would be two deletes to
	 * keep in step for one player's input, and a reader would have to ask both to answer "is anything held".
	 */
	private readonly steerAxes = new Map<number, { lateral: number; slow: number }>();

	/**
	 * When this player last had a jump accepted, on `os.clock()` (item 222).
	 *
	 * The cooldown's whole state. Kept on the server because the server is the authority: a client that spams the remote is
	 * refused here, silently, and a client-side guard would put the only rate limit on the side of the wire a hack can delete.
	 *
	 * **Not cleared at `setRoundActive`.** A player who jumped a moment before the round ended carries that timestamp into the
	 * next one, so their first press of the new round can be refused by a cooldown they cannot see - up to `0.9 s` of it.
	 * That is the correct reading of "one jump per `0.9 s` per player" and it costs at most a fraction of a second once per
	 * round; clearing it would let a body jump twice in one second across a boundary that just happened to fall between them.
	 * It is cleared on `PlayerRemoving`, where the player no longer exists to be rate-limited.
	 */
	private readonly lastJumpAt = new Map<number, number>();

	/**
	 * The players whose jump is waiting for the next tick (item 222).
	 *
	 * A remote arrives between ticks, and the impulse has to be written by the loop that owns the velocity - so the handler
	 * records the intent and `stepBallSpeeds` applies it. Consumed and deleted per body, and **cleared at
	 * `setRoundActive(true)`**: a press that arrives while the round is not running must not fire into the next one, which is
	 * the same rule the interrupted-twins path follows.
	 */
	private readonly jumpQueue = new Set<number>();

	/**
	 * **A swaying bot's wave state: its own angular rate, its starting phase and its own clock** (item 221).
	 *
	 * Keyed by body and **populated only for bodies with no positive `OwnerUserId`** - a `Debug#N` bot (negative synthetic
	 * id) or a `decoy` twin (no owner at all). A player's ball never gets an entry: its lateral motion is
	 * `axis * STEER_SPEED` from `steerAxes`, and a wave on top of that would be the two-writers failure item 220 removed.
	 *
	 * The same map, the same shape and the same two seeding sites the tree had before item 220, restored rather than
	 * reinvented - it is a tick-local detail with no consumer outside the loop, so an attribute would replicate it to every
	 * client for nothing, and it is deleted on both death paths so its size tracks the live set.
	 */
	private readonly botSway = new Map<BasePart, { phase: number; elapsed: number; omega: number }>();

	/**
	 * How many sway states this session has created. **The input to the phase stride** - see `seedBotSway` - not a statistic.
	 *
	 * A session-scoped counter rather than a per-round one, because it must keep advancing across rounds: a per-round
	 * counter would hand the first bot the same phase every round, which turns the spread into a fixed pattern the eye can
	 * learn.
	 */
	private botSwaySpawns = 0;

	/**
	 * Which players have already had their axis reported this round (item 220).
	 *
	 * **Per round, not per change.** A player holding `A` sends one message, but a player tapping it sends two (`+1`, then
	 * `0`), and logging every change would put two lines per keypress into a log read for one fact: "did this client's axis
	 * reach the server at all". Cleared in `setRoundActive(true)`, so a round that never got an axis prints nothing and the
	 * next round can prove itself.
	 */
	private readonly steerLogged = new Set<number>();

	/**
	 * Each ball's own starting speed, in studs/second, drawn once at spawn and reused at every `Playing` entry.
	 *
	 * A map rather than an attribute because nothing outside this file reads it. Cleared with `ballKillY` in the destroy
	 * path, so its size tracks the live set.
	 */
	private readonly startSpeeds = new Map<BasePart, number>();

	/**
	 * Whether a round is in progress, and therefore whether the manual `1` path is live.
	 *
	 * Set only by `RoundService`. Defaults to `false` so a server that never sees a round cannot be
	 * poked into making bodies — the safe default is the one that does nothing.
	 */
	private roundActive = false;

	/**
	 * Whether the inactive-round hold has reported itself this phase, and how many bodies it has caught (item 198).
	 *
	 * Reset in `setRoundActive`, so "hold engaged" prints once per `Waiting`/`PostGame` stretch rather than once per session,
	 * and a second round says so again.
	 */
	private holdReported = false;
	private heldThisPhase = 0;

	/** TEMPORARY INSTRUMENTATION. Bodies whose texture creation has logged; see `BALL_TEXTURE_LOG_LIMIT`. */
	private ballTextureLogs = 0;

	/**
	 * `ServerStorage.BallModels`, once the boot probe has found it.
	 *
	 * **A cached folder rather than a path walked per spawn.** The lookup is a scene fact that does not change while the
	 * server runs, and fifty bodies a round × a `FindFirstChild` chain is work with no answer to produce that the first
	 * lookup did not. `undefined` beside a settled probe means "the folder is not there", which is a settled answer and is
	 * not retried — see `modelFolderOrNil`.
	 */
	private modelFolder?: Folder;

	/**
	 * Whether the boot probe has finished, however it ended.
	 *
	 * The distinction matters because "not looked yet" and "not there" are different states for `modelFolderOrNil`: the
	 * first should still answer if the folder is on disk (a spawn in the first seconds of the server), the second must not
	 * spend a lookup per body on a question already answered.
	 */
	private modelProbeSettled = false;

	/**
	 * Template names this session has already reported as missing or unusable, so each one warns **once**.
	 *
	 * A per-name set rather than a counter: a folder with nine of the ten templates would otherwise spend a shared budget on
	 * the one absent id at spawn rate and never report anything else. The names are the interesting fact; how often each was
	 * asked for is not.
	 */
	private readonly reportedModelProblems = new Set<string>();
	/** Stable ids so two Ctrl+D clones, which share a name and a `GetFullName()`, stay distinguishable. */
	private readonly spawnerIds = new Map<BasePart, number>();
	private nextSpawnerId = 0;
	private readonly spawnerFailures = new Map<BasePart, SpawnerFailure>();

	/** TEMPORARY INSTRUMENTATION. Tracked balls, keyed by instance, capped by `BALL_LOG_LIMIT`. */
	private readonly observedBalls = new Map<BasePart, BallObservation>();
	private nextBallLogId = 0;
	/** TEMPORARY INSTRUMENTATION. The ball the rolling sample follows: always the first one logged. */
	private sampleBall?: BasePart;
	private lastSampleAt = 0;

	public onStart(): void {
		// **The art is checked before a single body exists** (item 242). The templates live in `ServerStorage`, which is not
		// in `default.project.json`'s tree at all - so on a place built from this project the folder can only come from the
		// scene, and on a place where nobody authored it the feature draws spheres forever with no line saying why. This is
		// the one probe that turns that into a sentence in the log; `attachBallModel` then warns per absent template, because
		// "the folder is missing" and "one of the ten names is wrong" are different mistakes.
		this.checkModelLayout();

		for (const instance of CollectionService.GetTagged(TAGS.ballSpawner)) {
			this.bindSpawner(instance);
		}

		CollectionService.GetInstanceAddedSignal(TAGS.ballSpawner).Connect((instance) => this.bindSpawner(instance));
		CollectionService.GetInstanceRemovedSignal(TAGS.ballSpawner).Connect((instance) =>
			this.unbindSpawner(instance),
		);

		// **The manual spawn remote is gone with the `1` key.** `1` now forces the round to `Waiting`, so
		// nothing fires `SpawnBall` any more; leaving the remote and its handler in place would leave a
		// second way to create a body that `RoundService` never heard about. That second way is exactly
		// what produced the ghost in the 21:20 log — a ball created here, untracked by the round, still
		// rolling 274 studs past the belt's end five seconds into `Intermission`, because the round's
		// teardown only ever destroys bodies it knows about. One creation path is worth more than the
		// affordance the key provided.

		task.spawn(() => {
			while (true) {
				this.cleanup();
				task.wait(CLEANUP_INTERVAL_SECONDS);
			}
		});

		// **The whole simulation.** One connection for every ball, every frame, and the only thing that moves a
		// ball along the belt since the physical slab stopped driving anything (see `TreadmillService`).
		//
		// On `Heartbeat` because it must run at physics rate: the velocity it writes is what the engine
		// integrates next step, so a slower cadence would produce visible stutter and a faster one would
		// rewrite the same value twice. It is gated on `roundActive` ? the flag `RoundService` sets at
		// `Playing` entry and clears on the way out ? so `Waiting`, `PostGame` and `Intermission` cost one
		// boolean test per frame and no writes at all.
		RunService.Heartbeat.Connect((dt) => {
			this.stepBallSpeeds(dt);
			// **The ghost cycle rides the same connection** (item 204): same rate, same body list, and one place to read the
			// phase from. It returns immediately outside `Playing` (`playingStartedAt` is cleared with the round).
			this.stepGhostCycle();
		});

		// **The steering wire (item 220).** This service reads the axis, so it owns the remote - the same rule that has
		// `RoundService` own the picker's three and `PickupService` own the pickup sound. One direction only: there is no
		// server-side state to publish back, because the axis is the client's own input.
		let remotesFolder = ReplicatedStorage.FindFirstChild(REMOTES_FOLDER_NAME);
		if (remotesFolder === undefined || !remotesFolder.IsA("Folder")) {
			const created = new Instance("Folder");
			created.Name = REMOTES_FOLDER_NAME;
			created.Parent = ReplicatedStorage;
			remotesFolder = created;
		}

		const steerRemote = new Instance("RemoteEvent");
		steerRemote.Name = STEER_AXIS_REMOTE_NAME;
		steerRemote.Parent = remotesFolder;
		steerRemote.OnServerEvent.Connect((player, lateral: unknown, slow: unknown) =>
			this.storeSteerAxis(player, lateral, slow),
		);

		// **A jump is an event, so it has its own wire** (item 222). No payload: the sender is the argument and everything else
		// the handler needs is already on this side.
		const jumpRemote = new Instance("RemoteEvent");
		jumpRemote.Name = JUMP_REMOTE_NAME;
		jumpRemote.Parent = remotesFolder;
		jumpRemote.OnServerEvent.Connect((player) => this.queueJump(player));

		// **Both bits of per-player state die with the player.** One entry each, and a departure is the only writer that can
		// leak either.
		Players.PlayerRemoving.Connect((player) => {
			this.steerAxes.delete(player.UserId);
			this.steerLogged.delete(player.UserId);
			this.lastJumpAt.delete(player.UserId);
			this.jumpQueue.delete(player.UserId);
		});

		// **Both ends of the two effect wires, named once (item 207).** A writer that sets `"Boosted"` and a reader that
		// subscribes to `"Boosted"` are one constant away from disagreeing, and when they do the effect is silent in exactly
		// the way a broken condition is silent. Both strings come from the constants rather than being hard-coded, so this
		// line reports what the code actually uses rather than what someone believed it used.
		print(
			`[Spawner] attributes boosted="${BOOSTED_ATTRIBUTE}" tailWind="${TAIL_WIND_ATTRIBUTE}" tailWindMinSpeed=${formatNumber(TAIL_WIND_MIN_BALL_SPEED)} boostHysteresis=${formatNumber(BOOST_HYSTERESIS)}`,
		);

		// TEMPORARY INSTRUMENTATION. Separate from the cleanup loop because observation must run at
		// `BALL_OBSERVE_SECONDS`, not at cleanup's 0.5 s — see the constant's comment. Read-only, so
		// the two loops cannot interfere.
		task.spawn(() => {
			this.lastSampleAt = os.clock();
			while (true) {
				this.observeBalls();
				task.wait(BALL_OBSERVE_SECONDS);
			}
		});

		// **The one-shot spawn is gone.** A fresh server now starts with no balls at all, because a
		// round has not started: balls exist only between `Waiting` and the end of `PostGame`, and their
		// creation is `RoundService`'s to request. Leaving the one-shot here would mean a server that has
		// never entered `Waiting` already has four bodies on a stationary belt, which reads as a round
		// that started on its own.
		//
		// The manual `1` path still exists for ad-hoc bodies, but is gated on the round being active — see
		// `setRoundActive`.
	}

	// #region binding

	private bindSpawner(instance: Instance): void {
		if (!instance.IsA("BasePart")) {
			warn(`[Spawner] ${instance.GetFullName()} is tagged ${TAGS.ballSpawner} but is not a BasePart; ignoring.`);
			return;
		}

		if (this.spawners.has(instance)) {
			return;
		}

		// Derived before anything observes the part, so every later reader — the bind log, the round's
		// spawn request, the kill plane — sees a part with a complete set of values.
		const derived = this.ensureDerivedAttributes(instance);

		// No attribute listener and no `Enabled`: both retired with the stream. Nothing spawns from the tag
		// itself; every body comes from `RoundService` asking for one.
		this.spawners.add(instance);
		this.spawnerLanes.push(instance);

		const id = ++this.nextSpawnerId;
		this.spawnerIds.set(instance, id);

		// Logged with the values `GetAttribute` actually returned, plus whether this service had to
		// supply them. `nil` can no longer appear for these five (they were just filled in), but a
		// wrong-typed value can, and that is the case worth seeing: `Radius = "0.5"` reads as a string
		// and would otherwise be silently replaced by the default with no trace of the mistake.
		const attributes = this.describeAttributes(instance);
		print(
			`[Spawner] bound #${id} ${instance.GetFullName()} (${instance.ClassName}) tag=${TAGS.ballSpawner} derived=${derived.size() === 0 ? "none" : derived.join(",")} ${attributes.summary}`,
		);

		// Separate line, and a warning rather than a print, so a malformed spawner is findable in Output
		// without reading every bind line. It is not fatal: the default applies and this spawner still
		// produces its one body.
		if (attributes.problems !== "") {
			warn(`[Spawner] #${id} ${instance.GetFullName()} attribute check: ${attributes.problems}`);
		}
	}

	private unbindSpawner(instance: Instance): void {
		if (!instance.IsA("BasePart")) {
			return;
		}

		// Logged before the id is dropped, so the line names the same spawner the bind line named.
		print(`[Spawner] unbound ${this.labelFor(instance)}: tag removed or instance destroyed.`);

		this.spawners.delete(instance);
		const laneIndex = this.spawnerLanes.indexOf(instance);
		if (laneIndex >= 0) {
			// Shifted rather than swapped-with-last: lane indices are what the round logs, so removing one
			// spawner must not renumber the others behind it.
			this.spawnerLanes.remove(laneIndex);
		}
		this.spawnerIds.delete(instance);
		this.spawnerFailures.delete(instance);
	}

	// #endregion

	// #region round integration

	/**
	 * Tells the spawner whether a round is in progress, which is the only thing that decides whether
	 * the manual `1` path does anything.
	 *
	 * A setter rather than `RoundService` injecting the phase: the spawner owns its own gate, and the
	 * caller owns the phase. Every other design has the spawner asking the round a question on every
	 * keypress, which is a dependency in the wrong direction — a spawner that needs a round is a
	 * spawner that cannot be used outside one.
	 */
	public setRoundActive(active: boolean): void {
		this.roundActive = active;
		this.holdReported = false;
		this.heldThisPhase = 0;

		// **The ghost cycle's phase origin (item 204).** Stamped on the way in, cleared on the way out, and the cycle itself
		// starts from `0` on the next `Playing` so the first window is always the intangible one - the state a player sees at
		// the green light is the state the power promises.
		if (active) {
			this.playingStartedAt = os.clock();
			// **A jump buffered outside the round does not fire into this one** (item 222). The press happened when there was
			// nothing to jump, and the queue is the only place that intent could survive from.
			this.jumpQueue.clear();
		} else {
			this.playingStartedAt = undefined;
			this.resetGhostCycle();
		}

		// **Pending twins do not survive a phase change (item 183).** A twin scheduled by a round that has ended would
		// otherwise be born into `PostGame` or `Intermission` — a fake body in a cleared arena, which is the leftover this
		// tree keeps removing. Dropping them here is the same rule `clearAllBodies` applies to real bodies: the round's
		// bodies are the round's, and a queued body is one that has not arrived yet.
		if (!active) {
			this.pendingDecoys.clear();
		}

		// **The powers' own view of the same fact.** `onBallCollision` had no phase gate until item 80 and relied on the
		// proportional drain to make a `PostGame` transfer a no-op; this is the signal that lets it refuse outright, and it
		// is the same boolean `stepBallSpeeds` already trusts — so it cannot disagree with the simulation.
		setPowersRoundActive(active);

		if (active) {
			// **The round start is the moment the ride begins, so it is the moment the speed is seeded.**
			//
			// Every ball that exists when `Playing` opens is put back to `BALL_SPEED_START`, because a ball
			// spawned into `Waiting` (which `1` does) was zeroed by the branch below and would otherwise enter
			// `Playing` at `0` and drift backwards at the full `BELT_SPEED` - `RELATIVE_SPEED = 0 - 10 = -10` -
			// for the whole round. A round whose pickup happened not to be in that lane then looked like a ball
			// that never span and never moved.
			//
			// In `setRoundActive` rather than in `RoundService` because this is the hook `Playing` entry already
			// calls (`enterPlaying` is the single choke point for the phase) and the spawner owns the attribute,
			// so nothing has to be kept in step across two files.
			//
			// It runs before the first `stepBallSpeeds` tick - the flag above has only just been set - so the
			// first `RELATIVE_SPEED` the model computes is `BALL_SPEED_START - BELT_SPEED = 0`, the neutral start
			// the model is specified to have.
			// Each ball is restored to **its own** start, not to the shared constant: `startSpeeds` holds the value
			// it drew at spawn, so a ball zeroed by `Waiting` resumes the curve it was born with rather than being
			// re-rolled into a different one.
			let seeded = 0;
			// **The steering report is re-armed with the round (item 220).** The axes themselves survive - a player holding `A`
			// into the next round keeps their axis, and the client reasserts it anyway - but "already reported" is a per-round
			// fact, so it is cleared here rather than left to grow a set the size of the session.
			this.steerLogged.clear();
			for (const ball of this.liveBalls) {
				if (ball.Parent !== undefined) {
					ball.SetAttribute(BALL_SPEED_ATTRIBUTE, this.startSpeeds.get(ball) ?? BALL_SPEED_START);
					// **The powers' timers start here and nowhere else.** A ball that spent fifteen seconds in `Waiting`
					// must not spend its rocket there, so `Playing` entry is the clock's origin. A body spawned after this
					// point gets its timers from `spawnBall`, which is the only other entry point.
					onRoundActive(ball);
					seeded++;
				}
			}

			print(
				`[Spawner] round start: ${seeded} ball(s) at BALL_SPEED=${formatNumber(BALL_SPEED_START)}+0..${formatNumber(2 * BALL_SPEED_START_JITTER)} steer=${formatNumber(STEER_SPEED)} studs/s`,
			);
			return;
		}

		// Leaving `Playing` stops the simulation by clearing the flag, but the attribute is the ball's own state		// and would otherwise keep the last value it held - a ball frozen mid-round with `BALL_SPEED = 4` reads
		// as "still racing, just not moving" in any log line or future consumer. Zeroing it makes the stopped
		// state explicit, which is the same reason `Waiting` sets the belt to zero. `setRoundActive(true)`
		// restores it, so this is a pause rather than a one-way reset.
		//
		// **`Boosted` is re-evaluated by the same function the tick uses, not written a second way.** The loop that
		// normally settles it stops the moment the round does, so a ball frozen at `Boosted = true` would keep its wind
		// trail for the whole of `PostGame` — the effect outliving the state it reports. Calling `writeBoosted` with the
		// speed being written (`BALL_SPEED_MIN`) and the *reference* belt speed is the same question asked once more, and
		// it answers `false`, which keeps the attribute to one writer with two callers.
		const referenceBeltSpeed = this.treadmill.getReferenceBeltSpeed();
		for (const ball of this.liveBalls) {
			if (ball.Parent !== undefined) {
				ball.SetAttribute(BALL_SPEED_ATTRIBUTE, BALL_SPEED_MIN);
				const settledBoosted = this.writeBoosted(ball, BALL_SPEED_MIN, referenceBeltSpeed);
				this.writeTailWind(ball, BALL_SPEED_MIN - referenceBeltSpeed, BALL_SPEED_MIN, settledBoosted);
				// The same question once more for the afterimage: `Boosted` has just gone false, so the trail must go with it
				// rather than outliving the state it reports (`PostGame` on a sprinter would otherwise keep its ghost copy).
				this.writeSprinterAfterimage(ball, settledBoosted);
			}
		}
	}

	/** How many parts are currently bound as spawners. A round holds at most this many competitors. */
	public getBoundSpawnerCount(): number {
		return this.spawnerLanes.size();
	}

	/**
	 * How many twins are still waiting for their moment. **Instrumentation for the delayed decoy (item 183)** — a round's
	 * opening body count is one per lane, and this is what explains the body that arrives later.
	 */
	public getPendingDecoyCount(): number {
		return this.pendingDecoys.size();
	}

	/**
	 * How many bodies are on the belt right now — **every** spawned body, including `decoy` twins.
	 *
	 * ## Why this is not `RoundService.getLiveBalls().size()`
	 *
	 * `liveBalls` here is the spawner's list of everything it made and has not yet destroyed: a player body, a bot, and the
	 * twin a `decoy` produces. `RoundService`'s competitor set is a **subset** of that — a twin carries no owner, cannot win
	 * and is deliberately untracked. Both numbers are right for their own question, and confusing them is what produced the
	 * extra ball twice (items 180 and 181): the round was bounded by *competitors* while the designer was counting *bodies*.
	 *
	 * A `decoy` ball makes two bodies, from either path — the player's pick as well as a bot's draw — so the lane budget has
	 * to be charged against this count, not against the tracked set.
	 *
	 * Filtered on `Parent`, because a body destroyed by something outside this service (a manual `Destroy`, a scene edit)
	 * can still occupy the list until the next cleanup pass, and counting it would shrink the field for a body nobody can see.
	 */
	public getLiveBodyCount(): number {
		return this.getLiveBodies().size();
	}

	/**
	 * Every body currently on the belt, as parts — the list form of `getLiveBodyCount`, for callers that need to ask each
	 * body a question (item 184: `laneIsOccupied` reads each body's recorded lane).
	 *
	 * A fresh array, filtered on `Parent`, on the same rule as the count: a body destroyed outside this service can still
	 * occupy `liveBalls` until the next cleanup pass, and handing it to a lane check would mark a lane taken by a body
	 * nobody can see.
	 */
	public getLiveBodies(): BasePart[] {
		const bodies = new Array<BasePart>();
		for (const ball of this.liveBalls) {
			if (ball.Parent !== undefined) {
				bodies.push(ball);
			}
		}
		return bodies;
	}

	/**
	 * Spawns one body in a specific lane, returning it or `undefined` if the lane does not exist or the
	 * spawn failed.
	 *
	 * **Lane-indexed rather than "give me the next spawner".** A round assigns one competitor per player
	 * and logs which lane each went to; with a round-robin call the caller would only learn the lanes by
	 * re-deriving the distribution from the result count, which is wrong the moment one spawn fails. Here
	 * the lane is an argument, so a failure is reported against the lane that failed and the caller's
	 * lane bookkeeping stays correct.
	 *
	 * The failure is logged through the same `reportFailure` path as every other spawn, so a broken
	 * spawner is named once per attempt rather than swallowed by a `undefined` return.
	 */
	public spawnInLane(laneIndex: number, owner: BallOwner): BasePart | undefined {
		const spawner = this.spawnerLanes[laneIndex];
		if (spawner === undefined || spawner.Parent === undefined) {
			return undefined;
		}

		let ball: BasePart | undefined;
		const failure = this.runProtected(() => {
			ball = this.spawnBall(spawner, owner);
		});

		if (failure !== undefined) {
			this.reportFailure(spawner, failure);
			return undefined;
		}

		this.reportRecovery(spawner);

		// **The lane is recorded on the body, here, and only here (item 184).** It cannot be written in `spawnBall`, which
		// receives a spawner part and not an index; and it cannot be re-derived later from `Position`, because a body's
		// position stops being its spawn point one frame after it spawns. Recording it is what makes "is this lane taken" a
		// read rather than a scan over the scene, and it is the only reason `laneIsOccupied` can answer for a body that has
		// already ridden away.
		if (ball !== undefined) {
			ball.SetAttribute(SPAWN_LANE_ATTRIBUTE, laneIndex);
		}

		return ball;
	}

	/**
	 * Spawns one body per owner **into the lanes the caller names**, and returns them.
	 *
	 * **Owners and lanes together, not a count and not round-robin (item 184).** This used to distribute owners round-robin
	 * from lane `0` regardless of what was already on the belt, so a debug spawn after the players' own bodies put a second
	 * body on lane `0` and left the last lane empty — two bodies inside each other, `Touched` refiring every physics step,
	 * and the burst and sound spam that follows. A caller that names the lanes cannot have that: the choice of lane becomes
	 * an explicit decision at the call site, where the live field is known.
	 *
	 * **Owners, not a count.** The owner has to be written on the body at creation, and a count would force the caller to
	 * re-derive which body got which owner from the returned order — a mapping that is only correct if every spawn succeeds.
	 * Passing the owners in makes the association exact, and it is what lets a failed spawn cost one competitor rather than
	 * shifting every later owner onto the wrong body.
	 *
	 * **Every lane goes through `spawnInLane`**, so the lane attribute and the failure reporting have one implementation
	 * rather than two. A lane that fails costs its own body and nothing else: the body is simply absent from the returned
	 * list, so `RoundService` tracks exactly what exists rather than what was requested.
	 *
	 * `laneIndices` shorter than `owners` spawns the shorter of the two, which is the documented truncation rather than an
	 * error — a caller with more owners than lanes has already miscounted them.
	 */
	public spawnForRound(owners: ReadonlyArray<BallOwner>, laneIndices: ReadonlyArray<number>): BasePart[] {
		const spawned = new Array<BasePart>();

		if (this.spawnerLanes.size() === 0) {
			warn(`[Spawner] a round was requested but no part is tagged ${TAGS.ballSpawner}; no bodies spawned.`);
			return spawned;
		}

		const count = math.min(owners.size(), laneIndices.size());
		for (let index = 0; index < count; index++) {
			const ball = this.spawnInLane(laneIndices[index], owners[index]);
			if (ball !== undefined) {
				spawned.push(ball);
			}
		}

		return spawned;
	}

	// #endregion

	// #region diagnostics

	/** `#3 Workspace/Spawner` — the id is what tells a Ctrl+D clone apart from its original. */
	private labelFor(spawner: BasePart): string {
		const id = this.spawnerIds.get(spawner);
		return id === undefined ? spawner.GetFullName() : `#${id} ${spawner.GetFullName()}`;
	}

	/**
	 * Runs `action`, returning `undefined` on success or a string describing the failure.
	 *
	 * `xpcall` rather than `pcall` so an error *table* is rendered through `describeError` instead of
	 * being printed as `table: 0x...`. The result is a plain `string | undefined`, which avoids the
	 * `[true, void] | [false, unknown]` narrowing dance at every call site.
	 */
	private runProtected(action: () => void): string | undefined {
		const [success, message] = xpcall(action, (err) => this.describeError(err));
		if (success) {
			return undefined;
		}
		return typeIs(message, "string") ? message : "unknown error";
	}

	private describeError(thrown: unknown): string {
		if (typeIs(thrown, "string")) {
			return thrown;
		}

		// Roblox raises strings for engine errors, but user code can raise tables. Reading `message` is
		// the difference between "Invalid argument #2" and "table: 0x55d3…" in the log.
		if (typeIs(thrown, "table")) {
			const message = (thrown as { message?: unknown }).message;
			if (typeIs(message, "string")) {
				return message;
			}
		}

		return tostring(thrown);
	}

	/**
	 * Logs the first failure immediately, then only every `FAILURE_REMINDER_EVERY` consecutive one.
	 *
	 * A spawner that fails on every tick would otherwise warn 10 times a second, which is how a real
	 * error becomes noise the next person filters out. Suppressing repeats entirely would be worse:
	 * a failure that is still happening would look like a failure that stopped.
	 */
	private reportFailure(spawner: BasePart, message: string): void {
		const previous = this.spawnerFailures.get(spawner);
		const count = (previous?.count ?? 0) + 1;
		this.spawnerFailures.set(spawner, { count, message });

		if (previous === undefined) {
			warn(
				`[Spawner] ${this.labelFor(spawner)} failed to spawn: ${message}. Streaming continues for every other spawner.`,
			);
		} else if (count % FAILURE_REMINDER_EVERY === 0) {
			warn(
				`[Spawner] ${this.labelFor(spawner)} still failing (${count} consecutive ticks): ${message}. Streaming continues.`,
			);
		}
	}

	private reportRecovery(spawner: BasePart): void {
		const previous = this.spawnerFailures.get(spawner);
		if (previous === undefined) {
			return;
		}

		this.spawnerFailures.delete(spawner);
		print(
			`[Spawner] ${this.labelFor(spawner)} recovered after ${previous.count} failed tick(s): ${previous.message}`,
		);
	}

	/**
	 * **Derived, not chosen.** The engine already removes parts that fall below
	 * `Workspace.FallenPartsDestroyHeight` (when `Workspace.FallHeightEnabled` is on), so this service's
	 * own cull exists to reclaim the bookkeeping — the `liveBalls` slot and the ball's recorded plane —
	 * *before* the engine takes the instance away, instead of leaving a destroyed instance in the list
	 * until the next prune pass.
	 *
	 * That makes the correct plane "just above the engine's floor" rather than an invented number. The
	 * first draft used -50, which against the default floor of -500 culled balls 450 studs early, i.e.
	 * while they were still visibly falling.
	 *
	 * The gap used to be one ball diameter, computed from the retired `Radius` attribute. Now that the
	 * spawner chooses shapes, the honest question is "one body-size above the floor for *which* body",
	 * and the answer has to cover the largest one the pool can produce — hence `poolMaxExtent()`. Using
	 * the smallest (a 1×1×1 corner wedge) would put the plane closer to the floor than a 1×1×2 cylinder
	 * needs, and the cylinder could be culled by the engine a moment before this service reclaimed its
	 * slot, which is exactly the race this derivation exists to avoid.
	 */
	private deriveKillY(): number {
		return Workspace.FallenPartsDestroyHeight + poolMaxExtent();
	}

	/**
	 * Fills in every attribute this service reads, but only where the part has none.
	 *
	 * Absent-only is the important half: a value set in Studio is never overwritten, so this cannot
	 * fight a deliberate override and re-tagging a part does not reset it. The alternative — writing
	 * unconditionally — would silently undo a designer's tuning on every rebind, which is the same
	 * class of bug as the Rojo fixture that kept resetting part CFrames.
	 *
	 * Returns the names it wrote, so the bind log can say whether the part was already configured or
	 * whether the values came from here.
	 */
	private ensureDerivedAttributes(part: BasePart): string[] {
		const derived = new Array<string>();

		const ensureNumber = (attribute: string, value: number) => {
			if (part.GetAttribute(attribute) === undefined) {
				part.SetAttribute(attribute, value);
				derived.push(attribute);
			}
		};

		// `Enabled`, `Rate` and `Radius` are no longer derived — see the note in `shared/attributes.ts`.
		// Shape and size come from the pool in `shared/shape-pool.ts`, and there is no timer left for a
		// rate to describe, so the two remaining spawner attributes are the cap and the kill plane.
		ensureNumber(SPAWNER_MAX_LIVE_BALLS_ATTRIBUTE, DEFAULT_MAX_LIVE_BALLS);
		ensureNumber(SPAWNER_KILL_Y_ATTRIBUTE, this.deriveKillY());

		return derived;
	}

	/**
	 * Raw attribute readings next to the effective values, for the bind log.
	 *
	 * Runs after `ensureDerivedAttributes`, so absence is no longer expected here; what remains worth
	 * reporting is a *present but wrong-typed* value. `Rate = "2"` is always a mistake and the reader
	 * will quietly fall back, so the fallback is named in the log rather than left to be discovered by
	 * watching the spawn rate come out wrong.
	 *
	 * `Radius` is absent from this list on purpose: it is retired, not merely unread. Listing a
	 * retired attribute would suggest it still does something.
	 */
	private describeAttributes(part: BasePart): { summary: string; problems: string } {
		const fields = new Array<string>();
		const problems = new Array<string>();

		const describeNumber = (attribute: string, fallback: number) => {
			const raw = part.GetAttribute(attribute);
			const effective = typeIs(raw, "number") ? raw : fallback;
			fields.push(`${attribute}=${raw === undefined ? "nil" : tostring(raw)}`);

			if (raw !== undefined && !typeIs(raw, "number")) {
				problems.push(`${attribute} is not a number (using ${effective})`);
			}
		};

		describeNumber(SPAWNER_MAX_LIVE_BALLS_ATTRIBUTE, DEFAULT_MAX_LIVE_BALLS);
		describeNumber(SPAWNER_KILL_Y_ATTRIBUTE, this.deriveKillY());

		return { summary: fields.join(", "), problems: problems.join("; ") };
	}

	// #endregion

	// #region spawning

	private spawnBall(spawner: BasePart, owner: BallOwner): BasePart | undefined {
		if (spawner.Parent === undefined) {
			return undefined;
		}

		// Shape, size and orientation are all decided here and nowhere else. The pool currently has one
		// entry, a sphere, so rotation is a geometric no-op; the same spawn path remains ready if the
		// shape pool grows. Everything below this block is identical for every entry.
		const entry = pickPoolEntry();
		const rotation = randomSpawnRotation();
		const halfY = rotatedHalfHeight(rotation, entry.size);

		const ball = new Instance("Part");
		ball.Name = "Ball";
		ball.Shape = entry.shape;
		ball.Size = entry.size;
		ball.Anchored = false;
		ball.CanCollide = true;
		// Plastic remains the visual material. This explicit profile is the same for every power, so
		// density does not make `heavy` mechanically heavier; its shove remains the transfer rule.
		ball.Material = Enum.Material.Plastic;
		ball.CustomPhysicalProperties = BALL_PHYSICAL_PROPERTIES;
		ball.TopSurface = Enum.SurfaceType.Smooth;
		ball.BottomSurface = Enum.SurfaceType.Smooth;

		// **The owner is written here, at creation, and nowhere else.** Two properties on the body rather
		// than a table inside `RoundService`, because the body is what gets destroyed, replicated and
		// enumerated: an owner held in a service-side map would need cleanup on every death path (cap,
		// kill plane, elimination, teardown) and one missed path would leak an entry that later reads as a
		// live competitor. Attributes replicate with the instance, so a client can answer "who owns this"
		// without asking the server.
		//
		// Written before `Parent` so the body never exists in the world, even for one frame, without an
		// owner: `RoundService` handles a spawn's return value immediately, and a body that were briefly
		// ownerless would be an orphan by its own rule — ignored by the winner check it was just counted
		// into.
		ball.SetAttribute(OWNER_USER_ID_ATTRIBUTE, owner.userId);
		ball.SetAttribute(OWNER_DISPLAY_NAME_ATTRIBUTE, owner.displayName);

		// The pick, written in the same block and for the same reason: before `Parent`, so no frame exists in which a body
		// has an owner but no chosen ball. A label, not a grant — the id is not added to `OwnedBalls`, and the body's
		// appearance is untouched this round.
		const chosenBallId = owner.chosenBallId;
		if (chosenBallId !== undefined) {
			ball.SetAttribute(CHOSEN_BALL_ID_ATTRIBUTE, chosenBallId);
		}

		// **The ball's own colour, written here because this is where the pick is known** (item 226).
		//
		// `Color` was never set on a body before this line, so every ball was a fresh `Part`'s default
		// `Color3.fromRGB(194, 194, 194)` - one grey for ten ball ids, which at the camera's 260-390 studs is the whole of
		// what a viewer had to tell them apart. Item 98's phantom copies `Color` verbatim, so this one write is the skin a
		// client renders as well as the part the server owns.
		//
		// **A body with no pick gets the fallback**, and that is a real state rather than an error path: a `Debug#N` body
		// spawned before item 76 draws an id, and any body built without a `ChosenBallId`. The spec asserts every `BALL_POOL`
		// id has an entry, so the fallback is only ever reached by an id the pool does not have.
		ball.Color = colorForBall(chosenBallId ?? "") ?? BALL_COLOR_FALLBACK;

		// **The power, derived from the pick and written before `Parent`** — the same block as the owner, for the same
		// reason: a body must never exist, even for one frame, carrying an owner and a chosen ball but no power, because
		// the tick loop and every collision handler read `Power` and would spend that frame treating it as powerless.
		//
		// `setPower` does more than the attribute: the collision group (which `ghost` needs before the first physics step),
		// the badge, and — for the two colliding powers — the `Touched` connection. `chosenBallId` is *rewritten* later
		// when the player picks, and `RoundService.applyChosenBall` calls `setPower` again for exactly that reason, so this
		// call is not the only one.
		const power = chosenBallId !== undefined ? powerForBallId(chosenBallId) : undefined;
		if (power !== undefined) {
			setPower(ball, power, entry.size.X / 2);
		}

		// `fromMatrix` rather than `CFrame.Angles` composition: `randomSpawnRotation` already returned the
		// images of the world X and Y axes, so passing them as the basis vectors is exact — no matrix
		// multiply, and no assumption about the order in which `CFrame` composes rotations. The position
		// is raised by the *rotated* half-height (not `Size.Y / 2`) so the lowest corner of a tumbled
		// shape clears the belt; see `rotatedHalfHeight`.
		ball.CFrame = CFrame.fromMatrix(
			spawner.Position.add(new Vector3(0, halfY + BALL_SPAWN_CLEARANCE_STUDS, 0)),
			rotation.right,
			rotation.up,
		);

		// Visual only, and attached *before* `Parent`: children added to an already-parented part are
		// replicated as a stream of separate child-creation events, whereas a part parented with its
		// textures already in place arrives at clients as one tree. Six textures per body makes that
		// difference worth caring about at stream rates.
		//
		// **A modelled ball draws a welded mesh instead of the six faces** (item 242). The two are mutually exclusive on
		// purpose: a mesh and the face textures both covering the same 20-stud sphere is z-fighting at best and, at worst, the
		// textures would be the visible thing and the art would never be seen. `attachBallModel` answers whether it drew
		// anything, and only a ball it declined keeps the sphere's skin - so a scene with no `ServerStorage.BallModels` still
		// produces the ball this tree has always produced, and the log says why.
		//
		// **That boolean is the one answer both visual paths read** (item 243). The markers are two hundred lines of spawn
		// path away from here and they are gated on this exact value, not on a second `modelTemplateNameFor` call and not on
		// the presence of a `BALL_MODEL_NAME` child. Three readers of one decision - textures, markers, and the mesh itself -
		// so there is no ordering or timing in which a body ends up meshed *and* marked, or neither.
		const hasModel = this.attachBallModel(ball, chosenBallId ?? "");
		if (!hasModel) {
			this.attachBallTexture(ball, entry);
		}

		ball.Parent = this.ballsFolder();

		// Tagged at birth: cleanup counts tagged balls, and a later slice enumerates them. Tagging is
		// the cheap half of that contract — without it, "how many balls are live" degrades into
		// "how many entries are in an array this service happens to remember".
		CollectionService.AddTag(ball, TAGS.ball);

		// **Each ball starts at its own speed, drawn upward only.** Without a per-ball start every ball followed one curve
		// from one constant and the whole field crossed the exit edge in a single wave, so the round was decided by spawn
		// order rather than by the ride. See `BALL_SPEED_START_JITTER` for the arithmetic.
		//
		// **The draw is one-sided on purpose** (`10 .. 12`, not `10 +- 1`): a ball that launched below the reference would
		// be losing ground from its first frame, which is not wrong mechanically but leaves the wind-boost effect with
		// nothing to show for that ball at all. Launched at or above the reference, every body sets `Boosted` on its first
		// tick and the effect has a state to represent from the green light.
		//
		// The value is remembered in `startSpeeds` because `setRoundActive(true)` restores it at `Playing` entry,
		// and re-drawing there would hand a ball a different start from the one it was born with.
		const startSpeed = BALL_SPEED_START + math.random() * 2 * BALL_SPEED_START_JITTER;
		this.startSpeeds.set(ball, startSpeed);

		// **A bot sways; a player steers (item 221).** The split is the owner written above: a real player's `UserId` is
		// positive, a `Debug#N` body's is negative, and a body with no player behind it gets the wave. Seeded here, at
		// birth, so the tick loop needs no fallback and a body that spawns mid-round starts its wave with its own clock.
		if (owner.userId <= 0) {
			this.seedBotSway(ball);
		}
		ball.SetAttribute(BALL_SPEED_ATTRIBUTE, startSpeed);

		// Visual only, and attached *after* `Parent` — unlike the textures above. The markers are anchored
		// and carry their local offset as attributes, so they need the body to be in the DataModel before
		// `ball.CFrame.ToObjectSpace` has a meaningful frame to be relative to. The cost is that the three
		// markers replicate as separate child-creation events rather than arriving with the ball; at three
		// parts per spawn that is acceptable, and correctness wins.
		//
		// **Skipped entirely on a modelled ball** (item 243), on the same `hasModel` the textures above read. The mesh
		// *is* the art, and the three Neon parts were placeholder geometry that existed to prove a featureless sphere was
		// rolling - on a mesh they are two dots and a hoop stuck through the designer's model, at the sphere's radius rather
		// than the mesh's surface. Nothing else changes: an unmodelled ball keeps all three, and that is the path a ball
		// added to `BALL_POOL` with no `models.config.ts` entry takes.
		if (!hasModel) {
			this.attachBallMarkers(ball, entry);
		}

		// TEMPORARY INSTRUMENTATION. Before `liveBalls.push`, so the spawn line always precedes any
		// observation of this ball; the observation loop only ever sees balls that already logged.
		this.beginBallObservation(ball, spawner, entry);

		this.liveBalls.push(ball);
		this.ballKillY.set(ball, this.readNumber(spawner, SPAWNER_KILL_Y_ATTRIBUTE, this.deriveKillY()));

		// Timers start at `Playing` for every body, including one spawned into a running round — a ball created mid-round
		// has no `Waiting` to sit out, but it must still get its rocket and its eclipse drawn, and the only place that
		// happens is here or in `setRoundActive(true)`.
		if (this.roundActive) {
			onRoundActive(ball);
		}

		// The decoy is **deferred, not spawned here** (item 183). It used to be created in this same call, which put two
		// bodies on the belt for one competitor and made an eight-lane round show nine. It is now queued with a due time
		// `DECOY_SPAWN_DELAY_SECONDS` from now and created by `spawnDueDecoys`, so the twin appears after the round has
		// started rather than among the bodies the round counted.
		//
		// **Queued after the body is fully registered**, for the original reason: the twin copies a parent that has already
		// been given its power, textures and markers, and a decoy destroyed by the cap cannot take its parent with it.
		if (power !== undefined && spawnsDecoy(power)) {
			this.queueDecoy(spawner, ball, entry, power, startSpeed);
		}

		this.enforceCap();

		return ball;
	}

	/**
	 * A twin waiting to be born: everything `spawnDecoy` needs, plus the moment it becomes due.
	 *
	 * A plain record in an array rather than a `task.delay`, because a scheduled thread cannot be cancelled when the parent
	 * dies — it would fire into a destroyed body, or into the *next* round after a teardown — and there is already a 0.5 s
	 * cleanup loop that can carry this with no new machinery. The cost is up to one cleanup interval of lateness, which is
	 * invisible for a five-second delay.
	 */
	private readonly pendingDecoys = new Array<{
		readonly spawner: BasePart;
		readonly parent: Part;
		readonly entry: ShapePoolEntry;
		readonly power: string;
		readonly startSpeed: number;
		readonly dueAt: number;
	}>();

	/**
	 * Schedules a `decoy` ball's twin for `DECOY_SPAWN_DELAY_SECONDS` from now (item 183).
	 *
	 * ## Why the twin is deferred at all
	 *
	 * Because it is a **second body for one competitor**, and the round's capacity is counted in bodies. Spawning it inline
	 * put nine bodies on an eight-lane belt at `Playing` entry, which read as "an extra ball" three times over and was
	 * chased as a counting bug twice. The counting is right; the second body simply belongs later in the round. Deferring it
	 * means the opening field is exactly one body per lane, and the twin arrives while the race is already running — which is
	 * also better for the power, since a decoy that appears beside a stationary ball at the green light is the most
	 * conspicuous moment it could pick.
	 *
	 * The delay is measured from **this ball's spawn**, not from `Playing` entry: for a ball spawned at the start of the
	 * round those are the same instant, and for one spawned mid-round (key `4` in `Playing`) "five seconds after it appeared"
	 * is the only reading that does not make the twin instantaneous.
	 */
	private queueDecoy(
		spawner: BasePart,
		parent: Part,
		entry: ShapePoolEntry,
		power: string,
		startSpeed: number,
	): void {
		this.pendingDecoys.push({
			spawner,
			parent,
			entry,
			power,
			startSpeed,
			dueAt: os.clock() + DECOY_SPAWN_DELAY_SECONDS,
		});
	}

	/**
	 * Creates every twin that has come due and drops the ones whose parent is gone.
	 *
	 * Runs from `cleanup`, which already ticks every `CLEANUP_INTERVAL_SECONDS` and already prunes destroyed bodies — so a
	 * parent culled by `KillY`, the belt edge or `MaxLiveBalls` before its twin's moment simply never gets one, rather than
	 * leaving an orphan twin with no parent to imitate.
	 *
	 * **`os.clock` rather than accumulated `dt`**, because this is wall time measured across a task wait, not a simulation
	 * step. Nothing here is physics.
	 */
	private spawnDueDecoys(): void {
		if (this.pendingDecoys.size() === 0) {
			return;
		}

		const now = os.clock();
		for (let index = this.pendingDecoys.size() - 1; index >= 0; index--) {
			const pending = this.pendingDecoys[index];
			if (pending === undefined) {
				continue;
			}

			// **A dead parent forfeits the twin.** The round's teardown destroys bodies without telling this list, and a twin
			// of a destroyed body would be a fake ball nobody owns and nobody clears — the exact leftover `clearAllBodies`
			// exists to prevent.
			if (pending.parent.Parent === undefined) {
				this.pendingDecoys.remove(index);
				continue;
			}

			if (now < pending.dueAt) {
				continue;
			}

			this.pendingDecoys.remove(index);
			this.spawnDecoy(pending.spawner, pending.parent, pending.entry, pending.power, pending.startSpeed);

			print(
				`[Spawner] decoy born: parent=${pending.parent.GetFullName()} delay=${formatNumber(DECOY_SPAWN_DELAY_SECONDS)}s bodies=${this.getLiveBodyCount()}/${this.getBoundSpawnerCount()}`,
			);
		}
	}

	/**
	 * One ownerless body beside a `decoy` ball — its twin.
	 *
	 * ## What "ownerless" buys, and what it costs
	 *
	 * It carries **no owner attributes**, which is what makes it an orphan rather than a competitor:
	 * `RoundService.getCompetitors()` filters on the owner pair, so a decoy cannot win, cannot hold a round open, and
	 * cannot be reported as anybody's elimination. It is still a body on the belt that other balls collide with, which is
	 * the entire point of the power.
	 *
	 * ## It looks exactly like its parent, and that is deliberate
	 *
	 * The first version of this decoy was a bare sphere: no `Power` attribute, no badge, no face textures and no markers.
	 * That made it identifiable across the arena, so `decoy` deceived nobody and its only real effect was to hold a
	 * `MaxLiveBalls` slot. It now gets the same four things the parent got — the attribute and badge through
	 * `presentPower` (not `setPower`), the textures, and the markers.
	 *
	 * **`presentPower`, never `setPower`.** `setPower` also fills the aura registries and connects a `Touched` handler,
	 * so a decoy made with it would project a real `magnet` or `eclipse` aura — an `eclipse` decoy would freeze the field
	 * from a body the winner rule cannot see. Everything a viewer perceives goes through `presentPower`; everything the
	 * simulation acts on stays with the parent. The decoy's `Power` attribute is therefore a *label*, and every mechanic
	 * that reads one either skips it (`tickDelta` has no state for it, the aura registries never gain it) or is
	 * cosmetic (`bouncy` hops, a `sprinter` decoy takes the bigger pickup boost).
	 *
	 * Two costs, stated rather than hidden:
	 *
	 * - **It counts toward `MaxLiveBalls`.** `enforceCap` is a body count, and excluding decoys would mean two notions of
	 *   "a ball that counts" that every reader would have to know about. So a cap-bound round loses a real competitor
	 *   sooner, and the log line for its eviction names `owner=none`.
	 * - **`settleEliminations` sees it leave the belt** and logs an elimination with no owner. Nothing tells a player,
	 *   because `notifyEliminated` refuses an ownerless body — but the count in the log will not match the number of
	 *   players.
	 *
	 * ## It is **not** created here — see `queueDecoy` (item 183)
	 *
	 * This function still owns every property the twin is given. What changed is *when* it is called: a `decoy` ball now
	 * schedules its twin for `DECOY_SPAWN_DELAY_SECONDS` later, so the round's opening body count is one per lane and the
	 * twin walks in after the race has begun.
	 */
	private spawnDecoy(
		spawner: BasePart,
		parent: Part,
		entry: ShapePoolEntry,
		power: string,
		startSpeed: number,
	): void {
		const decoy = new Instance("Part");
		decoy.Name = "Decoy";
		decoy.Shape = parent.Shape;
		decoy.Size = parent.Size;
		decoy.Anchored = false;
		decoy.CanCollide = true;
		decoy.Material = parent.Material;
		// **The parent's colour, explicitly** (item 226). The twin copies `Shape`, `Size` and `Material` by hand and never
		// copied `Color`, which did not matter while every body was the default grey - and now would make the decoy the one
		// ball on the belt in the wrong colour, i.e. an obvious fake. A decoy that does not look like its parent is not a
		// decoy (items 77/129).
		decoy.Color = parent.Color;
		decoy.CustomPhysicalProperties = BALL_PHYSICAL_PROPERTIES;
		decoy.TopSurface = Enum.SurfaceType.Smooth;
		decoy.BottomSurface = Enum.SurfaceType.Smooth;
		decoy.CFrame = parent.CFrame.add(new Vector3(DECOY_OFFSET_STUDS, 0, 0));

		// The attribute, the collision group and the badge — the three things `setPower` does that a viewer can see, and
		// none of the two it does that the simulation acts on. Applied before `Parent` for the same reason the parent's is:
		// a body must never exist for a frame looking like a ball it is not.
		presentPower(decoy, power, entry.size.X / 2);

		// The six face textures, before `Parent` so they arrive as one tree rather than as separate child creations — the
		// same ordering `spawnBall` uses. This consumes one slot of `BALL_TEXTURE_LOG_LIMIT`, which is instrumentation for
		// the parent's spawn path; a decoy being logged there is acceptable and no longer distinguishable in the log.
		//
		// **The twin needs its own mesh, and it does not inherit one by spawning** (item 242). `spawnDecoy` builds a bare
		// `Part` and copies `Shape`, `Size`, `Material` and `Color` by hand - it never calls `spawnBall` - so a twin of a
		// modelled ball would be a plain sphere beside a mesh. That is not a cosmetic difference: the decoy power exists so a
		// viewer cannot tell the twin from the parent, so a twin that looks different makes the power do the opposite of its
		// job. The pick is read from the *parent*, which is the only body that has one, exactly as `AvatarUserId` above is.
		//
		// **The same boolean gates the twin's markers** (item 243), for exactly the same reason: a meshed parent with three
		// Neon markers beside a meshed twin without them is a pair a viewer can tell apart at a glance, which is the one thing
		// the power must not allow. Computed once here and read twice, mirroring `spawnBall`.
		const hasModel = this.attachBallModel(decoy, chosenBallIdOf(parent));
		if (!hasModel) {
			this.attachBallTexture(decoy, entry);
		}

		// **The display identity, before `Parent` like every other attribute a body is drawn from** (item 193). Read from the
		// *parent*, which is the only body that has owner attributes at all: the twin is ownerless by design, so without this
		// key every client would see a bare ball — and a bare ball beside an identical one is the fake, which is the one thing
		// items 77 and 129 must not allow. `AvatarUserId` is a display key and the simulation never reads it; `OwnerUserId` is
		// still absent on this body and remains the only competition key.
		const parentIdentity = this.identityOf(parent);
		if (parentIdentity !== undefined) {
			decoy.SetAttribute(AVATAR_USER_ID_ATTRIBUTE, parentIdentity.userId);
		}

		// **No `ChosenBallId`.** It is a label for "the ball a player picked", and no player picked this body; every reader
		// of it either filters on an owner (`applyChosenBall`) or is a log line that would then lie.
		decoy.Parent = this.ballsFolder();
		CollectionService.AddTag(decoy, TAGS.ball);

		this.startSpeeds.set(decoy, startSpeed);
		decoy.SetAttribute(BALL_SPEED_ATTRIBUTE, startSpeed);
		// A twin carries no `OwnerUserId` (item 77), so it is a bot by the same test the tick applies and sways like one.
		this.seedBotSway(decoy);

		// After `Parent`, for the reason the parent's markers are: the poles and the ring are anchored and carry their local
		// offset as attributes, so they need the body to be in the DataModel before `CFrame.ToObjectSpace` has a meaningful
		// frame. Without them the decoy is a sphere with textures and a badge but no spinning cues, which reads as a
		// different object the moment it moves.
		//
		// **And skipped when the twin is meshed** (item 243), on the same `hasModel` computed above. Read the comment there:
		// the whole point of a decoy is that nobody can tell it from its parent, so the two bodies must agree about their
		// markers as well as about their art.
		if (!hasModel) {
			this.attachBallMarkers(decoy, entry);
		}

		this.liveBalls.push(decoy);
		this.ballKillY.set(decoy, this.readNumber(spawner, SPAWNER_KILL_Y_ATTRIBUTE, this.deriveKillY()));

		// The link the `DecoyOutline` remote answers from — see `decoysByParent` for why it is a map and not an attribute.
		this.decoysByParent.set(parent, decoy);

		// **The twin leaves the world in the same frame as its parent (item 148).** `forgetDecoy` is the rule, and it destroys
		// the twin whenever a parent's link is dropped — but its callers are not timely. `destroyBall` calls it directly, so a
		// `KillY` cull is immediate; a `left-belt` elimination is not: `RoundService.settleEliminations` calls `Destroy()` on
		// the body itself, and the spawner only notices on the next `cleanup` pass, which runs every
		// `CLEANUP_INTERVAL_SECONDS`. Half a second of a fake ball still rolling is exactly the kind of leftover body this
		// round exists to remove, so the parent's own death signal closes the gap: `Destroying` fires inside the `Destroy()`
		// call, whichever path made it, and calls the same `forgetDecoy`.
		//
		// The connection needs no disconnect: it dies with the parent instance, and the second `forgetDecoy` that
		// `pruneDestroyedBalls` will make a moment later finds no entry and does nothing.
		parent.Destroying.Connect(() => this.forgetDecoy(parent));

		// The identity this twin answers with, taken now because the answer has to outlive the parent — see
		// `decoyIdentities`. The attribute above is the *same pair* as a display key; this map is what the leaderboard and the
		// `DecoyOutline` answer read server-side, and it is read here rather than earlier only because the copy is made at the
		// one moment the two bodies are known to be a pair.
		if (parentIdentity !== undefined) {
			this.decoyIdentities.set(decoy, parentIdentity);
		}
	}

	/**
	 * The twin a body spawned, if it spawned one and the twin is still alive.
	 *
	 * `undefined` covers both "this body is not a `decoy` ball" and "its twin has already been destroyed", which are the
	 * same answer to any caller: there is no second body to point at. A caller that needs to tell them apart would be
	 * asking a question nobody has to ask.
	 */
	public decoyFor(parent: BasePart): BasePart | undefined {
		const decoy = this.decoysByParent.get(parent);
		if (decoy === undefined || decoy.Parent === undefined) {
			return undefined;
		}

		return decoy;
	}

	/**
	 * Who a body *represents*, which for a twin is its parent.
	 *
	 * ## Why this exists
	 *
	 * A `decoy` twin is deliberately ownerless - `OwnerUserId` on it would make it a competitor and change the winner rule -
	 * so anything that names a body from its attributes alone sees a fake as `Decoy` and tells the whole server which body is
	 * the lie. The leaderboard is exactly that reader, and the fiction of the power depends on it not being able to tell.
	 *
	 * **The winner rule is untouched by this.** `RoundService` reads `OwnerUserId` off the *body* to decide who competes; this
	 * method answers a *display* question and writes nothing. A twin that reports its parent's identity here is still an
	 * ownerless body everywhere the simulation looks, which is the whole point of keeping the two apart.
	 *
	 * ## Why the twin's identity is a copy, not a reverse lookup
	 *
	 * This used to walk `decoysByParent` to find the parent of a given twin. That answers correctly while both bodies are
	 * alive and **silently stops answering the moment the parent dies** - `forgetDecoy` deletes the link, because the map is
	 * a record of live pairs and a dead parent has none. Since putting twins on the leaderboard, that failure has a visible
	 * cost: the orphaned twin would publish as `Decoy B7` for the rest of its life, which is the one thing the `decoy` power
	 * must never do. The parent is normally the body that dies first, so this is the ordinary case rather than a corner.
	 *
	 * The twin now carries a copy of the pair, taken at spawn (`decoyIdentities`). It costs one small table per decoy, it is
	 * one map read instead of a scan per body per second, and it outlives the parent by design.
	 *
	 * Returns `undefined` for a body with no owner and no remembered twin origin - a debug ball, a stray, or a body spawned
	 * before this build. The caller falls back to naming the body itself.
	 */
	public ownerIdentityFor(ball: BasePart): { userId: number; name: string } | undefined {
		const own = this.identityOf(ball);
		if (own !== undefined) {
			return own;
		}

		// A twin's copy, taken at spawn. It survives its parent's death, which is the case a reverse lookup through
		// `decoysByParent` cannot answer — see `decoyIdentities`.
		return this.decoyIdentities.get(ball);
	}

	/** A body's own owner attributes, or `undefined` when the pair is missing or half-written. */
	private identityOf(ball: BasePart): { userId: number; name: string } | undefined {
		const userId = ball.GetAttribute(OWNER_USER_ID_ATTRIBUTE);
		const displayName = ball.GetAttribute(OWNER_DISPLAY_NAME_ATTRIBUTE);
		if (!hasOwnerIdentity(userId, displayName) || !typeIs(userId, "number") || !typeIs(displayName, "string")) {
			return undefined;
		}

		return { userId, name: displayName };
	}

	/**
	 * Drops any decoy link involving this body, **and destroys the twin when the body that died is the parent** (item 148).
	 *
	 * Called from both death paths with whichever body died: `destroyBall` (`KillY` and the live-ball cap) and
	 * `pruneDestroyedBalls` (a body something else destroyed — which includes every `left-belt` elimination, because
	 * `RoundService.settleEliminations` destroys the body directly and only the cleanup pass notices afterwards).
	 *
	 * ## The map is cleared from both sides, and that is still what this method is primarily for
	 *
	 * A parent's death leaves an entry keyed by a body that no longer exists; a twin's death leaves an entry *valued* by one,
	 * and `decoyFor` would then answer with a dead body — the reverse scan is what removes that side. The map is at most one
	 * entry per lane, which is why the reverse pass is a loop rather than a second index that could disagree with the first.
	 *
	 * ## Why the twin is a separate body and is destroyed here rather than being a child of the parent
	 *
	 * Item 79 wrote the opposite rule and this round reverses it. The twin is deliberately **not** a child of the parent —
	 * parenting a physics body to another sees it move with it, and the twin is an independent ball — so `Destroy()` on the
	 * parent never removed it. That was right while the orphan was the intended end of a decoy's life (item 129's leaderboard
	 * work kept the twin alive so its row would not publish as `Decoy B7`). It is wrong now: once the real body is out of the
	 * round the twin is a second ball with nobody in it, and a player watching their own elimination sees a body that is not
	 * theirs still racing. **The rule is one line — the twin dies with its parent** — and it lives here so that every caller
	 * that drops a link drops the body too, including the ones that do not exist yet.
	 *
	 * The `Parent !== undefined` test is the "already gone" guard the prompt names: if the twin is the body being forgotten
	 * (the other side of the link) there is no twin to find, and if it was destroyed a moment ago by its own `KillY` or by a
	 * teardown, `Destroy()` on it would be a no-op that still looks like a second death in a stack trace.
	 */
	private forgetDecoy(ball: BasePart): void {
		// **Read before the delete.** The value is the only reference to the twin on the parent's side of the link, and the
		// delete below is what makes a second `forgetDecoy` on the same parent a silent no-op.
		const twin = this.decoysByParent.get(ball);
		this.decoysByParent.delete(ball);

		const stale = new Array<BasePart>();
		for (const [parent, decoy] of this.decoysByParent) {
			if (decoy === ball) {
				stale.push(parent);
			}
		}

		for (const parent of stale) {
			this.decoysByParent.delete(parent);
		}

		// **Only when the dead body is the twin.** `ball` is whichever body died, so this is a no-op when a *parent* dies —
		// the twin is destroyed by this method rather than left holding a name it no longer needs. Deleting the *parent's*
		// copy would be meaningless (it is keyed by the twin) and deleting the twin's copy here would be the only place that
		// second index is written from the parent's side; the twin's own prune clears it, one cleanup pass later at worst.
		this.decoyIdentities.delete(ball);

		if (twin !== undefined && twin !== ball && twin.Parent !== undefined) {
			// TEMPORARY INSTRUMENTATION (item 148). The twin's disappearance is otherwise unobservable in the log: the parent
			// has a `[Round] eliminated` line and the twin has nothing, so a round that failed to take it would look exactly
			// like a round that did. At most one line per lane per round. Retire it with the other temporary blocks.
			print(`[Decoy] twin ${twin.GetFullName()} destroyed with parent ${ball.GetFullName()}`);
			twin.Destroy();
		}
	}

	private ballsFolder(): Folder {
		const existing = Workspace.FindFirstChild("SpawnedBalls");
		if (existing !== undefined && existing.IsA("Folder")) {
			return existing;
		}

		const folder = new Instance("Folder");
		folder.Name = "SpawnedBalls";
		folder.Parent = Workspace;
		return folder;
	}

	// #endregion

	// #region the reference-speed model

	/**
	 * Decays every ball's speed and hands the engine a velocity derived from it.
	 *
	 * ## The model, for a reader who has not seen the brief
	 *
	 * The belt is **not physical any more**. `BELT_SPEED` (`DEFAULT_BELT_SPEED`, 10) is a fixed reference
	 * number. Each ball carries `BALL_SPEED` as an attribute, starts at `BALL_SPEED_START` (the same 10), and
	 * decays toward `BALL_SPEED_MIN` at `BALL_SPEED_DECAY_RATE`.
	 *
	 * Every tick the ball's velocity **along the belt** is set to `RELATIVE_SPEED = BALL_SPEED - BELT_SPEED`:
	 * zero at the start (the ball holds station), negative once decay has begun (the ball slides toward the
	 * back edge), and positive only after a pickup (the ball drifts back toward the front edge, away from
	 * elimination). The sign is the whole design: **negative loses ground, positive gains it.**
	 *
	 * ## Which way is which ? the axis, stated once
	 *
	 * **Along-belt is the belt's `RightVector`**, whatever that vector happens to be in world space: this scene's belt runs
	 * along **world `-Z`** (`rightVector=(0, 0, -1)` in the bind line), and an earlier fixture ran along `+X`. Every number
	 * here is therefore expressed as a dot product with `getBeltRightVector()` and never as a world axis ? a sign written
	 * against `X` would be silently wrong on the next scene, which is the class of bug `PICKUP_X_MIN` was deleted for.
	 *
	 * That is the naming trap worth the paragraph: `RightVector` *sounds* lateral and is not. For a part whose long axis is
	 * its local `X`, `RightVector` is the **long** axis, and this tree uses it for exactly that everywhere ? this loop, and
	 * every log field that measures a ball's along-belt velocity as a dot product with it. A reader who assumes
	 * "right = lateral" gets the sign of `relative` backwards and writes a ball that moves across the belt instead of along
	 * it. **Lateral is `RightVector:Cross(UpVector)`** - world `+X` on this scene's belt - and the code that owns it is the
	 * steering write below.
	 *
	 * In this model **`+RightVector` is toward the back** ? the exit end, where a ball is eliminated ? and **`-RightVector` is
	 * toward the front**, the spawn end. Decay therefore moves a ball toward the back and a boost moves it toward the front,
	 * which is why the write below multiplies by `-relative`: a positive `RELATIVE_SPEED` must become motion toward
	 * `-RightVector`.
	 *
	 * ## The two frames, and why every number here says which
	 *
	 * The belt's `Origin` is its **geometric centre**, so `PointToObjectSpace` — the frame behind every `local=` log
	 * field and every footprint test — measures from the middle of the belt: **code-frame X runs `-28 .. +28` and
	 * code-frame Z runs `-6 .. +6`** for this scene's 56x1x12 belt. The way a player and the design briefs think about
	 * the same belt is the **user frame**, measured from the front edge and the left edge: **`user-X = code-X + 28`**
	 * (so `0` is the very front edge and the belt runs `0 .. 56`) and **`user-Z = code-Z + 6`** (so the belt spans
	 * `0 .. 12`). **The two offsets are 28 on X and 6 on Z.** A ball spawns at code-frame X `-23` (user-X `5`) and is
	 * eliminated at code-frame X `+28` (user-X `56`).
	 *
	 * From the **front looking toward the back** — the fixed viewpoint these comments use — **positive Z is on the
	 * viewer's right (quad 1) and negative Z on the viewer's left (quad 4)**. "The belt lives in quads 1 and 4" is that
	 * statement once the origin is moved to the front-left corner in the user frame; in the code frame the same fact is
	 * "Z is not centred on zero at the edges, it is centred on the belt".
	 *
	 * ## Why the velocity is *set* and the other components are preserved
	 *
	 * `AssemblyLinearVelocity` is replaced only along the along-belt axis — only the component on `RightVector`. The
	 * vertical component is left to gravity (the ball still has to land, bounce and settle), so writing a full
	 * velocity vector every tick would flatten it and a ball that could not fall would never settle onto the floor slab.
	 *
	 * **The lateral component is the one exception, and it is deliberate.** The steering write below rewrites it for
	 * every ball, because a player's input expressed as velocity has to be written as velocity. The
	 * consequence is that a ball knocked sideways has its sideways motion overwritten on the next tick rather than
	 * carried: steering is the only lateral intent this model has, and a collision is not allowed to leave a ball riding
	 * off the wave.
	 *
	 * **"Overwritten" is a claim the write has to earn.** It wrote `add(lateral)` on top of the carried component until
	 * item 151, which is an integrator rather than a setter and turned each ball into a driven oscillator; the comment at
	 * that line carries the arithmetic and the symptom.
	 *
	 * **This loop is the only writer of the along-belt component, and it runs on `Heartbeat`.** Anything else that writes
	 * `AssemblyLinearVelocity` along `±X` between two ticks is overwritten here before it can accumulate, which is why the
	 * `BALL_SPEED` attribute is the only lever any other module has over a ball's motion.
	 *
	 * ## The inactive round writes nothing, and that is the whole of the freeze
	 *
	 * **`if (!this.roundActive) { return; }` is the first line, so an inactive round writes no along-belt velocity, no
	 * lateral term, no `BALL_SPEED` decay and no `tickDelta`.** The flag is set in `enterPlaying` and cleared in `PostGame` and on
	 * every teardown, so it is false for all of `Waiting` (see `enterWaiting`: "Not `true` any more").
	 *
	 * It is worth writing down because the *opposite* change is the tempting one, and it is a bug: **zeroing the along-belt
	 * component instead of skipping the write would produce the maximum drift.** `setRoundActive(false)` zeroes
	 * `BALL_SPEED`, and the write is `right.mul(-(BALL_SPEED - BELT_SPEED))`, so `BALL_SPEED = 0` yields
	 * `-(-10) = +10` toward the exit ? full belt speed, in the direction of elimination, produced by the call that was meant
	 * to stop the ball. "No write" and "a zero write" are different states and only one of them leaves the body to gravity.
	 *
	 * **The arithmetic that proved it is in the sample line, and it was misread once.** That line used to print
	 * `RELATIVE_SPEED=${'$'}{ballSpeed - beltSpeed}`, which reads `-10` on a `Waiting` body that is not moving at all ? it is
	 * the velocity the model *would* write if it ran. It now prints the honest pair: `MODEL_RELATIVE=` for that arithmetic
	 * and `along=` for the body's own velocity projected on the belt's axis, plus `roundActive=`. One run settles it:
	 * `along` sits at `0.012`, then `0.019`, then `0.000` for the rest of `Waiting`.
	 *
	 * ## Why the attribute and not a service-side map
	 *
	 * The attribute is on the body, replicates with it, and dies with it — no cleanup on any of the four death paths, and
	 * a pickup (a different service) can raise it without an API call into this one.
	 *
	 * ## What it skips
	 *
	 * Only balls still parented are touched. The live array already holds exactly those, and the `Parent` test catches a
	 * body destroyed by `RoundService` between two frames, which would otherwise have its velocity written after the
	 * engine had already removed it.
	 */
	/**
	 * **Stops a body travelling horizontally while the round is not running** (item 198).
	 *
	 * ## The bug this fixes, measured
	 *
	 * `stepBallSpeeds` returns while inactive, so the *model* writes nothing -- and that was not enough. Bodies spawn a few
	 * studs above the invisible floor slab and fall onto it during `Waiting`, and the landing itself moves them along the
	 * belt: the client probe added in item 197 caught four of eight bodies sliding **1.0-2.1 studs in world `Z`** in the
	 * first second, and `spin-probe` still read `|v| = 6.605` two seconds in. That is the "balls slide in `Waiting`" report,
	 * and gating the model's own write could never have fixed it: the velocity came from contact resolution, not from
	 * `BALL_SPEED`.
	 *
	 * ## What it does, and what it deliberately leaves alone
	 *
	 * It removes the **horizontal** part of the velocity -- along `RightVector` and along `right x up` -- and writes nothing
	 * else. **`Y` is untouched**, so gravity still pulls a body down and one spawned into `Waiting` still lands instead of
	 * hanging. That is the difference between this and a freeze: a freeze needs an `Anchored` toggle and a second thing to get
	 * wrong on every death path.
	 *
	 * **It is not a second model of motion.** It reads the same two axes the active path decomposes with, and it computes no
	 * `relative`, no decay and no lateral term -- which is why it cannot reproduce the trap this file's docblock records: writing
	 * `right x -(BALL_SPEED - BELT_SPEED)` with a zeroed attribute is `+10` toward the exit, while writing **nothing along the
	 * belt at all** is the only expression of "not moving".
	 *
	 * ## Why it costs nothing
	 *
	 * A resting body's horizontal velocity is contact noise (~1e-4), which the threshold skips, so after the first couple of
	 * seconds of a phase this writes no properties at all.
	 */
	private holdBodies(): void {
		const frame = this.treadmill.getBeltFrame();
		if (frame === undefined) {
			return;
		}

		const right = frame.RightVector;
		const across = right.Cross(frame.UpVector).Unit;
		let held = 0;

		for (const ball of this.liveBalls) {
			if (ball.Parent === undefined) {
				continue;
			}

			const velocity = ball.AssemblyLinearVelocity;
			const along = velocity.Dot(right);
			const lateral = velocity.Dot(across);

			if (math.abs(along) < HOLD_VELOCITY_EPSILON && math.abs(lateral) < HOLD_VELOCITY_EPSILON) {
				continue;
			}

			// `sub` twice, keeping every other component: `Y` is gravity's, and on a belt that is not level the belt's own up is
			// not world `Y`, so subtracting the two horizontal axes is the form that stays correct for any fixture.
			ball.AssemblyLinearVelocity = velocity.sub(right.mul(along)).sub(across.mul(lateral));
			held++;
		}

		// One line per inactive stretch, not per frame: this reports that the hold engaged and how many bodies it caught, which
		// is the number that proves the settling slide happened at all.
		if (held > 0) {
			this.heldThisPhase += held;
			if (!this.holdReported) {
				this.holdReported = true;
				print(
					`[Spawner] hold engaged: ${held} body/bodies had horizontal velocity with the round inactive (along-belt motion from settling, removed; Y left to gravity)`,
				);
			}
		}
	}

	/**
	 * Draws a bot's wave parameters, once, at spawn (item 221; the tree's own draw from items 107/153).
	 *
	 * Two independent draws:
	 *
	 * - **The rate**, uniform over `1 - SWAY_FREQUENCY_JITTER .. 1 + SWAY_FREQUENCY_JITTER`. Drawn once and never redrawn: a
	 *   rate that wandered would make the velocity term wrong for the phase the ball is actually at.
	 * - **The phase**, as a **stride** rather than a plain uniform draw. A uniform draw is only spread *on average*, and the
	 *   log that prompted item 153's second half showed seven balls inside a `3 s` window of a `10 s` cycle - an ordinary
	 *   sample that the eye reads as a synchronised field. The golden-ratio conjugate places each new phase as far as
	 *   possible from every phase already used, and the per-spawn rotation keeps the sequence from being the same picture
	 *   every boot.
	 */
	private seedBotSway(ball: BasePart): void {
		const multiplier = 1 + (math.random() * 2 - 1) * SWAY_FREQUENCY_JITTER;
		const stride = this.botSwaySpawns * ((math.sqrt(5) - 1) / 2);
		this.botSwaySpawns++;

		this.botSway.set(ball, {
			phase: ((math.random() + stride) % 1) * SWAY_PHASE_JITTER,
			elapsed: 0,
			omega: 2 * math.pi * SWAY_FREQUENCY_HZ * multiplier,
		});
	}

	/**
	 * One bot's lateral rate for this tick: the wave's derivative plus the correction that holds it on the wave's position.
	 *
	 * Returns `0` for a body with no entry, which is every player body - so a player body whose owner attribute arrives one
	 * frame late reads as "not steering" rather than as a sway it should never have had.
	 *
	 * **The `elapsed` accumulator is this ball's own clock, not `os.clock()`.** `os.clock()` is CPU time shared by every
	 * ball, so a ball spawned late would begin part-way into the wave at a velocity unrelated to its phase. Accumulating the
	 * same `dt` the engine integrates with keeps position and velocity in one time base.
	 */
	private botSwayRate(ball: BasePart, localZ: number, dt: number): number {
		const state = this.botSway.get(ball);
		if (state === undefined) {
			return 0;
		}

		state.elapsed += dt;

		const angle = state.omega * state.elapsed + state.phase;
		const targetZ = math.sin(angle) * SWAY_AMPLITUDE;

		return SWAY_AMPLITUDE * state.omega * math.cos(angle) + (targetZ - localZ) / SWAY_TRACK_SECONDS;
	}

	/**
	 * Stores one client's steering axis, after validating it (item 220).
	 *
	 * ## Why the validation is here and not on the client
	 * A remote handler is the boundary; a client is not trusted. The checks are the three that make a number usable as an axis:
	 * it is a number, it is not `NaN` (which is a `number` in Luau and would poison every velocity it touched), and it is inside
	 * `-1 .. 1`. Out-of-range values are **clamped rather than rejected** - a controller that sends `1.0001` from a rounding
	 * error is not an attack, and clamping costs one call.
	 *
	 * **Invalid values are dropped silently.** The alternative is a log line per bad message, which is a remote anyone can spam;
	 * the axis a player actually got is already visible in the `[Spawner] steer` line.
	 *
	 * ## Why the first store per round is logged
	 * "The ball does not steer" has two causes that look identical from outside: the client never sent an axis, or the server
	 * never applied one. One line per player per round answers which, and a player holding a key sends exactly one message, so
	 * the line is quiet. `steerLogged` is cleared in `setRoundActive(true)`.
	 */
	private storeSteerAxis(player: Player, lateralValue: unknown, slowValue: unknown): void {
		if (!typeIs(lateralValue, "number") || lateralValue !== lateralValue) {
			return;
		}

		if (!typeIs(slowValue, "number") || slowValue !== slowValue) {
			return;
		}

		const lateral = math.clamp(lateralValue, -1, 1);
		const slow = math.clamp(slowValue, -1, 1);
		this.steerAxes.set(player.UserId, { lateral, slow });

		if ((lateral !== 0 || slow !== 0) && !this.steerLogged.has(player.UserId)) {
			this.steerLogged.add(player.UserId);
			print(`[Spawner] steer player=${player.Name} lateral=${formatNumber(lateral)} slow=${formatNumber(slow)}`);
		}
	}

	/**
	 * Records a jump press if the cooldown allows it, and says so once per accepted press (item 222).
	 *
	 * **Two gates, both silent on refusal.** No input outside a round (`!roundActive`), and no second press inside
	 * `JUMP_COOLDOWN_SECONDS`. Silence is deliberate: a refused press is the normal outcome of mashing the button, and a log
	 * line per refusal would be a log line per button-press.
	 *
	 * **The accepted line fires per jump**, unlike `[Spawner] steer`, because a jump is an event rather than a state: the
	 * question it answers is "did the server accept the press the player felt", and two accepted jumps a second apart are two
	 * facts worth seeing.
	 */
	private queueJump(player: Player): void {
		if (!this.roundActive) {
			return;
		}

		const now = os.clock();
		const last = this.lastJumpAt.get(player.UserId) ?? 0;
		if (now - last < JUMP_COOLDOWN_SECONDS) {
			return;
		}

		this.lastJumpAt.set(player.UserId, now);
		this.jumpQueue.add(player.UserId);
		print(`[Spawner] jump player=${player.Name}`);
	}

	private stepBallSpeeds(dt: number): void {
		if (!this.roundActive) {
			this.holdBodies();
			return;
		}

		// The **reference** speed, not the ramp: `BALL_SPEED_START` equals it, so `RELATIVE_SPEED` starts at exactly
		// zero on the first `Playing` tick and only moves when decay or a pickup moves `BALL_SPEED`.
		const beltSpeed = this.treadmill.getReferenceBeltSpeed();
		const right = this.treadmill.getBeltRightVector();
		// Read once for the whole loop: it is the frame every ball's `localZ` is measured in.
		const beltFrame = this.treadmill.getBeltFrame();
		// Hoisted with the frame: the rocket's trigger is a fraction of the belt's length (item 204), and re-reading it per
		// ball would walk the bound-surface list fifty times a tick for a number that cannot change inside one tick.
		const beltLength = this.treadmill.getBeltLength();
		// **The lateral axis, once per tick** (item 220). It used to be computed inside the sway's per-ball branch because
		// only swaying bodies needed it; every body needs it now, and it is a `CFrame` read rather than a per-ball one, so it
		// is hoisted beside `right`. `RightVector:Cross(UpVector)` and not `LookVector` - see the axis note on the write below.
		const across = beltFrame === undefined ? undefined : beltFrame.RightVector.Cross(beltFrame.UpVector).Unit;

		for (const ball of this.liveBalls) {
			if (ball.Parent === undefined) {
				continue;
			}

			const speed = this.readNumber(ball, BALL_SPEED_ATTRIBUTE, BALL_SPEED_START);

			// **The owner is read once here and used twice** (item 222): the slow input drains `BALL_SPEED` below, the lateral
			// input is written as velocity further down, and both are keyed by the same `UserId`. Reading the attribute twice
			// would be two lookups for one fact, and a body whose owner replicated between them would take its slow and its
			// steer from different players.
			const ownerId = ball.GetAttribute(OWNER_USER_ID_ATTRIBUTE);
			const isPlayerBody = typeIs(ownerId, "number") && ownerId > 0;
			const axes = isPlayerBody && typeIs(ownerId, "number") ? this.steerAxes.get(ownerId) : undefined;
			const slowAxis = axes === undefined ? 0 : axes.slow;

			// `decayed`, not `next`: `next` is a Lua global and roblox-ts rejects the identifier outright.
			const decayed = math.max(BALL_SPEED_MIN, speed - BALL_SPEED_DECAY_RATE * dt);

			// **The powers speak once per ball per tick, and this loop is still the only writer.** `tickDelta` returns a
			// signed delta — a rocket's snap, an eclipse or magnet victim's extra decay — and the clamp is applied here so
			// that every contributor's arithmetic lands inside the model's range exactly once. A power that clamped its own
			// delta would disagree with one that did not.
			// **The one frame of belt-local position the rocket's trigger needs (item 204).** Read here because `tickDelta` runs
			// first and the trigger is a *position* now: the loop is already the only place that knows the belt frame, so this is
			// one component of a transform the tick needs anyway - not a second lookup, and there is no clock to compare
			// against any more.
			const beltOffset = beltFrame === undefined ? undefined : beltFrame.PointToObjectSpace(ball.Position);
			const delta = tickDelta(ball, {
				dt,
				roundActive: true,
				alongPosition: beltOffset === undefined ? 0 : beltOffset.X,
				beltLength,
			});
			// ## The slow input: a brake that costs ground (item 222)
			//
			// **It is a term in this sum, not a second clamp.** `delta` is the powers' contribution and `slowDrain` is the
			// player's; both land in one expression, and the single `math.clamp` below applies to the total. A second clamp
			// would be a second writer to `BALL_SPEED` in the same tick, which is what item 74 exists to prevent.
			//
			// **What the player sees is the mechanic, not a bug.** The ball's rotation is driven by `BALL_SPEED`, so draining it
			// slows the roll while `BELT_SPEED` - the belt's own texture - carries on unchanged. The ball looks like it is
			// rolling more slowly while the floor keeps moving under it, and because the along-belt velocity is `-relative`, a
			// ball at `BALL_SPEED = 0` is travelling toward the exit at the full belt speed. Slowing down is *how you lose
			// ground*, and the ball's own spin is the honest report of that.
			//
			// At `BALL_SPEED = 10` a fully held input drains `2 + SLOW_DRAIN_RATE = 27`/s - the natural decay plus `25` - so the
			// ball reaches `BALL_SPEED_MIN` in `0.37 s` rather than the `5 s` the decay alone would take, and then stops falling:
			// the clamp is the floor, so holding the key past that point is free rather than punishing. A boosted ball at
			// `BOOST_TARGET_BALL_SPEED = 80` needs `2.96 s` of full hold for the same trip, which is the range this one number
			// has to serve.
			const slowDrain = -slowAxis * SLOW_DRAIN_RATE * dt;
			// `advanced`, not `next`: `next` is a Lua global and roblox-ts rejects the identifier outright — the same
			// reason the line above calls its intermediate `decayed`.
			const advanced = math.clamp(decayed + delta + slowDrain, BALL_SPEED_MIN, BALL_SPEED_MAX);
			if (advanced !== speed) {
				ball.SetAttribute(BALL_SPEED_ATTRIBUTE, advanced);
			}

			const relative = advanced - beltSpeed;
			// **`Boosted` first, then `TailWind` fed from it.** The ordering is the precedence guarantee: a client reading both
			// attributes in one frame can never see them both true, because the earlier write is the later write's input.
			const boosted = this.writeBoosted(ball, advanced, beltSpeed);
			this.writeTailWind(ball, relative, advanced, boosted);
			// **Third, and fed both of the above** (item 204). The afterimage needs `Boosted` (the state it draws) *and* the
			// body's power (which boosted bodies earn it), so it can only be settled after `Boosted` exists for this tick and
			// in the one place that knows the power without a second module reading the attribute.
			this.writeSprinterAfterimage(ball, boosted);
			const velocity = ball.AssemblyLinearVelocity;
			const along = velocity.Dot(right);

			// ## The lateral axis: the player's steering (item 220)
			//
			// The lateral component of the velocity is **owned by this model**, the same way the along-belt component is. Two
			// terms go into it:
			//
			// - **`axis * STEER_SPEED`**, the player's own input. `axis` comes from `steerAxes` keyed by the body's
			//   `OwnerUserId`, so a player's ball steers, a `decoy` twin (no owner) does not, and a `Debug#N` bot (a negative
			//   synthetic id that is never in the map) does not. Bots therefore sit in their lane - **the trade this round
			//   makes**, named here because a still field reads as an empty one and bot AI is the lever, not a sine wave.
			// - **The contact shove**, as a decaying impulse (item 203). It stays additive: a collision is not something the
			//   player did, and it is the only lateral motion a body without an owner ever gets.
			//
			// **The axis is world `RightVector:Cross(UpVector)`, not `LookVector`.** A `CFrame`'s `LookVector` is its `-Z`, so
			// using it as "right" gets the sign of the input backwards and steers a ball across the belt when the player aims
			// along it. `Across` is horizontal, so `Y` still belongs to gravity.
			const frame = beltFrame;
			if (frame === undefined || across === undefined) {
				// No belt frame yet (a scene with no bound surface): the along-belt component is all this model can write, and
				// that is what it writes. Unchanged from the sway era - this branch never had lateral intent either.
				ball.AssemblyLinearVelocity = velocity.sub(right.mul(along)).add(right.mul(-relative));
				continue;
			}

			// **One lateral source per body, decided by the owner (item 221).**
			//
			// - **A player body** (`OwnerUserId > 0`) takes `steerAxes`, the axis their client sent.
			// - **A bot body** - `Debug#N` with a negative synthetic id, or a `decoy` twin with no attribute at all - has no
			//   intent to consult, so it gets the sine wave the tree had before steering existed.
			//
			// The split is one comparison on the same attribute the whole file already keys ownership off, and it is the only
			// place either source is chosen: `steerAxes` is never written for a bot, and `botSway` is never seeded for a
			// player. `ownerId`, `isPlayerBody` and `axes` were read at the top of the loop - the slow input needs the same
			// two facts, so they are settled once.
			//
			// `localZ` is where the ball is across the belt - the quantity a swaying bot's correction pulls toward its wave. It is
			// taken for every body rather than inside the bot branch because it is one transform on a frame the tick already
			// holds, and a branch to save it would cost more than it saves.
			const localZ = frame.PointToObjectSpace(ball.Position).Z;
			// **Chosen by the body, not by whether the map has an entry** (item 223). Keying this off `axes === undefined` meant a
			// player whose first axis message had not arrived - or whose messages were all being dropped, which is what item 222
			// did - fell through to the *bot* branch. That branch returns `0` for a body with no sway state, so the symptom was
			// "no steering" with nothing in the log naming the real cause. A player body steers or does nothing; only a body with
			// no player behind it can sway.
			const lateralRate = isPlayerBody
				? axes === undefined
					? 0
					: axes.lateral * STEER_SPEED
				: this.botSwayRate(ball, localZ, dt);
			const steer = across.mul(lateralRate);

			// **The lateral component is removed before this tick's terms are added (item 151).**
			//
			// This line used to read `velocity.sub(right.mul(along)).add(right.mul(-relative)).add(lateral)`, which keeps
			// whatever lateral velocity the ball already had and adds the new rate **on top of it**. That is not the same
			// system: setting the axis makes an error in position or velocity decay, while adding to it makes every
			// contribution an oscillator that overshoots and rings. Item 151 fixed it for the sway; the same argument is why it
			// stays now that the term is the player's - a steering write must *set* the axis, so physics cannot leave a ball
			// compounding sideways motion on top of the input.
			//
			// Subtracting `across * velocity.Dot(across)` first is that whole statement, and it is identical to the one the
			// docblock above already makes ("knocked sideways ... overwritten on the next tick rather than carried"). `across`
			// is horizontal, so the vertical component still belongs to gravity and a ball in the air still falls.
			const carriedLateral = velocity.Dot(across);

			// **The contact shove, applied by the writer that owns both axes (item 203).** A collision handler cannot leave a
			// *velocity* behind: the `sub(across ...)` above removes the lateral one a tick later, and the `sub(right ...)`
			// below replaces the along-belt one on every tick. It can leave an *impulse*, and that is what this reads.
			//
			// **Both components are applied, not just the lateral one.** Until item 203 this read
			// `across.mul(shoveImpulse.Dot(across))`, which silently discarded the normal's along-belt part: a body struck from
			// directly behind has a normal that is almost entirely `right`, so it received almost no shove at all, and every
			// contact that did register read as a sideways flick regardless of where it came from.
			//
			// `right` and `across` are orthogonal and both horizontal for a belt whose `RightVector` is horizontal, so the two
			// dot products reconstruct the impulse and nothing is dropped; `Y` still belongs to gravity. The peak is still
			// `BALL_COLLISION_SHOVE_SPEED`, because `clampShove` caps the **vector** - a dead-on contact is one full shove along
			// the belt rather than half of one on each axis.
			// **`-relative` because `RightVector` points toward the back.** `RightVector` is `+X`, and in this model `+X` is toward
			// the back (code-frame `+28` at the edge); `-X` is toward the front, where the ball spawns. A positive
			// `RELATIVE_SPEED` means the ball is faster than the reference and must gain ground toward the **front**, which is
			// `-RightVector` in world space - so the multiply is negated. The sign is the model's, not the world's. With
			// `+relative` a ball decays toward the front and leaves at the edge it spawned beside, which is how this was found.

			const shoveImpulse = lateralShoveFor(ball, dt);
			const lateralShove = across.mul(shoveImpulse.Dot(across));
			const alongShove = right.mul(shoveImpulse.Dot(right));
			ball.AssemblyLinearVelocity = velocity
				.sub(right.mul(along))
				.sub(across.mul(carriedLateral))
				.add(right.mul(-relative))
				.add(steer)
				.add(lateralShove)
				.add(alongShove);

			// ## The jump (item 222)
			//
			// **The pop's mechanism, triggered by a press instead of a contact**: reconstruct from the current vector and replace
			// only `Y`, so the model-owned along-belt component and the lateral component this tick just wrote both survive. The
			// write is byte-identical to `writePopY` in `server/powers/index.ts`, and `JUMP_IMPULSE` is its own constant with the
			// same value as `BALL_COLLISION_POP_UPWARD_SPEED` by design rather than by reference.
			//
			// **Applied here, after the velocity write, and it is the last write of the tick on purpose.** Before it, this tick's
			// lateral and along-belt assignments would overwrite the impulse's X and Z - which are the same values anyway - but
			// more importantly the *next* tick's `along` read has to see the ball's real velocity, and the Y component is the one
			// nothing else writes. Applying it last means the jump cannot be undone by this function on the frame it fires, and
			// the physics step that follows is the one that launches the ball.
			//
			// **Consumed, not queued.** The entry is deleted the moment it is applied, so one press is one impulse even if the
			// player keeps the key down: the client fires on `Begin` only, and the server has already rate-limited the press.
			if (isPlayerBody && typeIs(ownerId, "number") && this.jumpQueue.has(ownerId)) {
				this.jumpQueue.delete(ownerId);
				const jumping = ball.AssemblyLinearVelocity;
				ball.AssemblyLinearVelocity = new Vector3(jumping.X, JUMP_IMPULSE, jumping.Z);
			}

			continue;
		}
	}

	/**
	 * Settles a ball's `Boosted` attribute from the two numbers this tick already computed.
	 *
	 * ## Why the answer is an attribute rather than a server-side map
	 *
	 * The effect it drives is built on each **client**, from a cloned asset parented to the ball — and a client cannot read
	 * server-side state. The attribute replicates with the body, dies with it, and needs no cleanup on any of the four death
	 * paths, which is the same argument `BALL_SPEED` itself is stored under.
	 *
	 * ## Why two thresholds and not one
	 *
	 * A single `BALL_SPEED >= BELT_SPEED` test would flip the flag on and off on consecutive frames as a decaying ball
	 * crossed the reference: `10.001` is boosted, `9.999` is not, and at `0.1` studs/s of decay the ball sits inside that
	 * +/- one-frame margin for a fifth of a second — long enough to strobe the effect. The band
	 * (`BOOST_HYSTERESIS`, 0.5 studs/s either side of nothing) means a ball becomes boosted on one confident edge and
	 * stops on another, and in between it keeps what it had.
	 *
	 * ## Why it is written here, on this line, and only on a change
	 *
	 * This is the one place that reads `BALL_SPEED` *after* every contributor has landed — the decay, the powers' delta and
	 * the clamp — so it is the only place that can answer the question correctly. It writes **only when the value actually
	 * changes**: the attribute replicates, and re-writing the same boolean sixty times a second per ball would be traffic
	 * carrying no information. The write happens in the same tick as the velocity write below it, so a client that reads
	 * `Boosted` and the body's velocity in one frame cannot see them disagree.
	 *
	 * **It returns the settled value**, because `TailWind` (item 100) has to know it without reading the attribute back — see
	 * `writeTailWind`. `undefined` means "still inside the band and never written", which is not the same as `false` and must
	 * not be treated as it.
	 */
	private writeBoosted(ball: BasePart, speed: number, beltSpeed: number): boolean | undefined {
		// `undefined` is a body that has not ticked yet; it behaves as `false` until the first write, and inside the band it
		// stays unset rather than being invented — the spawn draw guarantees the first tick is above the band anyway. The
		// narrowing is explicit because `GetAttribute` returns `AttributeValue`, not `boolean | undefined`.
		const raw = ball.GetAttribute(BOOSTED_ATTRIBUTE);
		const current = typeIs(raw, "boolean") ? raw : undefined;

		let settled = current;

		if (speed >= beltSpeed) {
			settled = true;
		} else if (speed < beltSpeed - BOOST_HYSTERESIS) {
			settled = false;
		}

		if (settled !== current && settled !== undefined) {
			ball.SetAttribute(BOOSTED_ATTRIBUTE, settled);
			// **The transition, on the wire (item 207).** `[WindBoost]` has never printed anything after its mount line, so
			// "the effect mounts and never fires" could not be told apart from "the server never wrote the attribute" - and
			// for a whole session the second was assumed without evidence. This is the line that separates them, and it is
			// printed unconditionally rather than behind a debug flag because a body flips `Boosted` a handful of times a
			// ride: the rate is dozens per round, not thousands.
			print(
				`[Spawner] boosted ${ball.GetFullName()} = ${tostring(settled)} (speed=${formatNumber(speed)} belt=${formatNumber(beltSpeed)} relative=${formatNumber(speed - beltSpeed)})`,
			);
		}

		return settled;
	}

	/**
	 * Settles a ball's `TailWind` attribute: the trail for a ball that is **in regular motion** — losing ground, actually
	 * travelling through the world, and not boosted.
	 *
	 * ## The condition, and why each term is there
	 *
	 * `relative < 0` — the ball is slower than the belt reference, so it is drifting toward the back edge. That is "regular
	 * motion" and it is the opposite of a boost; a ball holding station (`relative = 0`) or gaining ground is not in the state
	 * this effect describes.
	 *
	 * `speed > TAIL_WIND_MIN_BALL_SPEED` ? the ball is actually moving through the world rather than parked. A trail on a ball
	 * that is not going anywhere would be describing something that is not happening.
	 *
	 * **This used to read `SPIN_DEADBAND_SPEED`, and it is now its own constant (item 196).** The two questions were the same
	 * while the spin rate returned `0` at rest; they are not any more, because the rate is base-plus-speed and a ball at
	 * `BALL_SPEED = 0` **is** rolling (it is sliding across the tread). Sharing one number would make a retune of a spin
	 * constant silently move the threshold at which a trail appears ? the coupling item 177 spent a round undoing for the
	 * effect scales.
	 *
	 * `boosted === false` — **the precedence rule, and it lives here because this is the only place that knows both facts in the
	 * same tick.** `windBoost` and `tailWind` must never both play, and a client cannot enforce that without a second copy of
	 * the rule: two controllers each checking the other's attribute is a rule with two owners, and the second one to be edited
	 * drifts. `boosted` is the value `writeBoosted` has just settled, passed in rather than read back off the attribute, so
	 * there is no window in which the two can disagree and no second attribute read per ball per tick.
	 *
	 * `Boosted` is written **before** this on the same tick, so `Boosted = true` and `TailWind = true` can never be observed
	 * together: the ordering is the guarantee, not a convention.
	 *
	 * ## No hysteresis, and why that is safe here
	 *
	 * Every term is monotone between events. `BALL_SPEED` only decays, so it crosses `BELT_SPEED` once on the way down; the
	 * `Boosted` term already carries `BOOST_HYSTERESIS`, which holds it true until `BELT_SPEED - 0.5`, so the handover from
	 * `windBoost` to `tailWind` happens once, at `9.5`, rather than at the `10` boundary where a one-tick dither would have
	 * shown. `TAIL_WIND_MIN_BALL_SPEED` is crossed once per ride in the same direction. A pickup or a rocket raises the speed and
	 * hands the state back, which is an event and not a boundary flicker.
	 */
	private writeTailWind(ball: BasePart, relative: number, speed: number, boosted: boolean | undefined): void {
		const raw = ball.GetAttribute(TAIL_WIND_ATTRIBUTE);
		const current = typeIs(raw, "boolean") ? raw : undefined;
		const wanted = relative < 0 && speed > TAIL_WIND_MIN_BALL_SPEED && boosted === false;

		if (wanted !== current) {
			ball.SetAttribute(TAIL_WIND_ATTRIBUTE, wanted);
			// **The transition, on the wire (item 207).** Same argument as the `[Spawner] boosted` line above: `[TailWind]`
			// printed only its mount line, so a key that never fired was indistinguishable from a key the server never wrote.
			// `boosted` is printed from the **parameter**, not from a second attribute read, so the line shows the exact input
			// this decision was made from - if the two ever disagree, that is the bug and it is visible here.
			print(
				`[Spawner] tailWind ${ball.GetFullName()} = ${tostring(wanted)} (speed=${formatNumber(speed)} belt=${formatNumber(speed - relative)} relative=${formatNumber(relative)} boosted=${tostring(boosted)} minSpeed=${formatNumber(TAIL_WIND_MIN_BALL_SPEED)})`,
			);
		}
	}

	/**
	 * Settles a ball's `SprinterAfterimage` attribute: `true` only for a `sprinter` body that is currently `Boosted`.
	 *
	 * ## Why the power is read here and not passed in
	 *
	 * The caller is the tick loop, which has the speed and not the power. `POWER_ATTRIBUTE` is written once per body by
	 * `presentPower` at spawn, so this is one attribute read per ball per tick - the same order as the `BALL_SPEED` read the
	 * loop already makes, and cheaper than threading a power parameter through a function whose other three inputs came from
	 * arithmetic it had already done.
	 *
	 * ## Why it is written for every body, including `false`
	 *
	 * The alternative - write only when the condition is true - leaves the attribute at its last `true` on a body whose power
	 * or speed changed, and a stale effect is a picture that disagrees with the simulation. A `sprinter` that loses its power
	 * (a re-pick in `Waiting`, a debug spawn) or decays below `BOOST_HYSTERESIS` must lose the trail on the same tick.
	 *
	 * ## Why `boosted` is a parameter rather than re-derived
	 *
	 * Same reason `writeTailWind` takes it: `writeBoosted` has just settled the value with its hysteresis, and a second
	 * derivation here would be a second copy of the rule - the copy that drifts. `undefined` (a body that has not ticked)
	 * counts as not boosted, which is what the attribute would read anyway.
	 *
	 * ## Why the window is as long as `Boosted` and not a timer of its own
	 *
	 * `BALL_SPEED_DECAY_RATE` is slow enough that a sprinter stays above `BELT_SPEED - BOOST_HYSTERESIS` for the rest of the
	 * round, so the afterimage does too. **That is the mechanic.** A shorter duration here would be a second, invisible rule
	 * about when a ball is "still sprinting", and it would disagree with `windBoost`'s own threshold on the same body.
	 */
	private writeSprinterAfterimage(ball: BasePart, boosted: boolean | undefined): void {
		const rawPower = ball.GetAttribute(POWER_ATTRIBUTE);
		const power = typeIs(rawPower, "string") ? rawPower : "";
		const wanted = power === "sprinter" && boosted === true;

		const rawCurrent = ball.GetAttribute(SPRINTER_AFTERIMAGE_ATTRIBUTE);
		const current = typeIs(rawCurrent, "boolean") ? rawCurrent : undefined;

		if (wanted !== current) {
			ball.SetAttribute(SPRINTER_AFTERIMAGE_ATTRIBUTE, wanted);
		}
	}

	// #endregion

	// #region ghost cycle

	/**
	 * `os.clock()` at `Playing` entry, or `undefined` outside a round.
	 *
	 * The ghost cycle's phase origin (item 204). **The round's clock, not each body's spawn**: the cycle is a property of the
	 * power, so every ghost has to be intangible at the same moment or the pattern is unlearnable - and a `decoy` twin, which
	 * `presentPower` also makes a ghost, would otherwise blink on a phase of its own. This is the same choice `PowerTimers`
	 * makes for `eclipse`.
	 */
	private playingStartedAt?: number;

	/**
	 * Advances every ghost's collision group and `GhostActive` attribute to the phase the round clock is in.
	 *
	 * ## Why this lives in the spawner
	 *
	 * It needs three things at once: the round's clock origin, the live body list, and the right to write `CollisionGroup` and
	 * an attribute on a body. The spawner is the only module with all three. `powers/` is a rule module that a `BasePart` is
	 * passed into - it holds no body list and has no per-frame loop - and a separate service would have to ask the spawner for
	 * its bodies, which is a dependency pointing the wrong way. It runs from the **existing** `Heartbeat` connection
	 * immediately after `stepBallSpeeds`: no second connection, no second per-frame walk of the same list.
	 *
	 * ## Why it writes only on a change
	 *
	 * Two writes per ghost per transition is the whole traffic. An attribute write every tick per ghost would be 60 writes a
	 * second of replicated state that says nothing new. The current value is read back off the body, so the comparison needs
	 * no server-side map that would have to be kept in step with bodies dying underneath it.
	 *
	 * ## Why `GHOST_CYCLE_ENABLED = false` leaves the group alone
	 *
	 * `false` is the revert, not a half-disabled cycle: every ghost keeps whatever group `presentPower` gave it - intangible
	 * for the whole round, the behaviour before this existed - and `GhostActive` stays `false`, so the client draws an opaque
	 * skin. That is the shape a broken cycle is rolled back with, without deleting the code that will be needed again.
	 *
	 * ## The one interaction worth stating
	 *
	 * `CollisionGroup` is written by two owners now: `presentPower` at spawn (and on a re-pick) and this loop. They cannot
	 * disagree in practice - `presentPower` runs before the body is parented, and this loop only touches bodies whose `Power`
	 * is `ghost` - and a re-pick mid-round re-enters the cycle on the next tick because the attribute comparison is where the
	 * decision lives, not a stored timestamp.
	 */
	private stepGhostCycle(): void {
		if (!GHOST_CYCLE_ENABLED) {
			return;
		}

		const startedAt = this.playingStartedAt;
		if (startedAt === undefined) {
			return;
		}

		const active = ghostActiveAt(os.clock() - startedAt);

		for (const ball of this.liveBalls) {
			if (ball.Parent === undefined) {
				continue;
			}

			const rawPower = ball.GetAttribute(POWER_ATTRIBUTE);
			if (!typeIs(rawPower, "string") || rawPower !== "ghost") {
				continue;
			}

			const rawActive = ball.GetAttribute(GHOST_ACTIVE_ATTRIBUTE);
			const current = typeIs(rawActive, "boolean") ? rawActive : undefined;
			if (current === active) {
				continue;
			}

			ball.CollisionGroup = active ? GHOST_GROUP : BALL_GROUP;
			ball.SetAttribute(GHOST_ACTIVE_ATTRIBUTE, active);
			// Once per transition per ghost, which is the whole point of the `current === active` skip above: the line is
			// evidence, and evidence that prints every frame is a flood rather than evidence.
			print(
				`[Ghost] active=${tostring(active)} ball=${ball.GetFullName()} group=${ball.CollisionGroup} elapsed=${formatNumber(os.clock() - startedAt)}s`,
			);
		}
	}

	/**
	 * Returns every ghost to the group `presentPower` gave it and clears the flag.
	 *
	 * Called when a round stops rather than when it starts: the spawner is about to have its bodies cleared, and a body that
	 * outlives the phase (a debug body, a stuck spawn) must not be left intangible and half-drawn. `Playing` entry then
	 * restarts the cycle from phase `0` because `playingStartedAt` is re-stamped, so the first window is always an active one.
	 */
	private resetGhostCycle(): void {
		for (const ball of this.liveBalls) {
			if (ball.Parent === undefined) {
				continue;
			}

			const rawPower = ball.GetAttribute(POWER_ATTRIBUTE);
			if (!typeIs(rawPower, "string")) {
				continue;
			}

			ball.CollisionGroup = collisionGroupFor(rawPower);
			if (ball.GetAttribute(GHOST_ACTIVE_ATTRIBUTE) === true) {
				ball.SetAttribute(GHOST_ACTIVE_ATTRIBUTE, false);
			}
		}
	}

	// #endregion

	// #region cleanup

	private cleanup(): void {
		this.pruneDestroyedBalls();
		this.spawnDueDecoys();

		for (let index = this.liveBalls.size() - 1; index >= 0; index--) {
			const ball = this.liveBalls[index];
			// Every ball in this list got a plane when it was spawned, so the fallback is unreachable in
			// practice; it exists so a future caller that pushes without recording cannot crash the pass.
			const killY = this.ballKillY.get(ball) ?? this.deriveKillY();
			if (ball.Position.Y < killY) {
				this.destroyBall(ball, "killY");
			}
		}

		this.enforceCap();
	}

	/**
	 * Balls can leave `liveBalls` without going through `destroyBall` (a designer, another system, or
	 * `Workspace:ClearAllChildren`), and a destroyed instance still occupies the list. Dropping the
	 * dead entries keeps the oldest-first ordering honest instead of "destroying" things that are
	 * already gone.
	 */
	private pruneDestroyedBalls(): void {
		const surviving = new Array<BasePart>();
		for (const ball of this.liveBalls) {
			if (ball.Parent === undefined) {
				this.ballKillY.delete(ball);
				this.startSpeeds.delete(ball);
				this.botSway.delete(ball);
				forgetLateralShove(ball);
				forgetBallPower(ball);
				this.forgetDecoy(ball);
			} else {
				surviving.push(ball);
			}
		}
		this.liveBalls = surviving;
	}

	private enforceCap(): void {
		const cap = this.effectiveMaxLiveBalls();
		while (this.liveBalls.size() > cap) {
			const oldest = this.liveBalls[0];
			// Guard rather than trusting the loop invariant: a cap of 0 (or a list that lost an entry
			// between passes) would otherwise index past the end and destroy `undefined`.
			if (oldest === undefined) {
				break;
			}
			this.destroyBall(oldest, "cap");
		}
	}

	/**
	 * A negative `MaxLiveBalls` is clamped to 0 rather than treated as "unlimited": an attribute that
	 * says "keep at most -3 balls" is a mistake, and the safe reading of a mistake in a cap is "spawn
	 * nothing", not "spawn without limit".
	 */
	private effectiveMaxLiveBalls(): number {
		let cap: number | undefined;
		for (const spawner of this.spawners) {
			const value = this.readNumber(spawner, SPAWNER_MAX_LIVE_BALLS_ATTRIBUTE, DEFAULT_MAX_LIVE_BALLS);
			cap = cap === undefined ? value : math.min(cap, value);
		}
		return math.max(cap ?? DEFAULT_MAX_LIVE_BALLS, 0);
	}

	private destroyBall(ball: BasePart, reason: "cap" | "killY"): void {
		// TEMPORARY INSTRUMENTATION. Only cap destructions are logged: a kill-plane cull is the
		// documented, intended end of a ball's life and says nothing about the mechanic, while a cap
		// eviction is exactly the "elimination is not physics" suspicion this round exists to test.
		// The height/footprint question is answered before `Destroy()`, after which position reads 0,0,0
		// and the answer is gone.
		if (reason === "cap") {
			this.reportCapDestruction(ball);
		}

		// TEMPORARY INSTRUMENTATION. A destroyed ball can never report again, so its connection must not
		// outlive it — especially for the unlogged balls that never reach first motion.
		const observation = this.observedBalls.get(ball);
		observation?.touchedConnection?.Disconnect();
		this.observedBalls.delete(ball);
		if (this.sampleBall === ball) {
			this.sampleBall = undefined;
		}

		this.ballKillY.delete(ball);
		// `startSpeeds` and `botSway` were both missing from this block at some point: `pruneDestroyedBalls` clears them for a
		// body that left the world by itself, but a body removed *here* is taken out of `liveBalls` before `Destroy()`, so the
		// prune never sees it and each map grew by one entry per cap and kill-plane destruction for the session.
		this.startSpeeds.delete(ball);
		this.botSway.delete(ball);
		forgetLateralShove(ball);
		this.forgetDecoy(ball);
		const index = this.liveBalls.indexOf(ball);
		if (index !== -1) {
			this.liveBalls.remove(index);
		}
		ball.Destroy();

		// **After `Destroy()`, not before it.** `Destroying` runs synchronously inside that call, and `RoundService`'s
		// handler for it reads the powers module's last-touch record to decide who hears the elimination sound (item 87).
		// Clearing before the destroy would erase the answer before the question is asked — and every cull by `KillY` or
		// the live-ball cap would be silent, with nothing in the log to say why. Nothing else in this block depends on the
		// order: the maps above are keyed on the body itself and the handler never reads them.
		forgetBallPower(ball);
	}

	/**
	 * TEMPORARY INSTRUMENTATION. Reports where a cap-evicted ball was when it died.
	 *
	 * The footprint test is the same belt-local one used for leaving: `PointToObjectSpace` against the
	 * belt's `CFrame`, because the belt can be rotated and a world-axis comparison would name the wrong
	 * axes. Y is deliberately *excluded* from "inside the footprint" — a ball above the belt but within
	 * its X/Z extent is still a ball the belt should eventually have carried, and including Y would
	 * report "outside" for a ball in the air over the belt, which is the case most worth catching. The
	 * height is reported separately as `aboveSurface` so the vertical position is not lost to that
	 * choice.
	 */
	private reportCapDestruction(ball: BasePart): void {
		const observation = this.observedBalls.get(ball);
		const id = observation === undefined ? "unlogged" : `#${observation.id}`;
		const belt = observation === undefined ? this.nearestBeltTo(ball.Position) : observation.belt;

		// **The owner is what makes a cap eviction a gameplay event rather than housekeeping.** Every body
		// now carries an owner, so a cap that removes one is removing *a competitor* — and a cap that eats
		// competitors silently would look like a round where half the field never arrived. Printed on every
		// cap line, tracked or not, because the interesting case is precisely the body this service never
		// logged.
		const ownerName = ball.GetAttribute(OWNER_DISPLAY_NAME_ATTRIBUTE);
		const owner = ball.GetAttribute(OWNER_USER_ID_ATTRIBUTE);
		const ownerField = `owner=${typeIs(owner, "number") ? tostring(owner) : "none"}(${typeIs(ownerName, "string") ? ownerName : "none"})`;

		if (belt === undefined || belt.Parent === undefined) {
			print(
				`[Ball:${id}] cap destroy pos=${formatVector(ball.Position)} no belt resolvable, footprint unknown ${ownerField}`,
			);
			return;
		}

		// **`local=` in this line and every other `local=` field is `PointToObjectSpace`: the code frame, origin at the
		// belt's centre.** `user-frame X = this.X + 28` (0 is the front edge, so the belt runs 0..56) and
		// `user-frame Z = this.Z + 6` (0 is one side edge, so the belt runs 0..12). A log that says `local=(-23, _, 0)` is
		// user `X = 5`, on the centreline. See `stepBallSpeeds` for the full axis statement.
		const relative = belt.CFrame.PointToObjectSpace(ball.Position);
		const halfX = belt.Size.X / 2;
		const halfZ = belt.Size.Z / 2;
		const halfY = belt.Size.Y / 2;
		const inside = math.abs(relative.X) <= halfX && math.abs(relative.Z) <= halfZ;

		print(
			`[Ball:${id}] cap destroy at pos=${formatVector(ball.Position)} local=${formatVector(relative)} aboveSurface=${formatNumber(relative.Y - halfY)} insideFootprint=${inside ? "yes" : "no"} velocity=${formatVector(ball.AssemblyLinearVelocity)} BALL_SPEED=${formatNumber(ball.AssemblyLinearVelocity.Dot(belt.CFrame.RightVector))} BELT_SPEED=${formatNumber(this.readNumber(belt, BELT_SPEED_ATTRIBUTE, DEFAULT_BELT_SPEED))} ${ownerField} ${this.describeOwner(ball)}`,
		);
	}

	// #endregion

	// #region ball diagnostics (TEMPORARY INSTRUMENTATION)

	/**
	 * Records the spawn line and starts tracking the ball, unless the log budget is spent.
	 *
	 * The cap is checked on the *counter*, not on the live set: a ball that has already been culled
	 * must not free a slot, or a long run would slowly log the whole stream and the cap would be
	 * meaningless. Balls past the cap are not tracked at all, which also keeps the per-tick
	 * observation cost proportional to `BALL_LOG_LIMIT` rather than to `MaxLiveBalls`.
	 */
	private beginBallObservation(ball: BasePart, spawner: BasePart, entry: ShapePoolEntry): void {
		if (this.nextBallLogId >= BALL_LOG_LIMIT) {
			return;
		}

		const id = ++this.nextBallLogId;
		const belt = this.resolveBeltFor(spawner);
		const occupancy = this.countLaneOccupants(ball, ball.Position, laneRadius(entry.size));

		const observation: BallObservation = {
			id,
			spawnedAt: os.clock(),
			spawnPosition: ball.Position,
			belt,
			firstMotionLogged: false,
			leaveLogged: false,
			anomalyReported: false,
			touchedCount: 0,
			touchedConnection: undefined,
			spinProbeLogged: false,
		};

		// Counted from spawn rather than "during the first second" verbatim: first motion arrives
		// between 0.1 s and 0.5 s in the observed scene, so "touches before first motion" is a strict
		// subset of the first second and is the window that actually matters for the momentum-split
		// story. The connection is dropped at first motion so a ball that later piles up against others
		// cannot accumulate a meaningless count, and so nothing outlives the measurement.
		observation.touchedConnection = ball.Touched.Connect(() => {
			observation.touchedCount++;
		});

		this.observedBalls.set(ball, observation);

		if (id === 1) {
			this.sampleBall = ball;
		}

		// `mass` is `AssemblyMass`, which is the readable mass of the body's own assembly (a lone
		// unanchored part, so it is the part's mass). It is logged because mass follows from shape and
		// volume at a uniform density, so the number confirms the pool entry produced the body it says
		// it did — and "did the belt fail to move a heavy body" is otherwise unanswerable after the fact.
		//
		// `shape`/`size` are logged because the pool is uniform-random: without them, `Ball:7` is an
		// anonymous id and the reader cannot tell a cylinder from a corner wedge. `quat` is the four
		// components of the sampled rotation, so "is the orientation actually being applied and actually
		// varying" is answerable by comparing two lines instead of by trusting the sampler.
		//
		// `occupants` is read *after* this ball was parented and tagged, minus itself, so a
		// same-tick pair reports 1 on the second ball. `laneRadius` is printed so the occupancy threshold
		// (`2 * laneRadius + OCCUPANCY_MARGIN_STUDS`) can be reconstructed from the line itself.
		print(
			`[Ball:${id}] spawn shape=${entry.shape.Name} size=${formatVector(entry.size)} pos=${formatVector(ball.Position)} mass=${formatNumber(ball.AssemblyMass)} ${this.describeOwner(ball)} group=${ball.CollisionGroup} occupants=${occupancy.count} nearest=${occupancy.nearest} laneRadius=${formatNumber(laneRadius(entry.size))} color=#${ball.Color.ToHex()} belt=${belt === undefined ? "none" : `"${belt.GetFullName()}"`} spawner="${spawner.GetFullName()}"`,
		);
	}

	/**
	 * **The mesh swap** (item 242): gives a modelled ball a welded, correctly-scaled copy of its template and hides the
	 * sphere underneath it.
	 *
	 * ## What this does *not* touch, and why that is the whole constraint
	 *
	 * The body stays the body. This function writes **no** `Size`, no `Shape`, no `CanCollide`, no collision group, no
	 * attribute, no velocity and no `CFrame` on `ball` except `Transparency`. The mesh is a **child** welded to it with
	 * `WeldConstraint` and `CanCollide = false` / `Massless = true`, so it contributes nothing to the assembly's collision
	 * geometry, its mass or its inertia. `BALL_SPEED` is written from the body's `Position`, `stepBallSpeeds` re-drives the
	 * body's velocity, the `Ball` tag and every attribute are already on the body by the time this runs, and the markers
	 * are sized from the **pool entry** rather than from `ball.Size` — so nothing downstream can tell the difference between
	 * a modelled body and a plain one except what it looks like.
	 *
	 * ## Why the body is hidden and its textures are not created
	 *
	 * A mesh and a 20-stud sphere occupy the same space, so leaving both visible is z-fighting: two surfaces at the same
	 * depth, flickering as the camera moves. The sphere loses, which means `Transparency = 1` on the body.
	 *
	 * **`Transparency` is a replicated property and `LocalTransparencyModifier` is not**, so this is the one write that
	 * hides the sphere for every client rather than for the one running a controller. The ball's own client-side phantom
	 * still hides the body locally and draws a rolling copy — see `BallRenderController`, which clones **this mesh** instead
	 * of the six faces when it finds one.
	 *
	 * There are no `Texture` children to remove because `spawnBall` only calls `attachBallTexture` when this function
	 * declines — six instances per body that would never be drawn are six instances not worth replicating. The sweep below
	 * is still written, because the pair "invisible body, no face textures" is the contract the client reads and a body that
	 * acquired textures some other way (a re-used instance, a future power that paints one) must not keep drawing them
	 * through a transparent part — the item-99 fact that a `Texture` renders on an invisible part.
	 *
	 * ## How the template is scaled, and why the two mechanisms are not interchangeable
	 *
	 * **`MeshPart.Size` is in studs; `SpecialMesh.Scale` is a multiplier** ("determines the size of the mesh relative to its
	 * original dimensions", per `@rbxts/types`). Only the first can be computed from a target: `MeshPart.MeshSize` ("the
	 * original size of the part's source mesh geometry, before any scaling applied through `BasePart.Size`") gives the
	 * authored proportions, so the scale is a **uniform** factor `target / max(MeshSize)` and the ball's silhouette is
	 * preserved instead of being stretched to a cube. A `SpecialMesh` template cannot be sized this way at all — the mesh's
	 * original dimensions are inside the asset and no API reports them — so it is drawn at whatever `Scale` the designer
	 * authored and warns once, rather than being silently mis-sized.
	 *
	 * ## The return value
	 *
	 * `true` when a mesh was welded. `false` means "draw the ordinary ball", and every `false` path has already said why
	 * once: no ball id, no entry in the table, no folder, no child by that name, or a child that is not a part. **The
	 * fallback is the sphere rather than a failure**, because a spawn that throws costs the round a competitor while a
	 * still-correct body with the wrong skin costs the round some art.
	 */
	private attachBallModel(ball: BasePart, ballId: string): boolean {
		if (ballId === "") {
			// A body nobody picked a ball for — a `Debug#N` body, or a spawn before item 76. Not a problem to report.
			return false;
		}

		const templateName = modelTemplateNameFor(ballId);
		if (templateName === undefined) {
			this.reportModelProblem(
				ballId,
				`no template name for ball id "${ballId}" — the pool has a ball \`models.config.ts\` does not describe`,
			);
			return false;
		}

		const folder = this.modelFolderOrNil();
		if (folder === undefined) {
			// Reported once at boot by `checkModelLayout`; a second line per spawn would be noise around the same fact.
			return false;
		}

		const template = folder.FindFirstChild(templateName);
		if (template === undefined) {
			const present = this.describeModelFolder(folder);
			this.reportModelProblem(
				templateName,
				`no "${templateName}" in ServerStorage.${BALL_MODEL_FOLDER_NAME} (ball "${ballId}") — the folder has ${present}`,
			);
			return false;
		}

		// A `Model` template is accepted through its `PrimaryPart`, because dragging ten meshes into a folder in Studio is
		// as likely to land groups as parts. Only one part is welded: the contract is one mesh per ball, and a second part
		// would need its own offset, its own weld and a decision about which of them is "the ball".
		const source = template.IsA("BasePart")
			? template
			: template.IsA("Model")
				? (template.PrimaryPart ?? template.FindFirstChildWhichIsA("BasePart"))
				: undefined;
		if (source === undefined) {
			this.reportModelProblem(
				templateName,
				`"${templateName}" is a ${template.ClassName} with no \`BasePart\` to weld (ball "${ballId}")`,
			);
			return false;
		}

		const mesh = this.buildBallMesh(source, ball);
		if (mesh === undefined) {
			return false;
		}

		// **One weld, parented to the mesh** — the shape item 15 used for the markers, which item 29 later replaced there
		// with anchored parts. A `WeldConstraint` has no `C0`/`C1`: it preserves the relative transform the two parts had
		// when it was created, which is why the mesh is positioned at the body's own `CFrame` first. Parented to the mesh
		// rather than to the body so it is destroyed with the thing it holds — and **that parentage is also what the client
		// has to know about**: a clone of the mesh carries a clone of this weld, pointing at the body, which would drag the
		// phantom behind the physics body instead of letting it roll. `BallRenderController` destroys every constraint in
		// its clone for exactly that reason.
		const weld = new Instance("WeldConstraint");
		weld.Part0 = ball;
		weld.Part1 = mesh;
		weld.Parent = mesh;

		mesh.Parent = ball;

		// The pair that stops z-fighting: the sphere is gone and nothing is left to draw its faces.
		//
		// **One coupled risk, named rather than discovered later.** `DecoyOutlineController` adornees a `Highlight` to the
		// **body**, and a `Highlight`'s silhouette is drawn from the part's render geometry — a body at `Transparency = 1` may
		// therefore draw no outline at all, which would silently remove the one cue a `decoy` player has for telling their twin
		// from their own ball. Item 79 shipped that outline on a body the *client* already hides (`LocalTransparencyModifier`
		// in `BallRenderController`), and the feature has been in play since, which is the evidence that a `Highlight` ignores
		// per-part transparency; this server-side write is the first one that does not depend on that reading. **If the outline
		// disappears in Studio**, the fix is not to un-hide the body: it is to adornee the controller's `Highlight` to the
		// visible skin (`BALL_PHANTOM_NAME`), which is what the eye actually sees on a meshed ball and on a plain one alike.
		ball.Transparency = 1;
		for (const child of ball.GetChildren()) {
			if (child.IsA("Texture")) {
				child.Destroy();
			}
		}

		return true;
	}

	/**
	 * The mesh instance itself: cloned, made inert, scaled to the body and posed at its centre.
	 *
	 * Split out of `attachBallModel` because scaling is the half with an arithmetic decision in it and the half a future
	 * round is most likely to revisit (`MeshPart` in studs versus `SpecialMesh` as a multiplier). Returns `undefined` only
	 * when the clone could not be scaled at all, which is a template whose authored extent reads zero — a mesh that failed
	 * to load in the scene, which is worth one warning and the sphere rather than a zero-sized ball.
	 */
	private buildBallMesh(source: BasePart, ball: BasePart): BasePart | undefined {
		const mesh = source.Clone();

		// **Every physical property is forced, not inherited.** A template authored in Studio is an ordinary part: it may be
		// anchored, colliding, queryable or touchable, and any of those would either nail the ball to the spawn point or
		// change the physics body the whole simulation is built on. The mesh must be a passenger.
		mesh.Name = BALL_MODEL_NAME;
		mesh.Anchored = false;
		mesh.CanCollide = false;
		mesh.CanQuery = false;
		mesh.CanTouch = false;
		mesh.Massless = true;

		const target = math.max(ball.Size.X, ball.Size.Y, ball.Size.Z);
		const authored = this.authoredExtentOf(mesh);
		const longest = math.max(authored.X, authored.Y, authored.Z);
		if (longest <= 0) {
			this.reportModelProblem(
				mesh.Name,
				`template "${source.GetFullName()}" reports an authored extent of ${formatVector(authored)} — nothing to scale`,
			);
			mesh.Destroy();
			return undefined;
		}

		// **Uniform, not per-axis.** A ball drawn as a 20×20×20 box is a ball only if the art was authored as one; a mesh
		// whose authored proportions are not a cube would be squashed into one, and a squash on a ball reads as a mistake in
		// the art rather than as a size. Scaling by the longest axis means the mesh spans `BALL_SIZE` where it is widest and
		// keeps its proportions everywhere else.
		const factor = target / longest;
		mesh.Size = authored.mul(factor);

		// **`SpecialMesh.Scale` is the one case code cannot size**, and it says so once. The property is a multiplier on the
		// mesh's original dimensions, which are inside the asset; `Scale` would have to be authored as the size the designer
		// wants, and multiplying it by our factor again would compound two scale systems. `Size` was still written above so a
		// primitive `MeshType` (`Brick`, `Sphere`, …) follows the ball, which is what those types do read.
		const special = mesh.FindFirstChildWhichIsA("SpecialMesh");
		if (special !== undefined && special.MeshType === Enum.MeshType.FileMesh) {
			this.reportModelProblem(
				source.Name,
				`template "${source.GetFullName()}" is a \`SpecialMesh\` with \`MeshType.FileMesh\`, whose \`Scale\` is relative to the asset and cannot be sized from code — it draws at the \`Scale\` authored in Studio. Use a \`MeshPart\` template to have it span BALL_SIZE`,
			);
		}

		// The body's own pose, so the weld's preserved-offset rule is the identity. Set before the weld exists (see the
		// caller), because a `WeldConstraint` locks the relationship it finds rather than one it is given.
		mesh.CFrame = ball.CFrame;

		return mesh;
	}

	/**
	 * The authored size of a mesh clone, in studs — the baseline `buildBallMesh` scales from.
	 *
	 * **`MeshPart.MeshSize` for a triangle mesh**, because `Size` has usually been stretched already in Studio and scaling
	 * from a stretched value would keep the stretch. It is `NotReplicated` per the typings, which is why this is a
	 * server-side computation and the client only ever clones the finished `Size`.
	 *
	 * **`Part.Size` otherwise**, which is the right baseline for a primitive `Shape` and the only one available for a
	 * `Part` carrying a `SpecialMesh`: a `DataModelMesh` renders inside its parent's box for the generated mesh types, so
	 * the box is what the ball's size should match.
	 */
	private authoredExtentOf(mesh: BasePart): Vector3 {
		if (mesh.IsA("MeshPart")) {
			const reported = mesh.MeshSize;
			if (math.max(reported.X, reported.Y, reported.Z) > 0) {
				return reported;
			}
		}

		return mesh.Size;
	}

	/**
	 * The `ServerStorage` folder the templates live in, or `undefined` — a cached answer once the boot probe has settled, a
	 * direct lookup before that.
	 *
	 * **Never blocks.** The bounded wait is `checkModelLayout`'s, on its own thread; a `WaitForChild` here would put up to
	 * five seconds in front of a spawn, and this file has one pathological case for that already (`bindSpawner`'s start-up
	 * ordering). The pre-settled lookup exists so a body spawned in the first seconds still gets its art rather than drawing
	 * a sphere that never changes: `scripts` are running before a Rojo-served scene has finished adding its nodes, which is
	 * the whole reason the probe waits at all.
	 */
	private modelFolderOrNil(): Folder | undefined {
		const cached = this.modelFolder;
		if (cached !== undefined && cached.Parent !== undefined) {
			return cached;
		}

		if (this.modelProbeSettled) {
			return undefined;
		}

		const found = ServerStorage.FindFirstChild(BALL_MODEL_FOLDER_NAME);

		return found !== undefined && found.IsA("Folder") ? found : undefined;
	}

	/**
	 * The boot-time probe: waits for the folder on its own thread, then says **which** of the ten templates it actually has.
	 *
	 * **The folder and its contents are two separate failures** and this reports them separately. A missing folder is a scene
	 * that was never authored; a folder holding six of ten names is a scene that was authored and then half-renamed, and the
	 * second is the one a reader would never otherwise see — every ball would draw, six of them correctly and four as
	 * spheres, and only a screenshot would say so.
	 *
	 * `ServerStorage` is not in `default.project.json`'s tree, so on a place built from this project the folder can only come
	 * from the scene. That is worth saying out loud in the log rather than leaving to the reader of a Rojo file.
	 *
	 * **On a thread, never inline.** Item 161 measured a blocking `WaitForChild` at 2.6 s and the panels that mounted after
	 * it were late; here it would be five seconds in front of every spawner binding, the heartbeat connection and the two
	 * remotes.
	 */
	private checkModelLayout(): void {
		task.spawn(() => {
			const found = ServerStorage.WaitForChild(BALL_MODEL_FOLDER_NAME, BALL_MODEL_FOLDER_WAIT_SECONDS);
			this.modelProbeSettled = true;

			if (found === undefined || !found.IsA("Folder")) {
				warn(
					`[Spawner] model: ServerStorage.${BALL_MODEL_FOLDER_NAME} is ${found === undefined ? `absent after ${BALL_MODEL_FOLDER_WAIT_SECONDS}s` : `a ${found.ClassName}`} — every ball draws its sphere this session. Expected a Folder holding ${BALL_MODELS.size()} templates: ${this.expectedModelNames()}`,
				);
				return;
			}

			this.modelFolder = found;

			const missing = new Array<string>();
			for (const entry of BALL_MODELS) {
				const name = entry.model === undefined ? undefined : entry.model.templateName;
				if (name === undefined) {
					continue;
				}

				if (found.FindFirstChild(name) === undefined) {
					missing.push(name);
				}
			}

			if (missing.size() > 0) {
				warn(
					`[Spawner] model: ServerStorage.${BALL_MODEL_FOLDER_NAME} is missing ${missing.size()} of ${BALL_MODELS.size()} templates: ${missing.join(", ")} — those balls draw their sphere. Folder has: ${this.describeModelFolder(found)}`,
				);
				return;
			}

			print(
				`[Spawner] model: ${BALL_MODELS.size()} templates in ServerStorage.${BALL_MODEL_FOLDER_NAME} (${this.describeModelFolder(found)})`,
			);
		});
	}

	/** The names the table expects, comma-joined, for a warning that has to name them to be actionable. */
	private expectedModelNames(): string {
		const names = new Array<string>();
		for (const entry of BALL_MODELS) {
			const name = entry.model === undefined ? undefined : entry.model.templateName;
			if (name !== undefined) {
				names.push(name);
			}
		}

		return names.join(", ");
	}

	/** What a folder actually holds, as `name(ClassName)` pairs — the half of a mismatch warning that says what to rename. */
	private describeModelFolder(folder: Folder): string {
		const parts = new Array<string>();
		for (const child of folder.GetChildren()) {
			parts.push(`${child.Name}(${child.ClassName})`);
		}

		return parts.size() === 0 ? "nothing" : parts.join(", ");
	}

	/**
	 * One warning per distinct problem, capped per session.
	 *
	 * **`reportedModelProblems` is keyed by the *subject*, not by the message**, so the same absent template asked for by
	 * fifty spawns prints once, while a second, differently-missing template still prints. A single shared counter would let
	 * the first mistake spend the whole budget.
	 */
	private reportModelProblem(subject: string, message: string): void {
		if (this.reportedModelProblems.has(subject)) {
			return;
		}

		if (this.reportedModelProblems.size() >= BALL_MODEL_WARN_LIMIT) {
			return;
		}

		this.reportedModelProblems.add(subject);
		warn(`[Spawner] model: ${message}`);
	}

	/**
	 * Six `Texture` instances, one per `NormalId`, so the whole surface is painted.
	 *
	 * A `Texture` covers exactly one `Face`, so "all sides" on a primitive part is six instances and
	 * cannot be done with one. The alternative — a single texture and accept partial coverage — would
	 * leave four fifths of every body bare, which reads as a rendering bug. Six instances per body
	 * against a live cap of 50 is 300 extra instances, all created once and never touched again; that
	 * is cheap relative to what a custom mesh (the only single-object alternative) would cost.
	 *
	 * **This is now the fallback rather than the rule (item 242).** A ball whose id has a template in
	 * `ServerStorage.BallModels` is drawn by `attachBallModel`'s welded mesh and never reaches this
	 * function at all, which is the whole point of the mesh swap: one instance instead of six, and art
	 * the designer can author instead of a tiled image on a curved primitive. What is left here is the
	 * honest degradation for a body with no model — every ball in a scene where the folder was never
	 * authored, and every ball whose template name is missing.
	 *
	 * Applied to every shape in the pool, not just spheres. The faces of a cylinder, block or corner
	 * wedge are the same six `NormalId` faces, so the same loop covers them; a texture on the "wrong"
	 * face of a corner wedge is simply a texture on a sliver, which is what painting a sliver looks
	 * like.
	 *
	 * ## TEMPORARY INSTRUMENTATION — "why is there no Texture child?" round
	 *
	 * Same question as the belt, so the same treatment, but capped: bodies spawn continuously and
	 * logging six textures each would bury the belt lines this round is really about. The **first
	 * `BALL_TEXTURE_LOG_LIMIT` bodies after server start** log their creation; every later body runs
	 * the identical code silently. Three is enough to show one success or one throw and to reveal
	 * whether the failure is deterministic or intermittent, which is the only thing the count needs to
	 * establish.
	 *
	 * Failures are counted separately from successes: if the first three bodies succeed but body 40
	 * threw, nothing would say so. The counter therefore advances on every *attempt* and the error path
	 * warns unconditionally — a texture failure is never silent, only its success is rare.
	 */
	private attachBallTexture(ball: BasePart, entry: ShapePoolEntry): void {
		const log = this.ballTextureLogs < BALL_TEXTURE_LOG_LIMIT;
		if (log) {
			this.ballTextureLogs++;
			print(
				`[Spawner] texture: start ball="${ball.GetFullName()}" shape=${entry.shape.Name} faces=${TEXTURE_FACES.size()} asset=${BALL_TEXTURE_ASSET} parentBefore=${ball.Parent === undefined ? "none" : "unexpected"}`,
			);
		}

		const [ok, err] = xpcall(
			() => this.createBallTextures(ball, entry, log),
			(e) => `${typeIs(e, "string") ? e : tostring(e)}\n${debug.traceback("ball texture traceback", 2)}`,
		);

		// Not re-raised. A ball is one of fifty and is created inside a `pcall` in the stream loop, so
		// raising here would cost that spawn its whole tick — the spawn would abort after the body was
		// constructed but before it was registered, leaking an untracked part in Workspace. Logging and
		// continuing leaves the body alive and untextured, which is the honest degradation and keeps the
		// texture defect from masking the spawn path. This differs from the belt deliberately: the belt
		// is one instance whose failure must be loud, a ball is one of many whose failure must not be.
		if (!ok) {
			warn(`[Spawner] texture: FAILED on ball="${ball.GetFullName()}": ${tostring(err)}`);
		}
	}

	private createBallTextures(ball: BasePart, entry: ShapePoolEntry, log: boolean): void {
		const content = Content.fromUri(BALL_TEXTURE_ASSET);

		// One random phase per body, shared by all six faces: the point is that two bodies look
		// different from each other, and deriving a separate phase per face would make a single body
		// look inconsistent with itself as it rolls.
		const offsetU = math.random() * BALL_TEXTURE_OFFSET_RANGE;
		const offsetV = math.random() * BALL_TEXTURE_OFFSET_RANGE_V;

		// Tile size follows the body's own face extent so one texture repeat covers one face; a fixed
		// tile size would stretch on a 1×1×2 cylinder and shrink on a 1×1×1 block.
		const tileU = math.max(entry.size.X, entry.size.Z);
		const tileV = math.max(entry.size.Y, entry.size.Z);

		let created = 0;

		for (const face of TEXTURE_FACES) {
			const texture = new Instance("Texture");
			texture.Name = "Surface";
			texture.Face = face;
			// Both image slots, for the reason spelled out in the treadmill service: a Studio run showed
			// `ColorMapContent` reading back correctly while rendering nothing, so the legacy string is
			// written as well.
			texture.ColorMapContent = content;
			texture.Texture = BALL_TEXTURE_ASSET;
			texture.StudsPerTileU = tileU;
			texture.StudsPerTileV = tileV;
			texture.OffsetStudsU = offsetU;
			texture.OffsetStudsV = offsetV;
			texture.Parent = ball;
			created++;
		}

		if (log) {
			// Read back off the instance rather than trusting the loop counter: `Parent` assignment can
			// silently fail, and "six were created" is a weaker claim than "six are children now".
			// The first child's image slots are read back too — if the belt and the ball are both blank,
			// the common factor is the write path, not the asset or the face.
			const first = ball.GetChildren()[0];
			const firstTexture = first !== undefined && first.IsA("Texture") ? first : undefined;
			print(
				`[Spawner] texture: created ${created} textures on "${ball.GetFullName()}" childrenNow=${ball.GetChildren().size()} isChildOfBall=${tostring(first?.Parent === ball)} firstFace=${firstTexture === undefined ? "n/a" : firstTexture.Face.Name} firstColorMapContentUri=${firstTexture === undefined ? "n/a" : tostring(firstTexture.ColorMapContent.Uri)} firstLegacyTexture=${firstTexture === undefined ? "n/a" : firstTexture.Texture}`,
			);
		}
	}

	/**
	 * Places three visual markers — two pole dots and one equatorial band — on a spawned body.
	 *
	 * ## When this is called, and when it is not (item 243)
	 *
	 * **Only for a body that has no mesh.** Both call sites — `spawnBall` and `spawnDecoy` — gate it on the boolean
	 * `attachBallModel` returned, so a ball whose id has a template in `models.config.ts` never reaches this function: the
	 * mesh is its own art, and two Neon dots plus a hoop through a designer's model is leftover placeholder geometry rather
	 * than a cue. A ball with **no** template still gets all three, unchanged, which is the path a new ball added to
	 * `BALL_POOL` before its art exists takes.
	 *
	 * **A reader who finds this uncalled for every ball in a round has found a working scene, not a broken one.** The
	 * evidence is one line away at each call site (`if (!hasModel)`) and in the boot line `[Spawner] model: 10 templates in
	 * ServerStorage.BallModels`; if that line says the folder was absent, every ball is unmodelled and every ball is marked.
	 *
	 * ## Why this exists at all
	 *
	 * A sphere has no features, so a sphere rolling at belt speed is pixel-identical to a sphere
	 * sitting still. The texture route has already cost two rounds and still does not render on a
	 * curved primitive. Ordinary parts cannot fail to render.
	 *
	 * ## Why the decorations cannot disturb the experiment
	 *
	 * `CanCollide = false` — a colliding pole marker would make the body bounce on its own marker, so
	 * the surface under test would no longer be the belt. This is the single most important property
	 * here, and it is unchanged by anchoring: an anchored, non-colliding part affects nothing the body
	 * does.
	 *
	 * `Massless = true` — historical, and now inert. It mattered when the markers were welded into the
	 * body's assembly and a non-massless marker would have doubled its inertia; an anchored marker is
	 * in no assembly at all, so the flag changes nothing. It is left in place rather than removed
	 * because it costs one property write and because re-welding them would silently need it back.
	 *
	 * `Anchored = true` — **reversed from the welded version**, and the reversal is the point of this
	 * round. An anchored marker cannot follow the body, which is exactly what lets the client draw it
	 * at a rate of its own choosing; see `createMarker` for why the client-side de-weld alternative is
	 * not defined behaviour.
	 *
	 * ## Why the markers are still children of the body
	 *
	 * Ancestry is what gets a marker destroyed with its body, and that is unchanged by anchoring: the
	 * cap, the kill plane and round teardown all `Destroy()` the body, and children go with it. What
	 * the weld used to provide — the marker staying *on* the ball — is now the client's job.
	 *
	 * ## Ordering
	 *
	 * The body is already parented when this runs, and each marker is parented before its tags and
	 * attributes replicate, so a client always receives a marker that already knows its local offset.
	 *
	 * ## Cylinder geometry
	 *
	 * `Enum.PartType.Cylinder` is documented in the typings as "oriented along the **X** axis": `Size.X`
	 * is the axis length, `Size.Y`/`Size.Z` the diameter. That is not the intuitive mapping, so the ring
	 * is built as `(thickness, diameter, diameter)` and rotated 90° about Z to stand the axis up.
	 */
	private attachBallMarkers(ball: BasePart, entry: ShapePoolEntry): void {
		// Half the largest dimension. For the singleton ball this is exactly its radius; for a future
		// non-cube entry it is the conservative reading rather than the smallest half-extent.
		const radius = math.max(entry.size.X, entry.size.Y, entry.size.Z) / 2;
		const poleSize = radius * MARKER_POLE_SIZE_FRACTION;
		// **The ball's own colour, read off the body rather than re-derived from the id** (item 226). The id is not on this
		// body (a decoy has no `ChosenBallId` by design), and the decoy already copies its parent's `Color` - so reading the
		// body is the one source that is right for a real ball and for a twin without a branch.
		const color = ball.Color;

		// `ball.CFrame * CFrame.new(0, r, 0)` means "r studs along the *body's own* up axis". Computing
		// this in world space instead would place the "pole" wherever world-up happened to point relative
		// to the body, which — with random spawn rotation — is nowhere in particular.
		this.createMarker(ball, ball.CFrame.mul(new CFrame(0, radius, 0)), "NorthPole", Enum.PartType.Ball, {
			size: Vector3.one.mul(poleSize),
			color,
		});
		this.createMarker(ball, ball.CFrame.mul(new CFrame(0, -radius, 0)), "SouthPole", Enum.PartType.Ball, {
			size: Vector3.one.mul(poleSize),
			color,
		});

		// Axis length first (`X` is the cylinder's axis), then the two diameters.
		this.createMarker(ball, ball.CFrame.mul(CFrame.Angles(0, 0, math.pi / 2)), "Equator", Enum.PartType.Cylinder, {
			size: new Vector3(MARKER_RING_THICKNESS, radius * MARKER_RING_OVERSIZE, radius * MARKER_RING_OVERSIZE),
			color,
		});
	}

	/**
	 * Builds one non-colliding, massless visual marker under the body, anchored at its spawn pose.
	 *
	 * `Neon` material rather than `SmoothPlastic`: these exist to be tracked by eye at a glance and at a
	 * distance, and Neon is unaffected by the scene's lighting, so the markers stay legible regardless
	 * of time of day or shadow. The cost is that Neon blooms slightly at close range, which is
	 * irrelevant for a test marker and preferable to a marker that disappears in shadow.
	 *
	 * ## Why there is no weld here any more
	 *
	 * The markers are drawn by `MarkerSpinController` at a rate that is *not* the body's physical
	 * angular velocity, so they must stop inheriting the body's `CFrame` rigidly. Two mechanisms could
	 * have done that, and only one of them is defined behaviour:
	 *
	 * **Rejected: destroy the weld on the client.** A client-side `Destroy()` of a server-created
	 * constraint is local, so it looks like it should work — but the marker is then an unanchored part
	 * whose `CFrame` is simulated for a server-owned assembly, and a client cannot drive the `CFrame`
	 * of a part the server simulates: the next physics step or replication overwrites the write. The
	 * controller would be fighting the solver every frame, and whether it won would depend on assembly
	 * ordering rather than on anything documented.
	 *
	 * **Chosen: never create the weld, and anchor the marker.** `Anchored = true` makes the marker's
	 * `CFrame` an ordinary replicated property that the server sets exactly once, at spawn. A client
	 * writing that property locally is therefore not in contention with anything: no replication of it
	 * ever follows, because the server never touches it again. That is what makes
	 * `MarkerSpinController`'s per-frame writes stable rather than a race.
	 *
	 * **The cost, named because it is real:** a client that is not running the controller — before it
	 * loads, or a Studio session with the script disabled — sees the markers parked at the ball's spawn
	 * position instead of on the ball. The server view has the same problem permanently, which is
	 * survivable because nothing renders the server view. The alternative was a marker that visibly
	 * jitters, which is worse than one that is briefly in the wrong place.
	 *
	 * ## Why the local offset is written as attributes
	 *
	 * With no weld, the client has to rebuild each marker's pose as `body.CFrame * spin * localFrame`.
	 * That `localFrame` cannot be derived on the client: the marker stays at its spawn pose while the
	 * body moves, so `body.CFrame:Inverse() * marker.CFrame` is only the true offset in the frame the
	 * body spawned in, which the controller never observes. Three `Vector3` attributes (`attributes.ts`)
	 * carry position and two basis vectors, which is exact — `CFrame.fromMatrix` fills in the third.
	 * Setting them before `Parent` means they arrive with the marker rather than as separate
	 * replication events.
	 */
	private createMarker(
		ball: BasePart,
		cframe: CFrame,
		name: string,
		shape: Enum.PartType,
		style: { size: Vector3; color: Color3 },
	): void {
		const marker = new Instance("Part");
		marker.Name = name;
		marker.Shape = shape;
		marker.Size = style.size;
		marker.CFrame = cframe;
		marker.Color = style.color;
		marker.Material = Enum.Material.Neon;
		marker.CanCollide = false;
		marker.Massless = true;
		marker.CastShadow = false;
		marker.TopSurface = Enum.SurfaceType.Smooth;
		marker.BottomSurface = Enum.SurfaceType.Smooth;

		// Anchored, unlike the welded version: see the mechanism note above. The server places it once
		// and then leaves it alone, which is what frees the client to draw it.
		marker.Anchored = true;

		// The marker's pose relative to the body, in the body's own frame, captured *before* anything
		// can move. `ToObjectSpace` is `ball.CFrame:Inverse() * cframe` per the typings, and both
		// CFrames are the spawn values here, so this is exact rather than approximate.
		const localFrame = ball.CFrame.ToObjectSpace(cframe);
		marker.SetAttribute(MARKER_LOCAL_POSITION_ATTRIBUTE, localFrame.Position);
		marker.SetAttribute(MARKER_LOCAL_RIGHT_ATTRIBUTE, localFrame.RightVector);
		marker.SetAttribute(MARKER_LOCAL_UP_ATTRIBUTE, localFrame.UpVector);

		// Parented to the body, not to the body's folder. This is what makes cleanup free: `Destroy()` on
		// the body takes its descendants with it, so the cap and the kill plane cannot leave markers
		// behind. A welded *sibling* would survive its body being destroyed and would accumulate at
		// spawn rate until the server ran out of room. Anchoring does not change this — ancestry, not the
		// constraint, is what gets a child destroyed with its parent.
		marker.Parent = ball;

		CollectionService.AddTag(marker, TAGS.ballDecoration);
	}

	/**
	 * Picks the belt a ball is measured against: the tagged belt nearest the spawner in Y.
	 *
	 * Nearest-in-Y rather than "contains the spawn point" because the spawner floats above the belt,
	 * so containment is false for exactly the parts this is meant to find. Ties are broken by tag
	 * order, and the chosen belt is printed in the spawn line, so a wrong pick is visible rather than
	 * silently attributed to the ball's departure.
	 */
	private resolveBeltFor(spawner: BasePart): BasePart | undefined {
		return this.nearestBeltTo(spawner.Position);
	}

	/**
	 * TEMPORARY INSTRUMENTATION. Nearest tagged belt by vertical distance from an arbitrary point.
	 *
	 * Split out of `resolveBeltFor` so cap destruction can ask the same question for a ball that was
	 * never tracked — an unlogged ball has no `BallObservation`, and therefore no remembered belt, but
	 * "was it over the belt when the cap ate it" still has to be answerable.
	 */
	private nearestBeltTo(position: Vector3): BasePart | undefined {
		let nearest: BasePart | undefined;
		let nearestGap = math.huge;

		for (const instance of CollectionService.GetTagged(TAGS.treadmillBelt)) {
			if (!instance.IsA("BasePart") || instance.Parent === undefined) {
				continue;
			}

			const gap = math.abs(position.Y - instance.Position.Y);
			if (gap < nearestGap) {
				nearestGap = gap;
				nearest = instance;
			}
		}

		return nearest;
	}

	/**
	 * TEMPORARY INSTRUMENTATION. `GetNetworkOwner()` rendered as `server` or the player's name, with
	 * the auto flag. One token so an ownership line can be compared by grep rather than by eye.
	 *
	 * `nil` means server-owned; the typings return `Player | undefined`, and `undefined` is the
	 * documented "server" answer, not a failure to read. The auto flag is logged alongside because the
	 * two answers have different implications: `owner=server auto=false` means something explicitly
	 * pinned it (nothing in this repo does), while `owner=server auto=true` means the engine is
	 * currently choosing the server and may hand it to a client at any moment.
	 */
	private describeOwner(part: BasePart): string {
		const owner = part.GetNetworkOwner();
		return `owner=${owner === undefined ? "server" : owner.Name} auto=${tostring(part.GetNetworkOwnershipAuto())}`;
	}

	/**
	 * TEMPORARY INSTRUMENTATION. Counts `Ball`-tagged parts within the occupancy radius of a point.
	 *
	 * The ball being spawned is passed in and excluded: it is already parented and tagged by the time
	 * this runs (see `spawnBall`), so without the exclusion every spawn would report a count of at
	 * least 1 and the reading would be meaningless. Excluding it is also what makes the second ball of
	 * a same-tick pair report the first — the first was fully parented and tagged before the second
	 * was constructed, so it is found here.
	 *
	 * Distance is centre-to-centre in world space, not a local-space box test: "another ball near the
	 * spawn point" is radial in every direction and has nothing to do with the belt's axes.
	 */
	private countLaneOccupants(
		exclude: BasePart,
		position: Vector3,
		radius: number,
	): {
		count: number;
		nearest: string;
	} {
		const threshold = radius * 2 + OCCUPANCY_MARGIN_STUDS;
		let count = 0;
		let nearestId: number | undefined;
		let nearestDistance = math.huge;

		for (const instance of CollectionService.GetTagged(TAGS.ball)) {
			if (instance === exclude || !instance.IsA("BasePart") || instance.Parent === undefined) {
				continue;
			}

			const distance = instance.Position.sub(position).Magnitude;
			if (distance > threshold) {
				continue;
			}

			count++;

			// Identified by the observation id when the other ball is tracked, so the log can be
			// correlated with that ball's own lifecycle lines; untracked balls are reported by name,
			// because a bare count with no referent cannot be checked against anything.
			const otherId = this.observedBalls.get(instance)?.id;
			if (distance < nearestDistance) {
				nearestDistance = distance;
				nearestId = otherId;
			}
		}

		return {
			count,
			nearest: count === 0 ? "none" : nearestId === undefined ? "untracked" : `#${nearestId}`,
		};
	}

	/**
	 * One observation pass over every tracked ball, plus the rolling sample.
	 *
	 * Runs at `BALL_OBSERVE_SECONDS`. Two events are latched per ball — first motion and leave — and
	 * both are one-shot, so a ball that stays in the list for 60 s costs one string comparison per
	 * pass, not a log line.
	 */
	private observeBalls(): void {
		const now = os.clock();
		const dead = new Array<BasePart>();

		for (const [ball, observation] of this.observedBalls) {
			// A destroyed ball left the world without passing through a phase this instrumentation
			// reports (the cap evicted it, or `KillY` culled it before it crossed an edge). Dropping the
			// entry is the whole handling: adding a fourth "destroyed" line per ball would break the
			// three-line contract and add nothing the leave line does not already say.
			if (ball.Parent === undefined) {
				// Paths that reach here did not go through `destroyBall`, so the `Touched` connection would
				// otherwise be dropped silently with the entry. Engine-side destruction does clean the
				// signal up, but disconnecting explicitly keeps "one connection per logged ball" true at
				// every exit rather than true-by-accident.
				this.observedBalls.get(ball)?.touchedConnection?.Disconnect();
				dead.push(ball);
				continue;
			}

			const belt = observation.belt;
			if (belt === undefined || belt.Parent === undefined) {
				continue;
			}

			this.observeBall(ball, observation, belt, now);
		}

		// Removal is deferred: mutating a `Map` while iterating it is unspecified in Luau, and the
		// symptom (a skipped ball) would look exactly like the bug this instrumentation is chasing.
		for (const ball of dead) {
			this.observedBalls.delete(ball);
			if (this.sampleBall === ball) {
				this.sampleBall = undefined;
			}
		}

		if (now - this.lastSampleAt >= BALL_SAMPLE_SECONDS) {
			this.lastSampleAt = now;
			this.printBallSample();
		}
	}

	/**
	 * TEMPORARY INSTRUMENTATION. One line per body, `SPIN_PROBE_SECONDS` after spawn, describing how
	 * the body is actually turning.
	 *
	 * ## Why this exists in a round about markers
	 *
	 * The markers now spin at a rate derived from the body's *linear* velocity, which means a body
	 * sliding with zero physical spin renders exactly like one rolling. That destroys the diagnostic the
	 * markers were originally built for, and no amount of looking at the screen restores it. This line
	 * restores it in text: `|omega|` is the body's real angular speed, and `contactSlip` separates a
	 * rolling body from a sliding one.
	 *
	 * ## `contactSlip` and its sign
	 *
	 * `contactSlip = u - (ballSpeed + omega*r)`: the contact point's speed relative to the surface it is on, with the
	 * sign chosen so **positive means the contact point is moving slower than the belt**, i.e. friction is pushing the
	 * body forward and it has not reached rolling equilibrium. Zero is rolling-without-slipping and negative means the
	 * contact is outrunning the belt. Reading it as "how far from rolling is this body" is the whole point, and that
	 * reading only works with this sign.
	 *
	 * **Since item 92 nothing in the tree writes `AssemblyAngularVelocity`, so `omega` here is structurally zero** and
	 * `contactSlip` reduces to `u - ballSpeed`. The fields are kept rather than simplified: this is temporary
	 * instrumentation whose job is to report what the engine did, and a probe that computed its own answer from a
	 * constant would stop being able to notice the day something started spinning a body again.
	 *
	 * `omega` is projected onto the rolling axis (`RightVector:Cross(yAxis)`), not
	 * taken as `|AssemblyAngularVelocity|`, because a body spinning about a different axis is not
	 * rolling along the belt and would otherwise be credited with spin it does not have in the
	 * direction that matters. `|omega|` is printed alongside as the raw magnitude so the two can be
	 * compared: if they differ, the body is spinning about the wrong axis, which is itself the answer
	 * to a different question.
	 *
	 * Server-side on purpose. `AssemblyAngularVelocity` and `AssemblyLinearVelocity` are both tagged
	 * **NotReplicated** in the installed typings, so a client cannot read them as replicated state —
	 * the server is the only place they are authoritative.
	 */
	private reportSpinProbe(ball: BasePart, belt: BasePart, beltSpeed: number, velocity: Vector3): void {
		const radius = ball.Size.Y / 2;
		const axisRaw = belt.CFrame.RightVector.Cross(Vector3.yAxis);
		const omega = axisRaw.Magnitude < 1e-3 ? 0 : ball.AssemblyAngularVelocity.Dot(axisRaw.Unit);
		const ballSpeed = velocity.Dot(belt.CFrame.RightVector);
		const contactSlip = beltSpeed - (ballSpeed + omega * radius);

		print(
			`[Spawner] spin-probe ball="${ball.GetFullName()}" |omega|=${formatNumber(ball.AssemblyAngularVelocity.Magnitude)} omegaAlong=${formatNumber(omega)} omegaR=${formatNumber(omega * radius)} |v|=${formatNumber(velocity.Magnitude)} BALL_SPEED=${formatNumber(ballSpeed)} u=${formatNumber(beltSpeed)} r=${formatNumber(radius)} contactSlip=${formatNumber(contactSlip)}`,
		);
	}

	private observeBall(ball: BasePart, observation: BallObservation, belt: BasePart, now: number): void {
		const velocity = ball.AssemblyLinearVelocity;
		const beltSpeed = this.readNumber(belt, BELT_SPEED_ATTRIBUTE, DEFAULT_BELT_SPEED);

		// TEMPORARY INSTRUMENTATION. The one-shot spin probe. Runs before anything else in this pass so a
		// body that gets destroyed by the cap on the same tick still reports first, and so the line
		// appears in spawn order relative to the other one-shots.
		if (!observation.spinProbeLogged && now - observation.spawnedAt >= SPIN_PROBE_SECONDS) {
			observation.spinProbeLogged = true;
			this.reportSpinProbe(ball, belt, beltSpeed, velocity);
		}

		// Local space of the belt. `PointToObjectSpace` is the only correct frame here because the belt
		// may be rotated arbitrarily in Studio: comparing world X to the belt's Size.X would report a
		// rotated belt's edges on the wrong axis entirely, and would silently swap "left" and "front".
		const relative = belt.CFrame.PointToObjectSpace(ball.Position);
		const halfX = belt.Size.X / 2;
		const halfY = belt.Size.Y / 2;
		const halfZ = belt.Size.Z / 2;

		// Computed once and reused by both the motion test and the leave test. Positive means the ball's
		// centre is already past that edge of the belt's footprint.
		const overX = math.abs(relative.X) - halfX;
		const overZ = math.abs(relative.Z) - halfZ;
		const overFootprint = overX <= 0 && overZ <= 0;

		// Above or below the painted surface. `relative.Y > halfY` is the top face; anything with
		// `relative.Y < -halfY` is genuinely under the part, which is a different failure from leaving
		// across an edge while riding on top.
		const vertical =
			relative.Y > halfY ? "above-surface" : relative.Y < -halfY ? "below-surface" : "level-with-body";

		if (!observation.firstMotionLogged) {
			const threshold = math.max(
				math.abs(beltSpeed) * FIRST_MOTION_BELT_SPEED_FRACTION,
				FIRST_MOTION_FLOOR_STUDS_PER_SECOND,
			);

			if (velocity.Magnitude > threshold) {
				observation.firstMotionLogged = true;

				// The touch count is final at this point, so the connection is dropped here rather than at
				// destruction: leaving it connected would count every later pile-up for a number that has
				// already been reported and can never change.
				observation.touchedConnection?.Disconnect();
				observation.touchedConnection = undefined;

				// The along-right component is the discriminator the brief's "velocity magnitude" test
				// cannot supply on its own: a ball sliding off the side, or simply falling, also has a
				// magnitude. `ballSpeed ~= BeltSpeed` means it is being carried; `ballSpeed ~= 0` means
				// the surface is moving underneath a ball that is not moving with it.
				//
				// `overFootprint` exists because the magnitude test alone is easy to misread: a ball spawned
				// above the belt reaches any threshold from gravity alone, before it has touched anything.
				// `overFootprint=yes vertical=above-surface` means it was still in the air over the belt, so
				// this line says nothing about the belt yet; `overFootprint=yes level-with-body` with
				// `ballSpeed` near zero is a ball actually sitting on the belt and not being carried. The
				// sample series and the leave line are what settle it either way.
				//
				// Ownership is re-read here, not carried over from the spawn line, because engine ownership
				// can be reassigned between the two moments and the spawn reading may predate the
				// assignment — see `describeOwner`. A change between the two lines is itself a finding.
				print(
					`[Ball:${observation.id}] first motion after ${formatNumber(now - observation.spawnedAt)}s velocity=${formatVector(velocity)} speed=${formatNumber(velocity.Magnitude)} BALL_SPEED=${formatNumber(velocity.Dot(belt.CFrame.RightVector))} BELT_SPEED=${formatNumber(beltSpeed)} threshold=${formatNumber(threshold)} overFootprint=${overFootprint ? "yes" : "no"} vertical=${vertical} local=${formatVector(relative)} touches=${observation.touchedCount} ${this.describeOwner(ball)}`,
				);
			}
		}

		if (observation.leaveLogged) {
			return;
		}

		if (overX > 0 || overZ > 0) {
			observation.leaveLogged = true;

			// Which axis it went out on, and which side of it. `+X` is `RightVector` exactly, so those two
			// labels are the same statement; `Z` is named numerically rather than as "front"/"back"
			// because `LookVector` is `-Z`, and a log that says "back" when the number is positive invites
			// exactly the sign confusion this line exists to end.
			const side =
				overX >= overZ ? (relative.X > 0 ? "+RightVector" : "-RightVector") : relative.Z > 0 ? "+Z" : "-Z";

			const overshoot = math.max(overX, overZ);

			print(
				`[Ball:${observation.id}] left belt side=${side} after ${formatNumber(now - observation.spawnedAt)}s at pos=${formatVector(ball.Position)} local=${formatVector(relative)} half=(x=${formatNumber(halfX)}, z=${formatNumber(halfZ)}) overshoot=${formatNumber(overshoot)} vertical=${vertical} (localY=${formatNumber(relative.Y)}, halfY=${formatNumber(halfY)}) velocity=${formatVector(velocity)} BALL_SPEED=${formatNumber(velocity.Dot(belt.CFrame.RightVector))} BELT_SPEED=${formatNumber(beltSpeed)} touches=${observation.touchedCount} ${this.describeOwner(ball)}`,
			);
			return;
		}

		// Still inside the footprint but already under the belt's own body: the ball went through or
		// under the surface instead of across it. Warned once, because it is an anomaly rather than a
		// normal event, and because it looks identical to "no balls arrived" from the outside.
		if (relative.Y < -halfY && !observation.anomalyReported) {
			observation.anomalyReported = true;
			warn(
				`[Ball:${observation.id}] is below the belt surface at local=${formatVector(relative)} without having crossed an edge — it fell through or slid under rather than riding off the end.`,
			);
		}
	}

	/**
	 * Rolling sample: velocity, position, and the belt's current velocity for the tracked ball.
	 *
	 * One line every `BALL_SAMPLE_SECONDS`. This is the series that answers "riding or sliding"
	 * independently of the one-shot events: a riding ball holds `ballSpeed` near `BeltSpeed` while
	 * `local.X` marches toward the edge, a sliding ball holds `ballSpeed` away from `BeltSpeed` while
	 * `local.X` barely moves. It is also the only place the effective acceleration is visible, because
	 * consecutive samples give a Δv over a known Δt.
	 *
	 * **It retargets**, contradicting the previous round's note that it never would. The reason is
	 * measured, not stylistic: at 8 balls/s against a cap of 50 a ball lives ~6.25 s, and ball #1 is
	 * the *first* cap victim — so a non-retargeting series would stop at ~5.8 s, exactly when the
	 * steady state (cap-limited, `live = cap = 50`) begins, and would never sample the regime the
	 * questions are about. Retargeting is not ambiguous because the line already names the ball
	 * (`[Ball:<id>] sample`): a reader sees the series change hands rather than being told it did not.
	 */
	private printBallSample(): void {
		const ball = this.pickSampleBall();
		if (ball === undefined) {
			return;
		}

		const observation = this.observedBalls.get(ball);
		if (observation === undefined) {
			return;
		}

		const belt = observation.belt;
		if (belt === undefined || belt.Parent === undefined) {
			return;
		}

		const velocity = ball.AssemblyLinearVelocity;
		const ballSpeed = this.readNumber(ball, BALL_SPEED_ATTRIBUTE, 0);
		const beltSpeed = this.treadmill.getReferenceBeltSpeed();

		// **`MODEL_RELATIVE`, not `RELATIVE_SPEED` (item 196).** The old field was `BALL_SPEED - BELT_SPEED`, which is the
		// along-belt velocity the model *would* write if the round were active. During `Waiting` it reads `-10` on a body that
		// is not moving at all, and that field is what produced the report this round exists to answer: "the ball drifts
		// during `Waiting`, `RELATIVE_SPEED = -10`". The model does not run outside `Playing` — `stepBallSpeeds` returns on
		// its first line — so the ball was still and the number was arithmetic. The rename makes the field say what it is, and
		// `along=` is the measurement that can contradict it: the body's own velocity projected on the belt's axis.
		const along = velocity.Dot(this.treadmill.getBeltRightVector());

		// **`localZ` plus one lateral source, named (items 221, 222).** A swaying bot is explained by its wave phase; a steering
		// player is explained by the two axes the server holds for them. Printing the phase beside an axis would leave a reader
		// guessing which one is driving the ball, and a body whose owner has not replicated yet would show a stale axis beside
		// a sway it is not getting - so the line prints `mode=` and exactly one of the two forms.
		const localPoint = belt.CFrame.PointToObjectSpace(ball.Position);
		const sampleOwnerId = ball.GetAttribute(OWNER_USER_ID_ATTRIBUTE);
		const sampleIsPlayer = typeIs(sampleOwnerId, "number") && sampleOwnerId > 0;
		const sway = this.botSway.get(ball);
		const sampleAxes =
			sampleIsPlayer && typeIs(sampleOwnerId, "number") ? this.steerAxes.get(sampleOwnerId) : undefined;
		// **`mode` is decided by the *body*, and the axes are a separate field** (item 223). Keying the mode off "do we have an
		// axis for this player" made a player's ball with no axis reported yet print `mode=bot` - which is how a dropped steer
		// message came to look like a correctly-swaying bot instead of like a client whose message never arrived. A missing
		// entry is a real state (before the first message, and after `PlayerRemoving`), so it reads `0,0` rather than a mode.
		const lateralSource = sampleIsPlayer
			? `mode=player steerAxis=${formatNumber(sampleAxes === undefined ? 0 : sampleAxes.lateral)} slowAxis=${formatNumber(sampleAxes === undefined ? 0 : sampleAxes.slow)}`
			: `mode=bot swayPhase=${sway === undefined ? "none" : formatNumber(sway.phase)}`;
		print(
			`[Ball:${observation.id}] sample t=${formatNumber(os.clock() - observation.spawnedAt)}s pos=${formatVector(ball.Position)} local=${formatVector(localPoint)} localZ=${formatNumber(localPoint.Z)} ${lateralSource} velocity=${formatVector(velocity)} along=${formatNumber(along)} BALL_SPEED=${formatNumber(ballSpeed)} BELT_SPEED=${formatNumber(beltSpeed)} MODEL_RELATIVE=${formatNumber(ballSpeed - beltSpeed)} roundActive=${tostring(this.roundActive)} ${this.describeOwner(ball)}`,
		);
	}

	/**
	 * TEMPORARY INSTRUMENTATION. The ball this pass samples: whichever ball is currently designated,
	 * or — once that one is destroyed — the lowest-id ball still alive.
	 *
	 * Lowest id rather than newest is deliberate: the oldest survivor is the one closest to leaving,
	 * so the series keeps following a ball all the way to its edge-crossing instead of restarting on
	 * a ball that has just spawned and has nothing to say yet.
	 */
	private pickSampleBall(): BasePart | undefined {
		const designated = this.sampleBall;
		if (designated !== undefined && designated.Parent !== undefined && this.observedBalls.has(designated)) {
			return designated;
		}

		let oldest: BasePart | undefined;
		let oldestId = math.huge;

		for (const [ball, observation] of this.observedBalls) {
			if (ball.Parent === undefined || observation.id >= oldestId) {
				continue;
			}
			oldestId = observation.id;
			oldest = ball;
		}

		this.sampleBall = oldest;
		if (oldest !== undefined) {
			this.lastSampleAt = os.clock();
		}
		return oldest;
	}

	// #endregion

	// #region attribute reads

	private readNumber(part: Instance, attribute: string, fallback: number): number {
		const raw = part.GetAttribute(attribute);
		return typeIs(raw, "number") ? raw : fallback;
	}

	// #endregion
}

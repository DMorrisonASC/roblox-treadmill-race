/**
 * **The names a filler bot races under, and the rule for a field bigger than the list.**
 *
 * ## Why a name at all, when the owner is synthetic
 *
 * A bot's owner id is negative and nothing about it is a player, but its `displayName` still reaches places a person reads: the
 * in-race leaderboard, the round report's `winner=` field, the elimination lines, the payout ranking (where a bot occupies a
 * real place and is skipped only at the moment coins would move). `Debug#3` in all of those reads as a *debug artefact* — the
 * thing a reader assumes is scaffolding left in by mistake — and a wall of `Debug#1..Debug#7` on a live arena is worse than
 * that, because a player cannot tell whether the field is broken or simply synthetic.
 *
 * So bots get names. **The identity is unchanged**: `BallOwner.userId` stays negative, which is the whole test
 * `shared/round-payout`, `shared/leaderboard` and `server/elimination-signal` use for "there is no player behind this", and
 * `hasOwnerIdentity` — the predicate the winner rule and `getCompetitors()` run on — only requires *a number id and a string
 * name*. Renaming a bot therefore changes nothing about whether it competes; it changes what a human reads.
 *
 * ## Why the list is here and not in `tuning.ts`
 *
 * `tuning.ts` is numbers with reasons; this is a fixture of string literals whose only "value" is that they are distinct and
 * pronounceable. Keeping it out of the tuning file also means a designer editing a speed never scrolls past twenty names.
 *
 * ## The overflow rule
 *
 * A round may hold more bots than there are names — `STAT_BOARD_MAX_ROWS` is not the bound that matters here, the spawner count
 * is, and a designer who tags twenty spawners has twenty slots. **A number is appended rather than a name reused verbatim**:
 * `PixelRusher2` for the twenty-first bot, `TurboPickle2` for the fortieth, `PixelRusher3` for the forty-first. Two bodies with
 * the same display name would make the leaderboard and the round report ambiguous in exactly the way `Debug#N` numbering exists
 * to prevent, and an unnamed body is the case this module is here to remove.
 */
export const BOT_NAMES: ReadonlyArray<string> = [
	"PixelRusher",
	"TurboNoodle",
	"BallisticBlox",
	"ZippyOrbit",
	"FrostByteX",
	"MegaWobble",
	"ShadowPuff",
	"BloxRunner27",
	"ToastyPenguin",
	"NeonDrifter",
	"WackyVelocity",
	"CrateCrusher",
	"LunarBouncer",
	"SpeedyPebble",
	"XenoFlip",
	"DizzyComet",
	"RandomPotato",
	"HyperMango",
	"CloudyRiot",
	"TurboPickle",
];

/**
 * The name for the `index`-th bot of a round, **1-based**, with the overflow suffix applied.
 *
 * `1` is `PixelRusher`, `20` is `TurboPickle`, `21` is `PixelRusher2`, `41` is `PixelRusher3`. The index is the same counter the
 * owner id is taken from — see `RoundService.nextDebugOwner` — so a round numbers its bots once and both the id and the name
 * advance together; a name computed from anything else could repeat inside one round.
 *
 * Clamped rather than trusted: `0`, a negative index or a fraction would all index outside the list, and a bot is not a place
 * where "the caller should have known better" is worth a crash. `1` is the floor, and a fraction rounds down.
 */
export function botNameFor(index: number): string {
	const position = math.max(1, math.floor(index));
	const offset = position - 1;
	const name = BOT_NAMES[offset % BOT_NAMES.size()];
	const lap = math.floor(offset / BOT_NAMES.size());

	// The first lap keeps the bare name; every later lap says which one it is.
	return lap === 0 ? name : `${name}${lap + 1}`;
}

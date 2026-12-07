/**
 * **The three stats the walls show, as data and arithmetic rather than as a service's private state.**
 *
 * ## Why a module instead of nesting this inside the publisher
 *
 * Two things have to agree about an "Eliminations Caused" board: the server that counts them and the panel that draws
 * them, and the panel cannot be constructed in this runtime (it needs `Instance`s and a `SurfaceGui`). A rule written
 * inside the service could only be checked by playing a round and reading a wall. Everything here is numbers in, numbers
 * out, so `session-stats.spec.ts` can assert the ranking and the tie-break — the same argument `shared/round-payout` and
 * `shared/apparent-spin` carry.
 *
 * ## Where the numbers come from, and the honest limit of each
 *
 * - **`coins`** is the player's persisted balance, already replicated as the `Coins` attribute. It survives leaving the
 *   server, because it is the economy's own number.
 * - **`wins`** and **`eliminationsCaused`** are **session counters**, held in memory by `StatBoardService` and lost when the
 *   server shuts down. There is no per-player win or elimination count on a profile today — see `HANDOFF.md` item 244 for
 *   the exact read that proves it and for the smallest persistence change if lifetime totals are wanted.
 *
 * That asymmetry is the reason this module takes the counts as an argument rather than reading anything: the caller decides
 * where a number came from, and this file only decides what order they go in and how they are spelled.
 */

/** The three numbers a wall can show. `stat-board.config.ts` maps one to one model name and one caption. */
export type StatId = "wins" | "eliminationsCaused" | "coins";

/**
 * One player's **session** counters.
 *
 * `coins` is deliberately absent: it is a replicated attribute with an owner (`EconomyService`) and copying it into a
 * counter would be a second balance that could disagree with the wallet the shop shows.
 */
export interface SessionCounts {
	readonly wins: number;
	readonly eliminationsCaused: number;
}

/** A row on a wall: who, and the number. `name` is a display name, never a `Player`, so this survives a rejoin. */
export interface StatRow {
	readonly userId: number;
	readonly name: string;
	readonly value: number;
}

/** One wall's payload: which stat, and its ranked rows, best first. */
export interface StatBoardState {
	readonly stat: StatId;
	readonly rows: ReadonlyArray<StatRow>;
}

/** Everything the client needs for all three walls, in one message. */
export type StatBoardsPayload = ReadonlyArray<StatBoardState>;

/** A player who has never won or never caused an elimination, which is most players for most of a session. */
export function noCounts(): SessionCounts {
	return { wins: 0, eliminationsCaused: 0 };
}

/**
 * The value one stat has for one set of counters, or `undefined` when this module does not own that stat.
 *
 * `coins` answers `undefined` **on purpose**: it is not in `SessionCounts`, and a function that silently returned `0` for
 * it would make a coin board read zero for every player while the wallet showed a balance — the one failure a stat wall
 * can produce that looks like a design choice rather than a bug. The caller supplies the balance.
 */
export function counterValueFor(counts: SessionCounts, stat: StatId): number | undefined {
	if (stat === "wins") {
		return counts.wins;
	}

	if (stat === "eliminationsCaused") {
		return counts.eliminationsCaused;
	}

	return undefined;
}

/**
 * Rows sorted best-first and capped.
 *
 * ## The tie-break is `userId`, and it exists so the wall does not flicker
 *
 * Two players on one win are equal, and `table.sort` with a comparator that returns `false` both ways leaves their order to
 * the engine's sort — which is stable for one array but is not the same array twice: the payload is rebuilt from a `Map`
 * every refresh, and `Map` iteration order is insertion order, so a player who rejoined would overtake one who had been
 * there all along. The board would swap two identical rows every fifteen seconds for no reason a viewer could see.
 *
 * Breaking on `userId` makes the order a pure function of the numbers. **Names are not the tie-break**: a display name is
 * not unique, and two players called `Guest` would sort by whatever the comparator did next.
 *
 * `limit <= 0` returns an empty list rather than "no limit", because a caller that passes zero means "show none" — the
 * `Select(0)` convention in Lua — and `table.move`-style unlimited behaviour would be a surprise.
 */
export function rankRows(rows: ReadonlyArray<StatRow>, limit: number): Array<StatRow> {
	const sorted = new Array<StatRow>();

	for (const row of rows) {
		sorted.push(row);
	}

	sorted.sort((left, right) => {
		if (left.value !== right.value) {
			return left.value > right.value;
		}

		return left.userId < right.userId;
	});

	if (limit <= 0) {
		return [];
	}

	const capped = new Array<StatRow>();
	for (let index = 0; index < math.min(limit, sorted.size()); index++) {
		capped.push(sorted[index]);
	}

	return capped;
}

/**
 * One player's **place** among `rows`, counting from 1, or `0` when they are not on the list at all.
 *
 * ## Standard competition ranking: ties share the better place, and the next one skips
 *
 * Two players on three wins are both `2nd`, and the player under them is `4th`. The alternative ("dense" ranking, 1-2-2-3)
 * would show a wall where the fourth name is `3rd`, which reads as a mistake to anyone who has ever looked at a
 * leaderboard. `0` rather than `nil` keeps the client's spelling check a number comparison.
 *
 * **Places are computed from the *uncapped* list**, so a player in fourth place still learns they are fourth even though the
 * wall only shows three rows — which is the whole reason the panel prints "you: nth of m" underneath.
 */
export function placeOf(rows: ReadonlyArray<StatRow>, userId: number): number {
	let place = 0;
	let previousValue: number | undefined = undefined;

	// `rows` is expected already ranked; ranking here would make the function O(n log n) per call site and give two
	// orderings two chances to disagree.
	for (let index = 0; index < rows.size(); index++) {
		const row = rows[index];

		if (previousValue === undefined || row.value !== previousValue) {
			place = index + 1;
			previousValue = row.value;
		}

		if (row.userId === userId) {
			return place;
		}
	}

	return 0;
}

/**
 * How a value is spelled on a wall.
 *
 * `math.floor` rather than a decimal count: every one of the three stats is a count of indivisible things, and `2.0` on a
 * wall reads as a measurement rather than as a total. No thousands separator: `string.format("%d")` is the only
 * formatting this runtime offers without a library, and a wall read at distance does not need one.
 */
export function formatStatValue(value: number): string {
	return tostring(math.floor(value));
}

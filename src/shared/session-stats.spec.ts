import { describe, expect, it } from "@rbxts/jest-globals";
import { counterValueFor, formatStatValue, noCounts, placeOf, rankRows, StatRow } from "./session-stats";

/**
 * The walls' arithmetic: **who is first, who is second, and what a tie does.**
 *
 * The bugs this file exists for are all invisible in a single round: a board that reshuffles two equal players every
 * refresh, a fourth-placed player who is told they are third, and a coin board that reads zero because a function answered
 * `0` for a stat it does not own.
 */

/** A row, spelled short so a case reads as a table. */
function row(userId: number, name: string, value: number): StatRow {
	return { userId, name, value };
}

describe("rankRows", () => {
	it("puts the largest value first", () => {
		const ranked = rankRows([row(1, "Ada", 2), row(2, "Bo", 9), row(3, "Cy", 5)], 3);

		expect(ranked.map((entry) => entry.name).join(",")).toBe("Bo,Cy,Ada");
	});

	it("caps at the limit, keeping the best rows", () => {
		const ranked = rankRows([row(1, "Ada", 2), row(2, "Bo", 9), row(3, "Cy", 5), row(4, "Di", 7)], 2);

		expect(ranked.size()).toBe(2);
		expect(ranked[0].name).toBe("Bo");
		expect(ranked[1].name).toBe("Di");
	});

	it("breaks a tie by userId, so two equal players do not swap places every refresh", () => {
		// The board is rebuilt from a `Map` on every publish, and `Map` order is insertion order — so without a tie-break a
		// player who rejoined would overtake one who had been there all along, and two identical rows would trade places on a
		// wall every fifteen seconds for no reason a viewer could see. Asserted in both input orders: the answer must not
		// depend on which array the caller built.
		const forwards = rankRows([row(7, "Bo", 4), row(3, "Ada", 4)], 2);
		const backwards = rankRows([row(3, "Ada", 4), row(7, "Bo", 4)], 2);

		expect(forwards[0].userId).toBe(3);
		expect(backwards[0].userId).toBe(3);
	});

	it("does not reorder the caller's array", () => {
		// The publisher keeps one array per stat and rebuilds it each tick from a `Map`; a sort that mutated its argument
		// would be felt by any other reader of that array, which is the second-writer failure this tree keeps removing.
		const input = [row(1, "Ada", 2), row(2, "Bo", 9)];
		rankRows(input, 2);

		expect(input[0].name).toBe("Ada");
	});

	it("answers an empty list for a non-positive limit, rather than everything", () => {
		// `0` means "show none" — the `Select(0)` convention — and `table.move`-style unlimited behaviour would be a
		// surprise that a config row could trigger by being set to zero.
		expect(rankRows([row(1, "Ada", 2)], 0).size()).toBe(0);
		expect(rankRows([row(1, "Ada", 2)], -1).size()).toBe(0);
	});

	it("answers an empty list for no rows at all", () => {
		expect(rankRows([], 3).size()).toBe(0);
	});
});

describe("placeOf", () => {
	/** The ranked list the place is measured against, best first. */
	const ranked = [row(2, "Bo", 9), row(4, "Di", 7), row(3, "Cy", 5), row(1, "Ada", 2)];

	it("counts from one", () => {
		expect(placeOf(ranked, 2)).toBe(1);
		expect(placeOf(ranked, 3)).toBe(3);
		expect(placeOf(ranked, 1)).toBe(4);
	});

	it("answers zero for a player who is not on the list", () => {
		// `0`, not `undefined`: the client's spelling check is a number comparison, and a missing player is a real state (they
		// have not raced yet this session).
		expect(placeOf(ranked, 999)).toBe(0);
		expect(placeOf([], 2)).toBe(0);
	});

	it("gives tied players the same place and skips the next one", () => {
		// Standard competition ranking: two players on 5 are both 2nd and the next is 4th. Dense ranking would call the
		// fourth name 3rd, which reads as a mistake to anybody who has ever looked at a leaderboard.
		const tied = [row(2, "Bo", 9), row(4, "Di", 5), row(3, "Cy", 5), row(1, "Ada", 2)];

		expect(placeOf(tied, 4)).toBe(2);
		expect(placeOf(tied, 3)).toBe(2);
		expect(placeOf(tied, 1)).toBe(4);
	});

	it("measures against the list it is given, which is the uncapped one", () => {
		// The wall shows three rows; a player in fourth still learns they are fourth. The function must not re-cap.
		expect(placeOf(ranked, 1)).toBe(4);
	});
});

describe("counterValueFor", () => {
	it("reads a win and an elimination", () => {
		const counts = { wins: 3, eliminationsCaused: 2 };

		expect(counterValueFor(counts, "wins")).toBe(3);
		expect(counterValueFor(counts, "eliminationsCaused")).toBe(2);
	});

	it("answers nothing for coins, because a balance is not a session counter", () => {
		// **The failure this prevents is a coin wall reading zero for everybody while the wallet shows a balance.** A function
		// that returned `0` here would make that look like a design choice rather than a bug.
		expect(counterValueFor(noCounts(), "coins")).toBe(undefined);
	});

	it("starts a fresh player at zero and zero", () => {
		expect(counterValueFor(noCounts(), "wins")).toBe(0);
		expect(counterValueFor(noCounts(), "eliminationsCaused")).toBe(0);
	});
});

describe("formatStatValue", () => {
	it("drops a fraction rather than printing one", () => {
		expect(formatStatValue(2)).toBe("2");
		expect(formatStatValue(2.7)).toBe("2");
	});

	it("prints a zero rather than an empty string", () => {
		expect(formatStatValue(0)).toBe("0");
	});
});

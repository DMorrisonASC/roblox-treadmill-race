import { describe, expect, it } from "@rbxts/jest-globals";
import { BOT_NAMES, botNameFor } from "./bot-names";

/**
 * The bot naming rule, pinned at the boundaries that can be reached by a real field.
 *
 * The list is checked for the two properties the rule depends on — twenty entries and no duplicates — because a duplicate would
 * make two bodies in one round share a name and the suffix would only appear a lap later, which is the ambiguity the module
 * exists to remove.
 */
describe("bot names", () => {
	it("has the twenty names the field was asked for, all distinct", () => {
		expect(BOT_NAMES.size()).toBe(20);

		const seen = new Set<string>();
		for (const name of BOT_NAMES) {
			expect(seen.has(name)).toBe(false);
			seen.add(name);
		}
	});

	it("gives the first bot the first name", () => {
		expect(botNameFor(1)).toBe("PixelRusher");
	});

	it("gives the twentieth bot the twentieth name, with no suffix", () => {
		expect(botNameFor(20)).toBe("TurboPickle");
	});

	it("suffixes the twenty-first rather than repeating the first", () => {
		expect(botNameFor(21)).toBe("PixelRusher2");
		expect(botNameFor(21) === botNameFor(1)).toBe(false);
	});

	it("suffixes the last name on the second lap", () => {
		expect(botNameFor(40)).toBe("TurboPickle2");
	});

	it("counts the lap on the third pass", () => {
		expect(botNameFor(41)).toBe("PixelRusher3");
	});

	it("never returns an empty name for a degenerate index", () => {
		expect(botNameFor(0)).toBe("PixelRusher");
		expect(botNameFor(-5)).toBe("PixelRusher");
		expect(botNameFor(2.9)).toBe("TurboNoodle");
	});
});

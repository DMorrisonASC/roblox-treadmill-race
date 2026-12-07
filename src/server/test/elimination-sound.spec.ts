import { describe, expect, it } from "@rbxts/jest-globals";
import { causedElimination, shouldPlayEliminationSound, shouldRecordTouch } from "../elimination-sound";

/**
 * Who hears the elimination sound.
 *
 * ## Why this is worth a spec
 *
 * The rule decides between "the attacker hears it", "nobody hears it" and "everybody hears it", and the two failures are
 * silent in opposite directions: a rule that is too loose turns the sound back into the broadcast it replaced, and a rule
 * that is too tight means the attacker never hears anything and the sound looks broken. Neither shows up in a Studio run
 * as an error — only as a sound that did or did not happen — so the rule is pinned here.
 *
 * ## What this cannot prove
 *
 * That the toucher is read *before* the eliminated body and the toucher are destroyed. A destroyed instance returns its
 * default attribute values, which would look like a body with no owner and correctly-but-wrongly produce `undefined`.
 * That ordering is a source read of `settleEliminations`, `handleExternalDestruction` and `destroyBall`.
 */

describe("shouldRecordTouch", () => {
	it("records a touch between two owned bodies", () => {
		// The ordinary case: two competing players' balls in contact.
		expect(shouldRecordTouch(41354175, 2778123)).toBe(true);
	});

	it("records a touch a player makes on their own body", () => {
		// Self contact is still a record. Whether the elimination is *caused* by a body is a different question — see
		// `causedElimination`, which rejects `(id, id)` — so the record stays, and the read is where the attribution happens.
		expect(shouldRecordTouch(41354175, 41354175)).toBe(true);
	});

	it("ignores a touch involving a decoy", () => {
		// A decoy carries no `OwnerUserId` at all, in either direction. Without this the map fills with every contact a
		// decoy ever makes and every entry of it is unanswerable.
		expect(shouldRecordTouch(undefined, 41354175)).toBe(false);
		expect(shouldRecordTouch(41354175, undefined)).toBe(false);
		expect(shouldRecordTouch(undefined, undefined)).toBe(false);
	});

	it("ignores a touch involving a synthetic competitor", () => {
		// `Debug#N` bodies carry negative ids: there is no player to credit and no client to play to.
		expect(shouldRecordTouch(-1, 41354175)).toBe(false);
		expect(shouldRecordTouch(41354175, -4)).toBe(false);
	});

	it("ignores a zero id", () => {
		// The boundary: a destroyed body's attribute reads as `0`, not as `nil`. A late read must fail closed.
		expect(shouldRecordTouch(0, 41354175)).toBe(false);
		expect(shouldRecordTouch(41354175, 0)).toBe(false);
	});
});

describe("causedElimination", () => {
	it("credits the player whose ball landed the last touch", () => {
		expect(causedElimination(41354175, 2778123)).toBe(true);
	});

	it("credits nobody for a self-touch, because a player cannot put themselves out", () => {
		expect(causedElimination(41354175, 41354175)).toBe(false);
	});

	it("credits nobody when the body was untouched", () => {
		expect(causedElimination(41354175, undefined)).toBe(false);
	});

	it("credits nobody for a synthetic body on either end", () => {
		expect(causedElimination(-1, 2778123)).toBe(false);
		expect(causedElimination(41354175, -4)).toBe(false);
	});

	it("credits nobody for a zero id on either end", () => {
		// The destroyed-read boundary: a destroyed body's attribute reads as `0`, not as `nil`.
		expect(causedElimination(0, 2778123)).toBe(false);
		expect(causedElimination(41354175, 0)).toBe(false);
	});

	it("is the same rule the sound uses, by construction", () => {
		// The sound and the `Eliminations Caused` wall must never credit different players for one body, so the sound delegates.
		// Asserted over the whole matrix rather than by reading the source.
		for (const touched of [41354175, 2778123, -1, 0]) {
			for (const toucher of [41354175, 2778123, -4, 0, undefined]) {
				expect(shouldPlayEliminationSound(touched, toucher)).toBe(causedElimination(touched, toucher));
			}
		}
	});
});

describe("shouldPlayEliminationSound", () => {
	it("plays for the player whose ball landed the last touch", () => {
		// Criterion 3: the attacker hears it, and only them. `owner` is the victim, `toucherOwner` the attacker — the two ids
		// are different players, which is the case that asserts the rule.
		expect(shouldPlayEliminationSound(41354175, 2778123)).toBe(true);
	});

	it("stays silent for the victim's own body, which nobody can be credited for", () => {
		// **This reverses the old assertion, and the old assertion was the bug.** A body cannot be put out by its owner's ball
		// (one body per player, and a decoy carries no owner), so `(id, id)` is a self-touch that a round cannot produce — and
		// the rule used to return `true` for exactly that and `false` for every real attacker. The victim's own client is told
		// by the elimination splash; if this returned true here, the attacker's cue and the "you are out" cue would arrive as the
		// same sound on the same client.
		expect(shouldPlayEliminationSound(41354175, 41354175)).toBe(false);
	});

	it("stays silent when nothing touched the body", () => {
		// A body that left the belt untouched is nobody's doing. Crediting the last contact from minutes ago would be a
		// kill sound for a kill that did not happen.
		expect(shouldPlayEliminationSound(41354175, undefined)).toBe(false);
	});

	it("stays silent for a synthetic competitor's body", () => {
		// Even with a real toucher: there is no client behind `Debug#N`, so there is nobody to play to.
		expect(shouldPlayEliminationSound(-1, 41354175)).toBe(false);
	});

	it("stays silent when the toucher is synthetic", () => {
		// A `Debug#N` body cannot be an attacker, and `shouldRecordTouch` would not have stored it anyway; this is the
		// read-side half of the same rule, so the two cannot drift.
		expect(shouldPlayEliminationSound(41354175, -1)).toBe(false);
	});

	it("stays silent for a zero id on either side", () => {
		// The destroyed-read boundary, on both arguments.
		expect(shouldPlayEliminationSound(0, 41354175)).toBe(false);
		expect(shouldPlayEliminationSound(41354175, 0)).toBe(false);
	});
});

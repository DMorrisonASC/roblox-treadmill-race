import { Players, ReplicatedStorage } from "@rbxts/services";
import { OnStart, Service } from "@flamework/core";
import { PLAYER_COINS_ATTRIBUTE } from "shared/attributes";
import { REMOTES_FOLDER_NAME, STAT_BOARD_UPDATE_REMOTE_NAME } from "shared/remotes";
import {
	counterValueFor,
	noCounts,
	rankRows,
	SessionCounts,
	StatBoardState,
	StatBoardsPayload,
	StatRow,
} from "shared/session-stats";
import { STAT_BOARDS, STAT_BOARD_REFRESH_SECONDS } from "shared/stat-board.config";

/**
 * **The session's three stat counters, and the broadcast that lets the walls draw them.**
 *
 * ## Why the counters live here rather than on a profile
 *
 * `wins` and `eliminationsCaused` are **not persisted anywhere in this build** — `Profile` in `player-data-store.ts` is
 * `version`, `coins`, `ownedBalls`, `purchases`, `lastDailyRewardAt`, `lastPlaytimeRewardAt` and nothing else, and no code
 * counts either event. Persisting them would mean two new optional-on-disk fields, a writer in the payout path and a
 * DataStore write per player per round; that is a decision about the economy, not about a wall, and it is named in
 * `HANDOFF.md` item 244 rather than smuggled in here.
 *
 * So the counters are **session-scoped**: created when a player joins, incremented at the two places where the event is
 * already known (`RoundService.endPlaying` and `RoundService.eliminateBody`), pruned when a player leaves, and lost when the
 * server stops. That is the honest limit of the wall, and it is why no caption says "all time".
 *
 * **Coins are not counted here at all.** The balance is `EconomyService`'s, replicated as the `Coins` attribute on each
 * `Player`; copying it into a counter would be a second balance that could disagree with the wallet the shop shows. This
 * service ranks the attribute, exactly as `RoundService.payOut` reads it for the payout animation.
 *
 * ## Why the counters are keyed by `userId` and not by `Player`
 *
 * A player who leaves mid-round must not leave a row behind that nobody can name, and a `Player` instance is not a stable key
 * across a rejoin. The id is stable for the session, the display name is read at publish time from the live `Player`, and
 * `PlayerRemoving` prunes the entry — which bounds the map by the players currently in the session rather than by everyone
 * who ever joined.
 *
 * ## Why this is a separate service and not a corner of `RoundService`
 *
 * The two events are `RoundService`'s to witness, but the ranking, the remote and the publish loop are not about the round
 * machine: the boards are drawn in every phase, including `Intermission`, and `RoundService` already carries 3,400 lines of
 * round state. Two one-line calls (`recordWin`, `recordEliminationCaused`) are the whole coupling, and neither is on a tick.
 */
@Service()
export class StatBoardService implements OnStart {
	/** One entry per player currently in the session. See the class docblock for why a leave prunes it. */
	private readonly counts = new Map<number, SessionCounts>();

	private remote?: RemoteEvent;

	public onStart(): void {
		this.remote = this.createRemote();

		for (const player of Players.GetPlayers()) {
			this.touch(player);
		}

		Players.PlayerAdded.Connect((player) => {
			this.touch(player);
			// **A joiner's first board is immediate.** The loop would answer within one interval, and a player who joins and
			// looks at a wall should not see the empty state for fifteen seconds while the server has the answer in hand.
			this.publish();
		});
		Players.PlayerRemoving.Connect((player) => {
			this.counts.delete(player.UserId);
		});

		task.spawn(() => this.loop());
	}

	/**
	 * Counts one round win for `userId`.
	 *
	 * Called from `RoundService.endPlaying`, the only place a winner is decided — and **not** called when nobody won, which
	 * is a real outcome (every competitor eliminated) that must not credit anyone. A synthetic owner (`Debug#N`, negative id)
	 * never reaches here: `wins` is only recorded for a real player's body, and `Debug#N` bodies are spawned by the debug key
	 * rather than by `spawnRoundCompetitors`.
	 */
	public recordWin(userId: number): void {
		const current = this.counts.get(userId) ?? noCounts();
		this.counts.set(userId, { wins: current.wins + 1, eliminationsCaused: current.eliminationsCaused });
	}

	/**
	 * Counts one elimination **caused** by `userId` — the player whose ball last touched the eliminated body.
	 *
	 * **The caller has already applied the rule.** `RoundService.eliminateBody` asks `causedElimination`, so this method never
	 * decides whether the toucher is real, whether they are the victim, or whether the body was touched at all. A second
	 * check here would be the "two predicates for one question" failure `elimination-sound.ts` exists to prevent.
	 */
	public recordEliminationCaused(userId: number): void {
		const current = this.counts.get(userId) ?? noCounts();
		this.counts.set(userId, { wins: current.wins, eliminationsCaused: current.eliminationsCaused + 1 });
	}

	/**
	 * The three boards as they stand: **every live player's row, ranked, uncapped.**
	 *
	 * ## Why the payload is not capped to the three rows a wall shows
	 *
	 * Because the wall prints the local player's **place** underneath the list, and a place computed from a three-row payload
	 * cannot tell fourth from eighth — every player outside the top three would be told the same thing. Sending the whole list
	 * makes `placeOf` answer honestly, and the client does the capping for display. The cost is bounded by the server's player
	 * count: eight players × three boards × one short name and one number, a couple of kilobytes every fifteen seconds.
	 *
	 * One pass per board over the live players, so a board's rows can only come from the counter it is about — the failure mode
	 * of a shared array is a wins board that ranks eliminations because two numbers happened to match.
	 *
	 * A player with no `Coins` attribute yet is still a row, with the balance's "not known" value; see `coinsOf`.
	 */
	public snapshot(): StatBoardsPayload {
		const payload = new Array<StatBoardState>();

		for (const board of STAT_BOARDS) {
			const rows = new Array<StatRow>();

			for (const player of Players.GetPlayers()) {
				const value =
					board.stat === "coins"
						? this.coinsOf(player)
						: counterValueFor(this.counts.get(player.UserId) ?? noCounts(), board.stat);

				if (value === undefined) {
					continue;
				}

				rows.push({ userId: player.UserId, name: player.DisplayName, value });
			}

			// Ranked here and capped in the client: `rankRows` is the one definition of "best first", and both ends ask it.
			payload.push({ stat: board.stat, rows: rankRows(rows, rows.size()) });
		}

		return payload;
	}

	/**
	 * The publish loop. Runs for the life of the server; every iteration either broadcasts or explains nothing.
	 *
	 * **A failed tick must not take the publisher with it.** `LeaderboardService`'s loop died on its first in-round tick once
	 * and left its HUD blank for the session with one line to explain it; the same shape here would leave three walls frozen
	 * on whatever they last drew. One bad iteration costs one broadcast.
	 */
	private loop(): void {
		while (true) {
			task.wait(STAT_BOARD_REFRESH_SECONDS);
			this.publish();
		}
	}

	private publish(): void {
		const remote = this.remote;
		if (remote === undefined) {
			return;
		}

		const [ok, payload] = pcall(() => this.snapshot());
		if (!ok) {
			warn(`[StatBoard] tick failed, retrying next interval: ${tostring(payload)}`);
			return;
		}

		// **Published in every phase.** These are stat walls, not standings: a board that blanked itself between rounds would
		// be empty exactly when a player has time to read it. Nothing here is gated on the round.
		remote.FireAllClients(payload);
	}

	/** Ensures a player has a zero row rather than a missing one, so a fresh session still ranks them last. */
	private touch(player: Player): void {
		if (!this.counts.has(player.UserId)) {
			this.counts.set(player.UserId, noCounts());
		}
	}

	/**
	 * The balance `EconomyService` publishes, or **`-1` for "not known yet"**, which the client spells as a dash.
	 *
	 * A missing `Coins` attribute is three different situations at once (still loading, load failed, locked by another
	 * session) and the `EconomyState` attribute names which. For a wall the honest answer to all three is "this player has no
	 * readable balance right now", and `-1` is the one value that cannot be confused with a real balance, because a balance is
	 * never negative. Ranking it as `-1` also puts an unknown row at the bottom rather than at the top, which is the safe
	 * direction for a number nobody has confirmed.
	 */
	private coinsOf(player: Player): number {
		const value = player.GetAttribute(PLAYER_COINS_ATTRIBUTE);
		return typeIs(value, "number") ? value : -1;
	}

	private createRemote(): RemoteEvent {
		let folder = ReplicatedStorage.FindFirstChild(REMOTES_FOLDER_NAME);
		if (folder === undefined || !folder.IsA("Folder")) {
			const created = new Instance("Folder");
			created.Name = REMOTES_FOLDER_NAME;
			created.Parent = ReplicatedStorage;
			folder = created;
		}

		const existing = folder.FindFirstChild(STAT_BOARD_UPDATE_REMOTE_NAME);
		if (existing !== undefined && existing.IsA("RemoteEvent")) {
			return existing;
		}

		const remote = new Instance("RemoteEvent");
		remote.Name = STAT_BOARD_UPDATE_REMOTE_NAME;
		remote.Parent = folder;

		return remote;
	}
}

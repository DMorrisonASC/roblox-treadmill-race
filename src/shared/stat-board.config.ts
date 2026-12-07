import { StatId } from "shared/session-stats";

/**
 * **The three stat walls: which `BasePart` shows which number, and how the table is laid out on it.**
 *
 * ## Why this is a config table and not three controllers
 *
 * The three boards are the same object with a different caption. Three controllers would be three copies of the same
 * `SurfaceGui` construction, the same row layout and the same three failure paths (no part, no remote, no data), and a fourth
 * board would be a fourth file. A table row is the whole extension: name the part in Studio, add a row here.
 *
 * ## The contract is a **part name**, and it is the fifth answer to the same question
 *
 * Rounds 244–248 looked boards up by model name, then took whichever `Cube.011` the scan met first. A model with several
 * identically-named mesh parts therefore got a panel on **each** of them — on parts of unknown size, most of them small — and five
 * rounds of layout work chased a board that showed a single word. A part name removes the ambiguity and, unlike a model name,
 * it is the thing the gui is actually parented to: **the Explorer says which part the wall is on, and so does the mount log.**
 */

export interface StatBoardSpec {
	readonly stat: StatId;
	/**
	 * **The name of the one `BasePart` this board draws on.** Not a `Placeholder.` — the designer authors this name in Studio,
	 * and every warning the controller prints names it verbatim.
	 *
	 * **A part name and not a model name, because a model-name lookup could not say which part it drew on.** Four rounds of
	 * layout tuning chased a board that showed one word, and the lookup was the reason: it matched the *model*, then took
	 * whichever `Cube.011` it met first. A model holding several identically-named mesh parts therefore drew a panel on **each**
	 * of them — on parts of unknown size, most of them small — and no amount of band arithmetic could fix a canvas three studs
	 * wide. Renaming the one part is a one-minute Studio edit that makes the target unambiguous and, better, *visible*: the
	 * Explorer says which part the wall is on.
	 */
	readonly partName: string;
	/**
	 * **The caption, in caps, because a wall is read at distance — and the value column's heading, which is the binding
	 * constraint.** `build` passes this same string to the header row's third cell, so it has to fit a `0.24`-wide band as well as
	 * the full-width title band. A caption that only reads at full width is the wrong caption; see `STAT_BOARDS` for the word that
	 * this rule removed. Not a `Placeholder.`: it is the board's identity.
	 */
	readonly title: string;
}

/**
 * **Placeholder.** The bounds a board's canvas may take, in pixels along its **longest** axis — the clamp on the value derived
 * from the part.
 *
 * ## Why a canvas is derived per part at all, and why it is clamped here rather than per axis
 *
 * `SurfaceGuiSizingMode.PixelsPerStud` already scales the canvas with the part, so the question is only *how much* raster a
 * face gets — and the engine answers that by silently capping it. At `PixelsPerStud = 8` the reported `380 x 284.739` face asks
 * for a `3040 x 2278` canvas, which is past the raster the engine will honour for a surface; the practical result is text that
 * is *softer* than its size suggests, because the texel budget is fixed and the canvas is not.
 *
 * So the canvas is now **computed from the matched part's own `Size`** and set explicitly with `FixedSize`, which makes the
 * density a number this repo chose rather than a consequence of the engine's cap. The clamp does the rest:
 *
 * - **`MIN 256`** — a part a few studs across still gets a legible raster rather than a 40-pixel canvas whose text is four
 *   pixels tall. A small face gets a lower density instead of an unreadable one.
 * - **`MAX 2048`** — the largest canvas a surface is given without being downscaled. Past it the extra pixels cost memory and
 *   buy nothing, so the derived value is cut here.
 *
 * **These bound the longest axis, not each axis separately.** A per-axis clamp would turn `3040 x 2278` into `2048 x 2048` —
 * a square canvas stretched onto a `380 x 284.739` face, which squashes every glyph horizontally. One density for both axes is
 * what keeps the canvas the same shape as the face it is printed on.
 *
 * **Neither number is a layout constant.** The layout is fractions of the panel (`ROW_*_BAND`), which is right at any canvas;
 * these two only decide how crisp the glyphs are. That separation is the whole lesson of items 245–248 and it is why tuning
 * these cannot reintroduce an overlap.
 */
export const STAT_BOARD_CANVAS_MIN = 256;
export const STAT_BOARD_CANVAS_MAX = 2048;

/**
 * **The three boards, in declaration order.**
 *
 * `partName` is what the designer must rename the drawn part to in Studio. The three are spelled out rather than derived from
 * the stat id: a derived name is a name the designer cannot choose, and the point of keying on the name is that it is visible
 * and editable in the Explorer.
 *
 * **`modelName` is gone rather than kept as a secondary check.** A second condition can only ever *reject* a part the first one
 * accepted, so it turns "the designer renamed the part but not the model" from a working board into a blank one — and a blank
 * board is the exact failure these five rounds have been chasing. The part name is the contract; the model it happens to live
 * in is not the controller's business.
 *
 * **`title` is short on purpose, because it is printed twice.** It is the wall's caption *and* the value column's heading — the
 * header row's third cell is this same string — so it is bounded by the **column**, not by the board. `ELIMINATIONS` did not fit
 * the value band and the wall elided it to `ELIMI…`; `KILLS` is the word the arena uses anyway and is short enough for the
 * narrowest cell on the board. **A caption that only reads when it is the full width of the slab is the wrong caption**, which
 * is why the fix is the word rather than the band.
 */
export const STAT_BOARDS: ReadonlyArray<StatBoardSpec> = [
	{ stat: "wins", partName: "StatBoardWins", title: "WINS" },
	{ stat: "eliminationsCaused", partName: "StatBoardEliminations", title: "KILLS" },
	{ stat: "coins", partName: "StatBoardCoins", title: "COINS" },
];

/**
 * **Placeholder.** The faces the panels are built on, as the part's **local** normals.
 *
 * ## Why `Left`/`Right` and not `Front`/`Back`
 *
 * `Enum.NormalId` on a `SurfaceGui` is the **part's local** normal — the same fact `pickup-sprite-controller` records for
 * using `Face = Right` on a rotated cylinder. The reported `MeshSize` of `Cube.011` is `11.399 x 284.739 x 380`, and
 * `MeshSize` is documented as *"the original size of the part's source mesh geometry, before any scaling applied through
 * `BasePart.Size`"* — i.e. the extent **along the part's own axes, in order**. So local **X** is the 11-stud thickness and
 * local Y/Z are the two large dimensions: the large faces are the ones whose normal is local X, which are `Left` and
 * `Right`.
 *
 * **`Front`/`Back` would have drawn two panels on the 11 x 285 end caps**, i.e. edge-on strips a metre of text high. That
 * is the specific mistake this constant exists to prevent, and it is why the faces are data rather than a literal in the
 * controller.
 *
 * **Both are built**, so it does not matter which one faces the arena — and a slab rotated in Studio swaps which is which
 * without changing either panel.
 */
export const STAT_BOARD_FACES: ReadonlyArray<Enum.NormalId> = [Enum.NormalId.Left, Enum.NormalId.Right];

/**
 * **Placeholder.** How densely the canvas is rasterised, in canvas pixels per stud.
 *
 * ## The arithmetic, from the reported 284.739 x 380 face
 *
 * `SurfaceGuiSizingMode.PixelsPerStud` makes the canvas `studs x PixelsPerStud` on each axis, and every `UDim2` offset in
 * this layout is measured in **canvas pixels**. So this one number decides two things at once: how much raster the face
 * gets, and how many studs a fixed-pixel font occupies.
 *
 * - **At `2`**: canvas `380 x 2 = 760` px wide and `284.739 x 2 = 569` px tall. A 40 px title covers `40 / 2 = 20` studs
 *   of a 285-stud slab — **7%**, about the height of a ball (`BALL_SIZE = 20`) and legible from the arena camera. A 28 px
 *   row covers 14 studs. Three rows plus a title and a header total `3 x 28 + 40 + 24 = 148` px, i.e. **26%** of 569, so
 *   the column is sparse rather than crowded.
 * - **At `4`**: the same physical text would be 80 px, the canvas 1520 x 1139, and a 1520-px canvas is past the size the
 *   engine will rasterise for a surface without downscaling it — the text would get *softer* rather than sharper, because
 *   the texel budget is fixed and the canvas is not.
 * - **At `1`**: 380 x 285 px for a 285-stud slab. A 20 px title is 20 studs, right — but every glyph is drawn at 20 px and
 *   magnified 20x, which is visibly blocky at the distances a player stands at.
 *
 * `2` is the value the argument above derives, and the constant is currently **`8`** — the designer raised it in Studio, and the
 * mount diagnostic now prints the resulting canvas beside the computed one so the two can be compared on a real face. If the
 * slabs are replaced with something much larger, this number stays a raster-density choice rather than a layout constraint:
 * every band is a fraction, so nothing in the layout depends on it.
 */
export const STAT_BOARD_PIXELS_PER_STUD = 8;

/**
 * **There are no font-size constants any more, and that is the fix.**
 *
 * Three builds carried four pixel sizes here (`40 / 20 / 28 / 22`, then `20 / 10 / 14 / 11`, then `10 / 5 / 7 / 6`) and sized
 * the boxes around them separately. Both halves were guesses about a canvas whose real pixel height nobody had measured, and the
 * board that finally rendered showed **one word and nothing under it** — a table 146 pixels tall running off the bottom of a
 * much shorter canvas. The pixel sizes were the same mistake one level down: a `TextSize` is only correct for the canvas it was
 * chosen on.
 *
 * So the text is `TextScaled` into a **band**, and the bands are fractions of the panel:
 * `ROW_TITLE_BAND / ROW_HEADER_BAND / ROW_DATA_BAND / ROW_SELF_BAND` in
 * `src/client/controllers/stat-board-controller.ts`. The title, header and player's line are fixed bands and
 * `ROW_DATA_BAND` is whatever they leave divided by `STAT_BOARD_MAX_ROWS`, so the bands sum to `1` at **any** row count —
 * raising the count shrinks each row instead of pushing the last one off the panel. The title is bigger because its band
 * is taller, not because a number says so.
 *
 * **To change the type size, change a band.** That is one edit which cannot disagree with the box it is drawn in — which is
 * exactly what a separate font-size constant could do, and did.
 */

/**
 * **Placeholder.** How many rows a board shows. Currently `5`.
 *
 * ## Why a higher count is safe here, and was not before
 *
 * Rounds 245–247 positioned every row with a hand-computed `y`: the bands were `0.24 + i * 0.17` per row, each `0.14` tall, so
 * three rows ended at `0.72` and cleared the player's own line at `0.78` while **five would have ended at `1.06`** — off the
 * panel, over that line and past its edge. The table therefore could not hold more rows than the arithmetic had been solved for,
 * and every change to the count meant re-deriving the whole layout.
 *
 * `ROW_DATA_BAND` removes that coupling: the fixed bands are subtracted first and **whatever is left is divided by this
 * number**, so the band heights always sum to the panel's height and the table fits at any count — five rows get `0.134` of the
 * panel each, ten get `0.067`. Raising this number now makes the type smaller rather than the table longer.
 *
 * **This caps the display only** — the payload carries every live player, so the local player's own place underneath the list
 * is their real place rather than "not in the top five".
 */
export const STAT_BOARD_MAX_ROWS = 5;

/**
 * **Placeholder.** How often the server republishes the three boards, in seconds.
 *
 * ## Why a timer rather than a phase change, and why not per-tick
 *
 * **Not a phase change, because the numbers move at a different moment than the phase does.** `RoundService.endPlaying`
 * publishes `PostGame` and *then* calls `payOut`, which is the only thing that changes a coin balance at round end; a
 * snapshot taken on the phase change would publish the balances from before the payout, and the walls would be one round
 * behind for ever. A timer is self-correcting against any ordering, and the payload is three arrays of three short rows.
 *
 * **Not per-tick, because nothing about these numbers is an animation.** They change at most a few times a round and are
 * read at a glance from across an arena. Fifteen seconds is fast enough that a player who wins sees their number before
 * they have finished reading the board, and slow enough that a session's whole broadcast budget is a handful of
 * kilobytes — the on-screen race leaderboard's per-second broadcast is the expensive one and it stays the only one.
 */
export const STAT_BOARD_REFRESH_SECONDS = 300;

/**
 * **Placeholder.** How long the client waits for the boards payload before drawing the empty state, in seconds.
 *
 * The tree's bounded-wait convention (item 13): an unbounded wait turns "the server never created it" into a client that
 * yields for ever, and the symptom is identical to "not replicated yet". Two refresh intervals is long enough that a
 * server which has not started its loop yet is not mistaken for a missing remote.
 */
export const STAT_BOARD_WAIT_SECONDS = STAT_BOARD_REFRESH_SECONDS * 2;

/** **Placeholder.** The panel's background transparency — a wall is read, not stared at, and the slab's own art shows through. */
export const STAT_BOARD_BACKGROUND_TRANSPARENCY = 0.35;

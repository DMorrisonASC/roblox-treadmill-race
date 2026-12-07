import { Players, ReplicatedStorage, Workspace } from "@rbxts/services";
import { Controller, OnStart } from "@flamework/core";
import { REMOTES_FOLDER_NAME, STAT_BOARD_UPDATE_REMOTE_NAME } from "shared/remotes";
import { formatStatValue, placeOf, rankRows, StatBoardState, StatBoardsPayload } from "shared/session-stats";
import {
	STAT_BOARDS,
	STAT_BOARD_BACKGROUND_TRANSPARENCY,
	STAT_BOARD_CANVAS_MAX,
	STAT_BOARD_CANVAS_MIN,
	STAT_BOARD_FACES,
	STAT_BOARD_MAX_ROWS,
	STAT_BOARD_PIXELS_PER_STUD,
	STAT_BOARD_WAIT_SECONDS,
	StatBoardSpec,
} from "shared/stat-board.config";
import { getTheme, Theme } from "shared/ui/theme";
import { outlineText } from "shared/ui/text";

/**
 * **Placeholder.** How far from the camera a wall's panels are allowed to draw, in studs.
 *
 * `SurfaceGui.MaxDistance` stops drawing at a fixed distance with a hard cut, and the engine default is `1000` — which
 * `pickup-sprite-controller` already found to be a real symptom on this belt (item 202) and fixed the same way. A wall can
 * sit further from the camera than a pickup does, and a panel that vanished at the far end of the arena would read as the
 * feature being broken. `100000` rather than the documented `0` for the reason that constant's docblock gives: a large
 * finite number is what the engine honours.
 */
const STAT_BOARD_MAX_DISTANCE = 100000;

/**
 * **Placeholder.** How far the panel is pushed off the slab's surface, in studs, as `SurfaceGui.ZOffset`.
 *
 * **This is a depth-buffer fix, not a look.** A `SurfaceGui` on a `MeshPart` shares that face with the mesh's own texture,
 * and two surfaces at one depth are one surface decided per frame per pixel — the same z-fighting
 * `BallSpawnerService.attachBallModel` avoids by hiding the sphere under a mesh. A hundredth of a stud is invisible at any
 * distance a player stands at and is enough to win the comparison.
 */
const STAT_BOARD_Z_OFFSET = 0.01;

/**
 * **Placeholder.** The three column bands: a width and a prefix-sum x, as fractions of the panel's width.
 *
 * ## Three numbers that tile `1.00`, used by the header row and every data row
 *
 * `COLUMN_PLAYER_X` is `RANK_X + RANK_WIDTH` and `COLUMN_VALUE_X` is `PLAYER_X + PLAYER_WIDTH`, so the three bands
 * `0.22 + 0.54 + 0.24 = 1.00` tile the panel with no gap to fall through and no overlap to fight over. Header and data read the
 * same three pairs, which is what keeps a column heading over its column.
 *
 * **The rank band is `0.22` because the word `RANK` has to fit in it.** At `0.12` and the header's type size, the heading was
 * elided to `R…` on the real board — a live screenshot, not a theory — because `RANK` in Gotham Black needs about a fifth of the
 * panel's width at the size the rest of the header uses. The four characters are wider than the two-digit numbers under them, so
 * the band is sized by the *heading* and the numbers simply have room to spare.
 *
 * **The y half of this table is not here, and that is deliberate.** x is a proportion of the panel's width (so the three bands
 * survive a different slab); y is a running total of the row heights in *pixels* (so a row is measured in the same system as
 * the font inside it). Two systems, each in the place it belongs — the split is documented on `place`.
 *
 * **If a fourth column is ever added its width must come out of these three**, because a sum above `1` pushes the last band out
 * of the panel and a sum below it leaves a strip that nothing owns.
 */
const COLUMN_RANK_X = 0;
const COLUMN_RANK_WIDTH = 0.22;
/** **Placeholder.** The prefix sum `RANK_X + RANK_WIDTH` — a band's x is the width of everything left of it. */
const COLUMN_PLAYER_X = 0.22;
const COLUMN_PLAYER_WIDTH = 0.54;
/** **Placeholder.** The prefix sum `PLAYER_X + PLAYER_WIDTH`, i.e. `1 - VALUE_WIDTH`. */
const COLUMN_VALUE_X = 0.76;
const COLUMN_VALUE_WIDTH = 0.24;

/**
 * **Placeholder.** The panel's margin inside the face, and so its size: `1 - 2 x margin` on each axis.
 *
 * `0.03` was `0.05 / 0.06` in the first fraction build, and the difference is not cosmetic: **everything inside the panel is a
 * fraction of the panel**, so a margin spent on nothing shrinks every glyph in the table by that factor twice over (once from
 * the width, once from the height). A 3% border is still a visible edge against the slab's own art and hands 7% of the face's
 * height back to the text.
 */
const PANEL_MARGIN = 0.03;
/** **Placeholder.** The panel's size, derived so the margin is stated once and cannot disagree with itself. */
const PANEL_WIDTH = 1 - 2 * PANEL_MARGIN;
const PANEL_HEIGHT = 1 - 2 * PANEL_MARGIN;

/**
 * **Placeholder.** The table's row bands, as **fractions of the panel's height** — the whole layout, and the reason it is not
 * in pixels any more.
 *
 * ## The bug these replace: the table was measured in pixels and the canvas is not
 *
 * Items 245–247 sized every row in **canvas pixels** (`32 / 20 / 30 / 22` with a `6` gap), on the assumption that a 380-stud
 * face at `PixelsPerStud = 2` gives a `760 x 569` canvas. The Studio report that finally explained the symptom — *one word per
 * board, the table missing* — was a screenshot of the title and nothing else, and the arithmetic says why: **the canvas is far
 * shorter than 569 px**, so a table 146 px tall ran off its bottom edge and only the title (0–16 px) survived. Whether the
 * canvas is short because `Cube.011` is a smaller part than the model's `MeshSize`, or because the surface rasterises smaller
 * than `studs x PixelsPerStud` suggests, is not something this repo can answer — and **it does not need answering**: a layout
 * expressed as fractions of its own panel is correct at any canvas size, and a layout expressed in pixels is correct at exactly
 * one.
 *
 * So every band is a fraction, they sum to exactly `1` (see `ROW_DATA_BAND` for the row that absorbs the remainder), and the
 * leftover is a small margin under the last row. **The text is scaled to fit each band** (`TextScaled`), which is what makes the
 * type proportional too: the four `*_TEXT_SIZE` pixel constants are gone, because a pixel font size is the same mistake one level
 * down — it is only right for one canvas. To make the type smaller now, shrink a band; there is one place to do it and it cannot
 * disagree with the box.
 *
 * ## Why these numbers are what they are, and where the size of the type comes from
 *
 * A glyph's height is **not** a constant anywhere in this file: it is
 * `band x (1 - 2 x BAND_INSET) x PANEL_HEIGHT x TEXT_FILL`, as a fraction of the face. That is the whole chain, and it means the
 * type can only be changed by changing one of those factors.
 *
 * The first working build spent `0.13 / 0.08 / 0.08` on the title, the header and the player's line, which handed the five rows
 * `0.134` each and rendered a row's glyph at about 9% of the face — small enough to be mistaken for the table being absent.
 * Reclaiming the margins, the inset and the air took it to 13.4%, and the **live screenshot after that** reported what the
 * arithmetic could not: *the data rows were visibly larger than the header*.
 *
 * That was not a bug in the layout, it was a design mistake in it — the header had a band of `0.09` and the rows `0.138`, so the
 * column keys were a third smaller than the values under them. **A header is row one of a table, so it now shares the row band**
 * and there is no second number that can disagree with the first. `ROW_DATA_BAND` divides what the title, the player's line and
 * the bottom air leave by `STAT_BOARD_MAX_ROWS + 1` — the `+ 1` is the header — which is also why the type is uniform by
 * construction rather than by two constants that happen to match.
 */
const ROW_TITLE_BAND = 0.17;
const ROW_SELF_BAND = 0.04;

/** **Placeholder.** Air left under the last row, as a fraction of the panel. Small: it is a margin, not a row. */
const TABLE_BOTTOM_AIR = 0.005;

/**
 * **The band every table row gets, header included** — computed rather than chosen, because two things about it are owned by
 * other files or other decisions.
 *
 * - **The row count.** `STAT_BOARD_MAX_ROWS` is `5`. Splitting whatever the fixed bands leave between `5 + 1` rows means the table
 *   fits **at any count**: `(1 - 0.17 - 0.04 - 0.005) / 6 = 0.131` here, `0.072` at ten rows, and the arithmetic cannot be
 *   forgotten when the count changes.
 * - **The header.** `+ 1` is the header row, which is why `ROW_DATA_BAND` is used for the header's `place` calls as well. One
 *   number, one size, and a heading can never come out smaller than the column it names.
 *
 * At module scope, computed once: every input is a constant, so this is a constant too.
 */
const ROW_DATA_BAND = (1 - ROW_TITLE_BAND - ROW_SELF_BAND - TABLE_BOTTOM_AIR) / (STAT_BOARD_MAX_ROWS + 1);

/**
 * **Placeholder.** How much of a band is left as air above and below its text, as a fraction of the band.
 *
 * `0.05` on each side, so a label fills the middle 90% of its band. Some inset is needed or `TextScaled` would draw each row's
 * glyphs exactly as tall as its band and five rows would touch, which reads as one block of text rather than five entries.
 * It was `0.1` — a fifth of every band spent on nothing — and halving it is worth a visible share of the type size on its own:
 * a glyph is `(1 - 2 x BAND_INSET)` of its band, so `0.1` cost 20% and `0.05` costs 10%.
 *
 * This is the only leading constant in the file, and it is proportional for the same reason the bands are.
 */
const BAND_INSET = 0.05;

/**
 * **Placeholder.** How much of the panel a data row's stripe lets the background through, as `BackgroundTransparency`.
 *
 * ## Why the table draws its own rows, and what it fixes
 *
 * A wall with no rounds played yet has an **empty** table: five `TextLabel`s whose `Text` is `""`, a header, and a title. Nothing
 * about that picture says "table" — there are no edges, because every label is transparent by design. Read back from a
 * screenshot it is indistinguishable from a panel that failed to lay out at all, which is exactly how this build was read.
 *
 * So each data row gets a full-width stripe behind its labels, alternating: `0.88` on the first, third and fifth. It is a tint
 * rather than a colour (a stripe you notice as a *band*, not as a shape), and it costs one `Frame` per row with no children of
 * its own. **The stripes are painted before the labels** so they sit behind them by sibling order, and they are the only thing
 * on this panel that gives the table an outline at zero data.
 */
const ROW_STRIPE_TRANSPARENCY = 0.88;

/** **Placeholder.** The header's stripe, a little stronger, so the row of keys reads as a header rather than as row zero. */
const HEADER_STRIPE_TRANSPARENCY = 0.8;

/**
 * **Placeholder.** How much of its band a glyph's em box may occupy, as `TextSize = band box x TEXT_FILL` in canvas pixels.
 *
 * ## Why the type is a computed pixel size rather than `TextScaled`, and what "scale by the part" means concretely
 *
 * `TextScaled` fits the text to the box, but it fits the font's **line box**, so a glyph's caps come out around `0.6 x` the box
 * and the rest is ascender and descender space a line of capitals never uses. Three builds read that as "the type is too small"
 * with no number to point at, because `TextScaled` has no size to report.
 *
 * So the size is computed: `TextSize` in **canvas pixels** is the band's box height multiplied by this factor, and because the
 * canvas is itself `part.Size x PixelsPerStud` (`canvasFor`), **the type grows with the basepart and with the density, by the
 * same arithmetic the canvas does** — which is the behaviour that was asked for.
 *
 * ## Why `0.8`, and why it went down from `1.15`
 *
 * `1.15` deliberately let the em box overrun its band to buy cap height, and the live screenshot after that said the type was
 * **too large** — the data rows towered over the header and the whole table wanted to come down by about a third. `0.8` is that
 * third: an em box inside its band with `20%` of air, so nothing can overflow, and the caps come out at roughly `0.56` of the
 * box. **This is the one number to touch to size the wall's type**: raise it toward `1.15` for a bigger wall, and past about
 * `1.4` a glyph's line box leaves its band, which is the overlap this whole sequence has been about.
 */
const TEXT_FILL = 0.8;

/**
 * **Three stat walls, drawn on both large faces of three hand-placed slabs.**
 *
 * ## What this is, and what it deliberately is not
 *
 * Each board is a part whose **name** is in `STAT_BOARDS` (`StatBoardWins`, `StatBoardEliminations`, `StatBoardCoins`). This
 * controller finds that part, hangs a `SurfaceGui` on its two large faces, and writes a ranked list of the session's players
 * into it. It draws **no buttons, connects no input, and owns no state beyond the last payload** — these are read-only walls,
 * and the moment one of them responds to a click it becomes a screen that needs a camera pointed at it.
 *
 * **No `ScreenGui` layer was added and none is involved.** `layers.ts` is about `PlayerGui` and `DisplayOrder`; a
 * `SurfaceGui` lives in the world, is drawn by the renderer onto a face, and has no display order at all. Adding a layer for
 * it would invent a concept the file does not model.
 *
 * ## Why it finds slabs by name and tolerates none, one, or three of them
 *
 * **The composed place has none.** `build/game.rbxlx` is Rojo's output from `default.project.json`, whose `Workspace` node
 * describes the service and none of its contents — the belts, the spawners and these slabs are hand-placed and exist only in
 * the Studio file. So a session run inside the composed place must start, log once and draw nothing; an error there would
 * make the build un-runnable in order to prove a feature nobody asked it to have.
 *
 * Late arrival is the other half: a Studio play session streams `Workspace` in, and a slab can replicate after this
 * controller's first scan. `DescendantAdded` closes that gap, and the scan is idempotent — a part already carrying a panel is
 * skipped rather than given a second one.
 *
 * ## Why the numbers can lag, and why that is stated rather than hidden
 *
 * The payload is rebuilt on the server every `STAT_BOARD_REFRESH_SECONDS` and broadcast to everyone. A win therefore appears
 * on the wall within one interval of the round ending, not on the frame it happens — the alternative is a per-event message
 * per stat, which is three more remotes to keep in step for a number nobody watches arrive. The panel is a *wall*, read at a
 * glance from across an arena; fifteen seconds of latency is invisible in that use and the whole engine cost is one small
 * broadcast.
 *
 * ## The player's own row, and why their value is printed twice only when it is not already above
 *
 * The wall shows the top `STAT_BOARD_MAX_ROWS`, and the local player may not be among them. The line under the list is
 * therefore **their own place** — computed against the uncapped list, so a player in sixth is told "6th" rather than nothing.
 * When they *are* on the list the line is suppressed, because a value printed twice on one wall reads as two values.
 */
@Controller()
export class StatBoardController implements OnStart {
	private readonly theme: Theme = getTheme();

	/** Every slab this client has drawn on, with the board it carries. The part is the key; see `consider`. */
	private readonly panels = new Map<BasePart, StatBoardSpec>();

	/**
	 * Which part each stat was drawn on, so a duplicated name is caught once.
	 *
	 * Keyed by `stat` rather than by name: two parts sharing a name are the mistake, and one stat having two parts is the fact
	 * that matters. A second match is warned about and skipped; the first keeps the board.
	 */
	private readonly claimed = new Map<string, BasePart>();

	/** The last payload, so a slab built after the last broadcast draws immediately instead of waiting for the next one. */
	private latest?: StatBoardsPayload;

	public onStart(): void {
		this.scan();

		// **Late arrivals.** Streaming, a Studio session that adds the scene after the scripts start, and a designer who pastes
		// a slab in while the game runs are all the same event.
		Workspace.DescendantAdded.Connect((instance) => {
			if (this.consider(instance)) {
				this.render(instance as BasePart);
			}
		});

		const folder = ReplicatedStorage.WaitForChild(REMOTES_FOLDER_NAME, STAT_BOARD_WAIT_SECONDS);
		if (folder === undefined || !folder.IsA("Folder")) {
			warn(
				`[StatBoard] no ${REMOTES_FOLDER_NAME} folder after ${STAT_BOARD_WAIT_SECONDS}s - the walls stay blank.`,
			);
			return;
		}

		const remote = folder.WaitForChild(STAT_BOARD_UPDATE_REMOTE_NAME, STAT_BOARD_WAIT_SECONDS);
		if (remote === undefined || !remote.IsA("RemoteEvent")) {
			warn(
				`[StatBoard] no ${STAT_BOARD_UPDATE_REMOTE_NAME} after ${STAT_BOARD_WAIT_SECONDS}s - the walls stay blank.`,
			);
			return;
		}

		remote.OnClientEvent.Connect((payload: unknown) => {
			if (!typeIs(payload, "table")) {
				return;
			}

			this.latest = payload as StatBoardsPayload;
			this.renderAll();
		});

		print(
			`[StatBoard] mounted slabs=${this.panels.size()} faces=${STAT_BOARD_FACES.size()} pps=${STAT_BOARD_PIXELS_PER_STUD} rows=${STAT_BOARD_MAX_ROWS}`,
		);
	}

	/**
	 * Finds every board in `Workspace` and builds what it can.
	 *
	 * **One log line, whatever it finds**, because "the walls are blank" and "this place has no walls" look identical from the
	 * arena and the difference is the whole diagnostic.
	 */
	private scan(): void {
		let found = 0;

		for (const instance of Workspace.GetDescendants()) {
			if (this.consider(instance)) {
				found++;
			}
		}

		if (found === 0) {
			print(
				`[StatBoard] no BasePart named ${STAT_BOARDS.map((spec) => `"${spec.partName}"`).join(", ")} anywhere in Workspace - nothing to draw (this is the composed-place case, not an error).`,
			);
		}

		this.renderAll();
	}

	/**
	 * Builds the panel for one instance if its **name** is one of the three the config asks for, and answers whether it did.
	 *
	 * ## What changed, and why it ends a five-round search
	 *
	 * The old lookup matched the part's name against one global constant (`Cube.011`) and then matched the **model ancestor's**
	 * name against the config. Two consequences, both invisible in a Studio session:
	 *
	 * - **The model's name was the key, so the part was arbitrary.** A model holding several `Cube.011`s did not get one board —
	 *   `scan` calls this for every descendant, so **every** matching part got its own panel, each on a part of unknown size. That
	 *   is why a board could show one word and nothing else: the panel was being drawn on something a few studs across, and the
	 *   band arithmetic was correct for a canvas that was never the size the code assumed.
	 * - **A wrong model name drew nothing at all**, silently, which is indistinguishable from the composed-place case.
	 *
	 * Now the name *is* the contract: one name per board, no ancestor walk, no model to get wrong. The mount log says which part
	 * it drew on and how big the canvas is, so the next run is conclusive either way.
	 *
	 * ## A name that matches more than one part is logged and drawn once
	 *
	 * Copying a part in Studio keeps its name, so a duplicate is the likeliest authoring mistake. Drawing on the first and
	 * **warning with both full names** is chosen over refusing: refusing leaves a wall blank for a mistake that is cosmetically
	 * harmless (two panels showing one stat), and a blank wall is the failure this whole sequence of rounds has been about. The
	 * warning names the duplicate so the designer can fix it; the board still works in the meantime.
	 */
	private consider(instance: Instance): boolean {
		if (!instance.IsA("BasePart")) {
			return false;
		}

		if (this.panels.has(instance)) {
			return false;
		}

		const spec = this.specFor(instance.Name);
		if (spec === undefined) {
			return false;
		}

		const claimed = this.claimed.get(spec.stat);
		if (claimed !== undefined && claimed !== instance) {
			warn(
				`[StatBoard] ${spec.stat}: a second part is named "${spec.partName}" - "${instance.GetFullName()}" is ignored and "${claimed.GetFullName()}" keeps the board. Rename one of them, because which of the two draws is decided by scan order.`,
			);
			return false;
		}

		this.build(instance, spec);
		this.panels.set(instance, spec);
		this.claimed.set(spec.stat, instance);

		return true;
	}

	/** The config row whose `partName` matches, or `undefined` for a part that is not a board. */
	private specFor(partName: string): StatBoardSpec | undefined {
		for (const spec of STAT_BOARDS) {
			if (spec.partName === partName) {
				return spec;
			}
		}

		return undefined;
	}

	/**
	 * **The canvas for *this* part, read from *this* part** — the scaling the board is drawn at, per slab rather than per place.
	 *
	 * ## Why it is derived and not a constant, and what that replaces
	 *
	 * A board's canvas is what every glyph is eventually rasterised into, so it decides how the wall looks at distance — and the
	 * previous answer was to let `PixelsPerStud` decide, which means the engine's cap decided. On a `380 x 284.739` face at
	 * `8` that asks for `3040 x 2278` pixels, far past the raster a surface is given; the extra pixels cost nothing but the
	 * downscale makes the text softer than its size implies.
	 *
	 * So the canvas is computed from the matched part's own two large extents — `Size.Z` across and `Size.Y` up, for a face
	 * whose normal is local X — **through a single density for both axes**. One density is the whole point:
	 *
	 * - **One density, so the aspect ratio survives.** Clamping each axis separately would turn `3040 x 2278` into
	 *   `2048 x 2048` and stretch the canvas onto a non-square face, i.e. squash every glyph horizontally. The clamp therefore
	 *   bounds the **longest axis** and the shorter one follows, so the canvas is always the face's shape.
	 * - **The clamp bounds the raster**, `[STAT_BOARD_CANVAS_MIN, STAT_BOARD_CANVAS_MAX]` on that longest axis: a slab bigger
	 *   than the engine's raster gets the largest honest canvas instead of a downscaled one, and a slab a few studs across gets a
	 *   legible one instead of a forty-pixel canvas whose text is four pixels tall.
	 *
	 * **A bigger slab gets a bigger canvas, a small one gets a legible one, and neither can distort the glyphs.** That is the
	 * whole of "dynamic scaling": one function of one part, called once per board, instead of a constant chosen for the one slab
	 * that happened to be measured.
	 *
	 * **The layout is untouched by this.** The panel and its bands are fractions of the canvas, so a different canvas changes
	 * crispness and nothing else — no row can move relative to another because this number changed.
	 */
	private canvasFor(part: BasePart): Vector2 {
		const across = part.Size.Z;
		const up = part.Size.Y;
		// A degenerate part (a zero-extent mesh) would divide by zero; one stud is the floor that keeps the ratio finite.
		const longest = math.max(across, up, 1);

		const density = math.clamp(
			STAT_BOARD_PIXELS_PER_STUD,
			STAT_BOARD_CANVAS_MIN / longest,
			STAT_BOARD_CANVAS_MAX / longest,
		);

		return new Vector2(math.round(across * density), math.round(up * density));
	}

	/**
	 * The geometry: one `SurfaceGui` per large face, and inside each a title, a header, `STAT_BOARD_MAX_ROWS` rows and the
	 * player's own line.
	 *
	 * **Nothing is rebuilt on a payload.** The labels are created once and their `Text` is overwritten, so a wall that
	 * refreshes every fifteen seconds allocates nothing — which matters because a rebuild would also reset the gui's
	 * rasterisation, and a wall that flickers every refresh reads as a broken wall.
	 */
	private build(part: BasePart, spec: StatBoardSpec): void {
		const canvas = this.canvasFor(part);

		for (const face of STAT_BOARD_FACES) {
			const surface = new Instance("SurfaceGui");
			surface.Name = `StatBoard_${spec.stat}_${face.Name}`;
			surface.Face = face;
			// **`FixedSize` with a canvas derived from this part**, so the density is this repo's number rather than whatever the
			// engine caps `PixelsPerStud` at. `PixelsPerStud` is still written: `FixedSize` ignores it, and setting it means a
			// designer flipping `SizingMode` back in Studio gets a sane density instead of the default `50`.
			surface.SizingMode = Enum.SurfaceGuiSizingMode.FixedSize;
			surface.CanvasSize = canvas;
			surface.PixelsPerStud = STAT_BOARD_PIXELS_PER_STUD;
			// Unlit: the arena is dark, and a wall shaded by its own slab would lose contrast exactly where the lamps are
			// furthest away. The pickup ring made the same call.
			surface.LightInfluence = 0;
			// **Not `AlwaysOnTop`.** The panel is printed on the slab, so it must be occluded by anything in front of it — a
			// wall readable through the arena's geometry would be a HUD pretending to be scenery.
			surface.AlwaysOnTop = false;
			surface.MaxDistance = STAT_BOARD_MAX_DISTANCE;
			surface.ZOffset = STAT_BOARD_Z_OFFSET;
			surface.Parent = part;

			const panel = new Instance("Frame");
			panel.Name = "Panel";
			// A margin all round the face, so nothing is flush against the slab's edge — `PANEL_MARGIN`, which every glyph in the
			// table is multiplied by, so it is a constant rather than a literal here.
			panel.Position = UDim2.fromScale(PANEL_MARGIN, PANEL_MARGIN);
			panel.Size = UDim2.fromScale(PANEL_WIDTH, PANEL_HEIGHT);
			panel.BackgroundColor3 = this.theme.colors.shadow;
			panel.BackgroundTransparency = STAT_BOARD_BACKGROUND_TRANSPARENCY;
			panel.BorderSizePixel = 0;
			panel.Parent = surface;

			// **Every y is a running total of the band fractions**, so no label can overlap the one above it and the table always
			// fits its own panel: the bands sum to `1` by construction, because `ROW_DATA_BAND` is whatever the fixed bands leave
			// divided by the row count.
			let y = 0;

			// **The type, derived from this face's canvas** — one number per band, computed once. `canvas.Y` is this part's own pixel
			// height (`Size.Y x density`), so this is the point where the basepart's size and the scale variable reach the glyphs.
			// **There is no separate header size**: the header is row one of the table, so it is the same band and the same size, and
			// a heading can never come out smaller than the column under it.
			const titleSize = this.fontSizeFor(ROW_TITLE_BAND, canvas.Y);
			const tableSize = this.fontSizeFor(ROW_DATA_BAND, canvas.Y);
			const selfSize = this.fontSizeFor(ROW_SELF_BAND, canvas.Y);

			// **The title is the first band of the table.** It is the tallest band, so its derived size is the largest, which is all
			// "the title is bigger than a row" means: hierarchy comes from the band and never from a hand-picked number.
			const title = this.label(panel, "Title", spec.title, Enum.TextXAlignment.Center, titleSize);
			this.place(title, 0, y, 1, ROW_TITLE_BAND);
			title.TextColor3 = this.theme.colors.textPrimary;
			y += ROW_TITLE_BAND;

			// **The header is a band like any other**, in the same three column bands as the data below it, so a heading cannot
			// drift off the column it names. The value header is `spec.title` — the field `StatBoardSpec` already carries, so no
			// new field and no `stat -> "KO"` table in this file. The stripe goes down first so it sits behind the three labels.
			this.stripe(panel, "StripeHeader", y, ROW_DATA_BAND, HEADER_STRIPE_TRANSPARENCY);

			const rankHeader = this.header(panel, "HeaderRank", "RANK", Enum.TextXAlignment.Left, tableSize);
			this.place(rankHeader, COLUMN_RANK_X, y, COLUMN_RANK_WIDTH, ROW_DATA_BAND);

			const playerHeader = this.header(panel, "HeaderPlayer", "PLAYER", Enum.TextXAlignment.Left, tableSize);
			this.place(playerHeader, COLUMN_PLAYER_X, y, COLUMN_PLAYER_WIDTH, ROW_DATA_BAND);

			const valueHeader = this.header(panel, "HeaderValue", spec.title, Enum.TextXAlignment.Right, tableSize);
			this.place(valueHeader, COLUMN_VALUE_X, y, COLUMN_VALUE_WIDTH, ROW_DATA_BAND);

			y += ROW_DATA_BAND;

			for (let index = 0; index < STAT_BOARD_MAX_ROWS; index++) {
				// **Every other row is striped, so the table has a shape before it has data.** Painted before the labels so it sits
				// behind them by sibling order.
				if (index % 2 === 0) {
					this.stripe(panel, `Stripe${index + 1}`, y, ROW_DATA_BAND, ROW_STRIPE_TRANSPARENCY);
				}

				const rank = this.label(panel, `Rank${index + 1}`, "", Enum.TextXAlignment.Left, tableSize);
				this.place(rank, COLUMN_RANK_X, y, COLUMN_RANK_WIDTH, ROW_DATA_BAND);
				rank.TextColor3 = this.theme.colors.textSecondary;

				const name = this.label(panel, `Name${index + 1}`, "", Enum.TextXAlignment.Left, tableSize);
				this.place(name, COLUMN_PLAYER_X, y, COLUMN_PLAYER_WIDTH, ROW_DATA_BAND);

				// **Right-aligned in its own column**, so the numbers form a right edge under the right-aligned value header — the
				// one thing that makes three numbers of different lengths read as a column.
				const value = this.label(panel, `Value${index + 1}`, "", Enum.TextXAlignment.Right, tableSize);
				this.place(value, COLUMN_VALUE_X, y, COLUMN_VALUE_WIDTH, ROW_DATA_BAND);

				y += ROW_DATA_BAND;
			}

			// **The player's own line comes after the last row**, from the same running total, so it cannot land on top of the last
			// row the way it would have in the old fixed `0.78` band.
			const ownLine = this.label(panel, "Self", "", Enum.TextXAlignment.Left, selfSize);
			this.place(ownLine, 0, y, 1, ROW_SELF_BAND);
			ownLine.TextColor3 = this.theme.colors.accent;

			this.reportMount(part, surface, spec, canvas, tableSize);
		}
	}

	/**
	 * **The diagnostic five rounds went without: which part, how big it is, and how big the canvas really is.**
	 *
	 * Every layout failure in this sequence was actually a failure to know *what was being drawn on*. A board that showed one
	 * word was a band arithmetic that was correct for a canvas the code had guessed at and the engine had not produced. The fix
	 * for the guessing is not another guess: it is to say, on the first frame, the three facts that settle it.
	 *
	 * - **`part=`** the matched part's full name, which is also the answer to "did it find the part I renamed". The config key is
	 *   a name, so this line and the Explorer are directly comparable.
	 * - **`size=`** the part's `BasePart.Size`, in studs. A part three studs across cannot show a five-row table, and this is the
	 *   number that says so before anybody tunes a band again.
	 * - **`canvas=`** the `CanvasSize` this board actually set, derived from that `Size` and clamped into the config's bounds.
	 *   **`densityAsked=`** sits beside it so a clamp is visible: when the two differ, the slab is bigger than the raster the
	 *   engine will give it, and the difference is exactly how much the text is being downscaled.
	 * - **`rowGlyph=`** the height of a data row's glyphs **in studs**, which is the only figure that answers "is this readable".
	 *   It is deliberately not a pixel count: pixels are what the canvas happens to be, studs are what the player walks past.
	 * - **`canvas=` is logged a second time, measured**, because a gui has no size on the frame it is parented. It is
	 *   `NotReplicated` and `Unsafe` per the typings, which is fine: this is a client reading its own gui.
	 *
	 * **The measured line is the one that closes the question**, because the two disagreeing is itself the diagnosis: a measured
	 * size far from the one this file set means the surface is not being given the canvas asked for, which is a fact no amount of
	 * band arithmetic could have revealed — and it is the fact five rounds of layout work were missing.
	 */
	private reportMount(
		part: BasePart,
		surface: SurfaceGui,
		spec: StatBoardSpec,
		canvas: Vector2,
		tableSize: number,
	): void {
		const asked = new Vector2(part.Size.Z * STAT_BOARD_PIXELS_PER_STUD, part.Size.Y * STAT_BOARD_PIXELS_PER_STUD);

		// **The one number that decides whether the table can be read at all: how tall a row's glyphs are in studs.** It is the
		// whole chain in one line — the pixel `TextSize` this build wrote, divided by the pixels per stud the canvas actually got —
		// so a board reported as "too small to read" says *how* small instead of inviting another guess. A ball is `BALL_SIZE = 20`
		// studs; a row whose glyphs are a small fraction of that is not a wall, it is a texture.
		const studsPerPixel = part.Size.Y / canvas.Y;
		const rowGlyph = tableSize * studsPerPixel;

		print(
			`[StatBoard] mounted ${spec.stat} part="${part.GetFullName()}" size=${formatVector(part.Size)} face=${surface.Face.Name} canvas=${formatCanvas(canvas)} densityAsked=${formatCanvas(asked)} pps=${STAT_BOARD_PIXELS_PER_STUD} rows=${STAT_BOARD_MAX_ROWS} rowBand=${tostring(math.round(ROW_DATA_BAND * 1000) / 1000)} rowTextPx=${tableSize} rowGlyph=${tostring(math.round(rowGlyph * 10) / 10)}studs`,
		);

		// **One frame later, because a `SurfaceGui` has no measured size on the frame it is parented.** Deferred rather than
		// `task.wait()`, so it lands before the first payload rather than after it.
		task.defer(() => {
			if (surface.Parent === undefined) {
				return;
			}

			print(`[StatBoard] measured ${spec.stat} canvas=${formatCanvas(surface.AbsoluteSize)}`);
		});
	}
	/**
	 * **Scale-only placement, which is the fix for the table that did not draw.**
	 *
	 * ## Every number here is a fraction of the panel
	 *
	 * The three builds before this one sized rows in **canvas pixels**: 146 px of table, on the assumption that a 380-stud face
	 * at `PixelsPerStud = 2` rasterises to a 569-pixel-tall canvas. The screenshot that finally explained the symptom showed the
	 * board's title and nothing else, which is a table that ran off the bottom edge of a canvas **much shorter than that
	 * assumption** — only the title's band was on screen. Whether the canvas is short because `Cube.011` is a smaller part than
	 * the model's reported `MeshSize`, or because the surface rasterises smaller than `studs x PixelsPerStud` suggests, is not
	 * answerable from this repo. **It does not need answering**: a layout in fractions of its own panel is right at any canvas
	 * size, and a layout in pixels is right at exactly one.
	 *
	 * So all four numbers are scale, the inset is taken out of the band here rather than at each call site, and the font is
	 * `TextScaled` — the same fix one level down, because a pixel `TextSize` is only correct for the canvas it was chosen on.
	 */
	private place(label: TextLabel, x: number, y: number, width: number, height: number): void {
		label.Position = UDim2.fromScale(x, y + height * BAND_INSET);
		label.Size = UDim2.fromScale(width, height * (1 - 2 * BAND_INSET));
	}

	/**
	 * **A band-wide tint behind one row, so the table is visible before it has data.**
	 *
	 * The labels are transparent (`BackgroundTransparency = 1`) and empty until the first payload, so an idle wall was five
	 * invisible rows under a small header — indistinguishable from a panel that had failed to lay out. A stripe is the cheapest
	 * thing that fixes that: no children, no layout, one `Frame` per row, sized in the same fractions as the band it backs.
	 *
	 * **Full width and full band height, unlike the labels**, which are inset and column-bounded. It is the row that is being
	 * drawn, not the text, so it is the band that is filled — the two different sizes are the point.
	 */
	private stripe(panel: Frame, name: string, y: number, height: number, transparency: number): void {
		const stripe = new Instance("Frame");
		stripe.Name = name;
		stripe.Position = UDim2.fromScale(0, y);
		stripe.Size = UDim2.fromScale(1, height);
		stripe.BackgroundColor3 = this.theme.colors.textPrimary;
		stripe.BackgroundTransparency = transparency;
		stripe.BorderSizePixel = 0;
		stripe.Parent = panel;
	}

	/**
	 * **A band's glyph size, in canvas pixels, derived from the canvas and nothing else.**
	 *
	 * The chain is short enough to state in one line: the band is a fraction of the panel, the panel is a fraction of the canvas,
	 * and the canvas is `part.Size x density` — so `band x (1 - 2 x inset) x PANEL_HEIGHT x canvasHeight x TEXT_FILL` is a size
	 * that grows with the basepart and with `PixelsPerStud` by exactly the same arithmetic the canvas itself does. **That is the
	 * whole of "scale the text by the part and the scale variable"**: there is no other input, and no constant chosen for one slab.
	 *
	 * A floor of `1` keeps a degenerate part (or a `MIN`-clamped canvas on a tiny one) from producing a `TextSize` of `0`, which
	 * the engine would read as "invisible" rather than "tiny".
	 */
	private fontSizeFor(band: number, canvasHeight: number): number {
		return math.max(1, math.round(band * (1 - 2 * BAND_INSET) * PANEL_HEIGHT * canvasHeight * TEXT_FILL));
	}

	/**
	 * A label filling its parent, **sized in canvas pixels derived from the band and the part.**
	 *
	 * ## Why the size is a number again, after three rounds of removing it
	 *
	 * The pixel constants were removed because they were *constants* — `40 / 20 / 28 / 22`, then `20 / 10 / 14 / 11` — chosen for
	 * a canvas whose real size nobody had measured, while the boxes around them were fractions of that same unknown. The mistake
	 * was not that they were pixels; it was that they were **not derived from anything**.
	 *
	 * `TextScaled` replaced them and removed the guess, and it fits the text faithfully — but it fits it to the font's *line box*,
	 * so a glyph's caps come out around `0.6` of the band and the remaining `40%` is ascender and descender space that a line of
	 * capitals never uses. Three builds read that as "the text is too small" with no number to point at, because `TextScaled` has
	 * no size to report.
	 *
	 * So the size is written explicitly again, **computed from the band and the canvas** — `TEXT_FILL x` the band's box, in the
	 * same pixels the canvas is measured in — which is a function of the basepart's size and the density and nothing else. It is
	 * the pixel constant that was always wanted: not a number picked for one slab, but one derived from whichever slab this runs
	 * on.
	 *
	 * ## What replaces `TextScaled`'s guarantee
	 *
	 * `TextScaled` could not overflow, because it shrank. An explicit size can, so `TextTruncate = AtEnd` is back: a display name
	 * too long for its column is elided with an ellipsis rather than drawn past the cell. `TextWrapped = false` stays, so it never
	 * becomes a second line — a wrapped name would push its glyphs out of its band, which is the overlap this whole sequence is
	 * about.
	 */
	private label(
		parent: Frame,
		name: string,
		text: string,
		alignment: Enum.TextXAlignment,
		textSize: number,
	): TextLabel {
		const label = new Instance("TextLabel");
		label.Name = name;
		// **Fills its parent** — a cell for a data row, a band for the title and the player's own line. Both are placed by `place`,
		// so this is the one `Size` in the file and it is overwritten immediately.
		label.Size = UDim2.fromScale(1, 1);
		label.BackgroundTransparency = 1;
		label.BorderSizePixel = 0;
		label.Font = Enum.Font.GothamBlack;
		label.TextSize = textSize;
		label.TextScaled = false;
		label.TextTruncate = Enum.TextTruncate.AtEnd;
		label.Text = text;
		label.TextXAlignment = alignment;
		label.TextYAlignment = Enum.TextYAlignment.Center;
		label.TextColor3 = this.theme.colors.textPrimary;
		label.TextWrapped = false;
		label.Parent = parent;

		outlineText(label);

		return label;
	}
	/**
	 * A column header: the label helper plus the two things every header shares.
	 *
	 * **The secondary colour and the caller's alignment**, because a header is a key rather than a value and because the value
	 * column's numbers are right-aligned — a right-aligned header over right-aligned numbers is what makes the three of them
	 * read as one column instead of a word floating above a ragged edge. Only the alignment varies, so only the alignment is a
	 * parameter.
	 */
	private header(
		parent: Frame,
		name: string,
		text: string,
		alignment: Enum.TextXAlignment,
		textSize: number,
	): TextLabel {
		const label = this.label(parent, name, text, alignment, textSize);
		label.TextColor3 = this.theme.colors.textSecondary;

		return label;
	}

	/** Writes the last payload into every built wall. Safe to call before any payload has arrived. */
	private renderAll(): void {
		for (const [part] of this.panels) {
			this.render(part);
		}
	}

	private render(part: BasePart): void {
		const spec = this.panels.get(part);
		if (spec === undefined) {
			return;
		}

		const board = this.boardFor(spec);
		const me = Players.LocalPlayer.UserId;

		for (const descendant of part.GetDescendants()) {
			// **Both faces are written from the same data, by name.** A per-face view object would be a second thing to keep in
			// step for a write that happens once every fifteen seconds; the label names are the contract, and `build` is the one
			// place that creates them.
			if (descendant.IsA("SurfaceGui")) {
				this.writeFace(descendant, spec, board, me);
			}
		}
	}

	/**
	 * One face's labels, written from one board state.
	 *
	 * ## The paths are flat again, and that is a fix rather than a tidy-up
	 *
	 * Item 246 put every label inside a row `Frame` and then inside a cell `Frame`, so every lookup became a recursive
	 * `FindFirstChild(name, true)`. With the row/cell frames gone the labels are **direct children of `Panel`** again — the
	 * structure that demonstrably drew text — so each lookup is the plain one-child search it was before. Flat names, flat search,
	 * one fewer way for a write to miss its label.
	 */
	private writeFace(surface: SurfaceGui, spec: StatBoardSpec, board: StatBoardState | undefined, me: number): void {
		const panel = surface.FindFirstChild("Panel");
		if (panel === undefined) {
			return;
		}

		const title = panel.FindFirstChild("Title");
		if (title !== undefined && title.IsA("TextLabel")) {
			// The title is known before any payload, so it draws even on the first frame: a blank slab reads as broken, a titled
			// slab with empty rows reads as loading.
			title.Text = spec.title;
		}

		// **The display is capped here, not on the wire.** The payload carries every live player, so `selfLine` below can answer a
		// real place for a player who is not in the visible rows; this is the only place `STAT_BOARD_MAX_ROWS` applies.
		const visible = board === undefined ? [] : rankRows(board.rows, STAT_BOARD_MAX_ROWS);

		for (let index = 0; index < STAT_BOARD_MAX_ROWS; index++) {
			const row = visible[index];
			const rank = panel.FindFirstChild(`Rank${index + 1}`);
			const name = panel.FindFirstChild(`Name${index + 1}`);
			const value = panel.FindFirstChild(`Value${index + 1}`);

			if (
				rank === undefined ||
				!rank.IsA("TextLabel") ||
				name === undefined ||
				!name.IsA("TextLabel") ||
				value === undefined ||
				!value.IsA("TextLabel")
			) {
				continue;
			}

			if (row === undefined) {
				// **Every slot is written on every refresh**, including the empty ones. A branch that left a name in place would
				// carry a player from the previous payload into a rank they no longer hold.
				rank.Text = "";
				name.Text = "";
				value.Text = "";
				rank.TextColor3 = this.theme.colors.textSecondary;
				name.TextColor3 = this.theme.colors.textPrimary;
				continue;
			}

			rank.Text = `${index + 1}`;
			name.Text = row.name;
			// **Unchanged, and deliberately so**: `valueText` is the only place a value is spelled, so the coins `-1 -> "-"` rule is
			// a property of this one call and nothing in the layout refactor can reach it.
			value.Text = this.valueText(spec, row.value);

			const isMe = row.userId === me;
			rank.TextColor3 = isMe ? this.theme.colors.accent : this.theme.colors.textSecondary;
			name.TextColor3 = isMe ? this.theme.colors.accent : this.theme.colors.textPrimary;
		}

		// **The suppression rule is unchanged in meaning**: `selfLine` answers `""` when the local player is already in the visible
		// rows, and an empty label renders nothing. The label is hidden as well so an empty string cannot be drawn as a stray
		// outline, but the *rule* is still `selfLine`'s — one function, one answer.
		const ownLine = panel.FindFirstChild("Self");
		if (ownLine !== undefined && ownLine.IsA("TextLabel")) {
			const text = board === undefined ? "" : this.selfLine(board, me);
			ownLine.Text = text;
			ownLine.Visible = text !== "";
		}
	}

	/** The player's own place when they are off the visible rows, and nothing when they are already above. */
	private selfLine(board: StatBoardState, me: number): string {
		for (const row of rankRows(board.rows, STAT_BOARD_MAX_ROWS)) {
			if (row.userId === me) {
				// On the list: the value is already above, and printing it twice reads as two different values.
				return "";
			}
		}

		// **Measured against the whole payload**, not the visible rows — that is why the server sends all of them. A player in
		// eighth is told "8 of 8", which is the fact the wall exists to report.
		const place = placeOf(board.rows, me);
		if (place === 0) {
			// Not in the payload at all: a client that joined between two broadcasts. A real state, and not a rank.
			return "YOU: NOT RANKED YET";
		}

		return `YOU: ${place} OF ${board.rows.size()}`;
	}

	/** A value as the wall spells it — a dash for "no readable balance", which is `StatBoardService`'s `-1`. */
	private valueText(spec: StatBoardSpec, value: number): string {
		if (spec.stat === "coins" && value < 0) {
			return "-";
		}

		return formatStatValue(value);
	}

	/** The board state for one wall, or `undefined` before the first payload. */
	private boardFor(spec: StatBoardSpec): StatBoardState | undefined {
		const payload = this.latest;
		if (payload === undefined) {
			return undefined;
		}

		for (const board of payload) {
			if (board.stat === spec.stat) {
				return board;
			}
		}

		return undefined;
	}
}

/** A 2-D canvas as `w x h`, at two decimal places — the mount diagnostic's unit. */
function formatCanvas(value: Vector2): string {
	return `${tostring(math.round(value.X * 100) / 100)}x${tostring(math.round(value.Y * 100) / 100)}`;
}

/** A `Vector3` as `x,y,z`, at two decimal places — a part's `Size` in the mount diagnostic. */
function formatVector(value: Vector3): string {
	return `${tostring(math.round(value.X * 100) / 100)},${tostring(math.round(value.Y * 100) / 100)},${tostring(math.round(value.Z * 100) / 100)}`;
}

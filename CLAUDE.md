# CLAUDE.md — SAR Tracker

`AGENTS.md` is a symlink to this file; there is one instruction file.

## Life-safety application

Mountain Rescue teams use this app during real search and rescue operations.
Wrong coordinates, broken tracking or lost data can endanger lives. Correctness
beats speed, and a safety-critical failure must be loud and visible, never
silent. When a rule below conflicts with getting something shipped, the rule wins
unless Donal explicitly decides otherwise.

## Start here

Read, in order: this file, [handoff/HANDOFF.md](handoff/HANDOFF.md) (current
state and next action), [docs/two-track-execution-workplan.md](docs/two-track-execution-workplan.md)
(the single ordered queue), and the Linear issue you are working on. Nothing
else is required reading. Older process documents live in `docs/archive/` and
`handoff/archive/` as history, not as rules.

## Releasing a team beta

[docs/release-checklist.md](docs/release-checklist.md) is the **only** release
gate. It runs on the exact CI-built artifact, reports one table, and ends in
Donal's go/no-go. In short:

- **Block** (never publishable): data loss, wrong coordinates or mission state,
  silent failure in a safety path, sustained unresponsiveness, corrupted history.
- **Ship with known issue**: visible, recoverable, written workaround — only with
  Donal's recorded exception for that tag and exact artifact hashes.
- **Backlog**: cosmetic, engineering-scale, or a non-reproducing timing outlier.
- **No rebuild or retag after a failure without Donal's explicit approval.**
  Record it, continue the independent checks, report.
- A test-tool fix never requires rebuilding the app: the product is identified
  by artifact SHA-256; `scripts/team-smoke/` records its own commit separately.
- A tool failure is missing evidence (NOT TESTED), not a product FAIL. If a tool
  fails twice on the same step, stop fixing it during the release.
- One owner operates the Ubuntu box and the release; a second agent reviews.
- A team beta is controlled testing, not operational/live-incident acceptance.

The 205-binding qualification campaign is **not** a release gate (Donal,
2026-09-27). Its remaining packaged probes still run in CI as regression checks.
Keep the intertwined library until a bounded extraction can preserve those probes.

Everything else in this file is guidance for feature work, not a release gate.

## Engineering invariants (non-negotiable)

**Coordinates**
- ITM (EPSG:2157) is the working CRS; WGS84 (EPSG:4326) for GPS input and map
  display; TM65 Irish Grid is display-only.
- Every coordinate function validates input (NaN, Infinity, out of range) and
  rejects with a clear message. Transforms are checked against the production
  golden fixtures. The TM65 datum Y translation is EPSG:1641 `-130.596`; never
  restore the stale positive sign from the old spike.
- For east-positive magnetic declination, true = magnetic + declination and
  magnetic = true − declination. Use offline standard WMM at the drawing origin
  and observation date, and save the applied value and model with the drawing.
  When magnetic conversion is unavailable, explain why and allow true input.
  Keep recorded geometry, values and labels through descriptive edits and replay.

**State and identity**
- A superseded request never publishes stale results or overwrites newer state.
  It still releases what it owns, restores displaced state unless replaced, and
  reports or blocks on failed saves, cleanup or lost evidence for its own mission.
  Capture target before the first `await`; mission id alone misses A to B to A (86e6cba6).
- Act only on the item meant: a record by its id and mission, an unsaved draft
  by its dialog session, a default by a domain rule, never list order (DON-294).
- A lock covers exactly the resource shared (PR #213). A cached result is never
  shown as current once any input that affects it has changed.
- A safety rule holds on every path it applies to (e.g. MapLibre/Leaflet, live/
  Replay, restart, archive, IPC, browser harness). Leaving out a callback that
  reports failure, rejection or lost evidence is never silent (PR #199).

**Persistence**
- SQLite in WAL mode behind the Electron mission store; the renderer never
  touches the database directly.
- Atomic writes, versioned migrations, one atomic backup mirror, and an audit
  event for every state-changing operation.
- Never invent data to fill a gap (for example backfilling provenance columns
  that were never observed). Record the gap truthfully.
- Never report "saved" or "cancelled" or discard buffered work until confirmed.
  Record each unavoidable loss incident durably, if not every row. A checkpoint
  never advances past a row not accounted for, even after recording a loss
  incident (c80deb28).
- What input validation accepts, now or when it was saved, passes every later limit
  on a record's size, name or characters, through archive, Review and restore,
  unless explicitly quarantined. Use one unit; test longest accented values (PR #198).
- An edit never silently loses what the operator entered or a newer stored
  change. Changing type and back keeps the draft; saving drops only what the
  final values make invalid. Defaults never replace entered values (PR #196).
- Never remove, move or overwrite an operator's file or original evidence on its
  name or path alone; prove it is the recorded one. Replace the last good backup
  only with a copy that passed `integrity_check` (DON-363).
- A laptop clock jump must not hide people or reorder history. Time intervals
  within a run on a monotonic clock; pick the newer saved change by write order
  (GPS: fix time). Audit event timestamps are save time (except mission start);
  typed observed/effective times stay in their own fields (DON-435).
- One bad record or slow job never stops or crowds out other live position saves;
  record the bad one. Archive and restore fail closed on a bad or unaccounted row.
  A checkpoint advances past a bad source row only once it is durably recorded
  or quarantined (ce8d97af).
- Routine polls and redraws batch costly work and skip it for unchanged inputs, time included where it matters (PR #211).

**Fail visible**
- No silent failures: log and surface errors in words a volunteer can act on.
  A `void` call, empty `.catch`, ignored `error` event or closed panel must not
  hide a failed save, a stale display or lost evidence (DON-357).
- No secrets or logins in logs, errors or support bundles, or left in test folders.
- Never show/store a failed or partial read as complete or empty, or an unknown as known
  (heading as north). Optional input may be blank. Unreadable entered input blocks save; name it (PR #202).
- Say "live", "healthy" or "saved" only after checking that exact fact, including
  who was saved, not just no error. One missed answer is not a departure (DON-300).
- An ongoing failure stays visible until evidence shows its own cause is gone; a
  reload, Dismiss, newer failure or unrelated success is not evidence. One-off
  refusals may be dismissed. Missing-data warnings survive restart (DON-352).
- A recoverable block on tracking, Finish, Archive or close has a tested way out
  after cancel, error and restart. Clear it only on evidence its cause is gone,
  or by an explicitly allowed, recorded override for that failure, never on a
  timeout. A deliberate fatal or support-only stop needs no in-app way out (PR #203).
- An alert never adds a new map overlay, hides another alert or lets a click
  through; test clicking it and double-clicking Dismiss when present. Field errors stay by
  the field; lasting failures use an existing banner, alarm or list (4305a283).
- If a safety-critical path fails, stop visibly rather than fall back quietly.
- TypeScript strict mode, no `any`. JSDoc on functions.

## Feature work (guidance, not release gates)

- **Tests first.** Reproduce a bug with a failing regression before fixing it.
  For a feature, write the expected visible behaviour and its failing tests first.
  Test the real persistence, IPC, cancellation or error boundary, not only mocks.
  Expected values need an independent basis, not copied logic. PR/issue: note the test failed first.
- **Choose checks by risk** using [docs/testing-and-review-cadence.md](docs/testing-and-review-cadence.md):
  documentation-only changes need no runtime reruns; renderer changes need the
  affected Playwright flows; SQLite, IPC, workers, credentials, restart or
  native changes also need the packaged smoke for that boundary.
- **Browser verification** for operator-facing changes: look at the rendered
  surface, not only DOM assertions. Visual review tooling is described in the
  cadence doc. For alert or layout work, link a screenshot at the affected window's minimum size (main: 1180×760).
- **Verification checks:** PASS needs evidence from this run. Missing evidence is
  NOT TESTED. Keep observed failures. Claims of absence need observation (b4292f07).
- **Repairs:** fix the promise, not the example; remove an unnecessary risky step
  rather than layering recovery around it (92f7b31a).
- **Ambiguity:** do not code through an unclear safety rule, state transition
  or persistence decision. Record the question on the Linear issue.
- **Team answers:** what the SAR team said lives in
  `team-feedback/breadcrumb-question-answers-20260822.md` and the indexed
  [Q&A ledger](docs/breadcrumb-team-question-and-answer-ledger.md). Search it
  before proposing a new team question; never rewrite an earlier answer; never
  send engineering mechanics (retries, idempotency, queueing) as product
  questions.
- **Regressions:** label field regressions `Regression` (and `Performance` when
  relevant) in Linear, with the original report, root cause and the new
  automated check. Release notes carry a short Regression provenance section.
- **Team reports close the testing gap:** every issue the team reports needs an
  escape note, a regression test, and — when they met it through a workflow — a
  team-smoke phase that reproduces it, plus a line in the register in
  [the release checklist](docs/release-checklist.md). Not optional.
- **Operator manual:** keep `public/manual/index.html` current when anything
  user-visible changes.

## Structure

- Renderer stays thin. Domain rules, coordinate logic, persistence and tracking
  live in tested modules, not React components.
- `src/features/<feature>/` feature wiring; `src/lib/` stable shared libraries;
  `src/domain/` mission rules; `src/infrastructure/` desktop/runtime adapters;
  `electron/` main process, mission store and workers; `shared/` code used by
  both sides.
- UI depends on application modules, not infrastructure details; one-way
  dependencies; no `utils.ts`/`helpers.ts`/`common.ts` dumping grounds.
- Split a file when it takes on a second responsibility. Leave the code cleaner
  than you found it; record meaningful refactors in the handoff.

**Stack:** Electron, Vite + React + TypeScript, MapLibre GL JS (three sources,
filter-based layers), Terra Draw, Turf.js, proj4js, better-sqlite3. Traccar via
HTTP polling with backoff, last-good cache and stale detection (>5 min).

## Continuity and git

- `handoff/HANDOFF.md` is the baton: current state, active work, next action,
  a short verification snapshot, pointers to archives. Keep it under about 4 KB;
  move history to `handoff/archive/`. Linear holds issue detail; the workplan
  holds order.
- Work directly on `master` unless Donal asks for a branch. Fetch first and
  compare against `origin/master`. Confirm the branch before any git action.
- Commit atomically with the Linear ID: `fix(tracking): … [DON-123]`. Never
  commit failing tests. Push only verified work. `docs/` and `handoff/` are
  gitignored for local notes, so add new tracked files there with `git add -f`.
- The repository is public: never commit credentials, private map data, raw
  mission data, team members' personal details or machine access details.

## Commands

```sh
npm run test:correctness -- --no-file-parallelism   # full source suite (CI gate)
npm run test:responsiveness                          # strict <200 ms timing suite
npm run lint && npm run build
npm run test:e2e:chromium                            # Chromium Playwright
npx playwright test --project=visual && npm run visual:review
npm run electron:pack                                # local unpacked package
node scripts/team-smoke/run.mjs --help               # release smoke, see its README
npm run electron:release:publish -- --tag <tag> --check-notes <note.md>
```

Heavy suites (full unit, Playwright, packaging) run one at a time on a
developer machine. The QGIS plugin being replaced is at
`~/Documents/Qgis/sartracker/` for port reference.

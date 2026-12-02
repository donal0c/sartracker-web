# Release checklist — team beta

This is the only release gate. It decides whether a CI-built draft can go to the
team for **controlled testing**. It is not operational/live-incident acceptance,
which is a separate, explicit decision by Donal. Target: under one day of wall
clock and under half a day of Donal's attention.

## Steps

1. Write `docs/releases/sartracker-electron-<version>.md` from
   [TEMPLATE.md](releases/TEMPLATE.md), bump `package.json`, commit, push, then
   tag `electron-v<version>`. The tag runs `.github/workflows/electron-release.yml`
   (lint, correctness, strict responsiveness, build, Chromium E2E, Linux bundle,
   packaged soak, AppImage launch) and creates a **draft** prerelease with
   `SHA256SUMS`.
2. Download the exact draft assets to the Ubuntu test box and run the smoke on
   them — never on a local rebuild:
   `node scripts/team-smoke/run.mjs --appimage <file> --deb <file> --sha256sums <file> --out <dir>`
   (see [team-smoke README](../scripts/team-smoke/README.md)). It prints the
   table below with PASS / FAIL / NOT TESTED. Mixed rows stay NOT TESTED when
   only their automated portion completed. Do the remaining manual checks,
   retain the tool evidence and add who checked what, when, on which artifact
   before marking the combined row PASS. Preserve any product FAIL.
3. Paste the table into the release note and the draft body. Classify every
   FAIL or NOT TESTED row with the severity rule. Get Donal's decision on each
   non-Block one; record it under **Owner-approved exceptions**.
4. Check the note offline, then dry-run and publish with the guarded publisher:
   `npm run electron:release:publish -- --tag <tag> --check-notes <note.md>`,
   then `npm run electron:release:publish -- --tag <tag> --repo donal0c/sartracker-web --dry-run`,
   then the same without `--dry-run`.
5. Update `handoff/HANDOFF.md` and the Linear release issue.

## Post-test cleanup

Ubuntu qualification profiles can contain several full copies of a multi-
gigabyte mission database. After each run is classified and its result recorded:

1. Retain the fail-closed summary, checksums, sanitized logs, screenshots, and
   the small evidence needed to reproduce the verdict.
2. If a failed run still needs forensic analysis, retain its profile until the
   cause is classified and the necessary bounded evidence is extracted.
3. Confirm no AppImage, Electron, mock-server, or proof process is using the
   run directory.
4. Remove only that run's throwaway `user-data` databases, backup databases,
   abandoned `.tmp-*` copies, and other duplicated full-profile data.
5. Remove superseded candidate directories only after the succeeding candidate
   is qualified or the useful evidence has been mirrored into the release record.
6. Record `df -h` before and after cleanup and note any intentionally retained
   large fixture or profile.

Never remove the operator's real `~/.config/sartracker-web` profile, private map
assets, the candidate currently being qualified, or reusable canonical fixtures.
Do not remove a failure profile before its cause and evidence needs are settled.

## Severity, decided in advance

- **Block** — data loss, wrong coordinates or mission state, silent failure in a
  safety path, sustained unresponsiveness, corruption of stored history. Cannot
  be published; the publisher rejects it.
- **Ship with known issue** — visible, recoverable, with a written workaround
  shown prominently in the release note.
- **Backlog** — cosmetic, engineering-scale, or a single timing outlier that does
  not reproduce.

A **tool failure is missing evidence, not a product result**: record NOT TESTED,
verify by hand if cheap, and move on. If a smoke script fails twice on the same
step, stop fixing it during the release.

## Checks

Check names are a contract: `build/release-checklist.js` holds the list and a
unit test keeps this table, the template and the publisher in agreement.

| Check | What must be true | How |
| --- | --- | --- |
| CI release run | Tag workflow green on the tagged commit | Run link |
| AppImage SHA-256 | Draft asset = CI artifact = `SHA256SUMS` | team-smoke `identity` |
| .deb SHA-256 | Draft asset = CI artifact = `SHA256SUMS` | team-smoke `identity` |
| Installed .deb payload | `dpkg -V` clean after installing the exact `.deb` | team-smoke `installed-payload` |
| Startup with bad stored credential | Reaches the shell with tracking disabled, not a fault | team-smoke `bad-credential` |
| Corrupt or newer database refused | Clear message; database and backup byte-identical | team-smoke `database-refusal` |
| Unwritable profile shows an error | Visible error, not a silent exit | team-smoke `unwritable-profile` |
| Duplicate launch | Second instance exits; first keeps its mission | team-smoke `duplicate-launch` |
| Upgrade from the team's current release | Profile made by the installed previous release opens; missions, markers and fixes row-for-row equal | team-smoke `upgrade` with `--previous-profile` |
| Mission lifecycle and crash recovery | Start, pause, SIGKILL, renderer crash, graceful quit, resume; walkers record live after each relaunch (not only backfilled); fixes gap-free; window X close is not reported as a crash | team-smoke `lifecycle`; window X close by hand |
| Tracking matches provider exactly | Every stored fix equals the real-time mock's coordinates and time; a 48 h Start Offset brings in exact earlier history for selected participants; with each mid-mission control left set (devices, breadcrumbs or Tracking layer hidden, Focus Mode, Devices workspace, Review, Replay, basemap switched) walkers stay within 6 fixes of the provider | team-smoke `tracking`, `controls`, `don-338-whole-trail`, `don-338-many-devices` |
| Provider outage warning and backfill | One phone without signal for 60 s: the others keep recording live and its held fixes arrive on release; visible warning during a 90 s outage; zero-gap backfill after | team-smoke `outage` |
| Live Traccar | One approved device, GET-only, stored fixes equal provider | Manual |
| Coordinate conversion and rejection | Known round trip; invalid input rejected with clear messages | team-smoke `coordinates` |
| Markers, attachments and GPX import | Marker saved; attachment byte-identical; GPX points imported and shown | team-smoke `markers-gpx`; native picker by hand |
| Replay, basemaps and layers | Replay reconstructs a past time; live map unaffected; public basemaps render; layer toggles work; the scale bar matches a known 1 km grid interval on online Discovery Topo, map flat; NOT TESTED if that map or grid is unavailable [DON-339]; with Search Areas off, one area ticked on draws only that area, and a new area drawn then is shown on its own once saved [DON-406] | team-smoke `replay-basemaps`; render/layer, scale and Search Areas checks by hand |
| Encrypted archive create and reopen | Finish, archive, restart, reopen read-only; wrong passphrase refused; a graceful quit during Archive & Lock (on the click and just after it starts) leaves the mission finalized or finished-and-retryable, with no false archive-failed audit, an intact backup mirror and no leftover temporary files, and the retry finalizes [DON-332] | team-smoke `archive`, `quit-during-finalize` |
| Settings, secrets and support bundle | Settings persist; secret never echoed; bundle has no secret or home path; Settings menu sections all reachable; a saved weather link opens from the Weather menu | team-smoke `settings-support`, `don-343-settings-weather` (opening the browser is a manual step) |
| Team mission scenario | One realistic mission on a lived-in profile: 48 h offset, Traccar groups and devices before and after Start, about 30 devices, outings, casualty marker, two-stage delete, search area, timed and untimed GPX, outage, overnight quit and resume, replay into the backfilled window, archive reopened with the recovery code; every fix exact per device; the diagnostics report exported after the long first session still holds the events from before Start [DON-321]; after the automated run, on the same artifact with a disposable profile and the approved Live Traccar device: the bottom bar never names a person and the device card gives Irish Grid first; Finish refused while history is pending (network off) offers Try again, which says Fetching earlier tracks again and keeps the mission active (NOT TESTED if history loads first); Remove asks first and Keep removes nobody; a removal during an outage takes the person off the map and People at once with their saved track still in Review [DON-372 to DON-377]. AUD-08 reaches the refusal but does not press Try again; by hand, Measure: with a marker, a search area and a measurement in progress, Escape on the Remove question and a double-click on Remove #1 of two numbered measurements leave #2, the marker, the search area and the measurement in progress [DON-407] | team-smoke `team-mission`; screenshots and the hand steps it prints |
| Large mission opens responsive | One representative large mission opens and stays responsive | Manual with a large fixture |
| Packaged soak | CI packaged soak green; plus one overnight installed soak when tracking or storage changed | CI link; overnight log |
| Strict responsiveness (<200 ms) | Release workflow strict responsiveness step green | CI link |
| Offline map package | The package the team actually holds imports, renders offline, and survives restart | team-smoke `offline-map` with `--map-package`; rendered tiles by eye from its screenshots |

### Start-with-lookback — part of the tracking row (DON-291)

The team-smoke `tracking` check runs a second phase after the exactness phase,
so the **Tracking matches provider exactly** row cannot PASS unless both ran.
Against a history provider it starts a mission with a 48-hour Start Offset,
ticks a history-only device (no fresh fix) and a walker before Start, and adds
a third device after Start with **History from: Mission start**. Provider
history fails at first: every participant row must show pending. After
recovery every in-window provider fix must be stored exactly, nothing before
mission start (checked to the second in a dense boundary band), nothing for an
unselected device, all three devices shown in the device list, and all rows
preserved with live fixes continuing after a restart. Window-boundary and
restart rules are also pinned by unit tests.

Recorded after Eamonn's report on 28 September: live tracking and outage
backfill passes do not prove initial lookback.

### Team-reported issues become release checks

Every issue the team reports is evidence that our testing missed something.
Before its Linear issue closes:

1. Record the **escape**: why the existing tests and this checklist did not catch it.
2. Add a failing regression at the lowest level that shows the fault, then fix it.
3. If the team met it through an operator workflow, make the smoke reproduce that
   workflow (a new phase or row), so the same report cannot reach the team again.
   If automation is not practical, add a named manual step to the relevant row.
4. Add a line to the register below. A report that turns out not to be a product
   defect still gets a line, saying why no check was added.

| Report | Linear | Escape | Check that now covers it |
| --- | --- | --- | --- |
| TB13-01 map orientation | — | Not a defect: the map had been rotated; the compass resets it (confirmed by the reporter). | None needed. |
| TB13-02 Discovery package rejected | DON-144 | The 13.4 smoke did not test offline maps; the supplied package declares zoom 8 but starts at 9. | **Offline map package** row must use the package the team actually holds: team-smoke `offline-map`; unit `official-map-package` "declares more zoom levels" [DON-144]. |
| TB13-03 no history before mission start | DON-291 | The smoke never used a Start Offset, and added participants after Start. | **Tracking** row, start-with-lookback phase (above). |
| TB13-03 cause, found by team-mission | DON-292 | Every earlier flow started the first mission of a fresh profile; after any finished mission the pre-start selection was dropped. | **Team mission scenario** (lived-in profile); E2E `participants.spec.ts` [DON-292]. |
| Devices "Add" hides and stops recording other participants (manual-refresh pass, 30 Sep) | DON-295 | Every check verified tracking from mission setup, then only read the Devices list. No check pressed a Devices control during a mission and then compared all participants. A pre-Participants control stayed live under the new model with no test of how the two interacted. | Unit `start-app-runtime` and `devices-workspace` with a saved legacy list [DON-295]; E2E `devices-workspace.spec.ts` [DON-295]; **Team mission scenario** uses Devices controls mid-mission before its exact per-device comparison. |
| TB13-03 set-up order (reporter's answer, SAR-QA-023/025) | DON-291 | The smoke never ran the team's own order: AppImage, name, roll back, Start with nothing ticked, then add the KMRT group. | team-smoke `team-workflow` replays SAR-QA-025 step by step [DON-291]. |
| Discovery not kept as the map after restart (found by team-workflow) | DON-304 | `offline-map` reselected Discovery after restart instead of checking it was still selected; the app deliberately drops a stored official map. | Unit `startup-map-restore`, `map-preferences`, `use-map-instance-startup-restore` [DON-304]; Playwright `map.spec` stored-map notice and Leaflet no-overwrite; team-smoke `team-workflow` waits for Discovery after relaunch and `offline-map` now asserts Discovery is still the map after restart (no reselect). |
| 13.4 "Read first": Archive blocked after a crash with no Admin Roster | DON-281 | Only a browser E2E covered it; no packaged step crashed a mission and archived with an empty roster. | team-smoke `crash-archive` (renderer crash + SIGKILL, empty roster, routed through Settings) [DON-281]. |
| Paused mission un-paused after crash recovery | DON-283 | Recovery was only checked on active missions. | team-smoke `lifecycle` asserts PAUSED survives SIGKILL and Resume [DON-283]. |
| Archive & Lock targeted an older finished mission | DON-294 | Every archive check had one finished mission. | team-smoke `team-mission` asserts the just-finished mission is offered [DON-294]. |
| Live Traccar check drove a removed control | DON-302 | The old live proof selected its device through Devices Add. | team-smoke `live-traccar` (approved device added after Start, GET-only, exact positions). The old `breadcrumb-live-exact-smoke.mjs` was retired on 1 Oct 2026 (Donal); the qualification live variant now refuses to run and points to `live-traccar`. |
| Late-uploaded Traccar positions missing (found by live-traccar, 30 Sep) | DON-305 | Every fake Traccar delivered fixes promptly (serverTime = fixTime); the old live proof compared 28 prompt fixes, and the new check compared 3 min after backfill, before any sweep. The history sweep walked oldest-first, one 2 h chunk per tick. | Unit `breadcrumb-history-reconciler` late-upload suite [DON-305]; team-smoke `team-mission` holds back 5 h to 1 h of a walker's fixes and requires them stored within 7 min of the late upload; `live-traccar` watches 7 min and counts late uploads. |
| Re-importing a retired GPX file fails with an internal id (team tester, 30 Sep) | DON-306 | GPX tests covered import, alias and retire separately; no test or smoke step retired a track and then imported the same file. | Unit `electron-mission-evidence-versioning` [DON-306]; team-smoke `team-mission` retires a GPX track, imports a renamed copy (new track) and re-imports the file (since DON-309: the same track is restored). |
| "EVIDENCE HEALTH CRITICAL — evidence was lost" with nothing pending, blocking Finish/Archive (Eamonn, 1 Oct, PCLinuxOS) | DON-318 | `crash-archive` deliberately crashed and expected the loss; no check asserted that a kill, crash or quit with no rejected position held leaves evidence health healthy. Main sealed every open mission without knowing whether the renderer held anything. | Unit `renderer-evidence-pending-integration` (real store + coordinator: no marker → healthy; marker → "may have been lost" block, per loss path; restart; damaged marker = uncertain; finalized ignored; re-derivation; IPC), `ingest-anomaly-outbox`, `renderer-teardown-coordinator`, `rejection-evidence-delivery`, `polling-manager` [DON-318]; team-smoke `lifecycle` requires healthy evidence after SIGKILL, renderer crash and graceful quit. |
| Watched folder piles up identical "retired" issues on every rescan (Eamonn, 1 Oct) | DON-320 | DON-306's checks used a deliberate import only; no test or smoke step kept a retired file in a watched folder and rescanned it. | Unit `electron-mission-evidence-versioning` (unchanged retired file: no issue, no batch; changed retired file: one issue across rescans; new file still imports), `start-gpx-runtime`, `electron-gpx-evidence-import-runner` [DON-320]; team-smoke `team-mission` rescans the retired file twice and requires no new import issue. |
| Watched folder re-reports a malformed GPX on every rescan (found fixing DON-320) | DON-322 | DON-320 deduped retired files only; no test rescanned a malformed, non-retired file. | Unit `electron-mission-evidence-versioning` [DON-322] (unchanged bad file reports once; changed bytes report again; a retry-type failure is retried; manual import always retries); team-smoke `team-mission` rescans a malformed file twice. |
| Imported GPX track not visible on the map (Eamonn, 1 Oct) | DON-319 | GPX checks verified the stored import and the panel list, never that the line was drawn; nothing said when Layers hid it. | Unit `gpx-map-visibility`; E2E `gpx-import.spec.ts` [DON-319]; team-smoke `markers-gpx` requires the line drawn after import, a basemap switch and a relaunch, the hidden-in-Layers hint, and Show on map drawing it again. Root cause awaiting Eamonn's bundle. |
| Watched GPX folders forgotten after a restart; new files stop importing with only "0 watched" (13.7 hand check, 21 Oct) | DON-337 | `markers-gpx` imported through the store bridge and checked drawing after a relaunch, but nothing added a watch, restarted and dropped a new file; watches lived only in renderer memory. | Unit `electron-gpx-watched-folder-store` (real file across a new store, damaged/newer file refused loudly, atomic serialised writes), `electron-gpx-watched-folder-ipc` (real preload, handlers and file system: saved folder re-allowed after a restart; unchosen folder refused), `start-gpx-runtime-watch-persistence` (resume line, immediate scan, unopenable folder named, load/save failures shown) [DON-337]; team-smoke `markers-gpx` saves a watch, relaunches, and requires it listed with "Resumed watching", a file dropped while closed imported, and a file dropped after the relaunch imported within 45 s. Adding the watch through the native picker stays a hand step. |
| Spurious "N left" notices when a roster briefly lists no devices for a group (manual-refresh pass, 30 Sep) | DON-300 item 8 | Membership tests fed rosters that were either complete or a real departure; nothing modelled a single blank roster. | Unit `participant-roster-absence` [DON-300]; team-smoke `team-workflow` serves one blank KMRT roster and requires no "left" event and no notice, then exact per-device fixes (no gap). |
| Diagnostics report covered only 30 minutes; the event behind the evidence alarm was gone (team diagnostics report, 1 Oct) | DON-321 | No check read an exported diagnostics report after a long session; tests covered breadcrumb formatting and redaction, not what a 500-event log keeps when steady polling repeats the same status every 15 s. | Unit `diagnostic-event-log`, `start-tracking-runtime` [DON-321], `team-smoke-diagnostics-report`; team-smoke `team-mission` exports the report through Diagnostics → Export Report at the end of its first session and requires the marker saved before Start, a first breadcrumb from before Start, recorded suppressed repeats, and tracking_status_changed at most 40 and 50% of breadcrumbs (13.5: 354, 71%). The smoke session does not fill the 500-event log, so overflow (routine events dropped first, with the dropped-count line) is covered by unit `diagnostic-event-log` [DON-321]. A report that cannot be exported or read is NOT TESTED. The 40/50% bounds are provisional until the first packaged run. |
| Restore a retired GPX track (team request, DON-306 follow-up) | DON-309 | Feature; schema 14. Escape found in development: schema/DDL changes must run the archive suites (DON-322). | Unit `gpx-retire-restore` [DON-309], v2 integration archive round-trip (schema 13 and 14 inside); team-smoke `team-mission` restores by deliberate re-import (same id back), Replay hides it inside the retired gap and shows it before and after, and a watched rescan never restores it. |
| Hidden-gap sweep after Devices "add" silently stopped recording (DON-295) | DON-299 (DON-315/316/317) | Recording was checked only at the end, after backfill had filled any pause, and only after a control was undone; lived-in profiles ran in two checks only. | Unit `recording-ignores-persisted-view-state` (class 1); team-smoke `controls` [DON-315] and live watches in `lifecycle`/`outage` [DON-316], unit `team-smoke-live-recording`; full Chromium suite when a UI control is removed (cadence doc) [DON-317]. `tracking`, `lifecycle`, `markers-gpx` and `replay-basemaps` now start from a lived-in profile (finished mission, layers hidden in Layers, non-default basemap) [DON-317]. |
| Mission Control Minimize does nothing (team tester, 30 Sep) | DON-307 | Minimize was only tested on a fresh profile; a finished, unarchived mission silently blocked it while the button still showed. | Unit `workspace-hide-blocked-reason`; E2E `mission.spec.ts` [DON-307]; team-smoke `team-mission` presses Minimize on its lived-in profile. |
| Diagnostics report had no app version and dropped the support report (found triaging the above) | DON-308 | Report tests used short contents; nothing exported a realistic, larger report. | Unit `electron-runtime-files` [DON-308] (version first; 2,000-line report kept and redacted; truncation note). |
| Map recentres on first update | DON-185 | Pre-register. | E2E `map.spec.ts` [DON-185]. |
| Layer tree scroll resets | DON-187 | Pre-register. | E2E `layer-panel.spec.ts` [DON-187]. |
| Map Tools chevron / Devices clicks open Marker Details | DON-186, DON-184 (63/84/119) | Pre-register. | E2E `drawing-tools.spec.ts` [DON-186], `devices-workspace.spec.ts` [DON-184]; unit `map-interaction-guards`. |
| Sector radius wipes entry | DON-88, DON-120/188 | Pre-register. | Unit `drawing-dialog`; E2E `drawing-tools.spec.ts` [DON-188]. |
| Layer toggles / hidden layers reappear | DON-62, DON-85 | Pre-register. | Unit `layer-stale-refresh-integration`; E2E `parity-visibility.spec.ts` DON-85. Gap: no rapid-toggle test across a tracking refresh. |
| DD/DMS converter paste | DON-86, DON-128 | Pre-register. | E2E `coordinate-converter.spec.ts`; unit `coordinate-tool`. Gap: the smoke **coordinates** row covers DD and IG only. |
| Weather links | DON-89/90/127 | Pre-register. | E2E `weather.spec.ts`; settings units. Gap: no packaged open-external check. |
| Breadcrumb gaps, density, exact dots | DON-189, DON-259, DON-260 | Pre-register. | E2E `devices-workspace.spec.ts`; visual tracking; exact-dot units. |
| Warning flashes on healthy polls | DON-261 | Pre-register. | Unit `polling-manager` [DON-261]; E2E `v1-regression`. |
| Review freeze / blocks controls | DON-148, DON-176 | Pre-register. | E2E `mission-review.spec.ts`; bounded audit units. Gap: no 93k-event scale test (manual **Large mission** row). |
| Map Tools fail until Reset Layer Catalog Metadata | DON-118 | Pre-register; hidden persisted catalog state. | E2E `measurement.spec.ts` "reveals hidden Map Tools layers…"; unit `drawing-toolbar`. Gap: no packaged test on a lived-in catalog; add Measure after relaunch to **Team mission scenario**. |
| Test launch differs from the team's | DON-288 | Every smoke run on the test box uses `--ignore-gpu-blocklist` because its GPU is blocklisted (software rendering). Without it, 13.4 shows no map and no message. | Record the flag in every result table as a test-box accommodation. team-smoke `no-gpu-flag` launches without it and requires a drawn map or a visible message [DON-288]. |
| New Traccar group missing from mission setup and Add group until restart (team, 4 Oct) | DON-330 | Every fake Traccar was fixed at launch: the roster the app read at startup was the only roster ever served, and no step created a group in Traccar while the app ran. Playwright covered the refresh with a mocked catalogue, not the real fetch. | Unit `participant-catalogue-refresh`, `start-tracking-runtime` [DON-330]; team-smoke `team-group-refresh` starts a provider with KMRT only, creates "Miscellaneous" (one device) after launch, requires mission setup to list it without a restart, then (after Start) Add group to list it and a group created mid-mission, and requires that adding Miscellaneous enrols only its device while KMRT keeps recording. Not yet run packaged. |
| Position marker behind the end of its trail (team, 4 Oct) | DON-328 | Fixtures stepped about 12 m per fix and the check compared stored fixes with the provider, never what the map drew; nothing read the marker after a history refresh. | Unit `newest-known-fix` [DON-328], `team-smoke-marker-fix`; team-smoke `tracking` adds a road-speed vehicle (fixes about 50 m apart) with history from mission start and, once its history refresh completes, reads every marker from the map and requires each within one poll (30 s) of its device's newest stored fix. A map that cannot be read is NOT TESTED. Limit: the 30 s tolerance equals the original lag, so this packaged check catches gross divergence only; the unit test is the regression proof for the one-poll case. Not yet run packaged. |
| Trail splits in Breadcrumb dots mode once a device passes 10,000 fixes (team layout trial, Nov) | DON-338 | No test or fixture had more than 10,000 fixes on one device (the largest per-device fixture was 9,600); a contract test pinned the 10,000-dot page as correct; dots mode removed the line, so only the newest page was drawn. | Unit `don-338-whole-trail-with-breadcrumb-dots` [DON-338], `team-smoke-whole-trail`, `don-338-field-scale-trails`, `don-338-many-device-dots` (expected-fail markers name the open findings); seed presets `field-trail-25k`, `field-34-devices` (over every count limit, a gap over 30 min, a late-uploaded block); team-smoke `don-338-whole-trail` and `don-338-many-devices` read the drawn map after Solid line, Breadcrumb dots and Earlier and FAIL naming any stretch of stored fixes not on the drawn trail, and require "All mission history shown". Not yet run packaged. |
| Same split reported in August, recorded as wording | SAR-FIELD-002 (now DON-338) | The August report was treated as a status-wording issue, not a missing-trail defect, and got no register line or scale check, so it reached the team again. | As DON-338 above; a field report of missing trail is now a product defect until a check proves otherwise. |
| Weather links do nothing in the desktop app (team, Nov) | DON-340 | The weather menu opened inside the top bar, which clips overflow, so at the team's screen size it was invisible and clicks landed on the page beneath. `weather.spec.ts` clicked the link at Playwright's default 1280×720, where the bar laid out differently and the menu happened to show; nothing checked what was on top at the click point, and no packaged step opened the menu. The main-process opener also accepted any http(s) address. | E2E `weather.spec.ts` [DON-340] hit-tests the link at 1440×900; unit `weather-menu` (portal, visible open failure), `electron-external-url-policy` (only saved weather hosts, http/https, no credentials); team-smoke `don-343-settings-weather` saves a link, requires it unclipped and clickable in the packaged Weather menu, and requires the bridge to refuse an unsaved address. Opening the browser stays a named manual step. PCLinuxOS not yet checked (DON-298). Not yet run packaged. |
| Settings is one long page; set the team default group once (team, Nov) | DON-343 | Feature (SAR-QA-026/028), not a defect. Risk introduced: smokes that reach a setting outside the opening section. | Unit `settings-workspace` (every setting reachable in its section, edits kept across sections, discard warning, error badge), `settings-sections`; E2E `settings.spec.ts`, `weather.spec.ts`; smokes open the Mapping section through `openSettingsSection`, skipped on builds without the menu; team-smoke `don-343-settings-weather` visits all five sections. |
| Map scale shows double the true distance on every map (SARNOV 8, Nov) | DON-339 | Present since the scale was added in beta.8 (DON-195): the readout used metres per pixel for 256-pixel tiles while MapLibre draws 512-pixel tiles, and its tests checked it only against the same formula, never against a distance MapLibre measured. Not a regression. | Unit `map-scale-readout` against MapLibre's own scale [DON-339]; unit `map-scale-bar` and E2E `map-scale.spec.ts` (bar length and labels match the measured distance; "Map scale unavailable" when it cannot be measured) [DON-369]. No packaged step reads the scale: named manual step in the **Replay, basemaps and layers** row, compare the scale bar with a known 1 km grid interval on online Discovery Topo (map flat), also printed in the `replay-basemaps` hand-check list. |
| No way to remove one measurement, only Clear Measurements for all (13.8 testing, 2 Dec) | DON-407 | Missing feature, not a regression: Measure was built with only Clear all, and its tests and the smoke checked creating and clearing all, never a volunteer wanting to drop one of several. Review of the first fix found a quick second click could land on the next row's Remove as the list moved up. | Unit `start-measurement-runtime` (stable numbers #1, #2…), `measurement-geojson` (numbered map label), `measurement-panel-clear-confirm` (Remove asks first, focus moves on, Clear all never asks about 0) [DON-407]; Unit `layer-catalog-builder` (same #N in Layers), `measurement-escape-key` (Escape on a question keeps the measurement in progress); E2E `measurement.spec.ts` [DON-407] presses Escape on the Remove question and double-clicks Remove on #1 of two, and requires exactly one line and one label for #2 in the map's data and on screen, a marker, a search area and a measurement in progress untouched, then Clear all. Packaged: named hand step in **Team mission scenario**, printed in the `team-mission` hand-step list; no automated packaged phase, because measurements live only in renderer memory (no SQLite, IPC or restart path). |
| Search Areas: after all off, no single area could be switched back on (13.8, 2 Dec) | DON-406 | Unticking Search Areas hides the layer itself; ticking one area afterwards showed nothing because the layer above it stayed off. People got the fix for the same pattern in DON-341, but the Layers panel kept the old path. Its tests only hid a single item or a whole layer; none switched all off, then one on, and read what the map drew. Two review rounds (Codex) then found that a show or hide was several SQLite writes with the map changed first; that People ticked people a hidden Tracking group was not drawing; that arming a drawing or Measure tool showed its layer without waiting for the save; and (round 4) that a reveal could be planned from a catalog still loading. Holding tools until their reveal saved (round 3) broke Escape and tool switching; making only the new drawing's save wait for a reveal (round 5) let a save change the next mission's layers, left Save stuck after an edit or Cancel, and could still save a drawing into a hidden layer. Five rounds failed on ordering the reveal and the save in the renderer, so that ordering was removed: saving a new drawing and showing its layer is now one store transaction in one IPC call, keyed by the drawing's own mission; tools arm at once as on master. Round 6 then found the feedback reveal left on tool clicks could run after the save and hide the new drawing, so choosing a tool now changes no visibility at all (Measure says plainly when Measurements are off, which reverses the DON-118 auto-reveal for Measure). Round 7 found that left operators drawing blind with Map Tools off, because the sketch overlay was gated on the group: a tool's sketch, and Measure's line and results while it is armed, now always show, and Layers governs saved features only. Round 7 also found a failed label drag re-enabling Save on another drawing's dialog (a duplicate area), one drawing's success clearing the warning that another failed, and a catalog read retrying unseen: every save, retire and label move is now its own request whose reply changes only its own state, the warning is one entry per drawing change with Dismiss, and an overtaken read is read again once, then reported with Retry. Round 8 then found: "while armed" redrew measurements hidden by their own tick (now only the line in hand is drawn; measurements made always follow Layers); a label edited before its move was answered saved the old place (an editor on a moving label now holds still until the move is answered, then takes the saved place); a save refused after its mission changed returned nothing and said nothing (a refusal is now always reported, naming the drawing and the mission, and shown whatever mission is open); a warning keyed to a dialog outlived a later success (now keyed to the drawing); and the Layers retry message claimed changes were saved (claim removed); a catalog read overtaken by a save had its failure dropped, so it is now read again and never counted as read; a save or retire answered after another drawing was opened changed the selection, so Retire could act on the wrong drawing, and every answer now touches only the dialog and drawing it belongs to; and the new-drawing save now accepts only the running mission, because corrections to an unlocked mission (Mission Review: search assignments and passes) never add drawings. A reveal from the tree is refused, with the note, when the layer list could not be read, and a successful save never clears that error. (A track arriving during a reveal follows the open group's normal default, as if opened by hand; a follow-up save to hide it was tried and removed in round 4 because it could fail or race a refresh after the reveal had committed.) No test failed a write part-way, held a save, or read People against the map. | Unit `electron-mission-store` [DON-406] on real SQLite: one change and its audit events commit together or not at all; strict input (unknown fields, wrong types, a drawing that does not exist or sits under the wrong layer, a row moved to another parent or kind are all refused); an alias save keeps visibility; a stored value the change does not write (an older alias over the limit) is not re-checked. Unit, on the real catalog runtime over an in-memory store with held and failing writes: `layer-subtree-visibility` (map unchanged until commit; failed parent write; failed bulk hide; GPX track hidden only by its group; a reveal waits for a catalog refresh in flight; one arriving after the save is sent follows the open group, map and tree agreeing; a failure note never shown in another mission), `layer-visibility-plan`, `drawing-toolbar` (choosing a tool or Measure sends no save and changes nothing shown; Measure says when Measurements are off; one note per failed drawing, Dismiss removes only that one), `map-tool-preview-overlays` (the real map hooks: three Search Area corners give the same sketch with Map Tools off as on; Measure's line in hand shows with Measurements off; arming Measure never redraws a measurement hidden by its own tick), `new-drawing-shown-store` on real SQLite with the real IPC handler (a new drawing and its layer rows and audit events commit together; the layer's other drawings and, under a hidden Map Tools, the other layers stay hidden; a forced failure part-way leaves no drawing, row or event; an existing drawing, a finished mission, a mission unlocked for correction, an unknown sender and unknown fields are refused; a hide committed first is undone for the layer), `new-drawing-shown-runtime` (the real drawing and catalog runtimes over that handler and store, with calls held on the wire: a save held across a mission switch is refused and the next mission untouched; a hide sent before the save; a store failure keeps the shape in the dialog, Save usable and the note shown; with Map Tools off and a catalog read held, switching tools and saving leaves the new line shown; a label drag failing during a save leaves one line, not two; line A failing then line B saving keeps A's warning; a retry from the same dialog clears it; a label moved then edited before the move is answered keeps the new text at the new place in SQLite; a label dragged twice before either move is answered, with one move failing in either order, then edited, keeps the new text at the place the store holds; a save refused across a mission change rejects and leaves a warning naming drawing and mission), `start-drawing-runtime` (one call per new drawing; editing, cancelling or a mission switch during a save never leaves Save disabled; a save or retire answered after another drawing was opened leaves that dialog, its selection and Retire alone; a second drawing takes edits while the first saves; a failure after its dialog closed is reported by name in the shared note), `drawing-dialog` (fields held while saving, Cancel usable, failure beside Save), `layer-subtree-visibility` also covers a reveal refused after a failed catalog read with the catalog error kept, a read overtaken by a save read again once and still refusing on failure, overtaken twice it stops with "Layers could not be refreshed" and Retry, and a hide sent at once during a refresh, `layer-filter-panel-visibility-save` and `people-panel-legacy-ticks` (rendered panels: ticks held during a save; note kept after closing Layers; People never ticks a person the map hides), `layer-panel-model`, `layer-catalog-patch` (browser store keeps a cleared alias). E2E `layer-panel.spec.ts` [DON-406] reads MapLibre's rendered fill layer and filter for all on, all off and one on, a failed save and a 13.8 row, choosing the Search Area tool with Search Areas off (nothing changes) then saving (drawn at once, others stay off), and a new search area that cannot be saved (kept in its dialog, note shown, Save works again); `measurement.spec.ts`: with Map Tools off, Measure's point, three Search Area corners and a line all show before Save, nothing in Layers changes, and a saved line shows only its own layer. Packaged: `team-mission` draws a search area but never toggles it. `markers-gpx`, `tracking` and the lived-in seed now click People and Layers ticks and wait for the saved state (`setSavedTick`: enabled, exactly on or off, every tick under a heading agreeing; a dash is not off; failures are returned and recorded, never a Playwright timeout), not check/uncheck, which asserts before the save commits (helper covered by E2E `layer-panel.spec.ts`); `markers-gpx` reads the map only after the GPX Tracks hide is saved. The Search Areas one-at-a-time sequence stays a named hand step in the **Replay, basemaps and layers** row, printed in the `replay-basemaps` hand-check list (that check reports NOT TESTED until the hand steps are done). This change adds two SQLite writes (the layer change and the new-drawing transaction) and two IPC channels, so the packaged smoke must run on the build. |

Older field regressions are recorded in the Linear Reliability & Regression Ledger.

Identity checks (the first four) must PASS and cannot be excepted. No row may
be NOT APPLICABLE: offline maps are a team workflow (TB13-02).

## Owner-approved exceptions

A FAIL or NOT TESTED row is publishable only with an exception row in the note:

```
## Owner-approved exceptions

Applies to: `electron-v<version>`
Approved AppImage SHA-256: `<64-hex digest approved by Donal>`
Approved .deb SHA-256: `<64-hex digest approved by Donal>`

| Check | Result | Severity | Exposure and workaround | Approved by | Approval reference | Follow-up |
| --- | --- | --- | --- | --- | --- | --- |
```

The exception restates the observed result, so a FAIL is never relabelled as a
pass. `Applies to` must match the tag being published, so an approval never
carries into the next release. Both approved artifact digests must match the
current checklist; replacing an artifact requires renewed approval, even under
the same draft tag. The approval reference must cover those exact bytes and
the recorded exposure. Severity must be **Ship with known issue** or
**Backlog**.

## Rules for agents on a release

- One execution owner for the Ubuntu box and the release. A second agent may
  review; it does not co-drive.
- **No rebuild or retag after a failure without Donal's explicit approval.**
  Record the failure, continue the independent checks, report.
- A test-tool fix never requires rebuilding the app. The product is identified
  by its artifact SHA-256; the smoke records its own git SHA separately.
- Report only measured results in the table shape, plus the one decision needed.
- Check the private release-environment note (path in `handoff/HANDOFF.md`) before asking Donal for
  paths, credentials or approvals that are already recorded.

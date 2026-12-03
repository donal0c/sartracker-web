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
| Replay, basemaps and layers | Replay reconstructs a past time; live map unaffected; public basemaps render; layer toggles work; the scale bar matches a known 1 km grid interval on online Discovery Topo, map flat; NOT TESTED if that map or grid is unavailable [DON-339] | team-smoke `replay-basemaps`; render/layer and scale checks by hand |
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
| Team default group lists one group though Traccar has two (13.8, 2 Dec) | DON-402 | Not an app filter: the client offers every row `/api/groups` returns, and Traccar returns only the groups linked to the signed-in account (and their sub-groups), even for an admin, unless `?all=true`. Every fake Traccar listed all its groups to the account, so no test modelled a tracking account linked to only one team group; unreadable group rows were also dropped without telling the operator, so a short list looked complete. Likely cause on the team's server: the tracking account is linked to one group only (not verified against their server). | Unit `traccar-client` (three groups all offered, no query filter; unreadable rows counted), `group-list-gap`, `default-participant-group-field`, `start-participant-runtime`, `start-tracking-runtime` [DON-402]; E2E `participants.spec.ts` [DON-402] (two groups offered; a device in an unlisted group shows the warning in Settings and at Start); team-smoke `team-workflow` requires all four served groups offered in Settings and no incomplete-list warning. Review round 2 (Codex) added: unit `participant-default-group` (vanished default dropped and named, one-by-one devices enrol, Start refused before the mission exists), `use-mission-control-view-model`, `start-tracking-runtime` (stale preload ignored, positions failure keeps groups, list cleared on disconnect/server/account change), `group-list-gap` (decode vs access wording, last-known roster); E2E `participants.spec.ts` (reopening Settings re-reads the groups; vanished default at Start). Review round 3 (Codex: Start must always be possible and enrol exactly who was ticked) added: unit `participant-default-group` (cleared list unticks a manual group and frees its devices; server/account switch clears every tick, no carry-over by ID; group vanishing between check and enrolment skips only it, enrols the individual, audits the skip, persistent notice; returned default named), `electron-participant-store` (`skipped_groups` in the `participants_selected` audit; malformed skip refused), `start-tracking-runtime` (disconnect vs connection change, failed newer refresh keeps older preload, device failure keeps groups, last-known passed on), `polling-manager` (reused roster marked last known), `mission-section-summary`, `participant-controls-section`; E2E `participants.spec.ts` (disconnected with a ticked group, Start with nobody). Review round 4 added: unit `participant-default-group` (default from another connection never ticked; disconnect message without contradiction; vanished radio unticked or shown; groups without devices block group ticks; unavailable-list skip reason; acknowledgement failure keeps the notice), `electron-settings-store` (default saved with server, mode and sign-in name, never a secret), `sync-default-participant-group`, `default-participant-group-field`, `use-participant-selection-view-model`, `electron-participant-store` (duplicate and overlapping skips refused), `participant-start-gap-restart` (real runtime + real SQLite: notice survives restart, acknowledgement audited), `start-tracking-runtime` (split group/device read ordering), `polling-manager` (failed poll roster last known). Pre-existing Start/enrolment races are left for a follow-up issue. Round 5 added: `electron-settings-store` (bearer token fingerprint, never the token; credentials in the default's URL refused/dropped), `sync-default-participant-group` (bearer fingerprint binding), `participant-default-group` (stale device list blocks group ticks; Start-step refresh under a finished mission; empty group skipped as no_members_known; late read after Got it; retry clears error), `start-tracking-runtime` and `polling-manager` (read-start times passed on), `start-diagnostics-runtime` (dependency check loaded on demand). Round 6 (Donal's decision A, 2 Dec): token logins never auto-tick the team default and the fingerprint is removed (`electron-settings-store`, `sync-default-participant-group`, `default-participant-group-field`, `participant-default-group`); `participant-finish-fence-roster` (real runtime + SQLite: a roster discarded by the Finish fence never makes stale radios eligible); unparsable or credential-bearing default URLs refused; Start Retry refreshes devices (`participant-controls-section`). Rounds 8 to 10 kept failing on races between the Start click and the enrolment write, so Start enrolment was redesigned: the selection is captured at the click with its basis (server URL, login, connection number, selection version), and the mission store creates the mission and adds exactly that selection in one transaction, or refuses the whole Start if the basis is no longer the one last reported; nothing is held or replayed. Tests: `electron-mission-start-selection` (real SQLite: written with the mission, each stale-basis refusal leaves no mission, rollback, IPC boundary), `start-click-snapshot` (rendered picker, real Start handler, real preload and main IPC handlers, real SQLite: radio removed, server switched or ticked group changed during the name check or while the write waits; join while the new mission loads; rosters, refresh and errors during Start not held; unmount), `start-participant-runtime` (selection version changes only when what Start would add changes). Round 11 added: the store also checks the selection against the latest device list the main process itself saw through the Traccar proxy (`tracking-roster-observer`), so a server change is refused even when the renderer's report is queued behind the Start request; the Start transaction retries a busy database; a failure after the commit opens the running mission with a warning; a rename or an empty selection never refuses (`electron-mission-start-selection`, `start-click-snapshot`). The map library loads with the app again (`src/main.tsx`), after the packaged breadcrumb-transport check read 175-207 ms on this branch against 62-99 ms elsewhere. Needs the packaged smoke. Start and participant races that `origin/master` already has are on DON-412. The account-permission cause itself can only be confirmed on the team's server. |
| Map Tools drops into the middle of the map when the "needs a look" list and the mission history banner show (13.8 team report, item 2); open and close Map Tools the same way as Maps (item 3) | DON-381 | DON-368 deliberately started Map Tools below the warnings named on the map so the two never overlapped, and every layout check asserted only "apart and uncovered", never that Map Tools stayed where it was. No check compared Map Tools' position before and after the warnings appeared, and none looked at Maps and Map Tools together. | E2E `map-tools-position.spec.ts` [DON-381] (position against Maps before and after the warnings and the history banner, on a clear map and beside docked Review; open Map Tools apart from every warning; both menus open and close from one toggle that stays in place); unit `drawing-toolbar` (one toggle); team-smoke `team-mission` reads Map Tools' place against Maps in the first mission, before anyone is tracked, and on day 2 (closed, then open with Measure) requires the same place, no overlap with the warnings named on the map, and each of those warnings readable; no warnings on day 2, warnings already at the first reading, or a different map width is recorded as NOT TESTED in the notes, never a pass (unit `team-smoke-map-tools-place`; the reader is run on the real map in `map-tools-position.spec.ts`). The day-one Search Area now folds Map Tools before drawing. Round 2 (Codex): Map Tools, open or closed, never meets a safety alert (map warnings, GPX notice, warning names, alarm): E2E `devices-workspace.spec.ts` [DON-381] at 1180×768 with Review docked, the alarm, a GPX notice and three overlay failures, and the inherited DON-369 assertion no longer accepts an overlap. Round 3 (Codex): the open Maps list never covers a safety alert either (it also did on `origin/master`), and a Map Tools drawing error shows in the map alerts so a shrunk Map Tools cannot clip it: E2E `devices-workspace.spec.ts` [DON-381] same fixture. The smoke closes the docked Mission panel before the baseline and day-two readings so the two are compared on the same full map (proven on the real map in `map-tools-position.spec.ts`), then docks it again before the marker delete. Round 4 (Codex): a Map Tools error stays at the top of the warning list however far it is scrolled, and an open menu always shows at least one choice, the warnings shrinking first: E2E `devices-workspace.spec.ts` [DON-381] (warnings scrolled to the bottom before the error, twice; People docked on a 1280×600 map wider than 820 px). CI on PR #127 (Linux fonts make the warning cards taller): a Measure click in the transparent space beside a narrower warning card was taken by the list and never reached the map (also on `origin/master`); only the cards take clicks now, E2E `map-tools-position.spec.ts` [DON-381], and the Measure layout tests click only where the map is on top, after Measure is armed. Not yet run packaged. |
| No way to remove one measurement, only Clear Measurements for all (13.8 testing, 2 Dec) | DON-407 | Missing feature, not a regression: Measure was built with only Clear all, and its tests and the smoke checked creating and clearing all, never a volunteer wanting to drop one of several. Review of the first fix found a quick second click could land on the next row's Remove as the list moved up. | Unit `start-measurement-runtime` (stable numbers #1, #2…), `measurement-geojson` (numbered map label), `measurement-panel-clear-confirm` (Remove asks first, focus moves on, Clear all never asks about 0) [DON-407]; Unit `layer-catalog-builder` (same #N in Layers), `measurement-escape-key` (Escape on a question keeps the measurement in progress); E2E `measurement.spec.ts` [DON-407] presses Escape on the Remove question and double-clicks Remove on #1 of two, and requires exactly one line and one label for #2 in the map's data and on screen, a marker, a search area and a measurement in progress untouched, then Clear all. Packaged: named hand step in **Team mission scenario**, printed in the `team-mission` hand-step list; no automated packaged phase, because measurements live only in renderer memory (no SQLite, IPC or restart path). |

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

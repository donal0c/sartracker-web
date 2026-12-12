# SAR Tracker Electron 0.1.0-beta.13.8 — team test build

> **Controlled team testing only. Not for live incidents.** Linux x86-64,
> unsigned, no auto-update. Supersedes beta.13.7.

## ⚠ Read first

- **The screen looks different.** When you start a new mission, the side
  panel closes and the map fills the screen; panels open when you ask for
  them, or when a mission warning needs you. Mission Control is the
  **Mission** button at the top left. See "Where things are now" below
  [DON-341, DON-342, DON-368].
- **The map scale was wrong since it was added in beta.8.** The bar showed
  twice the true distance: "1 km" covered only 500 m. It is now correct, and
  is a black-and-white OS-style bar [DON-339, DON-369]. Only the scale bar was
  wrong; positions and grid references were not affected.
- **Breadcrumb dots no longer cut a long trail short.** Before, choosing
  Breadcrumb dots could show only part of a trail once a mission passed
  10,000 positions. Now the trail line stays drawn under the dots. While older
  history is still loading, the tracking line says **Mission history not
  complete yet**. A team tester reported this from the Dublin test [DON-338].
- **Pausing a mission stops new positions coming in until you press Resume.**
  The map does not update while paused. Do not count on positions from the
  paused time being filled in later. **If anyone is still out overnight,
  leave the mission running; do not pause it.**
- **The grid reference in the bar at the bottom of the map is never a
  person's position.** It shows **Map centre** until the pointer first enters
  the map, then **Cursor position** while the pointer is over it; the values
  clear when the pointer leaves. Before, after going to a person on the map,
  the bar put their name next to that reading, which could be read out over
  the radio as their position. The name is gone. For a person's position,
  open **People → All devices**, select them and read **Position**, which
  now gives the Irish Grid reference first; check **Position Time** and
  **Source** too [DON-372, DON-377].
- **The light theme is now the default.** For night use, open **More** and
  press **Theme: Light** to switch to dark [DON-344].

## Before you upgrade

1. Finish any active mission in 13.7 first, as usual.
2. Copy your SAR Tracker data folder (`~/.config/sartracker-web`) if you
   might roll back. 13.8 does not change the mission database version.
3. Install:
   - **AppImage** (PCLinuxOS and other systems): quit 13.7, replace the old
     AppImage file with
     `sartracker-electron-validation_0.1.0-beta.13.8_linux_x86_64.AppImage`,
     make it executable (right-click → Properties → Permissions, or
     `chmod +x`), and start it the way you started 13.7.
   - **.deb** (Ubuntu/Debian):
     `sudo apt install ./sartracker-electron-validation_0.1.0-beta.13.8_linux_amd64.deb`
4. After the first start, check **Settings → Tracking sources → Team default
   group** shows your team's group (for example KMRT).

Verify downloads first: `sha256sum -c SHA256SUMS --ignore-missing` must say
**OK** for each file you downloaded. The AppImage may need `libfuse2`
(`libfuse2t64` on Ubuntu 24.04) and, on Ubuntu, `--no-sandbox`.

## What's new

### Where things are now [DON-341, DON-342, DON-343, DON-368]

- **Start screen.** If a mission was not finished, **Resume** comes first.
  Otherwise **New** asks for a name and the **Roll back time (hours)**. If
  your team default group is set and Traccar lists it, it is already ticked.
  **Check who is ticked before you press Start.** To pick other groups or
  devices, open **Change who's taking part** if it is shown; otherwise the
  **Groups** list is already open, and single devices are under **Add one
  person at a time**.
- **Top bar, from the left:** the **Mission** button (pause, resume, finish,
  add people) with the search clock; the **tracking line** (press it for
  what is wrong and what to do); **People**, **Layers** and **Full map**;
  then **Settings** and **More**.
- **More** holds Review and replay, Diagnostics, Help, Weather and the
  light/dark **Theme** switch.
- **The map has the whole screen after Start.** People, Layers and other
  panels open on the right; **Full map** closes the side panel, and the
  button reads **Show panel** while no panel is open. Review and All devices
  can also sit on the left. The red tracking alarm stays on screen when you
  close a panel. A mission warning can open the Mission panel by itself, and
  after a restart People may already be open. Notices about people joining
  or leaving are in the Mission panel.
- **Adding people during a mission:** Mission → **Change who's taking
  part**, choose the person or group and when their positions should start,
  then press **Add**.
- **All devices** is at the top of the People panel.
- **GPS track files (GPX) and helicopters:** Layers → **Add GPX,
  helicopters**.
- **Maps** and **Map Tools** (draw, measure) are at the top left of the map.
  The scale and the coordinate bar are at the bottom.
- **Settings** is a menu of five parts: Mission defaults, Tracking sources,
  Mapping, Weather links and Advanced. It opens on Tracking sources.
- People no longer opens by itself after Start. The casualty marker is
  larger and stands out above place names.

### Team default group

- Set it once in **Settings → Tracking sources → Team default group**. It is
  ticked for you at Start in every new mission while Traccar lists it, marked
  *team default*. You can untick it under **Change who's taking part**.
- Anyone added to a ticked group in Traccar during a mission appears once
  SAR Tracker next reads the group from Traccar. An amber notice says which
  devices joined which group. Their trail starts from when SAR Tracker first
  saw them in the group, so positions from just before that may be missing.

### Map

- **Correct scale** [DON-339] and a **chequered OS-style scale bar** with
  marks such as 0 / 250 / 500 m [DON-369]. If the app cannot work out the
  scale, it says **Map scale unavailable** instead of drawing a wrong bar.
- **Warnings, the GPX notice and the scale no longer overlap** at the bottom
  of the map [DON-369]. On a small window, an open Map Tools panel can still
  cover part of a tall warning list; close it to read them all.
- **Trail line kept in Breadcrumb dots** [DON-338]. The dots sit on top of
  the trail line; Earlier and Later move only the dots. A trail you have
  hidden in Layers stays hidden.
- **The coordinate bar** shows **Map centre** until the pointer first enters
  the map, then **Cursor position**, and never names a person [DON-372].
- **All devices shows a person's Position as Irish Grid first**, large, with
  latitude and longitude beneath (press **Full width** if the panel is
  docked). Outside Ireland it says **Outside Ireland**; with no usable
  position, **No position** or **Position unreadable**. Very rarely, at the
  edge of Ireland, it says **Irish Grid unavailable** and still gives
  latitude and longitude. It never makes up a grid reference [DON-377].
- **Coordinate converter** [DON-351]: changing any box clears the old
  result, so **Go To Location** and **Create Marker Here** can no longer use
  an old position. East Co. Down (Ards Peninsula, Portaferry, Copeland
  Islands) is no longer refused as "Outside Ireland".

### GPS track files (GPX)

- **A watched folder is remembered after a restart** [DON-337]. Reopening
  the mission says *Resumed watching N folders saved for this mission*, and
  files dropped in while the app was closed are imported at once. If the
  folder cannot be opened (a USB stick unplugged), a red line names it.
- **Imported tracks are drawn, up to 512** [DON-350]. If not all of them can
  be drawn, the map says *Map shows X of Y imported GPX tracks* and names the
  first few left out. If the map cannot be refreshed it says **GPX map not
  refreshed**, and older tracks may still be on screen.
- Watched folders of up to 1,000 files work. Unchanged files are not imported
  again. A stalled import is stopped, and where the app can tell, it says
  how many files were saved before it stopped [DON-350].

### Tracking warnings you can trust

- The tracking line and People **never say healthy while positions are out
  of date**. People shows **Out of date** or **Last known** with the
  position's age; All devices shows **Stale** [M-20, M-21, M-22].
- **MAP NOT UPDATING** (red) appears if the map stops taking in new
  positions, so old dots never look live [DON-357].
- **LIVE REFRESH SUSPENDED** appears if new positions cannot be saved fast
  enough and live updates stop to protect the record [DON-349].
- A position timed more than 2 minutes ahead of the laptop clock is not
  shown as live: **FIX TIME AHEAD OF THIS LAPTOP**. Check the laptop's clock
  and the tracker's time zone [DON-349].
- **One unknown device no longer loses everyone else's positions.** The
  others are saved and the refused ones are reported [M-34].
- **Re-enter password** in the top bar appears when the saved tracking
  password cannot be read; the tracking details say what to do and have a
  button to open Settings [DON-353].
- **TRACKING NOT CONNECTED** (red, with a strip across the map) appears when
  a mission is running but tracking was never connected, for example because
  Auto-connect is off or no server is set up. Any dots on the map are old
  positions. Before, this was a quiet grey line. To fix it, open **Settings →
  Tracking sources** (or click the line, then **Open Settings: Tracking
  sources**) and press **Save, Connect & Close**. A paused mission still says
  **MISSION PAUSED** and also tells you to connect [DON-375].
- **Not-moving warnings off:** while a mission is running and tracking is
  connected, if someone has a live position but fewer than two positions
  saved in their trail for 2 minutes or two refreshes, whichever is longer, the tracking line shows amber **1 not-moving off** (or 2,
  3…). Click it for the possible cause: history not fetched, positions not
  saved, or position times not verified. **Until it clears, check on those
  people by radio**: the app cannot tell you if they stop moving. The grey
  "Stationary check unavailable" on each row is gone [DON-384].
- While paused, the People badge counts only people with a problem of their
  own; the red MISSION PAUSED strip covers everyone else [DON-356].
- **History incomplete no longer flashes after every refresh.** Drawing each
  refresh's new positions on the trail is routine and raises no warning. If
  the same part of the history is held up for 3 minutes, the coverage panel
  says what is held up and offers **Fetch participant history** or **Retry**.
  **History not loaded** keeps its reason until a later load has drawn and
  checked the trail [DON-389].

### People and finishing

- **Remove asks first.** In **Mission → Change who's taking part**,
  **Remove** now asks how many people will stop being recorded, with
  **Remove** or **Keep**. Anyone still covered by another group or their own
  row is not counted and stays on the map; if the app is sure nobody would
  stop, it says **No one stops being tracked**. If it cannot be sure of a
  group's count, it says **at least N**, or **number of people not known**
  [DON-373].
- **Removed people leave the live map at once**, with their trail, People
  count and warnings, even while tracking is down. Their saved track stays in
  the mission record and Review. In **Breadcrumb dots** mode their saved dots
  can still show: switch to **People → All devices → Breadcrumb Display →
  Solid line** [DON-374].
- **Changing to a different Traccar server clears the old server's live
  positions** from the map until the new server answers, because the same
  device can be a different person there [DON-374].
- **Finish refused while earlier tracks are still downloading** now says so
  plainly ("still fetching earlier tracks for 1 person", "N people" or "some
  people") with a **Try again** button. Try again asks for the missing tracks
  straight away (or says why it cannot start); it never finishes the
  mission. When the dialog says the tracks have loaded or may have finished
  loading, press **Confirm Finish** again. After a restart, if
  **Finish it, start new** is refused, choose **Resume** so the tracks can
  load [DON-376].

### Crashes, hangs and saving

- **If the map window crashes, it normally reopens by itself** with a notice
  to check tracking is live. If it keeps crashing, or the app cannot safely
  record what was waiting to be saved, it says so and does not restart. The
  AppImage now restarts itself after a serious fault [M-45, M-46].
- **A hung window no longer stops you closing.** If the window does not
  respond 15 seconds after you try to close it, you see **SAR Tracker is not
  responding** with **Wait** or **Close now**. **Close now** may leave the
  last unsaved positions marked as possibly missing [M-48].
- **A blank window at start** now shows a message to reinstall instead
  [DON-354].
- **Damaged settings are set aside, not lost.** The app starts with default
  settings and says the saved ones were damaged. Re-enter the tracking
  connection and check your team default group, maps and weather links, then
  press **Save, Connect & Close**. The damaged file is kept [M-47].
- **Backups pause when the disk is nearly full** instead of filling it: you
  see **Disk nearly full: mission backup paused**, and the last good backup
  is kept. A damaged copy is never saved over the last good backup
  [M-42, M-44].
- **Saving Settings no longer stops tracking without asking**
  ("Stop Tracking and Save") [DON-352].
- **Marker treatment updates:** text typed in **New Treatment Update** is
  added to the log when you press **Save**, and closing a marker with unsaved
  changes asks first [DON-348].
- Photos attached to markers are saved safely before they are recorded [M-41].
- A mission carried over from an older version can now be finished, once its
  missing history has downloaded [M-26].
- Weather links open again (**More → Weather**) [DON-340].
- The Tools panel no longer jumps while it loads [DON-355].

## Please test

1. **Find your way around:** start, pause, resume and finish a mission
   using only the new screen. Tell us anything you could not find.
2. **Team default group:** check it is ticked at Start. With a mission
   running, add someone to the group in Traccar; they should appear with an
   amber "joined" notice.
3. **Scale bar:** on Discovery and OpenTopoMap, compare the bar with a
   distance you know (for example two grid lines 1 km apart).
4. **Watched GPX folder:** watch a folder, quit, drop a new file in, restart
   and reopen the mission. The file should import by itself.
5. **Long trails:** on a long mission, switch between Solid line and
   Breadcrumb dots. The whole trail should stay on the map.
6. **People and finishing:** in **Mission → Change who's taking part**,
   press **Remove** on a person, then **Keep**; then remove them for real.
   They should leave the map straight away. Press **Mission → Finish →
   Confirm Finish** while earlier tracks are still loading and press
   **Try again**; the mission should stay running.
7. **Positions:** in **People**, click a person's name to go to them, then
   move the pointer onto the map: the bottom bar should say **Cursor
   position** and show no name. Their card in **People → All devices** should
   show their Irish Grid reference first.
8. **Light and dark:** try **More → Theme** in daylight and at night.
9. Report problems with a support bundle (More → Diagnostics → Export Support
   Bundle).

## Known issues

- **Under very heavy, long tracking load the app can briefly freeze** (up to
  about a third of a second at a time). Seen in the 13.7 5-day accelerated
  test with 32 devices; every position was stored exactly. If it ever stops
  responding for more than a couple of seconds, export a support bundle and
  tell us [DON-312, DON-313].
- **Positions are not recorded while a mission is paused** (see Read first).
  Leave the mission running if anyone is still out overnight. Named days for
  multi-day missions are planned [DON-100].
- **The 1 km grid shows on the online Discovery map but not on the offline
  Reeks map.** The offline map was made without the grid lines. A switchable
  grid is planned [DON-346].
- **The online Premium Basemap may not load** (the server refuses it). Use
  Discovery or another map [DON-346].
- **Replay can fall to the error screen if the map's graphics reset** while
  it is loading a time or a layer is switched. This is rare and older than
  13.8; mission data is not affected. Restart the app and reopen Replay
  [DON-388].
- **Replay does not show history at times before it was fetched**
  [DON-293]: history brought in by the roll back time, or by adding a device
  with "Mission start", appears in Replay only from the moment it was fetched.
- **MAP NOT UPDATING can occasionally stay up after the map has caught up.**
  If every position on the map looks current but the warning stays, pan or
  zoom the map a little; it should clear. If it does not, treat it as real
  and check people by radio [DON-391].
- **Quitting can take 10–15 seconds**, longer if a backup is running. Wait
  for the window to close before starting it again.
- **Hidden GPX tracks:** we still need the affected GPX files to find why
  some 13.5 imports were hidden; each track says whether it is on the map and
  why [DON-319].
- **In Breadcrumb dots mode, a removed person's saved dots can still show**
  on the live map, also after changing Traccar server. Use **People → All
  devices → Breadcrumb Display → Solid line** [DON-374].
- **A typed grid reference can show its last figure 1 m low** on screen
  (for example, you enter V 80962 80489 and it shows V 80961 80488). The
  stored position is correct; only the display is affected [DON-393].
- **A photo attached to a marker cannot be opened from the marker yet.** It
  is saved with the mission [DON-394].
- **Weather shows as "WX" in the More menu.** It works as normal [DON-397].
- Most pictures in the Help manual still show the old dark screens.
- Not yet tested on PCLinuxOS by us [DON-298]. AppImage on Ubuntu may need
  `--no-sandbox`.

## Rollback

Quit the app, remove it (`sudo apt remove sartracker-web`, or
delete the AppImage) and reinstall 13.7. 13.8 uses the same mission database
version as 13.7; if 13.7 refuses the data folder, restore the copy you made before
upgrading. Watched GPX folders saved by 13.8 are not used by 13.7; add them
again there. Never delete mission data; capture diagnostics first.

## Regression provenance

- Classification: Regression correction
- Linear issue: [DON-338](https://linear.app/donal-oc/issue/DON-338)
- Affected release(s): 0.1.0-beta.12.10 through 0.1.0-beta.13.7
- Last known good: unknown — no earlier build is recorded drawing a trail of
  more than 10,000 positions whole in Breadcrumb dots; the investigation found
  the August report (SAR-FIELD-002) was never fixed, only reworded
- First known bad: 0.1.0-beta.12.10 (the 10,000-position dot page arrived
  with source-exact dots, 63474fa7, DON-260)
- Root cause: in Breadcrumb dots mode the map removed the trail line and drew
  one page of the newest 10,000 positions, shared across the selected devices;
  Earlier and Later swapped one page for another, and the choice was
  remembered across restarts. DON-295 (13.5) widened which devices used that
  page, so the limit arrived sooner.
- Escape analysis: no test or fixture had more than 10,000 positions on one
  device (largest 9,600); a contract test pinned the 10,000-dot page as
  correct; the August report was treated as wording and got no register line
  or scale check.
- Before/after evidence: real-store unit test with one device and 12,000
  positions — before, Breadcrumb dots left 2,000 positions off the map and
  Earlier left 10,000 off; after, none. Team-smoke `don-338-whole-trail`
  (25,000 positions, one device) and `don-338-many-devices` (156,960
  positions, 34 devices) PASS on a local unsigned macOS package with
  synthetic data (PR 66, 21 Nov).
- Regression gate: unit `don-338-whole-trail-with-breadcrumb-dots`,
  `don-338-field-scale-trails`, `don-338-many-device-dots`; team-smoke
  `don-338-whole-trail` and `don-338-many-devices`, which fail naming any
  stored stretch not on the drawn trail.
- Remaining uncertainty: both phases PASS on the installed CI-built 5d088190
  artifact (see the results below); not checked with field data; we
  have not confirmed the tester's screen was on Breadcrumb dots; open
  decisions are listed on DON-338.

Also corrected before release: DON-367 (Regression). A diagnostics change made
for DON-338 (d3c0f687, never in a released build) made late positions stall
after a restart under heavy load; fixed in PR 101 and caught by the packaged
soak. Also DON-389 (Regression, found in the 13.8 release smoke on the
first 13.8 build, d277ed11, never given to the team): the DON-338 trail
coverage reported "History incomplete" after every 30 s tracking refresh,
on up to half the time, while the Mission panel said history complete. Root
cause: routine catch-up of the newest positions was treated as missing
history. Fixed in PR 120.
Regression gate: unit `don-389-coverage-attention` and
`coverage-status-panel`, and the history-warning measurement rerun on this
build (results below). Also DON-390 (found by review of the DON-357 alarm
test, which flaked in CI on that fix): MAP NOT UPDATING could clear while a
map tile still showed a position the app had replaced, because a late tile
answer built from older data overwrote a newer one. The alarm now clears only
once no tile answer is still out and every visible tile has been reloaded from
the newest data. Fixed in PR 121; the tag was moved to that build, 3ff98a3a. Also
DON-392 (found in the 13.8 installed hand check on 3ff98a3a): the open Maps
menu ran past its panel and under Map Tools. It came in with the 13.8
simplified workspace (DON-341, d2598e1e), which no team build has had, so it
is not a team-facing regression. CSS-only fix in PR 122; the tag was moved to
5d088190. Gate: Chromium `simplified-workspace` (no menu row ends past the
panel) and `official-map-qualification` (on a short window the menu scrolls
and Check View stays reachable).
Gate: unit `tracking-tile-requests` and `tracking-source-update-watch`, and
the Chromium `tracking-map-update-failure` test, which holds older tile
answers back in both orders. Known limit, DON-391: if MapLibre cancels a tile
mid-parse, the alarm can stay up after the map has recovered; panning or
zooming clears it. It fails loud, never silent. Not regressions: DON-339 (the scale has been wrong since it was added in
0.1.0-beta.8, DON-195) and DON-337 (long-standing, per its Linear issue).

The DON-371 screen fixes (DON-372 to DON-377 and DON-384) came from our own
review of the 13.8 screens, not from team reports or earlier releases, so
they are not regressions.

Team reports also corrected here: DON-338 (team testers, Dublin test, about
7 Nov), DON-339 (team, SARNOV 8) and DON-340 (team, Nov). Each carries its
escape note and register line. DON-337 (found in the 13.7 hand check) has its
register line.

## Owner-approved exceptions

One row per NOT TESTED check, with Donal's decision.

Applies to: `electron-v0.1.0-beta.13.8`
Approved AppImage SHA-256: `d890c4261f1993ab2907d656ca70dcfbf9328b47e58ca0b046c5a7a5dbd6aa0e`
Approved .deb SHA-256: `89c39f6fa01549eb00eb5d3ef631a7050d534a99dc5171fb17590e6b9ae5ecec`

| Check | Result | Severity | Exposure and workaround | Approved by | Approval reference | Follow-up |
| --- | --- | --- | --- | --- | --- | --- |
| Team mission scenario | NOT TESTED | Ship with known issue | Only the "Try again" button after "Can't finish yet" was not pressed in the packaged app, because history completed within 20 s; the refusal itself was seen, and the retry is covered by unit tests. If Try again does not work, wait for history to complete and press Finish again. | Donal | Chat approval, 1 Dec 2026: "Yes, approved, publish it." | Exercise Try again on the next team build. |

## Release checklist results

Run on 30 Nov and 1 Dec 2026 on the Ubuntu test box against the exact
CI artifacts from run 46502021875 (tag moved to 5d088190), team-smoke tool
commit d277ed11. Every run used `--ignore-gpu-blocklist` (test-box accommodation,
DON-288), except `no-gpu-flag`. Results: PASS, FAIL or NOT TESTED. No row may
be NOT APPLICABLE.

The first build of this tag (d277ed11, run 46242381740) was withdrawn for
DON-389 with Donal's approval to rebuild and retag. Its release run attempt 1
failed the packaged soak at 202.35 ms main-loop maximum on launch 2, against
the 200 ms limit; Donal approved a rerun and attempt 2 passed every job. It
did not reproduce; recorded as a timing outlier (Backlog). The second build
(3d09c254, run 46369502159) was withdrawn for DON-390 under the same
approval ("Fix it in 13.8"); it was never given to the team. The third build
(3ff98a3a, run 46412111196) passed the automated smoke and the hand checks;
it was withdrawn for DON-392 with Donal's approval to fix, rebuild and move
the tag. It was never given to the team.

**Carried forward from 3ff98a3a (Donal, 30 Nov).** The fix is CSS only. A
file-by-file package diff of the two .deb payloads and of every app.asar entry
shows: 138 of 140 payload files identical; in app.asar, 3,965 entries identical,
the stylesheet gains only the DON-392 rules, `index.html` changes only the two
asset names, the entry script is byte-identical apart from the build ID
(`…sha.3ff98a3a…` to `…sha.5d088190…`), and the package changelog changes
only its date. Both AppImages carry the same app.asar as their .deb, and their
other 143 files are identical. Hand-check results below were taken on
3ff98a3a and carried forward on that evidence; the automated team-smoke is
re-run on the 5d088190 artifacts.

**History warning measurement [DON-389]: PASS.** 20-minute live mock mission (three walkers) on the installed build: "History incomplete" shown in 0 of 2,359 half-second samples (0%). On the withdrawn d277ed11 build it was on up to half the time.

**Re-run on 5d088190 (1 Dec, Ubuntu box).** The .deb was installed (app.asar
matches the 5d088190 package) and the full automated team-smoke re-run with
tool d277ed11: row results identical to the 3ff98a3a run, 0 FAIL. The
team-smoke evidence below is from this run.

**Maps menu [DON-392]: PASS.** By hand on the installed 5d088190 build: the
open Maps menu's rows, NOT CONFIGURED labels and Check View sit inside the
panel, Map Tools sits beside it without overlap, and the menu ends above the
coordinate bar.

| Check | Result | Evidence |
| --- | --- | --- |
| CI release run | PASS | Run 46502021875 on 5d088190: Gates, Bundle, Launch smoke, Draft + SHA256SUMS and Summary all green. |
| AppImage SHA-256 | PASS | `sartracker-electron-validation_0.1.0-beta.13.8_linux_x86_64.AppImage` `d890c4261f1993ab2907d656ca70dcfbf9328b47e58ca0b046c5a7a5dbd6aa0e`, downloaded from the run 46502021875 draft; matches SHA256SUMS on the Mac and the test box. |
| .deb SHA-256 | PASS | `sartracker-electron-validation_0.1.0-beta.13.8_linux_amd64.deb` `89c39f6fa01549eb00eb5d3ef631a7050d534a99dc5171fb17590e6b9ae5ecec`, downloaded from the same draft; matches SHA256SUMS on the Mac and the test box. |
| Installed .deb payload | PASS | team-smoke `installed-payload`: 0.1.0~beta.13.8 installed, `dpkg -V` clean, 140/140 payload files byte-identical. |
| Startup with bad stored credential | PASS | team-smoke `bad-credential`: shell reached; Re-enter password, Open Settings and in-mission alarm shown. |
| Corrupt or newer database refused | PASS | team-smoke `database-refusal`: newer schema refused with "SAR Tracker could not start". |
| Unwritable profile shows an error | PASS | team-smoke `unwritable-profile`. |
| Duplicate launch | PASS | team-smoke `duplicate-launch`: second instance exited without a window; first kept its active mission. |
| Upgrade from the team's current release | PASS | team-smoke `upgrade` from a 13.7 profile: missions, markers, drawings and fixes row-for-row equal; active mission held paused for Resume. |
| Mission lifecycle and crash recovery | PASS | team-smoke `lifecycle` automated steps passed (pause, SIGKILL, renderer crash, graceful quit). Hand: closing with the window X and reopening showed no false shutdown or history warning; after a renderer crash during a running mission the "SAR Tracker map window reopened" popup appeared and the mission resumed. |
| Tracking matches provider exactly | PASS | team-smoke `tracking` (64 stored fixes, 0 differ) and `controls` (walkers kept recording live through every hide and view change). |
| Provider outage warning and backfill | PASS | team-smoke `outage`: TRACKING LOST shown; held fixes arrived on release; the other walker kept recording. |
| Live Traccar | PASS | team-smoke `live-traccar`: 2676/2676 provider positions for the approved device stored exactly (48 h roll back). |
| Coordinate conversion and rejection | PASS | team-smoke `coordinates`: DD, DMS and Irish Grid round trips; bad input rejected. |
| Markers, attachments and GPX import | PASS | team-smoke `markers-gpx` automated steps passed (markers stored, photo byte-identical). Hand: a 30-point GPX imported through the native file picker drew at once; a GPX dropped into a watched folder imported without a restart, and after relaunch the app said "Resumed watching 1 folder" with both tracks on the map [DON-319]. Found in passing, both Known issues: a typed grid reference shows its last figure 1 m low [DON-393]; an attached photo cannot be opened from the marker [DON-394]. |
| Replay, basemaps and layers | PASS | team-smoke `replay-basemaps` automated steps passed; basemap and replay screenshots show rendered tiles. Hand: on Discovery, 10 km on the scale bar measured 9.94 km of Irish Grid (9.92 km great-circle), within 1% [DON-339]. |
| Encrypted archive create and reopen | PASS | team-smoke `archive` and `crash-archive`: archived with passphrase and recovery code, reopened read-only, wrong passphrase refused. |
| Settings, secrets and support bundle | PASS | team-smoke `settings-support`: settings persisted, secret empty after restart, support bundle clean. `don-343-settings-weather` automated steps passed; hand: a saved Met Éireann link opened met.ie in the system browser [DON-340]. |
| Team mission scenario | NOT TESTED | team-smoke `team-mission` (9788 fixes across 19 devices equal the provider), `team-group-refresh` PASS and `team-workflow` automated steps passed; screenshots show tracks, stale and not-moving markers. Hand, wave-1 on the live server: the position bar never names a person and the device card leads with Irish Grid [DON-372, DON-377]; Finish while history loads is refused with "Can't finish yet… Try again" [DON-376]; Remove takes the dot off at once, keeps the trail and all 3,524 breadcrumbs in Review [DON-373, DON-374]. Not exercised: pressing Try again, because history completed within 20 s; the retry is covered by unit tests only. |
| Large mission opens responsive | PASS | Hand, installed 5d088190 build, synthetic 34-device mission (156,960 fixes): Resume reached the running map in about 3 s; mission history reached "All mission history shown" within a minute; the 34 trails drew; zoom and Breadcrumb dots Earlier responded at once. team-smoke `don-338-many-devices` PASS (all 156,960 fixes on the drawn trail) and `don-338-whole-trail` PASS (25,000 fixes). |
| Packaged soak | PASS | CI packaged soak in run 46502021875: 6/6 batches, 8664/8664 positions, main-loop max 47.1 ms. Overnight installed soak: not run for this build. |
| Strict responsiveness (<200 ms) | PASS | Strict responsiveness step in the run 46502021875 Gates job. |
| Offline map package | PASS | team-smoke `offline-map`: team package imported, ready and still the map after restart; Discovery Topo screenshots before and after restart show rendered tiles. |

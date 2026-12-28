# SAR Tracker 0.1.0-beta.13.9 — team test build

> **For controlled team exercises only. Do not use for live incidents.** Linux x86-64.
> This unsigned release replaces 13.8. Updates are manual.

You can now bring your own Discovery map into SAR Tracker, unplug the drive and check the area you plan to search. Set it up before travelling. The map is private to your team and stays on your computer.

## Read before starting a mission

- **Check the people selected before pressing Start.** After upgrading, choose your **Team default group** again in **Settings → Tracking sources** if you sign in with a username. With a token, tick the group at every Start. Select participants before Start to bring in their earlier positions from your chosen start time.
- **A dashed line means the route is unknown.** Always check the recorded dots before counting ground as searched.
- **Pausing stops live updates.** Leave the mission running while people are still out. If earlier tracks are missing, keep the mission open, restore the connection and retry. Finish still requires complete history.
- **Treat what3words as unavailable until the online key test succeeds.** Ask for a grid reference or GPS reading instead. The coordinate converter works offline.

## Before you upgrade

1. Upgrade between exercises. Quit the app and back up the entire `~/.config/sartracker-web` folder, including its mission data. Keep the original map file separately.
2. Download `SHA256SUMS` and your chosen installer into the same folder. Run `sha256sum -c SHA256SUMS --ignore-missing`. Check that your installer is listed as **OK** before continuing.
3. On Ubuntu, install the recommended package with `sudo apt install ./sartracker-electron-validation_0.1.0-beta.13.9_linux_amd64.deb`. For the portable version, make the downloaded AppImage executable and open it. It may need `libfuse2` or `libfuse2t64` on Ubuntu 24.04.
4. Open SAR Tracker and check a previous exercise, a marker and a recorded trail before creating a new one.

## Prepare a Discovery map once

**1. Choose the file.** On the desktop, open **Settings → Mapping → Add Discovery map**. Choose one licensed, north-up ITM colour GeoTIFF (`.tif` or `.tiff`) with built-in positioning. Save any tracking login changes first. Offline use needs no online source. If you already have a compatible `.mbtiles` package, choose it here and go to step 3 after it copies.

**2. Check the sample and the space available.** Confirm the location and that the sample shows the detailed map you bought. A relief or slope file can have the same outline. The solid outline includes blank areas. The dashed outline, when present, shows the installed area. Press **Prepare Discovery offline** and leave the drive connected. A large map can take a long time. Use **Cancel import** if you need to stop.

![Add Discovery map, preview and storage estimate for a small fictional training map](https://raw.githubusercontent.com/donal0c/sartracker-web/electron-v0.1.0-beta.13.9/public/manual/assets/settings-mapping.png)

*These screenshots use a tiny invented map. Your area, storage requirement and warnings will be different.*

**3. Compare before saving.** The new copy is marked **Pending**. **Save & Close** replaces the previous offline Discovery map. A smaller map can cost you coverage. If in doubt, remove the pending copy to keep what you had.

![Pending Discovery copy before saving](https://raw.githubusercontent.com/donal0c/sartracker-web/electron-v0.1.0-beta.13.9/public/manual/assets/discovery-pending.png)

**4. Check it offline.** Quit, disconnect the drive and network, reopen and check **Settings → Mapping → Official offline packages**. **Ready** confirms installation. In **Maps**, select **Discovery Topo**, move to the search area, zoom in and press **Check View**. Check the surrounding approaches and edges too. Inspect any blank areas against a known map. Turn on **Irish Grid · 1 km (offline)** to check familiar landmarks.

![The saved example showing Ready and a reminder to check the destination](https://raw.githubusercontent.com/donal0c/sartracker-web/electron-v0.1.0-beta.13.9/public/manual/assets/discovery-ready.png)

The first check can be slow. On supported Linux storage the app can reuse an unchanged file check for up to five minutes. It still checks the tiles for each view. Repeat **Check View** after panning or zooming. A pass at one location or zoom says nothing about another.

## What else to try

- **Follow a team.** In People, open the person's card for their Irish Grid and last contact. Zoom keeps the device list on the right. Check the Tracking panel for delayed or missing positions. [DON-386, DON-405, DON-413]
- **Switch between dots and lines.** Dots show recorded positions without a line underneath. Lines retain more detail around bends on long tracks. A gap of at least 20 minutes and more than 25 metres gets a dash. Pauses and separate outings leave a break. [DON-409, DON-414, DON-400]
- **Record a find.** Right-click empty ground to start a marker. A normal click leaves the map clear. Reopen a marker entered by grid reference and check its last digit. Verify saved attachments, GPX tracks and search areas after restarting. [DON-387, DON-393, DON-394]
- **Review a long exercise.** Rename an outing, replay an earlier stretch, return to live tracking, then finish and reopen a test archive. Check the original times and tracks. Review older magnetic bearings independently. The app preserves existing drawings as recorded. [DON-399, DON-417, DON-431]
- **Open the weather sites.** In **Settings → Weather links**, add **Met Éireann** with `met.ie` and **Yr** with `yr.no`. Choose **Save & Close**, restart SAR Tracker, then use **More → Weather** to check that each site loads in the system browser. [DON-397]

[Read the operator manual](https://sartracker-web.vercel.app/manual/index.html). If anything goes wrong, note the time and steps and use **Diagnostics → Export Support Bundle**. Before sharing privately, review the bundle and remove secrets and unnecessary personal, location and map details. If you cannot check it safely, keep it local. Keep maps, passwords, keys and incident details out of public reports.

## Known issues and limits

- **what3words needs internet and an account with conversion access and quota.** In **Settings → Mapping**, use **Test active key online** with a team-approved key. This sends one public example. Saving requires an unlocked Linux keyring and `secret-tool`. **Use until quit** is temporary. Confirm a location independently before using it. [DON-403]
- **One Discovery file at a time.** Ask the supplier for one suitable file if you received an archive of separate sheets. EastWest maps and automatic sheet joining are outside this release. Keep a second way to check a location.
- **Multi-day viewing is unchanged.** Use named outings for earlier tracks. There is no single day switch for clues and search areas.

## Rollback

Quit and keep a separate copy of the newer profile and diagnostics. Remove the installed package with `sudo apt remove sartracker-web` or set the AppImage aside. Reinstall [13.8](https://github.com/donal0c/sartracker-web/releases/tag/electron-v0.1.0-beta.13.8) and restore the pre-upgrade copy before opening it. Older versions can refuse a newer database. Keep both copies so you retain exercises recorded since upgrading.

## Regression provenance

- Classification: Regression correction
- Linear issue: [DON-414](https://linear.app/donal-oc/issue/DON-414)
- Affected release(s): 0.1.0-beta.13.8 confirmed. Earlier versions were not isolated.
- Last known good: Unknown. Earlier checks did not isolate the live line or count the older dots independently.
- First known bad: 0.1.0-beta.13.8 in the reported exercise.
- Root cause: To keep a line within the device point limit the old display widened a spatial grid until it lost bends. Dots were limited to the newest 10,000 fixes across devices.
- Escape analysis: A quiet stop did not exercise bends after long stationary periods. A line could satisfy a trail check even when dots were missing.
- Before/after evidence: The old map dropped earlier dots beyond 10,000. The 34-device replay of stored positions now checks all 156,960 coordinates including repeats. The new three-day synthetic line test requires moving legs within 25 metres of the corresponding recorded path for that fixture.
- Regression gate: long-mission-trail unit and Chromium checks, packaged long-trail-bends, don-338-whole-trail and don-338-many-devices. The last two inspect dots on their own before and after Earlier.
- Remaining uncertainty: A line between fixes is an approximation. Synthetic tests cannot establish the route a person travelled between reports.

## Release checklist results

Draft for the exact tagged installers. Complete before distribution.

| Check | Result | Evidence |
| --- | --- | --- |
| CI release run | TODO | TODO |
| AppImage SHA-256 | TODO | TODO |
| .deb SHA-256 | TODO | TODO |
| Installed .deb payload | TODO | TODO |
| Startup with bad stored credential | TODO | TODO |
| Corrupt or newer database refused | TODO | TODO |
| Unwritable profile shows an error | TODO | TODO |
| Duplicate launch | TODO | TODO |
| Upgrade from the team's current release | TODO | TODO |
| Mission lifecycle and crash recovery | TODO | TODO |
| Tracking matches provider exactly | TODO | TODO |
| Provider outage warning and backfill | TODO | TODO |
| Live Traccar | TODO | TODO |
| Coordinate conversion and rejection | TODO | TODO |
| Markers, attachments and GPX import | TODO | TODO |
| Replay, basemaps and layers | TODO | TODO |
| Encrypted archive create and reopen | TODO | TODO |
| Settings, secrets and support bundle | TODO | TODO |
| Team mission scenario | TODO | TODO |
| Large mission opens responsive | TODO | TODO |
| Packaged soak | TODO | TODO |
| Strict responsiveness (<200 ms) | TODO | TODO |
| Offline map package | TODO | TODO |

# SAR Tracker

SAR Tracker is a desktop map for search and rescue coordinators. Follow teams in the hills, mark clues as calls come in and see which areas still need attention. It’s being developed with feedback from Kerry Mountain Rescue.

**[Try the browser demo](https://sartracker-web.vercel.app/?missionHarness=1&missionModel=1&coverage=1)** · [Read the operator manual](https://sartracker-web.vercel.app/manual/index.html) · [Desktop beta releases](https://github.com/donal0c/sartracker-web/releases)

[![Simulated search in the Reeks with three team tracks, an assigned search area and a casualty marker](.github/screenshots/map-with-markup.jpg)](https://sartracker-web.vercel.app/?missionHarness=1&missionModel=1&coverage=1)

*An exercise in MacGillycuddy’s Reeks. All teams, tracks and incident details shown here are simulated.*

## Try a search in a minute

1. Open the [demo](https://sartracker-web.vercel.app/?missionHarness=1&missionModel=1&coverage=1) on a laptop or desktop. In **New mission**, enter **Training** and select **Start**. You can leave the team list empty.
2. Right-click a point on the map, choose **Clue** and give it a name. Save it, then open **Layers** to find it again.
3. Open **Map tools** and choose **Measure**. Click two points to check the distance and bearing between them.

The demo starts with a blank mission. **Tracking not connected** is expected. The example tracks below come from a simulated exercise. The demo keeps mission data in your browser tab for the session. Use fictional details only.

> **Beta for controlled testing.** Keep live incidents, personal information and tracking credentials out of the public demo.

## From the first call to the debrief

| Choose who’s out | Follow the teams |
| --- | --- |
| ![New mission with a team and an individual selected](.github/screenshots/start-new-mission.png) | ![Device list with last report, trail style and Zoom controls](.github/screenshots/devices-workspace.png) |
| Select a group or individual devices. If a team left before the mission was opened, bring in its earlier positions. | Check when each device last reported and zoom to a team. Switch between dots and lines. Dashes mark gaps where the route is unknown. |

| Take a grid reference over the radio | Check coordinates |
| --- | --- |
| ![Placing a marker at an Irish Grid reference](.github/screenshots/marker-at-grid.png) | ![Converting latitude and longitude to Irish Grid](.github/screenshots/coordinate-converter.png) |
| Enter an Irish Grid reference to place a marker, or right-click the map to record a clue, hazard or casualty. | Convert between Irish Grid, decimal degrees and degrees, minutes and seconds. Copy the result or go straight to the location. |

| Plan the next search | Review what was known |
| --- | --- |
| ![Distance and bearing measured on a topographic map](.github/screenshots/measurement.jpg) | ![Read-only replay beside the mission map](.github/screenshots/review-replay.jpg) |
| Measure a bearing and distance, draw a search area and assign it to a team. | Pick a time to review recorded positions and map annotations alongside the current mission. A track alone can’t establish that an area was fully searched. |

## Desktop app and maps

The standalone Electron app runs without QGIS. It connects to a team’s Traccar server and saves mission records locally in SQLite. It also supports GPX overlays, mission recovery and local map packages. The [operator manual](https://sartracker-web.vercel.app/manual/index.html) covers setup, tracking, review and archiving.

The demo uses online maps. Teams arrange access to licensed mapping separately. No private map packages are included here.

Map credits for the screenshots · Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), SRTM · Map style © [OpenTopoMap](https://opentopomap.org/) ([CC BY-SA](https://creativecommons.org/licenses/by-sa/3.0/)).

## Run locally

The interface uses React, TypeScript, Vite and MapLibre GL JS. Use Node.js 22 and npm.

```sh
npm ci
npm run dev
```

Open the [local browser demo](http://127.0.0.1:1420/?missionHarness=1&missionModel=1&coverage=1). The public site selects browser mode automatically at the root address. Local development needs the full link.

<details>
<summary>Build and test</summary>

```sh
npm run lint
npm run build
npm test
npx playwright install chromium
npm run test:e2e:chromium
```

Playwright starts its own Vite server by default. Give each checkout a different
port when running tests at the same time:

```bash
SAR_PLAYWRIGHT_PORT=1421 npm run test:e2e:chromium
```

The default port is 1420. Train C, WAR-06 and WAR-11 use 1435, 1437 and 1433
by default. When Playwright starts its own server, an occupied port stops the
run before tests.

To deliberately reuse a server for the standard config, start Vite from the
same checkout and set `SAR_PLAYWRIGHT_REUSE_SERVER=1` for the test command.
Playwright trusts the listener on that port. If you chose a different port,
use it for both commands. The specialised suites and qualification runner
always start their own server.

Run `node --test scripts/test-playwright-isolation.mjs` to check concurrent
checkout ports and collisions without opening a browser.

</details>

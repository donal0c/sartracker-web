# team-smoke

Runs the automatable rows of the [release checklist](../../docs/release-checklist.md)
against an exact, already-built release artifact and prints the release-note
table. It never builds the app. The product is identified by artifact SHA-256;
the tool's own git commit is recorded separately, so a tool fix is re-run
against the same bytes.

## Run on the Ubuntu test box

```sh
npm ci                                     # tool checkout; any reviewed commit
gh release download electron-v<version> --dir ~/rc   # exact draft assets
sudo apt install ./rc/*.deb                # needed for the installed-payload check
node scripts/team-smoke/run.mjs \
  --deb ~/rc/*.deb --appimage ~/rc/*.AppImage --sha256sums ~/rc/SHA256SUMS \
  --previous-profile <copy of a profile made by the team's current release> \
  --map-package <the Discovery .mbtiles the team actually holds> \
  --out ~/smoke-<version>
```

- Tests the installed `.deb` by default; pass `--app <file>` (and
  `--app-arg --no-sandbox` for an AppImage) to test something else.
- If Chromium blocklists the machine's GPU, WebGL is unavailable. Since DON-288
  the app shows a message and a **Restart with software rendering** button
  (remembered per profile) instead of a blank map. The repo's other packaged
  smokes pass `--app-arg --ignore-gpu-blocklist`; do the same and say so in the
  release note. `no-gpu-flag` drops that flag and drives the button path.
  Launch args are recorded in `results.json`.
- `offline-map` imports `--map-package` through Settings with the network
  blocked. The native picker is answered by the app's test-only
  `SARTRACKER_ELECTRON_TEST_OFFICIAL_MAP_PACKAGE_PATH` hook; import and
  verification are the product's own. Never pass a package into the repo.
- `long-trail-bends` opens a synthetic 25,000-fix mission with switchbacks between
  noisy stops and connects the local mock provider to load the live trail from
  SQLite. Without a configured provider only Mission History loads. It checks
  the accuracy warning and compares the walk to the live line alone so Earlier
  tracks cannot hide a shortcut (SAR-FIELD-007).
- `don-338-whole-trail` (one device, 25,000 fixes) and `don-338-many-devices`
  (34 devices, one with 14,400 fixes) seed a synthetic field-shape mission
  through the production store (`build/seed-mission-store-lib.js` presets
  `field-trail-25k`, `field-34-devices`), open it, wait for "All mission history
  shown", choose Breadcrumb dots and press Earlier. After each step they read
  the drawn map features and FAIL naming any stretch of stored fixes not on the
  drawn trail (DON-338, SAR-FIELD-002). The SAR-FIELD-007 phase also checks
  the two dots layers alone before and after Earlier. Lines, lone fixes and
  device markers cannot conceal missing dots. The same phases reject live and
  history lines under dots and verify that switching back restores the history
  line without breadcrumb dots (DON-409). Selectors live in `WHOLE_TRAIL_UI`
  (`lib/whole-trail.mjs`); every wait is bounded. Run alone with
  `--only don-338-whole-trail,don-338-many-devices`.
- `--only lifecycle,tracking` runs selected checks. Check ids are printed with
  every result.
- Over SSH it borrows the logged-in desktop display automatically. Start long
  runs detached so a dropped session cannot stop them:
  `setsid nohup node scripts/team-smoke/run.mjs … > run.log 2>&1 < /dev/null &`.
- Use a new `--out` directory for every run. Each check uses an isolated profile;
  lifecycle checks deliberately reopen it. Real profiles are never touched.
  Cleanup signals only successfully spawned, owned process groups.
- Output: `results.md` (paste into the release note), `results.json` (tool
  commit, artifact hashes, timings), and per-check logs and screenshots.

A full run takes about 25 minutes. Rows not automated here (live Traccar, large
mission, soak, strict responsiveness, CI run) show as NOT TESTED
and are filled in by hand from the sources the checklist names.
Mixed rows (lifecycle, GPX, basemaps/layers, offline map rendering and installer custody) also remain
NOT TESTED after their automated subset succeeds. Complete the named remaining
checks, retain the automated evidence and append the operator, date, artifact
identity and result in the release note before marking the whole row PASS.
Any product failure remains FAIL. A local checksum match alone does not prove
that the bytes came from CI; verify that custody explicitly.

## Results

- **PASS** — the check ran and the product behaved correctly.
- **FAIL** — the product behaved wrongly (`ProductFailure`); the evidence says what.
- **NOT TESTED** — a prerequisite was missing or the tool itself failed. A tool
  error is missing evidence, not a product result. Verify by hand if cheap;
  if a check fails twice on the same step, stop fixing it during a release.
  Also used when required manual/visual checks remain incomplete.

## Adding or changing a check

A check is `{ check, id, run(ctx), manualSteps? }` in `checks/`. Declare every
required human step in `manualSteps`; a successful automated subset then stays
NOT TESTED. `check` must be a name from
`build/release-checklist.js`. Throw `ProductFailure` (via `expectProduct`) only
for wrong product behaviour, `NotTested` for missing prerequisites; anything
else is reported as a tool error. Verify outcomes in SQLite (`lib/store.mjs`),
not only on screen. Use the real-time mock in `lib/mock-traccar.mjs`; the older
`tools/mock-traccar` replay server emits historical times that a fresh mission
rejects. Keep checks short: no receipts, judges, locks or fixture hashing.

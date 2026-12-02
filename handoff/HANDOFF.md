# HANDOFF.md — Current state

Updated 2026-12-02 (13.8 published; coordination moves to a new thread).
Queue: [workplan](../docs/two-track-execution-workplan.md). Release gate:
[checklist](../docs/release-checklist.md). Earlier state:
[archive/handoff-20261121-pre138.md](archive/handoff-20261121-pre138.md).

## Status

- **beta.13.8 published 1 Dec 2026** (prerelease), tag
  `electron-v0.1.0-beta.13.8` → 5d088190. AppImage `233f105f…0262`,
  .deb `e8cb5a24…f375`. Release page lists DON-393, DON-394 and DON-397
  under Known issues. Not yet announced to the team.
- 13.8 delivered the SARNOV asks: simplified layout and start screen
  (DON-341/342), Settings (DON-343), light theme (DON-344), weather (DON-340),
  scale bar (DON-339, DON-369), whole trail (DON-338).
- Still to come from SARNOV: DON-100 named day segments, DON-346 grid,
  DON-347 East West Mapping, DON-398 all-Ireland OS mapping (under DON-144).
  Today's maps are a stopgap; proper offline mapping is the next release
  (comment on DON-7). The workplan's "maps last" order needs updating.

## Audit (21 Nov mission safety audit)

All 83 findings are now in Linear. New: **DON-399** (critical: magnetic/true
bearing runs the wrong way; −4.5° stale), **DON-400** (decide: 0,0 fixes,
30-min trail gaps), **DON-401** (tracker for the other 47). Full report is
local only: `docs/audits/2026-11-21-mission-safety-audit.md`.

## Next action

1. Merge PR 123 (13.8 release note) and PR 124 (manual pictures, draft:
   read through, Codex review) — each only with Donal's OK.
2. Donal decides DON-399 and DON-400. DON-399 also waits on Eamonn.
3. Draft the 13.8 message to the team for Donal to send.
4. Housekeeping: DON-290 13.8 record; comment on DON-389; remove worktrees
   `maps-menu-overflow` and `smoke-13.8`; clean old box profiles.
5. Then the next-release queue: update the workplan, mapping first.

## Waiting on others

- Eamonn: reply to the 24 Nov message (DON-345 "No position yet", declination
  for DON-399, the other questions in `team-feedback/sarnov/`, local only).

## Verification limits

- The box is shared: if another user holds the screen, hand checks wait.
- Live Traccar: one approved device. Never type passwords; Donal types sudo.
- Hand-check helpers that import the tool's `lib/app.mjs` must set `DISPLAY=:0`
  and `XAUTHORITY` themselves.

## Pointers

- Private environment: `~/workspace/vibes/sartracker-private/release-environment.md`.
- History: `handoff/archive/`, `docs/archive/`.

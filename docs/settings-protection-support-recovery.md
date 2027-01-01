# Support recovery: settings passphrase and recovery code both lost

Decided by Donal for DON-221. The app has no bypass, master code or reset button.
Protected settings stay locked until the team lead and support complete these
steps together. The same steps apply when the app says the protection files are
missing or damaged.

Searches, live tracking, weather links and coordinate display work throughout.
If a username and password login fails during a search, use the temporary
tracking password in the Tracking panel. It cannot replace a token. Never do this recovery during a search.

## Before starting

1. Support confirms the request with the team lead through a contact detail
   already on record, not one supplied with the request. Someone else's request
   stops here.
2. The team lead is at the computer, and no search is running or paused.
3. If one of the two secrets might still be found, look first. With either one,
   use the app instead: this procedure is not needed.
4. Support records the date, the computer, the reason and who took part.
   Nobody sends a passphrase, recovery code or tracking password to support.

## Steps

1. Close SAR Tracker completely.
2. Open the SAR Tracker data folder. Its path is in More → Diagnostics.
3. Make a folder inside it named `settings-access-retired-YYYY-MM-DD`.
4. Move, never delete, every file whose name starts with `settings-access.` into
   that folder. Move nothing else: `settings.json`, `credentials.json` and the
   mission files hold the team's settings and records.
5. Start SAR Tracker and open Settings. It must say protection is **not set up**.
   If it says anything else, stop, move the files back and contact the maintainer.
6. The team lead immediately sets a new passphrase, writes down the new recovery
   code and keeps it away from the computer.
7. Together, check the tracking server, both rosters and the maps. Between step 5
   and step 6 anyone at the computer could have changed them.
8. Close and reopen the app. Settings must say **locked**, and the new passphrase
   must open it.
9. Support records the result. Keep the retired folder: it is the evidence of
   what was replaced. It holds no readable passphrase or code.

## What this does and does not prove

Anyone who can edit the data folder can do the same. Settings protection guards a
trusted team computer against casual changes. It is not a login, and it does not
protect against someone with access to the computer's files.

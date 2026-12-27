# Engineering progress: the overhaul

Branch `claude/app-review-a04b7c`, started 2026-12-27. Nothing here is merged, pushed or released.
Read this first when continuing the work.

## How the app is built (what matters here)

- **Shell**: Tauri 2 (Rust, WebView2) around React 18 + TypeScript + Vite. Hash router.
- **Two looks**: the new look sits beside the old one behind a switch kept on this PC
  (`localStorage abx.newLook.v1`, class `new-look` on `<html>`; build flag `VITE_NEW_LOOK=1`).
- **Downloads**: `src-tauri/src/downloads.rs` + `downloads/*` own the queue (`.abixcine/queue.json`), the list of
  saved files (`.abixcine/index.json`), transfer, failover and the resolution check.
  `src/lib/downloads.ts` mirrors them; `src/lib/batchDownload.ts` finds servers for a whole season.
- **Other video folders**: `src/sources/local.ts` + `src/lib/library.ts` (scan, group, match to the catalog).
- **Servers**: `src/sources/session.ts` is one search per thing to play (lookups, checks, the pick, failover);
  `health.ts` remembers how servers behaved; `registry.ts` scores streams.
- **Player**: `src/player/controller.ts` plays, outside React. `src/components/player/*` is what is on screen.
  Full screen is the real window: `src-tauri/src/fullscreen.rs`. The upscaler is `src/lib/enhance.ts`.

## What was found

### Downloads and Library
1. A season being queued lives only in memory: closing the app loses every episode not yet handed to the downloader.
2. The resolution is read again for each episode when the caller gave none, so changing the setting changes a season half way.
3. Episodes no server had vanish after one toast; there is nothing to retry.
4. `[Group] Show - 05 (1080p).mkv` loses its title (everything from the first bracket is cut) and becomes "Untitled", so
   different shows end up as one.
5. Release words stay in titles ("Dune Part Two 2024 1080p WEB-DL x264"), and the last number that looks like a year wins
   ("Blade Runner 2049 (2017)" reads as 2049).
6. Files found on disk keep a made-up `local:` identity for ever: no art, and never the same title as its own downloads.
7. A saved file with no episode number counted as every episode of the show.
8. A file deleted outside the app disappears without a word; an unplugged drive isn't mentioned.
9. The page mixes storage numbers, transfers, saved titles and loose files in one long list.

### Servers
The search itself is sound (timeouts, cancelling, limits, a rest after repeated failures, proof by first segment). Weak:
the same stream from two servers is listed twice; one failed play marks a link bad for 24 hours; the list explains itself
in shorthand (AUTO, JP?, "Direct", bars); resting servers don't say when they come back.

### Player
Space pressing the last clicked button is already fixed in code (`playerControls.ts`). Full screen has only been covered by
unit tests, so it needs checking in the real window.

## Decisions

- Keep the search engine and the download engine; both are well tested. Replace identity, queueing and what people see.
- The Library is what is on this PC. Downloads is what is happening. They are separate views.
- A file's identity comes from the catalog (id, kind, season, episode). A file name is only the first guess, and a guess
  is shown as one.

## Work areas

| Area | Files |
|---|---|
| Downloads and Library | `src-tauri/src/downloads*`, `src/lib/{downloads,batchDownload,library,driveMatch,vaultOrder}*`, `src/pages/Library.tsx`, `src/library/**`, `src/components/{DownloadsPopover,Drive,TitlePicker}.tsx` |
| Servers | `src/sources/{session,health,registry,hd}*`, `src/servers/**`, `src/components/{SourceBoard,SmartSource,ServerTable}*`, `ServerSheet` in `src/components/player/sheets.tsx` |
| Player and upscaler | `src/player/**`, the rest of `src/components/player/**`, `src/components/Player.tsx`, `src/lib/enhance.ts`, `src-tauri/src/{fullscreen,snap}.rs` |

## Done

### Downloads and Library (committed)
- `f153af0` Names on disk come from the catalogue; the season queue survives a restart (`abx.seasonQueue.v1`) and keeps
  the resolution it was asked for; episodes no server had are listed and can be retried; missing files are marked.
- `0b55b4a` Library is **On this PC** (`src/library/OnThisPc.tsx`, `LocalPanel.tsx`), **Downloads**
  (`src/library/Downloads.tsx`), My List and History. `titles.ts` merges downloads and the viewer's own folders by
  catalogue id; `transfers.ts` sorts downloads by what they need and writes the status in words.
- The pop-up in the top bar is `src/library/DownloadsGlance.tsx`; `src/library/SavedStrip.tsx` is the strip on the old Home.
- `DownloadsVault`, `DriveMatchDialog` and their styles are gone. `TitlePicker` names both kinds of file.
- Measured with 600 films and 200 series (4,600 files), test build in Edge: opening On this PC 92 ms, opening a title
  63 ms, no long task while typing in the search.

### Smaller
- Undo also works for the first watched mark on a show; release notes in the update notice are plain words.
- My List: one row for type, status and order (order is remembered). History ends in one sentence, not four boxes.
- "More info" leads to a title page; "Details" is only the cast page on it.

- A title whose picture can't be fetched no longer replaces the last title's colours with those of a drawn stand-in.
- A streaming service without a name in the catalogue's answer no longer crashes Home.

### Servers
- `src/servers/model.ts` turns a session into what a viewer chooses between: one entry per server, its best stream in
  front, its other sizes inside, twins named together, and why the first is first. `settle` keeps rows still while
  checks finish. `words.ts` holds every phrase. `ServerPicker.tsx` is the only list, used by the title page, the loading
  screen and the player. `styles/servers.css` replaces `styles/sources.css`.
- A link that failed is passed over for 10 minutes, then 2 hours, then a day (it was a day at once). A server chosen by
  hand stays chosen through failures. An expired link says nothing about its server. A server that recovers counts.
- When the connection comes back the session asks again by itself; what is playing is left alone.
- `src/sources/ownFile.ts`: a file opened from Library starts by itself. No server is asked unless it is missing.

### Player
- `SizeHold` in `src-tauri/src/fullscreen.rs`: going in or out of full screen reaches the page as one size change
  instead of three or four.
- Space belongs to the film unless a control was reached with the keyboard; a menu gives focus back as the kind of
  focus it had (`returnFocus` in `src/lib/playerControls.ts`).
- What lies over the film is solid instead of blurred. The title's picture stays up until the first frame.
- A server that refuses its playlist hands over in about 3 s. The player used to "go on loading" a playlist it never
  got, and only the 20 s start timer ended that.
- Proven in the real debug window: 40 changes in and out of full screen with Space between them (windowed and
  maximised), every quick menu, three sizes and four upscaler modes in full screen, next episode in full screen.
  One size change per press: 44 to 124 ms in, 96 to 166 ms out (205 to 1657 ms before).
- 1080p60 in full screen drops no frames, before or after this work. The stutter that was reported was **not
  reproduced**, so it isn't known to be fixed. Next step there: a real 4K stream on the PC that shows it.

### Upscaler
- Modes are named by what they do. `enhanceWords.ts` says what it is doing now, in both picture menus.
- It never switches itself off for good: a chip that can't keep up gets a rest and a new try from the lightest mode,
  a driver restart gets three quick tries, and only a video or PC that really can't says "Not possible here".
- Nothing is drawn while the film is in picture-in-picture.

## Checks

```
npx tsc --noEmit
npx tsc --noEmit -p e2e
npx eslint src e2e scripts
npx vitest run
npx playwright test -c e2e/playwright.config.ts
cargo test --manifest-path src-tauri/Cargo.toml
```

Before the overhaul (`fd95264`): vitest 1282 passed in 122 files, Playwright 64 passed.
After it: see "Results" below.

## Still open

- Nobody has tried the new server list with real servers, or a real season download, since the change.
- A paused film with a full buffer asks its server for nothing, so a server that dies then is noticed after Play, while the
  buffer plays. If it only goes silent, the film stands still for about 3 s before another server takes over.
- Choosing a server while paused starts the film.
- Upscaler rest and retry, and its pause in picture-in-picture, are covered by unit tests only.
- A screen reader has not been tried on the new server list or Library.
- Waiting for the owner: which built-in servers to drop, how folders are added, encrypted sign-in storage, making the
  new look the default, and any merge, push or release.

## Results

After the paused-server fix, 2026-12-27: vitest 1425 passed (135 files), Playwright 68 passed, `cargo test` 188 passed and
6 ignored, types, ESLint and clippy clean. In a real debug window, with a test server and made-up titles:

| The server, with the film paused | Before | After |
| --- | --- | --- |
| goes silent, and the viewer has moved to a spot that isn't loaded | not measured | replaced in 30 s, still paused at that spot (HLS and a plain file) |
| refuses, with film left in the buffer | not replaced in 65 s (Edge test) | replaced in about a minute, still paused |
| goes silent with a full buffer, then Play | stood still 15.6 s | stood still 2.9 s |

A server is only left while paused when another one has passed its check, and never for the viewer's own lost connection.
The test window had an identifier of its own (`app.abixcine.pausetest`), so no existing profile was used.

Before that, run on `51d98aa`, 2026-12-27:

| Check | Result |
| --- | --- |
| TypeScript, app and browser tests | clean |
| vitest | 1406 passed, 133 files (run on `22a5279`; the last commit only removes a label, player tests rerun: 42 passed) |
| Playwright in Edge | 65 passed |
| `cargo test` | 188 passed, 0 failed, 6 ignored |
| `cargo clippy --lib` | no warnings |
| Desktop release build | built (`tauri build --no-bundle`, no installer, test identifier) |
| That build, opened | up in 2.3 s; Home, Films, Search, Library, Downloads, Settings, a title and the player in the new look, made-up titles; F, Space, Space, F in full screen; no errors |

Looked at: every main page in the new look at 1440x900 and some at 760, the old look's Home and Library, the server list
in both looks, the player with its panel and menus.

**Trap for the next real-window test:** setting `LOCALAPPDATA` does not move WebView2's profile. A test build uses
`%LOCALAPPDATA%\app.abixcine.devtest`, whatever the variable says, so a script that clears saved data clears that one. It
happened here (test data from 7 December; a copy is in `prototypes/devtest-profile-copy`). The real profile,
`app.abixcine.desktop`, was not touched. `src-tauri/target/release/abixcine.exe` is now such a test build: don't ship it.

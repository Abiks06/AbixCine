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
| Downloads and Library | `src-tauri/src/downloads*`, `src/lib/{downloads,batchDownload,library,driveMatch,vaultOrder}*`, `src/pages/Library.tsx`, `src/library/**`, `src/components/{DownloadsVault,DownloadsPopover,Drive*}` |
| Servers | `src/sources/{session,health,registry,hd}*`, `src/servers/**`, `src/components/{SourceBoard,SmartSource,ServerTable}*`, `ServerSheet` in `src/components/player/sheets.tsx` |
| Player and upscaler | `src/player/**`, the rest of `src/components/player/**`, `src/components/Player.tsx`, `src/lib/enhance.ts`, `src-tauri/src/{fullscreen,snap}.rs` |

## Done

(filled in as it lands)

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

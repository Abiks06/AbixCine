# Binge-watching UX plan (December 2026)

The question this plan answers: what stands between someone and the next episode of a show they love, and how do we remove it?

Earlier overhauls (v1.13, Archival Projection, UI-01..13) mostly changed how the app looks: surfaces, contrast, motion. This one changes how it works: how quickly you get back to your show and how little the app makes you remember or undo.

## Sources

- **Course notes, IT4140/CS4134 Human-Computer Interaction** (`OneDrive\Documents\HCI`, weeks 1–7 and 9; based on Shneiderman's *Designing the User Interface*):
  - Wk 1: usability measures.
  - Wk 2: universal usability.
  - Wk 3: guidelines, principles and theories (the Eight Golden Rules; novice, intermittent and expert users; frequent tasks at the top).
  - Wk 4: the design process.
  - Wk 5: evaluation (expert review, heuristics).
  - Wk 6: direct manipulation (rapid, incremental, reversible actions).
  - Wk 7: fluid navigation (ordering by frequency, small displays, content organisation).
- **Oswin's HCI handbook** (the `hci-handbook` skill): visibility, consistency, recognition over recall, content over chrome, the six interface rules.
- **A walk through the running app** with a returning viewer's history: three anime in progress, one five episodes in.

## Who and what for

The main viewer is a *knowledgeable intermittent user* (Wk 3): they know the app, come back every evening or two, and want one thing, the next episode. Their frequent tasks, from most to least common:

1. Resume what they were watching.
2. Go on to the next episode.
3. Get past intros and credits.
4. Watch offline from the Vault.
5. Pick something new when a show ends.

Wk 3 §2.2: frequent tasks belong at the top, quick to do; rare ones can sit deeper.

## Findings (heuristic review)

| # | Rule | Where | Problem | Fix | Status |
|---|---|---|---|---|---|
| 1 | Frequent tasks first (Wk 3 §2.2); flexible display order (Wk 3 §1.2) | Vault | Sorted by *download date*. Shows you were bingeing were mixed in with finished films, so to resume you had to remember which card was which. | New default order, **Continue watching**: shows you're partway through (most recent first), then saved but not started, then finished. Shelf headings, the choice is remembered, and the up-next episode is highlighted. | Done |
| 2 | Consistency; recognise over recall | Vault | Files found on disk were one card per file (Chernobyl as 5 "films"; Witch Hat Atelier and Tanya the Evil episodes as films), so a season was scattered. | Release names like `S01 E02`, `S02 - 10`, `1x02`, `EP09` and `Title - 12` are now understood. Every file of a local show shares one key, and old entries are re-read when the app starts. | Done |
| 3 | Informative feedback; prevent errors | Offline playback | HEVC files played sound over a black picture whenever the WebView couldn't decode HEVC (safe graphics mode, no HEVC extension, older GPU). The fallback only re-packaged the file. | The player checks HEVC support once. When it's missing, HEVC is converted to H.264 on the fly (GPU encoder: Quick Sync, NVENC, Media Foundation, AMF; then software), about 6× real time here. Deep resumes start at the resume point. | Done |
| 4 | Consistency | Downloads | One season showed as "1080p" and "1440p". The 1440p episodes were really 2582×1080 (1080p stretched wide). | A wider-than-16:9 frame at exactly a standard height is that height. | Done |
| 5 | Reduce actions; keep users in control | Download quality prompt | Accepting a lower quality for one held episode didn't apply to the season's queued episodes, so each one stopped to ask again. | Accepting now applies to that season's episodes that haven't started yet. | Done |
| 6 | Reduce memory load (Wk 3); fluid navigation (Wk 7) | Title page, episode list | Five episodes in, the list still opened at E1, and you scrolled past full-size watched rows to find your place. | A run of 3 or more watched episodes before the current one folds into one row, "Episodes 1–5 watched · Show". | Done |
| 7 | Rapid, reversible actions (Wk 6); permit easy reversal | Player | Intro skip was manual only: one click per episode, every episode. | Opt-in **Skip intros automatically** (Settings › Playback, and the command palette). After a skip, **Watch intro** shows for 8 s to undo it. It skips once per episode, so going back to the intro doesn't skip it again. | Done |
| 8 | Content over chrome; legibility | Home › On the reel | Queue cards cut titles to "The Rampa…", and the episode code was 10 px grey. | Two-line titles, 11 px episode codes in a stronger colour, wider cards. | Done |
| 9 | Frequent tasks first | Home | "On the reel" sits below the hero, the lens header and a notice. On a 640 px tall window it is below the fold. | The hero already offers **Resume** for an in-progress show. Next: when there is history, move the reel above the lens header, or make the lens a compact control in the reel's header. | Done (Lumen): reel sits directly under the hero |
| 10 | Prevent errors; keep users in control | Player, autoplay | Autoplay can run through a season overnight. The sleep timer exists, but only if you set it beforehand. | "Still watching?" after 3 episodes autoplayed with no input: pause at the start of the next episode, one key to continue. | Done: `lib/stillWatching.ts`, StillWatchingCard; any key, click or scroll resets |
| 11 | Monitor and alert (handbook §5) | Vault and downloads | Offline bingeing means downloading each season by hand. | "Keep the next N episodes downloaded" per show: fetch ahead and offer to clean up watched episodes (the cleanup already exists). | Later |
| 12 | Universal usability (Wk 2) | Player | The intro and credits skip buttons have shortcuts (X) that you can only find through a tooltip. | List player shortcuts in a `?` sheet, which is reachable from the controls. | Already present: `?` opens the shortcuts sheet (player/shortcuts.ts) |
| 13 | Closure (golden rule 4) | Finishing a season | Finishing the last saved or aired episode ends on the Up next card or "Caught up". | Make an end-of-season card: what's next in the franchise (sequel, movie), when the next episode airs, and what to watch next. | Partly done: FinaleCard closes a finished series; franchise "what next" still open |

## Checks for every change

- Keyboard reachable, with visible focus (`.ep-fold` has a focus ring; every new control is a real `<button>`).
- Nothing relies on colour alone (the fold row has a check icon and words; shelves have text headings).
- Reversible: auto-skip has Watch intro, and the fold has Show. Sort order and auto-skip are settings you can switch back.
- Persisted: the Vault sort (`abx.vault.sort.v1`) and auto-skip (a synced setting).

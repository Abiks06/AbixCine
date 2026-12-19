# AbixCine "Lumen": premium redesign plan

Status: planned 2026-12-17, implementing in the same session.
Goal (user's words): the whole UI follows the HCI guide and has a "clean premium Apple TV like feel where everything feels minimal yet super effective, responsive, fast with intentional but cool looking animations and effects (like glass effect or color gradients)", so the app hooks people on first sight.

## Sources

- HCI course folder (IT4140/CS4134, Shneiderman): Eight Golden Rules (wk 3), attention guidelines (wk 3: at most 3 fonts, 4 colours, 2 intensities), direct manipulation (wk 6: visible objects, rapid, incremental, reversible), fluid navigation (wk 7: order by frequency, breadth over depth, consistent phrasing).
- Oswin's HCI handbook (hci-handbook skill): visibility, consistency, familiarity, content over chrome; feedback, closure, prevent errors, easy reversal; user diversity (contrast, reduced motion, customisation).
- Apple design guidance (apple-design skill, WWDC "Designing Fluid Interfaces", "Principles of Great Design", UI typography): respond on press, interruptible motion, critically damped springs, translucent materials encode hierarchy, size-specific tracking, scroll edge effects, reduced motion / transparency / contrast.
- Emil Kowalski design engineering (emil-design-eng skill): animation decision framework (frequency first), strong ease-out curves, UI motion under 300 ms, `scale(0.97)` press, origin-aware popovers, never animate from `scale(0)`, hover gated by `(hover: hover)`.
- Earlier AbixCine docs: `UI_OVERHAUL_PLAN.md`, `UI_NEXTGEN_AUDIT.md`, `UX_BINGE_PLAN.md`.

## What the live audit found (1280x800, seeded watch history)

| Rule | Where | Problem | Fix |
|---|---|---|---|
| Attention: at most 3 fonts | Whole app | Four families (Geist, Bricolage Grotesque, Instrument Serif, JetBrains Mono); mono is used 220 times for labels, uppercase tracked kickers 63 times. Reads busy and "technical", not premium. | Two families: Geist for everything (display and UI, tabular numbers where they align), Instrument Serif only inside the wordmark. Kickers become sentence-case 12 px semibold. |
| Visibility, universal usability | Left rail | Section labels are 9.5 px, grey on near-black; 68 px of width spent on chrome. | Apple TV style floating glass top bar: brand left, centred pill tab bar with 13 px labels and a sliding indicator, search, downloads, theme, settings and account right. Content runs full width under the glass. |
| Order by frequency | Home | Resuming is the most frequent task, but "Late-night screening" + lens chips sit between the hero and On the reel. | On the reel directly under the hero when there is history (binge plan item 9). |
| Familiarity, content over chrome | Hero | Split frame with brackets; long titles wrap to 4 uppercase lines; numbered film strip with tiny thumbnails is hard to read. | Full-bleed artwork behind the whole hero with a soft scrim, sentence-case title clamped to 2 lines (logo art when available), one meta line, pill buttons, quiet page dots with a progress fill. |
| Visibility of status | Rows | Posters show flat beige/brown blocks while loading. | Skeleton shimmer in the surface colour, image fades in when decoded. |
| Consistency | Buttons, chips | Squared 10 px buttons next to pill chips next to 6 px badges; title page has six different-looking controls in a row. | One shape language: pill buttons (44 / 34 px), 14 px card radius, 22 px sheet radius, 8 px badges. |
| Informative feedback | Cards | Hover lift only; no press feedback on many controls. | tvOS-style focus: card lifts, tilts slightly toward the pointer with a moving specular highlight; every pressable scales to 0.97 on press. Keyboard focus gets the same lift plus a ring. |
| Perception, diversity | Global | No `prefers-reduced-transparency` or `prefers-contrast` handling. | Solid materials and stronger borders under those settings; reduced motion keeps fades, drops tilt, drift and slides. |
| Consistency | Section heads | Mono eyebrow + display title + serif italic accent + hairline rule: three type styles per heading. | One heading style (22 px / 700 / -0.02em) with the accent word in the brand gradient; "View all" as a quiet chevron link. No divider line. |
| Content over chrome | Page headers | "Your *vault*", "My *List*", "Your *settings*" use serif italic and a rule. | Large title (40 px / 800 / -0.03em) with gradient accent, no rule. |

## Design language

**Type** (Geist Variable throughout; size-specific tracking)

| Token | Size / weight / leading | Tracking | Use |
|---|---|---|---|
| `--t-hero` | clamp(36px, 4.6vw, 64px) / 800 / 1.0 | -0.035em | Hero and title-page names |
| `--t-large` | 40px / 800 / 1.05 | -0.03em | Page titles |
| `--t-title` | 22px / 700 / 1.15 | -0.02em | Section heads |
| `--t-head` | 15px / 600 / 1.3 | -0.01em | Card titles, list rows |
| body | 14px / 400 / 1.5 | 0 | Copy |
| `--t-cap` | 12px / 500 / 1.35 | 0.005em | Meta, eyebrows |
| `--t-micro` | 11px / 600 / 1.2 | 0.02em | Badges |

**Colour:** themes keep their tone pair; Lumen adds `--grad-brand` (tone to tone-2, 120deg) used only for accent words, progress fills and the active tab glow. Neutral surfaces get slightly cooler and deeper. Four roles: background, foreground, tone, status.

**Materials** (Apple hierarchy: heavier = structural, lighter = interactive)

| Token | Blur | Fill | Use |
|---|---|---|---|
| `--mat-thin` | 16px saturate 180% | fg 8% | Buttons and chips over artwork |
| `--mat-regular` | 28px saturate 180% | bg 62% | Top bar after scroll, popovers |
| `--mat-thick` | 40px saturate 160% | bg 80% | Sheets, modals, command palette |

Each has a 1 px top highlight (light catching the edge) and a soft shadow that grows with size. The top bar has no bottom border: a scroll-edge gradient fades content under it.

**Motion**

| Token | Value | Use |
|---|---|---|
| `--ease-out` | cubic-bezier(0.23, 1, 0.32, 1) | Enters, hovers |
| `--ease-in-out` | cubic-bezier(0.77, 0, 0.175, 1) | On-screen moves (tab indicator) |
| `--ease-drawer` | cubic-bezier(0.32, 0.72, 0, 1) | Sheets |
| `--spring` | `linear()` critically damped curve | Card focus lift |
| press | 120 ms | `scale(0.97)` |
| hover / focus | 200 ms | Lift, tilt, highlight |
| popover | 200 ms in / 140 ms out | Scale 0.96 + blur 6px to none, from the trigger |
| sheet | 320 ms | Drawer curve |
| page | 240 ms | View-transition cross-fade with 8 px rise |

Rules: nothing keyboard-triggered and repeated (palette, shortcuts) animates; no overshoot on fades or menus; transforms and opacity only; hover effects gated behind `(hover: hover) and (pointer: fine)`.

**Signature effects** (the "hook")
1. tvOS focus tilt: posters tilt up to 6deg toward the pointer, lift, and a specular highlight follows the pointer. Written as one shared pointer listener updating `transform` on the hovered card only (no React state, rAF-throttled).
2. Living light: the ambient background takes two colours from the focused artwork (already exists as `--l1`/`--l2`), now a slow mesh gradient behind glass.
3. Gradient accent type in headings and the active tab glow.
4. Hero: slow Ken Burns drift on the artwork, page dots that fill over the slide time.

## Implementation order

1. Tokens and foundations in `base.css` (fonts, type, radii, materials, motion, a11y media queries).
2. `src/styles/lumen.css`, loaded last: shell, buttons, chips, section heads, page heads, cards, hero, popovers, skeletons, title page, player chrome, Vault and Settings polish. One layer on top so earlier experiments do not fight it.
3. Shell rewrite in `TitleBar.tsx`: top tab bar replaces the rail; badge moves onto the Vault tab; settings and account move right.
4. `src/lib/tilt.ts`: shared pointer tilt for cards.
5. Home order: reel under the hero (binge item 9).
6. Binge items 10 (Still watching?), 12 (shortcuts sheet), 13 (season finished card); item 11 (keep next N downloaded) if the download API allows it cleanly.
7. Verify live at 1280x800 and 1024x640, with reduced motion; run tsc, vitest, cargo test.

## Out of scope this pass

- Player engine, sources, recommendation logic.
- New theme palettes (existing ones keep working on top of the new tokens).

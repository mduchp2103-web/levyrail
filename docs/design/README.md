# Levyrail design system

Owner: C12 (design lead). Applied by C5 (dashboard), C6 (landing), C8 (wave-2 screens). Every UI
PR gets a visual review by C12 and carries screenshots at 390px and 1280px, before and after.

## Tokens

Source: `apps/web/src/design/tokens.css`, loaded before `styles.css`. All names start with `--lr-`.

| Group  | Tokens                                                                                              | Use                                                                                             |
| ------ | --------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Colour | `--lr-color-{bg,surface,surface-sunken,surface-hover,overlay,border,border-strong}`                 | grounds and lines; `border` is decorative only (under 3:1), a control's edge is `border-strong` |
|        | `--lr-color-text{,-muted,-subtle,-inverse}`                                                         | text; `subtle` is the faintest allowed                                                          |
|        | `--lr-color-accent{,-hover,-pressed,-soft,-border}`, `on-accent`, `focus`                           | one accent: primary action, current item, focus                                                 |
|        | `--lr-color-{success,warning,info,danger,neutral}{,-soft,-border}`                                  | status; always with its word, never colour alone                                                |
| Type   | `--lr-font-{sans,mono}`, `--lr-text-{xs…5xl}`, `--lr-leading-*`, `--lr-weight-*`, `--lr-tracking-*` | system fonts only, sizes in px                                                                  |
| Space  | `--lr-space-{0…24}`                                                                                 | 4px grid                                                                                        |
| Radius | `--lr-radius-{xs,sm,md,lg,xl,full}`                                                                 | md: controls, lg: cards, xl: sheets, full: badges                                               |
| Shadow | `--lr-shadow-{xs,sm,md,lg}`, `--lr-ring`                                                            | xs at rest, md/lg for floating layers                                                           |
| Motion | `--lr-duration-*`, `--lr-ease-{standard,enter,exit}`                                                | 0ms under `prefers-reduced-motion`                                                              |
| Layers | `--lr-z-{sticky,drawer,overlay,sheet,toast}`                                                        |                                                                                                 |
| Layout | `--lr-sidebar-width`, `--lr-topbar-height`, `--lr-content-max`, `--lr-tap-target`                   | breakpoints 640 / 960 / 1280px                                                                  |

A dark surface sets `class="lr-dark"`: the same semantic names, dark values. It sets its own
`color: var(--lr-color-text)` and `background: var(--lr-color-bg)`; the class changes no property
but the tokens and `color-scheme`.

## Rules

1. Components read semantic tokens only, never primitives (`--lr-neutral-*`, `--lr-rust-*`) and
   never a raw hex.
2. Animate `transform` and `opacity` only, with a duration token, so reduced motion applies. A
   looping animation also sets `animation: none` under `prefers-reduced-motion: reduce`. A busy
   button keeps its spinner, standing still.
3. Every interactive element is at least `--lr-tap-target` (44px) high on a phone.
4. Contrast: text 4.5:1, control edges and focus 3:1, in both themes
   (`apps/web/test/design-tokens.test.ts` checks the tokens; a new pair gets a new line there).
   Focus uses `box-shadow: var(--lr-ring)` (a surface gap, then the focus colour) or an outline
   with a 2px offset.
5. No layout shift: reserve the space of anything that loads (Skeleton has the final size).
6. A busy `Button` (`loading`) stays focusable and ignores presses; it is not announced by itself,
   so the screen says what is happening in its own status line (`role="status"`).

## Components

`apps/web/src/ui/`; the dev-only gallery is `apps/web/gallery.html` (`VITE_LEVYRAIL_FAKE_API=1 pnpm --filter @levyrail/web dev`).

- **Table**: named by its `caption`; a Tab stop even when it fits (the app's rule for scrollable
  regions). While `rows` is undefined its placeholder rows are hidden from assistive technology, so
  the screen adds its own status line ("Loading…", `role="status"`). With no rows it shows `empty`,
  by default "Nothing here yet.". On a phone a wide table scrolls sideways inside its frame; when
  the column a person comes for (a state, an action) would sit off-screen, pass `stack`: at 640 px
  or less each row becomes a block, the first cell its title, every other value under its column's
  name (the header if it is text, else the column's `label`).
- **Toast**: `useToast()` under one `ToastProvider`. A confirmation only; anything a person must act
  on stays on the page. A danger toast stays until closed.

# Frontend dependency and bundle cost

Audit #46, Phase 2. Measured with `cd ui && bun install && bun run build` (Vite 8, Bun 1.4.5). No dependency was removed: this records evidence so removals can be decided.

## Build output

| Asset | Size | Gzip |
| --- | --- | --- |
| `index-*.js` (single chunk) | 1,828.86 kB | 573.00 kB |
| `index-*.css` | 359.28 kB | 59.54 kB |
| `index.html` | 0.61 kB | 0.36 kB |

`dist/` is 2.2 MB. Vite warns the JS chunk exceeds 500 kB: there is no code splitting. `ui/node_modules` is 709 MB (dev machine only, not shipped). 8,668 modules are transformed for about 15 source components.

## Who uses what (imports in `ui/src`)

| Package | Import sites | Notes |
| --- | --- | --- |
| `lucide-react` | 11 files | Tree-shakes well. |
| `tailwindcss` + `@tailwindcss/vite` | used | Source of the CSS. |
| `@lobehub/ui`, `@lobehub/icons`, `@lobehub/fluent-emoji`, `motion` | removed (#263) | `Avatar` became a plain `<img>`, `AgentAvatar` an initials badge, `ConfigProvider` (and its `motion` import) went away, and the four brand icons became `lucide-react` icons. A guard test (`ui/tests/design-system-single-source.test.mjs`) keeps them out. |
| `@astryxdesign/core`, `theme-neutral`, `cli`, `@stylexjs/stylex` | removed (#263) | `StatusDot` became `ui/src/components/ui/status-dot.tsx`; the `<Theme>` wrapper (a `display: contents` div) went away; the reset and element typography that still applied are kept in `ui/src/index.css` under `@layer base`. |
| `@supabase/supabase-js` | removed (#263) | Nothing in `ui/src` imported it. |
| `radix-ui` | 3 files: the `ui/src/components/ui` wrappers | One Radix spelling since #263; the `@radix-ui/react-*` duplicates and `@radix-ui/react-icons` were dropped (icons come from `lucide-react`). |

## Findings and options

1. The JS bundle is 573 kB gzip for a small operator console. Most weight probably comes from `@lobehub/ui` pulling its component graph for 5 components. Not yet measured per package: run `bunx vite-bundle-visualizer` or rolldown's analyzer to confirm before swapping libraries.
2. Cheap win: lazy-load the heavy, rarely opened views with `React.lazy`. `App.tsx` renders `ModeratorDrawer` and `StickerStudioModal` unconditionally, so swapping the imports is not enough: also mount them only when open (for the modal, `isStickerStudioOpen`), or they still load on first render. Needs a visual check in a real browser, which was not done here.
3. Done in #263: `@supabase/supabase-js` removed and Radix collapsed to the `radix-ui` package.
4. Done in #263: `@lobehub/ui`, `@lobehub/icons`, `@lobehub/fluent-emoji` and `motion` removed. Measured on the same build before and after (all `dist/assets/*.js`): 46 chunks, 2,894,704 bytes (877,506 gzip) before; 38 chunks, 1,560,955 bytes (449,584 gzip) after, about half. CSS is unchanged (687 kB). The visible changes are the AI mark in the chat header and model settings (the `lucide-react` bot icon in place of the Gemini logo), the provider row (a neutral chip icon in place of brand logos) and the persona badge (the name's first letter). No browser screenshot was taken in the build sandbox; check those three spots in a browser.
5. Done in #263: `@astryxdesign/*` and `@stylexjs/stylex` removed. All JS assets went from 1,560,955 to 1,365,183 bytes (449,584 to 388,682 gzip) and CSS from 687,859 to 326,948 bytes (117,865 to about 65 kB gzip). Astryx's component CSS only targeted its own components. Its reset overlapped Tailwind's preflight; the rules preflight does not set (pointer cursor on buttons, placeholder colour, antialiasing, tap highlight) moved to `index.css`. So did the theme's element typography that preflight did not override (heading font and colour, paragraph size, line height and colour, `small` and code line height), with the same values and the same touch-screen sizes. No browser screenshot was taken in the build sandbox.

## Not measured

Runtime performance, first paint on a phone, Arabic/RTL layout cost, and per-package byte attribution.

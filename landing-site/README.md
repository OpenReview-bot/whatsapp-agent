# Landing page

A Vite + React + TypeScript sales site for Fable Agentic WhatsApp (Egypt & GCC), with market toggle, pricing tiers, ROI calculator, competitor matrix, and commercial FAQ.

## Development

Run all commands inside `landing-site/`:

```sh
cd landing-site
bun install
bun run dev        # local Vite dev server
bun run test       # pricing tests (bun test --parallel)
bun run typecheck  # tsc --noEmit
bun run build      # typecheck + production Vite bundle in dist/
bun run preview    # preview the production build
```

Opening `index.html` directly from disk no longer loads this React app; use `bun run dev` or `bun run preview`.

## Retired generator

The previous static Python generator (`build/build.py`, `build/content.py`, `build/base.css`) is retired and must not be run, as it would overwrite the React shell in `index.html`.

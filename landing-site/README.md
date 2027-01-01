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

## Founder-led Arabic page

`src/copy/founder.md` holds the founder's supplied wording. Section comments are layout markers and `[MEME_SLOT]` is a replaceable responsive placeholder. The Egypt/Gulf toggle changes the highlighted pricing figures without hiding the author's original two-currency copy. The English layout remains the existing separate version.

This is a content review build. Check the visible notes about Google Cloud eligibility, runtime capabilities, privacy, pricing estimates and partner terms before publishing. The partner CTA prepares a WhatsApp contact request; it does not issue a referral code. The bundled `dist/index.html` is also a standalone preview.

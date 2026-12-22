# DESIGN.md

## Overview

### Creative North Star
An intentional, distraction-free messaging operations cockpit designed for rapid human-in-the-loop triage, multi-modal review, and high-trust conversational oversight. It blends WhatsApp's familiar chat layout with enterprise observability tools, prioritizing quiet utility, typography contrast, and mathematical accessibility over ornamental fluff.

### Design Read
Reading this as: enterprise AI messaging operations cockpit for high-volume WhatsApp business communications with bilingual Arabic/English support, built on Tailwind tokens and Radix primitives.

### Taste Controls
- DESIGN_VARIANCE: 4
- MOTION_INTENSITY: 4
- VISUAL_DENSITY: 5

### Design System Baseline
Design System Baseline: Tailwind CSS tokens with Radix primitives (`radix-ui`) and `lucide-react` icons. `@lobehub/*` was removed in #263; the remaining Astryx theme and `StatusDot` move next.
- Why this baseline fits: Provides battle-tested accessible primitives (Avatar, Tag, Badge, ActionIcon, Segmented, AgentAvatar) while preserving bespoke WhatsApp chat patterns.
- What to borrow: Grounded component token contracts from Atlassian Design System, Shopify Polaris, Material Design, and Apple Human Interface Guidelines for data density and state feedback.
- What not to copy: Generic AI gradient cards, purple mesh backgrounds, decorative blur blobs, or slow framer transitions that impede real-time operator throughput.

### Unslop Setup & Standards Gates
- Unslop setup command: Run npx unslop skills install or bunx unslop-preflight autopilot --report --strict before any frontend modifications.
- Unslop setup gate: Installation gate must verify that all required skills are installed before implementation starts.
- Intake Session Gate: Reference INTAKE.session.md for recorded decisions, user requirements, and constraints.
- 2026 Standards Gate: Reference STANDARDS.search-notes.md conforming to WCAG 2.2 Level AA, W3C accessibility specs, MDN Baseline, Core Web Vitals, container queries, and native dialog semantics.
- Rules Engine Gate: Automated regression verification executed via run-gates.mjs.

## Product visual identity: Warm Paper & Forest Slate

Canonical palette: ui/src/components/layout/product-tokens.css. Tailwind v4 utilities and existing component aliases resolve to these semantic roles. External component references may contribute composition and interactions, not override global colors or fonts.

- Canvas: #F7F7F5; elevated surfaces: #FFFFFF; subtle surfaces and inbound messages: #EFECE6; borders: #E4E4E0.
- Primary text: #18181B; muted text: #52525B.
- Brand primary: #047857; hover: #065F46. Outgoing bubbles: #ECFDF5 with #D1FAE5 borders and #064E3B text.
- Auto-Pilot: #047857 / #ECFDF5 / #A7F3D0. Co-Pilot: #B45309 / #FFFBEB / #FDE68A. Human: #6D28D9 / #F5F3FF / #DDD6FE (text / background / border).
- Light mode is primary. White is reserved for content surfaces, not the main page canvas. Use charcoal rather than black text.
- Inter 400/500/600; Noto Sans Arabic 400/500/600; Use the canonical `--font-product-mono` family in `ui/src/components/layout/product-tokens.css`, weights 400/500, for technical output. Self-host fonts. English is the fresh-session default; preserve saved Arabic preference and bidirectional behavior.
- Preserve existing layout, component structure, SSE streaming, keyboard focus and responsive behavior. No template-wide geometry changes as part of palette updates.
- Legacy fy and wa aliases are compatibility mappings, not independent themes.

### Security & Masking
- Secrets, passwords, session tokens, and API keys must be masked in UI displays using bullet masking and never displayed in plain text.
- Auth state handling: The workspace verifies logged in operator session state. If unauthenticated, access is gated to the owner login screen.

## Typography

### Type Scale & Hierarchy

- Inter for Latin; Noto Sans Arabic for Arabic. Product titles use lighter weights when legible; operational labels retain readable weights.
- H1: 24–30px, weight 600, line-height 1.25. H2: 18–20px, weight 600. H3: 15–18px, weight 600.
- Body: 14–15px, weight 400, line-height 1.5; Arabic 1.6. Bound long prose to 45–75ch and campaign brief inputs to 600px.
- Labels and buttons: 14px, weight 500. Dense metadata: 12–13px, with readable contrast. No negative letter spacing in product typography.
- Use tabular numerals for timestamps, counts, and numeric values. Secondary text #52525B; field surface #F7F7F5 and border #E4E4E0.

### Arabic Typography & Directionality

- Keep Arabic glyphs in Noto Sans Arabic; load weights 400, 500 and 600. RTL message bubbles use line-height 1.7 and zero letter spacing.
- Use native directionality, logical CSS properties and isolated mixed-direction text.

## Elevation

### Stacking Plan & Layer Scale
The application enforces a disciplined z-index stacking plan with zero blind z-index escalation:
- Layer 0 (Canvas Base): z-index: 1 (Chat stream, inbox list, surface cards)
- Layer 10 (Sticky Headers & Rails): z-index: 10 (Main navigation rail, chat header, action toolbars)
- Layer 20 (Drawers & Inspectors): z-index: 20 (ModeratorDrawer side panel, mobile navigation drawer)
- Layer 30 (Scrims & Backdrops): z-index: 30 (Modal scrim, drawer overlay backdrop)
- Layer 40 (Modals & Dialogs): z-index: 40 (PairingModal, SimulatorModal, StickerStudioModal)
- Layer 50 (Popovers & Dropdowns): z-index: 50 (Context menus, slash commands, select dropdowns)
- Layer 60 (Toasts & Floating Alerts): z-index: 60 (Global alerts, notification banners, tooltips)

### Layer Conflict Matrix

- Header vs Drawer: On desktop, the drawer slides into a dedicated grid column. On mobile/compact screens (≤ 1360px), the drawer renders above the header with Layer 20 over a Layer 30 scrim.
- Drawer vs Modal: Modals (Layer 40) always cover the drawer (Layer 20) and trap focus inside their own dialog shell.
- Toast vs Modal: Toasts (Layer 60) render at top-center/top-end above all active modal shells.

### Overlay Portal Policy & Context Audit

- All floating popovers, drawers, and modal dialogs render through the portal root (document.body) using native HTML dialog or React portals.
- Stacking context audit: Ancestor elements on parent wrappers avoid rogue transform, opacity < 1, filter, isolation, or contain values that would trap child overlays inside clipped stacking contexts.

### Modal Viewport Contract
- Explicit viewport contract: All modals, dialogs, drawers, and popups must strictly fit inside the visual viewport across mobile (320px, 360px, 390px, 414px), tablet, desktop, landscape orientations, and soft virtual keyboard open states.
- Width constraint: Responsive width: min(100% - 32px, 560px) with dynamic padding guards.
- Height constraint: max-height: min(90dvh, 720px) with overscroll-contain on overlay shells.
- Internal scroll behavior: Long content scrolls internally via overflow-y-auto on the body container; header and footer actions stay pinned and accessible.
- Scrollbar aesthetic: Overlays enforce a thin scrollbar and subtle scroll shadow affordance instead of a heavy shell scrollbar.
- Viewport QA verified: Tested on 320x568, 375x667, and 390x844 viewports without horizontal clipping.

## Components

### Component Inventory & States
- Button / ActionIcon:
  - States: Default, Hover (filter: brightness(0.95)), Focus (outline: 3px solid var(--brand-primary); outline-offset: 2px), Active (transform: scale(0.98)), Disabled (opacity: 0.48; cursor: not-allowed).
- Tag / Badge:
  - Variants: Filled, Outlined, Borderless.
  - States: Default, Active filter, Closable.
- Input & SearchBar:
  - States: Default, Focus-within (border-color: var(--brand-primary); box-shadow: 0 0 0 1px var(--brand-primary)), Disabled, Error (border-color: #e02424).
- Segmented Control:
  - States: Idle option, Selected option with sliding pill indicator, Hover, Focus-visible.
- Chat Bubble:
  - Variants: Inbound (#EFECE6), Outbound (#ECFDF5), Highlighted swipe animation.
- Modal Dialog:
  - Accessibility: role="dialog", aria-modal="true", focus trap active, dismiss on Escape key and scrim click.

### Responsive Mobile & Tablet Rules
- Viewports under 768px: Single-column split view (switching between inbox list and active chat thread). Explicitly use flex-col and w-full containers.
- Tablet viewports: Use md:flex and md:grid layout containers with md:grid-cols-2.
- Touch target minimum: Interactive buttons and action icons must measure at least 44x44px bounding area on touch devices (@media (pointer: coarse)).
- Prevent viewport bounce and clipping: Use min-height: 100dvh rather than 100vh.

### Motion & Transitions
- Transition duration: 160ms for hover, 240ms for drawer slides, 280ms for modal scale-in.
- Timing curve: cubic-bezier(0.16, 1, 0.3, 1) (snappy ease-out).
- Accessibility requirement: Respect prefers-reduced-motion: reduce by zeroing transition durations and swapping slide transforms for instant opacity crossfades.

## Do's and Don'ts

### Icon System Rules
- DO NOT use decorative magic wands, starbursts, or arbitrary floating glyphs as lazy signifiers for AI functionality. Use precise domain icons (Bot, Settings, Zap, Sliders, Layers, MessageSquare).
- DO NOT use casual pictograms as structural UI controls. Always use vector SVGs from lucide-react.
- DO use neutral lucide-react icons for models and providers (Bot for the assistant, Cpu for the model or provider row) and name the provider in text; brand logos are not shipped since #263.

### Anti-Patterns
- DO NOT apply blanket overflow: hidden on root containers that clip responsive viewports or break mobile scrolling.
- DO NOT use arbitrary hex colors scattered in inline styles; reference named tokens in index.css and Tailwind variables.
- DO NOT escalate z-indexes blindly (z-9999 is prohibited; adhere strictly to the 7-tier named layer scale).
- DO NOT hide focus rings (outline: none without focus-visible replacement is strictly forbidden).
- DO NOT use native browser dialogs (alert(), confirm(), prompt()); use in-app modal and drawer components.

### UX-CRX Decisions & Progressive Disclosure
- Every destructive operation (rejecting drafts, deleting contact memory, disconnecting device) must provide an immediate recovery path or clear confirmation.
- Primary action vs secondary action: "Approve & Send" is high-emphasis filled primary green; "Edit" and "Voice" are quiet outlined secondary actions.
- Progressive disclosure: Advanced reasoning logs, raw model prompt tokens, and multi-tenant funnel statistics are placed behind disclosure drawers and tabs to keep the primary messaging cockpit focused.

### Pre-flight Check
- Creative North Star and brief-inferred Design Read validated.
- Taste dials (VARIANCE: 4, MOTION: 4, DENSITY: 5) calibrated.
- #263: @lobehub/ui, @lobehub/icons, @lobehub/fluent-emoji and motion removed; the dashboard uses Tailwind tokens, Radix primitives and lucide-react.
- Stacking plan and 7-tier layer scale committed.
- Viewport contract and internal scroll defined for all overlays.
- Mathematical contrast rules (4.5:1 body, 3:1 headings) enforced.
- Directionality and logical properties verified for Arabic RTL and English LTR.
- Anti-slop icon system rules confirmed.

<!-- unslop:start missing-form-validation -->

## Form Behavior

- Validation: Validate on blur/submit.
- Error copy: Place directly under the input (`text-sm text-red-500`).

<!-- unslop:end missing-form-validation -->

## Anti-AI-Slop Guidelines

- Use only task-specific vector symbols for navigation and actions. Do not use decorative anatomical motifs or generic AI glyphs; select standard icons that describe the action or destination.

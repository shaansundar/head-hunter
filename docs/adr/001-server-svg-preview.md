# ADR 001: Server-side SVG is the primary live preview

- Status: accepted (2026-11-30, Phase 3)
- Context: SPEC §9.4 planned the Resume Studio preview on typst.ts (WASM in the browser) with a server-SVG fallback. PLAN's risk table already said "start with server-side SVG preview; typst.ts is an enhancement".

## Decision

The Studio previews through `POST /api/studio/preview`, which runs the same Typst CLI, template project and bundled fonts as the final PDF compile and returns SVG pages plus the fit check. typst.ts stays an optional enhancement and is not built in v1.

## Why

- Measured on this Mac: about 40–60 ms per render for a one-page resume, so the round trip (250 ms debounce excluded) stays well under the 500 ms target. The e2e suite asserts it.
- The preview is byte-for-byte the same engine, Typst version and fonts as the published PDF, so "the final PDF matches the preview" holds by construction. With typst.ts the browser's Typst version and font loading would have to be kept in lockstep with the CLI.
- No WASM bundling, font serving or worker plumbing in Next.js.

## Consequences

- Preview needs the web server (local only, so this costs nothing).
- If typing latency ever becomes a problem on long documents, typst.ts can be added behind the same `Preview` shape in `components/studio/studio.tsx` without changing anything else.

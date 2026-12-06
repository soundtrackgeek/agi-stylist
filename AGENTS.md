# Agent Instructions — Paint Quest (`agi-stylist`)

## Git Workflow (Required)

- **Commit and push every completed change.** Do not leave finished work unstaged or unpushed in the working tree.
- **Always provide a live test link.** After implementing or changing user-facing features, ensure the dev server (`pnpm dev` on `http://localhost:5250`) is running and include direct clickable deep links (`http://localhost:5250/#/scene/...`) so the user can test the changes immediately.
- Before committing:
  1. Run `pnpm typecheck` and `pnpm build` to verify TypeScript types and the Vite bundle.
  2. Run relevant unit tests (`pnpm test` or targeted `pnpm vitest run --config app/vite.config.ts <file>`).
  3. Run `pnpm lint:pic` whenever `.pic` scenes or PicScript compiler logic are modified.
  4. Run relevant Playwright E2E tests (`pnpm exec playwright test -c app/playwright.config.ts ...`) when changing browser viewer behavior.
- Use clear, imperative commit messages summarizing the feature or fix, then push to `origin` (never force-push unless explicitly requested).

## Project Structure

- `app/src/engine/` — Pure-TS Sierra AGI rasterizer, priority screen, AGI v2 binary encoder/decoder, live animations, Ego sprite/collision, and playable adventure parser/state.
- `app/src/lang/` — PicScript lexer, parser, evaluator, and `stdlib.pic`.
- `app/src/app/` — Browser viewer (Vite + TypeScript + p5.js).
- `app/scripts/` — CLI tools (`render.ts`, `lint-pic.ts`, `export-agi.ts`, `mcp-server.ts`, etc.).
- `scenes/` — PicScript scenes (`custom/`, `examples/`, `handmade/`, `kq1/`, `kq6/`, `myst/`, `sketches/`).
- `skills/` — LLM authoring skills and PicScript references.

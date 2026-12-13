# AGENTS.md — Standing Rules & Architecture

## Standing Rules

1. **Never commit secrets.** Use `.env.example` only. Real values go in Dockhand's encrypted environment variables.
2. **Keep `README.md` up to date** with the environment variables, port, volume, and deploy steps.
3. **Every domain rule in Section 4 must have unit tests (time-mocked).** All "now" access goes through `src/clock.js`.
4. **For frontend HTML/CSS/JS, use the `modern-web-guidance` skill before writing UI code.**
5. **Every commit must follow the SemVer commit convention** (`fix:` / `[patch]`, `feat:` / `[minor]`, `feat!:` / `BREAKING CHANGE:` / `[major]`) enforced by `.githooks` and CI.

## Architecture Overview

- **Runtime:** Node.js 22 LTS (ES modules), Fastify 5, SQLite (`better-sqlite3`, WAL mode), Luxon (`Europe/London`), Eta templates.
- **Domain (`src/domain/`):** Pure functions for weeks, schedules, assignments, triggers, holidays/school hours, locks, and occurrence transitions.
- **Services (`src/services/`):** Auth (`argon2id`, sessions, lockout, API tokens), occurrences, scheduler (60s loop), notifications (Web Push + quiet/school hours), Home Assistant webhook + reconciliation, nightly `VACUUM INTO` backups.
- **Frontend (`src/views/`, `public/`):** Server-rendered HTML with progressive enhancement, native `<dialog>`, container queries, CSS `:has()`, `light-dark()` + `prefers-color-scheme`, and Web Push PWA (`manifest.webmanifest`, `sw.js`).

## Design System

- **CSS Layers (`public/styles.css`):** `@layer tokens, base, layout, components, utilities;`. Always use semantic tokens (`--bg`, `--surface`, `--border`, `--text`, `--muted`, `--brand`, `--danger`, `--success`, `--warn`) and existing `.ds-*` / `.btn` / `.card` classes instead of ad-hoc styles.
- **Reusable Eta Partials (`src/views/components/`):**
  - `chore-row.eta` (`overdue`, `default`, `pending`, `done`)
  - `progress-ring.eta` (native `<progress class="ds-ring">` with `conic-gradient()` + `@property --value`)
  - `lock-pill.eta`
  - `alert.eta`
  - `quick-pause-card.eta`

## Commands

- `npm test` — run Vitest unit & route tests
- `npm run lint` — run ESLint
- `npm run format:check` — verify Prettier formatting
- `npm start` — start Fastify server
- `npm run seed` — run idempotent seed data script
- `npm run create-user` — create a parent or child user
- `npm run version:check` — verify `package.json` & `package-lock.json` SemVer sync
- `npm run version:bump -- <major|minor|patch>` — manually bump the app version

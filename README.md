# Lead Desk

## Project Overview

Lead Desk collects enquiries from a contact form embedded on client websites, lists them for the sales and accounts teams, and prepares a morning summary of the previous day's leads for the sales head. It supports lead submission with idempotency, lead management with team-based access control, follow-up notes, daily lead statistics in IST, and a daily digest endpoint. Emails are stored in the SQLite `outbox` table rather than actually sent.

## Tech Stack

- **Frontend:** React 19
- **Backend:** Node.js (ES modules) and Express 5
- **Database:** SQLite via built-in `node:sqlite` (`DatabaseSync`)
- **Testing:** Built-in `node:test` and `node:assert/strict`
- **Build tools:** Vite 7 and `@vitejs/plugin-react`

## Project Structure

```text
server/
  index.js              API entry point (opens DB, runs migrations, starts server)
  app.js                Express routes and middleware
  db.js                 SQLite connection and transactional migration runner
  migrate.js            Applies pending migrations (npm run migrate)
  seed.js               Seeds 5 users, 400 leads, and sample notes (npm run seed)
  lib/
    access.js           Role- and team-based lead visibility rules
    digest.js           Previous-day IST digest window and summary builder
    mailer.js           Simulated mailer writing to the outbox table
  migrations/           Numbered SQL migrations (001–006)
web/
  index.html
  src/
    api.js              Fetch wrapper (sends x-user-id) and IST formatter
    App.jsx             Navigation and user switcher
    Dashboard.jsx       Leads today count and manual digest trigger
    EnquiryForm.jsx     Public enquiry form with double-submit guard
    LeadList.jsx        Scoped leads table
    LeadDetail.jsx      Lead details and notes form
test/
  helpers.js            In-memory test server helper
  leads.test.js         API, migration, timezone, performance, and access tests
data/
  lead-desk.db          Local SQLite database (gitignored)
INCIDENTS.md            Root-cause analysis and fixes for Bugs 1–6
vite.config.js          Vite config (proxies /api to localhost:4000)
```

## Prerequisites

- **Node.js** `>=22.13` (required for built-in `node:sqlite`)
- **npm**

## Local Setup

1. Install dependencies:

   ```bash
   npm install
   ```

2. Run database migrations (creates `data/lead-desk.db` if it does not exist, and applies pending files in `server/migrations/`):

   ```bash
   npm run migrate
   ```

3. Seed sample users, leads, and notes (skips if `users` already has rows; delete `data/lead-desk.db` first to reseed):

   ```bash
   npm run seed
   ```

4. Start the API and web app in two separate terminals:

   ```bash
   npm run server   # API on http://localhost:4000
   npm run web      # Web app on http://localhost:5173
   ```

   Open `http://localhost:5173` in your browser. Vite proxies `/api` requests to `http://localhost:4000`.

   The server reads two optional environment variables:
   - `DB_PATH` — path to the SQLite database file (default: `data/lead-desk.db`)
   - `PORT` — API listening port (default: `4000`)

   There is no login screen. Pick a user from the **Signed in as** menu at the top (`Asha Rao` admin, `Ravi Menon` sales manager, `Meera Shah` accounts manager, `Kabir Singh` sales member, `Neha Iyer` accounts member). The frontend sends that user's id in the `x-user-id` header.

   To inspect simulated emails written to `outbox`:

   ```bash
   node --input-type=module -e "import { DatabaseSync } from 'node:sqlite'; console.table(new DatabaseSync('data/lead-desk.db', { readOnly: true }).prepare('SELECT * FROM outbox ORDER BY id DESC LIMIT 10').all())"
   ```

   *(On Windows PowerShell where `npm.ps1` is blocked by execution policy, use `npm.cmd` or run the `node` commands directly.)*

## Testing

Run the full test suite:

```bash
node --test test/
```

Build the frontend bundle:

```bash
npm run build
```

The test suite (`test/leads.test.js`) covers health checks, enquiry validation and creation, IST daily digest windows across timezones, database-backed daily stats persistence and rollover, `GET /api/leads` N+1 query prevention and indexes, role/team-based access control across list/detail/notes endpoints, note backfill migration and seed behavior, and idempotent/concurrent enquiry submissions.

## Production Notes

- Set `NODE_ENV=production` where appropriate in your runtime environment.
- Set `DB_PATH` to a persistent storage location so the SQLite database survives restarts and is writable by the running process.
- Run `npm run migrate` before serving traffic. `server/index.js` also runs pending migrations on startup, and migrations `001`–`003` are already applied in production—always add new numbered SQL files in `server/migrations/` rather than editing applied migrations.
- Keep database files and WAL/SHM sidecars out of version control (`.gitignore` already ignores `data/*.db` and `data/*.db-*`).
- For file-backed databases, `server/db.js` enables `PRAGMA foreign_keys = ON` and `PRAGMA journal_mode = WAL`. SQLite WAL mode requires shared-memory access on a local POSIX filesystem and is not safe on arbitrary network filesystems; multi-instance or serverless deployments (such as Lambda) should use a single shared hosted SQLite service rather than per-instance local files.
- The current implementation uses a client-supplied `x-user-id` header with no real authentication, sessions, or tokens, and `POST /api/internal/digest` has no auth check or duplicate-run guard. `server/lib/mailer.js` only writes to the `outbox` table and does not integrate with an email provider.

## Bug Fixes

The six assignment issues fixed in this repository are summarized below. See [INCIDENTS.md](INCIDENTS.md) for root causes, changes, and regression tests.

1. **Bug 1:** Leads coming late at night missing from next morning's summary — fixed missing `+05:30` IST offset on digest window `start` (`server/lib/digest.js`).
2. **Bug 2:** Leads today counter sometimes drops to zero on live site — replaced in-memory counter with a SQLite query scoped to today in IST (`server/app.js`).
3. **Bug 3:** Leads list takes several seconds to load — eliminated N+1 queries in `GET /api/leads` and added indexes (`server/app.js`, `server/migrations/004_indexes.sql`).
4. **Bug 4:** Sales manager can see leads belonging to Accounts team — restricted managers to their own team in `leadScope()` and applied scoping to detail and note routes (`server/lib/access.js`, `server/app.js`).
5. **Bug 5:** After latest DB migration, notes on every lead show empty — backfilled `NULL` note `content` from `body` and updated seeding to populate both columns (`server/migrations/005_backfill_note_content.sql`, `server/seed.js`).
6. **Bug 6:** Some people get thank-you message twice and lead appears twice — added a partial unique index on `submission_id`, atomic insert-before-email idempotency, and a frontend double-submit guard (`server/migrations/006_unique_submission_id.sql`, `server/app.js`, `web/src/EnquiryForm.jsx`).

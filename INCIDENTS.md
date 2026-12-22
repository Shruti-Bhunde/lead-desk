# Incident Report — Lead Desk

This document records the six bugs investigated and resolved in the Lead Desk repository, using the original Marketing Mojito Software Developer Internship assignment numbering and titles.

All fixes were verified locally with the automated test suite (`node --test test/`: **18/18 passed**, 0 failed). No production deployment or live-environment verification is claimed here.

> Existing migrations `001_init.sql`, `002_notes.sql`, and `003_notes_content.sql` were left untouched because they are recorded as already applied in production (per `README.md`). All schema, index, and backfill changes were introduced via new numbered migrations (`004`–`006`).

---

## Summary

| Bug | Title | Primary Files | Migrations |
|---|---|---|---|
| Bug 1 | Leads coming late at night missing from next morning's summary | `server/lib/digest.js`, `test/leads.test.js` | — |
| Bug 2 | Leads today counter sometimes drops to zero on live site | `server/app.js`, `test/leads.test.js` | — |
| Bug 3 | Leads list takes several seconds to load with a few hundred leads | `server/app.js`, `test/leads.test.js` | `004_indexes.sql` |
| Bug 4 | Sales manager can see leads belonging to Accounts team | `server/lib/access.js`, `server/app.js`, `test/leads.test.js` | — |
| Bug 5 | After latest DB migration, notes on every lead show empty | `server/seed.js`, `test/leads.test.js` | `005_backfill_note_content.sql` |
| Bug 6 | Some people get thank-you message twice and lead appears twice | `server/app.js`, `web/src/EnquiryForm.jsx`, `test/leads.test.js` | `006_unique_submission_id.sql` |

---

## Bug 1 – Leads coming late at night missing from next morning's summary

### Issue
Leads received during the early IST hours (`00:00:00` to `05:29:59.999 IST`, corresponding to `18:30:00Z` to `23:59:59.999Z` the previous UTC evening) were omitted from the next morning's daily digest email.

### Root Cause
In `server/lib/digest.js`, `digestWindow(now)` calculated the previous IST calendar date (`ymd`), but constructed the two range boundaries inconsistently:
- `start` used `new Date(\`${ymd}T00:00:00\`)` without a timezone offset, causing JavaScript to interpret midnight in the Node.js process's **local** timezone.
- `end` explicitly included the IST offset (`new Date(\`${ymd}T23:59:59.999+05:30\`)`).

Because `leads.created_at` stores fixed-width UTC ISO-8601 strings (`strftime('%Y-%m-%dT%H:%M:%fZ', 'now')` in `server/migrations/001_init.sql`), any server running in a non-IST timezone computed the wrong lower bound. Under `TZ=UTC`, `start` resolved to `00:00:00.000Z` (`05:30:00 IST`), silently dropping 5.5 hours of leads each day.

### Fix Implemented
Updated `server/lib/digest.js` (`digestWindow`) to explicitly anchor `start` to IST (`+05:30`) with millisecond precision matching `end`:

```js
// Explicitly specify the IST (+05:30) offset so window boundaries do not depend on local timezone.
const start = new Date(`${ymd}T00:00:00.000+05:30`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

No changes were made to `runDigest()`, the digest email format, or `POST /api/internal/digest`.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 1: digestWindow covers full previous IST day regardless of process timezone` — executes `digestWindow()` in child Node processes under `UTC`, `Asia/Kolkata`, `Asia/Tokyo`, and `America/New_York` and asserts identical UTC bounds (`2026-12-20T18:30:00.000Z` to `2026-12-21T18:29:59.999Z`).
- `BUG 1: daily digest includes 00:00-05:30 IST leads when server runs in UTC` — runs `POST /api/internal/digest` in a `TZ=UTC` process with boundary timestamps spanning `2026-12-20T18:29:59.999Z` through `2026-12-21T18:30:00.000Z` and verifies the exact lead list and `outbox` email contents.
- `BUG 1: digestWindow handles IST midnight and year boundaries` — verifies exact IST midnight rollover and the `2026-12-31` / `2027-01-01` transition.

### Verification
- Verified prior to the fix that the UTC digest window and end-to-end digest tests failed (`start` resolved to `2026-12-21T00:00:00.000Z`; only 2 of 5 expected leads were returned).
- Verified after the fix that the full suite passes locally with `node --test test/` (18/18 passed). Previously also verified passing across `TZ=UTC`, `TZ=America/New_York`, and `TZ=Asia/Tokyo` during Bug 1 verification.

---

## Bug 2 – Leads today counter sometimes drops to zero on live site

### Issue
The dashboard's **Leads today** count (`GET /api/stats`) occasionally dropped to `0` on the deployed multi-instance environment even though it appeared to work on a single local process.

### Root Cause
In `server/app.js`, `leadsToday` and `counterDay` were stored in process-local JavaScript variables instead of being queried from SQLite:
- On restarts or AWS Lambda cold starts (described in `README.md`), the counter reset to `0`.
- Concurrent server instances maintained separate, inconsistent counts.
- `GET /api/stats` never checked for date rollover, so stale counts persisted after midnight until a new lead arrived.
- `clock().toDateString()` relied on the host machine's local timezone rather than IST (`Asia/Kolkata`).

### Fix Implemented
Updated `server/app.js`:
- Removed the in-memory `leadsToday` and `counterDay` variables and the increment block inside `POST /api/leads`.
- Imported `digestWindow` from `server/lib/digest.js` and updated `GET /api/stats` to query SQLite directly for the current IST calendar day:

```js
app.get('/api/stats', (req, res) => {
  // Pass tomorrow to digestWindow() to reuse its IST day bounds for today.
  const { start, end } = digestWindow(new Date(clock().getTime() + 24 * 60 * 60 * 1000));
  const { leadsToday } = db
    .prepare('SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at <= ?')
    .get(start.toISOString(), end.toISOString());
  res.json({ leadsToday });
});
```

The `{ leadsToday }` API response format and frontend polling behavior in `web/src/Dashboard.jsx` remain unchanged.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 2: leadsToday persists across new app instances sharing the same database` — creates a lead on one `createApp` instance, starts a second `createApp` instance against the same SQLite database, and asserts `GET /api/stats` returns `1`.
- `BUG 2: leadsToday rolls over at IST midnight regardless of process timezone` — runs under `TZ=UTC` with leads straddling IST midnight and verifies `leadsToday` changes from `2` to `1` at `2026-12-21T18:30:00.000Z` (`2026-12-22 00:00:00 IST`) with no new writes.

### Verification
- Verified both tests failed before the fix (`0 !== 1` on a fresh instance and `0 !== 2` before IST midnight).
- Verified after the fix with `node --test test/` (18/18 passed).

---

## Bug 3 – Leads list takes several seconds to load with a few hundred leads

### Issue
Loading the leads list (`GET /api/leads`) took several seconds even with only a few hundred records.

### Root Cause
Two combined issues caused poor performance:
1. **N+1 queries in `server/app.js`:** `GET /api/leads` executed 1 query to fetch leads, then looped over every row to run up to 2 extra queries per lead—one lookup on `users` for `owner_name` (when `owner_id` was non-null) and one `SELECT COUNT(*) FROM notes WHERE lead_id = ?` query. For the 400 seeded leads (267 owned), that produced 668 SQL queries per request (plus 1 for `requireUser`). With ~10 ms hosted SQLite round trips documented in `README.md`, that equated to several seconds per load.
2. **Missing indexes:** No explicit indexes existed on `leads(created_at)`, `notes(lead_id)`, or `leads(team, owner_id)`. `EXPLAIN QUERY PLAN` showed full table scans on `notes` and a temporary B-tree sort for `ORDER BY created_at DESC`.

### Fix Implemented
1. **`server/app.js`:** Replaced the N+1 loop in `GET /api/leads` with a single SQL query using a `LEFT JOIN` on `users` and a correlated scalar subquery for `notes_count`:

```sql
SELECT leads.*,
       users.name AS owner_name,
       (SELECT COUNT(*) FROM notes WHERE notes.lead_id = leads.id) AS notes_count
FROM leads
LEFT JOIN users ON users.id = leads.owner_id
WHERE ${scope.where}
ORDER BY leads.created_at DESC
```

This reduces the endpoint to 1 SQL query (2 total including `requireUser`) while preserving the exact response fields (`leads.*`, `owner_name`, `notes_count`).

2. **`server/migrations/004_indexes.sql`:** Added three indexes without altering migrations `001`–`003`:
   - `idx_leads_created_at` on `leads (created_at DESC)` — supports newest-first ordering and date-range counts.
   - `idx_notes_lead_id` on `notes (lead_id)` — supports note counts and per-lead note lookups via covering index scan.
   - `idx_leads_team_owner` on `leads (team, owner_id)` — supports team/owner scoped queries.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 3: GET /api/leads avoids N+1 queries and returns accurate owner_name and notes_count` — seeds 20 leads (10 owned, 10 unassigned) with 0–2 notes each, counts `db.prepare` calls, asserts exactly `2` queries total (`requireUser` + list query), and validates ordering, `owner_name`, and `notes_count`.
- `BUG 3: indexes exist for leads ordering, scoping, and note lookups` — checks `sqlite_master` for `idx_leads_created_at`, `idx_notes_lead_id`, and `idx_leads_team_owner`.

### Verification
- Verified prior to the fix that the 20-lead test executed `32` queries instead of `2` and that `idx_leads_created_at` was missing.
- Verified with `EXPLAIN QUERY PLAN` on a migrated in-memory database during Bug 3 implementation that admin list queries use `idx_leads_created_at` (no temp B-tree sort) and `idx_notes_lead_id` (covering index scan), member list queries use `idx_leads_team_owner` and `idx_notes_lead_id`, and `GET /api/stats` uses a covering index search on `idx_leads_created_at`.
- Verified after the fix with `node --test test/` (18/18 passed).

---

## Bug 4 – Sales manager can see leads belonging to Accounts team

### Issue
Users with the `manager` role in the `sales` team could see and access leads belonging to the `accounts` team.

### Root Cause
1. In `server/lib/access.js`, `leadScope(user)` returned `{ where: '1 = 1', params: [] }` for both `admin` and `manager`, contradicting the documented rule that managers should only see leads in their own team.
2. In `server/app.js`, `GET /api/leads/:id` and `POST /api/leads/:id/notes` queried `leads` only by `id` without applying `leadScope(req.user)`, allowing any authenticated user to read or add notes to out-of-scope leads by ID.

### Fix Implemented
1. **`server/lib/access.js`:** Separated `manager` from `admin` in `leadScope(user)`:
   - `admin`: `{ where: '1 = 1', params: [] }` (all leads)
   - `manager`: `{ where: 'leads.team = ?', params: [user.team] }` (own team only)
   - `member`: unchanged (`leads.team = ? AND (leads.owner_id = ? OR leads.owner_id IS NULL)`)
2. **`server/app.js`:** Reused `leadScope(req.user)` on both `GET /api/leads/:id` and `POST /api/leads/:id/notes`:
   - `WHERE id = ? AND (${scope.where})` with `...scope.params` (parentheses preserve operator precedence for the member role's `OR` clause).
   - Out-of-scope leads return `404 { error: 'Lead not found' }`, matching missing-lead behavior without leaking lead existence.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 4: enforces team-based access across list, detail, and notes endpoints` — verifies:
  - `admin` lists all 3 leads across both teams.
  - `sales` manager lists only `sales` leads and receives `404` on `GET /api/leads/:id` and `POST /api/leads/:id/notes` for an `accounts` lead.
  - `accounts` manager lists only `accounts` leads and receives `200` on their own team's lead detail.
  - `sales` member lists only unassigned `sales` leads and receives `404` when reading or commenting on another user's assigned lead.

### Verification
- Verified the test failed before the fix.
- Verified after the fix with `node --test test/` (18/18 passed).

---

## Bug 5 – After latest DB migration, notes on every lead show empty

### Issue
After migration `003_notes_content.sql` was applied, existing notes on every lead rendered as empty text.

### Root Cause
1. In `server/migrations/003_notes_content.sql`:
   ```sql
   ALTER TABLE notes ADD COLUMN content TEXT;
   UPDATE notes SET content = body WHERE content IS NOT NULL;
   ```
   Because the newly added `content` column starts as `NULL` for every existing row, the inverted `WHERE content IS NOT NULL` condition updated zero rows. `GET /api/leads/:id` selects `notes.content AS text`, so all legacy notes returned `text: null` (all 399 notes in the local `data/lead-desk.db` snapshot had `content IS NULL`).
2. Additionally, `server/seed.js` executed `migrate(db)` before seeding sample rows, and its `INSERT INTO notes` statement only populated `body`—leaving `content` as `NULL` on freshly seeded databases.

### Fix Implemented
1. **`server/migrations/005_backfill_note_content.sql`:** Added a new migration (without modifying `001`–`004`):
   ```sql
   UPDATE notes SET content = body WHERE content IS NULL;
   ```
   This restores `content` from `body` only where `content IS NULL`, preserving any existing non-null `content` values.
2. **`server/seed.js`:** Updated the sample notes `INSERT` statement to populate both `body` and `content` with the same `noteText` value so freshly seeded databases do not create notes with `content = NULL`.
3. `GET /api/leads/:id` in `server/app.js` already selects `notes.content AS text` and writes new notes to both `body` and `content`, so no API changes were needed.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 5: migration 005 backfills NULL note content without overwriting existing content` — simulates a database migrated through `001`–`004`, inserts a legacy note (`content = NULL`) and a newer note (`body = 'Old body text'`, `content = 'Existing updated content'`), runs `migrate(db)`, asserts `005_backfill_note_content.sql` ran, and confirms `GET /api/leads/:id` returns `['Legacy follow-up note', 'Existing updated content']`.
- `BUG 5: seed.js populates both body and content for seeded notes` — runs `server/seed.js` against a temporary SQLite file and asserts all seeded notes have non-null `content` equal to `body`.

### Verification
- Verified the backfill test failed before adding `005_backfill_note_content.sql` and the seed test failed before updating `server/seed.js` (`399 !== 0` rows had `content IS NULL` or `content != body`).
- Verified after both fixes with `node --test test/` (18/18 passed).

---

## Bug 6 – Some people get thank-you message twice and lead appears twice

### Issue
Submitting the enquiry form twice (e.g., on slow mobile connections) created duplicate lead records in SQLite and sent duplicate thank-you emails to the enquirer.

### Root Cause
1. `leads.submission_id` in `server/migrations/001_init.sql` had no `UNIQUE` constraint or unique index.
2. `POST /api/leads` in `server/app.js` performed no idempotency check on `submission_id`.
3. `await mailer.send(...)` ran **before** `INSERT INTO leads`, so sequential retries and concurrent requests both sent thank-you emails and inserted duplicate rows (and a failed insert could still send an email).
4. `web/src/EnquiryForm.jsx` did not disable the submit button while a request was in flight, allowing rapid repeated taps with the same `submissionId`.

### Fix Implemented
1. **`server/migrations/006_unique_submission_id.sql`:**
   - Preserves all existing lead rows by clearing `submission_id` to `NULL` on later duplicate rows while keeping the earliest row's (`MIN(id)`) `submission_id`.
   - Creates a partial unique index:
     ```sql
     CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
       ON leads (submission_id)
       WHERE submission_id IS NOT NULL;
     ```
2. **`server/app.js` (`POST /api/leads`):**
   - Normalizes non-string or blank `submission_id` values to `null`.
   - Executes the insert **atomically before sending email**:
     ```sql
     INSERT INTO leads (name, email, phone, message, team, submission_id)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(submission_id) WHERE submission_id IS NOT NULL DO NOTHING
     ```
   - When `result.changes === 0` (sequential retry or losing concurrent request), looks up the existing lead's `id`, skips `mailer.send()`, and returns `200 { id: existing.id, duplicate: true }`.
   - When `result.changes === 1` (first/winning request), sends the thank-you email to `email.trim()` and returns `201 { id }`.
3. **`web/src/EnquiryForm.jsx`:** Added a `submitting` boolean state to ignore re-entrant submissions, disable the Send button (`Sending...`) while in flight, and reset in `finally` while keeping the same `submissionId` if the request fails so retries remain idempotent.

### Regression Tests
Added in `test/leads.test.js`:
- `BUG 6: repeated submissions with the same submission_id create one lead and send one email` — asserts `201` then `200` with the same `id`, `1` lead row, and `1` `outbox` row.
- `BUG 6: concurrent submissions with the same submission_id create one lead and send one email` — sends two concurrent `POST /api/leads` requests via `Promise.all` with the same `submission_id` and asserts statuses `[200, 201]`, matching `id`, `1` lead row, and `1` `outbox` row.
- `BUG 6: different submission_ids create separate leads` — asserts both return `201` with distinct IDs, `2` leads, and `2` `outbox` rows.
- `BUG 6: migration 006 deduplicates existing submission_ids without deleting leads` — inserts duplicate `submission_id` rows and `NULL` rows on a DB migrated through `001`–`005`, runs `migrate(db)`, asserts all 4 rows remain (earliest keeps `submission_id`, later becomes `NULL`), and verifies another duplicate insert throws a `UNIQUE` error.

*(The migration assertions in the Bug 5 and Bug 6 tests use `ran.includes(...)` so adding subsequent migrations does not break earlier tests.)*

### Verification
- Verified prior to the fix that repeated submission returned `201` instead of `200`, concurrent submissions created `2` leads instead of `1`, and `006_unique_submission_id.sql` was missing.
- Verified after the fix with `node --test test/` (18/18 passed).
- Verified frontend compilation with `npm.cmd run build` during Bug 6 verification (built cleanly in 1.05s).

---

## Overall Verification

Command executed against the final codebase:

```powershell
node --test test/
```

Result: **18 tests, 18 passed, 0 failed, 0 cancelled, 0 skipped, 0 todo** (`duration_ms 3645.1342`).

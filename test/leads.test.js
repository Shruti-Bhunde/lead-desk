import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startTestServer, addUser } from './helpers.js';
import { createApp } from '../server/app.js';
import { openDb, migrate } from '../server/db.js';
import { digestWindow } from '../server/lib/digest.js';

test('health check responds', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/health');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { ok: true });
  await t.close();
});

test('enquiry form creates a lead and sends a thank-you email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Test Person', email: 'test@mail.example', message: 'Hello' },
  });
  assert.equal(res.status, 201);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});

test('enquiry form rejects a missing email', async () => {
  const t = await startTestServer();
  const res = await t.request('/api/leads', { method: 'POST', body: { name: 'A', message: 'Hi' } });
  assert.equal(res.status, 400);
  await t.close();
});

test('admin can list leads', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  await t.request('/api/leads', { method: 'POST', body: { name: 'A', email: 'a@mail.example', message: 'Hi' } });
  const res = await t.request('/api/leads', { userId: 1 });
  assert.equal(res.status, 200);
  assert.equal(res.body.length, 1);
  await t.close();
});

test('BUG 1: digestWindow covers full previous IST day regardless of process timezone', () => {
  // 2026-12-22 09:00:00 IST (03:30:00Z) -> yesterday is 2026-12-21 IST
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date('2026-12-22T03:30:00.000Z'));
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;
  for (const tz of ['UTC', 'Asia/Kolkata', 'Asia/Tokyo', 'America/New_York']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      env: { ...process.env, TZ: tz },
      encoding: 'utf8',
    });
    assert.deepEqual(
      JSON.parse(out),
      {
        ymd: '2026-12-21',
        start: '2026-12-20T18:30:00.000Z',
        end: '2026-12-21T18:29:59.999Z',
      },
      `Wrong digest window for TZ=${tz}`,
    );
  }
});

test('BUG 1: daily digest includes 00:00-05:30 IST leads when server runs in UTC', () => {
  const script = `
    import { startTestServer } from './test/helpers.js';
    const t = await startTestServer({ clock: () => new Date('2026-12-22T03:30:00.000Z') });
    const insert = t.db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    const samples = [
      ['Before IST Start', 'before@mail.example', '2026-12-20T18:29:59.999Z'],
      ['Exact IST Start', 'start@mail.example', '2026-12-20T18:30:00.000Z'],
      ['Early IST 01:45', 'early@mail.example', '2026-12-20T20:15:00.000Z'],
      ['Before UTC Midnight', 'preutc@mail.example', '2026-12-20T23:59:59.999Z'],
      ['Exact UTC Midnight', 'utc0@mail.example', '2026-12-21T00:00:00.000Z'],
      ['Exact IST End', 'end@mail.example', '2026-12-21T18:29:59.999Z'],
      ['After IST End', 'after@mail.example', '2026-12-21T18:30:00.000Z'],
    ];
    for (const [name, email, createdAt] of samples) {
      insert.run(name, email, 'Enquiry', 'sales', createdAt);
    }
    const res = await t.request('/api/internal/digest', { method: 'POST' });
    const mail = t.db.prepare('SELECT to_addr, subject, body FROM outbox ORDER BY id DESC LIMIT 1').get();
    await t.close();
    console.log(JSON.stringify({ status: res.status, body: res.body, mail }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const { status, body, mail } = JSON.parse(out);
  assert.equal(status, 200);
  assert.equal(body.date, '2026-12-21');
  assert.equal(body.count, 5);
  assert.deepEqual(
    body.leads.map((l) => l.name),
    ['Exact IST Start', 'Early IST 01:45', 'Before UTC Midnight', 'Exact UTC Midnight', 'Exact IST End'],
  );
  assert.equal(mail.to_addr, 'sales-head@leaddesk.example');
  assert.equal(mail.subject, 'Lead summary for 2026-12-21');
  assert.equal(
    mail.body,
    [
      '5 new leads on 2026-12-21:',
      '- Exact IST Start (start@mail.example), sales',
      '- Early IST 01:45 (early@mail.example), sales',
      '- Before UTC Midnight (preutc@mail.example), sales',
      '- Exact UTC Midnight (utc0@mail.example), sales',
      '- Exact IST End (end@mail.example), sales',
    ].join('\n'),
  );
});

test('BUG 1: digestWindow handles IST midnight and year boundaries', () => {
  // 2026-12-22 00:00:00 IST (2026-12-21T18:30:00.000Z) -> yesterday is 2026-12-21 IST
  const atMidnight = digestWindow(new Date('2026-12-21T18:30:00.000Z'));
  assert.equal(atMidnight.ymd, '2026-12-21');
  assert.equal(atMidnight.start.toISOString(), '2026-12-20T18:30:00.000Z');
  assert.equal(atMidnight.end.toISOString(), '2026-12-21T18:29:59.999Z');

  // 2027-01-01 09:00:00 IST (03:30:00Z) -> yesterday is 2026-12-31 IST
  const newYear = digestWindow(new Date('2027-01-01T03:30:00.000Z'));
  assert.equal(newYear.ymd, '2026-12-31');
  assert.equal(newYear.start.toISOString(), '2026-12-30T18:30:00.000Z');
  assert.equal(newYear.end.toISOString(), '2026-12-31T18:29:59.999Z');
});

test('BUG 2: leadsToday persists across new app instances sharing the same database', async () => {
  const first = await startTestServer();
  const created = await first.request('/api/leads', {
    method: 'POST',
    body: { name: 'Riya', email: 'riya@mail.example', message: 'Hello' },
  });
  assert.equal(created.status, 201);

  const firstStats = await first.request('/api/stats');
  assert.equal(firstStats.status, 200);
  assert.equal(firstStats.body.leadsToday, 1);

  // Simulate a restart or another Lambda instance using the same DB.
  const secondServer = await new Promise((resolve) => {
    const s = createApp({ db: first.db }).listen(0, () => resolve(s));
  });
  const secondRes = await fetch(`http://127.0.0.1:${secondServer.address().port}/api/stats`);
  const secondBody = await secondRes.json();

  await new Promise((r) => secondServer.close(r));
  await first.close();

  assert.equal(secondRes.status, 200);
  assert.equal(secondBody.leadsToday, 1);
});

test('BUG 2: leadsToday rolls over at IST midnight regardless of process timezone', () => {
  const script = `
    import { openDb, migrate } from './server/db.js';
    import { createApp } from './server/app.js';

    const db = openDb(':memory:');
    migrate(db);
    const insert = db.prepare(
      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'
    );
    insert.run('Before Dec 21', 'a@mail.example', 'Hi', 'sales', '2026-12-20T18:29:59.999Z');
    insert.run('Dec 21 Start', 'b@mail.example', 'Hi', 'sales', '2026-12-20T18:30:00.000Z');
    insert.run('Dec 21 End', 'c@mail.example', 'Hi', 'sales', '2026-12-21T18:29:59.999Z');
    insert.run('Dec 22 Start', 'd@mail.example', 'Hi', 'sales', '2026-12-21T18:30:00.000Z');

    let now = new Date('2026-12-21T18:29:59.999Z'); // 2026-12-21 23:59:59.999 IST
    const server = await new Promise((resolve) => {
      const s = createApp({ db, clock: () => now }).listen(0, () => resolve(s));
    });
    const base = 'http://127.0.0.1:' + server.address().port;

    const beforeMidnight = await (await fetch(base + '/api/stats')).json();
    now = new Date('2026-12-21T18:30:00.000Z'); // 2026-12-22 00:00:00.000 IST
    const afterMidnight = await (await fetch(base + '/api/stats')).json();

    await new Promise((r) => server.close(r));
    console.log(JSON.stringify({ beforeMidnight, afterMidnight }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const { beforeMidnight, afterMidnight } = JSON.parse(out);
  assert.equal(beforeMidnight.leadsToday, 2);
  assert.equal(afterMidnight.leadsToday, 1);
});

test('BUG 3: GET /api/leads avoids N+1 queries and returns accurate owner_name and notes_count', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'member', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, phone, message, team, owner_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');

  for (let i = 0; i < 20; i++) {
    const ownerId = i % 2 === 0 ? 2 : null;
    const createdAt = new Date(Date.UTC(2026, 11, 20, 10, i, 0)).toISOString();
    const { lastInsertRowid } = insertLead.run(
      `Lead ${i}`,
      `lead${i}@mail.example`,
      null,
      `Message ${i}`,
      'sales',
      ownerId,
      createdAt,
    );
    for (let n = 0; n < i % 3; n++) {
      insertNote.run(lastInsertRowid, 1, `Note ${n}`, `Note ${n}`);
    }
  }

  let queryCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    queryCount += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  await t.close();

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 20);
  // 1 query for requireUser + 1 query for the leads list (no per-lead queries).
  assert.equal(queryCount, 2, `Expected 2 queries (no N+1), got ${queryCount}`);

  // Ordered newest first (Lead 19 -> Lead 0).
  assert.equal(res.body[0].name, 'Lead 19');
  assert.equal(res.body[0].owner_name, null);
  assert.equal(res.body[0].notes_count, 19 % 3);

  assert.equal(res.body[1].name, 'Lead 18');
  assert.equal(res.body[1].owner_name, 'User 2');
  assert.equal(res.body[1].notes_count, 18 % 3);
});

test('BUG 3: indexes exist for leads ordering, scoping, and note lookups', async () => {
  const t = await startTestServer();
  const names = t.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_%'")
    .all()
    .map((r) => r.name);
  await t.close();

  assert.ok(names.includes('idx_leads_created_at'), 'Missing idx_leads_created_at');
  assert.ok(names.includes('idx_notes_lead_id'), 'Missing idx_notes_lead_id');
  assert.ok(names.includes('idx_leads_team_owner'), 'Missing idx_leads_team_owner');
});

test('BUG 4: enforces team-based access across list, detail, and notes endpoints', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });
  addUser(t.db, { id: 3, role: 'manager', team: 'accounts' });
  addUser(t.db, { id: 4, role: 'member', team: 'sales' });
  addUser(t.db, { id: 5, role: 'member', team: 'accounts' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const salesOwned = Number(insertLead.run('Sales Owned', 's1@mail.example', 'Hi', 'sales', 2).lastInsertRowid);
  const salesUnassigned = Number(insertLead.run('Sales Open', 's2@mail.example', 'Hi', 'sales', null).lastInsertRowid);
  const accountsLead = Number(insertLead.run('Accounts Lead', 'a1@mail.example', 'Hi', 'accounts', 5).lastInsertRowid);

  // Admin sees all leads.
  const adminList = await t.request('/api/leads', { userId: 1 });
  assert.equal(adminList.body.length, 3);

  // Sales manager sees only sales leads (not accounts).
  const salesMgrList = await t.request('/api/leads', { userId: 2 });
  assert.deepEqual(salesMgrList.body.map((l) => l.name).sort(), ['Sales Open', 'Sales Owned']);

  // Accounts manager sees only accounts leads.
  const accountsMgrList = await t.request('/api/leads', { userId: 3 });
  assert.deepEqual(accountsMgrList.body.map((l) => l.name), ['Accounts Lead']);

  // Sales member sees only unassigned or self-owned sales leads.
  const salesMemberList = await t.request('/api/leads', { userId: 4 });
  assert.deepEqual(salesMemberList.body.map((l) => l.name), ['Sales Open']);

  // Detail & note endpoints enforce the same scope.
  assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 2 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${accountsLead}/notes`, { method: 'POST', userId: 2, body: { text: 'Sneaky' } }))
      .status,
    404,
  );
  assert.equal((await t.request(`/api/leads/${accountsLead}`, { userId: 3 })).status, 200);
  assert.equal((await t.request(`/api/leads/${salesOwned}`, { userId: 4 })).status, 404);
  assert.equal(
    (await t.request(`/api/leads/${salesOwned}/notes`, { method: 'POST', userId: 4, body: { text: 'Nope' } })).status,
    404,
  );
  assert.equal((await t.request(`/api/leads/${salesUnassigned}`, { userId: 4 })).status, 200);

  await t.close();
});

test('BUG 5: migration 005 backfills NULL note content without overwriting existing content', async () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const preMigrations = [
    '001_init.sql',
    '002_notes.sql',
    '003_notes_content.sql',
    '004_indexes.sql',
  ];
  for (const name of preMigrations) {
    db.exec(readFileSync(`server/migrations/${name}`, 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
  }

  addUser(db, { id: 1, role: 'admin', team: 'sales' });
  const leadId = Number(
    db
      .prepare('INSERT INTO leads (name, email, message, team) VALUES (?, ?, ?, ?)')
      .run('Asha', 'asha@mail.example', 'Hello', 'sales').lastInsertRowid,
  );
  // Legacy note left with content = NULL after migration 003.
  db.prepare('INSERT INTO notes (lead_id, author_id, body, created_at) VALUES (?, ?, ?, ?)').run(
    leadId,
    1,
    'Legacy follow-up note',
    '2026-12-20T10:00:00.000Z',
  );
  // Newer note that already has non-null content distinct from body.
  db.prepare('INSERT INTO notes (lead_id, author_id, body, content, created_at) VALUES (?, ?, ?, ?, ?)').run(
    leadId,
    1,
    'Old body text',
    'Existing updated content',
    '2026-12-21T10:00:00.000Z',
  );

  const ran = migrate(db);
  assert.ok(ran.includes('005_backfill_note_content.sql'));

  const server = await new Promise((resolve) => {
    const s = createApp({ db }).listen(0, () => resolve(s));
  });
  const res = await fetch(`http://127.0.0.1:${server.address().port}/api/leads/${leadId}`, {
    headers: { 'x-user-id': '1' },
  });
  const body = await res.json();
  await new Promise((r) => server.close(r));

  assert.equal(res.status, 200);
  assert.deepEqual(
    body.notes.map((n) => n.text),
    ['Legacy follow-up note', 'Existing updated content'],
  );
});

test('BUG 5: seed.js populates both body and content for seeded notes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-seed-'));
  const dbPath = join(dir, 'test.db');
  try {
    execFileSync(process.execPath, ['server/seed.js'], {
      env: { ...process.env, DB_PATH: dbPath },
    });
    const db = openDb(dbPath);
    const total = db.prepare('SELECT COUNT(*) AS n FROM notes').get().n;
    const missing = db
      .prepare('SELECT COUNT(*) AS n FROM notes WHERE content IS NULL OR content != body')
      .get().n;
    db.close();
    assert.ok(total > 0, 'Expected seeded notes');
    assert.equal(missing, 0, 'Expected all seeded notes to have content matching body');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('BUG 6: repeated submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Meera',
    email: 'meera@mail.example',
    message: 'Need a quote',
    submission_id: 'sub-repeat-1',
  };

  const first = await t.request('/api/leads', { method: 'POST', body: payload });
  const second = await t.request('/api/leads', { method: 'POST', body: payload });

  const leadsCount = t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  const outboxCount = t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
  await t.close();

  assert.equal(first.status, 201);
  assert.equal(second.status, 200);
  assert.equal(second.body.id, first.body.id);
  assert.equal(leadsCount, 1);
  assert.equal(outboxCount, 1);
});

test('BUG 6: concurrent submissions with the same submission_id create one lead and send one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Kabir',
    email: 'kabir@mail.example',
    message: 'Call me back',
    submission_id: 'sub-concurrent-1',
  };

  const [a, b] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  const leadsCount = t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  const outboxCount = t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
  await t.close();

  assert.equal(leadsCount, 1);
  assert.equal(outboxCount, 1);
  assert.deepEqual([a.status, b.status].sort(), [200, 201]);
  assert.equal(a.body.id, b.body.id);
});

test('BUG 6: different submission_ids create separate leads', async () => {
  const t = await startTestServer();
  const first = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'A', email: 'a@mail.example', message: 'One', submission_id: 'sub-a' },
  });
  const second = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'B', email: 'b@mail.example', message: 'Two', submission_id: 'sub-b' },
  });

  const leadsCount = t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n;
  const outboxCount = t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n;
  await t.close();

  assert.equal(first.status, 201);
  assert.equal(second.status, 201);
  assert.notEqual(first.body.id, second.body.id);
  assert.equal(leadsCount, 2);
  assert.equal(outboxCount, 2);
});

test('BUG 6: migration 006 deduplicates existing submission_ids without deleting leads', () => {
  const db = openDb(':memory:');
  db.exec('CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
  const preMigrations = [
    '001_init.sql',
    '002_notes.sql',
    '003_notes_content.sql',
    '004_indexes.sql',
    '005_backfill_note_content.sql',
  ];
  for (const name of preMigrations) {
    db.exec(readFileSync(`server/migrations/${name}`, 'utf8'));
    db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(name, new Date().toISOString());
  }

  const insert = db.prepare('INSERT INTO leads (name, email, message, submission_id) VALUES (?, ?, ?, ?)');
  const firstId = Number(insert.run('First', 'a@mail.example', 'Hi', 'dup-id').lastInsertRowid);
  const secondId = Number(insert.run('Second', 'a@mail.example', 'Hi', 'dup-id').lastInsertRowid);
  insert.run('Null 1', 'n1@mail.example', 'Hi', null);
  insert.run('Null 2', 'n2@mail.example', 'Hi', null);

  const ran = migrate(db);
  assert.ok(ran.includes('006_unique_submission_id.sql'));

  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 4);
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(firstId).submission_id, 'dup-id');
  assert.equal(db.prepare('SELECT submission_id FROM leads WHERE id = ?').get(secondId).submission_id, null);
  assert.throws(() => insert.run('Third', 'a@mail.example', 'Hi', 'dup-id'), /UNIQUE/);
  db.close();
});

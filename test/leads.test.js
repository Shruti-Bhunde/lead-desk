import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { startTestServer, addUser } from './helpers.js';
import { createApp } from '../server/app.js';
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

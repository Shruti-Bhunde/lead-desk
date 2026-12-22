[1mdiff --git a/server/app.js b/server/app.js[m
[1mindex bfda369..b508984 100644[m
[1m--- a/server/app.js[m
[1m+++ b/server/app.js[m
[36m@@ -1,7 +1,7 @@[m
 import express from 'express';[m
 import { createMailer } from './lib/mailer.js';[m
 import { leadScope } from './lib/access.js';[m
[31m-import { runDigest } from './lib/digest.js';[m
[32m+[m[32mimport { digestWindow, runDigest } from './lib/digest.js';[m
 [m
 const TEAMS = ['sales', 'accounts'];[m
 [m
[36m@@ -9,10 +9,6 @@[m [mexport function createApp({ db, mailer = createMailer(db), clock = () => new Dat[m
   const app = express();[m
   app.use(express.json());[m
 [m
[31m-  // Counter for the dashboard. Reset when the day changes.[m
[31m-  let leadsToday = 0;[m
[31m-  let counterDay = clock().toDateString();[m
[31m-[m
   function currentUser(req) {[m
     const id = Number(req.get('x-user-id'));[m
     if (!id) return null;[m
[36m@@ -50,16 +46,15 @@[m [mexport function createApp({ db, mailer = createMailer(db), clock = () => new Dat[m
       .prepare('INSERT INTO leads (name, email, phone, message, team, submission_id) VALUES (?, ?, ?, ?, ?, ?)')[m
       .run(name.trim(), email.trim(), phone ?? null, message.trim(), leadTeam, submission_id ?? null);[m
 [m
[31m-    if (clock().toDateString() !== counterDay) {[m
[31m-      counterDay = clock().toDateString();[m
[31m-      leadsToday = 0;[m
[31m-    }[m
[31m-    leadsToday += 1;[m
[31m-[m
     res.status(201).json({ id: Number(result.lastInsertRowid) });[m
   });[m
 [m
   app.get('/api/stats', (req, res) => {[m
[32m+[m[32m    // Pass tomorrow to digestWindow() to reuse its IST day bounds for today.[m
[32m+[m[32m    const { start, end } = digestWindow(new Date(clock().getTime() + 24 * 60 * 60 * 1000));[m
[32m+[m[32m    const { leadsToday } = db[m
[32m+[m[32m      .prepare('SELECT COUNT(*) AS leadsToday FROM leads WHERE created_at >= ? AND created_at <= ?')[m
[32m+[m[32m      .get(start.toISOString(), end.toISOString());[m
     res.json({ leadsToday });[m
   });[m
 [m
[1mdiff --git a/test/leads.test.js b/test/leads.test.js[m
[1mindex 32b30b0..3347bb1 100644[m
[1m--- a/test/leads.test.js[m
[1m+++ b/test/leads.test.js[m
[36m@@ -2,6 +2,7 @@[m [mimport { test } from 'node:test';[m
 import assert from 'node:assert/strict';[m
 import { execFileSync } from 'node:child_process';[m
 import { startTestServer, addUser } from './helpers.js';[m
[32m+[m[32mimport { createApp } from '../server/app.js';[m
 import { digestWindow } from '../server/lib/digest.js';[m
 [m
 test('health check responds', async () => {[m
[36m@@ -129,3 +130,66 @@[m [mtest('BUG 1: digestWindow handles IST midnight and year boundaries', () => {[m
   assert.equal(newYear.start.toISOString(), '2026-12-30T18:30:00.000Z');[m
   assert.equal(newYear.end.toISOString(), '2026-12-31T18:29:59.999Z');[m
 });[m
[32m+[m
[32m+[m[32mtest('BUG 2: leadsToday persists across new app instances sharing the same database', async () => {[m
[32m+[m[32m  const first = await startTestServer();[m
[32m+[m[32m  const created = await first.request('/api/leads', {[m
[32m+[m[32m    method: 'POST',[m
[32m+[m[32m    body: { name: 'Riya', email: 'riya@mail.example', message: 'Hello' },[m
[32m+[m[32m  });[m
[32m+[m[32m  assert.equal(created.status, 201);[m
[32m+[m
[32m+[m[32m  const firstStats = await first.request('/api/stats');[m
[32m+[m[32m  assert.equal(firstStats.status, 200);[m
[32m+[m[32m  assert.equal(firstStats.body.leadsToday, 1);[m
[32m+[m
[32m+[m[32m  // Simulate a restart or another Lambda instance using the same DB.[m
[32m+[m[32m  const secondServer = await new Promise((resolve) => {[m
[32m+[m[32m    const s = createApp({ db: first.db }).listen(0, () => resolve(s));[m
[32m+[m[32m  });[m
[32m+[m[32m  const secondRes = await fetch(`http://127.0.0.1:${secondServer.address().port}/api/stats`);[m
[32m+[m[32m  const secondBody = await secondRes.json();[m
[32m+[m
[32m+[m[32m  await new Promise((r) => secondServer.close(r));[m
[32m+[m[32m  await first.close();[m
[32m+[m
[32m+[m[32m  assert.equal(secondRes.status, 200);[m
[32m+[m[32m  assert.equal(secondBody.leadsToday, 1);[m
[32m+[m[32m});[m
[32m+[m
[32m+[m[32mtest('BUG 2: leadsToday rolls over at IST midnight regardless of process timezone', () => {[m
[32m+[m[32m  const script = `[m
[32m+[m[32m    import { openDb, migrate } from './server/db.js';[m
[32m+[m[32m    import { createApp } from './server/app.js';[m
[32m+[m
[32m+[m[32m    const db = openDb(':memory:');[m
[32m+[m[32m    migrate(db);[m
[32m+[m[32m    const insert = db.prepare([m
[32m+[m[32m      'INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)'[m
[32m+[m[32m    );[m
[32m+[m[32m    insert.run('Before Dec 21', 'a@mail.example', 'Hi', 'sales', '2026-12-20T18:29:59.999Z');[m
[32m+[m[32m    insert.run('Dec 21 Start', 'b@mail.example', 'Hi', 'sales', '2026-12-20T18:30:00.000Z');[m
[32m+[m[32m    insert.run('Dec 21 End', 'c@mail.example', 'Hi', 'sales', '2026-12-21T18:29:59.999Z');[m
[32m+[m[32m    insert.run('Dec 22 Start', 'd@mail.example', 'Hi', 'sales', '2026-12-21T18:30:00.000Z');[m
[32m+[m
[32m+[m[32m    let now = new Date('2026-12-21T18:29:59.999Z'); // 2026-12-21 23:59:59.999 IST[m
[32m+[m[32m    const server = await new Promise((resolve) => {[m
[32m+[m[32m      const s = createApp({ db, clock: () => now }).listen(0, () => resolve(s));[m
[32m+[m[32m    });[m
[32m+[m[32m    const base = 'http://127.0.0.1:' + server.address().port;[m
[32m+[m
[32m+[m[32m    const beforeMidnight = await (await fetch(base + '/api/stats')).json();[m
[32m+[m[32m    now = new Date('2026-12-21T18:30:00.000Z'); // 2026-12-22 00:00:00.000 IST[m
[32m+[m[32m    const afterMidnight = await (await fetch(base + '/api/stats')).json();[m
[32m+[m
[32m+[m[32m    await new Promise((r) => server.close(r));[m
[32m+[m[32m    console.log(JSON.stringify({ beforeMidnight, afterMidnight }));[m
[32m+[m[32m  `;[m
[32m+[m[32m  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {[m
[32m+[m[32m    env: { ...process.env, TZ: 'UTC' },[m
[32m+[m[32m    encoding: 'utf8',[m
[32m+[m[32m  });[m
[32m+[m[32m  const { beforeMidnight, afterMidnight } = JSON.parse(out);[m
[32m+[m[32m  assert.equal(beforeMidnight.leadsToday, 2);[m
[32m+[m[32m  assert.equal(afterMidnight.leadsToday, 1);[m
[32m+[m[32m});[m

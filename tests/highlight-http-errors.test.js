'use strict';
// Real server.js over HTTP: explicit 4xx only for updated clients on Highlight routes; everything else stays a generic 500.
const assert = require('node:assert/strict'); const { spawn } = require('node:child_process'); const path = require('node:path');
const PORT = 18900 + Math.floor(Math.random() * 500);
const child = spawn(process.execPath, ['-r', path.join(__dirname, '_http_preload.js'), path.join(__dirname, '..', 'server.js')],
  { env:{ ...process.env, PORT:String(PORT) }, stdio:['ignore','pipe','pipe'] });
let log = ''; child.stdout.on('data', d => log += d); child.stderr.on('data', d => log += d);
const post = (p, body, headers = {}) => fetch(`http://127.0.0.1:${PORT}${p}`, { method:'POST', headers:{ 'content-type':'application/json', authorization:'Bearer good-token', ...headers }, body:JSON.stringify(body) })
  .then(async r => ({ status:r.status, body:await r.json().catch(() => null) }));
(async () => {
  for (let i = 0; i < 50 && !/listening/.test(log); i++) await new Promise(r => setTimeout(r, 100));
  assert.match(log, /listening/, 'server booted: ' + log.slice(0, 300));
  const emptyHighlight = { highlight:{ requestId:'hl_http_errors_12345', captureMode:'ongoing', messages:[] } };

  const updated = await post('/api/scrapbook/highlights', emptyHighlight, { 'x-syncparty-highlight-errors':'2' });
  assert.equal(updated.status, 400, 'updated clients get the real 4xx status');
  assert.equal(updated.body.permanent, true); assert.ok(typeof updated.body.error === 'string' && updated.body.error.length > 5 && updated.body.error !== 'SyncParty server error.', 'the purpose-written validation message reaches the client');
  assert.ok(updated.body.requestId, 'support request id is still returned');

  const legacy = await post('/api/scrapbook/highlights', emptyHighlight);
  assert.equal(legacy.status, 500, 'older extensions keep the previous behavior (they would otherwise convert the capture to Personal)');
  assert.equal(legacy.body.error, 'SyncParty server error.', 'and see only the generic production message');

  const anon = await fetch(`http://127.0.0.1:${PORT}/api/scrapbook/highlights`, { method:'POST', headers:{ 'content-type':'application/json' }, body:'{}' });
  assert.equal(anon.status, 401, 'authentication is unchanged');

  // A non-Highlight route is untouched even for an updated client.
  const other = await post('/api/scrapbook/sittings/save', { sittingId:'x' }, { 'x-syncparty-highlight-errors':'2' });
  assert.ok(other.status !== 400 || other.body?.permanent !== true, 'explicit-4xx mapping is scoped to Highlight routes');
  console.log('Highlight HTTP errors: PASS (explicit 4xx for updated clients, generic 500 for older ones, auth and other routes unchanged)');
})().catch(e => { console.error(e); process.exitCode = 1; }).finally(() => child.kill());

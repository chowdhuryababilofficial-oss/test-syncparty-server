'use strict';

// Guards two release/runtime invariants without connecting to production:
//   1. the health response reports the package.json version;
//   2. the relay remains single-instance while room/rate-limit state is local.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const Module = require('node:module');
const { once } = require('node:events');

const ROOT = path.resolve(__dirname, '..');
const pkg = require(path.join(ROOT, 'package.json'));
const serverSource = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
const guardSource = fs.readFileSync(path.join(ROOT, 'room-guard.js'), 'utf8');
const renderSource = fs.readFileSync(path.join(ROOT, 'render.yaml'), 'utf8');

function testSingleInstanceContract() {
  const processLocalMaps = [
    'rooms', 'roomTargets', 'clients', 'clientSockets',
    'navigationTransitions', 'roomPlayback', 'pendingDepartures', 'recentMembers'
  ];
  for (const name of processLocalMaps) {
    assert.match(serverSource, new RegExp(`const\\s+${name}\\s*=\\s*new Map\\(\\)`), `${name} must remain process-local and explicit`);
  }
  assert.match(guardSource, /const buckets\s*=\s*new Map\(\)/, 'rate-limit buckets are process-local');
  assert.doesNotMatch(serverSource, /require\s*\(\s*['"](?:node:)?cluster['"]\s*\)/, 'the relay must not fork clustered workers');
  assert.doesNotMatch(serverSource, /require\s*\(\s*['"](?:node:)?worker_threads['"]\s*\)/, 'the relay must not move live room state into worker threads');

  assert.equal((renderSource.match(/^\s*-\s*type:\s*web\s*$/gm) || []).length, 1, 'Blueprint declares exactly one web service');
  assert.match(renderSource, /^\s+plan:\s*free\s*$/m, 'current Render plan is free');
  assert.match(renderSource, /^\s+numInstances:\s*1(?:\s+#.*)?$/m, 'manual instance count is explicitly pinned to one');
  assert.doesNotMatch(renderSource, /^\s+scaling\s*:/m, 'Blueprint must not enable autoscaling for process-local room state');
  assert.equal(pkg.scripts?.start, 'node server.js', 'the relay starts as one Node process');
}

async function testHealthVersion() {
  const fakeSupabase = require('./fake-supabase');
  const supabasePath = require.resolve(path.join(ROOT, 'supabase.js'));
  require.cache[supabasePath] = {
    id: supabasePath,
    filename: supabasePath,
    loaded: true,
    exports: fakeSupabase
  };

  const originalLoad = Module._load;
  const originalListen = http.Server.prototype.listen;
  let liveServer = null;
  class HttpOnlyWebSocketServer {
    constructor() { this.clients = new Set(); }
    on() { return this; }
    close(callback) { callback?.(); }
  }

  Module._load = function(request, parent, isMain) {
    if (request === 'ws') return { WebSocketServer: HttpOnlyWebSocketServer };
    return originalLoad.call(this, request, parent, isMain);
  };
  http.Server.prototype.listen = function(...args) {
    liveServer = this;
    return originalListen.apply(this, args);
  };

  process.env.PORT = '0';
  process.env.SP_DISABLE_SCRAPBOOK_MAINTENANCE = '1';
  process.env.SP_HEARTBEAT_MS = '60000';
  const serverPath = require.resolve(path.join(ROOT, 'server.js'));
  delete require.cache[serverPath];
  try {
    require(serverPath);
  } finally {
    Module._load = originalLoad;
    http.Server.prototype.listen = originalListen;
  }

  assert.ok(liveServer, 'the real relay HTTP server was created');
  if (!liveServer.listening) await once(liveServer, 'listening');
  const base = `http://127.0.0.1:${liveServer.address().port}`;
  try {
    for (const route of ['/', '/health']) {
      const response = await fetch(base + route);
      const body = await response.json();
      assert.equal(response.status, 200, `${route} responds successfully`);
      assert.equal(body.version, pkg.version, `${route} reports package.json version ${pkg.version}`);
    }
  } finally {
    await new Promise((resolve, reject) => liveServer.close(error => error ? reject(error) : resolve()));
  }
}

(async () => {
  try {
    testSingleInstanceContract();
    console.log('PASS single-instance room-state and Render Blueprint contract');
    assert.match(pkg.version, /^\d+\.\d+\.\d+$/, 'package.json contains a semantic version');
    await testHealthVersion();
    console.log(`PASS / and /health report package.json version ${pkg.version}`);
    console.log('\nruntime-contract.test.js: all assertions passed');
  } catch (error) {
    console.error('runtime-contract.test.js: FAIL');
    console.error(error?.stack || error);
    process.exitCode = 1;
  }
})();

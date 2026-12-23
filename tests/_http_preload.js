// Test helper (not a test): boots the REAL server.js against the in-memory fake database with a stubbed session.
process.env.HIGHLIGHT_SIGNING_SECRET = 'test-only-highlight-secret';
process.env.NODE_ENV = 'production';
const fake = require('./fake-supabase');
const sb = require.resolve('../supabase'); require.cache[sb] = { id:sb, filename:sb, loaded:true, exports:fake };
const authPath = require.resolve('../auth-store'); const real = require('../auth-store');
require.cache[authPath].exports = { ...real, resolveSession: async token => /good-token$/.test(String(token||'')) ? { id:'user-a', email:'a@example.test' } : null };

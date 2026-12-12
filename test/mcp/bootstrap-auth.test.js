import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

const source = readFileSync(new URL('../../apps/mcp/server.js', import.meta.url), 'utf8');
const start = source.indexOf('async function resolveDefaultProjectId');
const end = source.indexOf('\nfunction logMcpRequest', start);
const context = vm.createContext({ bootstrapCache: new Map(), BOOTSTRAP_TTL_MS: 600000, BOOTSTRAP_CACHE_LIMIT: 2 });
vm.runInContext(source.slice(start, end), context);

test('bootstrap validates credentials even with project overrides and a warm cache', async () => {
    let rejected = false;
    const api = { get: async (path) => {
        assert.equal(path, '/features');
        if (rejected) throw Object.assign(new Error('invalid token'), { status: 401 });
        return { features: { email_ingest: false } };
    } };
    const options = { projectId: '507f1f77bcf86cd799439011', cacheKey: 'token' };
    const first = await context.resolveBootstrap(api, options);
    assert.equal(first.emailFeatureEnabled, false);
    assert.equal((await context.resolveBootstrap(api, options)).cacheHit, false);
    assert.equal(context.bootstrapCache.size, 0);
    rejected = true;
    await assert.rejects(context.resolveBootstrap(api, options), { status: 401 });
    for (let i = 0; i < 3; i++) await assert.rejects(context.resolveBootstrap(api, { ...options, cacheKey: `invalid-${i}` }), { status: 401 });
});

test('request errors keep rate limits distinct from server failures', () => {
    const send = (err) => {
        const reply = { headers: {} };
        const res = { setHeader: (name, value) => { reply.headers[name] = value; }, status: (code) => { reply.status = code; return res; }, json: (body) => { reply.body = body; return res; } };
        context.sendRequestError(res, err);
        return reply;
    };
    assert.equal(send({ status: 401 }).status, 401);
    const limited = send({ status: 429, retryAfter: '30' });
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['Retry-After'], '30');
    assert.equal(send({ status: 503 }).status, 500);
    assert.equal(send(new Error('boom')).body.error, 'Internal server error');
});


test('default project cache evicts oldest and expired entries while revalidating every request', async () => {
    let checks = 0;
    let projects = 0;
    const api = { get: async (path) => {
        if (path === '/features') { checks++; return { features: {} }; }
        assert.equal(path, '/projects');
        projects++;
        return { projects: [{ is_default: true, _id: 'default' }] };
    } };
    const get = (cacheKey) => context.resolveBootstrap(api, { cacheKey });
    await get('a');
    assert.equal((await get('a')).cacheHit, true);
    await get('b');
    await get('c');
    assert.deepEqual([...context.bootstrapCache.keys()], ['b', 'c']);
    for (const entry of context.bootstrapCache.values()) entry.expires = 0;
    await get('d');
    assert.deepEqual([...context.bootstrapCache.keys()], ['d']);
    assert.equal(checks, 5);
    assert.equal(projects, 4);
});

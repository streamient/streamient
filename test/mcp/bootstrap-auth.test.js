import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBootstrap, sendRequestError } from '../../apps/mcp/lib/bootstrap.js';
import { needsDefaultProject } from '../../apps/mcp/lib/registration.js';
import { createStdioLimiter } from '../../apps/mcp/lib/tool-limits.js';

const resolveBootstrap = createBootstrap();

test('bootstrap validates credentials even with project overrides and a warm cache', async () => {
    let rejected = false;
    const api = { get: async (path) => {
        assert.equal(path, '/features');
        if (rejected) throw Object.assign(new Error('invalid token'), { status: 401 });
        return { features: { email_ingest: false } };
    } };
    const options = { projectId: '507f1f77bcf86cd799439011', cacheKey: 'token' };
    const first = await resolveBootstrap(api, options);
    assert.equal(first.emailFeatureEnabled, false);
    assert.equal((await resolveBootstrap(api, options)).cacheHit, false);
    rejected = true;
    await assert.rejects(resolveBootstrap(api, options), { status: 401 });
    for (let i = 0; i < 3; i++) await assert.rejects(resolveBootstrap(api, { ...options, cacheKey: `invalid-${i}` }), { status: 401 });
});

test('request errors keep rate limits distinct from server failures', () => {
    const send = (err) => {
        const reply = { headers: {} };
        const res = { setHeader: (name, value) => { reply.headers[name] = value; }, status: (code) => { reply.status = code; return res; }, json: (body) => { reply.body = body; return res; } };
        sendRequestError(res, err);
        return reply;
    };
    assert.equal(send({ status: 401 }).status, 401);
    const limited = send({ status: 429, retryAfter: '30' });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.retry_after_seconds, 30);
    assert.equal(limited.headers['Retry-After'], '30');
    assert.equal(send({ status: 503 }).status, 500);
    assert.equal(send(new Error('boom')).body.error, 'Internal server error');
});


test('validate once per request and never cache access grants or feature flags', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const resolve = createBootstrap({ limit: 2, ttlMs: 1000 });
    const paths = [];
    const api = { get: async path => {
        paths.push(path);
        return { features: { email_ingest: paths.length === 1 }, default_project_id: path.includes('?') ? 'default' : undefined };
    } };
    const get = (cacheKey) => resolve(api, { cacheKey });
    assert.equal((await get('a')).emailFeatureEnabled, true);
    const second = await get('a');
    assert.equal(second.cacheHit, true);
    assert.equal(second.defaultProjectId, 'default');
    assert.equal(second.emailFeatureEnabled, false);
    await assert.rejects(resolve({ get: async () => { throw Object.assign(new Error(), { status: 401 }); } }, { cacheKey: 'a' }), { status: 401 });
    await get('b');
    await get('c');
    assert.equal((await get('a')).cacheHit, false);
    t.mock.timers.tick(1001);
    assert.equal((await get('a')).cacheHit, false);
    await resolve(api, { needsProject: false, cacheKey: 'b' });
    const lookup = '/features?default_project=1';
    assert.deepEqual(paths, [lookup, '/features', lookup, lookup, lookup, lookup, '/features']);
    await assert.rejects(resolve({ get: async () => ({ features: {} }) }), /No default project/);
});

test('only tools which use a missing default require project resolution', () => {
    const call = (name, project_id) => ({ method: 'tools/call', params: { name, arguments: { project_id } } });
    for (const name of ['store_memory', 'create_note', 'save_url', 'ingest_email', 'suggest_memory_tags', 'list_git_repos', 'add_git_repo']) {
        assert.equal(needsDefaultProject(call(name)), true);
        assert.equal(needsDefaultProject(call(name, 'override')), false);
    }
    assert.equal(needsDefaultProject([call('search_notes'), call('search_knowledge'), { method: 'initialize' }]), false);
    assert.equal(needsDefaultProject([call('search_memory'), call('store_memory')]), true);
});

test('stdio enforces local concurrency, releases on failure and resets heavy calls each minute', async (t) => {
    t.mock.timers.enable({ apis: ['Date'] });
    const limit = createStdioLimiter();
    const invoke = (run = () => 'ok', toolName = 'delete_note') => limit({ toolName, run });
    const { promise, resolve } = Promise.withResolvers();
    const first = invoke(() => promise);
    const concurrent = JSON.parse((await invoke()).content[0].text);
    assert.match(concurrent.error, /Too many concurrent/);
    assert.equal(concurrent.retry_after_seconds, 1);
    assert.equal(await invoke(undefined, 'search_notes'), 'ok');
    resolve();
    await first;
    await assert.rejects(invoke(() => { throw new Error('failed'); }), /failed/);
    for (let n = 3; n < 30; n++) assert.equal(await invoke(), 'ok');
    t.mock.timers.tick(12345);
    const limited = JSON.parse((await invoke()).content[0].text);
    assert.match(limited.error, /Rate limit exceeded/);
    assert.equal(limited.retry_after_seconds, 48);
    t.mock.timers.tick(60000);
    assert.equal(await invoke(), 'ok');
});

test('older APIs resolve the default separately but an explicit null stays authoritative', async () => {
    const resolve = createBootstrap();
    const lookup = await resolve({ get: async path => path === '/projects' ? { projects: [{ _id: 'old', is_default: true }] } : { features: {} } });
    assert.equal(lookup.defaultProjectId, 'old');
    assert.equal(lookup.retrievalVersion, 0);
    await assert.rejects(resolve({ get: async path => {
        assert.equal(path, '/features?default_project=1');
        return { default_project_id: null };
    } }), /No default project/);
    assert.equal((await resolve({ get: async () => ({ mcp_retrieval_version: 1 }) }, { needsProject: false })).retrievalVersion, 1);
});

test('stdio honors explicit local limit settings', t => {
    const original = process.env;
    process.env = { ...original, MCP_RATE_LIMIT_ENABLED: 'true', MCP_TOOL_CONCURRENCY: '0' };
    t.after(() => { process.env = original; });
    const request = { toolName: 'read_note', run: () => 'ok' };
    const limited = createStdioLimiter();
    process.env.MCP_RATE_LIMIT_ENABLED = 'off';
    const unlimited = createStdioLimiter();
    return Promise.all([limited(request), unlimited(request)]).then(([blocked, allowed]) => {
        assert.equal(blocked.isError, true);
        assert.equal(allowed, 'ok');
    });
});

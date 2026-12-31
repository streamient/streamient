import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { transform } from 'esbuild';

function read(relativePath) {
	return fs.readFileSync(new URL(`../${relativePath}`, import.meta.url), 'utf8');
}

class ApiError extends Error {
	constructor(message, status) { super(message); this.status = status; }
}

async function compile(src, globals = {}) {
	if (src.includes('async function saveNote') && !src.includes('function readNoteTags')) src = noteHelpers + '\n' + src;
	const workflows = {
		noteSaving: { current: false }, historySeq: { current: 0 }, olderRequest: { current: null },
		chatScroll: { current: null }, chatList: { current: null }, chatMessages: [], useLayoutEffect: noop,
		setHistoryLoading: noop, setHistoryError: noop, setHistorySelection: noop, setHistorySelectionError: noop,
		setOlderPage: noop, setOlderLoading: noop, setOlderError: noop,
	};
	const code = (await transform(src.replace(/^import .*\n/gm, ''), { loader: 'ts', format: 'cjs', target: 'es2022' })).code;
	const context = vm.createContext({ module: { exports: {} }, console, ApiError, URL, URLSearchParams, Headers, Response, Blob, TextDecoder, TextEncoder, DOMException, Error, TypeError, atob, btoa, crypto, navigator: { onLine: true }, searchSeq: { current: 0 }, chatBusy: { current: false }, chatSeq: { current: 0 }, sessionApi: { current: globals.api ?? null }, sessionEpoch: { current: 0 }, catchupRequest: { current: null }, countRequest: { current: null }, countRevision: { current: 0 }, liveEvents: { current: new Map() }, catchupEvents: { current: new Set() }, feedLoad: { current: Promise.resolve() }, feedKey: { current: "P:all" }, feedPage: { current: 'empty' }, feedEvents: { current: new Map() }, loadedKeys: { current: new Set() }, feedVersions: { current: new Map() }, useCallback: (fn) => fn, setChatting: noop, setError: noop, setFeedUnavailable: noop, retryMissingFeed: noop, ...workflows, ...globals });
	if (context.api && !context.api.updateCachedRecords) context.api.updateCachedRecords = noop;
	if (context.api && !context.api.cacheRecords) context.api.cacheRecords = noop;
	if (context.api && !context.api.clearCache) context.api.clearCache = noop;
	vm.runInContext(code, context);
	return { exports: context.module.exports, context };
}

const app = read('apps/mobile/src/App.tsx');
const noop = () => {};
const record = (id, project = 'P', time = '2026-10-23T00:00:00Z') => ({ key: 'notes:' + id, id, project_id: project, type: 'notes', title: id, updated_at: time });

function block(start, end) { return app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start))); }

const noteHelpers = block('function plainTextToEditorHtml', '\nfunction upsertRecord');
const feedUpdater = block('function upsertRecord(', '\nfunction relativeTime') + block('const trimFeedHistory = useCallback', '\n\tconst loadFeed');
const missingRecord = () => { throw new ApiError('Record not found', 404); };

const serverA = { baseUrl: 'https://a.example', resourceUrl: 'https://a.example/api/v1' };
const serverB = { baseUrl: 'https://b.example', resourceUrl: 'https://b.example/api/v1' };
const serverC = { baseUrl: 'https://c.example', resourceUrl: 'https://c.example/api/v1' };

function storage() {
	const saved = new Map();
	return { saved, getStoredJson: async (key) => saved.get(key) ?? null, setStoredJson: async (key, value) => { saved.set(key, value); }, removeStoredValue: async (key) => { saved.delete(key); } };
}

async function nativeSignIn(platform, sdk) {
	const store = storage();
	const redirect = 'com.streamient.mobile://oauth/callback';
	const requests = [];
	const listeners = new Map();
	const timers = new Map();
	let now = Date.now();
	let open, cancel, nativeResult, launchUrl, closes = 0;
	const listen = async (name, handle) => {
		listeners.set(name, handle);
		return { remove: () => { listeners.delete(name); } };
	};
	const { exports: auth } = await compile(read('apps/mobile/src/lib/auth.ts'), {
		...store, App: { addListener: listen, getLaunchUrl: async () => ({ url: launchUrl }) },
		Browser: { addListener: listen, open: async ({ url }) => { open({ url }); }, close: async () => { closes++; } },
		Capacitor: { isNativePlatform: () => true, getPlatform: () => platform },
		NativeFileReader: {
			androidVersion: async () => ({ sdk }),
			authenticate: ({ url, scheme }) => new Promise((resolve) => { nativeResult = resolve; open({ url, scheme }); }),
			cancelAuthentication: async () => { nativeResult({}); closes++; },
		},
		MOBILE_CLIENT_ID: 'streamient-mobile', MOBILE_SCOPES: '', NATIVE_REDIRECT_URI: redirect, oauthRedirectUri: () => redirect,
		Date: { now: () => now },
		setTimeout: (fn, delay) => { timers.set(delay, fn); return delay; }, clearTimeout: (id) => timers.delete(id),
		fetch: async (url, init) => {
			requests.push({ url, code: init.body.get('code') });
			return new Response(JSON.stringify({ access_token: 'TOKEN' }), { status: 200 });
		},
	});
	return {
		...store, auth, requests, listeners, timers,
		get cancel() { return cancel; }, get closes() { return closes; }, get now() { return now; },
		advance: (ms) => { now += ms; },
		result: (value) => nativeResult(value), launch: (url) => { launchUrl = url; },
		callback: (code) => `${redirect}?code=${code}&state=${store.saved.get('oauth_state')}`,
		start(server) {
			const opened = new Promise((resolve) => { open = resolve; });
			const result = auth.beginOAuth(server, (fn) => { cancel = fn; });
			return { opened, result };
		},
	};
}

describe('Mobile native sign-in', () => {
	it('dismisses the iOS session without credentials and accepts the retry through the native result', async () => {
		const native = await nativeSignIn('ios');
		const first = native.start(serverA);
		assert.equal((await first.opened).scheme, 'com.streamient.mobile');
		const stale = native.callback('old');
		native.result({});
		assert.equal(await first.result, null);
		assert.equal(await native.auth.loadPendingServer(), null);
		assert.equal(native.listeners.size + native.timers.size, 0);
		native.launch(stale);
		assert.equal(await native.auth.resumeNativeOAuth(), null);

		const second = native.start(serverB);
		assert.equal(new URL((await second.opened).url).origin, serverB.baseUrl);
		native.listeners.get('appUrlOpen')({ url: stale });
		const callback = native.callback('new');
		native.result({ url: callback });
		native.listeners.get('appUrlOpen')({ url: callback });
		assert.equal((await second.result).access_token, 'TOKEN');
		assert.deepEqual(native.requests, [{ url: `${serverB.baseUrl}/oauth/token`, code: 'new' }]);
		assert.equal(native.listeners.size + native.timers.size, 0);
	});

	it('uses manual cancellation on Android 13 and discards old callbacks during a retry', async () => {
		const native = await nativeSignIn('android', 33);
		const first = native.start(serverA);
		await first.opened;
		assert.equal(native.listeners.has('browserFinished'), false);
		const stale = native.callback('old');
		native.cancel();
		native.listeners.get('appUrlOpen')({ url: stale });
		assert.equal(await first.result, null);
		assert.equal(native.cancel, null);
		assert.equal(native.closes, 0);
		assert.equal(native.saved.has('oauth_state'), false);
		assert.equal(native.saved.has('pkce_verifier'), false);
		native.launch(stale);
		assert.equal(await native.auth.resumeNativeOAuth(), null);

		const second = native.start(serverC);
		await second.opened;
		native.listeners.get('appUrlOpen')({ url: stale });
		native.listeners.get('appUrlOpen')({ url: native.callback('current') });
		native.cancel();
		assert.equal((await second.result).access_token, 'TOKEN');
		assert.equal(native.closes, 1);
		assert.deepEqual(native.requests, [{ url: `${serverC.baseUrl}/oauth/token`, code: 'current' }]);
	});

	it('uses browserFinished on Android 14 and gives a simultaneous callback priority', async () => {
		const native = await nativeSignIn('android', 34);
		const first = native.start(serverA);
		await first.opened;
		assert.equal(native.cancel, undefined);
		native.listeners.get('browserFinished')();
		native.timers.get(0)();
		assert.equal(await first.result, null);
		assert.equal(native.timers.size + native.listeners.size, 0);
		assert.equal(native.closes, 0);

		const second = native.start(serverB);
		await second.opened;
		native.listeners.get('browserFinished')();
		native.listeners.get('appUrlOpen')({ url: native.callback('current') });
		assert.equal((await second.result).access_token, 'TOKEN');
		assert.equal(native.timers.size + native.listeners.size, 0);
		assert.equal(native.closes, 0);
	});

	it('expires and clears native sign-in after 15 minutes', async () => {
		const native = await nativeSignIn('ios');
		const first = native.start(serverA);
		await first.opened;
		native.advance(15 * 60 * 1000);
		native.listeners.get('appUrlOpen')({ url: native.callback('expired') });
		native.timers.get(15 * 60 * 1000)();
		assert.equal(await first.result, null);
		assert.equal(native.closes, 1);
		assert.deepEqual(native.requests, []);
		assert.equal(await native.auth.loadPendingServer(), null);
		assert.equal(native.listeners.size + native.timers.size, 0);
	});

	it('uses the pending server for a cold-start callback and rejects an expired launch', async () => {
		const native = await nativeSignIn('android', 34);
		for (const [startedAt, expectedServer] of [[native.now - 15 * 60 * 1000, null], [native.now, serverB.baseUrl]]) {
			native.saved.set('oauth_started_at', startedAt);
			native.saved.set('oauth_state', 'pending');
			native.saved.set('pkce_verifier', 'verifier');
			native.saved.set('oauth_pending_server', serverB);
			native.launch(native.callback('launch'));
			const result = await native.auth.resumeNativeOAuth();
			assert.equal(result?.server.baseUrl ?? null, expectedServer);
			assert.equal(await native.auth.loadPendingServer(), null);
		}
		assert.deepEqual(native.requests, [{ url: `${serverB.baseUrl}/oauth/token`, code: 'launch' }]);
	});
});

describe('Streamient Mobile client regressions', () => {
	it('clears the native forwarding picker after pending project updates, including failures', async () => {
		const writes = [];
		let failFirst;
		const fileReader = { setForwardingProjects: ({ activeProjectId }) => {
			writes.push(activeProjectId);
			if (writes.length === 1) return new Promise((resolve, reject) => { failFirst = reject; });
		} };
		const { exports: native } = await compile(read('apps/mobile/src/lib/nativeFile.ts'), { Capacitor: { isNativePlatform: () => true }, registerPlugin: () => fileReader });
		const update = native.syncForwardingProjects([{ id: 'p', name: 'P', address: 'p@example.test' }], 'p');
		const clear = native.syncForwardingProjects([], '');
		await Promise.resolve();
		assert.deepEqual(writes, ['p']);
		failFirst(new Error('write failed'));
		await assert.rejects(update, /write failed/);
		await clear;
		assert.deepEqual(writes, ['p', '']);
	});

	it('retry clears a transient bootstrap failure and loads the same session', async () => {
		const effect = block('useEffect(() => {\n\t\tif (!api) { setBootstrap(null); return; }', '\n\tconst trimFeedHistory');
		const result = { account: { host_id: 'host-A' }, user: { _id: 'user-A' } };
		let requests = 0;
		let loaded;
		let failure;
		let cleanup;
		let previousAttempt;
		const { exports: f } = await compile(`export function renderBootstrap(bootstrapAttempt: number) { ${effect} }`, {
			api: { bootstrap: async () => {
				if (++requests === 1) throw new Error('Temporary server error');
				return { value: result, offline: false };
			} },
			useEffect: (run, dependencies) => {
				const attempt = dependencies.at(-1);
				if (attempt === previousAttempt) return;
				previousAttempt = attempt;
				cleanup?.();
				cleanup = run();
			},
			applyBootstrap: (value) => { loaded = value; },
			setBootstrapError: (message) => { failure = message; },
			setError: () => assert.fail('bootstrap errors belong on the recovery screen'),
			setFeedLoading: noop, setUploadsRestored: noop, setOffline: noop, setUploads: noop,
			sessionEpoch: { current: 0 }, server: serverA, uploadNamespace: () => 'upload-A', uploadNamespaceRef: { current: '' }, restoreUploads: async () => [],
		});
		f.renderBootstrap(0);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(failure, 'Temporary server error');
		assert.equal(loaded, undefined);
		const failureScreen = block('if (!bootstrap && bootstrapError)', '\n\tif (!bootstrap) return');
		assert.match(failureScreen, /signOut\(\).*Sign out/);
		assert.match(failureScreen, /setBootstrapAttempt.*Retry/);
		f.renderBootstrap(1);
		assert.equal(failure, '');
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(loaded, result);
		assert.equal(requests, 2);
	});

	it('manual feed refresh rejects cached results and record errors', async () => {
		let offline = false;
		let result = { offline: true, value: { records: [], next_cursor: null } };
		const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + '\nexport { loadFeed };', {
			api: { records: async () => { if (result instanceof Error) throw result; return result; } }, activeProjectId: 'P', filter: 'all', useCallback: (fn) => fn,
			feedSeq: { current: 0 }, setLoadingMore: noop, setFeedLoading: noop, setRecords: noop, setNextCursor: noop, setOffline: (value) => { offline = value; }, Swal: { fire: noop },
		});
		await assert.rejects(f.loadFeed('', true), /offline/i);
		assert.equal(offline, true);
		result = new Error('server error');
		await assert.rejects(f.loadFeed('', true), /server error/);
	});

	it('finding 6: transient refresh 503 preserves live auth; definitive invalid_grant clears it', async () => {
		const store = storage();
		const auth503 = await compile(read('apps/mobile/src/lib/auth.ts'), { App: { addListener: async () => ({ remove() {} }) }, Browser: { open: async () => {}, close: async () => {} }, Capacitor: { isNativePlatform: () => true }, MOBILE_CLIENT_ID: 'streamient-mobile', MOBILE_SCOPES: '', oauthRedirectUri: () => 'com.streamient.mobile://oauth/callback', fetch: async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }), ...store });
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens: auth503.exports.refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async () => new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }) });
		const tokenA = { access_token: 'A_ACCESS', refresh_token: 'A_REFRESH', expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' };
		let cleared = 0;
		await new StreamientApi(serverA, tokenA, (next) => { if (next === null) cleared++; }).bootstrap().catch(noop);
		assert.equal(cleared, 0);

		const auth401 = await compile(read('apps/mobile/src/lib/auth.ts'), { App: { addListener: async () => ({ remove() {} }) }, Browser: { open: async () => {}, close: async () => {} }, Capacitor: { isNativePlatform: () => true }, MOBILE_CLIENT_ID: 'streamient-mobile', MOBILE_SCOPES: '', oauthRedirectUri: () => 'com.streamient.mobile://oauth/callback', fetch: async () => new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'revoked' }), { status: 401 }), ...store });
		const { exports: { StreamientApi: Api401 } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens: auth401.exports.refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 401 }) });
		await new Api401(serverA, tokenA, (next) => { if (next === null) cleared++; }).bootstrap().catch(noop);
		assert.equal(cleared, 1);
	});

	it('finding 6: beginning a server-B login keeps A selected and never posts A refresh token to B', async () => {
		const requests = [];
		const store = storage();
		const auth = await compile(read('apps/mobile/src/lib/auth.ts'), { Capacitor: { isNativePlatform: () => false }, window: { location: { assign: noop } }, MOBILE_CLIENT_ID: 'streamient-mobile', MOBILE_SCOPES: '', oauthRedirectUri: () => 'http://localhost/oauth/callback', fetch: async (url, init) => { requests.push({ url, init }); return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }); }, ...store });
		const tokenA = { access_token: 'A_ACCESS', refresh_token: 'A_REFRESH', expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' };
		await auth.exports.saveTokens(tokenA);
		await auth.exports.saveSelectedServer(serverA);
		await auth.exports.beginOAuth(serverB);
		assert.equal((await auth.exports.loadSelectedServer()).baseUrl, serverA.baseUrl);
		assert.equal((await auth.exports.loadPendingServer()).baseUrl, serverB.baseUrl);
		assert.equal((await auth.exports.loadLastServer()).baseUrl, serverB.baseUrl);
		const restoredServer = await auth.exports.loadSelectedServer();
		const restoredTokens = await auth.exports.loadTokens();
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens: auth.exports.refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async (url, init) => { requests.push({ url, init }); return new Response(JSON.stringify({ error: 'temporarily_unavailable' }), { status: 503 }); } });
		await new StreamientApi(restoredServer, restoredTokens, noop).bootstrap().catch(noop);
		assert.equal(requests.some((req) => req.url === serverB.baseUrl + '/oauth/token'), false);
		await auth.exports.clearAuth();
		assert.equal(await auth.exports.loadTokens(), null);
		assert.equal(await auth.exports.loadPendingServer(), null);
		assert.equal(store.saved.has('oauth_state'), false);
		assert.equal(store.saved.has('pkce_verifier'), false);
		assert.equal((await auth.exports.loadSelectedServer()).baseUrl, serverA.baseUrl);
		assert.equal((await auth.exports.loadLastServer()).baseUrl, serverB.baseUrl);
	});

	it('finding 6: successful exchange binds the persisted credential store to the new server', async () => {
		const store = storage();
		let redirect;
		const auth = await compile(read('apps/mobile/src/lib/auth.ts'), { Capacitor: { isNativePlatform: () => false }, window: { location: { assign: (url) => { redirect = url; } } }, MOBILE_CLIENT_ID: 'streamient-mobile', MOBILE_SCOPES: '', oauthRedirectUri: () => 'http://localhost/oauth/callback', fetch: async () => new Response(JSON.stringify({ access_token: 'B_ACCESS', refresh_token: 'B_REFRESH', expires_in: 3600, scope: '', token_type: 'Bearer' }), { status: 200 }), ...store });
		await auth.exports.beginOAuth(serverB);
		const state = store.saved.get('oauth_state');
		assert.equal(new URL(redirect).searchParams.get('state'), state);
		const tokens = await auth.exports.exchangeCode(serverB, 'code', state);
		assert.equal(tokens.access_token, 'B_ACCESS');
		assert.equal((await auth.exports.loadSelectedServer()).baseUrl, serverB.baseUrl);
		assert.equal(await auth.exports.loadPendingServer(), null);
	});

	it('finding 7: resetSessionState clears credentials, identity state, and pending work', async () => {
		const state = { tokens: 'A', bootstrap: 'A', bootstrapError: 'x', records: ['A'], nextCursor: 'cursor', activeProjectId: 'p1', filter: 'urls', view: 'ai', error: 'x', detail: { id: 'n' }, detailLoading: true, chatting: true, chatMessages: ['A private answer'], chatQuery: 'private', conversationId: 'conv-A', conversations: ['A'], historyDrawer: true, searchQuery: 'private', searchResults: ['A private result'], searching: true, uploads: ['A private.pdf'], uploadTray: true, saving: true, feedLoading: true, loadingMore: true, noteDraft: { title: 'A' }, urlDraft: { url: 'https://a' }, fileDraft: { name: 'A.pdf' }, emailDraft: { subject: 'A' }, addDrawer: true, uploadsRestored: true };
		let cleared = false;
		const globals = { clearAuth: async () => { cleared = true; }, displayedShare: { current: 'A' }, uploadNamespaceRef: { current: 'ns:A' }, sessionEpoch: { current: 0 }, feedSeq: { current: 0 }, detailSeq: { current: 0 }, uploadControllers: { current: new Map([['u', { abort() {} }]]) }, useCallback: (fn) => fn };
		for (const name of Object.keys(state)) globals['set' + name[0].toUpperCase() + name.slice(1)] = (next) => { state[name] = next; };
		const { exports: f } = await compile(block('const resetSessionState = useCallback', 'const handleTokens = useCallback') + '\nexport { resetSessionState };', globals);
		await f.resetSessionState();
		assert.equal(cleared, true);
		assert.equal(state.tokens, null);
		assert.equal(state.bootstrap, null);
		assert.equal(globals.displayedShare.current, null);
		assert.equal(state.records.length, 0);
		assert.equal(state.nextCursor, null);
		assert.equal(state.activeProjectId, '');
		assert.equal(state.filter, 'all');
		assert.equal(state.view, 'projects');
		assert.equal(state.error, '');
		assert.equal(state.detail, null);
		assert.equal(state.detailLoading, false);
		assert.equal(state.chatMessages.length, 0);
		assert.equal(state.chatting, false);
		assert.equal(state.chatQuery, '');
		assert.equal(state.conversationId, '');
		assert.equal(state.conversations.length, 0);
		assert.equal(state.historyDrawer, false);
		assert.equal(state.searchQuery, '');
		assert.equal(state.searchResults.length, 0);
		assert.equal(state.searching, false);
		assert.equal(state.uploads.length, 0);
		assert.equal(state.uploadTray, false);
		assert.equal(state.saving, false);
		assert.equal(state.feedLoading, false);
		assert.equal(state.loadingMore, false);
		assert.equal(globals.uploadNamespaceRef.current, '');
		assert.equal(globals.sessionEpoch.current, 1);
	});

	it('finding 7: upload storage is namespaced by identity', async () => {
		const store = new Map();
		const localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };
		const uploads = await compile(read('apps/mobile/src/lib/uploads.ts'), { localStorage, indexedDB: { open: () => ({ set onupgradeneeded(fn) {}, set onsuccess(fn) {}, set onerror(fn) {} }) } });
		const namespaceA = 'https://a.example:userA:tenantA';
		const namespaceB = 'https://b.example:userB:tenantB';
		const sessionA = { id: 'remote', project_id: 'P_A', state: 'uploading', upload_length: 10, upload_offset: 0, chunk_size: 10 };
		await uploads.exports.rememberUpload(namespaceA, 'localA', sessionA, { uri: 'file://a', name: 'A.pdf', mimeType: 'application/pdf' }, 'A.pdf', 'application/pdf');
		assert.equal((await uploads.exports.restoreUploads(namespaceB)).length, 0);
		assert.equal((await uploads.exports.restoreUploads(namespaceA)).length, 1);
	});

	it('finding 13: transient network TypeError pauses instead of failing, and retry resumes via authoritative status', async () => {
		const state = { uploads: [{ localId: 'local', session: { id: 'remote', state: 'uploading', upload_length: 40_000_000, upload_offset: 20_000_000, chunk_size: 20_000_000 }, source: new Blob(['fake']), name: 'private.pdf', mimeType: 'application/pdf', paused: false, manualPause: false }] };
		let statusCalls = 0; let resumeCalls = 0; let completeCalls = 0;
		const runBlock = block('async function runUpload(', '\n\tuseEffect(() => {\n\t\tif (!api || !online)') + '\nexport { runUpload };';
		const base = {
			online: true, sessionEpoch: { current: 0 }, uploadControllers: { current: new Map() }, uploadNamespaceRef: { current: 'ns' },
			AbortController, TypeError, waitForProcessing: noop, updateUpload: noop, forgetUpload: noop, refreshCounts: noop,
			setUploads: (fn) => { state.uploads = fn(state.uploads); },
			api: { uploadStatus: async (id) => { statusCalls++; return { id, state: 'uploading', upload_length: 40_000_000, upload_offset: 20_000_000 }; }, completeUpload: async () => { completeCalls++; throw new Error('Upload incomplete'); } },
			uploadWithResume: async () => { resumeCalls++; throw new TypeError('fetch failed'); },
		};
		const { exports: f } = await compile(runBlock, base);
		await f.runUpload(state.uploads[0]);
		assert.equal(state.uploads[0].session.state, 'uploading');
		assert.equal(state.uploads[0].paused, true);
		assert.equal(state.uploads[0].manualPause, true);

		const { exports: f2 } = await compile(runBlock, { ...base, uploadWithResume: async () => { resumeCalls++; return { id: 'remote', state: 'complete', upload_length: 40_000_000, upload_offset: 40_000_000 }; } });
		await f2.runUpload(state.uploads[0]);
		assert.equal(completeCalls, 0);
		assert.ok(resumeCalls >= 2);
	});

	it('finding 13: a failed session asks for authoritative status and resumes rather than retrying complete forever', async () => {
		const state = { uploads: [{ localId: 'local', session: { id: 'remote', state: 'failed', error: 'Upload incomplete at offset 20000000', upload_length: 40_000_000, upload_offset: 20_000_000, chunk_size: 20_000_000 }, source: new Blob(['fake']), name: 'private.pdf', mimeType: 'application/pdf', paused: false, manualPause: false }] };
		let statusCalls = 0; let completeCalls = 0;
		const { exports: f } = await compile(block('async function runUpload(', '\n\tuseEffect(() => {\n\t\tif (!api || !online)') + '\nexport { runUpload };', {
			online: true, sessionEpoch: { current: 0 }, uploadControllers: { current: new Map() }, uploadNamespaceRef: { current: 'ns' },
			AbortController, TypeError, waitForProcessing: noop, updateUpload: noop, forgetUpload: noop, refreshCounts: noop,
			setUploads: (fn) => { state.uploads = fn(state.uploads); },
			api: { uploadStatus: async (id) => { statusCalls++; return { id, state: 'uploading', upload_length: 40_000_000, upload_offset: 20_000_000 }; }, completeUpload: async () => { completeCalls++; throw new Error('Upload incomplete at offset 20000000'); } },
			uploadWithResume: async () => ({ id: 'remote', state: 'processing', upload_length: 40_000_000, upload_offset: 40_000_000 }),
		});
		await f.runUpload(state.uploads[0]);
		assert.equal(statusCalls, 1);
		assert.equal(completeCalls, 0);
	});

	it('finding 14: reconnect applies every changes page and advances the cursor to the final page', async () => {
		const state = { records: [] };
		const changeCursor = { current: 'start' };
		const calls = [];
		const pages = [
			{ changes: Array.from({ length: 100 }, (_, id) => ({ key: 'notes:' + id, action: 'upsert', record: record(String(id)) })), next_cursor: 'page-1', has_more: true },
			{ changes: [{ key: 'notes:last', action: 'upsert', record: record('last') }], next_cursor: 'page-2', has_more: false },
		];
		const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges };', {
			api: { changes: async (cursor) => { calls.push(cursor); return pages.shift(); } }, changeCursor, feedLoad: { current: Promise.resolve() }, feedKey: { current: 'P:all' }, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', useCallback: (fn) => fn,
			setRecords: (fn) => { state.records = fn(state.records); },
		});
		await f.applyChanges();
		assert.equal(calls.length, 2);
		assert.equal(state.records.length, 101);
		assert.equal(state.records.some((r) => r.id === 'last'), true);
		assert.equal(changeCursor.current, 'page-2');
	});

	it('finding 15: catch-up waits for the in-flight first-page feed load', async () => {
		let release;
		const feedLoad = { current: new Promise((resolve) => { release = resolve; }) };
		const calls = [];
		const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges };', {
			api: { changes: async (cursor) => { calls.push(cursor); return { changes: [], next_cursor: 'next', has_more: false }; } }, changeCursor: { current: 'start' }, feedLoad, feedKey: { current: 'P:all' }, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', useCallback: (fn) => fn, setRecords: noop,
		});
		const pending = f.applyChanges();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(calls.length, 0);
		release();
		await pending;
		assert.deepEqual(calls, ['start']);
	});

	it('finding 15: catch-up started before a project switch never applies to the new project', async () => {
		let release;
		const feedLoad = { current: new Promise((resolve) => { release = resolve; }) };
		const feedKey = { current: 'P:all' };
		const calls = [];
		const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges };', {
			api: { changes: async (cursor) => { calls.push(cursor); return { changes: [], next_cursor: 'next', has_more: false }; } }, changeCursor: { current: 'start' }, feedLoad, feedKey, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', useCallback: (fn) => fn, setRecords: () => assert.fail('must not touch records'),
		});
		const pending = f.applyChanges();
		feedKey.current = 'Q:all';
		release();
		await pending;
		assert.deepEqual(calls, []);
	});

	it('finding 15: an obsolete feed response cannot overwrite the current project', async () => {
		const state = { records: [] };
		const cached = [];
		const feedSeq = { current: 0 };
		const setRecords = (fn) => { state.records = fn(state.records); };
		let resolveA;
		const make = async (project) => (await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + '\nexport { loadFeed };', {
			api: {
				records: () => project === 'A' ? new Promise((resolve) => { resolveA = resolve; }) : Promise.resolve({ value: { records: [record('B-note', 'B')], next_cursor: null }, offline: false }),
				cacheRecords: ({ projectId }) => cached.push(projectId),
			},
			activeProjectId: project, filter: 'all', useCallback: (fn) => fn, setRecords,
			setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop, Swal: { fire: noop }, feedSeq, feedLoad: { current: Promise.resolve() }, feedKey: { current: '' },
		})).exports.loadFeed;
		const loadA = await make('A');
		const loadB = await make('B');
		const pendingA = loadA();
		await loadB();
		assert.equal(state.records[0].project_id, 'B');
		resolveA({ value: { records: [record('A-note', 'A')], next_cursor: null }, offline: false });
		await pendingA;
		assert.equal(state.records[0].project_id, 'B');
		assert.deepEqual(cached, ['B']);
	});

	it('finding 24: closing detail clears loading and ignores the late record response', async () => {
		const state = { detail: null, detailLoading: false };
		let resolveRecord;
		const { exports: f } = await compile(block('async function openRecord(', '\n\tasync function editDetail()') + '\nexport { openRecord, closeDetail };', {
			api: { record: () => new Promise((resolve) => { resolveRecord = resolve; }) }, detailSeq: { current: 0 },
			setDetail: (next) => { state.detail = next; }, setDetailLoading: (next) => { state.detailLoading = next; },
			Swal: { fire: noop },
		});
		const pending = f.openRecord(record('n'));
		assert.equal(state.detailLoading, true);
		f.closeDetail();
		assert.equal(state.detail, null);
		assert.equal(state.detailLoading, false);
		resolveRecord({ record: record('n', 'P', '2026-10-23T00:00:01Z') });
		await pending;
		assert.equal(state.detail, null);
		assert.equal(state.detailLoading, false);
	});

	it('keeps the original version and contents of a restored draft after a save conflict', async () => {
		const openedVersion = '2026-10-23T00:00:00Z';
		const currentVersion = '2026-10-23T00:01:00Z';
		const stored = { id: 'n', expectedUpdatedAt: openedVersion, title: 'Draft', content: '<p>Draft</p>', text: 'Draft', tags: '', projectId: 'P' };
		const detail = { ...record('n', 'P', currentVersion), metadata: { editable: true } };
		let draft;
		let sent;
		let cleared = false;
		let closed = false;
		let error;
		const { exports: f, context } = await compile(
			block('async function editDetail()', '\n\tuseEffect') + '\n' + block('async function saveNote()', 'async function saveEmail()') + '\nexport { editDetail, saveNote };',
			{
				detail, detailSeq: { current: 0 }, draftKey: () => 'key', loadDraft: () => stored, clearDraft: () => { cleared = true; },
				setNoteDraft: (next) => { draft = next; }, server: serverA, bootstrap: null, setDetail: noop, setAddMode: noop, setAddDrawer: noop,
				api: { updateNote: async (id, data) => { sent = data; throw new Error('Conflict'); } },
				online: true, saving: false, sessionEpoch: { current: 0 }, setSaving: noop, closeAdd: () => { closed = true; },
				Swal: { fire: (dialog) => { if (dialog.icon === 'error') error = dialog.text; return { isConfirmed: true }; } },
			},
		);
		await f.editDetail();
		assert.equal(draft, stored);
		context.noteDraft = draft;
		await f.saveNote();
		assert.equal(sent.expected_updated_at, openedVersion);
		assert.equal(sent.content, stored.content);
		assert.equal(error, 'Conflict');
		assert.equal(cleared, false);
		assert.equal(closed, false);
	});

	it('finding 8: a stale modal read cannot overwrite the current modal or its save target', async () => {
		const script = read('public/js/chat.js');
		const elements = new Map();
		const writes = [];
		function element(id) {
			if (!elements.has(id)) elements.set(id, { value: '', dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener(event, callback) { this[event] = callback; } });
			return elements.get(id);
		}
		let resolveA; let resolveB;
		const version = '2026-12-13T12:00:00.000Z';
		const context = vm.createContext({ document: { getElementById: element }, rmCurrentType: null, rmCurrentId: null, rmIsObsidianSynced: false, rmModalSeq: 0,
			rmRecordEndpoints: { notes: 'notes' }, rmRecordFields: { notes: 'note' },
			rmRecordReady: false, rmExpectedUpdatedAt: null, rmSavedDraft: null, rmMutationPending: false,
			rmCanMutate: () => context.rmRecordReady && !context.rmMutationPending, rmSetMutationControls: noop,
			rmLinksFromResponse: () => [], rmResolveLinkTitles: noop, rmReadTags: () => [],
			rmIsDemoReadOnly: () => false, rmShowModal: noop, typeBadgeClass: () => '', showSuccess: noop, showError: (message) => { throw new Error(message); },
			rmCleanup: () => { context.rmCurrentId = null; context.rmCurrentType = null; context.rmRecordReady = false; context.rmModalSeq += 1; },
			rmPopulate: (type, rec) => { element('rm-note-title').value = rec.title; element('rm-note-tags').value = ''; context.currentContent = rec.content; },
			rmGetEditorContent: () => ({ content: context.currentContent, text_content: context.currentContent }), rmSyncLinks: async () => ({ baseline: [], failures: 0 }),
			api: async (method, path, body) => { if (path.startsWith('/connections/')) return {}; if (method === 'GET') return new Promise((resolve) => { if (path.endsWith('/A')) resolveA = resolve; else resolveB = resolve; }); writes.push({ method, path, body }); return { note: { _id: 'B', updatedAt: version } }; },
			window: { currentProjectId: 'P', dispatchEvent: noop }, CustomEvent: class {}, BsModal: { getInstance: () => ({ hide() {} }) }, modalEl: element('chat-result-modal'),
		});
		vm.runInContext(script.slice(script.indexOf('async function openItemModal('), script.indexOf('\n/**\n * Open modal from a chat')) + '\nglobalThis.openItemModal = openItemModal;', context);
		vm.runInContext(script.slice(script.indexOf('function rmReadDraft('), script.indexOf('function initResultModalHandlers(')), context);
		const saveStart = script.indexOf("document.getElementById('rm-save-btn')?.addEventListener('click', async () => {");
		vm.runInContext(script.slice(saveStart, script.indexOf('\n\t// Delete', saveStart)), context);
		const openingA = context.openItemModal('notes', 'A');
		context.rmCleanup();
		const openingB = context.openItemModal('notes', 'B');
		resolveB({ note: { _id: 'B', title: 'B', updatedAt: version, content: 'B original body' } });
		await openingB;
		resolveA({ note: { _id: 'A', title: 'A', updatedAt: version, content: 'A private body' } });
		await openingA;
		element('rm-note-title').value = 'B edited';
		await element('rm-save-btn').click();
		assert.equal(writes.length, 1);
		assert.equal(writes[0].path, '/notes/B');
		assert.equal(writes[0].body.content, 'B original body');
		assert.equal(writes[0].body.title, 'B edited');
		assert.equal(writes[0].body.expected_updated_at, version);
		assert.equal('project' in writes[0].body, false);
	});

	it('MF1: a stale API token callback is fenced by the session epoch it was created under', async () => {
		const calls = [];
		let capturedOnTokens = null;
		const sessionEpoch = { current: 5 };
		await compile(block('const api = useMemo', 'const activeProject ='), {
			useMemo: (fn) => fn(), useEffect: (fn) => fn(),
			StreamientApi: class { constructor(server, tokens, onTokens) { capturedOnTokens = onTokens; } },
			server: serverA, tokens: { access_token: 'A' }, handleTokens: (next) => calls.push(next), sessionEpoch,
		});
		assert.ok(capturedOnTokens);
		capturedOnTokens({ access_token: 'A2' });
		assert.equal(calls.length, 1);
		sessionEpoch.current = 6;
		capturedOnTokens({ access_token: 'A2' });
		assert.equal(calls.length, 1);
	});

	it('MF2: definitive invalidation (handleTokens(null)) resets the session and clears persisted tokens', async () => {
		const saved = new Map([['tokens', { access_token: 'A1' }]]);
		const state = { tokens: 'A', bootstrap: 'A', records: ['A'] };
		const noopSetters = {};
		for (const name of ['bootstrapError', 'nextCursor', 'activeProjectId', 'filter', 'view', 'error', 'detail', 'detailLoading', 'chatMessages', 'chatQuery', 'conversationId', 'conversations', 'historyDrawer', 'searchQuery', 'searchResults', 'searching', 'uploads', 'uploadTray', 'saving', 'feedLoading', 'loadingMore', 'noteDraft', 'urlDraft', 'fileDraft', 'emailDraft', 'addDrawer', 'uploadsRestored']) noopSetters['set' + name[0].toUpperCase() + name.slice(1)] = noop;
		const globals = {
			useCallback: (fn) => fn,
			setTokens: (next) => { state.tokens = next; }, setBootstrap: (next) => { state.bootstrap = next; }, setRecords: (next) => { state.records = next; },
			saveTokens: async (tokens) => { saved.set('tokens', tokens); }, clearAuth: async () => { saved.delete('tokens'); },
			sessionEpoch: { current: 0 }, feedSeq: { current: 0 }, detailSeq: { current: 0 }, uploadControllers: { current: new Map() }, displayedShare: { current: 'A' }, uploadNamespaceRef: { current: 'ns:A' },
			...noopSetters,
		};
		const src = block('const resetSessionState = useCallback', 'const handleTokens = useCallback') + '\n' + block('const handleTokens = useCallback', 'const api = useMemo') + '\nexport { handleTokens };';
		const { exports: f } = await compile(src, globals);
		f.handleTokens(null);
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(saved.has('tokens'), false);
		assert.equal(state.tokens, null);
		assert.equal(state.bootstrap, null);
		assert.equal(state.records.length, 0);
		assert.equal(globals.sessionEpoch.current, 1);
	});

	it('MF3: refreshCounts cannot merge a previous session project counts into the current bootstrap', async () => {
		const state = { bootstrap: null };
		const sessionEpoch = { current: 0 };
		const { exports: f } = await compile(block('const refreshCounts = useCallback', 'const applyChanges = useCallback') + '\nexport { refreshCounts };', {
			useCallback: (fn) => fn, sessionEpoch,
			setBootstrap: (fn) => { state.bootstrap = fn(state.bootstrap); },
			api: { projectCounts: () => new Promise((resolve) => setTimeout(() => resolve({ projects: [{ id: 'A_PROJECT', name: 'A private project' }] }), 20)) },
		});
		const pending = f.refreshCounts();
		sessionEpoch.current++;
		state.bootstrap = { user: { _id: 'B' }, projects: [{ id: 'B_PROJECT', name: 'B project' }] };
		await pending;
		assert.deepEqual(state.bootstrap.projects.map((p) => p.id), ['B_PROJECT']);
	});

	it('MF3 (queued): refreshCounts drops a stale queued bootstrap updater after the epoch changes', async () => {
		const state = { bootstrap: { projects: [{ id: 'B', name: 'B project' }] } };
		const sessionEpoch = { current: 0 };
		let queuedUpdater = null;
		const { exports: f } = await compile(block('const refreshCounts = useCallback', 'const applyChanges = useCallback') + '\nexport { refreshCounts };', {
			useCallback: (fn) => fn, sessionEpoch,
			setBootstrap: (updater) => { queuedUpdater = updater; },
			api: { projectCounts: () => Promise.resolve({ projects: [{ id: 'A', name: 'A' }] }) },
		});
		await f.refreshCounts();
		assert.ok(queuedUpdater);
		sessionEpoch.current++;
		const next = queuedUpdater(state.bootstrap);
		assert.deepEqual(next.projects.map((p) => p.id), ['B']);
	});

	it('collapses count refresh bursts and publishes only the latest response', async () => {
		const requests = [], updates = [], errors = [];
		const { exports: f } = await compile(block('const refreshCounts = useCallback', 'const applyChanges = useCallback') + '\nexport { refreshCounts };', {
			api: { projectCounts: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) },
			setBootstrap: (updater) => updates.push(updater), setError: (error) => errors.push(error),
		});
		const running = f.refreshCounts();
		await Promise.all(Array.from({ length: 10 }, () => f.refreshCounts()));
		assert.equal(requests.length, 1);
		requests[0].reject(new Error('superseded failure'));
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(requests.length, 2);
		assert.deepEqual(errors, []);
		requests[1].resolve({ projects: [{ id: 'A' }] });
		await running;
		assert.equal(updates.length, 1);
		const next = f.refreshCounts();
		const data = { projects: [{ id: 'original' }] };
		assert.equal(updates[0](data), data);
		requests[2].resolve({ projects: [{ id: 'B' }] });
		await next;
		assert.equal(updates[1](data).projects[0].id, 'B');
	});

	it('MF3: a note saved under A cannot merge into B after an identity change', async () => {
		const state = { records: [], saving: false };
		const sideEffects = { clearDraft: 0, closeAdd: 0, detail: 0, refreshCounts: 0, swal: 0 };
		const sessionEpoch = { current: 0 };
		let resolveCreate;
		const { exports: f } = await compile(block('async function saveNote()', 'async function saveUrl()') + '\nexport { saveNote };', {
			api: { createNote: () => new Promise((resolve) => { resolveCreate = resolve; }) },
			noteDraft: { title: 'A note', content: '<p>x</p>', text: 'x', tags: '', projectId: 'P' },
			saving: false, online: true, sessionEpoch, activeProjectId: 'P', filter: 'all',
			setSaving: (v) => { state.saving = v; }, setRecords: (fn) => { state.records = fn(state.records); },
			clearDraft: () => { sideEffects.clearDraft++; }, clearPendingShare: async () => {}, closeAdd: () => { sideEffects.closeAdd++; }, setDetail: () => { sideEffects.detail++; }, refreshCounts: async () => { sideEffects.refreshCounts++; },
			Swal: { fire: () => { sideEffects.swal++; } }, upsertRecord: noop, server: serverA, bootstrap: null, draftKey: () => 'k',
		});
		const pending = f.saveNote();
		await new Promise((resolve) => setImmediate(resolve));
		sessionEpoch.current++;
		resolveCreate({ record: { key: 'notes:A1', id: 'A1', project_id: 'P', type: 'notes', title: 'A note', excerpt: '', created_at: '', updated_at: '', metadata: {} } });
		await pending;
		assert.equal(sideEffects.clearDraft, 0);
		assert.equal(sideEffects.closeAdd, 0);
		assert.equal(sideEffects.detail, 0);
		assert.equal(sideEffects.refreshCounts, 0);
		assert.equal(sideEffects.swal, 0);
		assert.equal(state.records.length, 0);
	});

	it('MF3: a file upload started under A never persists into another namespace after identity change', async () => {
		const state = { uploads: [], uploadTray: false, saving: false };
		const sessionEpoch = { current: 0 };
		const uploadNamespaceRef = { current: 'ns:A' };
		const remembered = [];
		let resolveCreate;
		const { exports: f } = await compile(block('async function startFileUpload()', 'async function openRecord(') + '\nexport { startFileUpload };', {
			api: { createUpload: () => new Promise((resolve) => { resolveCreate = resolve; }) },
			fileDraft: { source: new Blob(['x']), name: 'A.pdf', mimeType: 'application/pdf', projectId: 'P' },
			online: true, sessionEpoch, uploadNamespaceRef,
			sourceSize: async () => 1, rememberUpload: async (ns) => { remembered.push(ns); }, crypto: { randomUUID: () => 'local-1' },
			setUploads: (fn) => { state.uploads = fn(state.uploads); }, setUploadTray: (v) => { state.uploadTray = v; }, setSaving: (v) => { state.saving = v; },
			closeAdd: () => {}, clearPendingShare: async () => {}, runUpload: () => {}, Swal: { fire: noop },
		});
		const pending = f.startFileUpload();
		await new Promise((resolve) => setImmediate(resolve));
		sessionEpoch.current++;
		uploadNamespaceRef.current = 'ns:B';
		resolveCreate({ upload: { id: 'sessA', project_id: 'P' } });
		await pending;
		assert.deepEqual(remembered, []);
		assert.equal(state.uploads.length, 0);
	});

	it('MF4: bootstrap re-checks identity after each await before setting uploads', async () => {
		const state = { uploads: [] };
		const sessionEpoch = { current: 0 };
		let resolveRestore;
		const start = app.indexOf('api.bootstrap().then(async (result) => {');
		const end = app.indexOf('}).catch(', start);
		const body = app.slice(start + 'api.bootstrap().then(async (result) => {'.length, end);
		const { exports: f } = await compile('async function chain(result) {' + body + '\n}\nexport { chain };', {
			canceled: false, epoch: 0, sessionEpoch, server: serverA,
			applyBootstrap: noop, setOffline: noop, setError: noop, setFeedLoading: noop,
			setUploads: (fn) => { state.uploads = fn(state.uploads); },
			uploadNamespace: (s, u, t) => 'ns:' + u, uploadNamespaceRef: { current: '' },
			setUploadsRestored: noop, localStorage: { getItem: () => null }, activeProjectKey: () => 'k', openSharedContent: async () => {},
			restoreUploads: () => new Promise((resolve) => { resolveRestore = () => resolve([{ saved: { local_id: 'a1', session: { project_id: 'P' }, name: 'A private.pdf', mime_type: 'application/pdf' }, source: null }]); }),
			api: { uploadStatus: async () => ({}) },
		});
		const result = { value: { user: { _id: 'A' }, account: { host_id: 'H' }, projects: [{ id: 'P' }] }, offline: false };
		const pending = f.chain(result);
		await new Promise((resolve) => setImmediate(resolve));
		sessionEpoch.current++;
		resolveRestore();
		await pending;
		assert.deepEqual(state.uploads, []);
	});

	it('MF5: legacy uploads never migrate across users of the same host without server validation', async () => {
		const store = new Map();
		const localStorage = { getItem: (key) => (store.has(key) ? store.get(key) : null), setItem: (key, value) => store.set(key, String(value)), removeItem: (key) => store.delete(key) };
		const uploads = await compile(read('apps/mobile/src/lib/uploads.ts'), { localStorage, indexedDB: { open: () => ({ set onupgradeneeded(fn) {}, set onsuccess(fn) {}, set onerror(fn) {} }) } });
		store.set('streamient_upload_registry', JSON.stringify([{ local_id: 'legacyA', session: { id: 'sessA', project_id: 'P', state: 'uploading', upload_length: 10, upload_offset: 0, chunk_size: 10 }, source_kind: 'uri', uri: 'file://a', name: 'A private.pdf', mime_type: 'application/pdf' }]));
		const nsB = 'https://app.example:userB:samehost';
		assert.equal((await uploads.exports.restoreUploads(nsB)).length, 0);
		assert.equal(store.has('streamient_upload_registry'), true);
		assert.equal((await uploads.exports.restoreUploads(nsB, async () => false)).length, 0);
		assert.equal(store.has('streamient_upload_registry'), true);
		assert.equal((await uploads.exports.restoreUploads(nsB, async () => true)).length, 1);
		assert.equal(store.has('streamient_upload_registry'), false);
	});

	it('refresh 429 is transient and preserves the session', async () => {
		const store = storage();
		const auth429 = await compile(read('apps/mobile/src/lib/auth.ts'), { App: { addListener: async () => ({ remove() {} }) }, Browser: { open: async () => {}, close: async () => {} }, Capacitor: { isNativePlatform: () => true }, MOBILE_CLIENT_ID: 'm', MOBILE_SCOPES: '', oauthRedirectUri: () => 'x://cb', fetch: async () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }), ...store });
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens: auth429.exports.refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async () => new Response(JSON.stringify({ error: 'rate_limited' }), { status: 429 }) });
		const tokenA = { access_token: 'A_ACCESS', refresh_token: 'A_REFRESH', expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' };
		let cleared = 0;
		await new StreamientApi(serverA, tokenA, (next) => { if (next === null) cleared++; }).bootstrap().catch(noop);
		assert.equal(cleared, 0);
	});

	it('email modal open is fenced by generation so a late email cannot overwrite a newer note', async () => {
		const script = read('public/js/chat.js');
		const elements = new Map();
		function element(id) {
			if (!elements.has(id)) elements.set(id, { value: '', textContent: '', className: '', innerHTML: '', dataset: {}, classList: { add() {}, remove() {}, toggle() {} }, addEventListener(event, callback) { this[event] = callback; }, disabled: false, style: {}, remove() {}, removeAttribute() {} });
			return elements.get(id);
		}
		let resolveEmail; let resolveNote;
		const context = vm.createContext({
			document: { getElementById: element },
			rmCurrentType: null, rmCurrentId: null, rmModalSeq: 0,
			rmRecordEndpoints: { notes: 'notes' }, rmRecordFields: { notes: 'note' },
			rmSetMutationControls: noop, rmLinksFromResponse: () => [], rmResolveLinkTitles: noop, rmReadDraft: () => ({}),
			rmCleanup: () => { context.rmCurrentId = null; context.rmCurrentType = null; context.rmModalSeq += 1; },
			rmResetEmailView: () => {}, rmShowModal: noop, typeBadgeClass: () => '', escapeHtml: (s) => String(s),
			renderEmailDetails: (email, thread) => { context.renderedEmail = email.subject; },
			rmPopulate: () => {}, rmShowNoteEdit: () => {}, rmShowMemoryEdit: () => {}, rmIsDemoReadOnly: () => false,
			api: async (method, path) => { if (path === '/emails/A') return new Promise((resolve) => { resolveEmail = resolve; }); if (path === '/notes/B') return new Promise((resolve) => { resolveNote = resolve; }); return {}; },
			BsModal: { getOrCreateInstance: () => ({ show() {} }) },
		});
		vm.runInContext(script.slice(script.indexOf('async function openEmailModal('), script.indexOf('function rmSetUrlParsedText(')) + '\nglobalThis.openEmailModal = openEmailModal;', context);
		vm.runInContext(script.slice(script.indexOf('async function openItemModal('), script.indexOf('\n/**\n * Open modal from a chat')) + '\nglobalThis.openItemModal = openItemModal;', context);
		const emailOpening = context.openEmailModal({ _type: 'emails', id: 'A' });
		const noteOpening = context.openItemModal('notes', 'B');
		resolveNote({ note: { _id: 'B', title: 'B', content: 'B body', updatedAt: '2026-12-13T12:00:00.000Z' } });
		await noteOpening;
		assert.equal(element('result-modal-title').textContent, 'B');
		resolveEmail({ email: { _id: 'A', subject: 'A private email' }, thread: [] });
		await emailOpening;
		assert.equal(element('result-modal-title').textContent, 'B');
		assert.equal(context.rmCurrentId, 'B');
	});

	it('MF-A: a realtime record fetch under A cannot upsert into B feed', async () => {
		const sessionEpoch = { current: 0 };
		const base = {
			sessionEpoch, activeProjectId: 'P', filter: 'all',
			refreshCounts: async () => {}, applyChanges: async () => {}, setUploads: noop,
			upsertRecord: (items, rec) => [rec, ...items.filter((item) => item.key !== rec.key)],
		};
		const start = app.indexOf('realtimeEventHandler.current = (event, payload) => {');
		const end = app.indexOf('\n\tconst realtimeHostId =', start);
		const src = feedUpdater + app.slice(start, end) + '\nexport { realtimeEventHandler };';

		let resolveRecord;
		let setRecordsCalls = 0;
		const state = { records: [record('B-note', 'P')] };
		const realtime1 = { current: null };
		await compile(src, { ...base, realtimeEventHandler: realtime1,
			api: { record: () => new Promise((resolve) => { resolveRecord = resolve; }) },
			setRecords: (fn) => { setRecordsCalls++; state.records = fn(state.records); },
		});
		realtime1.current('note:updated', { _id: 'A1' });
		await new Promise((resolve) => setImmediate(resolve));
		sessionEpoch.current++;
		resolveRecord({ record: record('A1') });
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(setRecordsCalls, 0);
		assert.deepEqual(state.records.map((item) => item.id), ['B-note']);

		sessionEpoch.current = 0;
		let queuedUpdater = null;
		const realtime2 = { current: null };
		await compile(src, { ...base, realtimeEventHandler: realtime2,
			api: { record: () => Promise.resolve({ record: record('A1') }) },
			setRecords: (updater) => { queuedUpdater = updater; },
		});
		realtime2.current('note:updated', { _id: 'A1' });
		await new Promise((resolve) => setImmediate(resolve));
		assert.ok(queuedUpdater);
		sessionEpoch.current++;
		assert.deepEqual(queuedUpdater([record('B-note', 'P')]).map((item) => item.id), ['B-note']);
	});

	it('MF-B: a settings refresh under A cannot apply its bootstrap to B', async () => {
		const sessionEpoch = { current: 0 };
		let resolveBootstrap;
		let applied = 0;
		let loaded = 0;
		const start = app.indexOf('onRefresh={async () => {');
		const end = app.indexOf('}} onSignOut', start);
		const body = app.slice(start + 'onRefresh={async () => {'.length, end);
		const { exports: f } = await compile('async function onRefresh() {\n' + body + '\n}\nexport { onRefresh };', {
			api: { bootstrap: () => new Promise((resolve) => { resolveBootstrap = resolve; }) },
			sessionEpoch,
			applyBootstrap: () => { applied++; },
			loadFeed: async () => { loaded++; },
		});
		const pending = f.onRefresh();
		await new Promise((resolve) => setImmediate(resolve));
		sessionEpoch.current++;
		resolveBootstrap({ value: { user: { _id: 'A' }, projects: [] }, offline: false });
		await pending;
		assert.equal(applied, 0);
		assert.equal(loaded, 0);
	});

	it('MF-C: a profile save under A cannot merge its user into B after identity change', async () => {
		const sessionEpoch = { current: 0 };
		let queuedUpdater = null;
		const start = app.indexOf('onSave={async (data) => {');
		const end = app.indexOf('}} onRefresh', start);
		const body = app.slice(start + 'onSave={async (data) => {'.length, end);
		const { exports: f } = await compile('async function onSave(data) {\n' + body + '\n}\nexport { onSave };', {
			api: { updateProfile: () => Promise.resolve({ user: { _id: 'A', name: 'A user' } }) },
			sessionEpoch,
			setBootstrap: (updater) => { queuedUpdater = updater; },
		});
		await f.onSave({ name: 'A user' });
		assert.ok(queuedUpdater);
		sessionEpoch.current++;
		const current = { user: { _id: 'B', name: 'B user' }, projects: [] };
		assert.deepEqual(queuedUpdater(current), current);
	});
	it('finding 13: sibling instances share one refresh per token and a rotated token never signs out', async () => {
		let refreshes = 0;
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const refreshTokens = async (server, token) => { refreshes++; await gate; if (token !== 'R1') throw Object.assign(new Error('invalid_grant'), { status: 400, code: 'invalid_grant' }); return { access_token: 'A2', refresh_token: 'R2', expires_in: 3600, obtained_at: Date.now(), token_type: 'Bearer', scope: '' }; };
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async (url, init) => new Response('{}', { status: init.headers.get('Authorization') === 'Bearer A2' ? 200 : 401 }) });
		const stale = { access_token: 'A1', refresh_token: 'R1', expires_in: 3600, obtained_at: Date.now(), token_type: 'Bearer', scope: '' };
		const seen = [];
		const first = new StreamientApi(serverA, stale, (next) => seen.push(next?.refresh_token ?? null));
		const second = new StreamientApi(serverA, stale, (next) => seen.push(next?.refresh_token ?? null));
		const pending = [first.projects(), second.projects()];
		await new Promise((resolve) => setImmediate(resolve));
		release();
		await Promise.all(pending);
		assert.equal(refreshes, 1);
		assert.deepEqual(seen, ['R2', 'R2']);
		// A later request on an instance that still holds R1 adopts the rotated tokens instead of replaying R1.
		const late = new StreamientApi(serverA, stale, (next) => seen.push(next?.refresh_token ?? null));
		await late.projects();
		assert.equal(refreshes, 1);
		assert.deepEqual(seen, ['R2', 'R2']);
		// Another server with the same token string never receives the rotated tokens.
		await new StreamientApi(serverB, stale, noop).projects().catch(noop);
		assert.equal(refreshes, 2);
	});

	it('finding 13: a long-lived instance adopts current tokens after many rotations instead of signing out', async () => {
		let n = 1;
		const refreshTokens = async (server, token) => { if (token !== `R${n}`) throw Object.assign(new Error('invalid_grant'), { status: 400 }); n++; return { access_token: `A${n}`, refresh_token: `R${n}`, expires_in: 1, obtained_at: Date.now() + n, token_type: 'Bearer', scope: '' }; };
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async (url, init) => new Response('{}', { status: init.headers.get('Authorization') === `Bearer A${n}` ? 200 : 401 }) });
		const signedOut = [];
		const old = new StreamientApi(serverC, { access_token: 'A1', refresh_token: 'R1', expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' }, (next) => { if (!next) signedOut.push(true); });
		let tokens = { access_token: 'A1', refresh_token: 'R1', expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' };
		for (let i = 0; i < 40; i += 1) {
			const current = new StreamientApi(serverC, tokens, (next) => { tokens = next; });
			await current.projects();
		}
		await old.projects();
		assert.deepEqual(signedOut, []);
		assert.equal(n, 41);
	});

	it('finding 13: different logins with opaque tokens never share refreshed credentials', async () => {
		const refreshTokens = async (server, token) => ({ access_token: `access-${token}-next`, refresh_token: `${token}-next`, expires_in: 1, obtained_at: Date.now(), token_type: 'Bearer', scope: '' });
		const sent = [];
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async (url, init) => { sent.push(init.headers.get('Authorization')); return new Response('{}', { status: 200 }); } });
		const userB = new StreamientApi(serverA, { access_token: 'opaque-B', refresh_token: 'RB', expires_in: 1, obtained_at: Date.now() - 60000, token_type: 'Bearer', scope: '' }, noop);
		await userB.projects();
		const userA = new StreamientApi(serverA, { access_token: 'opaque-A', refresh_token: 'RA', expires_in: 1, obtained_at: Date.now() - 60000, token_type: 'Bearer', scope: '' }, noop);
		await userA.projects();
		assert.deepEqual(sent, ['Bearer access-RB-next', 'Bearer access-RA-next']);
	});

	it('finding 13: refreshes in many other logins never evict the rotated tokens of a live instance', async () => {
		const used = new Set();
		const refreshTokens = async (server, token) => { if (used.has(token)) throw Object.assign(new Error('invalid_grant'), { status: 400 }); used.add(token); return { access_token: `A-${token}`, refresh_token: `${token}+`, expires_in: 3600, obtained_at: Date.now(), token_type: 'Bearer', scope: '' }; };
		const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { refreshTokens, getCachedJson: async () => null, setCachedJson: async () => {}, fetch: async () => new Response('{}', { status: 200 }) });
		const expired = (refresh) => ({ access_token: `old-${refresh}`, refresh_token: refresh, expires_in: 1, obtained_at: Date.now() - 60000, token_type: 'Bearer', scope: '' });
		const signedOut = [];
		const first = new StreamientApi(serverC, expired('R0'), noop);
		const stale = new StreamientApi(serverC, expired('R0'), (next) => { if (!next) signedOut.push(true); });
		await first.projects();
		for (let i = 0; i < 40; i += 1) await new StreamientApi(serverC, expired(`other-${i}`), noop).projects();
		await stale.projects();
		assert.deepEqual(signedOut, []);
	});

	it('finding 14: realtime start does not create a socket after cleanup during socketToken', async () => {
		let created = 0;
		let release;
		const gate = new Promise((resolve) => { release = resolve; });
		const { exports: { startRealtime } } = await compile(read('apps/mobile/src/lib/realtime.ts'), { io: () => { created++; return { io: { on: noop, removeAllListeners: noop }, on: noop, removeAllListeners: noop, connect: noop, disconnect: noop, connected: false }; }, window: { setTimeout, clearTimeout } });
		const stop = startRealtime({ socketToken: async () => { await gate; return { token: 't', refresh_after: 60 }; } }, serverA, { hostId: 'h', userId: 'u' }, noop);
		stop();
		release();
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(created, 0);
	});

	it('finding 15: every socket connect, including a restarted realtime first connect, triggers catch-up', async () => {
		const handlers = {};
		const events = [];
		const { exports: { startRealtime } } = await compile(read('apps/mobile/src/lib/realtime.ts'), { io: () => ({ io: { on: noop, removeAllListeners: noop }, on: (event, fn) => { handlers[event] = fn; }, emit: noop, removeAllListeners: noop, connect: noop, disconnect: noop, connected: false }), window: { setTimeout, clearTimeout } });
		const stop = startRealtime({ socketToken: async () => ({ token: 't', refresh_after: 60 }) }, serverA, { hostId: 'h', userId: 'u' }, (event) => events.push(event));
		await new Promise((resolve) => setImmediate(resolve));
		handlers.connect();
		handlers['records:refresh']({ project: 'P' });
		handlers.connect();
		assert.deepEqual(events, ['connection:reconnected', 'records:refresh', 'connection:reconnected']);
		stop();
	});
});
it('renewed tokens persist without resetting React session state or API identity', async () => {
	let tokens = { access_token: 'old', refresh_token: 'old' };
	let api;
	let dependencies;
	let constructions = 0;
	const saved = [];
	const globals = {
		server: serverA, tokens, sessionEpoch: { current: 0 },
		setTokens: () => assert.fail('renewal must not reset session state'),
		resetSessionState: async () => assert.fail('renewal must not sign out'),
		saveTokens: async (value) => saved.push(value), useCallback: (fn) => fn,
		useEffect: (fn) => fn(),
		useMemo: (fn, deps) => { if (!dependencies || deps.some((value, index) => value !== dependencies[index])) { api = fn(); dependencies = deps; } return api; },
		StreamientApi: class { constructor(server, value, onTokens) { constructions++; this.onTokens = onTokens; } },
	};
	const { exports: f } = await compile(block('const handleTokens = useCallback', 'const activeProject =') + '\nexport { api };', globals);
	const original = f.api;
	original.onTokens({ access_token: 'new', refresh_token: 'new' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(saved[0].access_token, 'new');
	assert.equal(constructions, 1);
	assert.equal(f.api, original);
});

it('Strict Mode keeps count refreshes bound to the committed API', async () => {
	const calls = [];
	const { exports: f } = await compile(block('const api = useMemo', 'const activeProject =') + block('const refreshCounts = useCallback', '\n\tconst applyChanges') + '\nexport { api, refreshCounts };', {
		useMemo: (fn) => { const committed = fn(); fn(); return committed; },
		useEffect: (fn) => fn(),
		StreamientApi: class { async projectCounts() { calls.push(this); return { projects: [] }; } },
		server: serverA, tokens: { access_token: 'A' }, handleTokens: noop, setBootstrap: noop,
	});
	await f.refreshCounts();
	assert.deepEqual(calls, [f.api]);
});

it('signout clears only its cache and pending requests cannot repopulate it', async () => {
	const values = { unrelated: 'keep' };
	const localStorage = { getItem: (key) => values[key] ?? null, setItem: (key, value) => { localStorage[key] = values[key] = value; }, removeItem: (key) => { delete values[key]; delete localStorage[key]; } };
	const { exports: cache } = await compile(read('apps/mobile/src/lib/cache.ts'), { localStorage });
	await cache.setCachedJson('other', 'bootstrap', 'keep');
	let release;
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { ...cache, fetch: () => new Promise((resolve) => { release = () => resolve(Response.json({ private: true })); }) });
	const api = new StreamientApi(serverA, { access_token: 'opaque' }, noop);
	await cache.setCachedJson('https://a.example:unknown', 'records', 'private');
	const pending = api.bootstrap();
	api.clearCache();
	release();
	await pending;
	assert.equal(await cache.getCachedJson('https://a.example:unknown', 'records'), null);
	assert.equal(await cache.getCachedJson('https://a.example:unknown', 'bootstrap'), null);
	assert.equal(await cache.getCachedJson('other', 'bootstrap'), 'keep');
});

it('a delayed page cannot restore deleted, moved, or outdated records in the offline cache', async () => {
	const localStorage = { getItem: (key) => localStorage[key], setItem: (key, value) => { localStorage[key] = value; }, removeItem: (key) => { delete localStorage[key]; } };
	const { exports: cache } = await compile(read('apps/mobile/src/lib/cache.ts'), { localStorage });
	const deleted = record('deleted'), moved = record('moved'), edited = record('edited'), legacyDeleted = record('legacy-deleted');
	const revisionTime = '2026-10-24T00:00:00Z';
	const nextPage = { projectId: 'P', type: 'notes', cursor: 'second' };
	const options = { projectId: 'P', type: 'notes' };
	const old = { records: [deleted, moved, edited, { ...legacyDeleted, updated_at: revisionTime }], next_cursor: 'third' };
	let releasePage, rows = [], nextCursor;
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), {
		...cache, fetch: (url) => {
			assert.equal(new URL(url).searchParams.get('cursor'), 'second');
			return new Promise((resolve, reject) => { releasePage = { resolve, reject }; });
		},
	});
	const newSession = () => new StreamientApi(serverA, { access_token: 'opaque' }, noop);
	const api = newSession();
	api.cacheRecords(options, { records: [deleted, moved, legacyDeleted], next_cursor: 'second' });
	api.cacheRecords(nextPage, old);
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + '\nexport { loadFeed, applyFeedRecord };', {
		api, activeProjectId: 'P', filter: 'notes', feedSeq: { current: 0 }, feedKey: { current: 'P:notes' }, feedVersions: { current: new Map([[legacyDeleted.key, Date.parse(legacyDeleted.updated_at)]]) },
		setRecords: (fn) => { rows = fn(rows); }, setNextCursor: (value) => { nextCursor = value; }, setLoadingMore: noop, setFeedLoading: noop, setOffline: noop,
		Swal: { fire: (error) => assert.fail(error.text) },
	});
	const pending = f.loadFeed('second');
	// Resolve the HTTP response, then apply changes while its JSON is still being read.
	let finishBody;
	releasePage.resolve({ ok: true, status: 200, json: () => new Promise((resolve) => { finishBody = resolve; }) });
	await new Promise((resolve) => setImmediate(resolve));
	f.applyFeedRecord(deleted.key, null, Date.parse(revisionTime));
	f.applyFeedRecord(legacyDeleted.key, null);
	f.applyFeedRecord(moved.key, { ...moved, project_id: 'Q', updated_at: revisionTime });
	f.applyFeedRecord(edited.key, { ...edited, title: 'Edited title', updated_at: revisionTime });
	finishBody(old);
	await pending;
	assert.deepEqual(Array.from(rows, (row) => row.title), ['Edited title']);
	assert.equal(nextCursor, 'third');
	const offlineSession = newSession();
	const offline = offlineSession.records(nextPage);
	releasePage.reject(new TypeError('Offline'));
	const { value, offline: fromCache } = await offline;
	assert.equal(fromCache, true);
	assert.deepEqual(Array.from(value.records, (row) => row.title), ['Edited title']);
	assert.equal(value.next_cursor, 'third');
	const first = cache.getCachedJson('https://a.example:unknown', 'records:P:notes:first');
	assert.equal(first.records.length, 0);
	assert.equal(first.next_cursor, 'second');
});

it('live bulk refresh drains the change cursor and catches changes signaled during a current request', async () => {
	const requests = [], errors = [];
	let rows = [record('old')], refreshedCounts = 0;
	const handler = { current: null };
	const changeCursor = { current: 'start' };
	await compile(feedUpdater + block('const applyChanges = useCallback', '\n\tconst realtimeHostId'), {
		api: { changes: (cursor) => new Promise((resolve) => requests.push({ cursor, resolve })) },
		activeProjectId: 'P', filter: 'all', changeCursor, realtimeEventHandler: handler,
		setRecords: (fn) => { rows = fn(rows); }, setError: (error) => errors.push(error), refreshCounts: () => { refreshedCounts++; },
	});
	handler.current('records:refresh', { project: 'P' });
	await new Promise((resolve) => setImmediate(resolve));
	handler.current('records:refresh', { project: 'P' });
	handler.current('connection:reconnected', {});
	assert.deepEqual(requests.map(({ cursor }) => cursor), ['start']);
	requests[0].resolve({ changes: [{ action: 'delete', key: 'notes:old', updated_at: '2026-10-24T00:00:00Z' }], next_cursor: 'next', has_more: false });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows.length, 0);
	assert.deepEqual(requests.map(({ cursor }) => cursor), ['start', 'next']);
	const added = record('new');
	requests[1].resolve({ changes: [{ action: 'upsert', key: added.key, record: added }], next_cursor: 'done', has_more: false });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows[0], added);
	assert.equal(changeCursor.current, 'done');
	assert.equal(refreshedCounts, 1);
	assert.deepEqual(errors, []);
});

it('an uncached project or filter hides the previous feed offline and loads its own page on reconnect', async () => {
	const load = block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")');
	const retry = block('const retryMissingFeed = useCallback', '\n\tuseEffect(() => {\n\t\tconst reconnected');
	const connection = block('useEffect(() => {\n\t\tconst reconnected', '\n\tconst refreshCounts');
	const realtime = block('const applyChanges = useCallback', '\n\tconst realtimeHostId');
	for (const { previousScope, oldRecord, reconnect } of [
		{ previousScope: 'P:all', oldRecord: { ...record('url'), type: 'urls' }, reconnect: 'network' },
		{ previousScope: 'Q:notes', oldRecord: record('other-project', 'Q'), reconnect: 'socket' },
	]) {
		let rows = [oldRecord], nextCursor = 'old-cursor', unavailable = false;
		const navigator = { onLine: false };
		const currentRecord = record('current-project');
		const requests = [];
		const realtimeEventHandler = { current: null };
		const changeCursor = { current: 'start' };
		const { exports: f, context } = await compile(feedUpdater + load + retry + realtime + `\nexport function runConnectionEffect() { ${connection} }\nexport { loadFeed };`, {
			api: { records: async (options) => {
				requests.push(options);
				if (!navigator.onLine) throw new TypeError('Offline');
				return { offline: false, value: { records: [currentRecord], next_cursor: 'new-cursor' } };
			}, changes: async () => ({ changes: [], next_cursor: 'next', has_more: false }) },
			navigator, online: false, wasOnline: { current: false }, view: 'projects', useEffect: (fn) => fn(),
			changeCursor, realtimeEventHandler, refreshCounts: noop,
			activeProjectId: 'P', filter: 'notes', feedSeq: { current: 0 }, feedKey: { current: previousScope }, loadedKeys: { current: new Set([oldRecord.key]) },
			setRecords: (fn) => { rows = fn(rows); }, setNextCursor: (value) => { nextCursor = value; },
			setFeedUnavailable: (value) => { unavailable = value; }, setLoadingMore: noop, setFeedLoading: noop, setOffline: noop,
			Swal: { fire: () => assert.fail('expected missing-cache state') }, setError: (error) => assert.fail(error),
		});
		await f.loadFeed();
		assert.equal(rows.length, 0);
		assert.equal(nextCursor, null);
		assert.equal(unavailable, true);
		assert.equal(context.loadedKeys.current.size, 0);
		if (reconnect === 'socket') {
			realtimeEventHandler.current('connection:reconnected', {});
			await new Promise((resolve) => setImmediate(resolve));
			assert.equal(requests.length, 2);
			assert.equal(changeCursor.current, 'start');
			assert.equal(unavailable, true);
		}
		navigator.onLine = true;
		if (reconnect === 'network') {
			context.online = true;
			f.runConnectionEffect();
		} else realtimeEventHandler.current('connection:reconnected', {});
		await new Promise((resolve) => setImmediate(resolve));
		assert.equal(requests.length, reconnect === 'socket' ? 3 : 2);
		for (const { projectId, type, cursor } of requests) assert.deepEqual([projectId, type, cursor], ['P', 'notes', undefined]);
		assert.equal(rows[0], currentRecord);
		assert.equal(nextCursor, 'new-cursor');
		assert.equal(unavailable, false);
		assert.equal(changeCursor.current, reconnect === 'socket' ? 'next' : 'start');
	}
});

it('returning online keeps the cursor and rows of a cached filtered feed', async () => {
	const load = block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")');
	const retry = block('const retryMissingFeed = useCallback', '\n\tuseEffect(() => {\n\t\tconst reconnected');
	let rows = [], nextCursor;
	const calls = [];
	const { exports: f } = await compile(feedUpdater + load + retry + '\nexport { loadFeed, retryMissingFeed };', {
		api: { records: async ({ cursor }) => {
			calls.push(cursor);
			return { offline: true, value: { records: [record(cursor || 'first')], next_cursor: cursor ? null : 'second' } };
		} },
		activeProjectId: 'P', filter: 'notes', feedSeq: { current: 0 }, setNextCursor: (value) => { nextCursor = value; },
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setOffline: noop,
		Swal: { fire: (error) => assert.fail(error.text) },
	});
	await f.loadFeed();
	await f.retryMissingFeed();
	assert.equal(nextCursor, 'second');
	assert.deepEqual(calls, [undefined]);
	await f.loadFeed(nextCursor);
	assert.deepEqual(calls, [undefined, 'second']);
	assert.deepEqual(Array.from(rows, ({ id }) => id), ['second', 'first']);
	assert.equal(nextCursor, null);
});

it('live create and delete wait for the initial snapshot; older reads cannot resurrect deletion', async () => {
	let releaseFeed;
	let releaseRecord;
	const feedLoad = { current: new Promise((resolve) => { releaseFeed = resolve; }) };
	let records = [];
	let reads = 0;
	const handler = { current: null };
	await compile(feedUpdater + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId') + '\n', {
		api: { record: async () => { if (++reads > 1) return missingRecord(); return new Promise((resolve) => { releaseRecord = resolve; }); } },
		feedLoad, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', realtimeEventHandler: handler,
		refreshCounts: async () => {}, applyChanges: async () => {}, setUploads: noop,
		setRecords: (fn) => { records = fn(records); },
	});
	handler.current('note:created', { id: 'live' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads, 0);
	records = [record('snapshot')];
	releaseFeed();
	await new Promise((resolve) => setImmediate(resolve));
	handler.current('note:deleted', { id: 'live' });
	await new Promise((resolve) => setImmediate(resolve));
	releaseRecord({ record: record('live') });
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(records.map((item) => item.id), ['snapshot']);
});

it('upload pieces stay within 4 MB and resume at arbitrary confirmed offsets', async () => {
	const lengths = [];
	const start = 123;
	const session = { id: 'u', state: 'uploading', upload_length: 8_000_130, chunk_size: 20_000_000 };
	const { exports: uploads } = await compile(read('apps/mobile/src/lib/uploads.ts'));
	const api = { uploadStatus: async () => ({ state: 'uploading', upload_offset: start, chunk_size: 20_000_000 }), uploadChunk: async (id, offset, total, digest, blob) => { lengths.push([offset, blob.size]); return offset + blob.size; }, completeUpload: async () => ({ upload: { ...session, state: 'processing' } }) };
	await uploads.uploadWithResume(api, session, new Blob([new Uint8Array(session.upload_length)]), noop);
	assert.deepEqual(lengths, [[123, 4_000_000], [4_000_123, 4_000_000], [8_000_123, 7]]);
	await assert.rejects(uploads.uploadWithResume(api, session, new Blob(['short']), noop), /ended before/);
});

it('copied file cleanup keeps registry for retry when removal fails', async () => {
	const values = new Map();
	const localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value), removeItem: (key) => values.delete(key) };
	let failure = true;
	let removed = 0;
	const { exports: uploads } = await compile(read('apps/mobile/src/lib/uploads.ts'), { localStorage, removeSharedFile: async () => { if (failure) throw new Error('busy'); removed++; } });
	await uploads.rememberUpload('ns', 'local', { id: 'u' }, { uri: 'file:///copy', name: 'copy', mimeType: 'text/plain' }, 'copy', 'text/plain');
	await assert.rejects(uploads.forgetUpload('ns', 'local'), /busy/);
	assert.equal((await uploads.restoreUploads('ns')).length, 1);
	failure = false;
	await uploads.forgetUpload('ns', 'local');
	assert.equal(removed, 1);
	assert.equal((await uploads.restoreUploads('ns')).length, 0);
});

it('live creation lands after the snapshot without replacing its other records', async () => {
	let release;
	let records = [];
	const handler = { current: null };
	await compile(feedUpdater + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId'), {
		api: { record: async () => ({ record: record('live') }) },
		feedLoad: { current: new Promise((resolve) => { release = resolve; }) }, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', realtimeEventHandler: handler,
		refreshCounts: async () => {}, applyChanges: async () => {}, setUploads: noop, setRecords: (fn) => { records = fn(records); },
	});
	handler.current('note:created', { id: 'live' });
	records = [record('snapshot')];
	release();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(Array.from(records, (item) => item.id).sort(), ['live', 'snapshot']);
});

it('native cleanup dispatches on both platforms and is limited to app-owned copies', async () => {
	const removed = [];
	const { exports: native } = await compile(read('apps/mobile/src/lib/nativeFile.ts'), { Capacitor: { isNativePlatform: () => true }, registerPlugin: () => ({ removeSharedFile: async (options) => removed.push(options.uri) }) });
	await native.removeSharedFile('streamient-share://id/document');
	assert.deepEqual(removed, ['streamient-share://id/document']);
	const swift = read('apps/mobile/ios/App/App/StreamientFileReaderPlugin.swift');
	assert.match(swift, /resolvingSymlinksInPath\(\)/);
	assert.match(swift, /folder.deletingLastPathComponent\(\) == incoming, UUID\(uuidString: folder.lastPathComponent\) != nil/);
	const java = read('apps/mobile/android/app/src/main/java/com/streamient/mobile/StreamientFileReaderPlugin.java');
	assert.match(java, /incomingFolder\(\).getCanonicalFile\(\).equals\(folder.getParentFile\(\)\)/);
});

it('cleanup preserves uploads and progress registered during native deletion', async () => {
	const values = new Map();
	const localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
	let release;
	const { exports: uploads } = await compile(read('apps/mobile/src/lib/uploads.ts'), { localStorage, removeSharedFile: () => new Promise((resolve) => { release = resolve; }) });
	const source = { uri: 'file:///copy', name: 'copy', mimeType: 'text/plain' };
	await uploads.rememberUpload('ns', 'A', { id: 'A' }, source, 'copy', 'text/plain');
	const pending = uploads.forgetUpload('ns', 'A');
	await uploads.rememberUpload('ns', 'B', { id: 'B', upload_offset: 1 }, source, 'copy', 'text/plain');
	await uploads.updateRememberedUpload('ns', 'B', { id: 'B', upload_offset: 99 });
	release();
	await pending;
	const remaining = await uploads.restoreUploads('ns');
	assert.equal(remaining.length, 1);
	assert.equal(remaining[0].saved.session.upload_offset, 99);
});

it('catch-up cannot resurrect a record deleted live while its response waits', async () => {
	let release;
	let records = [record('deleted')];
	const handler = { current: null };
	const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\tconst realtimeHostId') + '\nexport { applyChanges };', {
		api: { record: missingRecord, changes: () => new Promise((resolve) => { release = resolve; }) },
		changeCursor: { current: 'start' }, sessionEpoch: { current: 0 }, activeProjectId: 'P', filter: 'all', useCallback: (fn) => fn, realtimeEventHandler: handler,
		refreshCounts: async () => {}, setUploads: noop, setRecords: (fn) => { records = fn(records); },
	});
	const pending = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	handler.current('note:deleted', { id: 'deleted' });
	await new Promise((resolve) => setImmediate(resolve));
	release({ changes: [{ key: 'notes:deleted', action: 'upsert', record: record('deleted') }], next_cursor: 'next', has_more: false });
	await pending;
	assert.equal(records.length, 0);
});

it('cancellation persists canceled state before cleanup and retries cleanup without another request', async () => {
	let item = { localId: 'local', session: { id: 'u', state: 'uploading' } };
	let requests = 0;
	let failed = true;
	let persisted;
	const { exports: f } = await compile(block('async function cancelImport(', '\n\tasync function runUpload(') + '\nexport { cancelImport };', {
		api: { cancelUpload: async () => { requests++; return { upload: { id: 'u', state: 'canceled' } }; } },
		uploadNamespaceRef: { current: 'ns' }, sessionEpoch: { current: 0 }, uploadControllers: { current: new Map() },
		updateRememberedUpload: async (ns, id, session) => { persisted = session; },
		forgetUpload: async () => { assert.equal(persisted.state, 'canceled'); if (failed) throw new Error('busy'); },
		setUploads: (fn) => { item = fn([item])[0]; },
	});
	await f.cancelImport(item);
	assert.equal(item.session.state, 'canceled');
	failed = false;
	await f.cancelImport(item);
	assert.equal(requests, 1);
	assert.equal(item, undefined);
});

it('pending feed pages preserve live deletions and updates even after their live handlers finish', async () => {
	let rows = [record('first'), record('updated')];
	let release;
	const handler = { current: null };
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId') + '\nexport { loadFeed };', {
		api: { records: () => new Promise((resolve) => { release = resolve; }), record: async (type, id) => id === 'deleted' ? missingRecord() : { record: { ...record('updated'), title: 'new title' } } }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 }, useCallback: (fn) => fn,
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop, realtimeEventHandler: handler, refreshCounts: async () => {}, setUploads: noop,
	});
	const pending = f.loadFeed('page2');
	handler.current('note:deleted', { id: 'deleted' });
	handler.current('note:updated', { id: 'updated' });
	await new Promise((resolve) => setImmediate(resolve));
	release({ value: { records: [record('deleted'), record('updated'), record('older')], next_cursor: null }, offline: false });
	await pending;
	assert.equal(rows.some((row) => row.id === 'deleted'), false);
	assert.equal(rows.find((row) => row.id === 'updated').title, 'new title');
	assert.equal(rows.some((row) => row.id === 'older'), true);
});

it('catch-up waits for a same-project refresh before applying changes and advancing its cursor', async () => {
	let rows = [record('moved')], releaseChanges, releaseFeed;
	const changeCursor = { current: 'start' };
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { loadFeed, applyChanges };', {
		api: { records: () => new Promise((resolve) => { releaseFeed = resolve; }), changes: () => new Promise((resolve) => { releaseChanges = resolve; }) }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 }, changeCursor, useCallback: (fn) => fn,
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop,
	});
	const catchup = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	const refresh = f.loadFeed();
	releaseChanges({ changes: [{ key: 'notes:moved', action: 'upsert', record: record('moved', 'OTHER') }], next_cursor: 'after-move', has_more: false });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(changeCursor.current, 'start');
	releaseFeed({ value: { records: [record('moved')], next_cursor: null }, offline: false });
	await Promise.all([refresh, catchup]);
	assert.equal(rows.length, 0);
	assert.equal(changeCursor.current, 'after-move');
});

it('later cached pages retain earlier live deletion and move protection within the feed', async () => {
	let rows = [record('first')], release;
	const handler = { current: null };
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId') + '\nexport { loadFeed };', {
		api: { records: () => new Promise((resolve) => { release = resolve; }), record: async (type, id) => id === 'deleted' ? missingRecord() : { record: record('moved', 'OTHER') } }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 }, useCallback: (fn) => fn,
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop, realtimeEventHandler: handler, refreshCounts: async () => {}, setUploads: noop,
	});
	const second = f.loadFeed('page2');
	handler.current('note:deleted', { id: 'deleted' });
	handler.current('note:updated', { id: 'moved' });
	await new Promise((resolve) => setImmediate(resolve));
	release({ value: { records: [record('second', 'P', '2026-10-22T00:00:00Z')], next_cursor: 'page3' }, offline: false });
	await second;
	const third = f.loadFeed('page3');
	release({ value: { records: [record('deleted'), record('moved'), record('third', 'P', '2026-10-21T00:00:00Z')], next_cursor: null }, offline: true });
	await third;
	assert.deepEqual(Array.from(rows, (row) => row.id), ['first', 'second', 'third']);
});

it('cached first-page refresh replays prior catch-up deletions, updates and moves', async () => {
	let rows = [record('deleted'), record('updated'), record('moved')];
	let offline = true;
	const fresh = { ...record('deleted', 'P', '2026-10-24T00:00:00Z'), title: 'restored online' };
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { loadFeed, applyChanges };', {
		api: {
			record: missingRecord,
			records: async () => ({ value: { records: offline ? [record('deleted'), record('updated'), record('moved')] : [fresh], next_cursor: null }, offline }),
			changes: async () => ({ changes: [{ key: 'notes:deleted', action: 'delete' }, { key: 'notes:updated', action: 'upsert', record: { ...record('updated'), title: 'new title' } }, { key: 'notes:moved', action: 'upsert', record: record('moved', 'OTHER') }], next_cursor: 'advanced', has_more: false }),
		}, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 }, changeCursor: { current: 'start' }, useCallback: (fn) => fn,
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop,
	});
	await f.applyChanges();
	await f.loadFeed();
	assert.equal(rows.length, 1);
	assert.equal(rows[0].id, 'updated');
	assert.equal(rows[0].title, 'new title');
	offline = false;
	await f.loadFeed();
	assert.equal(rows[0].title, 'restored online');
	offline = true;
	await f.loadFeed();
	assert.equal(rows.find((row) => row.id === 'deleted').title, 'restored online');
	assert.equal(rows.some((row) => row.id === 'moved'), false);
});

it('reset during a pending chat clears busy state and the old stream cannot disable the next session', async () => {
	let releaseChat, chatting = false;
	const chatBusy = { current: false }, sessionEpoch = { current: 0 };
	const reset = block('const resetSessionState = useCallback', 'const handleTokens = useCallback');
	const globals = { api: { chat: () => new Promise((resolve) => { releaseChat = resolve; }) }, chatBusy, sessionEpoch, chatQuery: 'question', online: true, activeProjectId: 'P', chatAllProjects: false, conversationId: '', useCallback: (fn) => fn, clearAuth: async () => {}, feedSeq: { current: 0 }, detailSeq: { current: 0 }, uploadControllers: { current: new Map() }, displayedShare: { current: null }, uploadNamespaceRef: { current: '' } };
	for (const [, setter] of reset.matchAll(/\b(set[A-Z]\w*)\(/g)) globals[setter] = noop;
	globals.setChatting = (value) => { chatting = value; };
	globals.setChatMessages = noop;
	globals.setConversationId = noop;
	const { exports: f } = await compile(reset + block('async function sendChat()', '\n\tasync function openHistory()') + '\nexport { resetSessionState, sendChat };', globals);
	const stream = f.sendChat();
	assert.equal(chatting, true);
	await f.resetSessionState();
	assert.equal(chatting, false);
	assert.equal(chatBusy.current, false);
	releaseChat({ conversation_id: 'old', results: [] });
	await stream;
	assert.equal(chatting, false);
	assert.equal(chatBusy.current, false);
});

it('tenant-wide catch-up removes moved-out records on every continuation and protects pending feed pages', async () => {
	let rows = [record('moved')];
	let release;
	let calls = 0;
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { loadFeed, applyChanges };', {
		api: { records: () => new Promise((resolve) => { release = resolve; }), changes: async (...args) => { assert.equal(args.length, 1); calls++; return { changes: [{ key: 'notes:moved', action: 'upsert', record: record('moved', 'OTHER') }], next_cursor: `page${calls}`, has_more: calls === 1 }; } }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 }, changeCursor: { current: 'start' }, useCallback: (fn) => fn,
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop,
	});
	const pending = f.loadFeed('page2');
	await f.applyChanges();
	release({ value: { records: [record('moved')], next_cursor: null }, offline: false });
	await pending;
	assert.equal(calls, 2);
	assert.equal(rows.length, 0);
	const urls = [];
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), { fetch: async (url) => { urls.push(url); return Response.json({}); } });
	await new StreamientApi(serverA, { access_token: 'opaque' }, noop).changes('cursor');
	assert.equal(new URL(urls[0]).searchParams.has('project_id'), false);
});

it('terminal cleanup failures retain retry entries while restoring other uploads', async () => {
	const values = new Map();
	const localStorage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) };
	let failed = true;
	const { exports: uploads } = await compile(read('apps/mobile/src/lib/uploads.ts'), { localStorage, removeSharedFile: async () => { if (failed) throw new Error('busy'); } });
	for (const state of ['complete', 'canceled', 'uploading']) await uploads.rememberUpload('ns', state, { id: state, state }, { uri: state, name: state, mimeType: 'text/plain' }, state, 'text/plain');
	const restored = await uploads.restoreUploads('ns');
	assert.equal(restored.length, 3);
	assert.equal(restored[0].source, null);
	assert.equal(restored[1].source, null);
	assert.equal(restored[2].source.uri, 'uploading');
	failed = false;
	assert.deepEqual(Array.from(await uploads.restoreUploads('ns'), (item) => item.saved.local_id), ['uploading']);
});

it('search sequence fences stale results, errors and loading; changed context invalidates pending searches', async () => {
	let requests = [], results = [], loading = false, errors = [];
	const searchSeq = { current: 0 };
	const globals = { api: { search: () => new Promise((resolve, reject) => requests.push({ resolve, reject })) }, searchSeq, sessionEpoch: { current: 0 }, searchQuery: 'term', activeProjectId: 'P', searchAllProjects: false, searchType: 'all', setSearching: (value) => { loading = value; }, setSearchResults: (value) => { results = value; }, Swal: { fire: (value) => errors.push(value) } };
	const { exports: f } = await compile(block('async function runSearch()', '\n\tasync function sendChat()') + '\nexport { runSearch };', globals);
	let a = f.runSearch(), b = f.runSearch();
	requests[0].reject(new Error('stale'));
	await a;
	assert.equal(loading, true);
	assert.equal(errors.length, 0);
	requests[1].resolve({ results: ['newest'] }); await b;
	a = f.runSearch(); b = f.runSearch();
	requests[3].resolve({ results: ['newer'] }); await b;
	requests[2].resolve({ results: ['older'] }); await a;
	assert.deepEqual(results, ['newer']);
	const pending = f.runSearch();
	await compile(block('useEffect(() => {\n\t\tsearchSeq.current++;', '\n\tasync function runSearch()'), { ...globals, useEffect: (fn) => fn() });
	requests[4].resolve({ results: ['old project'] }); await pending;
	assert.equal(results.length, 0);
	assert.equal(loading, false);
	assert.match(app, /\[activeProjectId, searchQuery, searchAllProjects, searchType, api\]/);
});

it('chat switching is blocked throughout streaming, including already-open history and late history reads', async () => {
	let releaseChat, releaseHistory, token;
	let messages = [], id = 'old', olderPage = 2;
	const chatBusy = { current: false }, chatSeq = { current: 0 };
	const { exports: f } = await compile(block('async function sendChat()', '\n\tasync function signOut()') + '\nexport { sendChat, selectConversation };', {
		api: { chat: async (query, options, cb) => { token = cb; return new Promise((resolve) => { releaseChat = resolve; }); }, conversationMessages: () => new Promise((resolve) => { releaseHistory = resolve; }) }, chatBusy, chatSeq, chatQuery: 'question', online: true, activeProjectId: 'P', chatAllProjects: false, conversationId: 'old', sessionEpoch: { current: 0 },
		setChatQuery: noop, setChatting: noop, setChatMessages: (next) => { messages = typeof next === 'function' ? next(messages) : next; }, setConversationId: (next) => { id = next; }, setHistoryDrawer: noop, setOlderPage: (next) => { olderPage = next; },
	});
	const history = f.selectConversation({ conversation_id: 'history' });
	const stream = f.sendChat();
	await f.selectConversation({ conversation_id: 'blocked' });
	token('answer');
	releaseChat({ conversation_id: 'stream', results: [] }); await stream;
	releaseHistory({ messages: [{ message: 'history' }] }); await history;
	assert.equal(id, 'stream');
	assert.equal(olderPage, null);
	assert.equal(messages.at(-1).message, 'answer');
	assert.match(app, /onNew=\{\(\) => \{ if \(chatBusy.current\) return;/);
	assert.match(app, /className="history-row" disabled=\{chatting \|\| historySelection/);
	assert.match(app, /aria-label="New chat" disabled=\{props.chatting\}/);
});

it('complete cleanup retry never cancels the completed import', async () => {
	let item = { localId: 'done', session: { id: 'u', state: 'complete' } };
	const { exports: f } = await compile(block('async function cancelImport(', '\n\tasync function runUpload(') + '\nexport { cancelImport };', {
		api: { cancelUpload: () => assert.fail('completed import must not be canceled') },
		uploadNamespaceRef: { current: 'ns' }, sessionEpoch: { current: 0 }, uploadControllers: { current: new Map() },
		updateRememberedUpload: async () => {}, forgetUpload: async () => {}, setUploads: (fn) => { item = fn([item])[0]; },
	});
	await f.cancelImport(item);
	assert.equal(item, undefined);
});

it('a completed import stays complete when native cleanup or count refresh fails', async () => {
	let item = { localId: 'done', source: new Blob(['file']), session: { id: 'u', state: 'complete' } };
	const { exports: f } = await compile(block('const refreshCounts = useCallback', '\n\tconst applyChanges') + block('async function runUpload(', '\n\tuseEffect(() => {\n\t\tif (!api || !online)') + '\nexport { runUpload };', {
		api: { projectCounts: async () => { throw new Error('offline'); } }, online: true, AbortController, sessionEpoch: { current: 0 }, uploadNamespaceRef: { current: 'ns' }, uploadControllers: { current: new Map() },
		setUploads: (fn) => { item = fn([item])[0]; }, updateUpload: (id, session) => { item.session = session; },
		forgetUpload: async () => { throw new Error('copy busy'); },
	});
	await f.runUpload(item);
	assert.equal(item.session.state, 'complete');
});

it('classifies native links, documents, email and notes with the expected content', async () => {
	const { exports: { sharedContent } } = await compile(read('apps/mobile/src/lib/shareTarget.ts'));
	const share = { id: 'share', title: 'Result', texts: [], files: [] };
	const body = 'Shared text\nwith two lines';
	assert.equal(sharedContent({ ...share, texts: [body, body] }).body, body);
	assert.equal(sharedContent({ ...share, texts: [body] }).kind, 'note');
	assert.equal(sharedContent({ ...share, texts: [body], links: ['https://example.org'] }).url, 'https://example.org');
	assert.equal(sharedContent({ ...share, subject: 'Result', texts: ['Result\nhttps://example.org'] }).kind, 'url');
	assert.equal(sharedContent({ ...share, texts: ['javascript:alert(1)'] }).kind, 'note');
	assert.equal(sharedContent({ ...share, texts: ['Subject: A shared email\r\n\r\n' + body] }).body, body);
	assert.equal(sharedContent({ ...share, subject: 'A shared email', texts: [body] }).subject, 'A shared email');
	assert.equal(sharedContent({ ...share, files: [{ name: 'message.EML', mimeType: 'application/octet-stream' }] }).kind, 'email');
	assert.equal(sharedContent({ ...share, files: [{ name: 'Shared document', mimeType: 'message/rfc822; charset=utf-8' }] }).kind, 'email');
	assert.equal(sharedContent({ ...share, files: [{ name: 'file.pdf', mimeType: 'application/pdf' }] }).kind, 'file');
});

it('reads pending shares without consuming them across foreground and a new app instance', async () => {
	const persisted = new Map([['A', { id: 'A' }], ['B', { id: 'B' }]]);
	let foreground;
	let shareAvailable;
	let refreshed = 0;
	let removed = 0;
	const store = storage();
	const globals = {
		...store,
		Capacitor: { isNativePlatform: () => true, getPlatform: () => 'android' },
		NativeApp: { addListener: async (name, fn) => { assert.equal(name, 'appStateChange'); foreground = fn; return { remove: async () => { removed++; } }; } },
		NativeFileReader: {
			getPendingShares: async () => ({ shares: [...persisted.values()] }),
			acknowledgeShare: async ({ id }) => { persisted.delete(id); },
			addListener: async (name, fn) => { assert.equal(name, 'shareAvailable'); shareAvailable = fn; return { remove: async () => { removed++; } }; },
		},
	};
	const source = read('apps/mobile/src/lib/shareTarget.ts');
	const { exports: first } = await compile(source, globals);
	const stop = await first.listenForShares(() => { refreshed++; }, noop);
	assert.equal(refreshed, 1);
	foreground({ isActive: false });
	assert.equal(refreshed, 1);
	foreground({ isActive: true });
	shareAvailable({});
	assert.equal(refreshed, 3);
	assert.equal((await first.loadPendingShares()).length, 2);
	stop();
	assert.equal(removed, 2);
	const { exports: second } = await compile(source, globals);
	assert.equal((await second.loadPendingShares())[0].id, 'A');
	await second.acknowledgeShare('A');
	assert.equal((await second.loadPendingShares())[0].id, 'B');
});

it('submits email bytes without re-encoding and rejects an incomplete or oversized copy', async () => {
	const bytes = new Blob([new Uint8Array([0x00, 0x01, 0xff])]);
	const requests = [];
	let size = bytes.size;
	let available = bytes;
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), {
		uriSize: async () => size,
		uriChunk: async (uri, offset, length) => { assert.equal(offset, 0); assert.equal(length, size); return available; },
		fetch: async (url, init) => { requests.push({ url, ...init }); return new Response('{"record":{"id":"1"}}', { status: 201 }); },
	});
	const api = new StreamientApi(serverA, { access_token: 'A' }, noop);
	assert.equal((await api.importEmailFile('project & ID', 'file:///message')).record.id, '1');
	assert.equal(requests[0].url, 'https://a.example/api/v1/mobile/emails?project_id=project%20%26%20ID');
	assert.equal(requests[0].headers.get('content-type'), 'message/rfc822');
	assert.strictEqual(requests[0].body, bytes);
	available = new Blob();
	await assert.rejects(api.importEmailFile('P', 'file:///message'), /ended before/);
	size = 20_000_001;
	await assert.rejects(api.importEmailFile('P', 'file:///message'), /up to 20 MB/);
	assert.equal(requests.length, 1);
	await api.importEmailText('P', 'subject', 'body', 'share');
	assert.deepEqual(JSON.parse(requests[1].body), { project_id: 'P', subject: 'subject', body: 'body', share_id: 'share' });
});

it('leaves queued shares unopened until sign-in and does not replace a manual draft', async () => {
	const opened = [];
	const acknowledged = [];
	const queued = [{ id: 'already-uploading', files: [{ uri: 'same-copy' }] }, { id: 'next', files: [] }, { id: 'later', files: [] }];
	const start = app.indexOf('const shareSheetBlocked');
	const end = app.indexOf('function openSharedContent', start);
	const effect = `export function runShareEffect() { ${app.slice(start, end)} }`;
	const { exports: { runShareEffect }, context } = await compile(effect, {
		useEffect: (fn) => fn(),
		activeProjectId: '',
		addDrawer: false, projectDrawer: false, detail: null, detailLoading: false, uploadTray: false, historyDrawer: false,
		uploadsRestored: false,
		shareRevision: 0,
		uploads: [{ source: { uri: 'same-copy' } }],
		loadPendingShares: async () => queued,
		acknowledgeShare: async (id) => { acknowledged.push(id); },
		openSharedContent: (share) => { opened.push(share.id); },
	});
	runShareEffect();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(opened, []);
	context.activeProjectId = 'project';
	context.uploadsRestored = true;
	context.addDrawer = true;
	runShareEffect();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(opened, []);
	context.addDrawer = false;
	context.historyDrawer = true;
	runShareEffect();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(opened, []);
	context.historyDrawer = false;
	runShareEffect();
	await new Promise((resolve) => setImmediate(resolve));
	assert.deepEqual(acknowledged, ['already-uploading']);
	assert.deepEqual(opened, ['next']);
});

it('bypasses Capacitor patched fetch for both binary transfers while retaining auth, offsets and aborts', async () => {
	const sent = [];
	const regular = [];
	const bytes = new Blob([new Uint8Array([0x00, 0xff, 0xfe, 0x80])]);
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'), {
		uriSize: async () => bytes.size,
		uriChunk: async () => bytes,
		fetch: async (url, init) => { regular.push({ url, ...init }); return new Response('{"record":{"type":"emails"}}', { status: 201 }); },
		CapacitorWebFetch: async (url, init) => {
			const sentBytes = Array.from(new Uint8Array(await init.body.arrayBuffer()));
			sent.push({ url, sentBytes, ...init });
			return init.method === 'PATCH'
				? new Response(null, { status: 204, headers: { 'Upload-Offset': '4' } })
				: new Response('{"record":{"type":"emails"}}', { status: 201 });
		},
	});
	const signal = new AbortController().signal;
	const api = new StreamientApi(serverA, { access_token: 'A' }, noop);
	await api.importEmailText('P', 'subject', 'plain text');
	await api.importEmailFile('P', 'file:///email');
	assert.equal(await api.uploadChunk('ID', 0, 4, 'checksum', bytes, signal), 4);
	assert.equal(regular.length, 1);
	assert.deepEqual(sent.map(({ sentBytes }) => sentBytes), [[0x00, 0xff, 0xfe, 0x80], [0x00, 0xff, 0xfe, 0x80]]);
	assert.equal(sent[0].headers.get('authorization'), 'Bearer A');
	assert.equal(sent[1].headers.get('content-type'), 'application/offset+octet-stream');
	assert.equal(sent[1].headers.get('upload-checksum'), 'sha256 checksum');
	assert.strictEqual(sent[1].signal, signal);
});

it('retries processing a fully uploaded failed import and monitors until completion', async () => {
	const failed = { id: 'u', state: 'failed', upload_offset: 10, upload_length: 10 };
	const processing = { ...failed, state: 'processing' };
	const complete = { ...failed, state: 'complete' };
	const item = { localId: 'local', session: failed, source: null };
	let rows = [item], unblockCompletion, statusReads = 0, completions = 0, polls = 0, cleaned = 0;
	const { exports: f } = await compile(block('async function runUpload(', '\n\tuseEffect(() => {\n\t\tif (!api || !online)') + '\nexport { runUpload };', {
		online: true, AbortController, sessionEpoch: { current: 0 }, uploadControllers: { current: new Map() }, uploadNamespaceRef: { current: 'ns' },
		api: {
			uploadStatus: async (id) => { assert.equal(id, 'u'); statusReads++; return failed; },
			completeUpload: (id) => { assert.equal(id, 'u'); completions++; return new Promise((resolve) => { unblockCompletion = resolve; }); },
		},
		setUploads: (fn) => { rows = fn(rows); },
		updateUpload: (id, session) => { rows = rows.map((row) => row.localId === id ? { ...row, session } : row); },
		waitForProcessing: async (api, session, onUpdate) => { polls++; assert.equal(session, processing); assert.equal(rows[0].session, processing); if (polls === 1) throw new TypeError('network'); onUpdate(complete); return complete; },
		forgetUpload: async () => { cleaned++; }, refreshCounts: noop,
	});
	const pending = f.runUpload(item);
	await f.runUpload(item);
	assert.equal(completions, 1);
	assert.equal(statusReads, 1);
	unblockCompletion({ upload: processing });
	await pending;
	assert.equal(rows[0].paused, true);
	assert.equal(rows[0].session.state, 'processing');
	assert.match(app, /\["uploading", "processing"\]\.includes\(item.session.state\) && item.paused/);
	await f.runUpload(rows[0]);
	assert.equal(completions, 1);
	assert.equal(polls, 2);
	assert.equal(cleaned, 1);
	assert.equal(rows.length, 0);
});

it('successful note, email and URL saves stay successful when project counts fail', async () => {
	const saved = [], dialogs = [], errors = [];
	let closed = 0;
	const { exports: f } = await compile(block('const refreshCounts = useCallback', '\n\tconst applyChanges') + block('async function saveNote()', '\n\tconst updateUpload') + '\nexport { saveNote, saveEmail, saveUrl };', {
		api: {
			createNote: async () => ({ record: record('note') }),
			importEmailText: async () => ({ record: { ...record('email'), key: 'emails:email' } }),
			createUrl: async () => ({ record: { ...record('url'), key: 'urls:url' }, duplicate: true }),
			projectCounts: async () => { throw new Error('offline'); },
		},
		noteDraft: { title: 'Note', tags: '', projectId: 'P' }, emailDraft: { projectId: 'P' }, urlDraft: { projectId: 'P' },
		sessionEpoch: { current: 0 }, displayedShare: { current: null }, online: true, saving: false, setSaving: noop,
		server: serverA, bootstrap: null, draftKey: noop, clearDraft: noop, setDetail: noop,
		applyFeedRecord: (key) => saved.push(key), closeAdd: async () => { closed++; }, setError: (message) => errors.push(message),
		Swal: { fire: (dialog) => dialogs.push(dialog) },
	});
	await f.saveNote();
	await f.saveEmail();
	await f.saveUrl();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(closed, 3);
	assert.deepEqual(saved, ['notes:note', 'emails:email', 'urls:url']);
	assert.deepEqual(dialogs.map((dialog) => dialog.title), ['Already saved']);
	assert.equal(errors.length, 3);
	assert.ok(errors.every((message) => message.includes('Could not refresh project counts')));
});

it('reconciles versionless deletes, rejects old versions and preserves restored records during concurrent reads', async () => {
	const original = record('n');
	const restored = { ...record('n', 'P', '2026-10-24T00:00:00Z'), title: 'restored' };
	const handler = { current: null };
	const reads = [], errors = [];
	let rows = [original];
	const { exports: f } = await compile(feedUpdater + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId') + '\nexport { applyFeedRecord };', {
		api: { record: () => new Promise((resolve, reject) => reads.push({ resolve, reject })) },
		sessionEpoch: { current: 0 }, realtimeEventHandler: handler, refreshCounts: noop,
		setRecords: (fn) => { rows = fn(rows); }, setError: (message) => errors.push(message),
	});
	f.applyFeedRecord(original.key, original);
	handler.current('note:updated', { id: original.id, updatedAt: restored.updated_at });
	await new Promise((resolve) => setImmediate(resolve));
	handler.current('note:deleted', { id: original.id, updatedAt: '2026-10-23T01:00:00Z' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads.length, 1);
	reads[0].resolve({ record: restored });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows[0], restored);

	handler.current('note:deleted', { id: original.id, updatedAt: '2026-10-23T01:00:00Z' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(reads.length, 1);
	handler.current('note:deleted', { id: original.id });
	await new Promise((resolve) => setImmediate(resolve));
	reads[1].resolve({ record: restored });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows[0], restored);

	handler.current('note:deleted', { id: original.id });
	await new Promise((resolve) => setImmediate(resolve));
	reads[2].reject(new ApiError('Server error', 503));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows[0], restored);
	assert.match(errors[0], /Server error/);

	handler.current('note:deleted', { id: original.id });
	await new Promise((resolve) => setImmediate(resolve));
	const saved = record('n', 'P', '2026-10-25T00:00:00Z');
	f.applyFeedRecord(saved.key, saved);
	reads[3].reject(new ApiError('Record not found', 404));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows[0], saved);

	handler.current('note:deleted', { id: original.id });
	await new Promise((resolve) => setImmediate(resolve));
	reads[4].reject(new ApiError('Record not found', 404));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows.length, 0);
});

it('seeds the note editor with literal multiline text when rich HTML is absent', async () => {
	const { exports: f, context } = await compile(block('function plainTextToEditorHtml', '\nfunction upsertRecord') + block('async function editDetail()', '\n\tuseEffect') + '\nexport { editDetail };', {
		detail: { ...record('n'), content: '   ', text_content: 'a & <b>literal</b>\r\nnext\nlast', metadata: { editable: true } },
		draftKey: noop, loadDraft: () => null, server: serverA, bootstrap: null, setDetail: noop, setAddMode: noop, setAddDrawer: noop,
	});
	let draft;
	context.setNoteDraft = (value) => { draft = value; };
	await f.editDetail();
	assert.equal(draft.content, '   ');
	assert.equal(context.plainTextToEditorHtml(draft.text), '<p>a &amp; &lt;b&gt;literal&lt;/b&gt;<br>next<br>last</p>');
	assert.match(app, /value=\{draft.content\?\.trim\(\) \? draft.content : plainTextToEditorHtml\(draft.text\)\}/);
	assert.equal(draft.text, context.detail.text_content);
	context.detail.content = '<p><strong>Rich formatting</strong></p>';
	await f.editDetail();
	assert.equal(draft.content, context.detail.content);
});

it('round-trips formatted tags and locks the note draft until the save finishes', async () => {
	const tags = ['ordinary', 'design, mobile', 'quotes "and \\slashes"', 'tag'.repeat(100)];
	const title = 'Long title '.repeat(40).trim();
	const text = 'Literal <body>\nsecond line';
	let sent = [], draft, wait, closed = 0, persisted = 0;
	const noteSaving = { current: false };
	const { exports: f, context } = await compile(noteHelpers + block('async function editDetail()', '\n\tuseEffect') + block('function updateNoteDraft(', '\n\tasync function saveEmail()') + '\nexport { editDetail, saveNote, updateNoteDraft };', {
		noteSaving, saving: false, online: true, displayedShare: { current: null },
		detail: { ...record('n'), title, content: '', text_content: text, metadata: { editable: true, tags } },
		draftKey: noop, loadDraft: () => null, saveDraft: () => { persisted++; }, clearDraft: noop,
		setNoteDraft: (value) => { draft = value; }, setAddMode: noop, setAddDrawer: noop, setDetail: noop,
		setSaving: noop, applyFeedRecord: noop, refreshCounts: noop, closeAdd: () => { closed++; },
		server: serverA, bootstrap: null,
		api: { updateNote: async (id, payload) => { sent.push({ id, payload }); return new Promise((resolve) => { wait = resolve; }); } },
		Swal: { fire: (dialog) => assert.fail(dialog.text) },
	});
	await f.editDetail();
	context.noteDraft = draft;
	const saving = f.saveNote();
	assert.equal(noteSaving.current, true);
	f.updateNoteDraft({ ...draft, title: 'late change' });
	await f.saveNote();
	assert.equal(draft.title, title);
	assert.equal(persisted, 0);
	assert.equal(sent.length, 1);
	assert.equal(sent[0].payload.title, title);
	assert.equal(sent[0].payload.content, '');
	assert.equal(sent[0].payload.text_content, text);
	assert.deepEqual([...sent[0].payload.tags], tags);
	wait({ record: record('n') });
	await saving;
	assert.equal(noteSaving.current, false);
	assert.equal(closed, 1);
	assert.match(app, /<fieldset className="note-fields" disabled=\{saving\}>/);
	assert.match(app, /<RichTextEditor disabled=\{saving\}/);
});

it('requires a complete done event before resolving a chat stream', async () => {
	const { exports: { StreamientApi } } = await compile(read('apps/mobile/src/lib/api.ts'));
	const api = new StreamientApi(serverA, { access_token: 'test' }, noop);
	const seen = [];
	function respond(chunks) {
		const stream = new ReadableStream({
			start(controller) {
				const encoder = new TextEncoder();
				for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
				controller.close();
			},
		});
		api.authorizedFetch = async () => new Response(stream);
		return api.chat('query', {}, (token) => seen.push(token));
	}
	await assert.rejects(respond(['event: token\ndata: {"text":"partial"}\n\n']), /ended before it was complete/);
	await assert.rejects(respond(['event: done\ndata: {"conversation_id":"missing delimiter"}']), /ended before it was complete/);
	await assert.rejects(respond(['event: error\ndata: {"error":"Provider failed"}\n\n']), /Provider failed/);
	const chat = await respond(['event: token\r\ndata: {"text":"answer"}\r\n\r', '\nevent: done\ndata: {"conversation_id":"thread"}\n\n']);
	assert.equal(chat.conversation_id, 'thread');
	assert.deepEqual(seen, ['partial', 'answer']);
});

it('preserves the chat list and thread on history failures, then prepends older pages once', async () => {
	const state = { conversations: [], historyDrawer: false, historyError: '', historySelectionError: '', conversationId: 'current', chatMessages: [{ id: 'live', message: 'Current thread' }], olderPage: null };
	const setters = {};
	for (const name of Object.keys(state)) setters['set' + name[0].toUpperCase() + name.slice(1)] = (next) => { state[name] = typeof next === 'function' ? next(state[name]) : next; };
	let listFailure = false, newestFailure = true, olderFailure = true, finish;
	const pages = [];
	const { exports: f, context } = await compile(block('async function openHistory()', '\n\tuseLayoutEffect') + '\nexport { openHistory, closeHistory, selectConversation, loadOlderMessages };', {
		...setters, conversationId: state.conversationId, olderPage: null,
		api: {
			conversations: async () => {
				if (listFailure) throw new Error('Unavailable');
				return { conversations: [{ conversation_id: 'older' }] };
			},
			conversationMessages: async (id, page = 1) => {
				pages.push([id, page]);
				if (id === 'closed') return new Promise((resolve) => { finish = resolve; });
				if (page === 1 && newestFailure) throw new Error('Unavailable');
				if (page === 1) return { messages: [{ id: 'latest' }], has_more: true };
				if (olderFailure) throw new Error('Unavailable');
				return { messages: [{ id: 'oldest' }, { id: 'latest' }], has_more: false };
			},
		},
	});
	await f.openHistory();
	listFailure = true;
	await f.openHistory();
	assert.equal(state.conversations[0].conversation_id, 'older');
	assert.match(state.historyError, /Could not load chat history/);
	await f.selectConversation(state.conversations[0]);
	assert.equal(state.historyDrawer, true);
	assert.equal(state.conversationId, 'current');
	assert.match(state.historySelectionError, /Could not open conversation/);
	assert.equal(state.chatMessages[0].id, 'live');

	const closed = f.selectConversation({ conversation_id: 'closed' });
	f.closeHistory();
	finish({ messages: [{ id: 'unwanted' }] });
	await closed;
	assert.equal(state.conversationId, 'current');
	assert.equal(state.chatMessages[0].id, 'live');
	newestFailure = false;
	await f.selectConversation(state.conversations[0]);
	assert.equal(state.conversationId, 'older');
	assert.equal(state.chatMessages[0].id, 'latest');
	context.conversationId = state.conversationId;
	context.olderPage = state.olderPage;
	assert.equal(context.olderPage, 2);
	await f.loadOlderMessages();
	assert.equal(state.olderPage, 2);
	assert.equal(state.chatMessages[0].id, 'latest');
	olderFailure = false;
	await f.loadOlderMessages();
	assert.equal(state.olderPage, null);
	assert.deepEqual(Array.from(state.chatMessages, ({ id }) => id), ['oldest', 'latest']);
	assert.deepEqual(pages, [['older', 1], ['closed', 1], ['older', 1], ['older', 2], ['older', 2]]);
});

it('reconnect applies versioned tombstones without rereads and preserves a newer edit', async () => {
	const old = '2026-10-23T00:00:00Z';
	const deletedAt = '2026-10-24T00:00:00Z';
	const newer = record('restored', 'P', '2026-10-25T00:00:00Z');
	const deleted = Array.from({ length: 99 }, (_, id) => record(String(id)));
	const original = record('restored', 'P', old);
	const rows = [original, ...deleted];
	let currentRows = rows;
	let release;
	const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges, applyFeedRecord };', {
		api: { record: () => assert.fail('versioned deletions must not fetch individual records'), changes: () => new Promise((resolve) => { release = resolve; }) },
		changeCursor: { current: 'start' }, activeProjectId: 'P', filter: 'all', sessionEpoch: { current: 0 },
		setRecords: (update) => { currentRows = update(currentRows); },
	});
	const pending = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	f.applyFeedRecord(newer.key, newer);
	release({ changes: rows.map(({ key }) => ({ action: 'delete', key, updated_at: deletedAt })), next_cursor: 'next', has_more: false });
	await pending;
	assert.deepEqual(Array.from(currentRows), [newer]);
	f.applyFeedRecord(deleted[0].key, deleted[0]);
	assert.deepEqual(Array.from(currentRows), [newer]);
});

it('a newer restore in the catch-up response wins over an intervening older socket delete', async () => {
	const restored = record('restored', 'P', '2026-10-25T00:00:00Z');
	const unknown = record('unknown', 'P', restored.updated_at);
	let currentRows = [];
	let release;
	const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges, applyFeedRecord };', {
		api: { changes: () => new Promise((resolve) => { release = resolve; }) },
		changeCursor: { current: 'start' }, activeProjectId: 'P', filter: 'all', sessionEpoch: { current: 0 },
		setRecords: (update) => { currentRows = update(currentRows); },
	});
	const pending = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	f.applyFeedRecord(restored.key, null, Date.parse('2026-10-24T00:00:00Z'));
	f.applyFeedRecord(unknown.key, null);
	release({ changes: [restored, unknown].map((item) => ({ action: 'upsert', key: item.key, record: item })), next_cursor: 'next', has_more: false });
	await pending;
	assert.deepEqual(Array.from(currentRows), [restored]);
});

it('checks legacy tombstones in sequence and preserves edits that land during a reread', async () => {
	let release;
	let calls = 0;
	const original = record('restored');
	const other = record('deleted');
	const newer = record('restored', 'P', '2026-10-25T00:00:00Z');
	let rows = [original, other];
	const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges, applyFeedRecord };', {
		api: {
			record: async () => {
				if (++calls === 1) await new Promise((resolve) => { release = resolve; });
				return missingRecord();
			},
			changes: async () => ({ changes: rows.map(({ key }) => ({ action: 'delete', key })), next_cursor: 'next', has_more: false }),
		},
		changeCursor: { current: 'start' }, activeProjectId: 'P', filter: 'all', sessionEpoch: { current: 0 },
		setRecords: (update) => { rows = update(rows); },
	});
	const pending = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(calls, 1);
	f.applyFeedRecord(newer.key, newer);
	release();
	await pending;
	assert.equal(calls, 2);
	assert.deepEqual(Array.from(rows), [newer]);
});

it('bounds socket rereads for legacy deletes across different records', async () => {
	let rows = [record('first'), record('second')];
	const handler = { current: null };
	const pending = [];
	await compile(feedUpdater + block('realtimeEventHandler.current =', '\n\tconst realtimeHostId'), {
		api: { record: () => new Promise((_resolve, reject) => { pending.push(reject); }) },
		sessionEpoch: { current: 0 }, realtimeEventHandler: handler, refreshCounts: noop,
		setRecords: (update) => { rows = update(rows); },
	});
	handler.current('note:deleted', { id: 'first' });
	handler.current('note:deleted', { id: 'second' });
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(pending.length, 1);
	pending[0](new ApiError('Record not found', 404));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(pending.length, 2);
	pending[1](new ApiError('Record not found', 404));
	await new Promise((resolve) => setImmediate(resolve));
	assert.equal(rows.length, 0);
});

it('reconnect resolves a versionless delete against the record and ignores an older overlapping page', async () => {
	const original = record('n');
	const restored = record('n', 'P', '2026-10-24T00:00:00Z');
	let rows = [original];
	const changeCursor = { current: 'start' };
	const pendingPages = [];
	const { exports: f } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges };', {
		api: {
			record: async () => ({ record: restored }),
			changes: () => new Promise((resolve) => pendingPages.push(resolve)),
		},
		changeCursor, activeProjectId: 'P', filter: 'all', sessionEpoch: { current: 0 },
		setRecords: (fn) => { rows = fn(rows); },
	});
	const originalRequest = f.applyChanges();
	const overlappingRequest = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	pendingPages[1]({ changes: [{ key: original.key, action: 'delete' }], has_more: false, next_cursor: 'new' });
	await overlappingRequest;
	pendingPages[0]({ changes: [{ key: original.key, action: 'upsert', record: original }], has_more: false, next_cursor: 'old' });
	await originalRequest;
	assert.equal(rows[0], restored);
	assert.equal(changeCursor.current, 'new');
});

it('resolves overlapping page and live records by version in either order', async () => {
	for (const [pageTime, eventTime] of [[3, 2], [2, 3]]) {
		let rows = [], release;
		const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + '\nexport { loadFeed, applyFeedRecord };', {
			api: { records: () => new Promise((resolve) => { release = resolve; }) }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 },
			setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop,
		});
		const pending = f.loadFeed('page2');
		const live = record('one', 'P', new Date(eventTime).toISOString());
		f.applyFeedRecord(live.key, live);
		release({ value: { records: [record('one', 'P', new Date(pageTime).toISOString())], next_cursor: null }, offline: false });
		await pending;
		assert.equal(rows.length, 1);
		assert.equal(Date.parse(rows[0].updated_at), 3);
	}
});

it('reconnect checks all loaded pages, removes purged and converted rows, and preserves an intervening live edit', async () => {
	const loaded = Array.from({ length: 104 }, (_, i) => record(String(999 - i)));
	const converted = { ...record('vault'), key: 'memories:vault', type: 'memories' };
	const edited = record(loaded[1].id, 'P', '2026-10-26T00:00:00Z');
	const requested = [], cached = [];
	let rows = [], release;
	const { exports: f } = await compile(feedUpdater + block('const loadFeed = useCallback', '\n\tuseEffect(() => { if (view === "projects")') + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { loadFeed, applyChanges, applyFeedRecord };', {
		api: {
			records: async ({ cursor }) => ({ value: { records: cursor ? loaded.slice(75) : loaded.slice(0, 75), next_cursor: cursor ? null : 'second' }, offline: true }),
			changes: async () => ({ changes: [{ key: converted.key, action: 'upsert', record: converted }], supports_reconcile: true, next_cursor: 'next', has_more: false }),
			reconcile: async (projectId, keys) => {
				assert.equal(projectId, 'P');
				requested.push(keys);
				if (requested.length === 1) await new Promise((resolve) => { release = resolve; });
				return { missing: keys.filter((key) => [loaded[0].key, edited.key, loaded[101].key].includes(key)) };
			},
			updateCachedRecords: (changes, projectId) => { if (projectId === 'P') cached.push(...changes.keys()); },
		},
		changeCursor: { current: 'start' }, activeProjectId: 'P', filter: 'all', feedSeq: { current: 0 }, sessionEpoch: { current: 0 },
		setRecords: (fn) => { rows = fn(rows); }, setLoadingMore: noop, setFeedLoading: noop, setNextCursor: noop, setOffline: noop,
	});
	await f.loadFeed();
	await f.loadFeed('second');
	const pending = f.applyChanges();
	await new Promise((resolve) => setImmediate(resolve));
	f.applyFeedRecord(edited.key, edited);
	release();
	await pending;
	assert.deepEqual(requested.map((keys) => keys.length), [100, 5]);
	assert.deepEqual(cached, [loaded[0].key, loaded[101].key]);
	assert.equal(rows.length, 103);
	assert.ok(rows.includes(converted));
	assert.equal(rows[0], edited);
	assert.ok(rows.includes(loaded[103]));
	f.applyFeedRecord(loaded[0].key, loaded[0]);
	assert.ok(!rows.some((row) => cached.includes(row.key)));
});

it('merges changes once per page, bounds unrelated history and immediately folds moves and deletes into the offline cache', async () => {
	const localStorage = { getItem: (key) => localStorage[key], setItem: (key, value) => { localStorage[key] = value; }, removeItem: (key) => { delete localStorage[key]; } };
	const { exports: cache } = await compile(read('apps/mobile/src/lib/cache.ts'), { localStorage });
	const old = { records: [record('0'), record('1'), record('2')], next_cursor: 'page2' };
	for (const name of ['A', 'B']) await cache.setCachedJson(name, 'records:P:all:first', old);
	const active = record('active');
	let updates = 0, rows = [], page = 0;
	const { exports: f, context } = await compile(feedUpdater + block('const applyChanges = useCallback', '\n\trealtimeEventHandler.current =') + '\nexport { applyChanges, applyFeedRecord };', {
		api: {
			changes: async () => {
				if (page === 1) {
					const afterFirst = await cache.getCachedJson('A', 'records:P:all:first');
					assert.deepEqual(Array.from(afterFirst.records, (row) => row.id), ['2']);
				}
				const changes = Array.from({ length: 100 }, (_, n) => {
					const id = String(page * 100 + n);
					const item = record(id, 'Q');
					return id === '0' ? { key: item.key, action: 'delete', updated_at: item.updated_at } : { key: item.key, action: 'upsert', record: item };
				});
				if (page === 0) changes[2] = { key: active.key, action: 'upsert', record: active };
				return { changes, next_cursor: String(++page), has_more: page < 20 };
			},
			updateCachedRecords: (changes) => cache.updateCachedRecords('A', changes),
		},
		changeCursor: { current: 'start' }, activeProjectId: 'P', filter: 'all', sessionEpoch: { current: 0 },
		setRecords: (update) => { updates++; rows = update(rows); },
	});
	await f.applyChanges();
	assert.equal(updates, 20);
	assert.deepEqual(Array.from(rows), [active]);
	assert.ok(context.feedEvents.current.size <= 513);
	assert.ok(context.feedVersions.current.size <= 513);
	f.applyFeedRecord(active.key, null, Date.parse('2026-10-22T00:00:00Z'));
	assert.deepEqual(Array.from(rows), [active]);
	const revised = await cache.getCachedJson('A', 'records:P:all:first');
	assert.equal(revised.next_cursor, 'page2');
	assert.deepEqual(Array.from(revised.records, (item) => item.id), ['2']);
	assert.equal((await cache.getCachedJson('B', 'records:P:all:first')).records.length, 3);
});

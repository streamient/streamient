import { App } from "@capacitor/app";
import { Browser } from "@capacitor/browser";
import { Capacitor, type PluginListenerHandle } from "@capacitor/core";
import { MOBILE_CLIENT_ID, MOBILE_SCOPES, NATIVE_REDIRECT_URI, oauthRedirectUri } from "./config";
import { NativeFileReader } from "./nativeFile";
import { getStoredJson, removeStoredValue, setStoredJson } from "./secureStorage";
import type { ServerOption, TokenSet } from "../types";

const TOKEN_KEY = "tokens";
const VERIFIER_KEY = "pkce_verifier";
const STATE_KEY = "oauth_state";
const SERVER_KEY = "server";
const LAST_SERVER_KEY = "last_server";
const PENDING_SERVER_KEY = "oauth_pending_server";
const STARTED_KEY = "oauth_started_at";
const NATIVE_SIGN_IN_TIMEOUT = 15 * 60 * 1000;

function base64Url(bytes: ArrayBuffer) {
	return btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function randomString(length: number) {
	const bytes = crypto.getRandomValues(new Uint8Array(length));
	return base64Url(bytes.buffer).slice(0, length);
}

async function sha256(value: string) {
	return base64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export async function loadSelectedServer() {
	return getStoredJson<ServerOption>(SERVER_KEY);
}

export async function loadLastServer() {
	return getStoredJson<ServerOption>(LAST_SERVER_KEY);
}

export async function saveSelectedServer(server: ServerOption) {
	await setStoredJson(SERVER_KEY, server);
}

export async function loadPendingServer() {
	return getStoredJson<ServerOption>(PENDING_SERVER_KEY);
}

export async function savePendingServer(server: ServerOption) {
	await setStoredJson(PENDING_SERVER_KEY, server);
}

export async function clearPendingServer() {
	await removeStoredValue(PENDING_SERVER_KEY);
}

export async function loadTokens() {
	return getStoredJson<TokenSet>(TOKEN_KEY);
}

// Serialize credential-store writes so a refresh that resolves before sign-out
// cannot re-persist the old tokens after clearAuth has already run.
let authWriteChain: Promise<unknown> = Promise.resolve();

function serializeAuthWrite<T>(operation: () => Promise<T>): Promise<T> {
	const result = authWriteChain.then(operation, operation);
	authWriteChain = result.then(() => undefined, () => undefined);
	return result;
}

export async function saveTokens(tokens: TokenSet) {
	await serializeAuthWrite(() => setStoredJson(TOKEN_KEY, { ...tokens, obtained_at: Date.now() }));
}

export async function clearAuth() {
	// Keep the saved server so sign-out preserves the choice even for older installs.
	await serializeAuthWrite(() => Promise.all([removeStoredValue(TOKEN_KEY), clearPendingOAuth()]));
}

function clearPendingOAuth() {
	return Promise.all([removeStoredValue(VERIFIER_KEY), removeStoredValue(STATE_KEY), removeStoredValue(STARTED_KEY), clearPendingServer()]);
}

export async function beginOAuth(server: ServerOption, onCancelAvailable: (cancel: (() => void) | null) => void) {
	const native = Capacitor.isNativePlatform();
	const verifier = randomString(86);
	const state = randomString(40);
	const params = new URLSearchParams({ client_id: MOBILE_CLIENT_ID, code_challenge: await sha256(verifier), code_challenge_method: "S256", redirect_uri: oauthRedirectUri(), resource: server.resourceUrl, response_type: "code", scope: MOBILE_SCOPES, state });
	const url = `${server.baseUrl}/oauth/authorize?${params}`;
	let tokens: TokenSet | null = null;
	try {
		await Promise.all([setStoredJson(VERIFIER_KEY, verifier), setStoredJson(STATE_KEY, state), savePendingServer(server), setStoredJson(LAST_SERVER_KEY, server)]);
		if (!native) {
			window.location.assign(url);
			return;
		}
		const startedAt = Date.now();
		await setStoredJson(STARTED_KEY, startedAt);
		const callback = await openNativeSignIn(url, state, startedAt + NATIVE_SIGN_IN_TIMEOUT, onCancelAvailable);
		if (callback) {
			const parsed = parseOAuthCallback(callback);
			tokens = await exchangeCode(server, parsed.code, parsed.state);
		}
		return tokens;
	} finally {
		if (native && !tokens) await clearPendingOAuth();
	}
}

function nativeCallbackState(url: string) {
	if (!url.startsWith(`${NATIVE_REDIRECT_URI}?`)) return null;
	const parsed = new URL(url);
	return !parsed.hash && parsed.searchParams.getAll("state").length === 1 ? parsed.searchParams.get("state") : null;
}

async function openNativeSignIn(url: string, state: string, expiresAt: number, onCancelAvailable: (cancel: (() => void) | null) => void) {
	const ios = Capacitor.getPlatform() === "ios";
	const manualCancel = !ios && (await NativeFileReader.androidVersion()).sdk < 34;
	let finish!: (callback?: string) => void;
	const done = new Promise<string | undefined>((resolve) => { finish = resolve; });
	const matchesState = (url: string) => Date.now() < expiresAt && nativeCallbackState(url) === state;
	const callbackListener = await App.addListener("appUrlOpen", ({ url }) => {
		if (matchesState(url)) finish(url);
	});
	let browserListener: PluginListenerHandle | null = null;
	let browserFinishedTimer: ReturnType<typeof setTimeout> | undefined;
	let callback: string | undefined;
	const timeout = setTimeout(finish, Math.max(0, expiresAt - Date.now()));
	try {
		if (!ios && !manualCancel) browserListener = await Browser.addListener("browserFinished", () => {
			// Give the corresponding appUrlOpen event a chance to claim the attempt first.
			browserFinishedTimer = setTimeout(finish, 0);
		});
		const opening = ios
			? NativeFileReader.authenticate({ url, scheme: NATIVE_REDIRECT_URI.split(":")[0] }).then(({ url }) => { finish(url && matchesState(url) ? url : undefined); })
			: Browser.open({ url, presentationStyle: "fullscreen" });
		if (manualCancel) onCancelAvailable(() => finish());
		callback = await Promise.race([done, opening.then(() => done)]);
		return callback;
	} finally {
		clearTimeout(timeout);
		clearTimeout(browserFinishedTimer);
		onCancelAvailable(null);
		await Promise.allSettled([callbackListener.remove(), browserListener?.remove()]);
		if (ios) await NativeFileReader.cancelAuthentication().catch(() => undefined);
		else if (callback && browserFinishedTimer === undefined) await Browser.close().catch(() => undefined);
	}
}

export async function resumeNativeOAuth() {
	if (!Capacitor.isNativePlatform()) return null;
	const launch = await App.getLaunchUrl();
	if (!launch?.url) return null;
	const state = nativeCallbackState(launch.url);
	if (!state) return null;
	const [server, expectedState, startedAt] = await Promise.all([loadPendingServer(), getStoredJson<string>(STATE_KEY), getStoredJson<number>(STARTED_KEY)]);
	if (!server || state !== expectedState) return null;
	if (!startedAt || Date.now() - startedAt >= NATIVE_SIGN_IN_TIMEOUT) {
		await clearPendingOAuth();
		return null;
	}
	try {
		const parsed = parseOAuthCallback(launch.url);
		return { server, tokens: await exchangeCode(server, parsed.code, parsed.state) };
	} catch (error) {
		await clearPendingOAuth();
		throw error;
	}
}

export function parseOAuthCallback(url: string) {
	const parsed = new URL(url);
	const error = parsed.searchParams.get("error");
	if (error) throw new Error(parsed.searchParams.get("error_description") || error);
	const code = parsed.searchParams.get("code");
	const state = parsed.searchParams.get("state");
	if (!code || !state) throw new Error("OAuth callback missing code or state");
	return { code, state };
}

async function tokenRequest(server: ServerOption, body: URLSearchParams): Promise<TokenSet> {
	const response = await fetch(`${server.baseUrl}/oauth/token`, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body });
	const result = await response.json().catch(() => ({})) as TokenSet & { error?: string; error_description?: string };
	if (!response.ok) throw Object.assign(new Error(result.error_description || result.error || "OAuth token exchange failed"), { status: response.status, code: result.error });
	return { ...result, obtained_at: Date.now() };
}

export async function exchangeCode(server: ServerOption, code: string, state: string) {
	const [expectedState, verifier] = await Promise.all([getStoredJson<string>(STATE_KEY), getStoredJson<string>(VERIFIER_KEY)]);
	if (!expectedState || expectedState !== state) throw new Error("OAuth state mismatch");
	if (!verifier) throw new Error("Missing PKCE verifier");
	const tokens = await tokenRequest(server, new URLSearchParams({ client_id: MOBILE_CLIENT_ID, code, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: oauthRedirectUri(), resource: server.resourceUrl }));
	await Promise.all([saveTokens(tokens), saveSelectedServer(server), clearPendingOAuth()]);
	return tokens;
}

export async function refreshTokens(server: ServerOption, refreshToken: string) {
	return tokenRequest(server, new URLSearchParams({ client_id: MOBILE_CLIENT_ID, grant_type: "refresh_token", refresh_token: refreshToken, resource: server.resourceUrl }));
}

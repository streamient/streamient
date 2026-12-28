import { Browser } from "@capacitor/browser";
import { Network } from "@capacitor/network";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent, type Ref } from "react";
import Swal from "sweetalert2";
import { BottomNav } from "./components/BottomNav";
import { Icon } from "./components/Icon";
import { LoginScreen } from "./components/LoginScreen";
import { RichTextEditor } from "./components/RichTextEditor";
import { Sheet } from "./components/Sheet";
import { ApiError, StreamientApi } from "./lib/api";
import { beginOAuth, clearAuth, exchangeCode, loadLastServer, loadPendingServer, loadSelectedServer, loadTokens, parseOAuthCallback, resumeNativeOAuth, saveTokens } from "./lib/auth";
import { clearDraft, loadDraft, saveDraft } from "./lib/cache";
import { APP_VERSION, HOSTED_SERVER } from "./lib/config";
import { removeSharedFile, syncForwardingProjects } from "./lib/nativeFile";
import { startRealtime } from "./lib/realtime";
import { acknowledgeShare, listenForShares, loadPendingShares, sharedContent } from "./lib/shareTarget";
import { forgetUpload, rememberUpload, restoreUploads, sourceSize, updateRememberedUpload, uploadNamespace, uploadWithResume, waitForProcessing, type UploadSource } from "./lib/uploads";
import type { AppView, BootstrapResponse, ChatConversation, ChatMessage, FeedFilter, Project, RecordDetail, RecordSummary, RecordType, SearchResult, ServerOption, SharePayload, SharedFile, TokenSet, UploadSession } from "./types";

type AddMode = "chooser" | "note" | "url" | "file" | "email" | "forward";
type EmailDraft = { subject: string; body: string; projectId: string; file?: SharedFile };
type UploadUi = { localId: string; session: UploadSession; source: UploadSource | null; name: string; mimeType: string; paused: boolean; manualPause: boolean };
type NoteDraft = { id?: string; expectedUpdatedAt?: string; title: string; content: string; text: string; tags: string; projectId: string };

const FILTERS: { value: FeedFilter; label: string; icon: string }[] = [
	{ value: "all", label: "All", icon: "view_stream" },
	{ value: "notes", label: "Notes", icon: "edit_note" },
	{ value: "memories", label: "Memories", icon: "neurology" },
	{ value: "urls", label: "URLs", icon: "link" },
	{ value: "emails", label: "Emails", icon: "mail" },
];

const TYPE_ICONS: Record<RecordType, string> = { notes: "edit_note", memories: "neurology", urls: "link", emails: "mail" };
const TYPE_LABELS: Record<RecordType, string> = { notes: "Note", memories: "Memory", urls: "URL", emails: "Email" };
const FAMILY_APPS = [
	{ name: "Razuna", description: "Digital Asset Management", href: "https://razuna.com/" },
	{ name: "Managani", description: "product growth platform", href: "https://managani.com/" },
	{ name: "Helpmonks", description: "email management platform", href: "https://helpmonks.com/" },
	{ name: "Mailtwine", description: "AI email triage & AI email assistant", href: "https://mailtwine.com/" },
];

function activeProjectKey(server: ServerOption) {
	return `streamient_active_project:${server.baseUrl}`;
}

function draftKey(server: ServerOption, userId: string, noteId = "new") {
	return `${server.baseUrl}:${userId}:note:${noteId}`;
}

function plainTextToEditorHtml(value = "") {
	return value ? `<p>${value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\r\n?|\n/g, "<br>")}</p>` : "";
}

function formatNoteTags(tags: string[]) {
	return tags.map((tag) => /[,"\r\n]/.test(tag) ? JSON.stringify(tag) : tag).join(", ");
}

function readNoteTags(value: string): string[] {
	return [...value.matchAll(/\s*("(?:[^"\\]|\\.)*"|[^,]*)\s*(?:,|$)/g)].map((match) => {
		const tag = match[1].trim();
		if (!tag.startsWith('"') || !tag.endsWith('"')) return tag;
		try { return JSON.parse(tag) as string; } catch { return tag; }
	}).filter(Boolean);
}

function upsertRecord(keys: Set<string>, key: string, record: RecordSummary | null, activeProjectId: string, filter: FeedFilter) {
	if (!record || record.project_id !== activeProjectId || (filter !== "all" && record.type !== filter)) {
		keys.delete(key);
		return null;
	}
	keys.add(key);
	return record;
}

function mergeFeed(items: RecordSummary[], changes: Map<string, RecordSummary | null>) {
	if (!changes.size) return items;
	const additions = [...changes.values()].filter((item): item is RecordSummary => !!item);
	const retained = items.filter((item) => !changes.has(item.key));
	if (!additions.length) return retained.length === items.length ? items : retained;
	// Existing pages are sorted. Only sort this batch before merging the two runs.
	const compare = (a: RecordSummary, b: RecordSummary) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id);
	additions.sort(compare);
	const merged: RecordSummary[] = [];
	let index = 0;
	for (const item of retained) {
		while (index < additions.length && compare(additions[index], item) < 0) merged.push(additions[index++]);
		merged.push(item);
	}
	return merged.concat(additions.slice(index));
}

async function readFeedRecord(api: StreamientApi, type: string, id: string) {
	try {
		const { record } = await api.record(type, id);
		if (!record.content && !record.text_content) return record;
		const { content, text_content, ...summary } = record;
		return summary;
	} catch (error) {
		if (error instanceof ApiError && error.status === 404) return null;
		throw error;
	}
}

const legacyDeleteReads = new WeakMap<StreamientApi, Promise<void>>();

async function readLegacyDeletedRecord(api: StreamientApi, type: string, id: string, current: () => boolean) {
	const read = (legacyDeleteReads.get(api) || Promise.resolve()).then(() => current() ? readFeedRecord(api, type, id) : null);
	const tail = read.then(() => undefined, () => undefined);
	legacyDeleteReads.set(api, tail);
	try {
		return await read;
	} finally {
		if (legacyDeleteReads.get(api) === tail) legacyDeleteReads.delete(api);
	}
}

function relativeTime(value: string) {
	const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
	if (seconds < 60) return "now";
	if (seconds < 3600) return `${Math.floor(seconds / 60)}m`;
	if (seconds < 86400) return `${Math.floor(seconds / 3600)}h`;
	if (seconds < 604800) return `${Math.floor(seconds / 86400)}d`;
	return new Date(value).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}

function initials(name: string) {
	return name.split(/\s+/).map((part) => part[0]).join("").slice(0, 2).toUpperCase() || "S";
}

function countTotal(project: Project) {
	return Object.values(project.counts).reduce((total, value) => total + Number(value || 0), 0);
}

function markdown(value: string) {
	return { __html: DOMPurify.sanitize(marked.parse(value, { async: false }) as string) };
}

function BrandHomeButton({ onClick }: { onClick: () => void }) {
	return <button aria-label="Show all records" className="brand-home" onClick={onClick} title="Show all records" type="button"><img alt="" src="/favicon.svg" /></button>;
}

function openExternal(event: MouseEvent<HTMLAnchorElement>) {
	event.preventDefault();
	void Browser.open({ url: event.currentTarget.href }).catch((error) => Swal.fire({ icon: "error", title: "Could not open link", text: String(error) }));
}

export function App() {
	const [server, setServer] = useState<ServerOption>(HOSTED_SERVER);
	const [tokens, setTokens] = useState<TokenSet | null>(null);
	const [authReady, setAuthReady] = useState(false);
	const [loginLoading, setLoginLoading] = useState(false);
	const [cancelSignIn, setCancelSignIn] = useState<(() => void) | null>(null);
	const [error, setError] = useState("");
	const [bootstrap, setBootstrap] = useState<BootstrapResponse | null>(null);
	const [bootstrapError, setBootstrapError] = useState("");
	const [bootstrapAttempt, setBootstrapAttempt] = useState(0);
	const [activeProjectId, setActiveProjectId] = useState("");
	const [view, setView] = useState<AppView>("projects");
	const [filter, setFilter] = useState<FeedFilter>("all");
	const [records, setRecords] = useState<RecordSummary[]>([]);
	const [nextCursor, setNextCursor] = useState<string | null>(null);
	const [feedLoading, setFeedLoading] = useState(false);
	const [feedUnavailable, setFeedUnavailable] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [offline, setOffline] = useState(false);
	const [projectDrawer, setProjectDrawer] = useState(false);
	const [addDrawer, setAddDrawer] = useState(false);
	const [shareRevision, setShareRevision] = useState(0);
	const [uploadsRestored, setUploadsRestored] = useState(false);
	const [addMode, setAddMode] = useState<AddMode>("chooser");
	const [noteDraft, setNoteDraft] = useState<NoteDraft>({ title: "", content: "", text: "", tags: "", projectId: "" });
	const [urlDraft, setUrlDraft] = useState({ url: "", title: "", projectId: "" });
	const [fileDraft, setFileDraft] = useState<{ source: UploadSource | null; name: string; mimeType: string; projectId: string }>({ source: null, name: "", mimeType: "", projectId: "" });
	const [emailDraft, setEmailDraft] = useState<EmailDraft>({ subject: "", body: "", projectId: "" });
	const [saving, setSaving] = useState(false);
	const [detail, setDetail] = useState<RecordDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [uploads, setUploads] = useState<UploadUi[]>([]);
	const [uploadTray, setUploadTray] = useState(false);
	const [online, setOnline] = useState(navigator.onLine);
	const [searchQuery, setSearchQuery] = useState("");
	const [searchResults, setSearchResults] = useState<RecordSummary[]>([]);
	const [searchAllProjects, setSearchAllProjects] = useState(false);
	const [searchType, setSearchType] = useState<FeedFilter>("all");
	const [searching, setSearching] = useState(false);
	const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
	const [chatQuery, setChatQuery] = useState("");
	const [chatAllProjects, setChatAllProjects] = useState(false);
	const [chatting, setChatting] = useState(false);
	const [conversationId, setConversationId] = useState("");
	const [conversations, setConversations] = useState<ChatConversation[]>([]);
	const [historyDrawer, setHistoryDrawer] = useState(false);
	const [historyLoading, setHistoryLoading] = useState(false);
	const [historyError, setHistoryError] = useState("");
	const [historySelection, setHistorySelection] = useState("");
	const [historySelectionError, setHistorySelectionError] = useState("");
	const [olderPage, setOlderPage] = useState<number | null>(null);
	const [olderLoading, setOlderLoading] = useState(false);
	const [olderError, setOlderError] = useState("");
	const [appearance, setAppearance] = useState(localStorage.getItem("streamient_appearance") || "system");
	const sessionApi = useRef<StreamientApi | null>(null);
	const liveEvents = useRef(new Map<string, { version: number }>());
	const catchupEvents = useRef(new Set<Map<string, number>>());
	const feedEvents = useRef(new Map<string, RecordSummary | null>());
	const feedVersions = useRef(new Map<string, number>());
	const loadedKeys = useRef(new Set<string>());
	const uploadControllers = useRef(new Map<string, AbortController>());
	const displayedShare = useRef<SharePayload | null>(null);
	const closingShare = useRef(false);
	const changeCursor = useRef("");
	const catchupRequest = useRef<{ epoch: number; next?: () => Promise<void> } | null>(null);
	const countRequest = useRef<{ epoch: number; api: StreamientApi } | null>(null);
	const countRevision = useRef(0);
	const feedLoad = useRef<Promise<void>>(Promise.resolve());
	const feedKey = useRef("");
	const feedPage = useRef<"empty" | "ready" | "unavailable">("empty");
	const wasOnline = useRef(online);
	const authRestoreStarted = useRef(false);
	const sessionEpoch = useRef(0);
	const feedSeq = useRef(0);
	const detailSeq = useRef(0);
	const searchSeq = useRef(0);
	const noteSaving = useRef(false);
	const chatBusy = useRef(false);
	const chatSeq = useRef(0);
	const historySeq = useRef(0);
	const olderRequest = useRef<object | null>(null);
	const chatList = useRef<HTMLDivElement>(null);
	const chatScroll = useRef<"bottom" | { anchor: Element; top: number } | null>(null);
	const uploadNamespaceRef = useRef("");
	const realtimeEventHandler = useRef<(event: string, payload: Record<string, unknown>) => void>(() => undefined);

	const resetSessionState = useCallback(async () => {
		sessionEpoch.current++;
		feedSeq.current++;
		detailSeq.current++;
		searchSeq.current++;
		noteSaving.current = false;
		chatBusy.current = false;
		chatSeq.current++;
		historySeq.current++;
		olderRequest.current = null;
		chatScroll.current = null;
		setChatting(false);
		feedEvents.current.clear();
		feedVersions.current.clear();
		loadedKeys.current.clear();
		feedKey.current = "";
		feedPage.current = "empty";
		liveEvents.current.clear();
		for (const controller of uploadControllers.current.values()) controller.abort();
		uploadControllers.current.clear();
		sessionApi.current?.clearCache();
		sessionApi.current = null;
		await clearAuth();
		setTokens(null);
		setBootstrap(null);
		setBootstrapError("");
		displayedShare.current = null;
		setAddDrawer(false);
		setUploadsRestored(false);
		uploadNamespaceRef.current = "";
		setRecords([]);
		setNextCursor(null);
		setActiveProjectId("");
		setFilter("all");
		setView("projects");
		setError("");
		setDetail(null);
		setDetailLoading(false);
		setChatMessages([]);
		setChatQuery("");
		setConversationId("");
		setConversations([]);
		setHistoryDrawer(false);
		setHistoryLoading(false);
		setHistoryError("");
		setHistorySelection("");
		setHistorySelectionError("");
		setOlderPage(null);
		setOlderLoading(false);
		setOlderError("");
		setSearchQuery("");
		setSearchResults([]);
		setSearching(false);
		setUploads([]);
		setUploadTray(false);
		setSaving(false);
		setFeedLoading(false);
		setFeedUnavailable(false);
		setLoadingMore(false);
		setNoteDraft({ title: "", content: "", text: "", tags: "", projectId: "" });
		setUrlDraft({ url: "", title: "", projectId: "" });
		setFileDraft({ source: null, name: "", mimeType: "", projectId: "" });
		setEmailDraft({ subject: "", body: "", projectId: "" });
	}, []);

	const handleTokens = useCallback((next: TokenSet | null) => {
		if (next) {
			// The API owns renewed tokens; changing login state would restart session effects.
			void saveTokens(next).catch((error) => setError(error instanceof Error ? error.message : "Could not save renewed sign-in"));
		} else {
			void resetSessionState().catch((error) => setError(String(error)));
		}
	}, [resetSessionState]);

	const api = useMemo(() => {
		if (!tokens) return null;
		const epoch = sessionEpoch.current;
		return new StreamientApi(server, tokens, (next) => {
			if (epoch !== sessionEpoch.current) return;
			handleTokens(next);
		});
	}, [server, tokens, handleTokens]);
	// Strict Mode can discard an API constructed during render. Track only the committed one.
	useEffect(() => { sessionApi.current = api; }, [api]);
	const activeProject = bootstrap?.projects.find((project) => project.id === activeProjectId) || bootstrap?.projects[0] || null;
	const forwardingAddress = activeProject && bootstrap?.features.emails && bootstrap.email_forward_domain ? `${activeProject.id}@${bootstrap.email_forward_domain}` : "";
	const projects = bootstrap?.projects;
	const forwardingDomain = bootstrap?.features.emails ? bootstrap.email_forward_domain : "";
	useEffect(() => {
		if (!authReady || (tokens && !projects)) return;
		const destinations = forwardingDomain && projects ? projects.map(({ id, name }) => ({ id, name, address: `${id}@${forwardingDomain}` })) : [];
		void syncForwardingProjects(destinations, activeProject?.id || "").catch((cause) => console.error("Could not update email forwarding destinations", cause));
	}, [authReady, tokens, projects, forwardingDomain, activeProject?.id]);
	const visibleFilters = FILTERS.filter((item) => item.value !== "emails" || bootstrap?.features.emails);

	const applyBootstrap = useCallback((data: BootstrapResponse) => {
		countRevision.current++;
		const storedProject = localStorage.getItem(activeProjectKey(server));
		const selected = data.projects.find((project) => project.id === storedProject)?.id || data.projects[0]?.id || "";
		setBootstrap(data);
		setActiveProjectId((current) => data.projects.some((project) => project.id === current) ? current : selected);
		changeCursor.current = data.change_cursor;
	}, [server]);

	useEffect(() => {
		const resumeLogin = (event: PageTransitionEvent) => { if (event.persisted) setLoginLoading(false); };
		window.addEventListener("pageshow", resumeLogin);
		return () => window.removeEventListener("pageshow", resumeLogin);
	}, []);

	const finishSignIn = useCallback((selectedServer: ServerOption, nextTokens: TokenSet) => {
		sessionEpoch.current++;
		setTokens(nextTokens);
		setServer(selectedServer);
		setError("");
	}, []);

	async function signIn(selected: ServerOption) {
		setLoginLoading(true);
		setError("");
		try {
			setServer(selected);
			const nextTokens = await beginOAuth(selected, (cancel) => setCancelSignIn(() => cancel));
			if (nextTokens) finishSignIn(selected, nextTokens);
			if (nextTokens !== undefined) setLoginLoading(false);
		} catch (loginError) {
			setError(loginError instanceof Error ? loginError.message : "Could not connect");
			setLoginLoading(false);
		}
	}

	useEffect(() => {
		if (authRestoreStarted.current) return;
		authRestoreStarted.current = true;
		const finishCallback = async (url: string, selectedServer: ServerOption) => {
			try {
				const parsed = parseOAuthCallback(url);
				const nextTokens = await exchangeCode(selectedServer, parsed.code, parsed.state);
				finishSignIn(selectedServer, nextTokens);
				history.replaceState({}, "", "/");
			} catch (callbackError) {
				setError(callbackError instanceof Error ? callbackError.message : "Sign-in failed");
			} finally {
				setLoginLoading(false);
			}
		};
		void (async () => {
			try {
				const [storedServer, storedTokens, pendingServer] = await Promise.all([loadSelectedServer(), loadTokens(), loadPendingServer()]);
				const selectedServer = storedServer || HOSTED_SERVER;
				if (window.location.pathname === "/oauth/callback") {
					const callbackServer = pendingServer || selectedServer;
					setServer(callbackServer);
					setLoginLoading(true);
					await finishCallback(window.location.href, callbackServer);
				} else {
					try {
						const resumed = await resumeNativeOAuth();
						if (resumed) {
							finishSignIn(resumed.server, resumed.tokens);
							return;
						}
					} catch (callbackError) {
						setError(callbackError instanceof Error ? callbackError.message : "Sign-in failed");
					}
					setServer(storedTokens ? selectedServer : await loadLastServer() || selectedServer);
					setTokens(storedTokens);
				}
			} catch (restoreError) {
				console.error("Streamient Mobile authentication restore failed:", restoreError);
				setServer(HOSTED_SERVER);
				setTokens(null);
				setError("Saved sign-in could not be restored. Please sign in again.");
			} finally {
				setAuthReady(true);
			}
		})();
	}, [finishSignIn]);

	useEffect(() => {
		let disposed = false;
		let removeShare: () => void = () => undefined;
		void listenForShares(() => setShareRevision((value) => value + 1), setError).then((remove) => {
			if (disposed) remove();
			else removeShare = remove;
		}).catch((error) => setError(String(error)));
		return () => { disposed = true; removeShare(); };
	}, []);

	useEffect(() => {
		let networkListener: { remove: () => Promise<void> } | null = null;
		void Network.getStatus().then(({ connected }) => setOnline(connected)).catch((error) => setError(String(error)));
		void Network.addListener("networkStatusChange", ({ connected }) => setOnline(connected)).then((listener) => { networkListener = listener; }).catch((error) => setError(String(error)));
		return () => { void networkListener?.remove().catch((error) => setError(String(error))); };
	}, []);

	useEffect(() => {
		if (!online) for (const controller of uploadControllers.current.values()) controller.abort();
	}, [online]);

	useEffect(() => {
		const media = window.matchMedia("(prefers-color-scheme: dark)");
		const apply = () => document.documentElement.dataset.theme = appearance === "system" ? (media.matches ? "dark" : "light") : appearance;
		apply();
		media.addEventListener("change", apply);
		localStorage.setItem("streamient_appearance", appearance);
		return () => media.removeEventListener("change", apply);
	}, [appearance]);

	useEffect(() => {
		if (!api) { setBootstrap(null); return; }
		let canceled = false;
		let initialized = false;
		const epoch = sessionEpoch.current;
		setBootstrapError("");
		setFeedLoading(true);
		setUploadsRestored(false);
		api.bootstrap().then(async (result) => {
			if (canceled || epoch !== sessionEpoch.current) return;
			applyBootstrap(result.value);
			initialized = true;
			setOffline(result.offline);
			const namespace = uploadNamespace(server, result.value.user._id, result.value.account.host_id);
			uploadNamespaceRef.current = namespace;
			const restored = await restoreUploads(namespace, (session) => api.uploadStatus(session.id).then(() => true).catch(() => false));
			if (canceled || epoch !== sessionEpoch.current) return;
			setUploads(restored.map(({ saved, source }) => ({ localId: saved.local_id, session: saved.session, source, name: saved.name, mimeType: saved.mime_type, paused: true, manualPause: false })));
		}).catch((loadError) => {
			if (canceled || epoch !== sessionEpoch.current) return;
			const message = loadError instanceof Error ? loadError.message : "";
			if (initialized) setError(message || "Could not restore uploads");
			else setBootstrapError(message || "Could not load Streamient");
		}).finally(() => { if (!canceled && epoch === sessionEpoch.current) { setFeedLoading(false); setUploadsRestored(true); } });
		return () => { canceled = true; };
	}, [api, applyBootstrap, bootstrapAttempt]);

	const trimFeedHistory = useCallback(() => {
		// Keep the loaded feed, pending reads and a short history for late events from other projects.
		if (Math.max(feedVersions.current.size, feedEvents.current.size) <= loadedKeys.current.size + 512) return;
		const history = new Set([...feedVersions.current.keys(), ...feedEvents.current.keys()]);
		for (const key of history) {
			if (history.size <= loadedKeys.current.size + 256) break;
			if (loadedKeys.current.has(key) || liveEvents.current.has(key) || [...catchupEvents.current].some((pending) => pending.has(key))) continue;
			feedVersions.current.delete(key);
			feedEvents.current.delete(key);
			history.delete(key);
		}
	}, []);

	const applyFeedRecords = useCallback((changes: { key: string; record: RecordSummary | null; version?: number }[], cacheProjectId?: string) => {
		const scope = feedKey.current;
		const epoch = sessionEpoch.current;
		const [projectId, type] = scope.split(":");
		const accepted = new Map<string, RecordSummary | null>();
		for (const { key, record, version = Date.parse(record?.updated_at || "") } of changes) {
			const latest = feedVersions.current.get(key);
			if (latest !== undefined && (version < latest || (version === latest && record && feedEvents.current.get(key) === null))) continue;
			if (Number.isFinite(version)) {
				feedVersions.current.delete(key);
				feedVersions.current.set(key, version);
			}
			for (const pending of catchupEvents.current) pending.set(key, version);
			feedEvents.current.set(key, record);
			accepted.set(key, record);
		}
		if (!accepted.size) return;
		api?.updateCachedRecords(accepted, cacheProjectId);
		const batch = new Map<string, RecordSummary | null>();
		for (const [key, record] of accepted) batch.set(key, upsertRecord(loadedKeys.current, key, record, projectId, type as FeedFilter));
		trimFeedHistory();
		setRecords((items) => epoch === sessionEpoch.current && scope === feedKey.current ? mergeFeed(items, batch) : items);
	}, [api, trimFeedHistory]);

	const applyFeedRecord = useCallback((key: string, record: RecordSummary | null, version?: number) => {
		applyFeedRecords([{ key, record, version }]);
	}, [applyFeedRecords]);

	const loadFeed = useCallback(async (cursor = "", manual = false, projectId = activeProjectId) => {
		if (!api || !projectId) return;
		const epoch = sessionEpoch.current;
		const requestId = ++feedSeq.current;
		const currentRequest = () => epoch === sessionEpoch.current && requestId === feedSeq.current;
		const options = { projectId, type: filter, cursor: cursor || undefined };
		const intervening = new Map<string, number>();
		catchupEvents.current.add(intervening);
		let feedLoaded = () => {};
		if (!cursor) {
			const scope = `${projectId}:${filter}`;
			if (feedKey.current !== scope) {
				loadedKeys.current.clear();
				feedPage.current = "empty";
				setRecords(() => []);
				setNextCursor(null);
				setFeedUnavailable(false);
			}
			feedKey.current = scope;
			feedLoad.current = new Promise<void>((resolve) => { feedLoaded = resolve; });
		}
		cursor ? setLoadingMore(true) : setFeedLoading(true);
		try {
			const result = await api.records(options);
			if (!currentRequest()) return;
			if (manual && result.offline) { setOffline(true); throw new Error("You are offline. Connect to refresh data."); }
			const superseded = new Set<string>();
			if (!result.offline) for (const record of result.value.records) {
				const version = Date.parse(record.updated_at);
				const known = feedVersions.current.get(record.key);
				const seen = intervening.get(record.key);
				if (known !== undefined && (version < known || (version === known && feedEvents.current.get(record.key) === null))) {
					superseded.add(record.key);
					intervening.set(record.key, known);
				} else if (seen === undefined || (known !== undefined && version > known && version > seen)) {
					if (Number.isFinite(version)) feedVersions.current.set(record.key, version);
					if (feedEvents.current.has(record.key)) feedEvents.current.set(record.key, record);
				}
			}
			if (!cursor) loadedKeys.current.clear();
			for (const record of result.value.records) {
				if (superseded.has(record.key)) continue;
				loadedKeys.current.add(record.key);
				if (result.offline && !feedVersions.current.has(record.key)) feedVersions.current.set(record.key, Date.parse(record.updated_at));
			}
			const replay = new Map<string, RecordSummary | null>();
			for (const [key, record] of feedEvents.current) {
				if (!result.offline && !intervening.has(key)) continue;
				replay.set(key, upsertRecord(loadedKeys.current, key, record, projectId, filter));
			}
			// Commit the page after applying intervening changes. Keep its original pagination boundaries.
			if (!result.offline) {
				const records = result.value.records.flatMap((record) => {
					const item = replay.has(record.key) ? replay.get(record.key) : superseded.has(record.key) ? null : record;
					return item ? [item] : [];
				});
				api.cacheRecords(options, { ...result.value, records });
			}
			setRecords((current) => {
				if (epoch !== sessionEpoch.current) return current;
				const known = new Map(current.map((record) => [record.key, record]));
				const page = new Map(replay);
				for (const record of result.value.records) {
					if (page.has(record.key) || (cursor && known.has(record.key))) continue;
					const item = superseded.has(record.key) ? known.get(record.key) : record;
					if (item?.project_id === projectId) page.set(record.key, item);
				}
				return mergeFeed(cursor ? current : [], page);
			});
			setNextCursor(result.value.next_cursor);
			if (!cursor) {
				feedPage.current = "ready";
				setFeedUnavailable(false);
			}
			setOffline(result.offline);
		} catch (loadError) {
			if (!currentRequest()) return;
			if (!cursor && feedPage.current !== "ready" && (loadError instanceof TypeError || !navigator.onLine)) {
				feedPage.current = "unavailable";
				setFeedUnavailable(true);
				setOffline(true);
				if (!manual) return;
			}
			if (manual) throw loadError;
			void Swal.fire({ icon: "error", title: "Could not load records", text: loadError instanceof Error ? loadError.message : "Try again." });
		} finally {
			if (currentRequest()) {
				setFeedLoading(false);
				setLoadingMore(false);
			}
			catchupEvents.current.delete(intervening);
			trimFeedHistory();
			feedLoaded();
		}
	}, [api, activeProjectId, filter, trimFeedHistory]);

	useEffect(() => { if (view === "projects") void loadFeed(); }, [loadFeed, view]);

	const retryMissingFeed = useCallback(async () => {
		const epoch = sessionEpoch.current;
		for (let pending: Promise<void> | null = null; pending !== feedLoad.current;) { pending = feedLoad.current; await pending; }
		if (epoch === sessionEpoch.current && feedKey.current === `${activeProjectId}:${filter}` && feedPage.current === "unavailable") await loadFeed();
	}, [activeProjectId, filter, loadFeed]);

	useEffect(() => {
		const reconnected = online && !wasOnline.current;
		wasOnline.current = online;
		if (reconnected && view === "projects") void retryMissingFeed();
	}, [online, retryMissingFeed, view]);

	const refreshCounts = useCallback(async () => {
		if (!api || sessionApi.current !== api) return;
		const epoch = sessionEpoch.current;
		const current = () => epoch === sessionEpoch.current && sessionApi.current === api;
		countRevision.current++;
		if (countRequest.current?.epoch === epoch && countRequest.current.api === api) return;
		const request = { epoch, api };
		countRequest.current = request;
		try {
			while (current()) {
				const revision = countRevision.current;
				const latest = () => current() && revision === countRevision.current;
				try {
					const result = await api.projectCounts();
					if (latest()) setBootstrap((data) => latest() && data ? { ...data, projects: result.projects } : data);
				} catch (error) {
					if (latest()) setError(`Could not refresh project counts. ${String(error)}`);
				}
				if (revision === countRevision.current) break;
			}
		} finally {
			if (countRequest.current === request) countRequest.current = null;
		}
	}, [api]);

	const applyChanges = useCallback(async () => {
		if (!api || !activeProjectId) return;
		const epoch = sessionEpoch.current;
		// A project or filter switch makes this catch-up obsolete; the new feed load covers it.
		const current = () => epoch === sessionEpoch.current && feedKey.current === `${activeProjectId}:${filter}`;
		for (let pending: Promise<void> | null = null; pending !== feedLoad.current;) { pending = feedLoad.current; await pending; }
		if (!current()) return;
		if (feedPage.current === "unavailable") await retryMissingFeed();
		if (!current() || !changeCursor.current || feedPage.current === "unavailable") return;
		while (true) {
			const cursor = changeCursor.current;
			const stillCurrent = () => current() && changeCursor.current === cursor;
			const intervening = new Map<string, number>();
			catchupEvents.current.add(intervening);
			let result;
			const legacyDeletes = new Map<string, { record: RecordSummary | null; version: number | undefined; previous: RecordSummary | null | undefined }>();
			try {
				result = await api.changes(cursor);
				// Old servers omit tombstone versions. Check these one at a time.
				for (const change of result.changes) {
					if (!stillCurrent()) return;
					if (change.action !== "delete" || Number.isFinite(Date.parse(change.updated_at || "")) || intervening.has(change.key)) continue;
					const [type, id] = change.key.split(":");
					const version = feedVersions.current.get(change.key);
					const previous = feedEvents.current.get(change.key);
					legacyDeletes.set(change.key, { record: await readLegacyDeletedRecord(api, type, id, () => stillCurrent() && !intervening.has(change.key)), version, previous });
				}
				for (let pending: Promise<void> | null = null; pending !== feedLoad.current;) { pending = feedLoad.current; await pending; }
			} finally { catchupEvents.current.delete(intervening); }
			if (!stillCurrent()) return;
			const batch = [];
			for (const change of result.changes) {
				const version = Date.parse(change.action === "upsert" ? change.record.updated_at : change.updated_at || "");
				const seen = intervening.get(change.key);
				if (seen !== undefined && !(version > seen)) continue;
				if (change.action === "upsert") {
					batch.push({ key: change.key, record: change.record, version });
				} else {
					if (Number.isFinite(version)) {
						batch.push({ key: change.key, record: null, version });
						continue;
					}
					const found = legacyDeletes.get(change.key);
					if (found && (found.record || (feedVersions.current.get(change.key) === found.version && feedEvents.current.get(change.key) === found.previous))) batch.push({ key: change.key, record: found.record });
				}
			}
			applyFeedRecords(batch);
			changeCursor.current = result.next_cursor;
			if (result.has_more) continue;
			if (!result.supports_reconcile) return;
			break;
		}
		// A purge or vault conversion leaves no tombstone in the ordinary changes stream.
		const keys = [...loadedKeys.current];
		const snapshot = feedLoad.current;
		const cursor = changeCursor.current;
		const valid = () => current() && snapshot === feedLoad.current && cursor === changeCursor.current;
		for (let offset = 0; offset < keys.length && valid(); offset += 100) {
			const intervening = new Map<string, number>();
			catchupEvents.current.add(intervening);
			try {
				const { missing } = await api.reconcile(activeProjectId, keys.slice(offset, offset + 100));
				if (!valid()) return;
				const removed = missing.filter((key) => loadedKeys.current.has(key) && !intervening.has(key));
				if (!removed.length) continue;
				applyFeedRecords(removed.map((key) => ({ key, record: null, version: feedVersions.current.get(key) })), activeProjectId);
			} finally { catchupEvents.current.delete(intervening); }
		}
		if (valid()) setOffline(false);
	}, [api, activeProjectId, filter, applyFeedRecords, retryMissingFeed]);

	realtimeEventHandler.current = (event, payload) => {
		if (!api) return;
		const epoch = sessionEpoch.current;
		if (event === "counts:refresh") { void refreshCounts(); return; }
		if (event === "connection:reconnected" || event === "records:refresh") {
			if (event === "connection:reconnected") void refreshCounts();
			if (catchupRequest.current?.epoch === epoch) {
				catchupRequest.current.next = applyChanges;
				return;
			}
			const request: { epoch: number; next?: typeof applyChanges } = { epoch, next: applyChanges };
			catchupRequest.current = request;
			void (async () => {
				while (request.next && epoch === sessionEpoch.current) {
					const run = request.next;
					request.next = undefined;
					try { await run(); }
					catch (error) { if (epoch === sessionEpoch.current) setError(String(error)); }
				}
				if (catchupRequest.current === request) catchupRequest.current = null;
			})();
			return;
		}
		if (event.startsWith("note-import:")) {
			const id = String(payload.id || "");
			setUploads((current) => current.map((item) => item.session.id === id ? { ...item, session: payload as unknown as UploadSession } : item));
			return;
		}
		const match = event.match(/^(note|memory|url|email):(created|updated|deleted)$/);
		if (!match) return;
		const type = ({ note: "notes", memory: "memories", url: "urls", email: "emails" } as const)[match[1] as "note" | "memory" | "url" | "email"];
		const id = String(payload._id || payload.id || "");
		if (!id) return;
		const key = `${type}:${id}`;
		const deleted = match[2] === "deleted" || payload.in_trash === true;
		const version = Date.parse(String(payload.updatedAt || payload.updated_at || ""));
		const pendingVersion = liveEvents.current.get(key)?.version;
		if (version < (pendingVersion ?? -Infinity) || (deleted && version < (feedVersions.current.get(key) ?? -Infinity))) return;
		const ticket = { version };
		liveEvents.current.set(key, ticket);
		const current = () => epoch === sessionEpoch.current && liveEvents.current.get(key) === ticket;
		void (async () => {
			for (let pending: Promise<void> | null = null; pending !== feedLoad.current;) { pending = feedLoad.current; await pending; }
			if (!current()) return;
			const latest = feedVersions.current.get(key);
			if (deleted && latest !== undefined && version < latest) return;
			if (deleted && Number.isFinite(version)) {
				applyFeedRecord(key, null, version);
				return;
			}
			const previous = feedEvents.current.get(key);
			const record = await (deleted ? readLegacyDeletedRecord(api, type, id, current) : readFeedRecord(api, type, id));
			for (let pending: Promise<void> | null = null; pending !== feedLoad.current;) { pending = feedLoad.current; await pending; }
			if (!current() || (!record && (feedEvents.current.get(key) !== previous || feedVersions.current.get(key) !== latest))) return;
			applyFeedRecord(key, record, record ? undefined : version);
		})().catch((error) => { if (current()) setError(String(error)); }).finally(() => { if (current()) liveEvents.current.delete(key); });
		void refreshCounts();
	};

	const realtimeHostId = bootstrap?.account.host_id || "";
	const realtimeUserId = bootstrap?.user._id || "";
	useEffect(() => {
		if (!api || !realtimeHostId || !realtimeUserId) return;
		return startRealtime(api, server, { hostId: realtimeHostId, userId: realtimeUserId }, (event, payload) => realtimeEventHandler.current(event, payload));
	}, [api, server, realtimeHostId, realtimeUserId]);

	const shareSheetBlocked = addDrawer || projectDrawer || !!detail || detailLoading || uploadTray || historyDrawer;
	useEffect(() => {
		if (!activeProjectId || shareSheetBlocked || !uploadsRestored) return;
		let canceled = false;
		void loadPendingShares().then(async (shares) => {
			for (const share of shares) {
				if (canceled) return;
				const uri = share.files[0]?.uri;
				if (uri && uploads.some(({ source }) => source && !(source instanceof Blob) && source.uri === uri)) {
					await acknowledgeShare(share.id);
					continue;
				}
				openSharedContent(share, activeProjectId);
				break;
			}
		}).catch((error) => { if (!canceled) setError(String(error)); });
		return () => { canceled = true; };
	}, [activeProjectId, shareSheetBlocked, shareRevision, uploads, uploadsRestored]);

	function openSharedContent(share: SharePayload, projectId: string) {
		const content = sharedContent(share);
		displayedShare.current = share;
		setAddDrawer(true);
		setAddMode(content.kind);
		if (content.kind === "file") setFileDraft({ source: content.file, name: content.file.name, mimeType: content.file.mimeType, projectId });
		if (content.kind === "url") setUrlDraft({ url: content.url, title: content.title, projectId });
		if (content.kind === "note") fillSharedNote(content.title, content.body, projectId);
		if (content.kind === "email") setEmailDraft({ subject: content.subject, body: content.body, file: content.file, projectId });
	}

	function fillSharedNote(title: string, body: string, projectId: string) {
		setNoteDraft({ title, content: plainTextToEditorHtml(body), text: body, tags: "", projectId });
	}

	function openAdd(mode: AddMode = "chooser") {
		if (!online && !(mode === "chooser" && forwardingAddress)) { void Swal.fire({ icon: "info", title: "Connect to add records", text: "Offline records remain available to read." }); return; }
		setAddMode(mode);
		setAddDrawer(true);
		if (mode === "note") setNoteDraft(loadDraft<NoteDraft>(draftKey(server, bootstrap?.user._id || "")) || { title: "", content: "", text: "", tags: "", projectId: activeProjectId });
		if (mode === "url") setUrlDraft({ url: "", title: "", projectId: activeProjectId });
		if (mode === "file") setFileDraft({ source: null, name: "", mimeType: "", projectId: activeProjectId });
	}

	async function closeAdd(preserveSource = false) {
		if (closingShare.current) return;
		closingShare.current = true;
		const share = displayedShare.current;
		const epoch = sessionEpoch.current;
		const preservedUri = preserveSource && fileDraft.source && !(fileDraft.source instanceof Blob) ? fileDraft.source.uri : "";
		try {
			if (share) await acknowledgeShare(share.id);
		} catch (error) {
			if (epoch === sessionEpoch.current) setError(String(error));
			return;
		} finally { closingShare.current = false; }
		if (epoch !== sessionEpoch.current) return;
		displayedShare.current = null;
		setFileDraft({ source: null, name: "", mimeType: "", projectId: "" });
		setAddDrawer(false);
		setAddMode("chooser");
		for (const file of share?.files || []) {
			if (file.uri !== preservedUri) void removeSharedFile(file.uri).catch((error) => setError(String(error)));
		}
	}

	function updateNoteDraft(next: NoteDraft) {
		if (noteSaving.current) return;
		setNoteDraft(next);
		if (!displayedShare.current) saveDraft(draftKey(server, bootstrap?.user._id || "", next.id), next);
	}

	async function saveNote() {
		if (!api || !noteDraft.projectId || !online || saving || noteSaving.current) return;
		const epoch = sessionEpoch.current;
		const apiRef = api;
		noteSaving.current = true;
		setSaving(true);
		try {
			const payload = { title: noteDraft.title || "Untitled", content: noteDraft.content, text_content: noteDraft.text, tags: readNoteTags(noteDraft.tags), project_id: noteDraft.projectId };
			const expectedUpdatedAt = noteDraft.expectedUpdatedAt;
			if (noteDraft.id && !expectedUpdatedAt) throw new Error("This draft was created before version checks were available. Copy your changes, then reopen the note to start a fresh edit.");
			const result = noteDraft.id && expectedUpdatedAt ? await apiRef.updateNote(noteDraft.id, { ...payload, expected_updated_at: expectedUpdatedAt }) : await apiRef.createNote(payload);
			if (epoch !== sessionEpoch.current) return;
			applyFeedRecord(result.record.key, result.record);
			if (!displayedShare.current) clearDraft(draftKey(server, bootstrap?.user._id || "", noteDraft.id));
			await closeAdd();
			if (epoch !== sessionEpoch.current) return;
			setDetail(null);
			void refreshCounts();
		} catch (saveError) {
			if (epoch !== sessionEpoch.current) return;
			void Swal.fire({ icon: "error", title: "Note not saved", text: saveError instanceof Error ? saveError.message : "Try again." });
		} finally {
			if (epoch === sessionEpoch.current) {
				noteSaving.current = false;
				setSaving(false);
			}
		}
	}

	async function saveEmail() {
		if (!api || !emailDraft.projectId || !online || saving) return;
		const epoch = sessionEpoch.current;
		const shareId = displayedShare.current?.id;
		setSaving(true);
		try {
			const result = emailDraft.file
				? await api.importEmailFile(emailDraft.projectId, emailDraft.file.uri)
				: await api.importEmailText(emailDraft.projectId, emailDraft.subject, emailDraft.body, shareId);
			if (epoch !== sessionEpoch.current) return;
			applyFeedRecord(result.record.key, result.record);
			await closeAdd();
			if (epoch !== sessionEpoch.current) return;
			void refreshCounts();
		} catch (error) {
			if (epoch === sessionEpoch.current) void Swal.fire({ icon: "error", title: "Email not imported", text: error instanceof Error ? error.message : "Try again." });
		} finally { if (epoch === sessionEpoch.current) setSaving(false); }
	}

	async function saveUrl() {
		if (!api || !urlDraft.projectId || !online || saving) return;
		const epoch = sessionEpoch.current;
		const apiRef = api;
		setSaving(true);
		try {
			const result = await apiRef.createUrl({ url: urlDraft.url, title: urlDraft.title, project_id: urlDraft.projectId });
			if (epoch !== sessionEpoch.current) return;
			applyFeedRecord(result.record.key, result.record);
			await closeAdd();
			if (epoch !== sessionEpoch.current) return;
			void refreshCounts();
			if (result.duplicate) void Swal.fire({ icon: "info", title: "Already saved", text: "That URL is already in this project." });
		} catch (saveError) {
			if (epoch !== sessionEpoch.current) return;
			void Swal.fire({ icon: "error", title: "URL not saved", text: saveError instanceof Error ? saveError.message : "Try again." });
		} finally { if (epoch === sessionEpoch.current) setSaving(false); }
	}

	const updateUpload = useCallback((localId: string, session: UploadSession) => {
		setUploads((current) => current.map((item) => item.localId === localId ? { ...item, session, paused: false } : item));
		void updateRememberedUpload(uploadNamespaceRef.current, localId, session).catch((error) => setError(String(error)));
	}, []);

	async function cancelImport(item: UploadUi) {
		if (!api) return;
		const namespace = uploadNamespaceRef.current;
		const epoch = sessionEpoch.current;
		uploadControllers.current.get(item.localId)?.abort();
		try {
			const session = ["complete", "canceled"].includes(item.session.state) ? item.session : (await api.cancelUpload(item.session.id)).upload;
			await updateRememberedUpload(namespace, item.localId, session);
			if (epoch !== sessionEpoch.current) return;
			setUploads((current) => current.map((value) => value.localId === item.localId ? { ...value, session } : value));
			await forgetUpload(namespace, item.localId);
			if (epoch === sessionEpoch.current) setUploads((current) => current.filter((value) => value.localId !== item.localId));
		} catch (error) { if (epoch === sessionEpoch.current) setError(String(error)); }
	}

	async function runUpload(item: UploadUi) {
		if (!api || !online || uploadControllers.current.has(item.localId)) return;
		const source = item.source;
		const epoch = sessionEpoch.current;
		const namespace = uploadNamespaceRef.current;
		const controller = new AbortController();
		uploadControllers.current.set(item.localId, controller);
		setUploads((current) => current.map((currentItem) => currentItem.localId === item.localId ? { ...currentItem, paused: false, manualPause: false } : currentItem));
		try {
			let session = item.session;
			const onUpdate = (next: UploadSession) => { if (epoch === sessionEpoch.current && !controller.signal.aborted) updateUpload(item.localId, next); };
			if (session.state === "failed") {
				session = await api.uploadStatus(session.id);
				controller.signal.throwIfAborted();
				if (session.state === "failed" && session.upload_offset === session.upload_length) session = (await api.completeUpload(session.id)).upload;
			}
			if (session.state === "uploading") {
				if (source) session = await uploadWithResume(api, session, source, onUpdate, controller.signal);
				else if (session.upload_offset === session.upload_length) session = (await api.completeUpload(session.id)).upload;
				else throw new Error("The original file is unavailable.");
			}
			if (session.state === "processing") {
				onUpdate(session);
				session = await waitForProcessing(api, session, onUpdate, controller.signal);
			}
			controller.signal.throwIfAborted();
			if (epoch !== sessionEpoch.current) return;
			updateUpload(item.localId, session);
			if (session.state === "complete") {
				try {
					await forgetUpload(namespace, item.localId);
					if (epoch === sessionEpoch.current) setUploads((current) => current.filter((value) => value.localId !== item.localId));
				} catch (error) { if (epoch === sessionEpoch.current) setError(String(error)); }
				void refreshCounts();
			}
		} catch (uploadError) {
			if (epoch !== sessionEpoch.current) return;
			if ((uploadError as Error).name === "AbortError") setUploads((current) => current.map((currentItem) => currentItem.localId === item.localId ? { ...currentItem, paused: true } : currentItem));
			else if (uploadError instanceof TypeError) setUploads((current) => current.map((currentItem) => currentItem.localId === item.localId ? { ...currentItem, paused: true, manualPause: true } : currentItem));
			else setUploads((current) => current.map((currentItem) => currentItem.localId === item.localId ? { ...currentItem, session: { ...currentItem.session, state: "failed", error: uploadError instanceof Error ? uploadError.message : "Upload failed" }, paused: false } : currentItem));
		} finally { if (uploadControllers.current.get(item.localId) === controller) uploadControllers.current.delete(item.localId); }
	}

	useEffect(() => {
		if (!api || !online) return;
		for (const item of uploads) {
			const resumable = item.session.state === "processing" || (item.session.state === "uploading" && (item.source || item.session.upload_offset === item.session.upload_length));
			if (resumable && item.paused && !item.manualPause && !uploadControllers.current.has(item.localId)) void runUpload(item);
		}
	}, [api, online, uploads]);

	async function startFileUpload() {
		if (!api || !fileDraft.source || !fileDraft.projectId || !online) return;
		const source = fileDraft.source;
		const epoch = sessionEpoch.current;
		const namespace = uploadNamespaceRef.current;
		const projectId = fileDraft.projectId;
		const name = fileDraft.name;
		const mimeType = fileDraft.mimeType;
		setSaving(true);
		try {
			const length = await sourceSize(source);
			const session = (await api.createUpload({ project_id: projectId, file_name: name, mime_type: mimeType, upload_length: length })).upload;
			if (epoch !== sessionEpoch.current) return;
			const item: UploadUi = { localId: crypto.randomUUID(), session, source, name, mimeType, paused: false, manualPause: false };
			await rememberUpload(namespace, item.localId, session, source, item.name, item.mimeType);
			if (epoch !== sessionEpoch.current) return;
			setUploads((current) => [...current, item]);
			setUploadTray(true);
			await closeAdd(true);
			void runUpload(item);
		} catch (uploadError) {
			if (epoch !== sessionEpoch.current) return;
			void Swal.fire({ icon: "error", title: "Import not started", text: uploadError instanceof Error ? uploadError.message : "Try again." });
		} finally { if (epoch === sessionEpoch.current) setSaving(false); }
	}

	async function openRecord(record: RecordSummary) {
		if (!api) return;
		const requestId = ++detailSeq.current;
		setDetailLoading(true);
		try {
			const loaded = (await api.record(record.type, record.id)).record;
			if (requestId !== detailSeq.current) return;
			setDetail(loaded);
		} catch (detailError) {
			if (requestId !== detailSeq.current) return;
			void Swal.fire({ icon: "error", title: "Record unavailable", text: detailError instanceof Error ? detailError.message : "Try again." });
		} finally {
			if (requestId === detailSeq.current) setDetailLoading(false);
		}
	}

	function closeDetail() {
		detailSeq.current++;
		setDetail(null);
		setDetailLoading(false);
	}

	async function editDetail() {
		if (!detail || detail.type !== "notes" || detail.metadata.editable !== true) return;
		const key = draftKey(server, bootstrap?.user._id || "", detail.id);
		const version = detail.updated_at;
		let draft = loadDraft<NoteDraft>(key);
		if (draft && draft.expectedUpdatedAt !== version) {
			const requestId = detailSeq.current;
			const choice = await Swal.fire({
				icon: "warning",
				title: "Draft based on an earlier version",
				text: "Open the draft to copy your edits, or discard it to edit the current note.",
				showDenyButton: true,
				showCancelButton: true,
				confirmButtonText: "Open draft",
				denyButtonText: "Discard draft",
			});
			if (requestId !== detailSeq.current || (!choice.isConfirmed && !choice.isDenied)) return;
			if (choice.isDenied) {
				clearDraft(key);
				draft = null;
			}
		}
		setNoteDraft(draft || { id: detail.id, expectedUpdatedAt: version, title: detail.title, content: detail.content || "", text: detail.text_content, tags: Array.isArray(detail.metadata.tags) ? formatNoteTags(detail.metadata.tags) : "", projectId: detail.project_id });
		setDetail(null);
		setAddMode("note");
		setAddDrawer(true);
	}

	useEffect(() => {
		searchSeq.current++;
		setSearching(false);
		setSearchResults([]);
	}, [activeProjectId, searchQuery, searchAllProjects, searchType, api]);

	async function runSearch() {
		if (!api || !searchQuery.trim()) return;
		const epoch = sessionEpoch.current;
		const requestId = ++searchSeq.current;
		setSearching(true);
		try {
			const result = await api.search(searchQuery.trim(), { projectId: activeProjectId, allProjects: searchAllProjects, type: searchType });
			if (epoch !== sessionEpoch.current || requestId !== searchSeq.current) return;
			setSearchResults(result.results as RecordSummary[]);
		} catch (searchError) {
			if (epoch !== sessionEpoch.current || requestId !== searchSeq.current) return;
			void Swal.fire({ icon: "error", title: "Search failed", text: searchError instanceof Error ? searchError.message : "Try again." });
		} finally {
			if (epoch === sessionEpoch.current && requestId === searchSeq.current) setSearching(false);
		}
	}

	async function sendChat() {
		if (!api || !chatQuery.trim() || chatBusy.current) return;
		if (!online) { void Swal.fire({ icon: "info", title: "AI needs a connection", text: "Reconnect to continue chatting." }); return; }
		const epoch = sessionEpoch.current;
		chatBusy.current = true;
		chatSeq.current++;
		setHistorySelection("");
		const query = chatQuery.trim();
		setChatQuery("");
		setChatMessages((current) => [...current, { role: "user", message: query }, { role: "assistant", message: "" }]);
		setChatting(true);
		try {
			let answer = "";
			const result = await api.chat(query, { projectId: activeProjectId, allProjects: chatAllProjects, conversationId: conversationId || undefined }, (token) => {
				if (epoch !== sessionEpoch.current) return;
				answer += token;
				setChatMessages((current) => current.map((message, index) => index === current.length - 1 ? { ...message, message: answer } : message));
			});
			if (epoch !== sessionEpoch.current) return;
			if (result.conversation_id && result.conversation_id !== conversationId) resetOlderMessages(null);
			setConversationId(result.conversation_id || conversationId);
			setChatMessages((current) => current.map((message, index) => index === current.length - 1 ? { ...message, sources: result.results } : message));
		} catch (chatError) {
			if (epoch !== sessionEpoch.current) return;
			setChatMessages((current) => current.map((message, index) => index === current.length - 1 ? { ...message, message: chatError instanceof Error ? chatError.message : "AI request failed" } : message));
		} finally {
			if (epoch === sessionEpoch.current) { chatBusy.current = false; setChatting(false); }
		}
	}

	async function openHistory() {
		if (!api || chatBusy.current) return;
		const epoch = sessionEpoch.current;
		const requestId = ++historySeq.current;
		const current = () => epoch === sessionEpoch.current && requestId === historySeq.current;
		setHistoryDrawer(true);
		setHistoryLoading(true);
		setHistoryError("");
		setHistorySelection("");
		setHistorySelectionError("");
		try {
			const result = await api.conversations();
			if (current()) setConversations(result.conversations);
		} catch (error) {
			if (current()) setHistoryError(`Could not load chat history. ${error instanceof Error ? error.message : ""}`.trim());
		} finally {
			if (current()) setHistoryLoading(false);
		}
	}

	function closeHistory() {
		historySeq.current++;
		setHistoryDrawer(false);
	}

	function resetOlderMessages(page: number | null) {
		olderRequest.current = null;
		setOlderLoading(false);
		setOlderPage(page);
		setOlderError("");
	}

	async function selectConversation(conversation: ChatConversation) {
		if (!api || chatBusy.current) return;
		const epoch = sessionEpoch.current;
		const history = historySeq.current;
		const requestId = ++chatSeq.current;
		const current = () => epoch === sessionEpoch.current && history === historySeq.current && requestId === chatSeq.current;
		setHistorySelection(conversation.conversation_id);
		setHistorySelectionError("");
		try {
			const result = await api.conversationMessages(conversation.conversation_id);
			if (!current() || chatBusy.current) return;
			setConversationId(conversation.conversation_id);
			chatScroll.current = "bottom";
			setChatMessages(result.messages);
			resetOlderMessages(result.has_more ? 2 : null);
			setHistorySelection("");
			closeHistory();
		} catch (error) {
			if (current()) {
				setHistorySelection("");
				setHistorySelectionError(`Could not open conversation. ${error instanceof Error ? error.message : ""}`.trim());
			}
		}
	}

	async function loadOlderMessages() {
		if (!api || !conversationId || !olderPage || chatBusy.current || olderRequest.current) return;
		const epoch = sessionEpoch.current;
		const requestId = chatSeq.current;
		const request = {};
		const current = () => epoch === sessionEpoch.current && requestId === chatSeq.current;
		olderRequest.current = request;
		setOlderLoading(true);
		setOlderError("");
		try {
			const result = await api.conversationMessages(conversationId, olderPage);
			if (!current()) return;
			const anchor = chatList.current?.firstElementChild;
			if (anchor) chatScroll.current = { anchor, top: anchor.getBoundingClientRect().top };
			setChatMessages((messages) => {
				const known = new Set(messages.map((message) => message.id));
				return [...result.messages.filter((message) => !message.id || !known.has(message.id)), ...messages];
			});
			setOlderPage(result.has_more ? olderPage + 1 : null);
		} catch (error) {
			if (current()) setOlderError(`Could not load older messages. ${error instanceof Error ? error.message : ""}`.trim());
		} finally {
			if (olderRequest.current === request) {
				olderRequest.current = null;
				setOlderLoading(false);
			}
		}
	}

	useLayoutEffect(() => {
		const scroll = chatScroll.current;
		chatScroll.current = null;
		if (scroll === "bottom") {
			if (chatList.current) window.scrollTo(0, document.documentElement.scrollHeight);
		}
		else if (scroll?.anchor.isConnected) window.scrollBy(0, scroll.anchor.getBoundingClientRect().top - scroll.top);
	}, [chatMessages]);

	async function signOut() {
		const confirmed = await Swal.fire({ icon: "question", title: "Sign out?", showCancelButton: true, confirmButtonText: "Sign out" });
		if (!confirmed.isConfirmed) return;
		await resetSessionState();
	}

	function chooseProject(id: string) {
		const refreshCurrent = id === activeProjectId && view === "projects" && filter === "all";
		setActiveProjectId(id);
		localStorage.setItem(activeProjectKey(server), id);
		setProjectDrawer(false);
		setFilter("all");
		setView("projects");
		if (refreshCurrent) void loadFeed();
	}

	function showAllRecords() {
		const refreshCurrent = view === "projects" && filter === "all";
		setProjectDrawer(false);
		setHistoryDrawer(false);
		setFilter("all");
		setView("projects");
		if (refreshCurrent) void loadFeed();
	}

	function changeView(next: AppView) {
		if (next === "ai") setChatAllProjects(true);
		if (next === "ai" && !online) { void Swal.fire({ icon: "info", title: "AI needs a connection", text: "Offline records remain available in Projects." }); return; }
		setView(next);
	}

	if (!authReady) return <div className="app-loading"><span className="brand-mark">S</span><span className="spinner dark" /></div>;
	if (!tokens) return <LoginScreen initialServer={server} loading={loginLoading} error={error} onLogin={signIn} onCancel={cancelSignIn} />;
	if (!bootstrap && bootstrapError) return <main className="app-loading startup-failure">
		<span className="brand-mark" aria-hidden="true">S</span>
		<h1>Couldn’t load Streamient</h1>
		<p role="alert">{bootstrapError}</p>
		<div className="startup-actions">
			<button className="button subtle" type="button" onClick={() => void signOut().catch(() => Swal.fire({ icon: "error", title: "Couldn’t sign out" }))}>Sign out</button>
			<button className="button primary" type="button" onClick={() => { setBootstrapError(""); setBootstrapAttempt((attempt) => attempt + 1); }}>Retry</button>
		</div>
	</main>;
	if (!bootstrap) return <div className="app-loading" role="status" aria-label="Loading Streamient"><span className="brand-mark" aria-hidden="true">S</span><span className="spinner dark" /></div>;

	return <div className="mobile-shell">
		{(!online || offline) && <div className="offline-banner"><Icon name="cloud_off" /> {feedUnavailable ? "Offline" : "Offline — showing cached records"}</div>}
		{view === "projects" && <>
			<header className="top-bar">
				<BrandHomeButton onClick={showAllRecords} />
				<div className="top-actions"><button className="icon-button" onClick={() => setView("search")} aria-label="Search"><Icon name="search" /></button><button className="avatar-button" onClick={() => setView("settings")} aria-label="Settings">{initials(bootstrap.user.name)}</button></div>
			</header>
			<main className="content feed-content">
				<div className="feed-heading"><div><h1>Records</h1><p><span className="feed-project-dot" style={{ background: activeProject?.color }} />{activeProject?.name || "Project"} · {activeProject ? countTotal(activeProject) : 0} records</p></div>{uploads.length > 0 && <button className="upload-pill" onClick={() => setUploadTray(true)}><Icon name="upload" />{uploads.length}</button>}</div>

				<div className="filter-row" role="tablist">{visibleFilters.map((item) => <button aria-selected={filter === item.value} key={item.value} className={filter === item.value ? "active" : ""} onClick={() => setFilter(item.value)} role="tab" type="button"><Icon name={item.icon} />{item.label}</button>)}</div>
				{feedLoading ? <RecordSkeleton /> : records.length || nextCursor ? <div className="record-list">{records.map((record) => <RecordRow key={record.key} record={record} onOpen={() => void openRecord(record)} />)}{nextCursor && <button className="button subtle full" disabled={loadingMore} onClick={() => void loadFeed(nextCursor)}>{loadingMore ? "Loading…" : "Load more"}</button>}</div> : feedUnavailable ? <div className="empty-state" role="status"><h2>No cached records for this view</h2><p>Connect to load records.</p></div> : <EmptyFeed filter={filter} onAdd={() => openAdd(filter === "urls" ? "url" : "note")} />}
			</main>
		</>}

		{view === "search" && <SearchScreen query={searchQuery} setQuery={setSearchQuery} allProjects={searchAllProjects} setAllProjects={setSearchAllProjects} type={searchType} setType={setSearchType} filters={visibleFilters} results={searchResults} searching={searching} onBack={() => setView("projects")} onSearch={() => void runSearch()} onOpen={(record) => void openRecord(record)} />}
		{view === "ai" && <AiScreen project={activeProject} allProjects={chatAllProjects} setAllProjects={setChatAllProjects} messages={chatMessages} query={chatQuery} setQuery={setChatQuery} chatting={chatting} listRef={chatList} olderPage={olderPage} olderLoading={olderLoading} olderError={olderError} onLoadOlder={() => void loadOlderMessages()} onHome={showAllRecords} onSend={() => void sendChat()} onHistory={() => void openHistory()} onNew={() => { if (chatBusy.current) return; chatSeq.current++; setChatMessages([]); setConversationId(""); resetOlderMessages(null); }} onOpen={(record) => void openRecord(record)} />}
		{view === "settings" && <SettingsScreen bootstrap={bootstrap} appearance={appearance} setAppearance={setAppearance} onBack={() => setView("projects")} onSave={async (data) => {
			if (!api) return;
			const epoch = sessionEpoch.current;
			const apiRef = api;
			try {
				const result = await apiRef.updateProfile(data);
				if (epoch !== sessionEpoch.current) return;
				setBootstrap((current) => (epoch === sessionEpoch.current && current) ? { ...current, user: { ...current.user, ...result.user } } : current);
			} catch (saveError) {
				if (epoch !== sessionEpoch.current) return;
				throw saveError;
			}
		}} onRefresh={async () => {
			if (!api) return;
			const epoch = sessionEpoch.current;
			const apiRef = api;
			const result = await apiRef.bootstrap();
			if (epoch !== sessionEpoch.current) return;
			if (result.offline) { setOffline(true); throw new Error("You are offline. Connect to refresh data."); }
			const projectId = result.value.projects.some((project) => project.id === activeProjectId) ? activeProjectId : result.value.projects[0]?.id || "";
			applyBootstrap(result.value);
			await loadFeed("", true, projectId);
		}} onSignOut={() => void signOut().catch((error) => setError(String(error)))} />}

		<BottomNav active={view} onProjects={() => setProjectDrawer(true)} onAdd={() => openAdd()} onAi={() => changeView("ai")} />

		<Sheet open={projectDrawer} title="Switch project" onClose={() => setProjectDrawer(false)}>{bootstrap.projects.map((project) => <button key={project.id} className="project-row" onClick={() => chooseProject(project.id)}><span className="project-icon" style={{ background: `${project.color}20`, color: project.color }}><Icon name="folder" /></span><span className="project-info"><strong>{project.name}</strong><small>{countTotal(project)} records · {project.counts.notes} notes · {project.counts.memories} memories · {project.counts.urls} URLs{project.counts.emails === undefined ? "" : ` · ${project.counts.emails} emails`}</small></span>{project.id === activeProjectId && <Icon name="check_circle" className="check" />}</button>)}</Sheet>

		<Sheet open={addDrawer} popover={addMode === "chooser"} title={addMode === "chooser" ? "Add to Streamient" : addMode === "note" ? noteDraft.id ? "Edit note" : "New note" : addMode === "url" ? "Save URL" : addMode === "email" ? "Import email" : addMode === "forward" ? "Forward email" : "Document"} onClose={() => { if (!saving && !noteSaving.current) void closeAdd(); }} wide={addMode === "note"}>
			{addMode === "chooser" && <div className="add-options">
				<button onClick={() => openAdd("note")}><span className="option-icon note"><Icon name="edit_note" /></span><span><strong>Note</strong></span><Icon name="chevron_right" /></button>
				<button onClick={() => openAdd("url")}><span className="option-icon url"><Icon name="link" /></span><span><strong>URL</strong></span><Icon name="chevron_right" /></button>
				<button onClick={() => openAdd("file")}><span className="option-icon file"><Icon name="upload_file" /></span><span><strong>Document</strong></span><Icon name="chevron_right" /></button>
				{forwardingAddress && <button onClick={() => setAddMode("forward")}><span className="option-icon note"><Icon name="mail" /></span><span><strong>Forward email</strong></span><Icon name="chevron_right" /></button>}
			</div>}
			{addMode === "forward" && forwardingAddress && <div className="form-group">
				<p>In your mail app, open the original message, tap <strong>Forward</strong>, and send it to this address.</p>
				<label htmlFor="project-forward-address">Forwarding address for {activeProject?.name}</label>
				<output id="project-forward-address" className="forward-address">{forwardingAddress}</output>
				<button className="button primary" onClick={async () => {
					try {
						await navigator.clipboard.writeText(forwardingAddress);
						void Swal.fire({ toast: true, title: "Address copied", timer: 1500, showConfirmButton: false });
					} catch {
						void Swal.fire({ title: "Copy the address manually", text: forwardingAddress });
					}
				}}><Icon name="content_copy" />Copy address</button>
			</div>}

			{addMode === "note" && <NoteForm draft={noteDraft} projects={bootstrap.projects} saving={saving} onChange={updateNoteDraft} onCancel={() => { if (!saving && !noteSaving.current) void closeAdd(); }} onSave={() => void saveNote()} />}
			{addMode === "note" && displayedShare.current && bootstrap.features.emails && <button className="button subtle" disabled={saving} type="button" onClick={() => { setEmailDraft({ subject: noteDraft.title, body: noteDraft.text, projectId: noteDraft.projectId }); setAddMode("email"); }}>Import as email</button>}
			{addMode === "email" && <EmailForm draft={emailDraft} projects={bootstrap.projects} available={bootstrap.features.emails} saving={saving} onChange={setEmailDraft} onCancel={() => { if (!saving) void closeAdd(); }} onSave={() => void saveEmail()} onUseNote={() => { fillSharedNote(emailDraft.subject, emailDraft.body, emailDraft.projectId); setAddMode("note"); }} />}
			{addMode === "url" && <UrlForm draft={urlDraft} projects={bootstrap.projects} saving={saving} onChange={setUrlDraft} onCancel={() => { if (!saving) void closeAdd(); }} onSave={() => void saveUrl()} />}
			{addMode === "file" && <FileForm draft={fileDraft} projects={bootstrap.projects} saving={saving} onChange={setFileDraft} onCancel={() => { if (!saving) void closeAdd(); }} onSave={() => void startFileUpload()} />}
		</Sheet>

		<Sheet open={!!detail || detailLoading} title={detail?.title || "Record"} onClose={closeDetail} wide>{detailLoading && !detail ? <RecordSkeleton /> : detail && <RecordView record={detail} onEdit={editDetail} />}</Sheet>
		<UploadTray open={uploadTray} uploads={uploads} onClose={() => setUploadTray(false)} onPause={(item) => { setUploads((current) => current.map((value) => value.localId === item.localId ? { ...value, paused: true, manualPause: true } : value)); uploadControllers.current.get(item.localId)?.abort(); }} onResume={(item) => void runUpload(item)} onCancel={(item) => cancelImport(item)} />
		<Sheet open={historyDrawer} title="AI history" onClose={closeHistory}>
			{historyLoading && <div role="status" className="empty-mini">Loading chat history…</div>}
			{historyError && <div className="empty-mini"><p role="alert">{historyError}</p><button className="button subtle" type="button" onClick={() => void openHistory()}>Retry</button></div>}
			{historySelectionError && <div className="empty-mini" role="alert">{historySelectionError}</div>}
			{conversations.map((conversation) => <button className="history-row" disabled={chatting || historySelection === conversation.conversation_id} key={conversation.conversation_id} onClick={() => void selectConversation(conversation)}><Icon name="chat_bubble" /><span><strong>{conversation.title}</strong><small>{new Date(conversation.timestamp).toLocaleDateString()}</small></span>{historySelection === conversation.conversation_id ? <i className="spinner dark" role="status" aria-label="Opening conversation" /> : <Icon name="chevron_right" />}</button>)}
			{!historyLoading && !historyError && !conversations.length && <div className="empty-mini">No previous conversations</div>}
		</Sheet>
	</div>;
}

function RecordRow({ record, onOpen }: { record: RecordSummary; onOpen: () => void }) {
	return <button className="record-row" onClick={onOpen}><span className={`record-type ${record.type}`}><Icon name={TYPE_ICONS[record.type]} /></span><span className="record-copy"><span className="record-meta"><span>{TYPE_LABELS[record.type]}</span><span>·</span><time>{relativeTime(record.updated_at)}</time></span><strong>{record.title}</strong><small>{record.excerpt || "No preview available"}</small>{record.type === "urls" && !!record.metadata.domain && <span className="domain"><Icon name="language" />{String(record.metadata.domain)}</span>}</span><Icon name="chevron_right" className="row-chevron" /></button>;
}

function RecordSkeleton() {
	return <div className="record-list skeleton-list">{[1, 2, 3, 4].map((item) => <div className="record-row" key={item}><span className="skeleton icon-skeleton" /><span className="record-copy"><span className="skeleton short" /><span className="skeleton title-skeleton" /><span className="skeleton" /></span></div>)}</div>;
}

function EmptyFeed({ filter, onAdd }: { filter: FeedFilter; onAdd: () => void }) {
	return <div className="empty-state"><span><Icon name={filter === "all" ? "inventory_2" : TYPE_ICONS[filter]} /></span><h2>No {filter === "all" ? "records" : filter} yet</h2><p>Add knowledge to this project and it will appear here.</p><button className="button primary" onClick={onAdd}><Icon name="add" /> Add your first</button></div>;
}

function ProjectSelect({ value, projects, onChange }: { value: string; projects: Project[]; onChange: (value: string) => void }) {
	return <div className="form-group"><label htmlFor="project-select">Project</label><select id="project-select" className="form-control" value={value} onChange={(event) => onChange(event.target.value)}>{projects.map((project) => <option value={project.id} key={project.id}>{project.name}</option>)}</select></div>;
}

function FormActions({ saving, onCancel, onSave, saveLabel }: { saving: boolean; onCancel: () => void; onSave: () => void; saveLabel: string }) {
	return <div className="form-actions"><button className="button subtle" type="button" onClick={onCancel}>Cancel</button><button className="button primary" type="button" onClick={onSave} disabled={saving}>{saving ? <span className="spinner" /> : null}{saving ? "Saving…" : saveLabel}</button></div>;
}

function NoteForm({ draft, projects, saving, onChange, onCancel, onSave }: { draft: NoteDraft; projects: Project[]; saving: boolean; onChange: (draft: NoteDraft) => void; onCancel: () => void; onSave: () => void }) {
	return <form onSubmit={(event) => { event.preventDefault(); onSave(); }}><fieldset className="note-fields" disabled={saving}><div className="form-group"><label htmlFor="note-title">Title</label><input id="note-title" className="form-control" value={draft.title} onChange={(event) => onChange({ ...draft, title: event.target.value })} /></div><ProjectSelect value={draft.projectId} projects={projects} onChange={(projectId) => onChange({ ...draft, projectId })} /><div className="form-group"><label>Content</label><RichTextEditor disabled={saving} value={draft.content?.trim() ? draft.content : plainTextToEditorHtml(draft.text)} onChange={(content, text) => onChange({ ...draft, content, text })} /></div><div className="form-group"><label htmlFor="note-tags">Tags <small>Use commas to separate tags. Put tags that contain commas in double quotes.</small></label><input id="note-tags" className="form-control" value={draft.tags} onChange={(event) => onChange({ ...draft, tags: event.target.value })} /></div></fieldset><FormActions saving={saving} onCancel={onCancel} onSave={onSave} saveLabel={draft.id ? "Save changes" : "Save note"} /></form>;
}

function UrlForm({ draft, projects, saving, onChange, onCancel, onSave }: { draft: { url: string; title: string; projectId: string }; projects: Project[]; saving: boolean; onChange: (draft: { url: string; title: string; projectId: string }) => void; onCancel: () => void; onSave: () => void }) {
	return <form onSubmit={(event) => { event.preventDefault(); onSave(); }}><div className="form-group"><label htmlFor="url-value">URL</label><input id="url-value" className="form-control" type="url" required value={draft.url} onChange={(event) => onChange({ ...draft, url: event.target.value })} /></div><div className="form-group"><label htmlFor="url-title">Title <small>optional</small></label><input id="url-title" className="form-control" value={draft.title} onChange={(event) => onChange({ ...draft, title: event.target.value })} /></div><ProjectSelect value={draft.projectId} projects={projects} onChange={(projectId) => onChange({ ...draft, projectId })} /><FormActions saving={saving} onCancel={onCancel} onSave={onSave} saveLabel="Save URL" /></form>;
}

function EmailForm({ draft, projects, available, saving, onChange, onCancel, onSave, onUseNote }: { draft: EmailDraft; projects: Project[]; available: boolean; saving: boolean; onChange: (draft: EmailDraft) => void; onCancel: () => void; onSave: () => void; onUseNote: () => void }) {
	return <form onSubmit={(event) => { event.preventDefault(); if (available && !saving) onSave(); }}>
		{draft.file ? <p>{draft.file.name}</p> : <>
			<div className="form-group"><label htmlFor="email-subject">Subject</label><input id="email-subject" className="form-control" value={draft.subject} onChange={(event) => onChange({ ...draft, subject: event.target.value })} /></div>
			<div className="form-group"><label htmlFor="email-body">Body</label><textarea id="email-body" className="form-control" rows={6} value={draft.body} onChange={(event) => onChange({ ...draft, body: event.target.value })} /></div>
			<button className="button subtle" disabled={saving} type="button" onClick={onUseNote}>Use as note</button>
		</>}
		<ProjectSelect value={draft.projectId} projects={projects} onChange={(projectId) => onChange({ ...draft, projectId })} />
		{available ? <FormActions saving={saving} onCancel={onCancel} onSave={onSave} saveLabel="Import email" /> : <><p>Email import is unavailable on this account.</p><button className="button subtle" type="button" onClick={onCancel}>Cancel</button></>}
	</form>;
}

function FileForm({ draft, projects, saving, onChange, onCancel, onSave }: { draft: { source: UploadSource | null; name: string; mimeType: string; projectId: string }; projects: Project[]; saving: boolean; onChange: (draft: { source: UploadSource | null; name: string; mimeType: string; projectId: string }) => void; onCancel: () => void; onSave: () => void }) {
	return <form onSubmit={(event) => { event.preventDefault(); onSave(); }}>{draft.source ? <div className="selected-file"><span><Icon name="description" /></span><div><strong>{draft.name}</strong><small>{draft.source instanceof Blob ? `${(draft.source.size / 1_000_000).toFixed(1)} MB` : draft.mimeType}</small></div><button type="button" className="icon-button" onClick={() => onChange({ ...draft, source: null, name: "", mimeType: "" })}><Icon name="close" /></button></div> : <label className="file-picker"><Icon name="upload_file" /><strong>Choose a document</strong><small>Any supported size. Uploads resume automatically.</small><input type="file" onChange={(event) => { const file = event.target.files?.[0]; if (file) onChange({ ...draft, source: file, name: file.name, mimeType: file.type || "application/octet-stream" }); }} /></label>}<ProjectSelect value={draft.projectId} projects={projects} onChange={(projectId) => onChange({ ...draft, projectId })} /><div className="privacy-note"><Icon name="verified_user" /><span>Transferred in 4 MB integrity-checked chunks. The complete file is never loaded into app memory.</span></div><FormActions saving={saving} onCancel={onCancel} onSave={onSave} saveLabel="Start import" /></form>;
}

function RecordView({ record, onEdit }: { record: RecordDetail; onEdit: () => void }) {
	return <article className="record-view"><div className="record-view-meta"><span className={`record-type ${record.type}`}><Icon name={TYPE_ICONS[record.type]} /></span><span>{TYPE_LABELS[record.type]} · Updated {new Date(record.updated_at).toLocaleString()}</span>{record.type === "notes" && record.metadata.editable === true && <button className="button small" onClick={onEdit}><Icon name="edit" /> Edit</button>}</div>{record.type === "notes" && record.metadata.editable === false && <p>This note syncs with Obsidian. Edit it in Obsidian or in the Streamient web app.</p>}{record.type === "urls" && !!record.metadata.url && <a className="external-url" href={String(record.metadata.url)} target="_blank" rel="noreferrer"><Icon name="open_in_new" />{String(record.metadata.url)}</a>}<div className="rich-content" dangerouslySetInnerHTML={{ __html: DOMPurify.sanitize(record.content || plainTextToEditorHtml(record.text_content)) }} /></article>;
}

function SearchScreen(props: { query: string; setQuery: (value: string) => void; allProjects: boolean; setAllProjects: (value: boolean) => void; type: FeedFilter; setType: (value: FeedFilter) => void; filters: typeof FILTERS; results: RecordSummary[]; searching: boolean; onBack: () => void; onSearch: () => void; onOpen: (record: RecordSummary) => void }) {
	return <><header className="top-bar search-bar"><button aria-label="Back to records" className="icon-button" onClick={props.onBack} type="button"><Icon name="arrow_back" /></button><form onSubmit={(event) => { event.preventDefault(); props.onSearch(); }}><Icon name="search" /><label className="sr-only" htmlFor="global-search">Search</label><input id="global-search" autoFocus value={props.query} onChange={(event) => props.setQuery(event.target.value)} /><button aria-label="Clear search" type="button" className="clear-search" onClick={() => props.setQuery("")}><Icon name="cancel" /></button></form></header><main className="content search-content"><div className="search-options"><label><input type="checkbox" checked={props.allProjects} onChange={(event) => props.setAllProjects(event.target.checked)} /><span>All projects</span></label><select className="form-control" value={props.type} onChange={(event) => props.setType(event.target.value as FeedFilter)}>{props.filters.map((item) => <option value={item.value} key={item.value}>{item.label}</option>)}</select></div>{props.searching ? <RecordSkeleton /> : props.results.length ? <div className="record-list">{props.results.map((record) => <RecordRow key={record.key} record={record} onOpen={() => props.onOpen(record)} />)}</div> : <div className="search-prompt"><Icon name="manage_search" /><h1>Search your knowledge</h1><p>Find notes, memories, URLs, and email across Streamient.</p></div>}</main></>;
}

function AiScreen(props: { project: Project | null; allProjects: boolean; setAllProjects: (value: boolean) => void; messages: ChatMessage[]; query: string; setQuery: (value: string) => void; chatting: boolean; listRef: Ref<HTMLDivElement>; olderPage: number | null; olderLoading: boolean; olderError: string; onLoadOlder: () => void; onHome: () => void; onSend: () => void; onHistory: () => void; onNew: () => void; onOpen: (record: SearchResult) => void }) {
	return <><header className="top-bar"><div className="ai-title"><BrandHomeButton onClick={props.onHome} /><div><small>Streamient</small><strong>AI Assistant</strong></div></div><div className="top-actions"><button aria-label="Chat history" disabled={props.chatting} className="icon-button" onClick={props.onHistory} type="button"><Icon name="history" /></button><button aria-label="New chat" disabled={props.chatting} className="icon-button" onClick={props.onNew} type="button"><Icon name="add_comment" /></button></div></header><main className="content ai-content"><label className="scope-toggle"><Icon name="folder" /><span>{props.allProjects ? "All projects" : props.project?.name}</span><input type="checkbox" checked={props.allProjects} onChange={(event) => props.setAllProjects(event.target.checked)} /><small>All</small></label>{props.olderPage !== null && <div className="empty-mini">{props.olderError && <p role="alert">{props.olderError}</p>}<button className="button subtle" type="button" onClick={props.onLoadOlder} disabled={props.olderLoading || props.chatting}>{props.olderLoading ? "Loading older messages…" : "Load older messages"}</button></div>}{props.messages.length ? <div className="chat-list" ref={props.listRef}>{props.messages.map((message, index) => <div className={`chat-message ${message.role}`} key={message.id ?? index}>{message.role === "assistant" && <span className="ai-avatar"><Icon name="auto_awesome" /></span>}<div><div className="chat-bubble" dangerouslySetInnerHTML={message.role === "assistant" ? markdown(message.message || (props.chatting ? "Thinking…" : "")) : { __html: DOMPurify.sanitize(message.message) }} />{!!message.sources?.length && <div className="chat-sources"><strong>Sources</strong>{message.sources.slice(0, 4).map((source) => <button type="button" key={source.key} onClick={() => props.onOpen(source)}><Icon name={TYPE_ICONS[source.type]} />{source.title}</button>)}</div>}</div></div>)}</div> : <div className="ai-welcome"><span><Icon name="auto_awesome" /></span><h1>Ask your knowledge</h1><p>Get answers grounded in everything saved to Streamient.</p><div className="suggestions">{["Summarize what changed recently", "Find decisions about our roadmap", "What should I follow up on?"].map((value) => <button key={value} onClick={() => props.setQuery(value)}>{value}<Icon name="north_east" /></button>)}</div></div>}</main><form className="chat-composer" onSubmit={(event) => { event.preventDefault(); props.onSend(); }}><label className="sr-only" htmlFor="chat-query">Ask Streamient</label><textarea id="chat-query" rows={1} value={props.query} onChange={(event) => props.setQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); props.onSend(); } }} /><button aria-label="Send message" disabled={!props.query.trim() || props.chatting}><Icon name="arrow_upward" /></button></form></>;
}

function SettingsScreen({ bootstrap, appearance, setAppearance, onBack, onSave, onRefresh, onSignOut }: { bootstrap: BootstrapResponse; appearance: string; setAppearance: (value: string) => void; onBack: () => void; onSave: (data: { name: string; timezone: string; time_format: string }) => Promise<void>; onRefresh: () => Promise<void>; onSignOut: () => void }) {
	const [name, setName] = useState(bootstrap.user.name);
	const [timezone, setTimezone] = useState(bootstrap.user.timezone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC");
	const [timeFormat, setTimeFormat] = useState(bootstrap.user.time_format || "12-hour");
	const [busy, setBusy] = useState(false);
	const [refreshing, setRefreshing] = useState(false);
	const refreshBusy = useRef(false);
	return <><header className="top-bar"><button aria-label="Back to records" className="icon-button" onClick={onBack} type="button"><Icon name="arrow_back" /></button><h1>Settings</h1><span className="top-spacer" /></header><main className="content settings-content"><section className="profile-card"><span className="large-avatar">{initials(bootstrap.user.name)}</span><div><strong>{bootstrap.user.name}</strong><small>{bootstrap.user.email}</small></div></section><section className="settings-section"><h2>Profile</h2><div className="form-group"><label htmlFor="settings-name">Name</label><input id="settings-name" className="form-control" value={name} onChange={(event) => setName(event.target.value)} /></div><div className="form-group"><label htmlFor="settings-timezone">Timezone</label><input id="settings-timezone" className="form-control" value={timezone} onChange={(event) => setTimezone(event.target.value)} /></div><div className="form-group"><label htmlFor="settings-time-format">Time format</label><select id="settings-time-format" className="form-control" value={timeFormat} onChange={(event) => setTimeFormat(event.target.value as "12-hour" | "24-hour")}><option value="12-hour">12-hour</option><option value="24-hour">24-hour</option></select></div><button className="button primary settings-save" disabled={busy} onClick={async () => { setBusy(true); try { await onSave({ name, timezone, time_format: timeFormat }); } catch (error) { void Swal.fire({ icon: "error", title: "Profile not saved", text: String(error) }); } finally { setBusy(false); } }}>Save profile</button></section><section className="settings-section"><h2>Appearance</h2><div className="segmented">{["system", "light", "dark"].map((value) => <button className={appearance === value ? "active" : ""} key={value} onClick={() => setAppearance(value)}><Icon name={value === "system" ? "devices" : value === "light" ? "light_mode" : "dark_mode"} />{value[0].toUpperCase() + value.slice(1)}</button>)}</div></section><section className="settings-section"><h2>Connection</h2><button className="settings-row button-row" disabled={refreshing} onClick={async () => { if (refreshBusy.current) return; refreshBusy.current = true; setRefreshing(true); try { await onRefresh(); } catch (error) { void Swal.fire({ icon: "error", title: "Refresh failed", text: String(error) }); } finally { refreshBusy.current = false; setRefreshing(false); } }}><Icon name="sync" /><span><strong>{refreshing ? "Refreshing data…" : "Refresh data"}</strong><small>Sync projects and records now</small></span><Icon name="chevron_right" /></button></section><section className="settings-section"><h2>About</h2><a className="settings-row" href="https://streamient.com/support" target="_blank" rel="noreferrer"><span><strong>Support</strong></span><Icon name="open_in_new" /></a><a className="settings-row" href="https://streamient.com/privacy" target="_blank" rel="noreferrer"><span><strong>Privacy</strong></span><Icon name="open_in_new" /></a><div className="settings-row"><span><strong>Version</strong></span><small>{APP_VERSION}</small></div></section><button className="button danger full" onClick={onSignOut}><Icon name="logout" /> Sign out</button><footer aria-label="Other apps" className="settings-family"><small>Built by the team behind:</small><ul>{FAMILY_APPS.map((app) => <li key={app.name}><a href={app.href} onClick={openExternal} rel="noreferrer" target="_blank">{app.name}</a><span> - {app.description}</span></li>)}</ul></footer></main></>;
}

function UploadTray({ open, uploads, onClose, onPause, onResume, onCancel }: { open: boolean; uploads: UploadUi[]; onClose: () => void; onPause: (item: UploadUi) => void; onResume: (item: UploadUi) => void; onCancel: (item: UploadUi) => void }) {
	return <Sheet open={open} title="Imports" onClose={onClose}>{uploads.length ? uploads.map((item) => { const progress = item.session.upload_length ? Math.round(item.session.upload_offset / item.session.upload_length * 100) : 0; return <div className="upload-row" key={item.localId}><span className="upload-file-icon"><Icon name="description" /></span><div className="upload-info"><strong>{item.name}</strong><small>{item.session.state === "processing" ? (item.paused ? "Status check paused" : "Processing content…") : item.session.state === "complete" ? "Import complete · cleanup pending" : item.session.state === "canceled" ? "Canceled · cleanup pending" : item.session.state === "failed" ? item.session.error || "Import failed" : item.paused ? `Paused at ${progress}%` : `Uploading · ${progress}%`}</small><div className="progress"><span style={{ width: `${item.session.state === "processing" || item.session.state === "complete" ? 100 : progress}%` }} /></div></div><div className="upload-actions">{item.session.state === "uploading" && !item.paused && <button className="icon-button" onClick={() => onPause(item)}><Icon name="pause" /></button>}{((["uploading", "processing"].includes(item.session.state) && item.paused) || item.session.state === "failed") && <button aria-label={item.session.state === "failed" ? "Retry import" : "Resume import"} className="icon-button" onClick={() => onResume(item)}><Icon name="play_arrow" /></button>}{["uploading", "failed", "canceled", "complete"].includes(item.session.state) && <button aria-label={["complete", "canceled"].includes(item.session.state) ? "Retry file cleanup" : "Cancel import"} className="icon-button" onClick={() => onCancel(item)}><Icon name="close" /></button>}</div></div>; }) : <div className="empty-mini">No document imports</div>}</Sheet>;
}

import { App as NativeApp } from "@capacitor/app";
import { Capacitor, registerPlugin, type PluginListenerHandle } from "@capacitor/core";
import { getStoredJson, removeStoredValue } from "./secureStorage";
import type { SharePayload } from "../types";

const PENDING_SHARE_KEY = "pending_share";
const LEGACY_SHARE = "legacy-storage";

const NativeShares = registerPlugin<{
	getPendingShares(): Promise<{ shares: SharePayload[] }>;
	acknowledgeShare(options: { id: string }): Promise<void>;
	addListener(eventName: "shareAvailable", handler: (event: { error?: string }) => void): Promise<PluginListenerHandle>;
}>("StreamientFileReader");

export async function loadPendingShares() {
	const legacy = await getStoredJson<Omit<SharePayload, "id">>(PENDING_SHARE_KEY);
	const shares = Capacitor.isNativePlatform() ? (await NativeShares.getPendingShares()).shares : [];
	return legacy ? [{ ...legacy, id: LEGACY_SHARE }, ...shares] : shares;
}

export async function acknowledgeShare(id: string) {
	if (id === LEGACY_SHARE) await removeStoredValue(PENDING_SHARE_KEY);
	else await NativeShares.acknowledgeShare({ id });
}

export async function listenForShares(refresh: () => void, onError: (message: string) => void) {
	if (!Capacitor.isNativePlatform()) return () => undefined;
	const handles: PluginListenerHandle[] = [];
	const remove = () => { for (const handle of handles) void handle.remove().catch(console.error); };
	try {
		handles.push(await NativeApp.addListener("appStateChange", ({ isActive }) => { if (isActive) refresh(); }));
		if (Capacitor.getPlatform() === "android") handles.push(await NativeShares.addListener("shareAvailable", ({ error }) => { if (error) onError(error); else refresh(); }));
		refresh();
		return remove;
	} catch (error) {
		remove();
		throw error;
	}
}

function httpUrl(text: string) {
	if (!text || /\s/.test(text)) return "";
	try {
		const url = new URL(text);
		return url.protocol === "http:" || url.protocol === "https:" ? text : "";
	} catch {
		return "";
	}
}

export function sharedContent(share: SharePayload) {
	const [file] = share.files;
	const body = [...new Set(share.texts)].join("\n");
	const [first, second, ...rest] = body.trim().split(/\r?\n/);
	const url = (share.links || []).map(httpUrl).find(Boolean) || httpUrl(body.trim())
		|| (!rest.length && first === share.title ? httpUrl(second?.trim() || "") : "");
	if (file) {
		const mimeType = file.mimeType.toLowerCase().split(";")[0].trim();
		const isEmail = /\.eml$/i.test(file.name) || ["message/rfc822", "application/eml", "application/x-eml"].includes(mimeType);
		if (isEmail) return { kind: "email" as const, file, subject: "", body: "" };
		return { kind: "file" as const, file };
	}
	if (url) return { kind: "url" as const, url, title: share.title };
	const emailText = body.match(/^Subject:[ \t]*([^\r\n]*)\r?\n([\s\S]*)$/i);
	if (emailText) return { kind: "email" as const, subject: emailText[1].trim() || share.subject || "", body: emailText[2].trimStart() };
	if (share.subject || share.email) return { kind: "email" as const, subject: share.subject || "", body };
	return { kind: "note" as const, title: share.title, body };
}

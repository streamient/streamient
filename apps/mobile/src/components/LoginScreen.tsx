import { useState, type FormEvent } from "react";
import type { ServerOption } from "../types";
import { HOSTED_SERVERS, serverOption } from "../lib/config";
import { Icon } from "./Icon";

const regions = [{ key: "us", label: "United States" }, { key: "eu", label: "Europe" }] as const;

export function LoginScreen({ initialServer, loading, error, onLogin, onCancel }: { initialServer: ServerOption; loading: boolean; error: string; onLogin: (server: ServerOption) => void; onCancel: (() => void) | null }) {
	const rememberedCustomServer = !Object.values(HOSTED_SERVERS).some((server) => server.baseUrl === initialServer.baseUrl);
	const [region, setRegion] = useState<keyof typeof HOSTED_SERVERS>(initialServer.baseUrl === HOSTED_SERVERS.eu.baseUrl ? "eu" : "us");
	const [advancedOpen, setAdvancedOpen] = useState(rememberedCustomServer);
	const [customUrl, setCustomUrl] = useState(rememberedCustomServer ? initialServer.baseUrl : "");
	const [validationError, setValidationError] = useState("");
	const submit = (event: FormEvent<HTMLFormElement>) => {
		event.preventDefault();
		if (loading) return;
		try {
			setValidationError("");
			onLogin(advancedOpen ? serverOption(customUrl) : HOSTED_SERVERS[region]);
		} catch (serverError) {
			setValidationError(serverError instanceof Error ? serverError.message : "Enter a valid server URL");
		}
	};

	return (
		<main className="login-screen">
			<div className="login-orbit login-orbit-one" aria-hidden="true" />
			<div className="login-orbit login-orbit-two" aria-hidden="true" />

			<section className="login-card">
				<div className="login-brand"><span className="brand-mark">S</span><strong>Streamient</strong></div>
				<span className="login-eyebrow">Your knowledge, in motion</span>
				<h1>Everything you know. Wherever you go.</h1>
				<p className="login-intro">Your projects, notes, memories, URLs, email, and AI—together on your phone.</p>

				{error || validationError ? <div className="inline-error" role="alert"><Icon name="error" /><span>{error || validationError}</span></div> : null}

				<form onSubmit={submit}>
					<fieldset className="login-regions" disabled={loading}>
						<legend>Choose your Streamient server</legend>
						{regions.map(({ key, label }) => <label className="login-region" key={key}>
							<input checked={region === key} name="region" onChange={() => setRegion(key)} onClick={() => { setAdvancedOpen(false); setValidationError(""); }} type="radio" value={key} />
							<span>{label}</span>
						</label>)}
					</fieldset>

					<button aria-controls="login-custom-server" aria-expanded={advancedOpen} className="login-advanced-toggle" disabled={loading} onClick={() => { setAdvancedOpen(!advancedOpen); setValidationError(""); }} type="button">
						<span>Advanced</span>
						<Icon name={advancedOpen ? "expand_less" : "expand_more"} />
					</button>

					<div className="login-custom-server" hidden={!advancedOpen} id="login-custom-server">
						<label htmlFor="server-url">Custom server URL</label>
						<input autoCapitalize="none" autoComplete="url" autoCorrect="off" disabled={!advancedOpen || loading} id="server-url" inputMode="url" onChange={(event) => { setCustomUrl(event.target.value); setValidationError(""); }} required={advancedOpen} spellCheck={false} type="url" value={customUrl} />
						<small>HTTPS is required except during local development.</small>
					</div>

					<button className="login-cloud-button" disabled={loading} type="submit">
						<span className="login-cloud-icon"><Icon className={loading ? "login-spinner-icon" : ""} name={loading ? "progress_activity" : "login"} /></span>
						<strong>{loading ? "Connecting…" : "Sign in"}</strong>
						<Icon name="arrow_forward" />
					</button>
					{loading && onCancel ? <button className="login-advanced-toggle login-cancel-button" onClick={onCancel} type="button">Cancel sign-in</button> : null}
				</form>

				<p className="login-security"><Icon name="lock" /><span>Secure sign-in with OAuth PKCE</span></p>
			</section>
		</main>
	);
}

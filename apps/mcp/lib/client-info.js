// Never carry initialize metadata across stateless requests. User-agent
// families are diagnostic hints only. Do not forward them as an identity.
export function clientInfo({ claims, version, userAgent } = {}) {
	const registered = claims?.client_name || claims?.client_id;
	if (typeof registered === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._()-]{0,63}$/.test(registered)) {
		return { client: registered, client_source: 'oauth' };
	}
	if (typeof version?.name === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9 ._()-]{0,47}$/.test(version.name)) {
		const release = typeof version.version === 'string' && /^[0-9][a-zA-Z0-9.-]{0,19}$/.test(version.version) ? version.version : '?';
		return { client: `${version.name}/${release}`, client_source: 'reported' };
	}
	const family = /^(codex(?:_cli_rs|-cli)?|claude(?:-code|-ai)?|chatgpt|cursor|streamient-cli|vscode)(?:\/|\s|$)/i.exec(userAgent || '')?.[1];
	return { client: 'unknown', client_source: 'unknown', client_hint: family?.toLowerCase() };
}

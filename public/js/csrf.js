(function () {
	const token = document.querySelector('meta[name="csrf-token"]');
	if (!token?.content) return;
	const nativeFetch = window.fetch;
	window.fetch = async function (input, init) {
		const request = input instanceof Request ? input : null;
		const url = new URL(request ? request.url : input, window.location.href);
		const method = String(init?.method || request?.method || 'GET').toUpperCase();
		if (url.origin !== window.location.origin) return nativeFetch.call(this, input, init);
		if (!['GET', 'HEAD', 'OPTIONS'].includes(method)) {
			if (token.signupRefresh) await token.signupRefresh;
			if (token.signupError && url.pathname.startsWith('/api/')) throw token.signupError;
			const headers = new Headers(init?.headers || request?.headers);
			headers.set('X-CSRF-Token', token.content);
			init = { ...init, headers };
		}
		const sentToken = token.content;
		const response = await nativeFetch.call(this, input, init);
		// A late login error from the provisional session must not redirect the confirmed tab.
		if (sentToken !== token.content && (response.status === 401 || (response.redirected && new URL(response.url).pathname.startsWith('/login')))) {
			throw Object.assign(new Error('Your sign-in changed. Please try again.'), { code: 'signup_reauth' });
		}
		return response;
	};
})();

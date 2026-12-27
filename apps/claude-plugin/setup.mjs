import { setTimeout as sleep } from 'node:timers/promises';
import { login } from './login.mjs';
import { directory } from './hooks/claude.mjs';
import { privateDirectory } from './hooks/local.mjs';
import { loadGrant, refreshGrant, refreshLeadTime } from './hooks/streamient.mjs';

async function renew(account, keepAlive) {
	const stop = new AbortController();
	const interrupt = () => stop.abort();
	const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
	for (const signal of signals) process.on(signal, interrupt);
	try {
		if (keepAlive) console.log('Streamient read-only renewal is running. Press Ctrl-C to stop.');
		while (!stop.signal.aborted) {
			// Let an in-flight rotation save its replacement before exiting.
			const grant = await refreshGrant(directory, account, AbortSignal.timeout(15000));
			if (!keepAlive) return;
			await sleep(Math.max(0, grant.expires - Date.now() - refreshLeadTime), undefined, { signal: stop.signal }).catch(error => {
				if (!stop.signal.aborted) throw error;
			});
		}
	} finally {
		for (const signal of signals) process.off(signal, interrupt);
	}
}

try {
	const [command, ...extra] = process.argv.slice(2);
	if (extra.length || !['login', 'renew', 'keep-alive'].includes(command)) {
		console.error('Usage: node setup.mjs <login|renew|keep-alive>');
		process.exitCode = 1;
	} else {
		if (command === 'login') await login({ directory, clientName: 'Streamient Claude Code local retrieval' });
		else {
			privateDirectory(directory);
			const { account } = loadGrant(directory);
			await renew(account, command === 'keep-alive');
		}
		if (command !== 'keep-alive') console.log('Streamient local read-only access is ready.');
	}
} catch {
	console.error('Streamient setup did not complete. Run setup.mjs login if the grant was revoked or can no longer be renewed.');
	process.exitCode = 1;
}

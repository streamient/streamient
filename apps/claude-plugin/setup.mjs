import { login } from './login.mjs';
import { directory } from './hooks/claude.mjs';
import { privateDirectory } from './hooks/local.mjs';
import { loadGrant, refreshGrant } from './hooks/streamient.mjs';

try {
	const [command, ...extra] = process.argv.slice(2);
	if (extra.length || !['login', 'renew'].includes(command)) {
		console.error('Usage: node setup.mjs <login|renew>');
		process.exitCode = 1;
	} else {
		if (command === 'login') await login({ directory, clientName: 'Streamient Claude Code local retrieval' });
		else {
			privateDirectory(directory);
			await refreshGrant(directory, loadGrant(directory).account, AbortSignal.timeout(15000));
		}
		console.log('Streamient local read-only access is ready.');
	}
} catch {
	console.error('Streamient setup did not complete. Check consent and run setup.mjs login if access expired or was revoked.');
	process.exitCode = 1;
}

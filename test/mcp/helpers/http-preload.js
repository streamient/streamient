// Launch the actual HTTP entrypoint on an ephemeral loopback port with
// hosted infrastructure disconnected. Tool-level limit tests run separately.
import { registerHooks } from 'node:module';
import { Server } from 'node:http';

registerHooks({
	load(url, context, next) {
		if (url === new URL('../../../db.js', import.meta.url).href) {
			return { shortCircuit: true, format: 'module', source: 'export default {}; export async function connectDB() {}' };
		}
		if (url === new URL('../../../modules/cache.js', import.meta.url).href) {
			return { shortCircuit: true, format: 'module', source: 'export function getRateLimitStore() {} export function getCache() {} export function getMongoCoordinator() {}' };
		}
		return next(url, context);
	},
});

const listen = Server.prototype.listen;
Server.prototype.listen = function () {
	return listen.call(this, 0, '127.0.0.1', () => process.send(this.address().port));
};

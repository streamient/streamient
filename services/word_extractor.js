import { parentPort, workerData } from 'node:worker_threads';
import mammoth from 'mammoth';
import { load } from 'cheerio';

function limitHtml(html, limit) {
	if (html.length <= limit) return { html, truncated: false };

	// Mammoth escapes angle brackets and ampersands in text and attributes.
	// Drop any incomplete tag, entity, or surrogate pair at the cutoff.
	let prefix = html.slice(0, limit);
	const openTag = prefix.lastIndexOf('<');
	const entity = prefix.lastIndexOf('&');
	if (openTag > prefix.lastIndexOf('>')) prefix = prefix.slice(0, openTag);
	else if (entity > Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('>'))) prefix = prefix.slice(0, entity);
	else if (/[\uD800-\uDBFF]$/.test(prefix)) prefix = prefix.slice(0, -1);
	return { html: load(prefix, {}, false).html(), truncated: true };
}

const result = await mammoth.convertToHtml({ path: workerData.filePath });
parentPort.postMessage(limitHtml(result.value || '', workerData.limit));

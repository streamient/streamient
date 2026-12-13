import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { slimSearchResults } from '../../apps/mcp/tools/search-results.js';
import { mcpJson } from '../../apps/mcp/tools/output.js';

function assertNoRawBodyFields(value) {
	if (Array.isArray(value)) {
		for (const item of value) assertNoRawBodyFields(item);
		return;
	}
	if (!value || typeof value !== 'object') return;
	for (const field of ['content', 'text_content', 'attachment_text_content']) {
		assert.equal(value[field], undefined, `raw body field leaked: ${field}`);
	}
	for (const nested of Object.values(value)) assertNoRawBodyFields(nested);
}

describe('MCP Search Results', () => {
	it('slims a single Typesense collection response', () => {
		const result = slimSearchResults({
			facet_counts: [],
			found: 1,
			hits: [
				{
					document: { id: 'note-1', title: 'Note 1', text_content: 'Useful body text' },
					highlight: {},
					highlights: [],
					text_match_info: { score: '123' },
					vector_distance: 0.12,
				},
			],
			out_of: 9,
			page: 1,
			request_params: { q: 'test' },
			search_cutoff: false,
			search_time_ms: 3,
		});

		assert.deepEqual(result, {
			found: 1,
			out_of: 9,
			page: 1,
			has_more: false,
			hits: [{ id: 'note-1', title: 'Note 1', excerpt: 'Useful body text', score: '123' }],
		});
	});

	it('slims multi-collection Typesense responses', () => {
		const result = slimSearchResults({
			notes: {
				found: 1,
				hits: [{ document: { id: 'note-1', title: 'Note 1', text_content: 'Note excerpt' }, vector_distance: 0.12 }],
				out_of: 2,
				page: 1,
				request_params: { q: 'test' },
			},
			memory: {
				found: 0,
				hits: [],
				out_of: 0,
				page: 1,
				request_params: { q: 'test' },
			},
		});

		assert.deepEqual(result, {
			notes: {
				found: 1,
				out_of: 2,
				page: 1,
				has_more: false,
				hits: [{ id: 'note-1', title: 'Note 1', excerpt: 'Note excerpt', read_tool: 'read_note' }],
			},
			memory: {
				found: 0,
				out_of: 0,
				page: 1,
				has_more: false,
				hits: [],
			},
		});
	});

	it('preserves simple array results from non-Typesense mocks', () => {
		const result = slimSearchResults([{ id: 'raw-1', title: 'Raw 1' }]);
		assert.deepEqual(result, [{ id: 'raw-1', title: 'Raw 1' }]);
	});

	it('adds bounded excerpts to raw search result arrays', () => {
		const result = slimSearchResults([
			{
				id: 'memory-1',
				title: 'Memory 1',
				content: `${'a'.repeat(1300)} tail`,
				attachment_text_content: 'raw attachment must be removed',
			},
		], { type: 'memory' });

		assert.equal(result[0].content, undefined);
		assert.equal(result[0].text_content, undefined);
		assert.equal(result[0].attachment_text_content, undefined);
		assert.equal(result[0].excerpt.length, 400);
		assert.equal(result[0].excerpt.endsWith('...'), true);
		assert.equal(result[0].read_tool, 'read_memory');
	});

	it('keeps excerpts but strips raw body fields from nested search output', () => {
		const result = slimSearchResults({
			notes: {
				found: 1,
				hits: [{ document: { id: 'note-1', title: 'Note 1', content: 'raw html', text_content: 'Note excerpt' } }],
			},
			emails: {
				found: 1,
				hits: [{
					document: {
						id: 'email-1',
						subject: 'Email 1',
						text_content: 'Email excerpt',
						attachment_text_content: 'Attachment excerpt',
					},
				}],
			},
		});

		assert.equal(result.notes.hits[0].excerpt, 'Note excerpt');
		assert.equal(result.emails.hits[0].excerpt, 'Email excerpt');
		assertNoRawBodyFields(result);
	});

	it('keeps read identifiers, excerpts and paging, and drops UI metadata', () => {
		const result = mcpJson(slimSearchResults({
			pages: {
				found: 15,
				page: 2,
				has_more: true,
				hits: [{
					document: { source_id: 'opaque/id', id: 'chunk', title: 'Page', parent_url_id: 'parent', match_offset: 1701, actions: ['move'], ticket: 'secret', html: '<p>UI</p>', excerpt: 'Fallback' },
					highlight: { text_content: { snippet: 'Read <mark>this</mark> __kk_hl_start__section__kk_hl_end__.' } },
				}],
			},
			vault_files: {
				found: 15,
				page: 2,
				has_more: false,
				hits: [{ document: { source_id: 'file', id: 'chunk', path: 'test.pdf', match_offset: 0, excerpt: 'Indexed excerpt', text_content: 'Fallback' } }],
			},
		}, { perPage: 5 })).structuredContent.data;

		assert.equal(result.pages.has_more, true);
		assert.deepEqual(result.pages.hits[0], { id: 'opaque/id', parent_url_id: 'parent', title: 'Page', excerpt: 'Read this section.', read_tool: 'read_page', match_offset: 1701, read_args: { id: 'opaque/id', parent_url_id: 'parent', offset: 1701 } });
		assert.equal(result.vault_files.has_more, false);
		assert.deepEqual(result.vault_files.hits[0], { id: 'file', path: 'test.pdf', excerpt: 'Indexed excerpt', read_tool: 'read_vault_file', match_offset: 0, read_args: { id: 'file', offset: 0 } });
	});

	it('keeps an attachment match actionable without returning the extracted attachment body', () => {
		const hit = { document: { source_id: 'email', id: 'chunk', match_field: 'attachment_text_content', match_offset: 27, excerpt: 'Attachment match', attachment_text_content: 'Full attachment' } };
		const [result] = mcpJson(slimSearchResults([hit], { type: 'emails' })).structuredContent.data;
		assert.deepEqual(result, { id: 'email', excerpt: 'Attachment match', read_tool: 'read_email', match_field: 'attachment_text_content', match_offset: 27, read_args: { id: 'email', include_attachment_text: true, attachment_only: true, attachment_offset: 27 } });
		for (const retrievalVersion of [2, 3]) {
			const [legacy] = slimSearchResults([hit], { type: 'emails', retrievalVersion });
			assert.deepEqual(legacy.read_args, { id: 'email', include_attachment_text: true, attachment_offset: 27 });
		}
		assertNoRawBodyFields(result);
	});

	it('returns sanitized data only through structuredContent', () => {
		const result = mcpJson({ title: 'Compact', nested: { value: true } });

		assert.deepEqual(result.structuredContent, {
			data: { title: 'Compact', nested: { value: true } },
		});
		assert.deepEqual(result.content, []);
	});

	it('slims grouped Typesense responses to source documents', () => {
		const result = slimSearchResults({
			found: 1,
			grouped_hits: [
				{
					group_key: ['note-1'],
					hits: [
						{
							document: { id: 'note-1_chunk_1', source_id: 'note-1', title: 'Note 1', text_content: 'Chunk body' },
							vector_distance: 0.12,
						},
					],
				},
			],
			out_of: 2,
			page: 1,
		});

		assert.deepEqual(result, {
			found: 1,
			out_of: 2,
			page: 1,
			has_more: false,
			hits: [{ id: 'note-1', title: 'Note 1', excerpt: 'Chunk body' }],
		});
	});
});

it('preserves plain angle syntax and generics alongside paired markup and highlights', () => {
	const syntax = 'List<A> Vec<T> Map<string, Array<number>> x<y && a>b <dev@example.org> <flag>';
	const [result] = slimSearchResults([{ text_content: `<p><strong>Test</strong> <mark>this</mark></p><div class="code">${syntax}<br />done</div>` }]);
	assert.equal(result.excerpt, `Test this ${syntax} done`);
});

it('bounds large metadata in older search responses without truncating read identifiers', () => {
	const long = 'a'.repeat(5000);
	const [url] = slimSearchResults([{ id: long, description: long, title: long, tags: ['api', long] }], { type: 'urls' });
	assert.equal(url.id, long);
	assert.equal(url.description.length, 400);
	assert.equal(url.title.length, 400);
	assert.equal(url.metadata_truncated, true);
	assert.deepEqual(url.tags, ['api']);
	const [email] = slimSearchResults([{ subject: long, to: Array(300).fill('person@example.com') }], { type: 'emails' });
	assert.equal(email.subject.length, 400);
	assert.ok(email.to.length <= 20);
});

it('keeps complete addresses, reports omitted ones, and gates URL read arguments on v4', () => {
	const url = 'https://example.org/'.padEnd(2048, 'x');
	const records = [{ id: 'url1', url, match_offset: 12700 }, { id: 'url2', url: url + 'y' }];
	for (const retrievalVersion of [0, 1, 2, 3, 4]) {
		const [first, second] = slimSearchResults(records, { type: 'urls', retrievalVersion });
		assert.equal(first.url, url);
		assert.equal(first.metadata_truncated, undefined);
		assert.deepEqual(first.read_args, retrievalVersion === 4 ? { id: 'url1', offset: 12700 } : undefined);
		assert.equal(second.url, undefined);
		assert.equal(second.metadata_truncated, true);
	}
});

it('preserves valid Unicode at preview and metadata boundaries', () => {
	const text = 'a'.repeat(396) + '🌈rest';
	const [hit] = slimSearchResults([{ title: text, text_content: text }], { type: 'urls' });
	assert.equal(hit.title, 'a'.repeat(396) + '...');
	assert.equal(hit.excerpt, hit.title);
	assert.equal(hit.metadata_truncated, true);
});

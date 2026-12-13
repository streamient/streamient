import matter from 'gray-matter';
import TurndownService from 'turndown';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

// Both sync sources supply data, never executable frontmatter.
export function parseFrontmatter(raw) {
	return matter(raw, { engines: { javascript: () => { throw new Error('Unsupported Markdown frontmatter language'); } } });
}

export function noteMarkdownBody(note) {
	return note.content ? turndown.turndown(note.content) : note.text_content || '';
}

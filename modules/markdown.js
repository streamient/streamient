import TurndownService from 'turndown';

const turndown = new TurndownService({ headingStyle: 'atx', codeBlockStyle: 'fenced' });

export function noteMarkdownBody(note) {
	return note.content ? turndown.turndown(note.content) : note.text_content || '';
}

import { load } from 'cheerio';

export function plainTextFromHtml(html) {
	if (!html) return '';
	const $ = load(String(html), {}, false);
	$('script,style').remove();
	$('br').replaceWith(' ');
	$('p,div,li,blockquote,pre,h1,h2,h3,h4,h5,h6,td,th').append(' ');
	return $.root().text().replace(/\s+/g, ' ').trim();
}

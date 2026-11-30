// Public route keys shared by server pageviews and browser navigation.
export const managaniPages = {
	'/dashboard': { feature: 'projects', section: 'overview' },
	'/notes': { feature: 'notes', section: 'list' },
	'/memories': { feature: 'memories', section: 'list' },
	'/urls': { feature: 'urls', section: 'list' },
	'/emails': { feature: 'emails', section: 'list' },
	'/search': { feature: 'search', section: 'results' },
	'/graph': { feature: 'graph', section: 'graph' },
	'/trash': { feature: 'trash', section: 'trash' },
	'/news': { feature: 'news', section: 'news' },
	'/settings/subscription': { feature: 'billing', section: 'subscription' },
};

for (const tab of ['profile', 'security', 'team', 'tokens', 'byo-ai', 'white-label', 'typesense', 'usage', 'export', 'activity-logs']) {
	managaniPages['/settings/' + tab] = { feature: 'settings', section: tab.replaceAll('-', '_') };
}

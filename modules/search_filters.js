export class SearchFilters {
	static typeNames = { note: 'notes', notes: 'notes', memory: 'memory', memories: 'memory', url: 'urls', urls: 'urls', email: 'emails', emails: 'emails', pages: 'pages', vault_files: 'vault_files' };

	static parse(input = {}, { strictTypes = input.options?.mcp === true, endpointType } = {}) {
		if (input.tags !== undefined && (!Array.isArray(input.tags) || input.tags.some((tag) => typeof tag !== 'string'))) throw Object.assign(new Error('tags must be an array of strings'), { status: 400 });
		if (input.types != null && (!Array.isArray(input.types) || input.types.some((type) => typeof type !== 'string'))) throw Object.assign(new Error('types must be an array of strings'), { status: 400 });
		if (strictTypes && input.query !== undefined && typeof input.query !== 'string') throw Object.assign(new Error('query must be a string'), { status: 400 });
		if (strictTypes && input.types !== undefined && !input.types?.length) throw Object.assign(new Error('Specify at least one type'), { status: 400 });
		const tags = [...(input.tags || [])];
		const keyword = strictTypes && input.mode === 'keyword';
		const inlineTypes = [];
		const query = String(input.query || '').replace(/(?:^|\s)tag:(?:"([^"\n]+)"|'([^'\n]+)'|([^\s"']+))/gi, (_, double, single, plain) => {
			const name = (double || single || plain).trim();
			if (!name) throw Object.assign(new Error('Tags cannot be blank'), { status: 400 });
			tags.push(name);
			return ' ';
		}).replace(/(?:^|\s)type:([^\s]*)/gi, (token, values, index, text) => {
			// In code, "type: value" is a property. Inline filters use "type:value".
			if (keyword && ((!values && /^\s+\S/.test(text.slice(index + token.length))) || /^["']/.test(values))) return token;
			inlineTypes.push(...values.split(','));
			return ' ';
		}).trim();
		// Keyword code can contain "tag: string". Inline filters require a value immediately after the colon.
		const invalidTag = keyword ? /(?:^|\s)tag:(?!\s+\S)/i : /(?:^|\s)tag:/i;
		if (invalidTag.test(query)) throw Object.assign(new Error('Complete the tag filter; use quotes for tags containing spaces.'), { status: 400 });
		const normalize = (value) => {
			const type = value.trim().toLowerCase();
			if (!Object.hasOwn(this.typeNames, type)) throw Object.assign(new Error('Invalid type filter; use type:note,memory,url,email.'), { status: 400 });
			return this.typeNames[type];
		};
		const explicit = (input.types || []).map(normalize);
		const inline = inlineTypes.map(normalize);
		if (endpointType && explicit.some((type) => type !== endpointType)) throw Object.assign(new Error('Types conflict with the requested collection'), { status: 400 });
		if (strictTypes && inline.some((type) => (endpointType && type !== endpointType) || (explicit.length && !explicit.includes(type)))) throw Object.assign(new Error('Inline type filter conflicts with types'), { status: 400 });
		const normalizedTypes = [...new Set(strictTypes && inline.length ? inline : [...explicit, ...inline])].sort();
		const project_id = String(input.project_id || '').trim();
		if (strictTypes && input.project_id !== undefined && !project_id) throw Object.assign(new Error('Invalid project ID'), { status: 400 });
		if (project_id && !/^[a-f\d]{24}$/i.test(project_id)) throw Object.assign(new Error('Invalid project ID'), { status: 400 });
		if (strictTypes && tags.some((tag) => !tag.trim())) throw Object.assign(new Error('Tags cannot be blank'), { status: 400 });
		if (strictTypes && !query && !tags.length && !normalizedTypes.length) throw Object.assign(new Error('Provide a search query, a tag, a type or an explicit *'), { status: 400 });
		const normalized = [...new Set(tags.map((tag) => tag.trim()).filter(Boolean))].sort();
		if (normalized.length > 30 || normalized.some((tag) => tag.length > 200)) throw Object.assign(new Error('Too many tags or tag too long'), { status: 400 });
		return { query: query === '*' ? '' : query, project_id, tags: normalized, ...(normalizedTypes.length ? { types: normalizedTypes } : {}) };
	}

	static intent(query) {
		const text = String(query || '').trim();
		const match = text.match(/^(?:(?:show|find|list|get)(?:\s+me)?\s+)?(?:all\s+)?(?:the\s+)?(records|items|notes|memories|urls)\s+(?:with|having)\s+(?:the\s+)?tags?\s+(.+?)[.!?]?$/i);
		if (match) {
			const values = [];
			const tag = /(?:"([^"]+)"|'([^']+)'|([\w.-]+))(?:\s*,\s*(?:and\s+)?(?=\S)|\s+and\s+|\s+(?=["'])|$)/iy;
			while (tag.lastIndex < match[2].length) {
				const value = tag.exec(match[2]);
				if (!value) return null;
				const name = (value[1] || value[2] || value[3]).trim();
				if (!name) throw Object.assign(new Error('Tags cannot be blank'), { status: 400 });
				values.push(name);
			}
			const type = this.typeNames[match[1].toLowerCase()];
			return { intent: 'search', query: '', tags: values, types: type ? [type] : null, action_type: null, params: {} };
		}
		if (/^(?:tag:|type:|"|')/i.test(text) || !/\b(move|delete|remove|add|create|save|remember)\b/i.test(text)) {
			const parsed = this.parse({ query: text });
			if (parsed.tags.length || parsed.types?.length) return { intent: 'search', query: parsed.query, tags: parsed.tags, types: parsed.types || null, action_type: null, params: {} };
		}
		return null;
	}

	static includesType(filters, type) {
		return (!filters.types || filters.types.includes(type)) && (!filters.tags.length || ['notes', 'memory', 'urls'].includes(type));
	}

	static mongo(hostId, filters) {
		return { host_id: hostId, in_trash: { $ne: true }, ...(filters.project_id ? { project: filters.project_id } : {}), ...(filters.tags.length ? { tags: { $all: filters.tags } } : {}) };
	}

	static exact(value) {
		return '`' + String(value).replace(/\\/g, '\\\\').replace(/`/g, '\\`') + '`';
	}

	static typesense(filters) {
		return [...(filters.project_id ? ['project_id:=' + this.exact(filters.project_id)] : []), ...filters.tags.map((tag) => 'tags:=' + this.exact(tag))].join(' && ');
	}
}

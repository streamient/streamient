export function publicationStore() {
	const rows = new Map();
	const matches = (row, query) => row && (query.finished === undefined || query.finished === row.finished) && (!query.$or || !row.retry_at || row.retry_at <= query.$or[1].retry_at.$lte) && (!query.expires_at?.$gt || row.expires_at > query.expires_at.$gt) && (!query.expires_at?.$lte || row.expires_at <= query.expires_at.$lte);
	const apply = (row, update) => {
		Object.assign(row, update.$set);
		return { ...row };
	};
	return {
		rows,
		insertMany: async (jobs) => { for (const row of jobs) rows.set(row._id, row); },
		create: async (row) => { rows.set(row._id, { cleanup: true, finished: false, displaced_ids: [], ...row }); },
		updateOne: async (query, update) => { const row = rows.get(query._id); if (matches(row, query)) apply(row, update); },
		findOneAndUpdate: (query, update) => ({ lean: async () => { const row = rows.get(query._id); return matches(row, query) ? apply(row, update) : null; } }),
		find: (query) => ({ lean: async () => [...rows.values()].filter((row) => matches(row, query)) }),
		deleteOne: async (query) => { rows.delete(query._id); },
	};
}

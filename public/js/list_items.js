(function () {
	window.StreamientListItems = {
		create: function (options) {
			var records = new Map();
			var deleted = new Map();
			var requests = new Map();
			var active = true;
			var generation = 0;
			var list = options.list;
			var rows = new Map();
			var order = [];
			function version(item) { return new Date(item?.updatedAt || 0).getTime() || 0; }
			function sortDate(item) { return new Date((options.type === 'memory' ? item?.git_commit?.committed_at || item?.updatedAt : item?.[options.sortField || 'updatedAt']) || 0).getTime() || 0; }
			function empty() {
				if (rows.size) list.querySelector('.' + options.type + '-empty')?.remove();
				else if (!list.querySelector('.' + options.type + '-empty')) list.appendChild(document.getElementById(options.endpoint + '-empty-template').content.cloneNode(true));
			}
			function removeRow(id) {
				var row = rows.get(id);
				if (!row) return;
				order.splice(order.indexOf(id), 1);
				rows.delete(id);
				row.remove();
			}
			function insertRow(id, row) {
				var date = sortDate(records.get(id));
				function precedes(other) {
					var otherDate = sortDate(records.get(other));
					return date > otherDate || (date === otherDate && id > other);
				}
				var index = order.length;
				if (index && precedes(order[index - 1])) {
					var low = 0;
					while (low < index) {
						var mid = Math.floor((low + index) / 2);
						if (precedes(order[mid])) index = mid;
						else low = mid + 1;
					}
				}
				list.insertBefore(row, rows.get(order[index]) || null);
				order.splice(index, 0, id);
				rows.set(id, row);
			}
			function reconcile(items) {
				if (!active) return;
				var root = document.getElementById('main-content');
				var scrollTop = root?.scrollTop;
				items.forEach(apply);
				empty();
				if (root) root.scrollTop = scrollTop;
				window.updateBatchBar?.();
			}
			function apply(item) {
				if (!active || !item?._id) return;
				var id = String(item._id);
				var previous = records.get(id);
				if ((deleted.has(id) && version(item) <= deleted.get(id)) || (previous && version(previous) > version(item))) return;
				var existing = rows.get(id);
				var projectId = String(item.project?._id || item.project || '');
				if (item.in_trash || (currentProjectId && projectId !== String(currentProjectId))) {
					records.set(id, item);
					removeRow(id);
				} else {
					if (!item.html) return;
					if (existing && previous?.html === item.html && version(previous) === version(item) && sortDate(previous) === sortDate(item)) { records.set(id, item); return; }
					var template = document.createElement('template');
					template.innerHTML = item.html;
					var row = template.content.firstElementChild;
					if (!row || row.dataset.id !== id) return;
					var focused = existing?.contains(document.activeElement) ? document.activeElement : null;
					row.querySelector('.batch-cb').checked = !!existing?.querySelector('.batch-cb')?.checked;
					row.dataset.updatedAt = item.updatedAt || '';
					options.bind(row);
					records.set(id, item);
					removeRow(id);
					insertRow(id, row);
					window.StreamientDateFormat?.refresh(row);
					if (focused) (focused.matches('.batch-cb') ? row.querySelector('.batch-cb') : focused.matches('.url-link') ? row.querySelector('.url-link') : row)?.focus({ preventScroll: true });
				}
			}
			return {
				append: reconcile,
				update: async function (event) {
					var nested = event.detail?.[options.type];
					var item = nested && typeof nested === 'object' ? nested : event.detail || {};
					var id = String(item._id || item.id || '');
					if (!active || !id || (deleted.has(id) && version(item) <= deleted.get(id))) return;
					if (item.html) return reconcile([item]);
					var seq = generation;
					var request = (requests.get(id) || 0) + 1;
					requests.set(id, request);
					try {
						var data = await api('GET', '/' + options.endpoint + '/' + encodeURIComponent(id));
						if (active && seq === generation && request === requests.get(id)) reconcile([data[options.type]]);
					} catch (err) { if (active && seq === generation && request === requests.get(id) && !deleted.has(id)) showError('Failed to update item: ' + (err.message || 'Unknown error')); }
				},
				remove: function (event) {
					var item = event.detail || {};
					var id = String(item._id || item.id || '');
					if (!active || !id || (records.has(id) && version(item) && version(item) < version(records.get(id)))) return;
					deleted.set(id, Math.max(deleted.get(id) || 0, version(item) || Infinity));
					requests.delete(id);
					records.delete(id);
					var root = document.getElementById('main-content');
					var scrollTop = root?.scrollTop;
					removeRow(id);
					empty();
					if (root) root.scrollTop = scrollTop;
					window.updateBatchBar?.();
				},
				reset: function () { generation++; rows.clear(); order.length = 0; records.clear(); deleted.clear(); requests.clear(); list.replaceChildren(); },
				destroy: function () { active = false; generation++; },
			};
		},
	};
})();

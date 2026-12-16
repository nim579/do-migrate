export type ParsedOrder = {
	baseline: string[];
	features: string[];
	hasBaseline: boolean;
};

export function validateName(name: string) {
	if (!name || name.length > 255 || name.trim() !== name || /^[#@]/.test(name) ||
		/[\\/\r\n\0]/.test(name) || /^~(inited|shrink)~/.test(name) || /^(<<<<<<<|=======|>>>>>>>)/.test(name)) {
		throw new Error(`Invalid migration name "${name}". For legacy directives see MIGRATION.md`);
	}
}

export function parseOrder(content: string): ParsedOrder {
	const order: ParsedOrder = { baseline: [], features: [], hasBaseline: false };
	const seen = new Set<string>();
	for (const line of content.split(/\r?\n/)) {
		const name = line.trim();
		if (!name || name.startsWith('#')) continue;
		if (name === '@baseline') {
			if (order.hasBaseline) throw new Error('order: only one @baseline directive is allowed');
			order.hasBaseline = true;
			order.baseline = order.features;
			order.features = [];
			continue;
		}
		if (name.startsWith('@')) throw new Error(`order: unsupported directive "${name}". See MIGRATION.md`);
		validateName(name);
		if (seen.has(name)) throw new Error(`order: duplicate migration name "${name}"`);
		seen.add(name);
		order.features.push(name);
	}
	return order;
}

// Edit lines in place so comments, blank lines and CRLF survive release tooling.
export function editOrder(raw: string, edit: (lines: string[]) => void) {
	const lines = raw.split(/\r?\n/);
	if (lines.at(-1) === '') lines.pop();
	edit(lines);
	const result = [...lines, ''].join(raw.includes('\r\n') ? '\r\n' : '\n');
	parseOrder(result);
	return result;
}

export function baselineOrder(raw: string, until?: string) {
	const { baseline, features, hasBaseline } = parseOrder(raw);
	const names = [...baseline, ...features];
	const count = until === undefined ? names.length : names.indexOf(until) + 1;
	if (until !== undefined && !count) throw new Error(`Unknown migration "${until}"`);
	if (count < baseline.length) throw new Error('Cannot move @baseline backwards');
	if (count === baseline.length && hasBaseline) return raw;
	return editOrder(raw, lines => {
		if (hasBaseline) lines.splice(lines.findIndex(l => l.trim() === '@baseline'), 1);
		const at = count ? lines.findIndex(l => l.trim() === names[count - 1]) + 1 : lines.length;
		lines.splice(at, 0, '@baseline');
	});
}

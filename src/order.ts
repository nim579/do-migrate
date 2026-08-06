export type ParsedOrder = {
	/** Migrations before @baseline (or empty if marker is absent). */
	baseline: string[];
	/** Migrations after @baseline, or all migrations when marker is absent. */
	features: string[];
	/** Names listed under @shrink — drop from history without undo. */
	shrink: string[];
	/** True when @baseline marker is present in the order file. */
	hasBaseline: boolean;
};

const DIRECTIVE_BASELINE = '@baseline';
const DIRECTIVE_SHRINK = '@shrink';

/**
 * Parse order file contents.
 *
 * Format:
 * ```
 * init_a
 * init_b
 * @baseline
 * feature_1
 * feature_2
 *
 * @shrink
 * old_1
 * old_2
 * ```
 */
export function parseOrder(content: string): ParsedOrder {
	const lines = content.split(/\r?\n/).map(line => {
		const trimmed = line.trim();
		if (!trimmed || trimmed.startsWith('#')) return '';
		return trimmed;
	}).filter(Boolean);

	let baselineCount = 0;
	let shrinkCount = 0;
	let mode: 'main' | 'shrink' = 'main';
	let sawBaseline = false;

	const beforeBaseline: string[] = [];
	const afterBaseline: string[] = [];
	const shrink: string[] = [];
	const seen = new Set<string>();

	for (const line of lines) {
		if (line === DIRECTIVE_BASELINE) {
			baselineCount++;
			if (baselineCount > 1) {
				throw new Error('order: only one @baseline directive is allowed');
			}
			if (mode === 'shrink') {
				throw new Error('order: @baseline must appear before @shrink');
			}
			sawBaseline = true;
			continue;
		}

		if (line === DIRECTIVE_SHRINK) {
			shrinkCount++;
			if (shrinkCount > 1) {
				throw new Error('order: only one @shrink directive is allowed');
			}
			mode = 'shrink';
			continue;
		}

		if (line.startsWith('@')) {
			throw new Error(`order: unknown directive "${line}"`);
		}

		if (mode === 'shrink') {
			if (beforeBaseline.includes(line) || afterBaseline.includes(line)) {
				throw new Error(`order: migrations listed both in order and @shrink: ${line}`);
			}
			if (shrink.includes(line)) {
				throw new Error(`order: duplicate migration name "${line}"`);
			}
			shrink.push(line);
		} else {
			if (seen.has(line)) {
				throw new Error(`order: duplicate migration name "${line}"`);
			}
			seen.add(line);
			if (!sawBaseline) {
				beforeBaseline.push(line);
			} else {
				afterBaseline.push(line);
			}
		}
	}

	return sawBaseline
		? {
			baseline: beforeBaseline,
			features: afterBaseline,
			shrink,
			hasBaseline: true,
		}
		: {
			baseline: [],
			features: beforeBaseline,
			shrink,
			hasBaseline: false,
		};
}

export function serializeOrder(parsed: ParsedOrder): string {
	const lines: string[] = [];

	for (const name of parsed.baseline) {
		lines.push(name);
	}

	if (parsed.hasBaseline) {
		lines.push(DIRECTIVE_BASELINE);
	}

	for (const name of parsed.features) {
		lines.push(name);
	}

	if (parsed.shrink.length) {
		if (lines.length) lines.push('');
		lines.push(DIRECTIVE_SHRINK);
		for (const name of parsed.shrink) {
			lines.push(name);
		}
	}

	return lines.join('\n') + '\n';
}

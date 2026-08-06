import { Action, type PlanItem } from './process.js';
import type { BaselineResult } from './baseline.js';

export type MigrateEvent = PlanItem & { success: boolean; durationMs: number };

const isTTY = Boolean(process.stdout.isTTY);
const useColor = isTTY && !process.env.NO_COLOR && process.env.FORCE_COLOR !== '0';

const ansi = {
	reset: '\x1b[0m',
	bold: '\x1b[1m',
	dim: '\x1b[2m',
	red: '\x1b[31m',
	green: '\x1b[32m',
	yellow: '\x1b[33m',
	blue: '\x1b[34m',
	magenta: '\x1b[35m',
	cyan: '\x1b[36m',
	gray: '\x1b[90m',
};

function paint(code: string, text: string) {
	return useColor ? `${code}${text}${ansi.reset}` : text;
}

const actionMeta: Record<Action, { label: string; color: string; hint: string }> = {
	[Action.Skip]: { label: 'skip', color: ansi.gray, hint: 'already applied' },
	[Action.Shrink]: { label: 'shrink', color: ansi.yellow, hint: 'drop history, no undo' },
	[Action.Remove]: { label: 'remove', color: ansi.red, hint: 'undo + drop history' },
	[Action.Change]: { label: 'change', color: ansi.magenta, hint: 'undo then re-apply' },
	[Action.Add]: { label: 'add', color: ansi.green, hint: 'apply do.sql' },
	[Action.Adopt]: { label: 'adopt', color: ansi.cyan, hint: 'record only, no do.sql' },
};

function padAction(action: Action) {
	return actionMeta[action].label.padEnd(6);
}

function formatAction(action: Action) {
	const meta = actionMeta[action];
	return paint(meta.color, padAction(action));
}

export function countByAction(items: PlanItem[]) {
	const counts: Partial<Record<Action, number>> = {};
	for (const item of items) {
		counts[item.action] = (counts[item.action] || 0) + 1;
	}
	return counts;
}

function formatSummaryCounts(counts: Partial<Record<Action, number>>) {
	const parts = (Object.keys(counts) as Action[])
		.filter(action => (counts[action] || 0) > 0)
		.map(action => {
			const n = counts[action]!;
			const label = actionMeta[action].label;
			return useColor
				? `${paint(actionMeta[action].color, label)}=${n}`
				: `${label}=${n}`;
		});
	return parts.join(useColor ? ' · ' : ' ');
}

function workItems(items: PlanItem[]) {
	return items.filter(item => item.action !== Action.Skip);
}

function write(line = '') {
	// eslint-disable-next-line no-console
	console.log(line);
}

function writeErr(line: string) {
	// eslint-disable-next-line no-console
	console.error(line);
}

/** Inspect / dry-run plan. */
export function reportPlan(items: PlanItem[], opts: { verbose?: boolean; execHint?: boolean } = {}) {
	const counts = countByAction(items);
	const skips = counts[Action.Skip] || 0;
	const work = workItems(items);

	if (!items.length) {
		write(isTTY ? paint(ansi.dim, 'Nothing to do.') : 'status idle');
		return;
	}

	if (!work.length) {
		write(
			isTTY
				? `${paint(ansi.green, '✓')} Already up to date ${paint(ansi.dim, `(${skips} skipped)`)}`
				: `status up-to-date skip=${skips}`
		);
		if (opts.verbose) {
			for (const item of items) {
				reportPlanLine(item);
			}
		}
		return;
	}

	if (isTTY) {
		write(paint(ansi.bold, `Plan · ${work.length} change${work.length === 1 ? '' : 's'}`) +
			(skips && !opts.verbose ? paint(ansi.dim, ` · ${skips} skipped`) : ''));
	} else {
		write(`plan changes=${work.length} skip=${skips}`);
	}

	const list = opts.verbose ? items : work;
	for (const item of list) {
		reportPlanLine(item);
	}

	if (isTTY) {
		write(paint(ansi.dim, `Summary: ${formatSummaryCounts(counts)}`));
		if (opts.execHint !== false) {
			write(paint(ansi.dim, 'Dry run — pass --exec to apply'));
		}
	} else {
		write(`summary ${formatSummaryCounts(counts)}`);
		if (opts.execHint !== false) {
			write('hint pass --exec to apply');
		}
	}
}

function reportPlanLine(item: PlanItem) {
	if (isTTY) {
		const hint = paint(ansi.dim, actionMeta[item.action].hint);
		write(`  ${formatAction(item.action)}  ${item.name}  ${hint}`);
	} else {
		write(`plan ${actionMeta[item.action].label} ${item.name}`);
	}
}

/** Streaming migrate reporter — collapses skips unless verbose. */
export function createMigrateReporter(opts: { verbose?: boolean; total?: number } = {}) {
	const started = Date.now();
	let ok = 0;
	let failed = 0;
	let skipCount = 0;
	let headerPrinted = false;
	const counts: Partial<Record<Action, number>> = {};

	function ensureHeader() {
		if (headerPrinted) return;
		headerPrinted = true;
		if (isTTY) {
			const total = opts.total != null ? ` · ${opts.total} steps` : '';
			write(paint(ansi.bold, `Migrating${total}`));
		} else {
			write(opts.total != null ? `migrate start total=${opts.total}` : 'migrate start');
		}
	}

	function flushSkips() {
		if (!skipCount || opts.verbose) return;
		ensureHeader();
		if (isTTY) {
			write(`  ${paint(ansi.gray, '·')} ${paint(ansi.dim, `skipped ${skipCount}`)}`);
		} else {
			write(`ok skip_count ${skipCount}`);
		}
		skipCount = 0;
	}

	return {
		onAction(event: MigrateEvent) {
			counts[event.action] = (counts[event.action] || 0) + 1;

			if (event.action === Action.Skip && !opts.verbose) {
				skipCount++;
				if (event.success) ok++;
				else failed++;
				return;
			}

			flushSkips();
			ensureHeader();

			if (event.success) ok++;
			else failed++;

			const ms = `${event.durationMs}ms`;

			if (isTTY) {
				const mark = event.success
					? paint(ansi.green, '✓')
					: paint(ansi.red, '✗');
				const time = paint(ansi.dim, ms.padStart(6));
				write(`  ${mark} ${formatAction(event.action)}  ${event.name}  ${time}`);
			} else {
				const status = event.success ? 'ok' : 'fail';
				write(`${status} ${actionMeta[event.action].label} ${event.name} ${ms}`);
			}
		},

		done(error?: unknown) {
			flushSkips();

			if (!headerPrinted && !error) {
				if (isTTY) {
					write(`${paint(ansi.green, '✓')} Already up to date`);
				} else {
					write('status up-to-date');
				}
			}

			const elapsed = Date.now() - started;

			if (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (isTTY) {
					writeErr(`${paint(ansi.red, '✗')} Failed ${paint(ansi.dim, `after ${elapsed}ms`)}`);
					writeErr(paint(ansi.red, message));
				} else {
					writeErr(`fail duration=${elapsed}ms`);
					writeErr(`error ${message}`);
				}
				return;
			}

			if (isTTY) {
				write(
					`${paint(ansi.green, '✓')} Done ${paint(ansi.dim, `in ${elapsed}ms`)}` +
					` · ${paint(ansi.green, `${ok} ok`)}` +
					(failed ? ` · ${paint(ansi.red, `${failed} failed`)}` : '') +
					(Object.keys(counts).length ? paint(ansi.dim, ` · ${formatSummaryCounts(counts)}`) : '')
				);
			} else {
				write(`done ok=${ok} fail=${failed} duration=${elapsed}ms ${formatSummaryCounts(counts)}`);
			}
		},
	};
}

export function reportBaselineCreated(result: BaselineResult) {
	if (isTTY) {
		write(paint(ansi.bold, `Baseline created · ${result.name}`));
		write(`  ${paint(ansi.dim, 'do')}     ${result.doFile}`);
		write(`  ${paint(ansi.dim, 'undo')}   ${result.undoFile}`);
		write(`  ${paint(ansi.dim, 'order')}  ${result.orderFile}`);
		write(
			`  ${paint(ansi.dim, 'shrink')} ${result.shrunk.length}` +
			(result.shrunk.length ? paint(ansi.dim, ` · ${result.shrunk.join(', ')}`) : '')
		);
	} else {
		write(`baseline created name=${result.name}`);
		write(`baseline do ${result.doFile}`);
		write(`baseline undo ${result.undoFile}`);
		write(`baseline order ${result.orderFile}`);
		write(`baseline shrink_count=${result.shrunk.length}`);
		for (const name of result.shrunk) {
			write(`baseline shrink ${name}`);
		}
	}
}

export function reportBaselineNextStep(applied: boolean) {
	if (applied) {
		write(
			isTTY
				? paint(ansi.dim, 'Tip: clear the @shrink section from the order file when finished.')
				: 'hint clear @shrink from order when finished'
		);
	} else {
		write(
			isTTY
				? paint(ansi.dim, 'Next: do-migrate baseline --exec   or   do-migrate --exec')
				: 'hint run with --exec to apply shrink/adopt'
		);
	}
}

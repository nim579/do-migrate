import type { prune } from './snapshot.js';
import { Action, type MigrateEvent, type PlanItem } from './process.js';
import { LegacyMismatchError } from './plan.js';

export function countByAction(items: Pick<PlanItem, 'action' | 'name'>[]) {
	const counts: Partial<Record<Action, number>> = {};
	for (const { action } of items) counts[action] = (counts[action] ?? 0) + 1;
	return counts;
}

function describe(item: PlanItem) {
	return `${item.action.padEnd(12)} ${item.name}  ${item.reason}` +
		(item.blocked ? `  [blocked] ${item.blocked}` : '');
}

export class Reporter {
	private started = Date.now();
	private events: MigrateEvent[] = [];

	constructor(private json: boolean, private verbose: boolean) {}

	private write(value: unknown, line: string) {
		process.stdout.write((this.json ? JSON.stringify(value) : line) + '\n');
	}

	result(command: string, result: object) {
		const fields = Object.entries(result).map(([k, v]) => k + '=' + (v ?? '-')).join(' ');
		this.write({ command, ...result }, command + ' ' + fields);
	}

	prune(result: Awaited<ReturnType<typeof prune>>) {
		const lines = result.through ? [
			(result.executed ? 'Compacted' : 'Would compact') + ' through ' + result.through,
			...result.migrations.map(name => '  ' + name),
			(result.executed ? 'Removed ' : 'Would remove ') + result.removedFiles + ' SQL files.',
			'Rollback before this boundary is unavailable after deployment.',
			result.executed ? 'Commit snapshot.sql, snapshot.json, order and the deletions together.' :
				'Dry run · confirm all environments have this prefix before passing --exec',
		] : ['No stable migrations selected.'];
		this.write({ command: 'prune', ...result }, lines.join('\n'));
	}

	plan(items: PlanItem[]) {
		const counts = countByAction(items);
		const blocked = items.some(m => m.blocked);
		const lines = items.filter(m => this.verbose || m.action !== Action.Skip).map(describe);
		const changes = items.length - (counts.skip ?? 0);
		lines.push(`Dry run · ${changes} changes · ${counts.skip ?? 0} skipped` +
			(blocked ? ' · blocked' : changes ? ' · pass --exec to apply' : ''));
		this.write({ command: 'plan', blocked, items, counts }, lines.join('\n'));
	}

	action(event: MigrateEvent) {
		this.events.push(event);
		if (!this.json && (this.verbose || event.action !== Action.Skip)) {
			process.stdout.write(`${event.success ? 'ok' : 'fail'} ${describe(event)}  ${event.durationMs}ms\n`);
		}
	}

	committed() {
		const counts = countByAction(this.events);
		const durationMs = Date.now() - this.started;
		this.write({ command: 'migrate', status: 'committed', events: this.events, counts, durationMs },
			`Committed in ${durationMs}ms · ` + Object.entries(counts).map(([key, n]) => key + '=' + n).join(' '));
	}

	failed(error: unknown) {
		const message = error instanceof Error ? error.message : String(error);
		const code = error instanceof Error && 'code' in error ? error.code : undefined;
		const status = error instanceof Error && 'rolledBack' in error && error.rolledBack ? 'rolled_back' : 'failed';
		const durationMs = Date.now() - this.started;
		const details = error instanceof LegacyMismatchError ? error.details : undefined;
		const result = { status, code, message, details, events: this.events, durationMs };
		const prefix = code && !message.startsWith(code + ':') ? code + ' ' : '';
		const text = `${status === 'rolled_back' ? 'Transaction rolled back' : 'Failed'} after ${durationMs}ms · ${prefix}${message}`;
		if (this.json) this.write(result, text);
		else process.stderr.write(text + '\n');
	}
}

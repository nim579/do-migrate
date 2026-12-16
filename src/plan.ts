import { entry, hash, type Entry, type Manifest, type Migration, type Project, same, stableEntries } from './project.js';

export enum Action {
	Skip = 'skip',
	Remove = 'remove',
	Add = 'add',
	Promote = 'promote',
	UpdateUndo = 'update-undo',
	Restore = 'restore',
	Adopt = 'adopt',
	Upgrade = 'upgrade',
}

export type History = {
	migrations: Migration[];
	stable: number;
	snapshot?: Manifest;
	legacy?: boolean;
};

export type PlanItem = {
	name: string;
	action: Action;
	reason: string;
	position?: number;
	blocked?: string;
	checksum?: string;
};

function assertPrefix(a: Entry[], b: Entry[]) {
	for (let i = 0; i < Math.min(a.length, b.length); i++) {
		if (!same(a[i], b[i])) throw new Error(`BASELINE_DIVERGED at "${a[i].name}" (target "${b[i].name}")`);
	}
}

export function plan(history: History, project: Project, allowDowngrade = false): PlanItem[] {
	const actions: PlanItem[] = [];
	if (history.legacy) {
		// v1 used transaction timestamps, so exec_date is not a reliable ordering key.
		const rows = new Map(history.migrations.map(m => [m.name, m]));
		if (rows.size && (project.snapshot || rows.size !== project.migrations.length ||
			project.migrations.some(m => !rows.has(m.name) || !same(rows.get(m.name)!, m)))) {
			throw new Error('LEGACY_MISMATCH: first run v4 with the exact deployed order and SQL. See MIGRATION.md');
		}
		actions.push({ name: 'schema_versions', action: Action.Upgrade, reason: 'assign positions and types from deployed order',
			checksum: hash(JSON.stringify([project.stable, project.migrations.map(entry)])) });
		if (rows.size) return actions;
	}

	const base = history.snapshot?.entries ?? [];
	const next = project.snapshot?.manifest.entries ?? [];
	const current = [...base, ...history.migrations.slice(0, history.stable)];
	const target = stableEntries(project);
	if (target.length < base.length) throw new Error('BELOW_PRUNE_BOUNDARY: target predates the installed snapshot');
	assertPrefix(current, target);
	if (base.length && base.length === next.length && history.snapshot!.sqlHash !== project.snapshot!.manifest.sqlHash) {
		throw new Error('Snapshot checksum changed at the same boundary');
	}

	// Compare absolute positions, even if an old tag still has files already compacted on this DB.
	const floor = Math.max(base.length, next.length);
	if (next.length > base.length) {
		const through = next.at(-1)!.name;
		if (!base.length && !history.migrations.length) {
			actions.push({ name: through, action: Action.Restore, checksum: project.snapshot!.manifest.sqlHash, reason: 'initialize from snapshot' });
		} else {
			const applied = [...base, ...history.migrations];
			assertPrefix(applied, next);
			if (applied.length < next.length) throw new Error(`SNAPSHOT_GAP: deploy migrations through "${through}" before pruning`);
			actions.push({ name: through, action: Action.Adopt, checksum: project.snapshot!.manifest.sqlHash, reason: 'verified applied prefix, metadata only' });
		}
	}
	const applied = history.migrations.slice(floor - base.length);
	const wanted = project.migrations.slice(floor - next.length);
	const downgrade = current.length > target.length;
	if (downgrade) {
		const stableNames = new Set(current.map(m => m.name));
		if (wanted.slice(target.length - floor).some(m => stableNames.has(m.name))) {
			throw new Error('BASELINE_DIVERGED: stable migrations cannot be reclassified as features');
		}
	}
	let keep = 0;
	while (keep < applied.length && keep < wanted.length) {
		const old = applied[keep];
		const file = wanted[keep];
		if (old.name !== file.name || old.doHash !== file.doHash) break;
		const position = floor + keep + 1;
		const promote = position > current.length && position <= target.length;
		const changed = old.undoHash !== file.undoHash;
		const action = promote ? Action.Promote : changed ? Action.UpdateUndo : Action.Skip;
		const reason = promote ? 'feature is now stable' : changed ? 'undo SQL changed' : 'already applied';
		actions.push({ name: file.name, action, position, reason, checksum: hash(JSON.stringify(entry(file))) });
		keep++;
	}

	const requested = new Map(wanted.map(m => [m.name, m]));
	const installed = new Set(applied.map(m => m.name));
	for (let i = applied.length - 1; i >= keep; i--) {
		const old = applied[i];
		const position = floor + i + 1;
		const stable = position <= current.length;
		const other = requested.get(old.name);
		const reason = stable ? 'stable downgrade' : !other ? 'absent from target' :
			other.doHash !== old.doHash ? 'do SQL changed' : 'order or earlier migration changed';
		const item: PlanItem = { name: old.name, action: Action.Remove, position, reason, checksum: old.undoHash };
		if (stable && !allowDowngrade) item.blocked = 'BASELINE_DOWNGRADE: use --allow-downgrade or MIGRATOR_ALLOW_DOWNGRADE=true for an intentional rollback';
		if (!old.undoSql.trim() || old.undoSql.includes('-- Undo for baseline snapshot.')) {
			item.blocked = 'UNSAFE_UNDO: missing undo or destructive legacy snapshot';
		}
		actions.push(item);
	}
	for (let i = keep; i < wanted.length; i++) {
		const name = wanted[i].name;
		const position = floor + i + 1;
		const reason = installed.has(name) ? 'reapply' : position <= target.length ? 'new stable migration' : 'new feature';
		actions.push({ name, action: Action.Add, position, reason, checksum: hash(JSON.stringify(entry(wanted[i]))) });
	}
	return actions;
}

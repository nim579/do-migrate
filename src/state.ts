import { DB } from './db.js';
import { hash, Migration, parseManifest, type Project, type StateConfig } from './project.js';
import { type History } from './plan.js';

export { hash, Migration, type StateConfig } from './project.js';

export type VersionRecord = {
	name: string;
	do_hash: string;
	do_sql: string;
	undo_hash: string;
	undo_sql: string | null;
	exec_date: Date;
	position?: string | number;
	type?: 'snapshot' | 'stable' | 'feature';
};

export function identifier(name: string) {
	return '"' + name.replaceAll('"', '""') + '"';
}

export function decodeHistory(rows: VersionRecord[], legacy: boolean): History {
	const result: History = { stable: 0, migrations: [], legacy };
	for (const [i, row] of rows.entries()) {
		const undo = row.undo_sql ?? '';
		if (hash(row.do_sql) !== row.do_hash || hash(undo) !== row.undo_hash) throw new Error(`Invalid stored SQL hash for "${row.name}"`);
		if (!legacy) {
			if (row.type === 'snapshot') {
				if (i || Number(row.position) !== 0 || row.name !== '@snapshot') throw new Error('Invalid snapshot row');
				result.snapshot = parseManifest(row.do_sql);
				continue;
			}
			const expected = (result.snapshot?.entries.length ?? 0) + result.migrations.length + 1;
			if (Number(row.position) !== expected || !['stable', 'feature'].includes(row.type!)) throw new Error('Invalid migration position or type');
			if (row.type === 'stable') {
				if (result.stable !== result.migrations.length) throw new Error('Non-contiguous stable history');
				result.stable++;
			}
		}
		result.migrations.push(new Migration(row.name, row.do_sql, undo, row.do_hash, row.undo_hash));
	}
	return result;
}

export class State {
	readonly tableName: string;
	constructor(readonly config: StateConfig) {
		this.tableName = identifier(config.schema) + '.' + identifier(config.table);
	}

	async lock(db: DB) {
		await db.q('SELECT pg_advisory_xact_lock(hashtext($1), hashtext($2))', [this.config.schema, this.config.table]);
	}

	async read(db: DB): Promise<History> {
		const columns = await db.r<{ attname: string }>(
			'SELECT attname FROM pg_attribute WHERE attrelid = to_regclass($1) AND attnum > 0 AND NOT attisdropped', [this.tableName]);
		if (!columns.length) return { migrations: [], stable: 0 };
		const names = new Set(columns.map(c => c.attname));
		if (names.has('position') !== names.has('type')) throw new Error('Incomplete v4 metadata columns');
		const legacy = !names.has('position');
		return decodeHistory(await db.r<VersionRecord>(`SELECT * FROM ${this.tableName} ORDER BY ${legacy ? 'exec_date' : 'position'}`), legacy);
	}

	async create(db: DB) {
		await db.q(`CREATE TABLE IF NOT EXISTS ${this.tableName} (
			name varchar(255) NOT NULL UNIQUE,
			do_hash varchar(64) NOT NULL, do_sql text NOT NULL,
			undo_hash varchar(64) NOT NULL, undo_sql text,
			exec_date timestamptz NOT NULL DEFAULT now(),
			position bigint NOT NULL UNIQUE,
			type text NOT NULL CHECK (type IN ('stable','feature','snapshot'))
		)`);
	}

	async upgrade(db: DB, history: History, project: Project) {
		await db.q(`ALTER TABLE ${this.tableName} ADD COLUMN position bigint, ADD COLUMN type text`);
		if (history.migrations.length) {
			await db.q(`UPDATE ${this.tableName} AS v SET position = m.pos,
				type = CASE WHEN m.pos <= $2 THEN 'stable' ELSE 'feature' END
				FROM unnest($1::text[]) WITH ORDINALITY AS m(name,pos) WHERE v.name = m.name`,
			[project.migrations.slice(0, history.migrations.length).map(m => m.name), project.stable]);
		}
		await db.q(`ALTER TABLE ${this.tableName} ALTER COLUMN position SET NOT NULL,
			ALTER COLUMN type SET NOT NULL, ADD UNIQUE (position),
			ADD CHECK (type IN ('stable','feature','snapshot'))`);
	}
}

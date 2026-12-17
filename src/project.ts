import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readFile, readdir, writeFile, rename, rm, mkdir, open } from 'node:fs/promises';
import { parseOrder, validateName, editOrder } from './order.js';

export type StateConfig = {
	path: string;
	order_file: string;
	schema: string;
	table: string;
};

export function hash(text: string) {
	return createHash('sha256').update(text, 'utf8').digest('hex');
}

export type Entry = { name: string; doHash: string; undoHash: string };
export type Manifest = { version: 1; entries: Entry[]; sqlHash: string };
export type Snapshot = { manifest: Manifest; sql: string };

export class Migration implements Entry {
	constructor(
		readonly name: string,
		readonly doSql: string,
		readonly undoSql: string,
		readonly doHash = hash(doSql),
		readonly undoHash = hash(undoSql),
	) {}
	get sql() { return { do: this.doSql, undo: this.undoSql }; }
	get hash() { return { do: this.doHash, undo: this.undoHash }; }
	get do() { return { sql: this.doSql, hash: this.doHash }; }
	get undo() { return { sql: this.undoSql, hash: this.undoHash }; }
}

export function entry({ name, doHash, undoHash }: Entry): Entry {
	return { name, doHash, undoHash };
}

export function same(a: Entry, b: Entry) {
	return a.name === b.name && a.doHash === b.doHash && a.undoHash === b.undoHash;
}

export type Project = {
	raw: string;
	migrations: Migration[];
	stable: number;
	snapshot?: Snapshot;
};

export function stableEntries(project: Project): Entry[] {
	return [...project.snapshot?.manifest.entries ?? [], ...project.migrations.slice(0, project.stable).map(entry)];
}

export function parseManifest(raw: string, sql?: string): Manifest {
	const data = JSON.parse(raw);
	const digest = (s: unknown) => typeof s === 'string' && /^[a-f0-9]{64}$/.test(s);
	if (data?.version !== 1 || !Array.isArray(data.entries) || !data.entries.length ||
		!digest(data.sqlHash) || (sql !== undefined && (!sql.trim() || hash(sql) !== data.sqlHash))) {
		throw new Error('Invalid snapshot or snapshot.sql checksum mismatch');
	}
	const seen = new Set<string>();
	for (const item of data.entries) {
		if (typeof item?.name !== 'string' || seen.has(item.name) || !digest(item.doHash) || !digest(item.undoHash)) {
			throw new Error('Invalid snapshot history');
		}
		validateName(item.name);
		seen.add(item.name);
	}
	return data;
}

type Reader = (file: string) => Promise<string | undefined>;

export async function readOptional(file: string) {
	try {
		return await readFile(file, 'utf8');
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
		throw error;
	}
}

// Preserve the original bytes of explicitly irreversible legacy backfills.
export function isNoOpUndo(sql: string) {
	return /^--[ \t]*no-op:[ \t]*\S[^\r\n]*$/i.test(sql.trim());
}

function sqlContent(content: string | undefined, file: string, stableUndo = false) {
	if (content === undefined) throw new Error(`Missing ${file}`);
	if (stableUndo && isNoOpUndo(content)) return content;
	if (!content.replace(/\/\*[\s\S]*?\*\/|--[^\n]*/g, '').trim()) {
		const hint = file.endsWith('.undo.sql') ? '. Keep deployed migrations and their original SQL. See MIGRATION.md' : '';
		throw new Error(`Empty ${file}${hint}`);
	}
	return content;
}

export async function readProject(config: StateConfig, read: Reader = file => readOptional(path.join(config.path, file))): Promise<Project> {
	const raw = await read(config.order_file);
	if (raw === undefined) throw new Error(`Missing ${config.order_file}`);
	const order = parseOrder(raw);
	const [json, sql] = await Promise.all([read('snapshot.json'), read('snapshot.sql')]);
	if ((json === undefined) !== (sql === undefined)) throw new Error('Both snapshot.json and snapshot.sql are required');
	const snapshot = json !== undefined && sql !== undefined ? { manifest: parseManifest(json, sql), sql } : undefined;
	const covered = new Set(snapshot?.manifest.entries.map(m => m.name));
	const names = [...order.baseline, ...order.features];
	const migrations: Migration[] = [];
	// Git-backed readers start a process per file. Bound concurrency for long histories.
	const loadMigration = async (name: string) => {
		if (covered.has(name)) throw new Error(`Migration "${name}" already in snapshot`);
		const stable = order.baseline.includes(name);
		const load = async (file: string, stableUndo = false) => sqlContent(await read(file), file, stableUndo);
		const migration = new Migration(name, await load(name + '.do.sql'), await load(name + '.undo.sql', stable));
		if (migration.undoSql.startsWith('-- Undo for baseline snapshot.') && !stable) {
			throw new Error('A v3 snapshot must remain above @baseline. See MIGRATION.md');
		}
		return migration;
	};
	for (let i = 0; i < names.length; i += 8) {
		migrations.push(...await Promise.all(names.slice(i, i + 8).map(loadMigration)));
	}
	return { raw, migrations, stable: order.baseline.length, snapshot };
}

export function checkAgainst(project: Project, base: Project) {
	const stable = stableEntries(project);
	const previous = stableEntries(base);
	const prior = base.snapshot?.manifest;
	const next = project.snapshot?.manifest;
	if (prior && (!next || next.entries.length < prior.entries.length ||
		(next.entries.length === prior.entries.length && next.sqlHash !== prior.sqlHash))) {
		throw new Error('Incompatible snapshot. Update your branch');
	}
	if (stable.length < previous.length) throw new Error('BASELINE_BEHIND: merge or rebase your branch');
	for (const [i, m] of previous.entries()) {
		if (!same(m, stable[i])) throw new Error(`BASELINE_DIVERGED at "${m.name}"`);
	}
}

export async function checkProject(config: StateConfig, ref?: string) {
	const project = await readProject(config);
	const names = new Set(project.migrations.map(m => m.name));
	for (const file of await readdir(config.path)) {
		const match = /^(.*)\.(?:do|undo)\.sql$/.exec(file);
		if (match && !names.has(match[1])) throw new Error(`Unlisted migration file "${file}"`);
	}
	if (ref) {
		const git = async (...args: string[]) => (await promisify(execFile)('git', args, {
			cwd: config.path, maxBuffer: 128 * 1024 * 1024,
		})).stdout;
		const commit = (await git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}')).trim();
		const files = new Set((await git('ls-tree', '-r', '-z', '--name-only', commit, '--', '.')).split('\0'));
		const base = await readProject(config, async file => files.has(file) ? git('show', commit + ':./' + file) : undefined);
		checkAgainst(project, base);
	}
	return project;
}

// Stage writes next to the originals. Restore moved files if a later rename fails.
export async function changeFiles(config: StateConfig, originals: Map<string, string | undefined>, changes: Map<string, string | undefined>) {
	const dir = config.path;
	const lock = path.join(dir, '.do-migrate.lock');
	const handle = await open(lock, 'wx');
	const suffix = '.' + randomUUID();
	const undo: (() => Promise<void>)[] = [];
	const temporary: string[] = [];
	const backups: string[] = [];
	try {
		for (const [name, content] of changes) {
			if (content === undefined) continue;
			const temp = path.join(dir, name + suffix);
			await writeFile(temp, content, { flag: 'wx' });
			temporary.push(temp);
		}
		for (const [name, expected] of originals) {
			if (await readOptional(path.join(dir, name)) !== expected) throw new Error(`File already exists or changed: ${name}`);
		}
		for (const [name, content] of changes) {
			const file = path.join(dir, name);
			if (originals.get(name) !== undefined) {
				const backup = file + suffix + '.bak';
				await rename(file, backup);
				backups.push(backup);
				undo.push(() => rename(backup, file));
			}
			if (content !== undefined) {
				await rename(file + suffix, file);
				undo.push(() => rm(file));
			}
		}
	} catch (error) {
		for (const restore of undo.reverse()) await restore();
		throw error;
	} finally {
		await handle.close();
		await rm(lock);
		for (const file of temporary) await rm(file, { force: true });
	}
	for (const file of backups) await rm(file);
}

export async function newMigration(config: StateConfig, name: string, before?: string) {
	validateName(name);
	await mkdir(config.path, { recursive: true });
	const raw = await readOptional(path.join(config.path, config.order_file));
	const order = parseOrder(raw ?? '');
	if (before && !order.features.includes(before)) throw new Error('--before must name an existing feature');
	const manifest = await readOptional(path.join(config.path, 'snapshot.json'));
	if (manifest && parseManifest(manifest).entries.some(m => m.name === name)) throw new Error('Name already in snapshot');
	const updated = editOrder(raw ?? '', lines => {
		const index = before ? lines.findIndex(l => l.trim() === before) : lines.length;
		lines.splice(index, 0, name);
	});
	const changes = new Map([[name + '.do.sql', '-- Apply ' + name + '\n'], [name + '.undo.sql', '-- Revert ' + name + '\n'], [config.order_file, updated]]);
	await changeFiles(config, new Map([[name + '.do.sql', undefined], [name + '.undo.sql', undefined], [config.order_file, raw]]), changes);
	return { name };
}

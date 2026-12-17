import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import Migrator from '../src/index.js';
import { plan } from '../src/plan.js';
import { Process } from '../src/process.js';
import { MockedDB } from './mocks.js';
import { saveSnapshot } from '../src/snapshot.js';
import { entry, hash, Migration } from '../src/project.js';

describe('offline workflow', () => {
	let dir: string;
	let m: Migrator;
	const get = (name: string) => readFile(path.join(dir,name),'utf8');
	const put = (name: string, sql: string) => writeFile(path.join(dir,name),sql);
	const pair = async (name: string) => {
		await put(name + '.do.sql','SELECT 1;');
		await put(name + '.undo.sql','SELECT 2;');
	};
	beforeEach(async () => {
		dir = await mkdtemp(path.join(os.tmpdir(),'do-migrate-'));
		m = new Migrator({ migrations: { path: dir }, db: { port: 1 }, shadowDatabaseUrl: '' });
	});
	afterEach(async () => {
		await m.close();
		await rm(dir,{ recursive: true, force: true });
	});
	it('scaffolds new migrations, checks SQL and preserves feature order', async () => {
		await m.newMigration('a');
		await assert.rejects(m.check(),/Empty/);
		await pair('a');
		await m.newMigration('b','a');
		await pair('b');
		await m.baseline('b');
		assert.equal(await get('order'),'b\n@baseline\na\n');
		await assert.rejects(m.newMigration('x','b'),/feature/);
		await assert.rejects(m.newMigration('b'),/duplicate/);
		await assert.rejects(m.newMigration('../unsafe'),/Invalid/);
		await put('orphan.do.sql','keep me');
		await assert.rejects(m.newMigration('orphan'),/already exists/);
		assert.equal(await get('orphan.do.sql'),'keep me');
		await assert.rejects(m.check(),/Unlisted/);
	});
	it('preserves explicit no-op undo only for stable migrations and blocks rollback', async () => {
		const undo = '-- No-op: cannot restore previous values.\n';
		await put('order','backfill\n');
		await pair('backfill');
		await put('backfill.undo.sql',undo);
		await assert.rejects(m.check(),/Empty backfill\.undo\.sql/);
		await put('order','backfill\n@baseline\n');
		const project = await m.check();
		assert.equal(project.migrations[0].undoHash,hash(undo));
		const old = new Migration('backfill','SELECT 1;',undo);
		assert.deepEqual(plan({ migrations: [old], stable: 0, legacy: true },project).map(i => i.action),['upgrade']);
		assert.match(plan({ migrations: [old], stable: 1 },{ migrations: [], stable: 0, raw: '' },true)[0].blocked!,/UNSAFE_UNDO/);
		for (const text of ['', '-- TODO', '-- No-op: ']) {
			await put('backfill.undo.sql',text);
			await assert.rejects(m.check(),/Empty backfill\.undo\.sql/);
		}
		await put('backfill.undo.sql',undo);
		await put('backfill.do.sql',undo);
		await assert.rejects(m.check(),/Empty backfill\.do\.sql/);
	});
	it('assigns positions only to existing rows before running new feature SQL', async () => {
		await put('order','a\nb\n@baseline\nc\n');
		await pair('a');
		await pair('b');
		await put('c.do.sql','SELECT 3;');
		await put('c.undo.sql','SELECT 4;');
		const project = await m.check();
		const db = new MockedDB({},'test');
		const state = m.process.state;
		state.read = async () => ({ legacy: true, stable: 0, migrations: project.migrations.slice(0,2).reverse() });
		const runner = new Process(db,state);
		const expected = await runner.inspect();
		assert.ok(db.requests.every(r => r.query.startsWith('SELECT pg_advisory_xact_lock')));
		assert.deepEqual(await runner.migrate(undefined,expected),expected);
		const queries = db.requests.filter(r => !r.query.startsWith('SELECT pg_advisory_xact_lock'));
		assert.deepEqual(queries.map(r => r.query.split(' ')[0]),['ALTER','UPDATE','ALTER','SELECT','INSERT']);
		assert.deepEqual(queries[1].values,[['a','b'],2]);
		assert.equal(queries[3].query,'SELECT 3;');
		assert.deepEqual(queries[4].values,['c','SELECT 3;',hash('SELECT 3;'),'SELECT 4;',hash('SELECT 4;'),3,'feature']);
	});
	it('plans prune without touching PostgreSQL or files and refuses missing shadow config', async () => {
		await put('order','a\n@baseline\nb\n');
		await pair('a');
		await pair('b');
		const before = await get('order');
		assert.deepEqual((await m.prune()).migrations,['a']);
		await assert.rejects(m.prune({ exec: true }),/SHADOW_DATABASE_URL/);
		await assert.rejects(m.verify(),/SHADOW_DATABASE_URL/);
		assert.equal(await get('order'),before);
		assert.equal(await get('a.do.sql'),'SELECT 1;');
	});
	it('compacts two generations without deleting feature pairs or comments', async () => {
		await put('order', 'a\nb\n@baseline\n# keep\nc\n');
		for (const name of ['a','b','c']) await pair(name);
		const config = m.process.state.config;
		await saveSnapshot(config,await m.check(),1,'SELECT 42;');
		assert.equal(await get('order'), 'b\n@baseline\n# keep\nc\n');
		await assert.rejects(get('a.do.sql'),/ENOENT/);
		await assert.rejects(get('a.undo.sql'),/ENOENT/);
		await saveSnapshot(config,await m.check(),1,'SELECT 43;');
		const latest = await m.check();
		assert.deepEqual(latest.snapshot!.manifest.entries.map(e => e.name),['a','b']);
		assert.equal(await get('order'),'@baseline\n# keep\nc\n');
		assert.equal(await get('c.undo.sql'),'SELECT 2;');
		await assert.rejects(saveSnapshot(config,latest,1,'SELECT 44;'),/boundary/);
	});
	it('does not compact migrations that were edited during verification', async () => {
		await put('order','a\n@baseline\n');
		await pair('a');
		const project = await m.check();
		await put('a.do.sql','SELECT 3;');
		await assert.rejects(saveSnapshot(m.process.state.config,project,1,'SELECT 42;'),/changed/);
		assert.equal(await get('a.do.sql'),'SELECT 3;');
		assert.equal(await get('order'),project.raw);
		await assert.rejects(get('snapshot.json'),/ENOENT/);
	});
	it('validates the snapshot pair, checksum and covered names', async () => {
		await put('order','@baseline\n');
		await put('snapshot.sql','SELECT 1;');
		await assert.rejects(m.check(),/Both/);
		await put('snapshot.json', JSON.stringify({ version: 1, sqlHash: hash('SELECT 1;'), entries: [entry(new Migration('old','do','undo'))] }));
		await m.check();
		await assert.rejects(m.newMigration('old'),/already in snapshot/);
		await put('snapshot.sql','corrupt');
		await assert.rejects(m.check(),/checksum/);
	});
	it('compares with a Git ref, including changed stable undo SQL', async () => {
		const git = (...args: string[]) => execFileSync('git',args,{ cwd: dir });
		await put('order','a\n@baseline\n');
		await pair('a');
		git('init','-q');
		git('add','.');
		git('-c','user.name=Test','-c','user.email=test@example.com','-c','commit.gpgsign=false','commit','-qm','base');
		await m.check('HEAD');
		await put('a.undo.sql','SELECT 3;');
		await assert.rejects(m.check('HEAD'),/DIVERGED/);
		await put('order','@baseline\na\n');
		await assert.rejects(m.check('HEAD'),/BEHIND/);
	});
});

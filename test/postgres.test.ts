import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Migrator, { Action } from '../src/index.js';
import { shadow } from '../src/snapshot.js';
import { hash } from '../src/project.js';

const address = process.env.DO_MIGRATE_TEST_URL;

describe('PostgreSQL integration', function () {
	this.timeout(90000);
	before(function () {
		if (!address) this.skip();
	});
	let dir: string;
	const file = (name: string) => path.join(dir,name);
	const setOrder = (order: string) => writeFile(file('order'), order);
	const migrator = (url: URL, allowDowngrade = false) => new Migrator({
		db: { connectionString: url.href }, migrations: { path: dir, schema: 'public', table: 'schema_versions', order_file: 'order' },
		shadowDatabaseUrl: address, allowDowngrade,
	});

	beforeEach(async () => {
		dir = await mkdtemp(path.join(os.tmpdir(),'do-migrate-pg-'));
		await setOrder('roles\nlabel\n@baseline\nitems\n');
		await writeFile(file('roles.do.sql'), 'CREATE TABLE roles(id serial PRIMARY KEY, title text); INSERT INTO roles(title) VALUES (\'admin\');');
		await writeFile(file('roles.undo.sql'), 'DROP TABLE roles;');
		await writeFile(file('label.do.sql'), 'ALTER TABLE roles ADD COLUMN label text;');
		await writeFile(file('label.undo.sql'), 'ALTER TABLE roles DROP COLUMN label;');
		await writeFile(file('items.do.sql'), 'CREATE TABLE items(role_id int REFERENCES roles);');
		await writeFile(file('items.undo.sql'), 'DROP TABLE items;');
	});
	afterEach(async () => rm(dir,{ recursive: true, force: true }));

	it('serializes competing runs and rolls back a failed branch switch', async () => {
		await shadow(address, async ({ url, db }) => {
			const m = migrator(url);
			const rollback = migrator(url,true);
			try {
				await m.inspect();
				assert.equal((await db.r<{ name: string | null }>('SELECT to_regclass(\'schema_versions\') AS name'))[0].name,null);
				const plans = await Promise.all([m.migrate(),m.migrate()]);
				assert.equal(plans.flat().filter(i => i.action === Action.Add).length,3);
				await setOrder('roles\n@baseline\n');
				await assert.rejects(m.migrate(),/BASELINE_DOWNGRADE/);
				await rollback.migrate();
				await setOrder('roles\nlabel\n@baseline\nitems\n');
				await m.migrate();
				await writeFile(file('items.do.sql'),'SELECT missing_column FROM roles;');
				await assert.rejects(m.migrate(),/missing_column/);
				assert.equal((await db.r('SELECT * FROM items')).length,0);
				assert.equal((await db.r('SELECT * FROM schema_versions')).length,3);
			} finally {
				await m.close();
				await rollback.close();
			}
		});
	});

	it('round trips seeded data through two snapshots, adoption and fresh restore', async () => {
		await shadow(address, async ({ url, db }) => {
			const m = migrator(url);
			try {
				await m.verify();
				await m.migrate();
				await db.q('INSERT INTO roles(title) VALUES (\'local\')');
				await m.prune({ keep: 1, exec: true });
				assert.equal(await readFile(file('order'),'utf8'),'label\n@baseline\nitems\n');
				assert.equal((await m.migrate())[0].action,Action.Adopt);
				await m.prune({ exec: true });
				assert.equal((await m.migrate())[0].action,Action.Adopt);
				assert.equal((await db.r('SELECT * FROM roles')).length,2);
				assert.ok((await m.inspect()).every(a => a.action === Action.Skip));
				await shadow(address, async ({ url, db }) => {
					const fresh = migrator(url);
					try {
						assert.equal((await fresh.migrate())[0].action, Action.Restore);
						assert.deepEqual(await db.r('SELECT title FROM roles'),[{ title: 'admin' }]);
						assert.deepEqual(await db.r('INSERT INTO roles DEFAULT VALUES RETURNING id'),[{ id: 2 }]);
						assert.ok((await fresh.inspect()).every(a => a.action === Action.Skip));
					} finally { await fresh.close(); }
				});
			} finally { await m.close(); }
		});
	});

	it('rolls back the legacy upgrade and new features together, then retries once', async () => {
		await shadow(address, async ({ url, db }) => {
			await setOrder('roles\n@baseline\nlabel\nitems\n');
			const up = await readFile(file('roles.do.sql'),'utf8');
			const down = await readFile(file('roles.undo.sql'),'utf8');
			await db.q(up);
			await db.q('CREATE TABLE schema_versions(name text UNIQUE,do_sql text,do_hash text,undo_sql text,undo_hash text,exec_date timestamptz DEFAULT now())');
			await db.q('INSERT INTO schema_versions VALUES (\'roles\',$1,$2,$3,$4,now())',[up,hash(up),down,hash(down)]);
			const m = migrator(url);
			try {
				const expected = await m.inspect();
				assert.deepEqual(expected.map(a => a.action),[Action.Upgrade,Action.Add,Action.Add]);
				const items = await readFile(file('items.do.sql'),'utf8');
				await writeFile(file('items.do.sql'),'SELECT missing_column FROM roles;');
				await assert.rejects(m.migrate(undefined,expected),/Stale plan/);
				await assert.rejects(m.migrate(),/missing_column/);
				assert.deepEqual(await db.r('SELECT name FROM schema_versions'),[{ name: 'roles' }]);
				assert.deepEqual(await db.r(`SELECT column_name FROM information_schema.columns WHERE
					table_schema = 'public' AND ((table_name = 'schema_versions' AND column_name IN ('position','type'))
					OR (table_name = 'roles' AND column_name = 'label'))`),[]);
				await writeFile(file('items.do.sql'),items);
				assert.deepEqual(await m.migrate(undefined,expected),expected);
				assert.deepEqual(await db.r('SELECT name, position::int, type FROM schema_versions ORDER BY position'),[
					{ name: 'roles', position: 1, type: 'stable' },
					{ name: 'label', position: 2, type: 'feature' },
					{ name: 'items', position: 3, type: 'feature' },
				]);
				assert.ok((await m.migrate()).every(a => a.action === Action.Skip));
			} finally { await m.close(); }
		});
	});

	it('upgrades a populated six-column table without rerunning SQL', async () => {
		await shadow(address, async ({ url, db }) => {
			await setOrder('roles\n@baseline\n');
			const up = await readFile(file('roles.do.sql'),'utf8');
			const down = await readFile(file('roles.undo.sql'),'utf8');
			await db.q(up);
			await db.q('CREATE TABLE schema_versions(name text UNIQUE,do_sql text,do_hash text,undo_sql text,undo_hash text,exec_date timestamptz)');
			await db.q('INSERT INTO schema_versions VALUES (\'roles\',$1,$2,$3,$4,now())',[up,hash(up),down,hash(down)]);
			const m = migrator(url);
			try {
				assert.deepEqual((await m.migrate()).map(a => a.action),[Action.Upgrade]);
				assert.equal((await m.inspect())[0].action,Action.Skip);
			} finally { await m.close(); }
		});
	});
});

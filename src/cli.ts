import fs from 'node:fs';
import { Command } from 'commander';
import Migrator, { type Config } from './index.js';
import { Reporter } from './report.js';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const program = new Command()
	.name('do-migrate')
	.description('Plan PostgreSQL migrations, or apply them with --exec')
	.version(pkg.version, '-v, --version')
	.option('--exec', 'Apply the migration or prune plan')
	.option('--allow-downgrade', 'Allow intentional rollback of stable migrations')
	.option('-V, --verbose', 'Show unchanged migrations')
	.option('--json', 'Output one JSON document')
	.option('--host <host>', 'Database hostname')
	.option('--port <port>', 'Database port', Number)
	.option('--database <name>', 'Database name')
	.option('--user <user>', 'Database user')
	.option('--password <password>', 'Database password')
	.option('--path <path>', 'Migration directory')
	.option('--schema-name <name>', 'Metadata schema')
	.option('--schema-table <name>', 'Metadata table');

let reporter: Reporter;
type Run = (migrator: Migrator, report: Reporter) => Promise<void>;

async function run(command: string, action: Run) {
	const opts = program.opts();
	reporter = new Reporter(!!opts.json, !!opts.verbose);
	if (opts.exec && !['migrate', 'prune'].includes(command)) throw new Error(`--exec is not valid for ${command}`);
	const config: Config = { db: {}, migrations: {}, allowDowngrade: opts.allowDowngrade };
	for (const key of ['host', 'port', 'database', 'user', 'password']) {
		if (opts[key] !== undefined) Object.assign(config.db!, { [key]: opts[key] });
	}
	if (opts.path) config.migrations!.path = opts.path;
	if (opts.schemaName) config.migrations!.schema = opts.schemaName;
	if (opts.schemaTable) config.migrations!.table = opts.schemaTable;
	const migrator = new Migrator(config);
	try {
		await action(migrator, reporter);
	} finally {
		await migrator.close();
	}
}

program.action(() => run('migrate', async (m, report) => {
	if (program.opts().exec) {
		await m.migrate(event => report.action(event));
		report.committed();
	} else {
		report.plan(await m.inspect());
	}
}));

program.command('new <name>').description('Create SQL files and insert a feature into order')
	.option('--before <feature>', 'Insert before this feature')
	.action((name, opts) => run('new', async (m, r) => r.result('new', await m.newMigration(name, opts.before))));

program.command('baseline').description('Move @baseline forward without connecting to PostgreSQL')
	.option('--until <name>', 'Include migrations through this name')
	.action(opts => run('baseline', async (m, r) => r.result('baseline', await m.baseline(opts.until))));

program.command('check').description('Validate order, migration pairs and snapshot')
	.option('--against-ref <ref>', 'Check stable history against a Git ref')
	.action(opts => run('check', async (m, r) => {
		const p = await m.check(opts.againstRef);
		r.result('check', { stable: p.stable, features: p.migrations.length - p.stable });
	}));

program.command('verify').description('Test apply, undo and replay on the shadow server')
	.action(() => run('verify', async (m, r) => r.result('verify', await m.verify())));

program.command('prune').description('Plan compaction of stable files, or generate and verify a snapshot with --exec')
	.option('--until <name>', 'Compact through this stable migration')
	.option('--keep <count>', 'Keep this many recent stable migrations', Number)
	.action(opts => run('prune', async (m, r) => {
		const result = await m.prune({ ...opts, exec: program.opts().exec });
		r.prune(result);
	}));

program.parseAsync(process.argv).catch(error => {
	(reporter ?? new Reporter(!!program.opts().json, false)).failed(error);
	process.exitCode = 1;
});

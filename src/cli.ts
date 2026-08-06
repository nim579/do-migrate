import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Command, Option } from '@commander-js/extra-typings';
import Migrator from './index.js';
import envConfig from './config.js';
import {
	createMigrateReporter,
	reportBaselineCreated,
	reportBaselineNextStep,
	reportPlan,
} from './report.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const pkg = JSON.parse(fs.readFileSync(path.resolve(__dirname, '../package.json'), 'utf8'));

type CliOpts = {
	exec?: boolean;
	verbose?: boolean;
	host?: string;
	port?: number;
	user?: string;
	password?: string;
	database?: string;
	schemaTable?: string;
	schemaName?: string;
	path?: string;
	name?: string;
};

function buildConfig(opts: CliOpts) {
	const config: typeof envConfig = {
		db: { ...envConfig.db },
		migrations: { ...envConfig.migrations },
	};

	if (opts.host) config.db.host = opts.host;
	if (opts.port) config.db.port = opts.port;
	if (opts.user) config.db.user = opts.user;
	if (opts.password) config.db.password = opts.password;
	if (opts.database) config.db.database = opts.database;
	if (opts.schemaTable) config.migrations.table = opts.schemaTable;
	if (opts.schemaName) config.migrations.schema = opts.schemaName;
	if (opts.path) config.migrations.path = opts.path;

	return config;
}

function addDbOptions(cmd: Command) {
	cmd
		.addOption(
			new Option('--host <host>', 'Database hostname')
				.env('MIGRATOR_DB_HOST')
				.default('localhost')
		)
		.addOption(
			new Option('--port <port>', 'Database port')
				.env('MIGRATOR_DB_PORT')
				.default(5432)
				.argParser(parseInt)
		)
		.addOption(
			new Option('--user <username>', 'Database user')
				.env('MIGRATOR_DB_USER')
		)
		.addOption(
			new Option('--password <password>', 'Database password')
				.env('MIGRATOR_DB_PASSWORD')
		)
		.addOption(
			new Option('--database <name>', 'Database name')
				.env('MIGRATOR_DB_DATABASE')
		)
		.addOption(
			new Option('--schema-table <name>', 'Migrator sync table name')
				.env('MIGRATOR_TABLE_NAME')
				.default('schema_versions')
		)
		.addOption(
			new Option('--schema-name <name>', 'Database schema name')
				.env('MIGRATOR_DB_SCHEMA_NAME')
				.default('public')
		)
		.addOption(
			new Option('--path <path>', 'Path to migrations files dir')
				.env('MIGRATOR_FILES_PATH')
		);

	return cmd;
}

async function runInspectOrMigrate(opts: CliOpts) {
	const config = buildConfig(opts);
	const migrator = new Migrator(config);

	try {
		if (opts.exec) {
			const plan = await migrator.inspect();
			const reporter = createMigrateReporter({
				verbose: opts.verbose,
				total: plan.length,
			});

			try {
				await migrator.migrate(event => reporter.onAction(event), plan);
				reporter.done();
			} catch (error) {
				reporter.done(error);
				throw error;
			}
		} else {
			const actions = await migrator.inspect();
			reportPlan(actions, { verbose: opts.verbose, execHint: true });
		}
	} finally {
		await migrator.close();
	}
}

async function runBaseline(opts: CliOpts) {
	const config = buildConfig(opts);
	const migrator = new Migrator(config);

	try {
		const result = await migrator.baseline(opts.name);
		reportBaselineCreated(result);

		if (opts.exec) {
			const applying = new Migrator(config);
			try {
				const plan = await applying.inspect();
				const reporter = createMigrateReporter({
					verbose: opts.verbose,
					total: plan.length,
				});

				try {
					await applying.migrate(event => reporter.onAction(event), plan);
					reporter.done();
				} catch (error) {
					reporter.done(error);
					throw error;
				}

				reportBaselineNextStep(true);
			} finally {
				await applying.close();
			}
		} else {
			reportBaselineNextStep(false);
		}
	} finally {
		await migrator.close();
	}
}

const program = new Command()
	.version(pkg.version, '-v, --version', 'output the current version')
	.description(pkg.description)
	.addOption(
		new Option('--exec', 'Execute migration. You must use this flag for run migrations')
	)
	.addOption(
		new Option('-V, --verbose', 'Show skipped migrations in the output')
	);

addDbOptions(program);

program.action(async (_opts, cmd) => {
	await runInspectOrMigrate(cmd.opts() as CliOpts);
});

const baselineCmd = program
	.command('baseline')
	.description('Dump schema into init_{timestamp}, set @baseline, move current migrations to @shrink')
	.addOption(new Option('--name <name>', 'Custom baseline migration name'))
	.addOption(new Option('--exec', 'Apply shrink/adopt to the database after rewriting order'))
	.addOption(new Option('-V, --verbose', 'Show skipped migrations in the output'));

addDbOptions(baselineCmd);

baselineCmd.action(async (_opts, cmd) => {
	await runBaseline(cmd.opts() as CliOpts);
});

program.parseAsync(process.argv).catch(err => {
	// eslint-disable-next-line no-console
	console.error(err instanceof Error ? err.message : err);
	process.exitCode = 1;
});

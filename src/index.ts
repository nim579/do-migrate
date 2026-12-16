import envConfig from './config.js';
import { DB, type DBConfig } from './db.js';
import { Process, type Notify, type PlanItem } from './process.js';
import { State } from './state.js';
import { createBaseline } from './baseline.js';
import { checkProject, newMigration, type StateConfig } from './project.js';
import { prune, verify, type PruneOptions } from './snapshot.js';

export type Config = {
	db?: DBConfig;
	migrations?: Partial<StateConfig>;
	allowDowngrade?: boolean;
	shadowDatabaseUrl?: string;
};

export default class Migrator {
	readonly process: Process;
	private readonly db: DB;
	private readonly files: StateConfig;
	private readonly shadowUrl?: string;

	constructor(config: Config = {}) {
		this.files = { ...envConfig.migrations, ...config.migrations };
		this.shadowUrl = config.shadowDatabaseUrl ?? envConfig.shadowDatabaseUrl;
		this.db = new DB({ ...envConfig.db, ...config.db }, 'migrator');
		this.process = new Process(this.db, new State(this.files), config.allowDowngrade ?? envConfig.allowDowngrade);
	}

	inspect() { return this.process.inspect(); }
	migrate(notify?: Notify, expected?: PlanItem[]) { return this.process.migrate(notify, expected); }
	baseline(until?: string) { return createBaseline(this.files, until); }
	newMigration(name: string, before?: string) { return newMigration(this.files, name, before); }
	check(ref?: string) { return checkProject(this.files, ref); }
	verify() { return verify(this.files, this.shadowUrl); }
	prune(options?: PruneOptions) { return prune(this.files, options, this.shadowUrl); }
	close() { return this.db.end(); }
}

export { Process, State, createBaseline };
export { Action, type PlanItem, type MigrateEvent } from './process.js';
export { Migration } from './project.js';

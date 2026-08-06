import envConfig from './config.js';
import { DB } from './db.js';
import { Process, Action } from './process.js';
import { State, Migration } from './state.js';
import { createBaseline, type BaselineResult } from './baseline.js';

export default class Migrator {
	process: Process;
	private db: DB;
	private config: typeof envConfig;

	constructor(userConf?: { db?: Partial<typeof envConfig.db>; migrations?: Partial<typeof envConfig.migrations> }) {
		const config = userConf
			? {
				db: { ...envConfig.db, ...userConf.db },
				migrations: { ...envConfig.migrations, ...userConf.migrations },
			}
			: envConfig;

		this.config = config;
		this.db = new DB(config.db, 'migrator');
		const state = new State(this.db, config.migrations);

		this.process = new Process(this.db, state);
	}

	inspect() {
		return this.process.inspect();
	}

	migrate(
		notify?: (action: { name: string; action: Action; success: boolean; durationMs: number }) => void,
		userActions?: { name: string; action: Action }[]
	) {
		return this.process.migrate(notify, userActions);
	}

	/**
	 * Dump live schema into init_{timestamp}, rewrite order with @baseline,
	 * and move previous migrations into @shrink. Does not apply to DB —
	 * call migrate() / --exec afterwards.
	 */
	baseline(name?: string): Promise<BaselineResult> {
		return createBaseline({
			db: this.config.db,
			migrations: this.config.migrations,
			name,
		});
	}

	async close() {
		await this.db.end();
	}
}

export type Config = typeof envConfig;

export {
	Process,
	State,
	Action,
	Migration,
	createBaseline,
};

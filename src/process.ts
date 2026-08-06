import { DB } from './db.js';
import { State } from './state.js';

export enum Action {
	Skip = 'skip',
	Shrink = 'shrink',
	Remove = 'remove',
	Change = 'change',
	Add = 'add',
	/** Insert history row without executing do.sql (baseline on non-empty DB). */
	Adopt = 'adopt',
}

export type PlanItem = { name: string; action: Action };

function sleep(time = 1) {
	return new Promise(resolve => setTimeout(resolve, time));
}

export class Process {
	db: DB;
	state: State;

	constructor(db: DB, state: State) {
		this.db = db;
		this.state = state;
	}

	async inspect(): Promise<PlanItem[]> {
		await this.state.isReady;

		const history = this.state.table.map(item => item.name);
		const shrinkSet = new Set(this.state.shrinkNames);
		const baselineNames = this.state.baselineMigrations.map(m => m.name);
		const featureNames = this.state.featureMigrations.map(m => m.name);

		const plan: PlanItem[] = [];

		// 1) Explicit @shrink — drop history without undo
		for (const name of this.state.shrinkNames) {
			if (history.includes(name)) {
				plan.push({ name, action: Action.Shrink });
			}
		}

		const remainingHistory = history.filter(name => !shrinkSet.has(name));
		const hadHistory = history.length > 0;
		const willShrink = this.state.shrinkNames.some(name => history.includes(name));

		// 2) Baseline zone — match by name only (no hash).
		// New names: adopt when replacing history via @shrink on a live DB; otherwise add (execute).
		for (const name of baselineNames) {
			if (remainingHistory.includes(name)) {
				plan.push({ name, action: Action.Skip });
			} else {
				plan.push({
					name,
					action: hadHistory && willShrink ? Action.Adopt : Action.Add,
				});
			}
		}

		// History still present after shrinks, excluding current baseline names → feature-zone diff
		const featureHistory = remainingHistory.filter(name => !baselineNames.includes(name));

		// 3) Feature zone — classic ordered diff with hash check
		const skipActions: PlanItem[] = [];
		const removeActions: PlanItem[] = [];
		const addActions: PlanItem[] = [];
		let diffIndex = 0;

		while (diffIndex < featureHistory.length && diffIndex < featureNames.length) {
			const histName = featureHistory[diffIndex];
			const orderName = featureNames[diffIndex];
			const sameName = histName === orderName;
			const sameHash = this.state.tableByName[histName]?.hash.do ===
				this.state.migrationsByName[orderName]?.hash.do;

			if (sameName && sameHash) {
				skipActions.push({ name: histName, action: Action.Skip });
				diffIndex++;
			} else {
				break;
			}
		}

		for (let i = diffIndex; i < featureHistory.length; i++) {
			removeActions.unshift({ name: featureHistory[i], action: Action.Remove });
		}

		for (let i = diffIndex; i < featureNames.length; i++) {
			addActions.push({ name: featureNames[i], action: Action.Add });
		}

		return [...plan, ...skipActions, ...removeActions, ...addActions];
	}

	async migrate(
		notify?: (action: { name: string; action: Action; success: boolean; durationMs: number }) => void,
		userActions?: PlanItem[]
	) {
		const actions = userActions || await this.inspect();

		await this.db.transaction(async db => {
			for (const item of actions) {
				await sleep(100);
				const started = Date.now();

				try {
					switch (item.action) {
					case Action.Shrink:
						await this.shrink(item.name, db);
						break;
					case Action.Remove:
						await this.remove(item.name, db);
						break;
					case Action.Add:
						await this.add(item.name, db, false);
						break;
					case Action.Adopt:
						await this.add(item.name, db, true);
						break;
					case Action.Change:
						await this.change(item.name, db);
						break;
					case Action.Skip:
						break;
					}

					if (notify) {
						notify({ ...item, success: true, durationMs: Date.now() - started });
					}
				} catch (error) {
					if (notify) {
						notify({ ...item, success: false, durationMs: Date.now() - started });
					}
					throw error;
				}
			}
		});
	}

	private async shrink(name: string, db = this.db) {
		await db.q(`DELETE FROM ${this.state.tableName} WHERE name = $1`, [name]);
	}

	private async remove(name: string, db = this.db) {
		const current = this.state.tableByName[name];

		if (current?.sql.undo)
			await db.q(current.sql.undo);

		await db.q(`DELETE FROM ${this.state.tableName} WHERE name = $1`, [name]);
	}

	private async add(name: string, db = this.db, adopt = false) {
		const migration = this.state.migrationsByName[name];

		if (!migration) {
			throw new Error(`Migration "${name}" not found in order`);
		}

		if (!adopt) {
			await db.q(migration.sql.do);
		}

		await db.q(/*sql*/`
			INSERT INTO ${this.state.tableName} (name, do_sql, do_hash, undo_sql, undo_hash, exec_date)
			VALUES ($1, $2, $3, $4, $5, $6)
		`, [
			name,
			migration.do.sql, migration.do.hash,
			migration.undo.sql, migration.undo.hash,
			new Date(),
		]);
	}

	private async change(name: string, db = this.db) {
		const current = this.state.tableByName[name];
		const migration = this.state.migrationsByName[name];

		if (!migration) {
			throw new Error(`Migration "${name}" not found in order`);
		}

		if (current?.sql.undo)
			await db.q(current.sql.undo);

		await db.q(migration.sql.do);

		await db.q(/*sql*/`
			UPDATE ${this.state.tableName}
			SET
				do_sql = $2,
				do_hash = $3,
				undo_sql = $4,
				undo_hash = $5,
				exec_date = $6
			WHERE name = $1
		`, [
			name,
			migration.do.sql, migration.do.hash,
			migration.undo.sql, migration.undo.hash,
			new Date(),
		]);
	}
}

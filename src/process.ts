import { DB } from './db.js';
import { State } from './state.js';
import { Action, plan, type History, type PlanItem } from './plan.js';
import { hash, readProject, type Project } from './project.js';
import { restore, assertEmpty, executeDo } from './snapshot.js';

export { Action, type PlanItem } from './plan.js';

export type MigrateEvent = PlanItem & { success: boolean; durationMs: number };
export type Notify = (event: MigrateEvent) => void;

export class Process {
	constructor(readonly db: DB, readonly state: State, readonly allowDowngrade = false) {}

	private async prepare(db: DB, project: Project) {
		await this.state.lock(db);
		const history = await this.state.read(db);
		const actions = plan(history, project, this.allowDowngrade);
		if (actions.some(a => a.action === Action.Restore)) await assertEmpty(db, this.state.tableName);
		return { history, actions };
	}

	async inspect(): Promise<PlanItem[]> {
		const project = await readProject(this.state.config);
		return this.db.transaction(async db => (await this.prepare(db, project)).actions);
	}

	async migrate(notify?: Notify, expected?: PlanItem[]) {
		const project = await readProject(this.state.config);
		return this.db.transaction(async db => {
			const { history, actions } = await this.prepare(db, project);
			const denied = actions.find(item => item.blocked);
			if (denied) throw new Error(denied.blocked + ' (' + denied.name + ')');
			if (expected && JSON.stringify(actions) !== JSON.stringify(expected)) throw new Error('Stale plan. Inspect again');
			if (!history.legacy && !history.migrations.length && !history.snapshot &&
				!actions.some(a => a.action === Action.Restore)) await this.state.create(db);
			for (const item of actions) {
				const start = Date.now();
				try {
					await this.apply(db, project, history, item);
				} catch (error) {
					notify?.({ ...item, success: false, durationMs: Date.now() - start });
					throw error;
				}
				notify?.({ ...item, success: true, durationMs: Date.now() - start });
			}
			return actions;
		});
	}

	private async apply(db: DB, project: Project, history: History, item: PlanItem) {
		const table = this.state.tableName;
		const { name, action, position } = item;
		const floor = project.snapshot?.manifest.entries.length ?? 0;
		const index = position! - floor - 1;
		const migration = project.migrations[index];

		switch (action) {
		case Action.Skip: return;
		case Action.Upgrade: return this.state.upgrade(db, history, project);
		case Action.Restore:
		case Action.Adopt: {
			const snapshot = project.snapshot!;
			if (action === Action.Restore) {
				await restore(db, snapshot.sql);
				await this.state.create(db);
			} else await db.q(`DELETE FROM ${table} WHERE position <= $1`, [floor]);
			const metadata = JSON.stringify(snapshot.manifest);
			await db.q(`INSERT INTO ${table} (name, do_sql, do_hash, undo_sql, undo_hash, position, type)
				VALUES ('@snapshot', $1, $2, NULL, $3, 0, 'snapshot')`, [metadata, hash(metadata), hash('')]);
			return;
		}
		case Action.Remove: {
			const current = history.migrations[position! - (history.snapshot?.entries.length ?? 0) - 1];
			await db.q(current.undoSql);
			await db.q(`DELETE FROM ${table} WHERE name = $1`, [name]);
			return;
		}
		case Action.Promote:
		case Action.UpdateUndo:
			await db.q(`UPDATE ${table} SET type = $2, undo_sql = $3, undo_hash = $4 WHERE name = $1`,
				[name, index < project.stable ? 'stable' : 'feature', migration.undoSql, migration.undoHash]);
			return;
		case Action.Add:
			await executeDo(db, migration);
			await db.q(`INSERT INTO ${table} (name, do_sql, do_hash, undo_sql, undo_hash, position, type)
				VALUES ($1, $2, $3, $4, $5, $6, $7)`,
			[name, migration.doSql, migration.doHash, migration.undoSql, migration.undoHash, position,
				index < project.stable ? 'stable' : 'feature']);
		}
	}
}

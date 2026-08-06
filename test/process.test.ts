import assert from 'node:assert';
import { Action, Process } from '../src/process.js';
import { Migration } from '../src/state.js';
import * as config from '../src/config.js';
import { MockedDB, MockedState } from './mocks.js';

function migrations(...names: string[]) {
	return names.map(n => new Migration(n, n, `undo_${n}`));
}

describe('Process', () => {
	let db: MockedDB;
	let state: MockedState;

	beforeEach(() => {
		db = new MockedDB(config.db, 'fake');
		state = new MockedState(db, config.migrations);
	});

	describe('inspect()', () => {
		it('No changes', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('1', '2', '3');
			state.setFeatures(migrations('1', '2', '3'));

			assert.deepEqual(await migrator.inspect(), [
				{ name: '1', action: Action.Skip },
				{ name: '2', action: Action.Skip },
				{ name: '3', action: Action.Skip },
			]);
		});

		it('Explicit @shrink', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('1', '2', '3', '4', '5');
			state.setOrder([], migrations('3', '4', '5'), ['1', '2']);

			assert.deepEqual(await migrator.inspect(), [
				{ name: '1', action: Action.Shrink },
				{ name: '2', action: Action.Shrink },
				{ name: '3', action: Action.Skip },
				{ name: '4', action: Action.Skip },
				{ name: '5', action: Action.Skip },
			]);
		});

		it('Baseline adopt + shrink', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('init', 'f1', 'f2', 'f3');
			state.setOrder(migrations('init_2026'), [], ['init', 'f1', 'f2', 'f3']);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'init', action: Action.Shrink },
				{ name: 'f1', action: Action.Shrink },
				{ name: 'f2', action: Action.Shrink },
				{ name: 'f3', action: Action.Shrink },
				{ name: 'init_2026', action: Action.Adopt },
			]);
		});

		it('Baseline add on empty history', async () => {
			const migrator = new Process(db, state);
			state.table = [];
			state.setOrder(migrations('init_2026'), migrations('f1'), []);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'init_2026', action: Action.Add },
				{ name: 'f1', action: Action.Add },
			]);
		});

		it('Baseline add on live DB without shrink runs do', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('init_2026', 'f1');
			state.setOrder(migrations('init_2026', 'seed'), migrations('f1'), []);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'init_2026', action: Action.Skip },
				{ name: 'seed', action: Action.Add },
				{ name: 'f1', action: Action.Skip },
			]);
		});

		it('Baseline zone ignores hash changes', async () => {
			const migrator = new Process(db, state);
			state.table = [
				new Migration('init', 'old', 'undo'),
				new Migration('f1', 'f1', 'undo_f1'),
			];
			state.setOrder(
				[new Migration('init', 'new_sql', 'undo')],
				[new Migration('f1', 'f1', 'undo_f1')],
			);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'init', action: Action.Skip },
				{ name: 'f1', action: Action.Skip },
			]);
		});

		it('Remove feature after baseline (undo)', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('init', 'f4', 'f5', 'f6');
			state.setOrder(migrations('init'), migrations('f5', 'f6'), []);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'init', action: Action.Skip },
				{ name: 'f6', action: Action.Remove },
				{ name: 'f5', action: Action.Remove },
				{ name: 'f4', action: Action.Remove },
				{ name: 'f5', action: Action.Add },
				{ name: 'f6', action: Action.Add },
			]);
		});

		it('Shrink feature into baseline via @shrink (no undo)', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('init', 'f4', 'f5', 'f6');
			state.setOrder(
				[new Migration('init', 'init_with_f4', 'undo')],
				migrations('f5', 'f6'),
				['f4']
			);

			assert.deepEqual(await migrator.inspect(), [
				{ name: 'f4', action: Action.Shrink },
				{ name: 'init', action: Action.Skip },
				{ name: 'f5', action: Action.Skip },
				{ name: 'f6', action: Action.Skip },
			]);
		});

		it('Add', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('1', '2', '3');
			state.setFeatures(migrations('1', '2', '3', '4', '5'));

			assert.deepEqual(await migrator.inspect(), [
				{ name: '1', action: Action.Skip },
				{ name: '2', action: Action.Skip },
				{ name: '3', action: Action.Skip },
				{ name: '4', action: Action.Add },
				{ name: '5', action: Action.Add },
			]);
		});

		it('Change simple', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('3', '4', '5');
			state.setFeatures([
				new Migration('3', '3', 'undo_3'),
				new Migration('4', '4', 'undo_4'),
				new Migration('5', '5.1', 'undo_5'),
			]);

			assert.deepEqual(await migrator.inspect(), [
				{ name: '3', action: Action.Skip },
				{ name: '4', action: Action.Skip },
				{ name: '5', action: Action.Remove },
				{ name: '5', action: Action.Add },
			]);
		});

		it('Change center', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('1', '2', '3', '4', '5');
			state.setFeatures([
				new Migration('1', '1', 'u'),
				new Migration('2', '2', 'u'),
				new Migration('3', '3.1', 'u'),
				new Migration('4', '4', 'u'),
				new Migration('5', '5', 'u'),
			]);

			assert.deepEqual(await migrator.inspect(), [
				{ name: '1', action: Action.Skip },
				{ name: '2', action: Action.Skip },
				{ name: '5', action: Action.Remove },
				{ name: '4', action: Action.Remove },
				{ name: '3', action: Action.Remove },
				{ name: '3', action: Action.Add },
				{ name: '4', action: Action.Add },
				{ name: '5', action: Action.Add },
			]);
		});

		it('Empty order removes remaining history once', async () => {
			const migrator = new Process(db, state);
			state.table = migrations('1', '2');
			state.setFeatures([]);

			assert.deepEqual(await migrator.inspect(), [
				{ name: '2', action: Action.Remove },
				{ name: '1', action: Action.Remove },
			]);
		});
	});

	describe('migrate()', () => {
		it('applies shrink without undo and adopt without do', async () => {
			const db = new MockedDB(config.db, 'fake');
			const state = new MockedState(db, config.migrations);
			const migrator = new Process(db, state);

			state.table = [
				new Migration('old', 'create old', 'drop old'),
				new Migration('keep', 'create keep', 'drop keep'),
			];
			state.setOrder(
				[new Migration('init_new', 'create all', 'drop all')],
				[new Migration('keep', 'create keep', 'drop keep')],
				['old']
			);

			const actions: { name: string; action: Action, success: boolean; durationMs: number }[] = [];

			await migrator.migrate(action => {
				actions.push(action);
			});

			assert.equal(actions.length, 3);
			assert.equal(actions[0].name, 'old');
			assert.equal(actions[0].action, Action.Shrink);
			assert.equal(actions[0].success, true);
			assert.equal(typeof actions[0].durationMs, 'number');
			assert.equal(actions[1].action, Action.Adopt);
			assert.equal(actions[2].action, Action.Skip);
			const undoCalls = db.requests.filter(r => r.query === 'drop old');
			const doCalls = db.requests.filter(r => r.query === 'create all');
			const deletes = db.requests.filter(r => r.query.includes('DELETE FROM'));
			const inserts = db.requests.filter(r => r.query.includes('INSERT INTO'));

			assert.equal(undoCalls.length, 0, 'shrink must not run undo');
			assert.equal(doCalls.length, 0, 'adopt must not run do');
			assert.ok(deletes.some(d => d.values[0] === 'old'));
			assert.ok(inserts.some(i => i.values[0] === 'init_new'));
		});

		it('remove runs undo', async () => {
			const db = new MockedDB(config.db, 'fake');
			const state = new MockedState(db, config.migrations);
			const migrator = new Process(db, state);

			state.table = [
				new Migration('a', 'do_a', 'undo_a'),
				new Migration('b', 'do_b', 'undo_b'),
			];
			state.setFeatures([
				new Migration('a', 'do_a', 'undo_a'),
			]);

			await migrator.migrate();

			assert.ok(db.requests.some(r => r.query === 'undo_b'));
			assert.ok(db.requests.some(r => r.query.includes('DELETE FROM') && r.values[0] === 'b'));
		});
	});
});

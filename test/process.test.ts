import assert from 'node:assert/strict';
import { LegacyMismatchError, plan, type History } from '../src/plan.js';
import { checkAgainst, entry, hash, Migration, type Project, type Manifest } from '../src/project.js';
import { pruneCount } from '../src/snapshot.js';

function migrations(names: string) {
	return names.split('').map(n => new Migration(n, 'do ' + n, 'undo ' + n));
}

function manifest(names: string): Manifest {
	return { version: 1, entries: migrations(names).map(entry), sqlHash: hash(names) };
}

function target(stable: string, features = '', snapshot = ''): Project {
	return { raw: '', stable: stable.length, migrations: migrations(stable + features),
		snapshot: snapshot ? { sql: snapshot, manifest: manifest(snapshot) } : undefined };
}

function db(stable: string, features = '', snapshot = ''): History {
	return { stable: stable.length, migrations: migrations(stable + features), snapshot: snapshot ? manifest(snapshot) : undefined };
}

function steps(history: History, project: Project, allow = false) {
	return plan(history, project, allow).map(i => i.action + ' ' + i.name);
}

describe('plan', () => {
	it('switches branches in reverse then forward order', () => {
		assert.deepEqual(steps(db('a','bc'),target('a','de')), ['skip a','remove c','remove b','add d','add e']);
		assert.deepEqual(steps(db('','bc'),target('')), ['remove c','remove b']);
	});
	it('replays the suffix after reordering or changing a feature', () => {
		const source = db('a','bc');
		assert.deepEqual(steps(source,target('a','cb')), ['skip a','remove c','remove b','add c','add b']);
		source.migrations[1] = new Migration('b','old','undo b');
		assert.deepEqual(steps(source,target('a','bc')), ['skip a','remove c','remove b','add b','add c']);
	});
	it('promotes unchanged features without replay, including a partial release', () => {
		assert.deepEqual(steps(db('a','bc'),target('ab','c')), ['skip a','promote b','skip c']);
	});
	it('refreshes only the undo SQL when appropriate', () => {
		const source = db('','ab');
		source.migrations[0] = new Migration('a','do a','old');
		assert.deepEqual(steps(source,target('','ab')), ['update-undo a','skip b']);
	});
	it('shows the full blocked downgrade with or without a target feature', () => {
		for (const tail of ['','d']) {
			const items = plan(db('ab','c'),target('a',tail));
			assert.deepEqual(items.map(i => i.name), ['a','c','b',...tail]);
			assert.match(items[2].blocked!, /BASELINE_DOWNGRADE/);
			assert.ok(plan(db('ab','c'),target('a',tail),true).every(i => !i.blocked));
		}
	});
	it('never allows rewriting either stable SQL file, order or type', () => {
		for (const dest of [target('ba'),target('ac'),target('a','b')]) {
			assert.throws(() => plan(db('ab'),dest,true), /BASELINE_DIVERGED/);
		}
		for (const b of [new Migration('b','do b','different'), new Migration('b','different','undo b')]) {
			const dest = target('ab');
			dest.migrations[1] = b;
			assert.throws(() => plan(db('ab'),dest,true), /BASELINE_DIVERGED/);
		}
	});
	it('blocks auto-generated v3 schema drops even on explicit downgrade', () => {
		const source = db('a');
		source.migrations[0] = new Migration('a','old','-- Undo for baseline snapshot.\nDROP SCHEMA public CASCADE;');
		assert.match(plan(source,target(''),true)[0].blocked!, /UNSAFE_UNDO/);
	});
	it('restores a fresh DB and applies both remaining zones', () => {
		const items = plan(db(''),target('c','d','ab'));
		assert.deepEqual(items.map(i => [i.action,i.position]), [['restore',undefined],['add',3],['add',4]]);
	});
	it('adopts only an exact prefix without applying or undoing it', () => {
		const to = target('c','e','ab');
		assert.deepEqual(steps(db('abc','d'),to), ['adopt b','skip c','remove d','add e']);
		assert.throws(() => plan(db('a'),to,true), /SNAPSHOT_GAP/);
		assert.throws(() => plan(db('a','x'),to), /DIVERGED/);
		assert.throws(() => plan(db('ba'),to), /DIVERGED/);
	});
	it('handles later compactions, old tags and the hard rollback boundary', () => {
		assert.deepEqual(steps(db('bc','','a'),target('','','abc')), ['adopt c']);
		assert.deepEqual(steps(db('c','','ab'),target('ab'),true), ['remove c']);
		assert.deepEqual(steps(db('c','','ab'),target('bc','d','a')), ['skip c','add d']);
		assert.throws(() => plan(db('c','','ab'),target('a'),true), /BELOW_PRUNE_BOUNDARY/);
		const changed = target('c','','ab');
		changed.snapshot!.manifest.sqlHash = hash('changed');
		assert.throws(() => plan(db('c','','ab'),changed), /checksum/);
	});
	it('converts only matching legacy rows regardless of timestamp ties', () => {
		const legacy = { ...db('','ba'), legacy: true };
		assert.deepEqual(steps(legacy,target('ab')), ['upgrade schema_versions']);
		for (const dest of [target('a'), target('abc'), target('ac'), target('','','ab')]) {
			assert.throws(() => plan(legacy,dest,true), /LEGACY_MISMATCH/);
		}
	});
	it('upgrades an exact legacy baseline then adds only new features in order', () => {
		const legacy = { ...db('', 'ba'), legacy: true };
		const project = target('ab', 'cd');
		const items = plan(legacy, project);
		assert.deepEqual(items.map(i => [i.action, i.name, i.position]), [
			['upgrade', 'schema_versions', undefined], ['add', 'c', 3], ['add', 'd', 4],
		]);
		assert.deepEqual(items.slice(1), plan(db('ab'), project).slice(2));
		assert.deepEqual(steps({ ...db('', 'badc'), legacy: true }, project), ['upgrade schema_versions']);
		assert.deepEqual(steps({ ...db(''), legacy: true }, target('a', 'b')), ['upgrade schema_versions', 'add a', 'add b']);
	});
	it('never infers a baseline from a partial feature history or a changed SQL pair', () => {
		const legacy = { ...db('', 'ab'), legacy: true };
		for (const dest of [target('', 'abc'), target('a', 'bc'), target('ac', 'b'), target('abx', 'c'), target('ab','c','x')]) {
			assert.throws(() => plan(legacy, dest, true), /LEGACY_MISMATCH/);
		}
		for (const changed of [new Migration('b', 'edited', 'undo b'), new Migration('b', 'do b', 'edited')]) {
			const dest = target('ab', 'cd');
			dest.migrations[1] = changed;
			assert.throws(() => plan(legacy, dest, true), /LEGACY_MISMATCH/);
		}
	});
	it('reports each legacy difference without exposing SQL contents', () => {
		const source = { ...db('', 'abc'), legacy: true };
		const dest = target('ab', 'd');
		source.migrations[0] = new Migration('a', 'sensitive SQL', 'undo a');
		source.migrations[1] = new Migration('b', 'do b', 'undo b\r\n');
		dest.migrations[1] = new Migration('b', 'do b', 'undo b\n');
		assert.throws(() => plan(source, dest, true), error => {
			assert.ok(error instanceof LegacyMismatchError);
			assert.equal(error.code, 'LEGACY_MISMATCH');
			assert.deepEqual(error.details?.onlyInDatabase, ['c']);
			assert.deepEqual(error.details?.onlyInOrder, ['d']);
			assert.deepEqual(error.details?.changed.map(c => [c.file, c.lineEndingsOnly]),
				[['a.do.sql', false], ['b.undo.sql', true]]);
			assert.match(error.message, /a\.do\.sql/);
			assert.match(error.message, /b\.undo\.sql.*CRLF\/LF only/);
			assert.doesNotMatch(error.message + JSON.stringify(error.details), /sensitive SQL/);
			return true;
		});
	});
	it('explains why a pruned checkout cannot upgrade a populated legacy table', () => {
		assert.throws(() => plan({ ...db('', 'ab'), legacy: true }, target('b', '', 'a')), /LEGACY_MISMATCH: Snapshot present/);
	});
	it('checks stable SQL across compaction in Git', () => {
		checkAgainst(target('b','c','a'), target('ab'));
		assert.throws(() => checkAgainst(target('a','x'),target('ab')), /BEHIND/);
		assert.throws(() => checkAgainst(target('ax'),target('ab')), /DIVERGED/);
		assert.throws(() => checkAgainst(target('ab'),target('b','','a')), /snapshot/);
	});
	it('limits prune to the requested stable prefix', () => {
		const p = target('abc','d');
		assert.equal(pruneCount(p,{}),3);
		assert.equal(pruneCount(p,{ keep: 2 }),1);
		assert.equal(pruneCount(p,{ keep: 9 }),0);
		assert.equal(pruneCount(p,{ until: 'b' }),2);
		for (const opts of [{ until: 'd' },{ keep: -1 },{ keep: 1.5 },{ keep: 1, until: 'a' }]) {
			assert.throws(() => pruneCount(p,opts));
		}
	});
});

describe('release and snapshot transition matrix', () => {
	it('reaches the exact target or refuses an unavailable prefix', function () {
		this.timeout(10000);
		const chain = 'abcdef';
		const tails = ['', 'x', 'xy', 'yx', 'z'];
		const states: { floor: number; length: number; names: string; source: History; dest: Project }[] = [];
		for (let length = 0; length <= chain.length; length++) {
			for (let floor = 0; floor <= length; floor++) {
				for (const tail of tails) {
					const prefix = chain.slice(0, floor);
					const active = chain.slice(floor, length);
					const names = prefix + active + tail;
					states.push({ floor, length, names, source: db(active,tail,prefix), dest: target(active,tail,prefix) });
				}
			}
		}

		for (const from of states) {
			for (const to of states) {
				const canRestore = from.names.length === 0;
				if (to.length < from.floor || (to.floor > from.length && !canRestore)) {
					assert.throws(() => plan(from.source,to.dest,true), /BELOW_PRUNE_BOUNDARY|DIVERGED|SNAPSHOT_GAP/);
					continue;
				}
				const preview = plan(from.source,to.dest);
				assert.equal(preview.some(item => item.blocked), from.length > to.length);
				const applied = [...from.names];
				for (const step of plan(from.source,to.dest,true)) {
					assert.ok(!step.blocked);
					if (step.action === 'restore') {
						assert.ok(canRestore);
						applied.push(...chain.slice(0,to.floor));
					}
					if (step.action === 'remove') {
						assert.ok(step.position! > from.floor);
						assert.equal(applied.length,step.position);
						assert.equal(applied.pop(),step.name);
					}
					if (step.action === 'add') {
						applied.push(step.name);
						assert.equal(applied.length,step.position);
					}
				}
				assert.equal(applied.join(''),to.names);
			}
		}
	});
});

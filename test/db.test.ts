import assert from 'node:assert';
import { sql } from '../src/db.js';

describe('sql helper', () => {
	it('binds template values', () => {
		const result = sql`SELECT * FROM t WHERE a = ${1} AND b = ${'x'}`;
		assert.equal(result.query, 'SELECT * FROM t WHERE a = $1 AND b = $2');
		assert.deepEqual(result.values, [1, 'x']);
	});
});

import assert from 'node:assert';
import { Action } from '../src/process.js';
import { countByAction } from '../src/report.js';

describe('report helpers', () => {
	it('countByAction', () => {
		assert.deepEqual(
			countByAction([
				{ name: 'a', action: Action.Skip },
				{ name: 'b', action: Action.Skip },
				{ name: 'c', action: Action.Add },
			]),
			{ [Action.Skip]: 2, [Action.Add]: 1 }
		);
	});
});

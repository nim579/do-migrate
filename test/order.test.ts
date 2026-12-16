import assert from 'node:assert/strict';
import { baselineOrder, parseOrder } from '../src/order.js';

describe('order', () => {
	it('supports plain lists, comments, blank lines and stable sections', () => {
		assert.deepEqual(parseOrder('a\nb'), { baseline: [], features: ['a','b'], hasBaseline: false });
		assert.deepEqual(parseOrder('a\n # comment\n\n @baseline\n b\n'), { baseline: ['a'], features: ['b'], hasBaseline: true });
	});
	for (const content of ['a\n@baseline\na', '@baseline\n@baseline', 'a\n@shrink', '~inited~', '~shrink~', '@other', '../a', '<<<<<<< HEAD']) {
		it('rejects ' + JSON.stringify(content), () => assert.throws(() => parseOrder(content)));
	}
	it('promotes only through the specified migration and preserves comments', () => {
		const raw = '# init\r\na\r\n@baseline\r\nb\r\n# feature\r\nc\r\n';
		const next = baselineOrder(raw, 'b');
		assert.equal(next, '# init\r\na\r\nb\r\n@baseline\r\n# feature\r\nc\r\n');
		assert.equal(baselineOrder(next, 'b'), next);
		assert.throws(() => baselineOrder(next, 'a'), /backwards/);
		assert.throws(() => baselineOrder(next, 'other'), /Unknown/);
	});
	it('promotes all, including a final line without a newline', () => {
		assert.equal(baselineOrder('a\nb'), 'a\nb\n@baseline\n');
	});
});

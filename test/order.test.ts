import assert from 'node:assert';
import { parseOrder, serializeOrder } from '../src/order.js';

describe('parseOrder', () => {
	it('parses plain list without directives', () => {
		const parsed = parseOrder('a\nb\nc\n');
		assert.deepEqual(parsed, {
			baseline: [],
			features: ['a', 'b', 'c'],
			shrink: [],
			hasBaseline: false,
		});
	});

	it('parses @baseline and @shrink', () => {
		const parsed = parseOrder(`
# comment
init_a
init_b
@baseline
feature_1
feature_2

@shrink
old_1
old_2
`);
		assert.deepEqual(parsed, {
			baseline: ['init_a', 'init_b'],
			features: ['feature_1', 'feature_2'],
			shrink: ['old_1', 'old_2'],
			hasBaseline: true,
		});
	});

	it('rejects duplicate @baseline', () => {
		assert.throws(() => parseOrder('a\n@baseline\nb\n@baseline\n'), /only one @baseline/);
	});

	it('rejects migration before overlap with @shrink', () => {
		assert.throws(() => parseOrder('a\n@baseline\nb\n@shrink\na\n'), /both in order and @shrink/);
	});

	it('rejects duplicate names', () => {
		assert.throws(() => parseOrder('a\na\n'), /duplicate/);
	});

	it('roundtrips serialize', () => {
		const parsed = parseOrder('init\n@baseline\nf1\n\n@shrink\nold\n');
		const again = parseOrder(serializeOrder(parsed));
		assert.deepEqual(again, parsed);
	});
});

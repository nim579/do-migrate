import { baselineOrder, parseOrder } from './order.js';
import { changeFiles, checkProject, type StateConfig } from './project.js';

export async function createBaseline(config: StateConfig, until?: string) {
	const { raw } = await checkProject(config);
	const next = baselineOrder(raw, until);
	if (raw !== next) await changeFiles(config, new Map([[config.order_file, raw]]), new Map([[config.order_file, next]]));
	return { through: parseOrder(next).baseline.at(-1), changed: raw !== next };
}

import dotenv from 'dotenv';
import path from 'node:path';
import { DBConfig } from './db.js';
import { StateConfig } from './state.js';

if (process.env.NODE_ENV) {
	dotenv.config({ path: `.env.${process.env.NODE_ENV}.local`, quiet: true });
	dotenv.config({ path: `.env.${process.env.NODE_ENV}`, quiet: true });
}

dotenv.config({ path: '.env.local', quiet: true });
dotenv.config({ path: '.env', quiet: true });

export function get<T = string | number | boolean | null>(name: string, def?: null): T
export function get<T = string | number | boolean | null>(name: string, def: T): T
export function get<T = string | number | boolean | null>(name: string, def: T): T {
	const value = process.env[name] != null
		? process.env[name]
		: def != null
			? def
			: null;

	if (value && typeof value === 'string') {
		try {
			return JSON.parse(value);
		} catch {
			return value as T;
		}
	} else {
		return value as T;
	}
}

/** Prefer canonical env name; fall back to historical typo MITRATOR_*. */
function getPathEnv(canonical: string, legacy: string, def: string) {
	if (process.env[canonical] != null) return get<string>(canonical, def);
	if (process.env[legacy] != null) return get<string>(legacy, def);
	return def;
}

export const db: DBConfig = {
	host: get('MIGRATOR_DB_HOST', 'localhost'),
	port: get('MIGRATOR_DB_PORT', 5432),
	user: get('MIGRATOR_DB_USER', 'postgres'),
	password: get('MIGRATOR_DB_PASSWORD', ''),
	database: get('MIGRATOR_DB_DATABASE', 'postgres'),
	ssl: get<boolean>('MIGRATOR_DB_SSL', false)
		? {
			rejectUnauthorized: get<boolean>('MIGRATOR_DB_SSL_CHECK', false),
			ca: get<string>('MIGRATOR_DB_SSL_CA', undefined),
		}
		: false,
};

export const migrations: StateConfig = {
	path: getPathEnv('MIGRATOR_FILES_PATH', 'MITRATOR_FILES_PATH', path.resolve('migrations')),
	order_file: getPathEnv('MIGRATOR_ORDER_FILE', 'MITRATOR_ORDER_FILE', 'order'),
	schema: get('MIGRATOR_DB_SCHEMA_NAME', 'public'),
	table: get('MIGRATOR_TABLE_NAME', 'schema_versions'),
};

export const allowDowngrade = process.env.MIGRATOR_ALLOW_DOWNGRADE === 'true';
export const shadowDatabaseUrl = process.env.MIGRATOR_SHADOW_DATABASE_URL;

export default { db, migrations, allowDowngrade, shadowDatabaseUrl };

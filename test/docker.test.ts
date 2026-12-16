import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function preview(version: string, channel: string) {
	return execFileSync(process.execPath, ['scripts/publish-docker.mjs'], {
		encoding: 'utf8',
		env: { PATH: '', npm_package_version: version, npm_config_tag: channel, npm_config_dry_run: 'true' },
	}).trim();
}

describe('Docker publishing', () => {
	it('previews one multi-platform push for all stable aliases', () => {
		assert.equal(preview('4.2.1', 'latest'),
			'Dry run · docker buildx build --builder do-migrate-multiarch --platform linux/amd64,linux/arm64 ' +
			'--tag nim579/do-migrate:4.2.1 --tag nim579/do-migrate:4.2 ' +
			'--tag nim579/do-migrate:4 --tag nim579/do-migrate:latest --push .');
	});

	it('creates a dedicated builder once, reuses it and honors an explicit CI builder', () => {
		const dir = mkdtempSync(join(tmpdir(), 'do-migrate-buildx-'));
		const log = join(dir, 'calls');
		try {
			writeFileSync(join(dir, 'docker'), `#!/bin/sh
echo "$*" >> "$LOG"
if [ "$2" = ls ]; then
  echo default
  if [ -f "$LOG.created" ]; then echo do-migrate-multiarch; fi
elif [ "$2" = create ]; then
  : > "$LOG.created"
fi
`, { mode: 0o755 });
			const publish = (builder?: string) => execFileSync(process.execPath, ['scripts/publish-docker.mjs'], {
				env: { PATH: dir, LOG: log, npm_package_version: '5.0.0', BUILDX_BUILDER: builder },
			});
			publish();
			publish();
			publish('ci-builder');
			const calls = readFileSync(log, 'utf8').trim().split('\n');
			assert.deepEqual(calls.map(line => line.split(' ')[1]), ['ls', 'create', 'build', 'ls', 'build', 'build']);
			assert.equal(calls[1], 'buildx create --name do-migrate-multiarch --driver docker-container --bootstrap');
			assert.match(calls[2], /--builder do-migrate-multiarch --platform linux\/amd64,linux\/arm64 .* --push \.$/);
			assert.equal(calls[4], calls[2]);
			assert.match(calls[5], /--builder ci-builder /);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
	it('keeps stable aliases intact for prereleases and other channels', () => {
		for (const [version, tag] of [['4.2.1-rc.1', 'latest'], ['3.0.1', 'backport']]) {
			const result = preview(version, tag);
			assert.deepEqual(result.match(/nim579\/do-migrate:\S+/g), [`nim579/do-migrate:${version}`]);
		}
	});
});

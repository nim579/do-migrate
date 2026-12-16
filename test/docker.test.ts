import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';

function preview(version: string, channel: string) {
	return execFileSync(process.execPath, ['scripts/publish-docker.mjs'], {
		encoding: 'utf8',
		env: { PATH: '', npm_package_version: version, npm_config_tag: channel, npm_config_dry_run: 'true' },
	}).trim();
}

describe('Docker publishing', () => {
	it('previews one multi-platform push for all stable aliases', () => {
		assert.equal(preview('4.2.1', 'latest'),
			'Dry run · docker buildx build --platform linux/amd64,linux/arm64 ' +
			'--tag nim579/do-migrate:4.2.1 --tag nim579/do-migrate:4.2 ' +
			'--tag nim579/do-migrate:4 --tag nim579/do-migrate:latest --push .');
	});
	it('keeps stable aliases intact for prereleases and other channels', () => {
		for (const [version, tag] of [['4.2.1-rc.1', 'latest'], ['3.0.1', 'backport']]) {
			const result = preview(version, tag);
			assert.deepEqual(result.match(/nim579\/do-migrate:\S+/g), [`nim579/do-migrate:${version}`]);
		}
	});
});

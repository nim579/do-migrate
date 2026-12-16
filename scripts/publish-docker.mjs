import { execFileSync } from 'node:child_process';
import process from 'node:process';

const { npm_package_version: version, npm_config_tag: channel, npm_config_dry_run: dryRun } = process.env;
if (!version) throw new Error('Run npm run docker:publish from the release checkout');
const image = 'nim579/do-migrate';
const tags = [version];
if (/^\d+\.\d+\.\d+$/.test(version) && (!channel || channel === 'latest')) {
	const [major, minor] = version.split('.');
	tags.push(`${major}.${minor}`, major, 'latest');
}

const args = [
	'buildx', 'build', '--platform', 'linux/amd64,linux/arm64',
	...tags.flatMap(tag => ['--tag', `${image}:${tag}`]),
	'--push', '.',
];

// npm runs postpublish even during npm publish --dry-run.
if (dryRun === 'true' || process.argv.includes('--dry-run')) {
	process.stdout.write(`Dry run · docker ${args.join(' ')}\n`);
} else {
	execFileSync('docker', args, { stdio: 'inherit' });
}

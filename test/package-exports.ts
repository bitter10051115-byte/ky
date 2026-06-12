import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import process from 'node:process';
import test, {type ExecutionContext} from 'ava';
import {checkPackage, type PackageManifest} from '../scripts/check-package.js';

function createPackageFixture(t: ExecutionContext, manifest: PackageManifest, filesToCreate: string[]): string {
	const directory = mkdtempSync(path.join(tmpdir(), 'ky-package-check-'));
	t.teardown(() => {
		rmSync(directory, {recursive: true, force: true});
	});

	for (const relativeFile of filesToCreate) {
		const absolute = path.join(directory, relativeFile);
		mkdirSync(path.dirname(absolute), {recursive: true});
		writeFileSync(absolute, '');
	}

	writeFileSync(path.join(directory, 'package.json'), JSON.stringify(manifest, undefined, '\t'));

	return directory;
}

test('passes when every entry and type file exists', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './distribution/index.js',
		types: './distribution/index.d.ts',
		files: ['distribution'],
		exports: {
			types: './distribution/index.d.ts',
			default: './distribution/index.js',
		},
	};

	const rootDirectory = createPackageFixture(t, manifest, ['distribution/index.js', 'distribution/index.d.ts']);

	t.deepEqual(checkPackage({manifest, rootDirectory}), []);
});

test('flags a missing runtime entry file', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './distribution/index.js',
		files: ['distribution'],
	};

	const rootDirectory = createPackageFixture(t, manifest, []);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'main' && problem.message.includes('does not exist')));
});

test('flags a missing type declaration referenced through exports', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './distribution/index.js',
		files: ['distribution'],
		exports: {
			types: './distribution/index.d.ts',
			default: './distribution/index.js',
		},
	};

	const rootDirectory = createPackageFixture(t, manifest, ['distribution/index.js']);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'exports.types' && problem.message.includes('does not exist')));
});

test('flags a type entry that is not a declaration file', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		types: './distribution/index.js',
		files: ['distribution'],
	};

	const rootDirectory = createPackageFixture(t, manifest, ['distribution/index.js']);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'types' && problem.message.includes('declaration file')));
});

test('flags a runtime entry that is not a JavaScript file', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './distribution/index.d.ts',
		files: ['distribution'],
	};

	const rootDirectory = createPackageFixture(t, manifest, ['distribution/index.d.ts']);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'main' && problem.message.includes('JavaScript file')));
});

test('flags an entry outside the files allowlist', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './build/index.js',
		files: ['distribution'],
	};

	const rootDirectory = createPackageFixture(t, manifest, ['build/index.js']);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'main' && problem.message.includes('files')));
});

test('flags main and exports pointing at different runtime files', t => {
	const manifest: PackageManifest = {
		name: 'demo',
		main: './distribution/index.js',
		files: ['distribution'],
		exports: {
			default: './distribution/other.js',
		},
	};

	const rootDirectory = createPackageFixture(t, manifest, ['distribution/index.js', 'distribution/other.js']);
	const problems = checkPackage({manifest, rootDirectory});

	t.true(problems.some(problem => problem.location === 'main vs exports'));
});

test('the published package.json resolves against the built distribution', t => {
	const rootDirectory = process.cwd();
	const manifest = JSON.parse(readFileSync(path.join(rootDirectory, 'package.json'), 'utf8')) as PackageManifest;
	const problems = checkPackage({manifest, rootDirectory});

	t.deepEqual(problems, [], `Unexpected package problems: ${JSON.stringify(problems, undefined, '\t')}`);
});

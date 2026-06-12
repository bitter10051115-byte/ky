import {
	mkdtempSync, mkdirSync, writeFileSync, rmSync,
} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import test from 'ava';
import {
	collectExportPaths,
	normalisePath,
	isCoveredByFiles,
	extractExportsDefault,
	extractExportsTypes,
	checkPackage,
	type PackageJson,
} from '../scripts/prepublish-check.js';

// ── Pure helper tests ────────────────────────────────────────────────────────

test('normalisePath strips leading ./', t => {
	t.is(normalisePath('./distribution/index.js'), 'distribution/index.js');
	t.is(normalisePath('distribution/index.js'), 'distribution/index.js');
});

test('collectExportPaths — string value', t => {
	t.deepEqual(collectExportPaths('./dist/index.js'), ['dist/index.js']);
});

test('collectExportPaths — nested conditions', t => {
	const paths = collectExportPaths({
		'.': {
			types: './dist/index.d.ts',
			default: './dist/index.js',
		},
		'./utils': {
			default: './dist/utils.js',
		},
	});
	t.deepEqual(paths.sort(), [
		'dist/index.d.ts',
		'dist/index.js',
		'dist/utils.js',
	]);
});

test('extractExportsDefault — string exports', t => {
	t.is(extractExportsDefault('./dist/index.js'), 'dist/index.js');
});

test('extractExportsDefault — object with dot entry', t => {
	t.is(
		extractExportsDefault({
			'.': {types: './dist/index.d.ts', default: './dist/index.js'},
		}),
		'dist/index.js',
	);
});

test('extractExportsDefault — object without dot (root-level conditions)', t => {
	t.is(
		extractExportsDefault({
			types: './dist/index.d.ts',
			default: './dist/index.js',
		}),
		'dist/index.js',
	);
});

test('extractExportsTypes — nested types', t => {
	t.is(
		extractExportsTypes({
			'.': {types: './dist/index.d.ts', default: './dist/index.js'},
		}),
		'dist/index.d.ts',
	);
});

test('extractExportsTypes — returns undefined for string exports', t => {
	t.is(extractExportsTypes('./dist/index.js'), undefined);
});

test('isCoveredByFiles — directory prefix match', t => {
	t.true(isCoveredByFiles('distribution/index.js', ['distribution']));
	t.true(isCoveredByFiles('distribution/sub/deep.js', ['distribution']));
});

test('isCoveredByFiles — exact match', t => {
	t.true(isCoveredByFiles('dist/index.js', ['dist/index.js']));
});

test('isCoveredByFiles — no match', t => {
	t.false(isCoveredByFiles('lib/index.js', ['distribution']));
});

test('isCoveredByFiles — always-included files', t => {
	t.true(isCoveredByFiles('package.json', ['distribution']));
	t.true(isCoveredByFiles('README.md', ['distribution']));
	t.true(isCoveredByFiles('LICENSE', ['distribution']));
});

// ── checkPackage integration tests with temp fixtures ────────────────────────

function createFixture(): string {
	const dir = mkdtempSync(join(tmpdir(), 'prepublish-check-'));
	// Create source/index.ts so the source check passes.
	mkdirSync(join(dir, 'source'));
	writeFileSync(join(dir, 'source', 'index.ts'), 'export default {};');
	return dir;
}

test('checkPackage — passes with consistent, existing entries', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');
		writeFileSync(join(dir, 'distribution', 'index.d.ts'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/index.js',
			types: './distribution/index.d.ts',
			exports: {
				types: './distribution/index.d.ts',
				default: './distribution/index.js',
			},
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		t.deepEqual(result.errors, []);
		t.true(result.entries.length > 0);
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects missing entry file', t => {
	const dir = createFixture();
	try {
		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/index.js',
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const missing = result.errors.find(error => error.detail.includes('does not exist'));
		t.truthy(missing, 'should report missing file');
		t.is(missing!.field, 'main');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects main vs exports inconsistency', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');
		writeFileSync(join(dir, 'distribution', 'main.js'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/main.js',
			exports: {
				default: './distribution/index.js',
			},
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const inconsistency = result.errors.find(error => error.field === 'consistency' && error.detail.includes('"main"'));
		t.truthy(inconsistency, 'should report main vs exports mismatch');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects types vs exports.types inconsistency', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');
		writeFileSync(join(dir, 'distribution', 'index.d.ts'), 'export {};');
		writeFileSync(join(dir, 'distribution', 'other.d.ts'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/index.js',
			types: './distribution/other.d.ts',
			exports: {
				types: './distribution/index.d.ts',
				default: './distribution/index.js',
			},
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const inconsistency = result.errors.find(error => error.field === 'consistency' && error.detail.includes('"types"'));
		t.truthy(inconsistency, 'should report types vs exports.types mismatch');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects file not covered by files allowlist', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'lib'));
		writeFileSync(join(dir, 'lib', 'index.js'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './lib/index.js',
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const coverage = result.errors.find(error => error.detail.includes('NOT covered'));
		t.truthy(coverage, 'should report file not in files allowlist');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects missing .d.ts for JS entry', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');
		// No .d.ts file created.

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/index.js',
			types: './distribution/index.d.ts',
			exports: {
				types: './distribution/index.d.ts',
				default: './distribution/index.js',
			},
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		// The .d.ts is listed but doesn't exist — caught by file existence check.
		const missing = result.errors.find(error => error.detail.includes('does not exist') && error.detail.includes('.d.ts'));
		t.truthy(missing, 'should report missing .d.ts file');

		// Also caught by the "no matching type declaration" check for the JS entry.
		const noDts = result.errors.find(error => error.detail.includes('no matching type declaration'));
		t.truthy(noDts, 'should report JS entry without type declaration sibling');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — detects missing source/index.ts', t => {
	const dir = mkdtempSync(join(tmpdir(), 'prepublish-check-'));
	try {
		// No source directory at all.
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			main: './distribution/index.js',
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const sourceError = result.errors.find(error => error.field === 'source');
		t.truthy(sourceError, 'should report missing source/index.ts');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

test('checkPackage — multiple exports sub-paths are all checked', t => {
	const dir = createFixture();
	try {
		mkdirSync(join(dir, 'distribution'));
		writeFileSync(join(dir, 'distribution', 'index.js'), 'export {};');
		writeFileSync(join(dir, 'distribution', 'index.d.ts'), 'export {};');
		// The utils.js file exists but utils.d.ts is missing.
		writeFileSync(join(dir, 'distribution', 'utils.js'), 'export {};');

		const pkg: PackageJson = {
			name: 'test-pkg',
			exports: {
				'.': {
					types: './distribution/index.d.ts',
					default: './distribution/index.js',
				},
				'./utils': {
					default: './distribution/utils.js',
				},
			},
			files: ['distribution'],
		};

		const result = checkPackage(dir, pkg);
		const utilsIssue = result.errors.find(error => error.detail.includes('utils.js') && error.detail.includes('no matching type declaration'));
		t.truthy(utilsIssue, 'should flag utils.js as missing its .d.ts');
	} finally {
		rmSync(dir, {recursive: true, force: true});
	}
});

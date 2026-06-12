/**
 * Prepublish check — verifies that package.json entry points, type declarations,
 * and build artifacts are consistent and actually exist on disk after build.
 *
 * Run via:  npm run prepublish:check
 * Or as part of a CI gate before `npm publish`.
 */

import {existsSync, statSync} from 'node:fs';
import {resolve, join} from 'node:path';
import {readFile} from 'node:fs/promises';
import process from 'node:process';

// ── Types ────────────────────────────────────────────────────────────────────

export type PackageJson = {
	name?: string;
	version?: string;
	type?: string;
	main?: string;
	module?: string;
	types?: string;
	typings?: string;
	exports?: string | ExportMap;
	files?: string[];
};

export type ExportCondition = string | ExportMap;
export type ExportMap = {
	[key: string]: ExportCondition;
};

export type CheckResult = {
	field: string;
	path: string;
};

export type CheckError = {
	field: string;
	detail: string;
};

// ── Pure helpers (exported for testing) ──────────────────────────────────────

/** Normalise a package.json path — strip leading ./ */
export function normalisePath(p: string): string {
	return p.replace(/^\.\//, '');
}

/** Collect every file path string referenced by an exports map (recursive). */
export function collectExportPaths(value: ExportCondition): string[] {
	if (typeof value === 'string') {
		return [normalisePath(value)];
	}

	const paths: string[] = [];
	for (const v of Object.values(value)) {
		paths.push(...collectExportPaths(v));
	}

	return paths;
}

/** Extract the "default" entry path from an exports map. */
export function extractExportsDefault(exports: PackageJson['exports']): string | undefined {
	if (!exports) {
		return undefined;
	}

	if (typeof exports === 'string') {
		return normalisePath(exports);
	}

	const rootExport = exports['.'] ?? exports;
	if (typeof rootExport === 'string') {
		return normalisePath(rootExport);
	}

	if (typeof rootExport === 'object' && rootExport !== null) {
		const def = rootExport['default'];
		if (typeof def === 'string') {
			return normalisePath(def);
		}
	}

	return undefined;
}

/** Extract the "types" entry path from an exports map. */
export function extractExportsTypes(exports: PackageJson['exports']): string | undefined {
	if (!exports || typeof exports === 'string') {
		return undefined;
	}

	const rootExport = exports['.'] ?? exports;
	if (typeof rootExport === 'object' && rootExport !== null) {
		const t = rootExport['types'];
		if (typeof t === 'string') {
			return normalisePath(t);
		}
	}

	return undefined;
}

/** Check whether a dist path is covered by the `files` allowlist. */
export function isCoveredByFiles(filePath: string, files: string[]): boolean {
	const alwaysIncluded = [
		'readme',
		'readme.md',
		'license',
		'license.md',
		'licence',
		'licence.md',
		'package.json',
		'changelog',
		'changelog.md',
	];
	if (alwaysIncluded.includes(filePath.toLowerCase())) {
		return true;
	}

	return files.some(pattern => {
		const normalised = normalisePath(pattern);
		return filePath === normalised || filePath.startsWith(normalised + '/');
	});
}

// ── Core check logic ─────────────────────────────────────────────────────────

/**
 * Run all checks against the given package.json content and root directory.
 * Returns `{ errors, entries }` where `errors` is empty on success.
 */
export function checkPackage(rootDir: string, pkg: PackageJson): {
	errors: CheckError[];
	entries: CheckResult[];
} {
	const errors: CheckError[] = [];
	const entries: CheckResult[] = [];

	const fail = (field: string, detail: string) => {
		errors.push({field, detail});
	};

	// Collect all entry-point paths.
	if (pkg.main) {
		entries.push({field: 'main', path: normalisePath(pkg.main)});
	}

	if (pkg.module) {
		entries.push({field: 'module', path: normalisePath(pkg.module)});
	}

	if (pkg.types) {
		entries.push({field: 'types', path: normalisePath(pkg.types)});
	}

	if (pkg.typings) {
		entries.push({field: 'typings', path: normalisePath(pkg.typings)});
	}

	if (pkg.exports) {
		for (const p of collectExportPaths(pkg.exports)) {
			entries.push({field: 'exports', path: p});
		}
	}

	// Consistency: exports default vs main.
	if (pkg.exports && pkg.main) {
		const mainPath = normalisePath(pkg.main);
		const exportsDefault = extractExportsDefault(pkg.exports);
		if (exportsDefault && exportsDefault !== mainPath) {
			fail(
				'consistency',
				`"main" (${pkg.main}) does not match "exports" default (${exportsDefault}). `
				+ 'Older Node.js versions that ignore "exports" will resolve to "main", '
				+ 'so they should point to the same file.',
			);
		}
	}

	// Consistency: exports types vs top-level types.
	if (pkg.exports && pkg.types) {
		const typesPath = normalisePath(pkg.types);
		const exportsTypes = extractExportsTypes(pkg.exports);
		if (exportsTypes && exportsTypes !== typesPath) {
			fail(
				'consistency',
				`"types" (${pkg.types}) does not match "exports" types (${exportsTypes}). `
				+ 'TypeScript may resolve different declarations depending on moduleResolution setting.',
			);
		}
	}

	// File existence.
	for (const {field, path} of entries) {
		const abs = resolve(rootDir, path);
		if (!existsSync(abs)) {
			fail(field, `file does not exist: ${path}`);
			continue;
		}

		if (!statSync(abs).isFile()) {
			fail(field, `path exists but is not a regular file: ${path}`);
		}
	}

	// Files field coverage.
	if (pkg.files) {
		for (const {field, path} of entries) {
			if (!isCoveredByFiles(path, pkg.files)) {
				fail(
					field,
					`file "${path}" is NOT covered by the "files" allowlist (${JSON.stringify(pkg.files)}). `
					+ 'It will be excluded from the published tarball.',
				);
			}
		}
	}

	// Type declaration siblings for JS entries.
	const hasAnyTypes = Boolean(pkg.types ?? pkg.typings)
		|| (typeof pkg.exports === 'object' && pkg.exports !== null
			&& collectExportPaths(pkg.exports).some(p => p.endsWith('.d.ts') || p.endsWith('.d.mts')));

	if (hasAnyTypes) {
		for (const {field, path} of entries) {
			if (!path.endsWith('.js') && !path.endsWith('.mjs')) {
				continue;
			}

			const dtsPath = path.replace(/\.(m)?js$/, '.d.ts');
			const dmtsPath = path.endsWith('.mjs') ? path.replace(/\.mjs$/, '.d.mts') : undefined;

			const dtsExists = existsSync(resolve(rootDir, dtsPath));
			const dmtsExists = dmtsPath !== undefined && existsSync(resolve(rootDir, dmtsPath));

			if (!dtsExists && !dmtsExists) {
				const expected = dmtsPath ? `"${dtsPath}" or "${dmtsPath}"` : `"${dtsPath}"`;
				fail(
					field,
					`JS entry "${path}" has no matching type declaration `
					+ `(expected ${expected}). `
					+ 'Consumers will not get TypeScript types for this entry.',
				);
			}
		}
	}

	// Source entry sanity.
	if (!existsSync(resolve(rootDir, 'source', 'index.ts'))) {
		fail('source', 'source/index.ts is missing — `npm run build` will fail.');
	}

	return {errors, entries};
}

// ── CLI runner ───────────────────────────────────────────────────────────────

const rootDir = resolve(import.meta.dirname, '..');
const pkgRaw = await readFile(join(rootDir, 'package.json'), 'utf8');
const pkg = JSON.parse(pkgRaw) as PackageJson;

console.log(`📦  Checking ${pkg.name ?? '(unnamed)'} v${pkg.version ?? '0.0.0'}\n`);

const {errors, entries} = checkPackage(rootDir, pkg);

if (errors.length === 0) {
	console.log('✅  All entry-point checks passed.\n');
	console.log('   Entry points verified:');
	for (const {field, path} of entries) {
		console.log(`     • ${field}: ${path}`);
	}

	console.log();
} else {
	console.error(`\n❌  Found ${errors.length} problem(s):\n`);
	for (const error of errors) {
		console.error(`  ✗ [${error.field}] ${error.detail}\n`);
	}

	console.error('Fix the issues above before publishing.\n');
	process.exitCode = 1;
}

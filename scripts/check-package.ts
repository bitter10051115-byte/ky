import {existsSync, readFileSync} from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import {pathToFileURL} from 'node:url';

// A single string in `exports` is a target; objects map either subpaths
// (keys starting with ".") or conditions ("types", "import", ...). `null`
// targets are allowed and intentionally block resolution.
export type ExportsField = string | null | ExportsField[] | ExportsFieldObject;

type ExportsFieldObject = {
	[key: string]: ExportsField;
};

export type PackageManifest = {
	name?: string;
	main?: string;
	module?: string;
	types?: string;
	typings?: string;
	bin?: string | Record<string, string>;
	files?: string[];
	exports?: ExportsField;
};

export type ReferenceKind = 'types' | 'runtime' | 'unknown';

export type Reference = {
	location: string;
	target: string;
	kind: ReferenceKind;
};

export type Problem = {
	location: string;
	message: string;
};

const typeConditions = new Set(['types', 'typings']);
const runtimeConditions = new Set([
	'import',
	'require',
	'default',
	'node',
	'node-addons',
	'browser',
	'deno',
	'worker',
	'development',
	'production',
]);

const runtimeExtensions = new Set(['.js', '.cjs', '.mjs']);
const typeExtensions = ['.d.ts', '.d.cts', '.d.mts'];

function classifyCondition(key: string): ReferenceKind {
	if (typeConditions.has(key)) {
		return 'types';
	}

	if (runtimeConditions.has(key)) {
		return 'runtime';
	}

	return 'unknown';
}

function resolveKind(key: string, inheritedKind: ReferenceKind): ReferenceKind {
	if (key.startsWith('.')) {
		return inheritedKind;
	}

	const classified = classifyCondition(key);
	return classified === 'unknown' ? inheritedKind : classified;
}

function resolveLocation(location: string, key: string): string {
	return key.startsWith('.') ? `${location}["${key}"]` : `${location}.${key}`;
}

function collectFromExports(node: ExportsField | undefined, location: string, inheritedKind: ReferenceKind): Reference[] {
	if (node === null || node === undefined) {
		return [];
	}

	if (typeof node === 'string') {
		return [{location, target: node, kind: inheritedKind}];
	}

	if (Array.isArray(node)) {
		return node.flatMap((item, index) => collectFromExports(item, `${location}[${index}]`, inheritedKind));
	}

	return Object.entries(node).flatMap(([key, value]) =>
		collectFromExports(value, resolveLocation(location, key), resolveKind(key, inheritedKind)),
	);
}

function collectReferences(manifest: PackageManifest): Reference[] {
	const references: Reference[] = [];

	if (typeof manifest.main === 'string') {
		references.push({location: 'main', target: manifest.main, kind: 'runtime'});
	}

	if (typeof manifest.module === 'string') {
		references.push({location: 'module', target: manifest.module, kind: 'runtime'});
	}

	if (typeof manifest.types === 'string') {
		references.push({location: 'types', target: manifest.types, kind: 'types'});
	}

	if (typeof manifest.typings === 'string') {
		references.push({location: 'typings', target: manifest.typings, kind: 'types'});
	}

	if (typeof manifest.bin === 'string') {
		references.push({location: 'bin', target: manifest.bin, kind: 'runtime'});
	} else if (manifest.bin !== undefined) {
		for (const [name, target] of Object.entries(manifest.bin)) {
			references.push({location: `bin["${name}"]`, target, kind: 'runtime'});
		}
	}

	references.push(...collectFromExports(manifest.exports, 'exports', 'runtime'));

	return references;
}

function isRelativeTarget(target: string): boolean {
	return target.startsWith('./') || target.startsWith('../');
}

function normalizeTarget(target: string): string {
	return target.replace(/^\.\//, '');
}

// Conservative "files" coverage: an entry's glob tail is dropped and the
// remaining prefix is matched against the target. This avoids false
// positives on broad globs while still catching obviously excluded paths.
function isCoveredByFiles(target: string, files: string[]): boolean {
	const normalizedTarget = normalizeTarget(target);

	for (const rawEntry of files) {
		let entry = normalizeTarget(rawEntry);
		const starIndex = entry.indexOf('*');
		if (starIndex !== -1) {
			entry = entry.slice(0, starIndex);
		}

		entry = entry.replace(/\/+$/, '');

		if (entry === '') {
			return true;
		}

		if (normalizedTarget === entry || normalizedTarget.startsWith(`${entry}/`)) {
			return true;
		}
	}

	return false;
}

function checkReference(reference: Reference, manifest: PackageManifest, rootDirectory: string): Problem[] {
	const problems: Problem[] = [];

	if (!isRelativeTarget(reference.target)) {
		problems.push({
			location: reference.location,
			message: `Expected a relative path (starting with "./") but found ${JSON.stringify(reference.target)}.`,
		});
		return problems;
	}

	const absolute = path.resolve(rootDirectory, reference.target);
	if (!existsSync(absolute)) {
		problems.push({
			location: reference.location,
			message: `Points to ${JSON.stringify(reference.target)} but that file does not exist after build (resolved: ${absolute}). Run the build, or fix the path in package.json.`,
		});
		return problems;
	}

	if (reference.kind === 'types' && !typeExtensions.some(typeExtension => reference.target.endsWith(typeExtension))) {
		problems.push({
			location: reference.location,
			message: `Declares a type entry but ${JSON.stringify(reference.target)} is not a declaration file (expected one of ${typeExtensions.join(', ')}).`,
		});
	}

	if (reference.kind === 'runtime' && !runtimeExtensions.has(path.extname(reference.target))) {
		problems.push({
			location: reference.location,
			message: `Declares a runtime entry but ${JSON.stringify(reference.target)} is not a JavaScript file (expected one of ${[...runtimeExtensions].join(', ')}).`,
		});
	}

	if (manifest.files !== undefined && manifest.files.length > 0 && !isCoveredByFiles(reference.target, manifest.files)) {
		problems.push({
			location: reference.location,
			message: `Points to ${JSON.stringify(reference.target)} which is not covered by the "files" allowlist, so it would be excluded from the published package.`,
		});
	}

	return problems;
}

function getRootExport(manifest: PackageManifest): ExportsField | undefined {
	const exportsField = manifest.exports;
	if (typeof exportsField !== 'object' || exportsField === null || Array.isArray(exportsField)) {
		return exportsField;
	}

	const hasSubpaths = Object.keys(exportsField).some(key => key.startsWith('.'));
	return hasSubpaths ? exportsField['.'] : exportsField;
}

function getExportTarget(manifest: PackageManifest, conditions: string[]): string | undefined {
	const root = getRootExport(manifest);
	if (typeof root === 'string') {
		// A bare string root export is the runtime default.
		return conditions.includes('default') ? root : undefined;
	}

	if (typeof root !== 'object' || root === null || Array.isArray(root)) {
		return undefined;
	}

	for (const condition of conditions) {
		const value = root[condition];
		if (typeof value === 'string') {
			return value;
		}
	}

	return undefined;
}

function checkConsistency(manifest: PackageManifest): Problem[] {
	const problems: Problem[] = [];

	if (manifest.exports === undefined) {
		return problems;
	}

	const exportTypes = getExportTarget(manifest, ['types', 'typings']);
	if (typeof manifest.types === 'string' && exportTypes !== undefined && manifest.types !== exportTypes) {
		problems.push({
			location: 'types vs exports',
			message: `Top-level "types" (${JSON.stringify(manifest.types)}) does not match the "types" condition in "exports" (${JSON.stringify(exportTypes)}). Type-aware tools may resolve a different declaration file than expected.`,
		});
	}

	const exportRuntime = getExportTarget(manifest, ['import', 'default', 'node', 'require']);
	if (typeof manifest.main === 'string' && exportRuntime !== undefined && manifest.main !== exportRuntime) {
		problems.push({
			location: 'main vs exports',
			message: `Top-level "main" (${JSON.stringify(manifest.main)}) does not match the runtime condition in "exports" (${JSON.stringify(exportRuntime)}). Consumers reading "exports" and legacy "main" would load different files.`,
		});
	}

	return problems;
}

export function checkPackage(options: {manifest: PackageManifest; rootDirectory: string}): Problem[] {
	const {manifest, rootDirectory} = options;

	const problems = collectReferences(manifest).flatMap(reference => checkReference(reference, manifest, rootDirectory));
	problems.push(...checkConsistency(manifest));

	return problems;
}

function formatProblems(problems: Problem[]): string {
	return problems.map(problem => `  - [${problem.location}] ${problem.message}`).join('\n');
}

function runCli(): void {
	const rootDirectory = process.cwd();
	const manifestPath = path.join(rootDirectory, 'package.json');
	const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as PackageManifest;
	const name = manifest.name ?? 'package';

	const problems = checkPackage({manifest, rootDirectory});

	if (problems.length > 0) {
		console.error(`Pre-publish package check failed for "${name}" (${problems.length} problem(s)):\n${formatProblems(problems)}`);
		process.exitCode = 1;
		return;
	}

	console.log(`Pre-publish package check passed for "${name}": entry points and type declarations resolve to existing build output.`);
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
	runCli();
}

// Stryker → SonarQube (design decision 11). There is no official converter, so this is ours. It turns the mutants a
// pull request's tests do not catch, on the lines the pull request changed, into SonarQube's generic external issues
// format, each with a RELIABILITY impact, so new untested logic fails the target's quality gate.
//
// It also gives the target's CI the `--mutate` value for Stryker: the changed source files and line ranges only.
//
// The target's CI (templates/target-ci.yml) runs this file as it is, with Node's type stripping, from a copy in the
// target repo. So it imports nothing but Node's own modules and uses only erasable TypeScript.
//
//   node stryker-to-sonar.ts ranges  --diff <changes.diff> [--package-path <dir>] [--include <path>]...
//   node stryker-to-sonar.ts convert --diff <changes.diff> --report <mutation.json> --out <issues.json> [--package-path <dir>]
//
// The diff is `git diff` of the pull request (any context size); its paths are relative to the repo root. Stryker runs
// in the package folder, so the report's paths and the `--mutate` value are relative to that folder. Every file on the
// command line must be inside the folder the command runs in (the output's folder must exist already).
import { readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, posix, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

/** Lines `startLine` to `endLine`, both included, 1-based. */
export interface ChangedRange {
  readonly startLine: number;
  readonly endLine: number;
}

/** The changed (added or modified) lines of each file in a diff, by path relative to the repo root. */
export type ChangedLines = ReadonlyMap<string, readonly ChangedRange[]>;

/** The one rule the converter's issues use. */
export const RULE_ID = 'surviving-mutant';
export const ENGINE_ID = 'stryker';

/** Decision 2's "not caught" statuses: the mutants the tests do not catch. */
export const NOT_CAUGHT_STATUSES: readonly string[] = ['Survived', 'NoCoverage', 'Ignored'];

const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx)$/;
const DECLARATION_FILE = /\.d\.[cm]?ts$/;
const TEST_FOLDER = /(?:^|\/)(?:__tests__|__mocks__)\//;
const TEST_NAME = /\.(?:test|spec)\.[^/]+$/;
const HUNK_HEADER = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const SNIPPET_LENGTH = 60;

/** Consecutive line numbers (sorted, unique) as ranges. */
function toRanges(lines: readonly number[]): ChangedRange[] {
  const sorted = [...new Set(lines)].sort((a, b) => a - b);
  const ranges: ChangedRange[] = [];
  for (const line of sorted) {
    const last = ranges.at(-1);
    if (last?.endLine === line - 1) {
      ranges[ranges.length - 1] = { startLine: last.startLine, endLine: line };
    } else {
      ranges.push({ startLine: line, endLine: line });
    }
  }
  return ranges;
}

/** `path` without its trailing slashes; a loop rather than a regex, so it stays linear (SonarQube S8786). */
function withoutTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path[end - 1] === '/') end -= 1;
  return path.slice(0, end);
}

/** The path after `+++ `, without git's `b/` prefix; undefined for a deleted file. */
function newPath(header: string): string | undefined {
  const tab = header.indexOf('\t');
  let path = header.slice(4, tab < 0 ? undefined : tab);
  if (path.startsWith('"') && path.endsWith('"')) path = path.slice(1, -1);
  if (path === '/dev/null') return undefined;
  return path.startsWith('b/') ? path.slice(2) : path;
}

/**
 * Reads a unified diff (`git diff`, any context size) into the lines each file has after the change that are new or
 * modified. Hunks are read by their line counts, so a removed line that starts with `--` is not taken for a header.
 */
export function changedLines(diff: string): Map<string, ChangedRange[]> {
  const added = new Map<string, number[]>();
  let file: string | undefined;
  let oldLeft = 0;
  let newLeft = 0;
  let line = 0;
  for (const text of diff.split('\n')) {
    if (oldLeft > 0 || newLeft > 0) {
      const marker = text[0];
      if (marker === '+') {
        if (file !== undefined) added.get(file)?.push(line);
        line += 1;
        newLeft -= 1;
      } else if (marker === '-') {
        oldLeft -= 1;
      } else if (marker !== '\\') {
        line += 1;
        oldLeft -= 1;
        newLeft -= 1;
      }
      continue;
    }
    if (text.startsWith('diff --git ')) {
      file = undefined;
    } else if (text.startsWith('+++ ')) {
      file = newPath(text);
      if (file !== undefined && !added.has(file)) added.set(file, []);
    } else {
      const hunk = HUNK_HEADER.exec(text);
      if (hunk !== null) {
        oldLeft = Number(hunk[1] ?? '1');
        line = Number(hunk[2]);
        newLeft = Number(hunk[3] ?? '1');
      }
    }
  }
  const changed = new Map<string, ChangedRange[]>();
  for (const [path, lines] of added) {
    if (lines.length > 0) changed.set(path, toRanges(lines));
  }
  return changed;
}

/** `path` relative to the package folder; undefined when it is outside it. */
export function packageRelative(repoPath: string, packagePath: string): string | undefined {
  const pkg = withoutTrailingSlashes(posix.normalize(packagePath));
  if (pkg === '.' || pkg === '') return repoPath;
  return repoPath.startsWith(`${pkg}/`) ? repoPath.slice(pkg.length + 1) : undefined;
}

/** A path relative to the repo root for one relative to the package folder. */
export function repoRelative(packageFile: string, packagePath: string): string {
  return posix.normalize(posix.join(packagePath, packageFile));
}

/** True for a JavaScript or TypeScript source file that Stryker should mutate: not a test, mock or declaration file. */
export function isMutableSource(path: string): boolean {
  return SOURCE_FILE.test(path) && !DECLARATION_FILE.test(path) && !TEST_FOLDER.test(path) && !TEST_NAME.test(path);
}

function isIncluded(path: string, include: readonly string[]): boolean {
  if (include.length === 0) return true;
  return include.some((entry) => {
    const prefix = withoutTrailingSlashes(posix.normalize(entry));
    return prefix === '.' || path === prefix || path.startsWith(`${prefix}/`);
  });
}

export interface MutateOptions {
  /** The package folder, relative to the repo root; '.' for a single-package repo. */
  readonly packagePath: string;
  /** Paths inside the package folder to mutate (`allowed_paths`); empty means the whole package. */
  readonly include?: readonly string[];
}

/**
 * Stryker's `--mutate` value for the changed lines: `src/a.ts:3-5,src/a.ts:9-9,src/b.ts:7-7`, relative to the package
 * folder. Only source files inside `include` count. Empty when nothing is left to mutate.
 */
export function mutateSpec(changed: ChangedLines, options: MutateOptions): string {
  const parts: string[] = [];
  for (const [path, ranges] of [...changed].sort(([a], [b]) => a.localeCompare(b))) {
    const file = packageRelative(path, options.packagePath);
    if (file === undefined || !isMutableSource(file) || !isIncluded(file, options.include ?? [])) continue;
    // Stryker splits --mutate on commas and reads line ranges after a colon; such names cannot be passed.
    if (file.includes(',') || file.includes(':')) continue;
    for (const range of ranges) parts.push(`${file}:${String(range.startLine)}-${String(range.endLine)}`);
  }
  return parts.join(',');
}

interface ReportPosition {
  readonly line: number;
  readonly column: number;
}

interface ReportMutant {
  readonly id: string;
  readonly mutatorName: string;
  readonly replacement?: string;
  readonly status: string;
  readonly location: { readonly start: ReportPosition; readonly end: ReportPosition };
}

/** The parts of a Stryker JSON report (mutation-testing-report-schema) the converter reads. */
export interface StrykerReport {
  readonly files: Readonly<Record<string, { readonly source: string; readonly mutants: readonly ReportMutant[] }>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPosition(value: unknown): value is ReportPosition {
  return (
    isRecord(value) &&
    Number.isInteger(value.line) &&
    Number.isInteger(value.column) &&
    (value.line as number) >= 1 &&
    (value.column as number) >= 1
  );
}

function isMutant(value: unknown): value is ReportMutant {
  if (!isRecord(value) || !isRecord(value.location)) return false;
  return (
    typeof value.id === 'string' &&
    typeof value.mutatorName === 'string' &&
    typeof value.status === 'string' &&
    (value.replacement === undefined || typeof value.replacement === 'string') &&
    isPosition(value.location.start) &&
    isPosition(value.location.end)
  );
}

/** Checks that `json` is a Stryker JSON report; throws TypeError naming the first problem. */
export function readStrykerReport(json: unknown): StrykerReport {
  if (!isRecord(json) || !isRecord(json.files)) throw new TypeError('not a Stryker JSON report: it has no "files"');
  for (const [file, entry] of Object.entries(json.files)) {
    if (!isRecord(entry) || typeof entry.source !== 'string' || !Array.isArray(entry.mutants)) {
      throw new TypeError(`not a Stryker JSON report: "${file}" has no source or mutants`);
    }
    const bad = entry.mutants.findIndex((mutant) => !isMutant(mutant));
    if (bad >= 0) throw new TypeError(`not a Stryker JSON report: mutant ${String(bad)} of "${file}" is malformed`);
  }
  return json as unknown as StrykerReport;
}

export interface TextRange {
  readonly startLine: number;
  readonly endLine: number;
  /** 0-based. */
  readonly startColumn?: number;
  /** 0-based, exclusive. */
  readonly endColumn?: number;
}

export interface SonarRule {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly engineId: string;
  readonly cleanCodeAttribute: string;
  readonly impacts: readonly { readonly softwareQuality: string; readonly severity: string }[];
}

export interface SonarIssue {
  readonly ruleId: string;
  readonly effortMinutes: number;
  readonly primaryLocation: { readonly message: string; readonly filePath: string; readonly textRange: TextRange };
}

/** SonarQube's generic external issues format (`sonar.externalIssuesReportPaths`). */
export interface SonarExternalReport {
  readonly rules: readonly SonarRule[];
  readonly issues: readonly SonarIssue[];
}

export const SURVIVING_MUTANT_RULE: SonarRule = {
  id: RULE_ID,
  name: 'Mutants on changed lines must be caught by the tests',
  description:
    'Stryker changed this code on a line the pull request changed (a planted bug, or "mutant"), and no test failed. ' +
    'The new logic is untested: a real mistake here would go unnoticed. Add or strengthen a test so that it fails ' +
    'for this change. Reported by Graveyard Shift from Stryker mutation testing.',
  engineId: ENGINE_ID,
  cleanCodeAttribute: 'TESTED',
  impacts: [{ softwareQuality: 'RELIABILITY', severity: 'MEDIUM' }],
};

/** Minutes SonarQube shows as the effort to fix one issue. */
export const EFFORT_MINUTES = 10;

/** The code between two report positions (1-based lines and columns, end column exclusive). */
function textBetween(lines: readonly string[], start: ReportPosition, end: ReportPosition): string {
  if (start.line === end.line) return (lines[start.line - 1] ?? '').slice(start.column - 1, end.column - 1);
  const first = (lines[start.line - 1] ?? '').slice(start.column - 1);
  const middle = lines.slice(start.line, end.line - 1);
  const last = (lines[end.line - 1] ?? '').slice(0, end.column - 1);
  return [first, ...middle, last].join('\n');
}

/** Code for a message: whitespace collapsed, cut to SNIPPET_LENGTH characters. */
export function snippet(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length <= SNIPPET_LENGTH ? flat : `${flat.slice(0, SNIPPET_LENGTH - 1)}…`;
}

/** The issue's message for one mutant. */
export function mutantMessage(status: string, mutator: string, original: string, replacement: string): string {
  const change = `changing \`${snippet(original)}\` to \`${snippet(replacement)}\``;
  if (status === 'NoCoverage') return `No test runs this code: ${change} (${mutator}) goes unnoticed. Add a test that catches it.`;
  if (status === 'Ignored') return `This mutant was ignored, so ${change} (${mutator}) is never tested. Add a test that catches it.`;
  return `The tests miss a planted bug: ${change} (${mutator}) fails no test. Add a test that catches it.`;
}

/** The first changed line in `startLine..endLine`; undefined when none is. */
function firstChangedLine(ranges: readonly ChangedRange[], startLine: number, endLine: number): number | undefined {
  let first: number | undefined;
  for (const range of ranges) {
    if (range.endLine < startLine || range.startLine > endLine) continue;
    const line = Math.max(range.startLine, startLine);
    if (first === undefined || line < first) first = line;
  }
  return first;
}

/**
 * Where SonarQube shows the issue. When the mutant starts on a changed line, its exact location (columns turned
 * 0-based and kept inside their lines). When it only reaches into changed lines (a block that spans them), the first
 * changed line it covers: a pull request's analysis only counts issues on changed lines.
 */
function issueRange(mutant: ReportMutant, lines: readonly string[], changedLine: number): TextRange {
  const { start, end } = mutant.location;
  if (changedLine !== start.line) return { startLine: changedLine, endLine: changedLine };
  const startColumn = Math.min(start.column - 1, (lines[start.line - 1] ?? '').length);
  const endColumn = Math.min(end.column - 1, (lines[end.line - 1] ?? '').length);
  if (end.line < start.line || (end.line === start.line && endColumn <= startColumn)) {
    return { startLine: start.line, endLine: start.line };
  }
  return { startLine: start.line, endLine: end.line, startColumn, endColumn };
}

export interface ConvertOptions {
  /** The package folder Stryker ran in, relative to the repo root; '.' for a single-package repo. */
  readonly packagePath: string;
}

/** The mutants the tests do not catch on changed lines, as SonarQube external issues. */
export function toSonarReport(report: StrykerReport, changed: ChangedLines, options: ConvertOptions): SonarExternalReport {
  const issues: SonarIssue[] = [];
  for (const [file, entry] of Object.entries(report.files).sort(([a], [b]) => a.localeCompare(b))) {
    const filePath = repoRelative(file, options.packagePath);
    const ranges = changed.get(filePath);
    if (ranges === undefined) continue;
    const lines = entry.source.split('\n');
    const mutants = [...entry.mutants].sort(
      (a, b) => a.location.start.line - b.location.start.line || a.location.start.column - b.location.start.column,
    );
    for (const mutant of mutants) {
      if (!NOT_CAUGHT_STATUSES.includes(mutant.status)) continue;
      const { start, end } = mutant.location;
      const changedLine = firstChangedLine(ranges, start.line, end.line);
      if (changedLine === undefined) continue;
      const original = textBetween(lines, start, end);
      issues.push({
        ruleId: RULE_ID,
        effortMinutes: EFFORT_MINUTES,
        primaryLocation: {
          message: mutantMessage(mutant.status, mutant.mutatorName, original, mutant.replacement ?? ''),
          filePath,
          textRange: issueRange(mutant, lines, changedLine),
        },
      });
    }
  }
  return { rules: issues.length === 0 ? [] : [SURVIVING_MUTANT_RULE], issues };
}

/** Where the command line's output goes; tests capture it. */
export interface Io {
  readonly out: (line: string) => void;
  readonly err: (line: string) => void;
}

const USAGE = [
  'usage: stryker-to-sonar.ts ranges  --diff <changes.diff> [--package-path <dir>] [--include <path>]...',
  '       stryker-to-sonar.ts convert --diff <changes.diff> --report <mutation.json> --out <issues.json> [--package-path <dir>]',
].join('\n');

function required(values: Record<string, unknown>, name: string): string {
  const value = values[name];
  if (typeof value !== 'string' || value === '') throw new UsageError(`--${name} is required`);
  return value;
}

class UsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UsageError';
  }
}

/**
 * The real path of `path`, which must be inside the folder the command runs in (SonarQube S8707): the CI keeps its
 * files in the checkout, and nothing on the command line can reach outside it.
 */
export function pathInsideCwd(path: string): string {
  const base = realpathSync(process.cwd());
  const real = realpathSync(path);
  if (real !== base && !real.startsWith(base + sep)) throw new Error(`${path} is outside ${base}`);
  return real;
}

/** Where to write `path`: its folder must exist inside the folder the command runs in. */
function outputPathInsideCwd(path: string): string {
  const name = basename(path);
  if (name === '' || name === '.' || name === '..') throw new UsageError(`--out must name a file, not "${path}"`);
  return join(pathInsideCwd(dirname(path)), name);
}

function runRanges(args: readonly string[], io: Io): void {
  const { values } = parseArgs({
    args: [...args],
    options: { diff: { type: 'string' }, 'package-path': { type: 'string', default: '.' }, include: { type: 'string', multiple: true } },
  });
  const changed = changedLines(readFileSync(pathInsideCwd(required(values, 'diff')), 'utf8'));
  io.out(mutateSpec(changed, { packagePath: values['package-path'], include: values.include ?? [] }));
}

function runConvert(args: readonly string[], io: Io): void {
  const { values } = parseArgs({
    args: [...args],
    options: {
      diff: { type: 'string' },
      report: { type: 'string' },
      out: { type: 'string' },
      'package-path': { type: 'string', default: '.' },
    },
  });
  const [diffPath, reportPath, out] = [required(values, 'diff'), required(values, 'report'), required(values, 'out')];
  const target = outputPathInsideCwd(out);
  const changed = changedLines(readFileSync(pathInsideCwd(diffPath), 'utf8'));
  const report = readStrykerReport(JSON.parse(readFileSync(pathInsideCwd(reportPath), 'utf8')) as unknown);
  const sonar = toSonarReport(report, changed, { packagePath: values['package-path'] });
  writeFileSync(target, `${JSON.stringify(sonar, null, 2)}\n`);
  for (const issue of sonar.issues) {
    const { filePath, textRange, message } = issue.primaryLocation;
    io.out(`${filePath}:${String(textRange.startLine)}: ${message}`);
  }
  io.out(`${String(sonar.issues.length)} mutant(s) not caught on changed lines, written to ${out}`);
}

/** The command line; returns the exit code: 0 done, 1 failed, 2 wrong usage. */
export function main(argv: readonly string[], io: Io): number {
  const [command, ...args] = argv;
  try {
    if (command === 'ranges') runRanges(args, io);
    else if (command === 'convert') runConvert(args, io);
    else throw new UsageError(command === undefined ? 'a command is required' : `unknown command "${command}"`);
    return 0;
  } catch (error) {
    const code = (error as { code?: unknown } | undefined)?.code;
    const usage = error instanceof UsageError || (typeof code === 'string' && code.startsWith('ERR_PARSE_ARGS'));
    io.err(`stryker-to-sonar: ${error instanceof Error ? error.message : String(error)}`);
    if (usage) io.err(USAGE);
    return usage ? 2 : 1;
  }
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2), {
    out: (line) => {
      process.stdout.write(`${line}\n`);
    },
    err: (line) => {
      process.stderr.write(`${line}\n`);
    },
  });
}

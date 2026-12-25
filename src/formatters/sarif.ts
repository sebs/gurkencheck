/**
 * SARIF 2.1.0 output.
 *
 * SARIF is the format code scanning tools agree on, so a report in it can be
 * uploaded to GitHub code scanning and shown inline on a pull request without
 * anything in between.
 *
 * See https://docs.oasis-open.org/sarif/sarif/v2.1.0/sarif-v2.1.0.html
 */
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {ALWAYS_ON_RULES} from '../gherkin/parse.ts';
import {BUILT_IN_RULES} from '../rules/index.ts';
import {DIRECTIVE_CHECKS} from '../suppressions.ts';
import type {FormatterContext} from './index.ts';
import type {FileResult, RuleError, RuleRegistry} from '../types.ts';
import {version} from '../version.ts';

const SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const SARIF_VERSION = '2.1.0';
const DOCUMENTATION = 'https://sebs.maschinenlesbar.org/gurkencheck/';

/**
 * True when the rule behind an id has a page on the documentation site: an
 * always-on rule, or a built-in one - not a custom rule that took a built-in
 * one's name to replace it, whose findings the built-in page does not
 * describe.
 */
export function isDocumented(id: string, rules: RuleRegistry | undefined): boolean {
  if ((ALWAYS_ON_RULES as readonly string[]).includes(id) || (DIRECTIVE_CHECKS as readonly string[]).includes(id)) {
    return true;
  }
  const rule = rules === undefined ? BUILT_IN_RULES.find((builtIn) => builtIn.name === id) : rules.get(id);
  return rule !== undefined && BUILT_IN_RULES.includes(rule);
}

/** SARIF's levels, which happen to line up with ours. */
const LEVEL = {error: 'error', warning: 'warning'} as const;

function levelOf(error: RuleError): string {
  return LEVEL[error.severity ?? 'error'];
}

/**
 * Paths relative to the working directory, with forward slashes, as a URI.
 *
 * Code scanning matches a result to a file in the repository by this URI, so
 * an absolute path from whichever machine ran the linter would match nothing.
 * It is a URI rather than a path, so each segment is percent-encoded: a `#`
 * in a file name would otherwise start a fragment, and `%20` read as a space.
 *
 * A file outside the working directory is not in the repository as code
 * scanning sees it, so a relative `../` path would match nothing either; it
 * gets an absolute `file:` URI, which at least names the file exactly.
 */
function uriFor(filePath: string, cwd: string): string {
  const relative = path.relative(cwd, filePath);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    return pathToFileURL(path.resolve(cwd, filePath)).href;
  }
  return relative.split(path.sep).map(encodeURIComponent).join('/');
}

/**
 * A message as SARIF's plain text: a viewer reads `[label](target)` in it as
 * an embedded link (SARIF 2.1.0, 3.11.6), and a message quotes the feature
 * file, so a step could put a link of its author's choosing into an alert.
 * Literal brackets are escaped, as the format asks, and so is a backslash
 * that would otherwise escape one.
 */
function plainText(message: string): string {
  return message.replace(/\\(?=[[\]])/gu, '\\\\').replace(/[[\]]/gu, '\\$&');
}

function toResult(result: FileResult, error: RuleError, cwd: string): unknown {
  const physicalLocation: Record<string, unknown> = {
    artifactLocation: {uri: uriFor(result.filePath, cwd)},
  };

  // SARIF counts from 1, so a finding about a whole file carries no region
  // rather than a line 0 that does not exist.
  if (error.line > 0) {
    const region: Record<string, number> = {startLine: error.line};
    // From 1 as well: a custom rule's column 0 is left out rather than
    // written as a column the schema refuses.
    if (error.column !== undefined && error.column > 0) {
      region['startColumn'] = error.column;
    }
    physicalLocation['region'] = region;
  }

  return {
    ruleId: error.rule,
    level: levelOf(error),
    message: {text: plainText(error.message)},
    locations: [{physicalLocation}],
  };
}

/** Builds the SARIF log for a set of results. */
export function toSarif(
  results: readonly FileResult[],
  cwd: string = process.cwd(),
  rules?: RuleRegistry,
): unknown {
  const findings = results.flatMap((result) =>
    result.errors.map((error) => toResult(result, error, cwd)),
  );

  // Every rule that actually produced a finding, so the report explains what
  // each id means and where to read about it.
  const ruleIds = [...new Set(results.flatMap((r) => r.errors.map((error) => error.rule)))].sort();

  return {
    $schema: SCHEMA,
    version: SARIF_VERSION,
    runs: [
      {
        tool: {
          driver: {
            name: 'gurkencheck',
            informationUri: DOCUMENTATION,
            version: version(),
            // Only the rules documented on the site get a link: one to a
            // custom rule's page, or to unexpected-error's, would be a 404.
            rules: ruleIds.map((id) =>
              isDocumented(id, rules) ? {id, helpUri: `${DOCUMENTATION}rules/${id}.html`} : {id},
            ),
          },
        },
        // Columns count characters, as the Gherkin parser does, not the
        // UTF-16 units some tools assume.
        columnKind: 'unicodeCodePoints',
        results: findings,
      },
    ],
  };
}

/** How many results are written at a time. */
const SLICE = 1000;

/**
 * Writes the SARIF log to stdout.
 *
 * The results are written a slice at a time: as one string, the log of a
 * run with a few million findings is longer than a string may be, and the
 * report failed with "Invalid string length" where json and junit manage.
 * What is written is the same as the log written in one go.
 */
export function printResults(results: readonly FileResult[], context?: FormatterContext): void {
  const log = toSarif(results, process.cwd(), context?.rules) as {runs: [{results: unknown[]}]};
  const findings = log.runs[0].results;
  if (findings.length === 0) {
    console.log(JSON.stringify(log, null, 2));
    return;
  }
  log.runs[0].results = [];
  const outline = JSON.stringify(log, null, 2);
  // The only "results" key: every quote inside a string is escaped.
  const at = outline.lastIndexOf('"results": []');
  // A result sits four levels deep - the log, runs, the run, results.
  const indent = ' '.repeat(8);
  console.log(`${outline.slice(0, at)}"results": [`);
  for (let start = 0; start < findings.length; start += SLICE) {
    const slice = findings.slice(start, start + SLICE).map((finding, index) => {
      const comma = start + index < findings.length - 1 ? ',' : '';
      return `${indent}${JSON.stringify(finding, null, 2).replaceAll('\n', `\n${indent}`)}${comma}`;
    });
    console.log(slice.join('\n'));
  }
  console.log(`${' '.repeat(6)}]${outline.slice(at + '"results": []'.length)}`);
}

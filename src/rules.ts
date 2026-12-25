/**
 * Assembling the set of rules available to a run, and running them.
 */
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {PARSER_RULES} from './gherkin/parse.ts';
import {BUILT_IN_RULES} from './rules/index.ts';
import {UNKNOWN_DIRECTIVE, UNKNOWN_RULE_IN_DIRECTIVE} from './suppressions.ts';
import type {
  Configuration,
  FeatureFile,
  LintRule,
  RuleConfig,
  RuleError,
  RuleRegistry,
  RunContext,
  RunFinding,
  Severity,
} from './types.ts';
import type {Feature} from '@cucumber/messages';
import {globSync} from './util/glob.ts';
import {waitFor} from './util/waiting.ts';
import {reasonOf} from './util/thrown.ts';

/** Where a file really is, in the case the disk has it in. */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/** Names no custom rule may take: those gurkencheck reports under itself. */
const RESERVED_RULE_NAMES = [
  ...PARSER_RULES,
  UNKNOWN_RULE_IN_DIRECTIVE,
  UNKNOWN_DIRECTIVE,
  // The configuration's own keys: a rule called either could be loaded, and
  // never switched on.
  'language',
  'extends',
];

/** File extensions a custom rule may be written in. */
const RULE_EXTENSIONS = '{js,mjs,cjs,ts,mts,cts}';

function isRule(candidate: unknown): candidate is LintRule {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    typeof (candidate as LintRule).name === 'string' &&
    typeof (candidate as LintRule).run === 'function'
  );
}


/**
 * What to do about a rule that Node cannot load for a reason its own message
 * does not give, to follow that message; or nothing.
 *
 * A rule written as an ES module in a file Node reads as CommonJS: `npm
 * init` writes `"type": "commonjs"` into a new package.json, and a `.js` rule
 * with `export default` in it then fails on a syntax error that says nothing
 * about why.
 */
export function moduleKindHint(file: string, thrown: unknown, node: string = process.versions.node): string {
  // A rule in TypeScript on a Node that does not read it yet: from 22.18
  // on Node takes the types off without being asked, and the package runs
  // on any 22. "Unknown file extension" does not say that.
  if ((thrown as {code?: unknown} | undefined)?.code === 'ERR_UNKNOWN_FILE_EXTENSION' && /\.[mc]?ts$/iu.test(file)) {
    return (
      `. Node reads TypeScript without a flag from 22.18 on, and this is Node ${node}: ` +
      'run it with NODE_OPTIONS=--experimental-strip-types, on a newer Node, or write the rule in JavaScript.'
    );
  }
  const isSyntaxError = thrown instanceof Error && thrown.name === 'SyntaxError';
  if (!isSyntaxError || !/\.[jt]s$/iu.test(file) || !/'export'|import statement|'import'/u.test(thrown.message)) {
    return '';
  }
  return (
    '. The file is read as CommonJS, as the nearest package.json has it: ' +
    `name it ${path.basename(file).replace(/\.([jt])s$/iu, '.m$1s')} to have it read as an ES module, or set "type": "module" there.`
  );
}

/**
 * Finds the rule in a loaded module. A rule may be the default export, a
 * named `rule` export, or - for CommonJS custom rules - the module itself.
 * TypeScript compiled to CommonJS writes `exports.default = ...`, which
 * `import` hands over as the default export's own `default`.
 */
function extractRule(loaded: Record<string, unknown>, source: string): LintRule {
  const byDefault = loaded['default'];
  const compiled =
    typeof byDefault === 'object' && byDefault !== null ? (byDefault as Record<string, unknown>)['default'] : undefined;
  for (const candidate of [byDefault, loaded['rule'], compiled, loaded]) {
    if (isRule(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    `${source} does not export a rule. A rule module must export an object with a "name" and a "run" function.`,
  );
}

async function loadRulesFrom(directory: string): Promise<{rule: LintRule; file: string}[]> {
  // An empty name - --rulesdir "$RULES" with $RULES unset - resolves to the
  // working directory, and every module there would be imported, which runs
  // it. It is refused before anything is loaded.
  if (directory.trim() === '') {
    throw new Error('--rulesdir needs a directory, but was given an empty name.');
  }
  const resolved = path.resolve(directory);
  // A directory that is not there would otherwise contribute no rules and no
  // complaint, and a run meant to include them would pass without them.
  let stats: fs.Stats;
  try {
    stats = fs.statSync(resolved);
  } catch {
    throw new Error(`Could not find the rules directory "${directory}".`);
  }
  if (!stats.isDirectory()) {
    throw new Error(`The rules directory "${directory}" is not a directory.`);
  }
  // Read outright first: the search below takes a directory it cannot read
  // as an empty one, and the run went on without the rules - or with the
  // built-in rule one of them replaces - and passed.
  try {
    fs.readdirSync(resolved);
  } catch (thrown) {
    const code = (thrown as NodeJS.ErrnoException).code;
    throw new Error(
      `Could not read the rules directory "${directory}": ${code === 'EACCES' || code === 'EPERM' ? 'permission denied' : String(code)}.`,
    );
  }
  // Declaration files sit beside TypeScript rules as a matter of course, and
  // hold types, not code; tests sit beside them as often, and importing one
  // to see whether it is a rule would run it - whatever the case of its name:
  // LoginPage.Spec.ts is a test too.
  const files = globSync(`*.${RULE_EXTENSIONS}`, {cwd: resolved}).filter(
    (file) => !/\.d\.[mc]?ts$/iu.test(file) && !/\.(?:test|spec)\.[mc]?[jt]s$/iu.test(file),
  );
  const loaded: {rule: LintRule; file: string}[] = [];

  for (const file of files) {
    const absolute = path.join(resolved, file);
    let module: Record<string, unknown>;
    try {
      module = (await import(pathToFileURL(absolute).href)) as Record<string, unknown>;
    } catch (thrown) {
      throw new Error(
        `Could not load the rule "${absolute}": ${reasonOf(thrown)}${moduleKindHint(absolute, thrown)}`,
      );
    }
    loaded.push({rule: extractRule(module, absolute), file: absolute});
  }

  return loaded;
}

/**
 * The built-in rules, plus any found in the given directories. A custom rule
 * with the same name as a built-in one replaces it.
 */
export async function loadRules(
  additionalRulesDirs: readonly string[] = [],
): Promise<RuleRegistry> {
  const registry = new Map<string, LintRule>();

  for (const rule of BUILT_IN_RULES) {
    registry.set(rule.name, rule);
  }
  // Two custom rules with one name would leave whichever came last, and the
  // other would never run without a word. Replacing a built-in rule is what
  // reusing its name is for, so only a second custom one is refused.
  const loadedFrom = new Map<string, string>();
  for (const directory of additionalRulesDirs) {
    for (const {rule, file} of await loadRulesFrom(directory)) {
      // Names gurkencheck reports under itself, or reads as settings. Taken
      // by a custom rule, its findings would read as a crash or a parse error
      // and could not be switched off - or the rule could not be switched on.
      // A directive lists rule names separated by commas or spaces, so a name
      // holding either could be switched on and never switched off.
      if (rule.name === '' || /[\s,]/u.test(rule.name)) {
        throw new Error(
          `The rule in ${file} is called ${JSON.stringify(rule.name)}; a rule name may not be empty or hold spaces or commas.`,
        );
      }
      if ((RESERVED_RULE_NAMES as readonly string[]).includes(rule.name)) {
        throw new Error(
          `The rule in ${file} is called "${rule.name}", a name gurkencheck keeps for its own findings or settings. Give it another name.`,
        );
      }
      const earlier = loadedFrom.get(rule.name);
      // The same file reached another way - through a symlink, or in another
      // case on a file system that ignores it - is not a second rule.
      if (earlier !== undefined && realPath(earlier) === realPath(file)) {
        continue;
      }
      if (earlier !== undefined) {
        throw new Error(`The rule "${rule.name}" is defined twice: in ${earlier} and in ${file}.`);
      }
      loadedFrom.set(rule.name, file);
      registry.set(rule.name, rule);
    }
  }

  return registry;
}

/** The state a configuration entry asks for. */
function stateOf(config: RuleConfig | undefined): string | undefined {
  return Array.isArray(config) ? config[0] : typeof config === 'string' ? config : undefined;
}

/** True when the configuration switches this rule on, to warn or to fail. */
export function isRuleEnabled(config: RuleConfig | undefined): boolean {
  const state = stateOf(config);
  return state === 'on' || state === 'warn';
}

/** How loudly a rule reports: `warn` only warns, anything else fails the run. */
export function getRuleSeverity(config: RuleConfig | undefined): Severity {
  return stateOf(config) === 'warn' ? 'warning' : 'error';
}

/** The rule's own settings, or `undefined` when only a state was given. */
export function getRuleSettings(config: RuleConfig | undefined): unknown {
  return Array.isArray(config) ? config[1] : undefined;
}

/**
 * Clears the state kept by rules that look for duplicates across files.
 *
 * @deprecated Use `beginRun`, which does this and hands each rule a context
 * of its own besides.
 */
export function resetRules(rules: RuleRegistry): void {
  for (const rule of rules.values()) {
    rule.reset?.();
  }
}

/**
 * One rule's state for one run, made the first time the rule asks for it.
 *
 * Exported because testing a rule on its own means handing it one of these.
 */
export function newRunContext(): RunContext {
  let state: unknown;
  let made = false;
  return {
    state<T>(create: () => T): T {
      if (!made) {
        state = create();
        made = true;
      }
      return state as T;
    },
  };
}

/**
 * What one run of the rules keeps for itself.
 *
 * Two runs in the same process have two of these, so a rule remembering what
 * it has seen cannot see what another run has seen.
 */
export interface Run {
  /** The context for one rule, made the first time it is asked for. */
  contextFor(ruleName: string): RunContext;
  /**
   * Why each rule whose `onRunStart` threw failed, by its name. Such a rule
   * runs no further, and `finishRun` reports the failure.
   */
  readonly failedToStart: ReadonlyMap<string, string>;
}

/** Starts a run, telling every enabled rule that one is beginning. */
export function beginRun(rules: RuleRegistry, configuration: Configuration): Run {
  // Rules written before contexts existed keep their state in the module and
  // clear it here. Deprecated, but still honoured.
  resetRules(rules);

  const contexts = new Map<string, RunContext>();
  const failedToStart = new Map<string, string>();
  const run: Run = {
    failedToStart,
    contextFor(ruleName: string): RunContext {
      let context = contexts.get(ruleName);
      if (context === undefined) {
        context = newRunContext();
        contexts.set(ruleName, context);
      }
      return context;
    },
  };

  for (const rule of rules.values()) {
    const config = configuration[rule.name];
    if (!isRuleEnabled(config)) {
      continue;
    }
    // As for run and onRunEnd: a rule that throws costs you that rule, not
    // the run, and is named rather than left for the reader to find.
    try {
      rule.onRunStart?.(getRuleSettings(config), run.contextFor(rule.name));
    } catch (thrown) {
      failedToStart.set(rule.name, reasonOf(thrown));
    }
  }

  return run;
}

/**
 * The line a finding names, or 0 - a finding about the whole file - when a
 * custom rule gave none, or something that is not a line number. Passed on
 * as it was, it would print as `undefined` where the line belongs.
 */
function lineOf(finding: {line?: unknown}): number {
  const {line} = finding;
  return typeof line === 'number' && Number.isInteger(line) && line >= 0 ? line : 0;
}

/**
 * A finding from a rule, put in the shape every formatter relies on.
 *
 * A custom rule's findings are whatever it hands back, and a formatter meeting
 * one without a message or a rule name either crashed - taking every other
 * finding of the run with it - or printed `undefined`. A missing message is
 * said to be missing, and a finding is put down to the rule that reported
 * it.
 */
/**
 * A message that is not a string, as text. An object with no prototype, or
 * one whose toString throws, cannot be turned into one, and trying threw out
 * of the run with every other finding in it.
 */
function asText(message: unknown, ruleName: string): string {
  try {
    return String(message);
  } catch {
    return `Rule "${ruleName}" reported a message that cannot be shown as text`;
  }
}

function normalise<T extends RuleError | RunFinding>(
  finding: T,
  ruleName: string,
  severity: Severity,
): T {
  // Something that is not a finding at all - null, a string - could not be
  // taken apart, and throwing here lost every other finding of the run. It is
  // reported in its own place, as a rule handing back a non-list is.
  if (typeof finding !== 'object' || finding === null || Array.isArray(finding)) {
    const what = finding === null ? 'null' : Array.isArray(finding) ? 'an array' : typeof finding;
    return {
      message: `Rule "${ruleName}" returned ${what} among its findings`,
      rule: 'unexpected-error',
      line: 0,
      severity,
    } as T;
  }
  const {message, column, ...rest} = finding as T & {message?: unknown};
  const line = lineOf(finding);
  return {
    ...(rest as T),
    // A column belongs to a line, and counts from 1; SARIF rejects a 0.
    ...(line > 0 && typeof column === 'number' && Number.isInteger(column) && column >= 1
      ? {column}
      : {}),
    message:
      typeof message === 'string'
        ? message
        : message === undefined || message === null
          ? `Rule "${ruleName}" reported a finding with no message`
          : asText(message, ruleName),
    // Always the rule that reported it: a finding claiming another rule's name
    // could not be switched off under its own, and SARIF would link it to the
    // other rule's documentation.
    rule: ruleName,
    line,
    // A rule set to warn never fails the run, whatever it says about its own
    // findings; one set to on may still mark one as only a warning. Anything
    // but those two - "info", a typo - would count as neither, so a JUnit
    // report said failures="0" over a <failure> while the run passed.
    severity: severity === 'warning' || finding.severity === 'warning' ? 'warning' : 'error',
  };
}

/**
 * The finding reported in place of a rule's own when it hands back something
 * other than a list. Iterating it anyway would throw somewhere far from the
 * rule, and the message would name whatever happened to be running there.
 */
function notAList(ruleName: string, found: unknown, severity: Severity): RuleError {
  const what = found === null ? 'null' : typeof found;
  return {
    message: `Rule "${ruleName}" returned ${what} instead of an array of findings`,
    rule: 'unexpected-error',
    line: 0,
    severity,
  };
}

/**
 * What a rule handed back, as findings: each one normalised, or the one
 * saying it was not a list. May throw, as reading it runs the rule's code.
 */
function collect<T extends RuleError | RunFinding>(found: unknown, ruleName: string, severity: Severity): T[] {
  if (!Array.isArray(found)) {
    return [notAList(ruleName, found, severity) as T];
  }
  const findings: T[] = [];
  for (const finding of found as T[]) {
    findings.push(normalise(finding, ruleName, severity));
  }
  return findings;
}

/**
 * A finding from the end of a run with a file to name or none. `filePath`
 * is taken for a path, and anything but text threw where it was resolved,
 * losing every finding of the run; null is taken to mean no file, and
 * anything else is reported as the rule's mistake.
 */
function withFilePath(finding: RunFinding, ruleName: string, severity: Severity): RunFinding {
  const {filePath} = finding as {filePath?: unknown};
  if (filePath === undefined || (typeof filePath === 'string' && filePath !== '')) {
    return finding;
  }
  if (filePath === null) {
    const {filePath: _none, ...rest} = finding;
    return rest;
  }
  return {
    message: `Rule "${ruleName}" reported a finding whose filePath is ${filePath === '' ? 'empty' : typeof filePath}, not a path`,
    rule: 'unexpected-error',
    line: 0,
    severity,
  };
}

/**
 * Ends a run, collecting what could only be worked out once every file had
 * been seen.
 *
 * As while checking a file, a rule that throws costs you its own findings
 * rather than everyone else's.
 */
export async function finishRun(
  rules: RuleRegistry,
  configuration: Configuration,
  run: Run,
): Promise<RunFinding[]> {
  const findings: RunFinding[] = [];

  for (const rule of rules.values()) {
    const config = configuration[rule.name];
    if (!isRuleEnabled(config)) {
      continue;
    }
    const severity = getRuleSeverity(config);
    const failed = run.failedToStart.get(rule.name);
    if (failed !== undefined) {
      findings.push(failedAtStart(rule.name, failed, severity));
      continue;
    }
    if (rule.onRunEnd === undefined) {
      continue;
    }

    try {
      const found: unknown = await waitFor(
        `the rule "${rule.name}" at the end of the run`,
        rule.onRunEnd(getRuleSettings(config), run.contextFor(rule.name)),
      );
      // Taken apart before any is kept: a finding whose properties throw
      // when read costs the rule all of its findings, as a throw does.
      // One at a time: spread, a list of a million findings overflows the stack.
      for (const finding of collect<RunFinding>(found, rule.name, severity)) {
        findings.push(withFilePath(finding, rule.name, severity));
      }
    } catch (thrown) {
      // No file to blame: what failed was the look back over all of them.
      findings.push({
        message: `Rule "${rule.name}" failed at the end of the run: ${reasonOf(thrown)}`,
        rule: 'unexpected-error',
        line: 0,
        severity,
      });
    }
  }

  return findings;
}

/** The finding reported in place of a rule whose onRunStart threw. */
function failedAtStart(ruleName: string, reason: string, severity: Severity): RuleError {
  return {
    message: `Rule "${ruleName}" failed at the start of the run: ${reason}`,
    rule: 'unexpected-error',
    line: 0,
    severity,
  };
}

/**
 * Runs every enabled rule against one feature file.
 *
 * Rules are awaited one at a time. Most return an array outright, in which
 * case awaiting costs nothing; a rule that needs to wait for something can
 * return a promise instead.
 *
 * A rule that throws is reported as an `unexpected-error` finding naming it,
 * and the remaining rules still run.
 *
 * `run` carries the state the rules keep between the files of one run. Left
 * out, a run of this one file alone is started, which is what a caller
 * checking a single file wants.
 */
export async function runEnabledRules(
  feature: Feature | undefined,
  file: FeatureFile,
  configuration: Configuration,
  rules: RuleRegistry,
  run?: Run,
): Promise<RuleError[]> {
  const errors: RuleError[] = [];
  const current = run ?? beginRun(rules, configuration);

  for (const rule of rules.values()) {
    const config = configuration[rule.name];
    if (!isRuleEnabled(config)) {
      continue;
    }
    const severity = getRuleSeverity(config);
    // A rule that could not start does not run. Its failure is reported
    // once, at the end of the run - or here, in a run of this file alone.
    const failed = current.failedToStart.get(rule.name);
    if (failed !== undefined) {
      if (run === undefined) {
        errors.push(failedAtStart(rule.name, failed, severity));
      }
      continue;
    }

    try {
      // Typed as what a custom rule could really hand back, not what it should.
      const found: unknown = await waitFor(
        `the rule "${rule.name}"`,
        rule.run(feature, file, getRuleSettings(config), current.contextFor(rule.name)),
      );
      // Reading what came back runs the rule's code too - a getter, a list
      // that is a proxy - and that failing is the rule failing, not the run.
      for (const error of collect<RuleError>(found, rule.name, severity)) {
        errors.push(error);
      }
    } catch (thrown) {
      // A rule that throws - one of your own from --rulesdir, or a built-in
      // one meeting a file it did not expect - costs you that rule's findings
      // for this file, not every other rule's. The failure is reported in
      // their place so that it cannot pass unnoticed.
      // As loud as the rule is set to be: a rule set to warn does not fail
      // the run by crashing either.
      errors.push({
        message: `Rule "${rule.name}" failed: ${reasonOf(thrown)}`,
        rule: 'unexpected-error',
        line: 0,
        severity,
      });
    }
  }

  return errors;
}

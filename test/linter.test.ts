import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {countBySeverity, hasErrors, lint} from '../src/linter.ts';
import {loadRules} from '../src/rules.ts';
import type {Configuration, RuleError} from '../src/types.ts';

const rules = await loadRules();

async function errorsFor(fixture: string): Promise<RuleError[]> {
  const results = await lint([`test/linter/${fixture}.feature`], {}, rules);
  assert.equal(results.length, 1);
  return results[0]!.errors;
}

test('reports a second Background in one file', async () => {
  assert.deepEqual(await errorsFor('MultipleBackgrounds'), [
    {
      line: 9,
      column: 1,
      message: 'Multiple "Background" definitions in the same file are disallowed',
      rule: 'up-to-one-background-per-file',
    },
  ]);
});

test('reports a tag on a Background', async () => {
  assert.deepEqual(await errorsFor('TagOnBackground'), [
    {line: 4, column: 1, message: 'Tags on Backgrounds are disallowed', rule: 'no-tags-on-backgrounds'},
  ]);
});

test('reports a second Feature in one file', async () => {
  assert.deepEqual(await errorsFor('MultipleFeatures'), [
    {
      line: 7,
      column: 1,
      message: 'Multiple "Feature" definitions in the same file are disallowed',
      rule: 'one-feature-per-file',
    },
  ]);
});

const multilineStep = {
  message:
    'Steps should begin with "Given", "When", "Then", "And" or "But". Multiline steps are disallowed',
  rule: 'no-multiline-steps',
};

test('reports a step continued onto the next line', async () => {
  assert.deepEqual(await errorsFor('MultilineStep'), [{...multilineStep, line: 9, column: 6}]);
});

test('reports a multiline step in a Background', async () => {
  assert.deepEqual(await errorsFor('MultilineBackgroundStep'), [
    {...multilineStep, line: 5, column: 5},
  ]);
});

test('reports a multiline step in a Scenario Outline', async () => {
  assert.deepEqual(await errorsFor('MultilineScenarioOutlineStep'), [
    {...multilineStep, line: 9, column: 6},
  ]);
});

test('keeps looking after a tag on a Background hides other problems', async () => {
  assert.deepEqual(await errorsFor('MultipleViolations'), [
    {line: 4, column: 3, message: 'Tags on Backgrounds are disallowed', rule: 'no-tags-on-backgrounds'},
    {...multilineStep, line: 13, column: 6},
  ]);
});

test('reports nothing for a well formed file', async () => {
  assert.deepEqual(await errorsFor('NoViolations'), []);
});

test('returns one result per file, in the order given', async () => {
  const files = ['test/linter/NoViolations.feature', 'test/linter/MultipleFeatures.feature'];
  const results = await lint(files, {}, rules);
  assert.deepEqual(
    results.map((result) => result.filePath.endsWith('MultipleFeatures.feature')),
    [false, true],
  );
});

// https://github.com/gherkin-lint/gherkin-lint/issues/268
// https://github.com/gherkin-lint/gherkin-lint/issues/203
const SUPPRESSION_CONFIG = {'use-and': 'on', 'name-length': ['on', {Scenario: 5}]} as const;

async function lintSource(source: string, config: object = SUPPRESSION_CONFIG) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-inline-'));
  const file = path.join(directory, 'Example.feature');
  try {
    fs.writeFileSync(file, source);
    return await lint([file], config as never, rules);
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
}

async function errorsForSource(source: string, config: object = SUPPRESSION_CONFIG) {
  const results = await lintSource(source, config);
  return results[0]!.errors;
}

const TWO_PROBLEMS = [
  'Feature: A',
  '',
  '  Scenario: A scenario with a name that is too long',
  '    Given my first sentence',
  '    Given my second sentence',
  '',
].join('\n');

test('without a directive both problems are reported', async () => {
  const errors = await errorsForSource(TWO_PROBLEMS);
  assert.deepEqual(errors.map((error) => error.rule).sort(), ['name-length', 'use-and']);
});

test('a directive switches off one rule and leaves the rest working', async () => {
  const errors = await errorsForSource(
    TWO_PROBLEMS.replace('  Scenario:', '  # gurkencheck-disable-next-line name-length\n  Scenario:'),
  );
  assert.deepEqual(errors.map((error) => error.rule), ['use-and']);
});

test('a ranged directive covers everything below it', async () => {
  const errors = await errorsForSource(`# gurkencheck-disable\n${TWO_PROBLEMS}`);
  assert.deepEqual(errors, []);
});

test('a parse error cannot be suppressed', async () => {
  const errors = await errorsForSource(
    [
      '# gurkencheck-disable-file',
      'Feature: A',
      '',
      '  Scenario: S',
      '    Given x',
      '',
      'Feature: B',
      '',
    ].join('\n'),
    {},
  );
  assert.deepEqual(errors.map((error) => error.rule), ['one-feature-per-file']);
});

// https://github.com/gherkin-lint/gherkin-lint/issues/158
test('reports a Background written after a Scenario as its own problem', async () => {
  assert.deepEqual(await errorsFor('BackgroundAfterScenario'), [
    {
      line: 11,
      column: 1,
      message: 'A "Background" must come before the Scenarios it applies to',
      rule: 'background-before-scenarios',
    },
  ]);
});

// https://github.com/gherkin-lint/gherkin-lint/issues/340
// https://github.com/gherkin-lint/gherkin-lint/issues/21
test('a rule set to warn still reports, marked as a warning', async () => {
  const errors = await errorsForSource(TWO_PROBLEMS, {
    'use-and': 'warn',
    'name-length': ['warn', {Scenario: 5}],
  });
  assert.deepEqual(errors.map((error) => error.severity), ['warning', 'warning']);
});

test('warnings alone do not fail the run', async () => {
  const warned = await lintSource(TWO_PROBLEMS, {'use-and': 'warn'});
  assert.ok(!hasErrors(warned));

  const failed = await lintSource(TWO_PROBLEMS, {'use-and': 'on'});
  assert.ok(hasErrors(failed));
});

test('one error among warnings still fails the run', async () => {
  const results = await lintSource(TWO_PROBLEMS, {'use-and': 'warn', 'name-length': ['on', {Scenario: 5}]});
  assert.ok(hasErrors(results));
  assert.deepEqual(countBySeverity(results), {errors: 1, warnings: 1});
});

test('parse errors are always errors, whatever the configuration says', async () => {
  const results = await lintSource(
    ['Feature: A', '', '  Scenario: S', '    Given x', '', 'Feature: B', ''].join('\n'),
    {},
  );
  assert.ok(hasErrors(results));
});

/**
 * A file that cannot be read at all.
 *
 * These used to reject the whole `lint` call, so one unreadable file among a
 * thousand cost you every other file's findings - and the crash exited 1,
 * which is also the code for "the linter found something".
 */
function withUnreadableFile(body: (directory: string, unreadable: string) => Promise<void>) {
  return async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-unreadable-'));
    const unreadable = path.join(directory, 'Unreadable.feature');
    try {
      fs.writeFileSync(unreadable, 'Feature: A\n\n  Scenario: B\n    Given something\n');
      fs.chmodSync(unreadable, 0o000);
      // Running as root defeats the permission bits, so there is nothing to test.
      try {
        fs.readFileSync(unreadable, 'utf8');
        return;
      } catch {
        // Good: it really is unreadable.
      }
      await body(directory, unreadable);
    } finally {
      fs.chmodSync(unreadable, 0o644);
      fs.rmSync(directory, {recursive: true, force: true});
    }
  };
}

test(
  'a file that cannot be read is reported rather than throwing',
  withUnreadableFile(async (_directory, unreadable) => {
    const results = await lint([unreadable], {}, rules);

    assert.equal(results.length, 1);
    assert.equal(results[0]?.errors.length, 1);
    assert.equal(results[0]?.errors[0]?.rule, 'unexpected-error');
    assert.equal(results[0]?.errors[0]?.line, 0);
    assert.match(String(results[0]?.errors[0]?.message), /EACCES|permission denied/u);
    assert.ok(hasErrors(results), 'an unreadable file should fail the run');
  }),
);

test(
  'one unreadable file does not cost the other files their findings',
  withUnreadableFile(async (_directory, unreadable) => {
    const files = [unreadable, 'test/linter/MultipleFeatures.feature'];
    const results = await lint(files, {}, rules);

    assert.equal(results.length, 2, 'both files should come back');
    assert.equal(results[0]?.errors[0]?.rule, 'unexpected-error');
    // The readable file is still checked, and still reports its own problem.
    assert.equal(results[1]?.errors[0]?.rule, 'one-feature-per-file');
  }),
);

test('a directive naming a rule that does not exist is warned about', async () => {
  const file = path.join(os.tmpdir(), `gurkencheck-directive-${process.pid}.feature`);
  fs.writeFileSync(file, '# gurkencheck-disable no-trailing-spacs\nFeature: A\n  Scenario: B\n    Given c\n');
  try {
    const rules = await loadRules();
    const [result] = await lint([file], {'no-trailing-spaces': 'on'}, rules);
    assert.deepEqual(result!.errors, [
      {
        message:
          'A directive names "no-trailing-spacs", which is not a rule, so it switches nothing off. Did you mean "no-trailing-spaces"?',
        rule: 'unknown-rule-in-directive',
        line: 1,
        severity: 'warning',
      },
    ]);
  } finally {
    fs.rmSync(file, {force: true});
  }
});

test('the README library example lints with no configuration file', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-example-'));
  const originalCwd = process.cwd();
  try {
    fs.mkdirSync(path.join(directory, 'features'));
    fs.writeFileSync(path.join(directory, 'features', 'a.feature'), 'Feature: A\n  Scenario:\n    Given b\n');
    process.chdir(directory);
    const {findFeatureFiles, readConfiguration} = await import('../src/index.ts');
    const rules = await loadRules();
    const config = await readConfiguration(undefined, rules);
    assert.ok(config.ok);
    const {files} = findFeatureFiles(['features']);
    const results = await lint(files, config.configuration, rules);
    assert.deepEqual(results[0]!.errors.map((error) => error.rule), ['no-unnamed-scenarios']);
  } finally {
    process.chdir(originalCwd);
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('a single string given for the files is refused plainly', async () => {
  const rules = await loadRules();
  await assert.rejects(
    lint('test/linter/NoViolations.feature' as never, {}, rules),
    /Expected a list of files, not the string "test\/linter\/NoViolations\.feature"\. Put it in an array\./u,
  );
});

test('a directive naming something that cannot be switched off is warned about', async () => {
  const file = path.join(os.tmpdir(), `gurkencheck-unswitchable-${process.pid}.feature`);
  fs.writeFileSync(
    file,
    '# gurkencheck-disable unexpected-error, one-feature-per-file, unknown-rule-in-directive\nFeature: A\n  Scenario: B\n    Given c\n',
  );
  try {
    const [result] = await lint([file], {}, await loadRules());
    assert.deepEqual(
      result!.errors.map((error) => error.message),
      ['unexpected-error', 'one-feature-per-file', 'unknown-rule-in-directive'].map(
        (name) => `A directive names "${name}", which cannot be switched off, so it switches nothing off`,
      ),
    );
  } finally {
    fs.rmSync(file, {force: true});
  }
});

test('a comment that looks like a directive and is not one is warned about', async () => {
  const file = path.join(os.tmpdir(), `gurkencheck-misspelt-${process.pid}.feature`);
  fs.writeFileSync(
    file,
    '# gurkencheck-disable-nextline use-and\n# GURKENCHECK-DISABLE\nFeature: A\n  Scenario: B\n    Given c\n',
  );
  try {
    const [result] = await lint([file], {}, await loadRules());
    assert.deepEqual(
      result!.errors.map(({message, rule, line}) => [rule, line, message]),
      [
        ['unknown-directive', 1, '"gurkencheck-disable-nextline" is not a directive, so it switches nothing off. Did you mean "gurkencheck-disable-next-line"?'],
        ['unknown-directive', 2, '"GURKENCHECK-DISABLE" is not a directive, so it switches nothing off. Did you mean "gurkencheck-disable"?'],
      ],
    );
  } finally {
    fs.rmSync(file, {force: true});
  }
});

test('the directive checks warn by default, and the configuration can quiet them or make them fail', async () => {
  const file = path.join(os.tmpdir(), `gurkencheck-directive-checks-${process.pid}.feature`);
  fs.writeFileSync(file, '# gurkencheck-disable nope\n# gurkencheck-enabel\nFeature: A\n  Scenario: B\n    Given c\n');
  try {
    const rules = await loadRules();
    const severities = async (configuration: Configuration): Promise<string[]> =>
      (await lint([file], configuration, rules))[0]!.errors.map((error) => `${error.rule}:${error.severity}`);
    assert.deepEqual(await severities({}), ['unknown-rule-in-directive:warning', 'unknown-directive:warning']);
    assert.deepEqual(await severities({'unknown-rule-in-directive': 'on', 'unknown-directive': 'off'}), [
      'unknown-rule-in-directive:error',
    ]);
  } finally {
    fs.rmSync(file, {force: true});
  }
});

test('the findings of one line come from left to right, one about the whole line first', async () => {
  const {inReadingOrder} = await import('../src/linter.ts');
  const at = (line: number, column?: number): RuleError => ({message: 'm', rule: `r${line}-${column ?? 'none'}`, line, ...(column === undefined ? {} : {column})});
  assert.deepEqual(
    inReadingOrder([at(3, 12), at(3, 3), at(1, 5), at(3), at(0), at(3, 3)]).map((error) => [error.line, error.column]),
    [[0, undefined], [1, 5], [3, undefined], [3, 3], [3, 3], [3, 12]],
  );

  // As a run reports them: the scenario with no name before the spaces after its keyword.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-order-'));
  try {
    const file = path.join(directory, 'a.feature');
    fs.writeFileSync(file, 'Feature: A\n\n  Scenario: \n    Given a step\n');
    const [result] = await lint([file], {'no-trailing-spaces': 'on', 'no-unnamed-scenarios': 'on'}, rules);
    assert.deepEqual(
      result!.errors.map((error) => [error.line, error.column, error.rule]),
      [[3, 3, 'no-unnamed-scenarios'], [3, 12, 'no-trailing-spaces']],
    );
  } finally {
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('a directive one word short of one is offered that one, not the one nearest in letters', async () => {
  const {directiveMeant} = await import('../src/suppressions.ts');
  for (const [written, meant] of [
    // eslint's spelling, and half of ours: both mean one line, not the file.
    ['gurkencheck-disable-line', 'gurkencheck-disable-next-line'],
    ['gurkencheck-disable-next', 'gurkencheck-disable-next-line'],
    ['gurkencheck-disable-lines', 'gurkencheck-disable-next-line'],
    ['gurkencheck-next-line', 'gurkencheck-disable-next-line'],
    ['gurkencheck-file', 'gurkencheck-disable-file'],
    ['GURKENCHECK-DISABLE-LINE', 'gurkencheck-disable-next-line'],
    // A slip of the keys is still read by its letters.
    ['gurkencheck-disable-nextline', 'gurkencheck-disable-next-line'],
    ['gurkencheck-disable-fiel', 'gurkencheck-disable-file'],
    ['gurkencheck-enabel', 'gurkencheck-enable'],
    ['gurkencheck-disabel', 'gurkencheck-disable'],
    ['gurkencheck-something-else-entirely', undefined],
  ] as const) {
    assert.equal(directiveMeant(written), meant, written);
  }
});

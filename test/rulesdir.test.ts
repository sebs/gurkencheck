import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {readConfiguration} from '../src/config-parser.ts';
import {hasErrors, lint} from '../src/linter.ts';
import {loadRules} from '../src/rules.ts';
import type {LintRule} from '../src/types.ts';

const RULES_DIRS = [
  path.resolve('test/rulesdir/rules'), // absolute path
  path.join('test', 'rulesdir', 'other_rules'), // relative to the working directory
];

test('loads custom rules written as CommonJS, ESM and .mjs', async () => {
  const rules = await loadRules(RULES_DIRS);
  const config = await readConfiguration('test/rulesdir/.gurkencheckrc', rules);
  assert.ok(config.ok, 'the fixture configuration should be valid');

  const featureFile = 'test/rulesdir/simple.features';
  const results = await lint([featureFile], config.configuration, rules);

  assert.deepEqual(results, [
    {
      filePath: path.resolve(featureFile),
      errors: [
        {
          // Proves the built-in rules are still loaded alongside the custom ones.
          severity: 'error',
          line: 1,
          column: 5,
          message: 'Wrong indentation for "Feature", expected indentation level of 0, but got 4',
          rule: 'indentation',
        },
        {severity: 'error', line: 109, message: 'Another custom-list error', rule: 'another-custom-list'},
        {severity: 'error', line: 123, message: 'Custom error', rule: 'custom'},
        {severity: 'error', line: 456, message: 'Another custom error', rule: 'another-custom'},
      ],
    },
  ]);
});

test('keeps the built-in rules alongside the custom ones', async () => {
  const rules = await loadRules(RULES_DIRS);
  assert.equal(rules.get('custom')?.name, 'custom');
  assert.ok(rules.has('indentation'));
});

test('rejects a directory holding a module that is not a rule', async () => {
  await assert.rejects(() => loadRules(['test/rulesdir/not-rules']), /does not export a rule/u);
});

// https://github.com/gherkin-lint/gherkin-lint/issues/342
test('a custom rule may return a promise', async () => {
  const rules = await loadRules(['test/rulesdir/async_rules']);
  const featureFile = 'test/linter/NoViolations.feature';
  const results = await lint([featureFile], {'slow-custom': 'on'}, rules);

  assert.deepEqual(results[0]?.errors, [
    {
      severity: 'error',
      line: 6,
      message: 'Checked "This is a Scenario" after waiting',
      rule: 'slow-custom',
    },
  ]);
});

// A rule that throws used to reject the whole `lint` call, which cost you
// every other rule's findings and every other file's as well. It is reported
// in place of that rule's findings instead - still loudly, and still failing
// the run, but without taking the rest of the run with it.
test('a rule that throws is reported rather than swallowed, and fails the run', async () => {
  const rules = new Map<string, LintRule>([
    [
      'exploding',
      {
        name: 'exploding',
        run: async () => {
          throw new Error('the issue tracker is down');
        },
      },
    ],
  ]);
  const results = await lint(['test/linter/NoViolations.feature'], {exploding: 'on'}, rules);

  assert.deepEqual(results[0]?.errors, [
    {
      line: 0,
      message: 'Rule "exploding" failed: the issue tracker is down',
      rule: 'unexpected-error',
      severity: 'error',
    },
  ]);
  assert.ok(hasErrors(results), 'a rule that throws should still fail the run');
});

test('a rule that throws does not cost the other rules their findings', async () => {
  const rules = new Map<string, LintRule>([
    [
      'exploding',
      {
        name: 'exploding',
        run: () => {
          throw new Error('boom');
        },
      },
    ],
    [
      'working',
      {
        name: 'working',
        run: () => [{message: 'still checked', rule: 'working', line: 3}],
      },
    ],
  ]);
  const results = await lint(
    ['test/linter/NoViolations.feature'],
    {exploding: 'on', working: 'on'},
    rules,
  );

  assert.deepEqual(
    results[0]?.errors.map((error) => error.rule),
    ['unexpected-error', 'working'],
  );
});

test('a rule handing back something other than a list is reported by name', async () => {
  const rules = new Map<string, LintRule>([
    ['nothing', {name: 'nothing', run: () => null as unknown as []}],
    ['single', {name: 'single', run: () => ({message: 'm', rule: 'single', line: 1}) as unknown as []}],
    ['working', {name: 'working', run: () => [{message: 'still checked', rule: 'working', line: 3}]}],
  ]);
  const results = await lint(
    ['test/linter/NoViolations.feature'],
    {nothing: 'on', single: 'on', working: 'on'},
    rules,
  );

  assert.deepEqual(
    results[0]?.errors.map((error) => error.message),
    [
      'Rule "nothing" returned null instead of an array of findings',
      'Rule "single" returned object instead of an array of findings',
      'still checked',
    ],
  );
});

test('a rules directory that does not exist is an error, not an empty set', async () => {
  await assert.rejects(loadRules(['test/rulesdir/no-such-directory']), /Could not find the rules directory/u);
});

test('a rules directory that is a file is an error', async () => {
  await assert.rejects(loadRules(['test/rulesdir.test.ts']), /is not a directory/u);
});

test('declaration files beside TypeScript rules are skipped', async () => {
  const rules = await loadRules(['test/rulesdir/typed_rules']);
  assert.ok(rules.has('typed'));
});

test('a finding with no line is taken as one about the whole file', async () => {
  const rules = new Map<string, LintRule>([
    [
      'lineless',
      {
        name: 'lineless',
        run: () => [{message: 'no line', rule: 'lineless'} as unknown as {message: string; rule: string; line: number}],
      },
    ],
  ]);
  const results = await lint(['test/linter/NoViolations.feature'], {lineless: 'on'}, rules);
  assert.equal(results[0]?.errors[0]?.line, 0);
});

test('two custom rules with one name are an error, naming both files', async () => {
  await assert.rejects(
    loadRules(['test/rulesdir/rules', 'test/rulesdir/duplicate_rules']),
    /The rule "custom" is defined twice: in .*rules[/\\]custom\.cjs and in .*duplicate_rules[/\\]custom\.mjs/u,
  );
});

test('the same rules directory given twice is not a clash with itself', async () => {
  const rules = await loadRules(['test/rulesdir/rules', 'test/rulesdir/rules']);
  assert.ok(rules.has('custom'));
});

test('rules written as .mts and .cts are loaded too', async () => {
  const rules = await loadRules(['test/rulesdir/module_rules']);
  assert.ok(rules.has('esm-typed'));
  assert.ok(rules.has('cjs-typed'));
});

test('a rule compiled to CommonJS by tsc, as exports.default, is loaded', async () => {
  const rules = await loadRules(['test/rulesdir/compiled_rules']);
  assert.ok(rules.has('compiled'));
});

test('an empty rules directory name is refused before anything is loaded', async () => {
  for (const name of ['', '  ']) {
    await assert.rejects(loadRules([name]), /--rulesdir needs a directory, but was given an empty name/u);
  }
});

test('a custom rule may not take a name gurkencheck reports under itself', async () => {
  await assert.rejects(
    loadRules(['test/rulesdir/reserved_rules']),
    /is called "unexpected-error", a name gurkencheck keeps for its own findings or settings/u,
  );
});

test('a rules directory reached through a symlink is not a second copy of its rules', async () => {
  const link = path.join(os.tmpdir(), `gurkencheck-rules-link-${process.pid}`);
  fs.symlinkSync(path.resolve('test/rulesdir/rules'), link);
  try {
    const rules = await loadRules(['test/rulesdir/rules', link]);
    assert.ok(rules.has('custom'));
  } finally {
    fs.rmSync(link, {force: true});
  }
});

test('a custom rule name with a space or comma is refused, as no directive could name it', async () => {
  await assert.rejects(
    loadRules(['test/rulesdir/spaced_rules']),
    /is called "my rule"; a rule name may not be empty or hold spaces or commas/u,
  );
});

test('a rules directory that cannot be read is an error, not an empty set', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return;
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-locked-rules-'));
  fs.chmodSync(directory, 0o000);
  try {
    await assert.rejects(loadRules([directory]), /Could not read the rules directory ".*": permission denied/u);
  } finally {
    fs.chmodSync(directory, 0o755);
    fs.rmSync(directory, {recursive: true, force: true});
  }
});

test('a custom rule may not be named like a setting of the configuration', async () => {
  await assert.rejects(loadRules(['test/rulesdir/setting_rules']), /is called "language", a name gurkencheck keeps/u);
});

test('an ES module in a .js file of a CommonJS project is refused with what to do about it', async () => {
  // What `npm init` leaves behind, and the README's example rule as it was named.
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-commonjs-'));
  try {
    fs.writeFileSync(path.join(project, 'package.json'), '{"type": "commonjs"}\n');
    fs.mkdirSync(path.join(project, 'rules'));
    fs.writeFileSync(path.join(project, 'rules', 'no-lorem.js'), "export default {name: 'no-lorem', run: () => []};\n");
    await assert.rejects(
      () => loadRules([path.join(project, 'rules')]),
      /Could not load the rule ".*no-lorem\.js": .*read as CommonJS.*name it no-lorem\.mjs/su,
    );

    fs.renameSync(path.join(project, 'rules', 'no-lorem.js'), path.join(project, 'rules', 'no-lorem.mjs'));
    const rules = await loadRules([path.join(project, 'rules')]);
    assert.ok(rules.has('no-lorem'));
  } finally {
    fs.rmSync(project, {recursive: true, force: true});
  }
});

test('a TypeScript rule on a Node that does not read TypeScript is refused with what to do about it', async () => {
  const {moduleKindHint} = await import('../src/rules.ts');
  // What Node 22.0 to 22.17 throws for a .ts file, which later ones read.
  const thrown = Object.assign(new TypeError('Unknown file extension ".ts" for /project/rules/no-lorem.ts'), {
    code: 'ERR_UNKNOWN_FILE_EXTENSION',
  });
  for (const file of ['/project/rules/no-lorem.ts', '/project/rules/no-lorem.mts', '/project/rules/no-lorem.cts']) {
    assert.equal(
      moduleKindHint(file, thrown, '22.14.0'),
      '. Node reads TypeScript without a flag from 22.18 on, and this is Node 22.14.0: ' +
        'run it with NODE_OPTIONS=--experimental-strip-types, on a newer Node, or write the rule in JavaScript.',
    );
  }
  // Another file Node does not know has nothing to do with TypeScript.
  assert.equal(moduleKindHint('/project/rules/no-lorem.coffee', thrown), '');
});

/**
 * https://github.com/gherkin-lint/gherkin-lint/issues/268
 * https://github.com/gherkin-lint/gherkin-lint/issues/203
 */
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {parseFeature} from '../src/gherkin/parse.ts';
import {readSuppressions} from '../src/suppressions.ts';
import type {RuleError} from '../src/types.ts';

const error = (rule: string, line: number): RuleError => ({message: 'x', rule, line});

function suppressions(source: string) {
  return readSuppressions(source.split('\n'));
}

test('a file with no directives suppresses nothing', () => {
  const found = suppressions('Feature: A\n  Scenario: B');
  assert.ok(found.isEmpty);
  assert.ok(!found.isSuppressed(error('use-and', 1)));
});

test('a comment that is not a directive is left alone', () => {
  const found = suppressions('# just a note about the feature\nFeature: A');
  assert.ok(found.isEmpty);
});

test('disable-next-line covers only the line below it', () => {
  const found = suppressions(
    ['Feature: A', '# gurkencheck-disable-next-line name-length', '  Scenario: B', '  Scenario: C'].join('\n'),
  );
  assert.ok(found.isSuppressed(error('name-length', 3)));
  assert.ok(!found.isSuppressed(error('name-length', 4)));
  assert.ok(!found.isSuppressed(error('use-and', 3)), 'other rules still report');
});

test('disable runs to the end of the file', () => {
  const found = suppressions(['Feature: A', '# gurkencheck-disable use-and', 'x', 'y'].join('\n'));
  assert.ok(!found.isSuppressed(error('use-and', 1)));
  assert.ok(found.isSuppressed(error('use-and', 2)));
  assert.ok(found.isSuppressed(error('use-and', 4)));
});

test('enable closes a disable', () => {
  const found = suppressions(
    ['a', '# gurkencheck-disable use-and', 'b', '# gurkencheck-enable use-and', 'c'].join('\n'),
  );
  assert.ok(found.isSuppressed(error('use-and', 3)));
  assert.ok(!found.isSuppressed(error('use-and', 5)));
});

test('enable with no names closes everything open', () => {
  const found = suppressions(
    ['a', '# gurkencheck-disable use-and, name-length', 'b', '# gurkencheck-enable', 'c'].join('\n'),
  );
  assert.ok(found.isSuppressed(error('use-and', 3)));
  assert.ok(found.isSuppressed(error('name-length', 3)));
  assert.ok(!found.isSuppressed(error('use-and', 5)));
  assert.ok(!found.isSuppressed(error('name-length', 5)));
});

test('a directive with no rule names covers every rule', () => {
  const found = suppressions(['a', '# gurkencheck-disable', 'b'].join('\n'));
  assert.ok(found.isSuppressed(error('anything-at-all', 3)));
});

test('disable-file covers the whole file, including whole-file errors', () => {
  const found = suppressions(['a', 'b', '# gurkencheck-disable-file file-name'].join('\n'));
  assert.ok(found.isSuppressed(error('file-name', 0)));
  assert.ok(found.isSuppressed(error('file-name', 1)));
  assert.ok(!found.isSuppressed(error('use-and', 1)));
});

test('several rules may be listed, separated by commas or spaces', () => {
  const found = suppressions(['# gurkencheck-disable-next-line use-and, name-length', 'x'].join('\n'));
  assert.ok(found.isSuppressed(error('use-and', 2)));
  assert.ok(found.isSuppressed(error('name-length', 2)));

  const spaced = suppressions(['# gurkencheck-disable-next-line use-and name-length', 'x'].join('\n'));
  assert.ok(spaced.isSuppressed(error('use-and', 2)));
  assert.ok(spaced.isSuppressed(error('name-length', 2)));
});

test('a directive inside a doc string is text, not a directive', () => {
  const found = suppressions(
    ['Given x:', '  """', '  # gurkencheck-disable use-and', '  """', 'y'].join('\n'),
  );
  assert.ok(found.isEmpty);
  assert.ok(!found.isSuppressed(error('use-and', 5)));
});

test('a directive may be indented', () => {
  const found = suppressions(['a', '    # gurkencheck-disable-next-line use-and', 'b'].join('\n'));
  assert.ok(found.isSuppressed(error('use-and', 3)));
});

test('an unknown rule name simply matches nothing', () => {
  const found = suppressions(['a', '# gurkencheck-disable-next-line no-such-rule', 'b'].join('\n'));
  assert.ok(!found.isSuppressed(error('use-and', 3)));
});

test('enable naming a rule switches it back on after a disable of every rule', () => {
  const found = suppressions(
    ['Feature: A', '# gurkencheck-disable', 'x', '# gurkencheck-enable no-trailing-spaces', 'y'].join('\n'),
  );
  assert.ok(found.isSuppressed(error('no-trailing-spaces', 3)));
  assert.ok(!found.isSuppressed(error('no-trailing-spaces', 5)));
  assert.ok(found.isSuppressed(error('use-and', 5)), 'every other rule stays off');
});

test('a rule switched off again after being switched back on is off again', () => {
  const found = suppressions(
    [
      '# gurkencheck-disable',
      '# gurkencheck-enable use-and',
      'x',
      '# gurkencheck-disable use-and',
      'y',
    ].join('\n'),
  );
  assert.ok(!found.isSuppressed(error('use-and', 3)));
  assert.ok(found.isSuppressed(error('use-and', 5)));
});

test('a misspelled directive is not read as a shorter one', () => {
  for (const typo of ['disable-nextline', 'disable-line', 'disable-next-lines', 'enable-all']) {
    const found = suppressions(['Feature: A', `# gurkencheck-${typo} name-length`, 'x', 'y'].join('\n'));
    assert.deepEqual(found.named, [], typo);
    assert.deepEqual(found.misspelt, [{directive: `gurkencheck-${typo}`, line: 2}], typo);
    assert.ok(!found.isSuppressed(error('name-length', 4)), typo);
  }
});

test('a disable above the Feature covers findings about the whole file', () => {
  const found = suppressions(['# gurkencheck-disable file-name', '', 'Feature: A'].join('\n'));
  assert.ok(found.isSuppressed(error('file-name', 0)));
  assert.ok(!found.isSuppressed(error('use-and', 0)), 'only the rule it names');
});

test('a disable further down does not cover findings about the whole file', () => {
  const found = suppressions(['Feature: A', '# gurkencheck-disable file-name', 'x'].join('\n'));
  assert.ok(!found.isSuppressed(error('file-name', 0)));
});

test('a description line starting with quotes does not hide the directives below it', () => {
  const source = [
    'Feature: A',
    '  """ is how the docs quote things',
    '',
    '  Scenario: B',
    '    # gurkencheck-disable-next-line name-length',
    '    Given a very long step',
    '      """',
    '      # gurkencheck-disable use-and',
    '      """',
    '    Then c',
    '',
  ].join('\n');
  const {feature, file} = parseFeature('x.feature', source);
  const found = readSuppressions(file.lines, feature);
  assert.ok(found.isSuppressed(error('name-length', 6)));
  assert.ok(!found.isSuppressed(error('use-and', 10)), 'a directive inside a doc string is still text');
});

test('-- ends the rule names, and what follows is a note', () => {
  const found = suppressions(
    ['# gurkencheck-disable-file name-length -- generated from the API spec', 'Feature: A'].join('\n'),
  );
  assert.ok(found.isSuppressed(error('name-length', 2)));
  assert.ok(!found.isSuppressed(error('use-and', 2)));
  assert.deepEqual(found.named, [{rule: 'name-length', line: 1}]);
});

test('a bare directive with a note still covers every rule', () => {
  const found = suppressions(['# gurkencheck-disable -- legacy file', 'Feature: A'].join('\n'));
  assert.ok(found.isSuppressed(error('use-and', 2)));
  assert.deepEqual(found.named, []);
});

test('a rule that crashed is never hidden', () => {
  const found = suppressions(['# gurkencheck-disable-file', '# gurkencheck-disable unexpected-error', 'Feature: A'].join('\n'));
  assert.ok(!found.isSuppressed(error('unexpected-error', 3)));
  assert.ok(!found.isSuppressed(error('unexpected-error', 0)));
});

test('a disable between the Feature tags and the keyword covers the whole file', () => {
  const source = ['@billing', '# gurkencheck-disable file-name', 'Feature: A', '  Scenario: B'].join('\n');
  const {feature} = parseFeature('a.feature', source);
  const found = readSuppressions(source.split('\n'), feature);
  assert.ok(found.isSuppressed(error('file-name', 0)));
});

test('three dashes or more end the rule names too, as in eslint', () => {
  const found = suppressions(['# gurkencheck-disable-file name-length --- generated', 'Feature: A'].join('\n'));
  assert.deepEqual(found.named, [{rule: 'name-length', line: 1}]);
});

test('a line or paragraph separator in a note leaves the directive as it is', () => {
  for (const separator of ['\u2028', '\u2029']) {
    const found = suppressions([`# gurkencheck-disable-file no-trailing-spaces -- a${separator}b`, 'Feature: A '].join('\n'));
    assert.deepEqual(found.misspelt, [], JSON.stringify(separator));
    assert.ok(found.isSuppressed(error('no-trailing-spaces', 2)), JSON.stringify(separator));
  }
});

test('a rule is added to a disable-next-line directive after its rules and before its reason', async () => {
  const {withRuleAdded} = await import('../src/suppressions.ts');
  assert.equal(withRuleAdded('# gurkencheck-disable-next-line use-and', 'name-length'), '# gurkencheck-disable-next-line use-and, name-length');
  assert.equal(
    withRuleAdded('  #gurkencheck-disable-next-line use-and name-length  -- because', 'indentation'),
    '  #gurkencheck-disable-next-line use-and name-length, indentation -- because',
  );
  // Not a directive for the next line, or one covering every rule already.
  assert.equal(withRuleAdded('# gurkencheck-disable use-and', 'name-length'), undefined);
  assert.equal(withRuleAdded('# gurkencheck-disable-next-line', 'name-length'), undefined);
  assert.equal(withRuleAdded('# gurkencheck-disable-next-line -- all of them', 'name-length'), undefined);
  assert.equal(withRuleAdded('  Scenario: A', 'name-length'), undefined);
});

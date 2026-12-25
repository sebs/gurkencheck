import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  detectLanguage,
  getDialect,
  isKnownLanguage,
  suggestLanguage,
  unknownLanguageMessage,
} from '../../src/gherkin/dialects.ts';
import {getNeutralKeyword, getNodeType} from '../../src/gherkin/keywords.ts';
import {parseFeature, toLines} from '../../src/gherkin/parse.ts';

test('parses a well formed feature', () => {
  const {feature, errors} = parseFeature(
    'x.feature',
    'Feature: A\n\n  Scenario: B\n    Given something\n',
  );
  assert.deepEqual(errors, []);
  assert.equal(feature?.name, 'A');
  assert.equal(feature?.children.length, 1);
});

test('an empty file yields no feature and no errors', () => {
  const {feature, errors} = parseFeature('x.feature', '');
  assert.equal(feature, undefined);
  assert.deepEqual(errors, []);
});

test('splits on all three line endings', () => {
  assert.deepEqual(toLines('a\r\nb\rc\nd'), ['a', 'b', 'c', 'd']);
});

test('detects the language header', () => {
  assert.equal(detectLanguage(['# language: de', 'Funktionalität: A']), 'de');
  assert.equal(detectLanguage(['#language:de']), 'de');
  assert.equal(detectLanguage(['Feature: A', '# language: de']), 'en');
  assert.equal(detectLanguage(['# language: klingon']), 'en');
});

test('knows which languages exist', () => {
  assert.ok(isKnownLanguage('de'));
  assert.ok(!isKnownLanguage('klingon'));
});

test('an unknown language falls back to English', () => {
  assert.equal(getDialect('klingon').feature[0], 'Feature');
});

test('maps localised keywords back to neutral ones', () => {
  assert.equal(getNeutralKeyword({keyword: 'Funktionalität'}, 'de'), 'feature');
  assert.equal(getNeutralKeyword({keyword: 'Szenariogrundriss'}, 'de'), 'scenariooutline');
  assert.equal(getNeutralKeyword({keyword: 'Angenommen '}, 'de'), 'given');
  assert.equal(getNeutralKeyword({keyword: 'Nonsense'}, 'de'), '');
});

test('names node types for messages', () => {
  assert.equal(getNodeType({keyword: 'Scenario Outline'}, 'en'), 'Scenario Outline');
  assert.equal(getNodeType({keyword: 'Given '}, 'en'), 'Step');
  assert.equal(getNodeType({keyword: 'Nonsense'}, 'en'), '');
});

test('recognises a localised keyword when classifying a parse failure', () => {
  const source = [
    '# language: de',
    'Funktionalität: A',
    '',
    '  Szenario: S',
    '    Angenommen etwas',
    '',
    'Funktionalität: B',
    '',
  ].join('\n');
  const {errors} = parseFeature('x.feature', source);
  assert.deepEqual(errors, [
    {
      line: 7,
      column: 1,
      message: 'Multiple "Feature" definitions in the same file are disallowed',
      rule: 'one-feature-per-file',
    },
  ]);
});

test('localises the multiline step message', () => {
  const source = [
    '# language: de',
    'Funktionalität: A',
    '  Szenario: B',
    '    Angenommen etwas',
    '    das ist mehrzeilig',
    '',
  ].join('\n');
  const {errors} = parseFeature('x.feature', source);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.rule, 'no-multiline-steps');
  assert.match(errors[0]!.message, /"Angenommen", "Wenn", "Dann", "Und" or "Aber"/u);
});

test('falls back to the parser message for anything unrecognised', () => {
  const {errors} = parseFeature('x.feature', '# language: klingon-nope\nFeature: A\n');
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.rule, 'unexpected-error');
  assert.match(errors[0]!.message, /Language not supported: klingon-nope/u);
});

// https://github.com/gherkin-lint/gherkin-lint/issues/158
test('tells a misplaced Background apart from a second one', () => {
  const misplaced = parseFeature(
    'x.feature',
    ['Feature: F', '', 'Scenario: S', '  Then step', '', 'Background:', '  Given a', ''].join('\n'),
  );
  assert.deepEqual(misplaced.errors, [
    {
      line: 6,
      column: 1,
      message: 'A "Background" must come before the Scenarios it applies to',
      rule: 'background-before-scenarios',
    },
  ]);

  const duplicate = parseFeature(
    'x.feature',
    [
      'Feature: F',
      '',
      'Background:',
      '  Given a',
      '',
      'Background:',
      '  Given b',
      '',
      'Scenario: S',
      '  Then step',
      '',
    ].join('\n'),
  );
  assert.equal(duplicate.errors[0]?.rule, 'up-to-one-background-per-file');
});

test('a Feature Background does not make a misplaced Rule Background a second one', () => {
  const source = [
    'Feature: F',
    '  Background:',
    '    Given a',
    '',
    '  Rule: R',
    '    Scenario: S',
    '      Then step',
    '',
    '    Background:',
    '      Given b',
    '',
  ].join('\n');
  assert.equal(parseFeature('x.feature', source).errors[0]?.rule, 'background-before-scenarios');
});

test('a second Background inside one Rule is still a second one', () => {
  const source = [
    'Feature: F',
    '  Rule: R',
    '    Background:',
    '      Given a',
    '    Background:',
    '      Given b',
    '    Scenario: S',
    '      Then step',
    '',
  ].join('\n');
  assert.equal(parseFeature('x.feature', source).errors[0]?.rule, 'up-to-one-background-per-file');
});

test('recognises a misplaced Background in another language', () => {
  const source = [
    '# language: de',
    'Funktionalität: F',
    '',
    '  Szenario: S',
    '    Dann etwas',
    '',
    'Grundlage:',
    '  Angenommen etwas',
    '',
  ].join('\n');
  assert.equal(parseFeature('x.feature', source).errors[0]?.rule, 'background-before-scenarios');
});

// https://github.com/gherkin-lint/gherkin-lint/issues/265
test('a file with no header can be read in a chosen language', () => {
  const french = [
    "Fonctionnalité: Se déconnecter de l'application",
    '',
    '  Scénario: Se déconnecter',
    '    Quand Ulrick se déconnecte',
    '',
  ].join('\n');

  const asEnglish = parseFeature('x.feature', french);
  assert.ok(asEnglish.errors.length > 0, 'English cannot read it');

  const asFrench = parseFeature('x.feature', french, 'fr');
  assert.deepEqual(asFrench.errors, []);
  assert.equal(asFrench.feature?.language, 'fr');
});

test('a header in the file wins over the chosen language', () => {
  const german = ['# language: de', 'Funktionalität: A', '', '  Szenario: S', '    Dann etwas', ''].join('\n');
  const parsed = parseFeature('x.feature', german, 'fr');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.feature?.language, 'de');
});

test('an unknown default language falls back to English', () => {
  assert.equal(detectLanguage(['Feature: A'], 'klingon'), 'en');
  assert.equal(detectLanguage(['Feature: A'], 'fr'), 'fr');
});

test('a byte order mark is not part of the first line', () => {
  const parsed = parseFeature('x.feature', '﻿Feature: A\n\n  Scenario: S\n    Given x\n');
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.file.lines[0], 'Feature: A');
  assert.equal(parsed.feature?.location.column, 1);
});

test('a byte order mark does not hide a language header', () => {
  const parsed = parseFeature('x.feature', '﻿# language: fr\nFonctionnalité: A\n');
  assert.equal(parsed.feature?.language, 'fr');
});

test('a name every object carries is not a language', () => {
  for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
    assert.equal(isKnownLanguage(name), false, name);
    assert.equal(getDialect(name).name, 'English', name);
  }
});

test('a header or a default language naming one is refused, not taken for a dialect', () => {
  const header = parseFeature('a.feature', '# language: constructor\nFeature: A\n');
  assert.deepEqual(header.errors, [
    {message: 'Language not supported: constructor', rule: 'unexpected-error', line: 1, column: 1},
  ]);
  const fallback = parseFeature('a.feature', 'Feature: A\n', 'toString');
  assert.deepEqual(fallback.errors, [
    {message: 'Language not supported: toString', rule: 'unexpected-error', line: 0},
  ]);
});

test('a language code in the wrong case, or with a region, is offered the one meant', () => {
  assert.equal(suggestLanguage('DE'), 'de');
  assert.equal(suggestLanguage('zh-cn'), 'zh-CN');
  assert.equal(suggestLanguage('en-US'), 'en');
  assert.equal(suggestLanguage('de_DE'), 'de');
  assert.equal(suggestLanguage('klingon'), 'tlh');
  assert.equal(suggestLanguage('elvish'), undefined);
  assert.equal(unknownLanguageMessage('DE'), 'Unknown language "DE". Did you mean "de"?');
});

test('a language given by name, or by a code Gherkin knows by another, is offered the code', () => {
  assert.equal(suggestLanguage('english'), 'en');
  assert.equal(suggestLanguage('French'), 'fr');
  assert.equal(suggestLanguage('Deutsch'), 'de');
  assert.equal(suggestLanguage('nb'), 'no');
  assert.equal(suggestLanguage('constructor'), undefined);
});

test('any language Gherkin does not know is refused in one plain message', () => {
  assert.deepEqual(parseFeature('a.feature', 'Feature: A\n', 'xx').errors, [
    {message: 'Language not supported: xx', rule: 'unexpected-error', line: 0},
  ]);
  assert.deepEqual(parseFeature('a.feature', '# language: xx\nFeature: A\n').errors, [
    {message: 'Language not supported: xx', rule: 'unexpected-error', line: 1, column: 1},
  ]);
});

test('a file that ends too early is reported on its last line, with no column', () => {
  // The parser says (6:0) and (3:0): the line after the last, column 0.
  const unclosed = parseFeature('x.feature', 'Feature: f\n  Scenario: s\n    Given d\n      """\n      never closed');
  assert.deepEqual(
    unclosed.errors.map(({rule, line, column}) => ({rule, line, column})),
    [{rule: 'unexpected-error', line: 5, column: undefined}],
  );
  assert.ok(!('column' in unclosed.errors[0]!));

  const dangling = parseFeature('x.feature', 'Feature: f\n  @tag\n\n\n');
  assert.deepEqual(
    dangling.errors.map(({line, column}) => ({line, column})),
    [{line: 2, column: undefined}],
  );
});

test('a parse error in the middle of a file keeps its line and column', () => {
  const {errors} = parseFeature('x.feature', 'Feature: f\n  Scenario: s\n    Given d\n  nonsense here\n');
  assert.deepEqual(
    errors.map(({line, column}) => ({line, column})),
    [{line: 4, column: 3}],
  );
});

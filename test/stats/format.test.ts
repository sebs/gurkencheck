/**
 * The three reports, checked for the things a reader would notice missing.
 */
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {parseFeature} from '../../src/gherkin/parse.ts';
import {collectStatistics} from '../../src/stats/collect.ts';
import {getStatsFormatter, toJson, toMarkdown, toText} from '../../src/stats/format/index.ts';
import type {Statistics} from '../../src/stats/types.ts';

const FIXTURES = 'test/stats/fixtures';
const NAMES = ['Shop.feature', 'Rules.feature', 'Einkauf.feature', 'Broken.feature'];

const statistics = collectStatistics(
  NAMES.map((name) => {
    const relativePath = `${FIXTURES}/${name}`;
    return parseFeature(relativePath, readFileSync(relativePath, 'utf8'));
  }),
);

const nothing: Statistics = collectStatistics([]);
const options = {top: 10};

test('the text report opens with the size of the suite', () => {
  assert.match(toText(statistics, options), /^3 of 4 files, 3 features, 6 test cases$/mu);
});

test('the text report says a file could not be read rather than dropping it', () => {
  const text = toText(statistics, options);
  assert.match(text, /Could not be read \(1 file, not counted above\)/u);
  assert.match(text, /Broken\.feature:6/u);
});

test('the text report shows reuse, the longest scenarios and the near duplicates', () => {
  const text = toText(statistics, options);
  assert.match(text, /Distinct\s+13/u);
  assert.match(text, /Longest/u);
  assert.match(text, /Buying another thing/u);
  assert.match(text, /Nearly the same \(1 group\)/u);
});

test('the text report only mentions dialects when more than one is in use', () => {
  assert.match(toText(statistics, options), /Languages/u);
  const english = collectStatistics([
    parseFeature('One.feature', 'Feature: A\n\n  Scenario: B\n    Given something\n'),
  ]);
  assert.doesNotMatch(toText(english, options), /Languages/u);
});

test('a list cut short says how much was left out', () => {
  const text = toText(statistics, {top: 2});
  assert.match(text, /… and 3 more scenarios/u);
  assert.doesNotMatch(toText(statistics, {top: 500}), /… and/u);
});

test('a report of nothing says so, in every format', () => {
  assert.equal(toText(nothing, options), 'No feature files found.');
  assert.match(toMarkdown(nothing, options), /No feature files found\./u);
  assert.equal(JSON.parse(toJson(nothing)).files.total, 0);
});

test('the Markdown report is tables under headings', () => {
  const markdown = toMarkdown(statistics, options);
  assert.match(markdown, /^# Feature file statistics$/mu);
  assert.match(markdown, /^## Inventory$/mu);
  assert.match(markdown, /^\| Features \| 3 \|$/mu);
  assert.match(markdown, /^### Nearly the same step, written more than one way$/mu);
});

test('a pipe in a step does not start a column of its own', () => {
  const piped = collectStatistics([
    parseFeature('Pipe.feature', 'Feature: A\n\n  Scenario: B\n    Given a | b\n'),
  ]);
  assert.match(toMarkdown(piped, options), /`a \\\| b`/u);
});

test('a backtick in a step does not end its code span', () => {
  const ticked = collectStatistics([
    parseFeature('Tick.feature', 'Feature: A\n\n  Scenario: B\n    Given I run `ls` twice\n    Given I run `ls` twice\n'),
  ]);
  assert.match(toMarkdown(ticked, options), /^\| ``i run `ls` twice`` \| 2 \|/mu);
});

test('a pipe is only escaped inside a table', () => {
  const tagged = collectStatistics([
    parseFeature('Tag.feature', '@t|x\nFeature: A\n\n  Scenario: B\n    Given something\n'),
  ]);
  const onceSection = /### Tags written exactly once\n\n(.*)/u.exec(toMarkdown(tagged, options))?.[1];
  assert.equal(onceSection, '`@t|x`');
});

test('scenario names are escaped as Markdown text', () => {
  const named = collectStatistics([
    parseFeature('Name.feature', 'Feature: A\n\n  Scenario: *bold* and _under_ <tag>\n    Given something\n'),
  ]);
  assert.match(toMarkdown(named, options), /\\\*bold\\\* and \\_under\\_ \\<tag\\>/u);
});

test('the JSON report is the whole dataset, not the shortened lists', () => {
  const report = JSON.parse(toJson(statistics));
  assert.equal(report.steps.vocabulary.length, report.steps.unique);
  assert.equal(report.files.unreadable.length, 1);
  // Indented, so that two runs can be diffed line by line.
  assert.match(toJson(statistics), /^\{\n {2}"files": \{$/mu);
});

test('a format name that is not a format has no formatter', () => {
  assert.equal(getStatsFormatter('json'), toJson);
  assert.equal(getStatsFormatter('markdown'), toMarkdown);
  assert.equal(getStatsFormatter(undefined), toText);
  assert.equal(getStatsFormatter('yaml'), undefined);
});

test('a name every object inherits is not a format', () => {
  // Reading the record straight would hand back Object.prototype.constructor
  // and run it as a formatter.
  for (const inherited of ['constructor', 'toString', 'hasOwnProperty', '__proto__']) {
    assert.equal(getStatsFormatter(inherited), undefined, `${inherited} resolved to a formatter`);
  }
});

test('one entry left out is reported as one, not as one of many', () => {
  const text = toText(statistics, {top: 4});
  assert.match(text, /… and 1 more scenario$/mu);
  assert.doesNotMatch(text, /1 more (scenarios|steps|tags|groups|files)/u);

  const markdown = toMarkdown(statistics, {top: 4});
  assert.doesNotMatch(markdown, /1 more (scenarios|steps|tags|groups|files)/u);
});

test('the Markdown tag tables do not list the same tag twice', () => {
  const markdown = toMarkdown(statistics, options);
  const mostUsed = /### Most used tags\n\n([\s\S]*?)\n\n/u.exec(markdown)?.[1] ?? '';
  for (const once of statistics.tags.usedOnce) {
    // The whole cell, not a substring: @smok is the start of @smoke.
    assert.ok(!mostUsed.includes(`\`${once}\``), `${once} is in both tag tables`);
  }
});

test('the text report lines up locations after steps in wide characters', async () => {
  const {displayWidth} = await import('../../src/util/width.ts');
  const report = toText(
    collectStatistics([
      parseFeature('j.feature', '# language: ja\n機能: A\n  シナリオ: B\n    前提 ログインしている\n    前提 x is a short step\n'),
    ]),
    options,
  );
  const lines = report.split('\n').filter((line) => /(ログイン|short step).*j\.feature:/u.test(line));
  assert.ok(lines.length >= 2, report);
  const columns = new Set(lines.map((line) => displayWidth(line.slice(0, line.indexOf('j.feature:')))));
  assert.equal(columns.size, 1, lines.join('\n'));
});

test('the formatters refuse a top that is not a whole number of at least 1', () => {
  for (const top of [0, -1, 1.5, Number.NaN]) {
    assert.throws(() => toText(statistics, {top}), /top has to be a whole number of at least 1/u, String(top));
    assert.throws(() => toMarkdown(statistics, {top}), /top has to be a whole number of at least 1/u, String(top));
  }
});

test('the text report writes out control characters in a tag written once', () => {
  const report = toText(
    collectStatistics([parseFeature('t.feature', 'Feature: A\n  @once\u001b[2JPWNED\n  Scenario: B\n    Given a\n')]),
    options,
  );
  assert.doesNotMatch(report, /\u001b/u);
  assert.match(report, /@once\\u001b\[2JPWNED/u);
});

test('the text report writes out control characters from the feature files', () => {
  const report = toText(
    collectStatistics([
      parseFeature('c.feature', 'Feature: A\n  Scenario: Clear \u001b[2J screen\n    Given a\ttabbed step\n'),
    ]),
    options,
  );
  assert.doesNotMatch(report, /[\u0000-\u0008\u000B-\u001F]/u);
  assert.match(report, /Clear \\u001b\[2J screen/u);
});

test('the Markdown report writes out control characters from the feature files too', () => {
  const report = toMarkdown(
    collectStatistics([
      parseFeature(
        'c.feature',
        'Feature: A\n  @once\u001b[2J\n  Scenario: Reset \u001bc here \u0007\n    Given a\ttabbed \u001b]0;title\u0007 step\n',
      ),
    ]),
    options,
  );
  assert.doesNotMatch(report, /[\u0000-\u0009\u000B-\u001F\u007F]/u);
  // In a table cell, where Markdown takes a backslash for its own, and in a code span, where it does not.
  assert.match(report, /Reset \\\\u001bc here \\\\u0007/u);
  assert.match(report, /`a tabbed \\u001b\]0;title\\u0007 step`/u);
  assert.match(report, /`@once\\u001b\[2J`/u);
});

test('--top cuts the members of a group of nearly the same steps too', () => {
  const letters = 'abcdefghijkl'.split('');
  const source = `Feature: A\n  Scenario: B\n${letters.map((letter) => `    Given I open the page ${letter}\n`).join('')}`;
  const grouped = collectStatistics([parseFeature('top.feature', source)]);
  assert.equal(grouped.steps.similar[0]?.members.length, 12);
  const text = toText(grouped, {top: 2});
  const nearly = text.slice(text.indexOf('Nearly the same'));
  assert.equal(nearly.match(/i open the page/gu)?.length, 2, text);
  assert.match(nearly, /… and 10 more steps/u);
  const markdown = toMarkdown(grouped, {top: 2});
  const table = markdown.slice(markdown.indexOf('### Nearly the same'));
  assert.equal(table.slice(0, table.indexOf('\n#')).match(/i open the page/gu)?.length, 2, markdown);
  assert.match(table, /_… and 10 more steps_/u);
});

test('markdown escapes an ampersand in a name, so an entity in it is shown as written', () => {
  const markdown = toMarkdown(
    collectStatistics([
      parseFeature('e.feature', 'Feature: A\n  Scenario: Tom &copy; Jerry &#x41;\n    Given a\n    Given b\n    Given c\n'),
    ]),
    options,
  );
  assert.match(markdown, /Tom \\&copy; Jerry \\&\\#x41;/u);
});

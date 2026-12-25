import assert from 'node:assert/strict';
import {test} from 'node:test';
import {RULE_DOCS} from '../site/content.ts';
import {featureBlock} from '../site/feature.ts';

/** What a reader would copy out of a block: the markup taken away again. */
function textOf(html: string): string {
  return html
    .replace(/<[^>]*>/g, '')
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

test('marking a feature file up never changes what it says', () => {
  // Every example on the site, the broken ones included: those are the ones
  // a parser would refuse, and the ones most likely to be mangled.
  for (const rule of RULE_DOCS) {
    for (const source of [rule.good, rule.bad]) {
      assert.equal(textOf(featureBlock(source)), source, `${rule.name} reads differently once marked up`);
    }
  }
});

test('a keyword is marked, with its colon where it takes one', () => {
  const html = featureBlock('Feature: Logging in\n\n  Scenario Outline: As <role>\n    Given I am "Ada"');

  assert.ok(html.includes('<span class="kw">Feature:</span> Logging in'));
  // The longer keyword wins: this is not a Scenario called "Outline".
  assert.ok(html.includes('<span class="kw">Scenario Outline:</span> As <span class="var">&lt;role&gt;</span>'));
  assert.ok(html.includes('    <span class="kw">Given</span> I am <span class="str">&quot;Ada&quot;</span>'));
});

test('a file is read in the language its header names', () => {
  const html = featureBlock('# language: fr\nFonctionnalité: Se déconnecter\n\n  Scénario: Se déconnecter\n    Quand Ulrick se déconnecte');

  assert.ok(html.includes('<span class="cm"># language: fr</span>'));
  assert.ok(html.includes('<span class="kw">Fonctionnalité:</span>'));
  assert.ok(html.includes('<span class="kw">Quand</span> Ulrick'));
});

test('a word that only starts like a keyword is not one', () => {
  assert.ok(!featureBlock('    Givens are not steps').includes('class="kw"'));
});

test('tags, comments and table rows are told apart', () => {
  const html = featureBlock('@smoke # @slow\n# a comment\n      | role  |');

  assert.ok(html.includes('<span class="tag">@smoke</span><span class="cm"> # @slow</span>'));
  assert.ok(html.includes('<span class="cm"># a comment</span>'));
  assert.ok(html.includes('<span class="pipe">|</span> role  <span class="pipe">|</span>'));
});

test('what is inside a doc string is text, whatever it looks like', () => {
  const html = featureBlock('    Given a file\n      """\n      Feature: not a feature\n      """\n    Then it is read');

  assert.ok(!html.includes('<span class="kw">Feature:</span>'));
  assert.ok(html.includes('<span class="str">      Feature: not a feature</span>'));
  // And the doc string ends where it ends.
  assert.ok(html.includes('<span class="kw">Then</span> it is read'));
});

test('spaces at the end of a line are there to be seen', () => {
  assert.ok(featureBlock('  Scenario: Logging in   ').includes(' Logging in<span class="ws">   </span>'));
  assert.ok(!featureBlock('  Scenario: Logging in').includes('class="ws"'));
});

test('the line a finding is on is flagged, and no other', () => {
  const html = featureBlock('Feature: Logging in\n\n  Scenario:', 3);

  assert.equal(html.match(/class="line flagged"/g)?.length, 1);
  assert.ok(html.includes('<span class="line flagged">  <span class="kw">Scenario:</span></span>'));
  // A finding about the whole file is on line 0, which is no line of it.
  assert.ok(!featureBlock('Feature: Logging in', 0).includes('flagged'));
});

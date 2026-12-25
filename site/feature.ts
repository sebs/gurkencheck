/**
 * A feature file set as a feature file: numbered lines, with the keywords,
 * tags, strings and comments marked up.
 *
 * It is done here, when the site is built, so that a page needs no script to
 * do it in the browser.
 *
 * This is not a parser. It reads one line at a time and goes by how the line
 * starts, which is all Gherkin itself goes by, because half of what it is
 * given is broken on purpose: the failing examples are the ones a parser
 * would refuse. Whatever it does not recognise is left as plain text.
 */
import {detectLanguage, getDialect} from '../src/gherkin/dialects.ts';
import type {Dialect} from '../src/gherkin/dialects.ts';
import {escapeHtml} from './html.ts';

function span(kind: string, text: string): string {
  return text === '' ? '' : `<span class="${kind}">${escapeHtml(text)}</span>`;
}

/** The words a line can open with, in the language the file is written in. */
interface Keywords {
  /** `Feature`, `Scenario` and the like, which are followed by a colon. */
  titles: string[];
  /** `Given`, `When` and the like, which are followed by the step. */
  steps: string[];
}

function keywordsOf(dialect: Dialect): Keywords {
  // Longest first, so that `Scenario Outline` is not read as `Scenario`.
  const longestFirst = (a: string, b: string): number => b.length - a.length;
  return {
    titles: [
      ...dialect.feature,
      ...dialect.rule,
      ...dialect.background,
      ...dialect.scenario,
      ...dialect.scenarioOutline,
      ...dialect.examples,
    ].sort(longestFirst),
    steps: [...dialect.given, ...dialect.when, ...dialect.then, ...dialect.and, ...dialect.but].sort(
      longestFirst,
    ),
  };
}

/** A double quoted string, or an `<outline placeholder>`. */
const ARGUMENT = /("[^"]*")|(<[^<>\s][^<>]*>)/g;

/** The text after a keyword: a name, or a step. */
function sentence(text: string): string {
  let html = '';
  let from = 0;
  for (const match of text.matchAll(ARGUMENT)) {
    html += escapeHtml(text.slice(from, match.index));
    html += span(match[1] === undefined ? 'var' : 'str', match[0]);
    from = match.index + match[0].length;
  }
  return html + escapeHtml(text.slice(from));
}

/** A line of tags. From a `#` that follows a space, the rest is a comment. */
function tagLine(text: string): string {
  const comment = /\s#.*$/.exec(text);
  const tags = comment === null ? text : text.slice(0, comment.index);
  const marked = tags
    .split(/(@\S+)/)
    .map((piece) => (piece.startsWith('@') ? span('tag', piece) : escapeHtml(piece)))
    .join('');
  return marked + span('cm', comment === null ? '' : comment[0]);
}

/** A row of a data table or an Examples table. */
function tableRow(text: string): string {
  return text
    .split(/(\|)/)
    .map((piece) => (piece === '|' ? span('pipe', piece) : escapeHtml(piece)))
    .join('');
}

/** What has to be remembered from one line to the next. */
interface State {
  /** The delimiter of the doc string the line is inside, if it is in one. */
  docString?: string;
}

function renderLine(line: string, keywords: Keywords, state: State): string {
  const text = line.trimEnd();
  // Spaces at the end of a line are what one rule is about, and cannot be
  // seen unless something is drawn where they are.
  const trailing = span('ws', line.slice(text.length));
  const indent = /^\s*/.exec(text)?.[0] ?? '';
  const rest = text.slice(indent.length);

  if (state.docString !== undefined) {
    if (rest.startsWith(state.docString)) delete state.docString;
    return span('str', text) + trailing;
  }

  const delimiter = /^("""|```)/.exec(rest)?.[1];
  if (delimiter !== undefined) {
    state.docString = delimiter;
    return span('str', text) + trailing;
  }

  if (rest.startsWith('#')) return span('cm', text) + trailing;
  if (rest.startsWith('@')) return indent + tagLine(rest) + trailing;
  if (rest.startsWith('|')) return indent + tableRow(rest) + trailing;

  for (const keyword of keywords.titles) {
    if (rest.startsWith(`${keyword}:`)) {
      return indent + span('kw', `${keyword}:`) + sentence(rest.slice(keyword.length + 1)) + trailing;
    }
  }

  for (const keyword of keywords.steps) {
    if (rest.startsWith(keyword)) {
      // Most step keywords end in a space, which belongs to the step.
      const word = keyword.trimEnd();
      return indent + span('kw', word) + sentence(rest.slice(word.length)) + trailing;
    }
  }

  return escapeHtml(text) + trailing;
}

/**
 * A feature file as a block of numbered lines.
 *
 * `flagged` is the line a finding is reported on, counted from 1 as the
 * linter counts it. The numbers themselves are drawn by the stylesheet, so
 * selecting the example and copying it gives the file and nothing else.
 */
export function featureBlock(source: string, flagged?: number): string {
  const lines = source.split('\n');
  const keywords = keywordsOf(getDialect(detectLanguage(lines)));
  const state: State = {};

  const rendered = lines.map((line, index) => {
    const mark = index + 1 === flagged ? ' flagged' : '';
    return `<span class="line${mark}">${renderLine(line, keywords, state)}</span>`;
  });

  return `<pre class="feature"><code>${rendered.join('\n')}</code></pre>`;
}

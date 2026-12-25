/**
 * Parsing feature files, and turning the parser's complaints into lint errors.
 *
 * A handful of Gherkin constructs are rejected by the parser itself rather
 * than by a rule: a second Feature, a second Background, a tag on a
 * Background, and a step continued onto the next line. Those show up here as
 * parse failures, and this module maps them onto the rule names users see.
 * Because the parser refuses to build a document for such a file, these
 * checks cannot be switched off.
 */
import {AstBuilder, GherkinClassicTokenMatcher, Parser} from '@cucumber/gherkin';
import {IdGenerator} from '@cucumber/messages';
import type {Feature} from '@cucumber/messages';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import {mapWithWindow} from '../util/stream.ts';
import type {Sequence} from '../util/stream.ts';
import type {FeatureFile, RuleError} from '../types.ts';
import type {Dialect} from './dialects.ts';
import {DEFAULT_LANGUAGE, detectLanguage, getDialect, isKnownLanguage, languageHeader} from './dialects.ts';
import {reasonOf} from '../util/thrown.ts';

/**
 * Rules the parser enforces on every file. They cannot be turned off, but
 * they may be named in a configuration file, because they are documented
 * alongside the rules that can.
 */
export const ALWAYS_ON_RULES = [
  'no-tags-on-backgrounds',
  'one-feature-per-file',
  'up-to-one-background-per-file',
  'background-before-scenarios',
  'no-multiline-steps',
] as const;

/** The rule names parse errors are reported under. */
export const PARSER_RULES = [...ALWAYS_ON_RULES, 'unexpected-error'] as const;

/** The outcome of reading and parsing one feature file. */
export interface ParseResult {
  file: FeatureFile;
  /** The parsed feature, or `undefined` when parsing failed or the file is empty. */
  feature: Feature | undefined;
  /** Fatal parse errors. When this is non-empty, no rules are run on the file. */
  errors: RuleError[];
}

/** One complaint from the Gherkin parser, in structured form. */
interface ParserComplaint {
  line: number;
  column: number;
  /** Token kinds the parser would have accepted, e.g. `#StepLine`. */
  expected: string[];
  /** The offending text, or `undefined` when the file ended too early. */
  got: string | undefined;
  /** The parser's own message, used when nothing more specific applies. */
  raw: string;
}

const UNEXPECTED_TOKEN = /^\((\d+):(\d+)\): expected: (.*), got '([\s\S]*)'$/;
const UNEXPECTED_EOF = /^\((\d+):(\d+)\): unexpected end of file, expected: (.*)$/;

/** How many times a tag-on-background may be stripped before giving up. */
const MAX_TAG_RECOVERIES = 20;

function newParser(defaultLanguage: string): Parser<unknown> {
  return new Parser(
    new AstBuilder(IdGenerator.uuid()),
    new GherkinClassicTokenMatcher(defaultLanguage),
  );
}

function toComplaint(error: unknown): ParserComplaint {
  const raw = reasonOf(error);
  const location = (error as {location?: {line?: number; column?: number}}).location;

  const unexpectedToken = UNEXPECTED_TOKEN.exec(raw);
  if (unexpectedToken) {
    return {
      line: Number(unexpectedToken[1]),
      column: Number(unexpectedToken[2]),
      expected: unexpectedToken[3]!.split(', '),
      got: unexpectedToken[4]!,
      raw,
    };
  }

  const unexpectedEof = UNEXPECTED_EOF.exec(raw);
  if (unexpectedEof) {
    return {
      line: Number(unexpectedEof[1]),
      column: Number(unexpectedEof[2]),
      expected: unexpectedEof[3]!.split(', '),
      got: undefined,
      raw,
    };
  }

  return {
    line: location?.line ?? 0,
    column: location?.column ?? 0,
    expected: [],
    got: undefined,
    raw,
  };
}

function parseSource(
  source: string,
  defaultLanguage: string,
): {feature: Feature | undefined; complaints: ParserComplaint[]} {
  try {
    const document = newParser(defaultLanguage).parse(source);
    return {feature: document.feature ?? undefined, complaints: []};
  } catch (thrown) {
    const nested = (thrown as {errors?: unknown[]}).errors;
    const errors = Array.isArray(nested) && nested.length > 0 ? nested : [thrown];
    return {feature: undefined, complaints: errors.map(toComplaint)};
  }
}

/** True when the offending text opens a node of one of the given keywords. */
function startsWithKeyword(text: string, keywords: readonly string[]): boolean {
  return keywords.some((keyword) => text.startsWith(`${keyword.trim()}:`));
}

/**
 * True when a Background is already open above `line`, in the same Feature
 * or Rule.
 *
 * The parser rejects a second Background and a Background written below a
 * Scenario in exactly the same way, but they are different mistakes with
 * different fixes, so the lines above are checked to tell them apart. A Rule
 * may have a Background of its own beside the Feature's, so the search stops
 * at the Rule the line belongs to.
 */
function hasEarlierBackground(
  lines: readonly string[],
  line: number,
  dialect: Dialect,
): boolean {
  for (let index = line - 2; index >= 0; index--) {
    const text = lines[index]!.trim();
    if (startsWithKeyword(text, dialect.background)) {
      return true;
    }
    if (startsWithKeyword(text, dialect.rule)) {
      return false;
    }
  }
  return false;
}

/** The step keywords of a dialect, without the `*` wildcard, for messages. */
function stepKeywordsFor(dialect: Dialect): string[] {
  return [dialect.given, dialect.when, dialect.then, dialect.and, dialect.but]
    .map((keywords) => keywords.map((keyword) => keyword.trim()).find((keyword) => keyword !== '*'))
    .filter((keyword): keyword is string => keyword !== undefined);
}

/**
 * A tag written directly above a Background. The parser reports this as
 * "expected a tag line or a rule line" - it is still waiting for something a
 * tag can attach to, and a Background is not one of those things.
 */
function isTagOnBackground(complaint: ParserComplaint, dialect: Dialect): boolean {
  return (
    complaint.got !== undefined &&
    complaint.expected.includes('#TagLine') &&
    !complaint.expected.includes('#ScenarioLine') &&
    !complaint.expected.includes('#StepLine') &&
    startsWithKeyword(complaint.got, dialect.background)
  );
}

/**
 * Blanks the tag lines sitting above `line`, so the file can be parsed again
 * to find the problems hiding behind the tag. Lines are blanked rather than
 * removed so that every other line number stays correct.
 *
 * Returns `undefined` when there was no tag line to blank.
 */
function withoutTagsAbove(lines: readonly string[], line: number): string[] | undefined {
  const result = [...lines];
  let index = line - 2;
  let blanked = false;

  while (index >= 0) {
    const trimmed = result[index]!.trim();
    if (trimmed.startsWith('@')) {
      result[index] = '';
      blanked = true;
    } else if (trimmed !== '' && !trimmed.startsWith('#')) {
      break;
    }
    index--;
  }

  return blanked ? result : undefined;
}

/**
 * Where a complaint is, as a finding says it: a line that is in the file,
 * and a column counted from 1 or none at all.
 *
 * The parser places the end of the file at column 0 of the line after the
 * last one - `(6:0)` for an unclosed doc string in a file of five lines. A
 * finding there named a line nobody can open and a column that SARIF, which
 * counts from 1, has no place for. It goes on the last line with something
 * on it instead, with no column, as a finding about a whole line does.
 */
function placeOf(complaint: ParserComplaint, lines: readonly string[]): Pick<RuleError, 'line' | 'column'> {
  if (complaint.column >= 1) {
    return {line: complaint.line, column: complaint.column};
  }
  let line = Math.min(complaint.line, lines.length);
  while (line > 1 && (lines[line - 1] ?? '').trim() === '') {
    line--;
  }
  return {line: Math.max(line, 0)};
}

function classify(
  complaint: ParserComplaint,
  dialect: Dialect,
  lines: readonly string[],
): RuleError {
  const place = placeOf(complaint, lines);
  if (complaint.got !== undefined) {
    if (startsWithKeyword(complaint.got, dialect.background)) {
      return hasEarlierBackground(lines, complaint.line, dialect)
        ? {
            message: 'Multiple "Background" definitions in the same file are disallowed',
            rule: 'up-to-one-background-per-file',
            ...place,
          }
        : {
            message: 'A "Background" must come before the Scenarios it applies to',
            rule: 'background-before-scenarios',
            ...place,
          };
    }
    if (startsWithKeyword(complaint.got, dialect.feature)) {
      return {
        message: 'Multiple "Feature" definitions in the same file are disallowed',
        rule: 'one-feature-per-file',
        ...place,
      };
    }
    if (complaint.expected.includes('#StepLine') && complaint.expected.includes('#DocStringSeparator')) {
      const keywords = stepKeywordsFor(dialect);
      const last = keywords.pop();
      const list = `${keywords.map((keyword) => `"${keyword}"`).join(', ')} or "${last}"`;
      return {
        message: `Steps should begin with ${list}. Multiline steps are disallowed`,
        rule: 'no-multiline-steps',
        ...place,
      };
    }
  }
  return {
    message: complaint.raw,
    rule: 'unexpected-error',
    ...place,
  };
}

/** Splits source text into lines, accepting any of the three line endings. */
export function toLines(source: string): string[] {
  return source.split(/\r\n|\r|\n/);
}

/**
 * Parses feature file source. When the parser rejects the file, the returned
 * `feature` is `undefined` and `errors` describes what went wrong.
 *
 * `defaultLanguage` is the dialect to read a file in when it carries no
 * `# language:` header of its own, for projects written entirely in one
 * language.
 */
export function parseFeature(
  relativePath: string,
  source: string,
  defaultLanguage: string = DEFAULT_LANGUAGE,
): ParseResult {
  // A byte order mark, as some Windows editors write, is not text: left in,
  // it is one more character at the start of line 1, and every column on
  // that line is one out.
  const lines = toLines(source.replace(/^\uFEFF/u, ''));
  const file: FeatureFile = {relativePath, lines};
  const dialect = getDialect(detectLanguage(lines, defaultLanguage));

  // A language Gherkin does not know - in the header, or the default a caller
  // of the library passes - is refused here rather than left to the parser.
  // Gherkin looks a language up on a plain object, so `constructor` breaks it
  // somewhere deep inside, and any other comes back with its own place in
  // front of the message - (1:1), or (-1:-1) for a default - and a column 0.
  const header = languageHeader(lines);
  const asked = header ?? {language: defaultLanguage, line: 0};
  if (!isKnownLanguage(asked.language)) {
    return {
      file,
      feature: undefined,
      errors: [
        {
          message: `Language not supported: ${asked.language}`,
          rule: 'unexpected-error',
          line: asked.line,
          ...(asked.line > 0 ? {column: 1} : {}),
        },
      ],
    };
  }

  const errors: RuleError[] = [];
  let workingLines: readonly string[] = lines;

  for (let attempt = 0; attempt <= MAX_TAG_RECOVERIES; attempt++) {
    const {feature, complaints} = parseSource(workingLines.join('\n'), defaultLanguage);

    if (complaints.length === 0) {
      return {file, feature: errors.length > 0 ? undefined : feature, errors};
    }

    const first = complaints[0]!;
    if (isTagOnBackground(first, dialect)) {
      const recovered = withoutTagsAbove(workingLines, first.line);
      if (recovered !== undefined) {
        errors.push({
          message: 'Tags on Backgrounds are disallowed',
          rule: 'no-tags-on-backgrounds',
          ...placeOf(first, workingLines),
        });
        workingLines = recovered;
        continue;
      }
    }

    const classified = complaints.map((complaint) => classify(complaint, dialect, workingLines));

    // A Background in the wrong place derails everything after it: each
    // following line is rejected in turn, and none of those complaints tells
    // the reader anything the first one did not. Report the cause on its own.
    const misplacedBackground = classified[0];
    if (misplacedBackground?.rule === 'background-before-scenarios') {
      errors.push(misplacedBackground);
      return {file, feature: undefined, errors};
    }

    errors.push(...classified);
    return {file, feature: undefined, errors};
  }

  return {file, feature: undefined, errors};
}

/** A file that could not be turned into a feature, and why. */
function unreadable(relativePath: string, lines: string[], thrown: unknown): ParseResult {
  return {
    file: {relativePath, lines},
    feature: undefined,
    errors: [
      {
        message: reasonOf(thrown),
        rule: 'unexpected-error',
        line: 0,
      },
    ],
  };
}

/**
 * Reads a feature file from disk and parses it.
 *
 * A file that cannot be read at all - missing, unreadable, deleted between
 * being found and being opened - comes back as a result carrying the reason,
 * exactly as a file the parser rejected does. Nothing here throws: one
 * unreadable file among a thousand should cost you that file's findings, not
 * every other file's as well.
 *
 * That promise is what lets `readAndParseFiles` hold started reads in a
 * window. A promise that rejected before anything awaited it would be an
 * unhandled rejection, and take the process with it.
 */
export async function readAndParseFile(
  relativePath: string,
  defaultLanguage?: string,
): Promise<ParseResult> {
  let source: string;
  try {
    source = await readFile(relativePath, 'utf8');
  } catch (thrown) {
    return unreadable(relativePath, [], thrown);
  }

  try {
    return parseFeature(relativePath, source, defaultLanguage);
  } catch (thrown) {
    // parseFeature turns the parser's complaints into findings rather than
    // throwing, so getting here means gurkencheck itself went wrong. Even
    // then, one file is one file.
    return unreadable(relativePath, toLines(source), thrown);
  }
}

/**
 * How many files are read ahead of the one being handed over.
 *
 * Enough to keep the disk busy while a file is checked, few enough that the
 * memory held is a property of this number rather than of the size of the
 * suite. Reading every file at once - which is what a `Promise.all` over the
 * whole list does - holds the entire suite's source and syntax trees at once,
 * and opens a file descriptor per file while it is at it.
 */
export const DEFAULT_READ_AHEAD = 16;

export interface ReadOptions {
  /** The dialect for files carrying no `# language:` header of their own. */
  language?: string;
  /** How many files to keep reading ahead of the one handed over. */
  readAhead?: number;
  /**
   * Text to check in place of what is on disk, keyed by absolute path: an
   * editor's unsaved buffers. A file named here is not read at all, so one
   * that has not been saved yet - or has been deleted since it was opened -
   * is checked as it stands in the editor.
   */
  contents?: ReadonlyMap<string, string>;
}

/** Parses text that did not come from disk, as readAndParseFile parses a file. */
function parseGiven(relativePath: string, source: string, defaultLanguage?: string): ParseResult {
  try {
    return parseFeature(relativePath, source, defaultLanguage);
  } catch (thrown) {
    return unreadable(relativePath, toLines(source), thrown);
  }
}

/**
 * Reads and parses feature files, handing each one over in turn.
 *
 * The files may be an array or something finding them as it goes, so a walk
 * of a directory tree can feed this without being collected first.
 *
 * Files are read ahead of being handed over, so the next one is on its way
 * while this one is being used, but only so many at a time. Results come in
 * the order the files were given whatever order they finish reading in, which
 * is what the rules looking across files need.
 */
export function readAndParseFiles(
  files: Sequence<string>,
  options: ReadOptions = {},
): AsyncGenerator<ParseResult> {
  const {contents} = options;
  return mapWithWindow(files, options.readAhead ?? DEFAULT_READ_AHEAD, (file) => {
    const given = contents?.get(path.resolve(file));
    return given === undefined
      ? readAndParseFile(file, options.language)
      : Promise.resolve(parseGiven(file, given, options.language));
  });
}

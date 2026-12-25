/**
 * Quick fixes for findings: switching the rule off where the finding is, and
 * fixing the two findings whose fix is never in doubt.
 *
 * Switching a rule off writes the same directive a person would - a comment
 * above the line, or at the top of the file - so what the editor did can be
 * read, kept or taken back like anything else in the file.
 */
import {PARSER_RULES, parseFeature, toLines} from '../gherkin/parse.ts';
import {languageHeader} from '../gherkin/dialects.ts';
import {DIRECTIVE_CHECKS, withRuleAdded} from '../suppressions.ts';
import type {RuleError} from '../types.ts';
import {markDocStrings} from '../util/lines.ts';
import {BYTE_ORDER_MARK, afterByteOrderMark} from './positions.ts';
import type {CodeAction, Diagnostic, TextEdit} from './protocol.ts';

/** A finding, with the diagnostic the editor was shown for it. */
export interface Shown {
  error: RuleError;
  diagnostic: Diagnostic;
}

/**
 * The rules no directive switches off: what the parser refuses, a rule that
 * crashed, and the checks on directives themselves. Offering to switch one
 * off would write a directive that does nothing.
 */
const UNSWITCHABLE: ReadonlySet<string> = new Set([...PARSER_RULES, ...DIRECTIVE_CHECKS]);

/**
 * The rules whose finding is about the file and carries line 1 only for
 * want of a line of its own. They say line 1 wherever a comment is put, so
 * a directive for the next line, written above it, becomes line 1 itself
 * and covers nothing: the finding stays, now on the directive.
 */
const ABOUT_THE_FILE: ReadonlySet<string> = new Set(['no-empty-file', 'no-files-without-scenarios']);

function insert(line: number, newText: string): TextEdit {
  return {range: {start: {line, character: 0}, end: {line, character: 0}}, newText};
}

/** The edit that gives the file the ending it is missing, or takes it away. */
function fixEndOfFile(lines: readonly string[], lineBreak: string): TextEdit | undefined {
  const last = lines.length - 1;
  if (lines[last] !== '') {
    const end = {line: last, character: lines[last]!.length};
    return {range: {start: end, end}, newText: lineBreak};
  }
  let content = last;
  while (content > 0 && lines[content] === '') {
    content--;
  }
  if (content === last) {
    return undefined;
  }
  return {
    range: {start: {line: content, character: lines[content]!.length}, end: {line: last, character: 0}},
    newText: '',
  };
}

/** The fix for a finding whose fix is never in doubt, if it has one. */
function fixFor(error: RuleError, lines: readonly string[], lineBreak: string): {title: string; edit: TextEdit} | undefined {
  if (error.rule === 'no-trailing-spaces' && error.line > 0) {
    const line = error.line - 1;
    const text = lines[line] ?? '';
    const content = text.trimEnd().length;
    if (content === text.length) return undefined;
    return {
      title: 'Remove the trailing spaces',
      edit: {range: {start: {line, character: content}, end: {line, character: text.length}}, newText: ''},
    };
  }
  if (error.rule === 'new-line-at-eof') {
    const edit = fixEndOfFile(lines, lineBreak);
    if (edit === undefined) return undefined;
    return {title: edit.newText === '' ? 'Remove the new line at the end of the file' : 'Add a new line at the end of the file', edit};
  }
  return undefined;
}

/**
 * The quick fixes for the findings the editor asked about, in the file as it
 * now stands.
 */
export function codeActionsFor(
  uri: string,
  given: string,
  shown: readonly Shown[],
  language?: string,
): CodeAction[] {
  // Worked out without a byte order mark the editor handed over, and moved
  // along the first line by it at the end: a directive for the first line
  // is otherwise written in front of the mark, which leaves the mark in the
  // middle of the file.
  const marked = given.startsWith(BYTE_ORDER_MARK);
  const text = marked ? given.slice(BYTE_ORDER_MARK.length) : given;
  const lines = toLines(text);
  const lineBreak = text.includes('\r\n') ? '\r\n' : '\n';
  // A comment inside a doc string is part of the doc string, so a directive
  // put there would switch nothing off and change the step's argument.
  let inDocString: boolean[];
  try {
    inDocString = markDocStrings(lines, parseFeature(uri, text, language).feature);
  } catch {
    inDocString = markDocStrings(lines);
  }
  const header = languageHeader(lines);

  // One action for each thing there is to do, however many of the findings
  // asked about it does it for. An editor asks about a selection as well as
  // about a cursor, and with a fix for each title only, three lines with
  // trailing spaces got the first of them fixed.
  interface Pending {
    title: (lines: number) => string;
    edits: Map<string, TextEdit>;
    lines: Set<number>;
    diagnostics: Diagnostic[];
    isPreferred: boolean;
  }
  const pending = new Map<string, Pending>();
  const add = (key: string, title: Pending['title'], edit: TextEdit, error: RuleError, diagnostic: Diagnostic, isPreferred = false): void => {
    const action: Pending = pending.get(key) ?? {title, edits: new Map(), lines: new Set(), diagnostics: [], isPreferred};
    pending.set(key, action);
    action.edits.set(JSON.stringify(edit), edit);
    action.lines.add(error.line);
    action.diagnostics.push(diagnostic);
  };

  for (const {error, diagnostic} of shown) {
    const fix = fixFor(error, lines, lineBreak);
    if (fix !== undefined) {
      add(`fix:${fix.title}`, () => fix.title, fix.edit, error, diagnostic, true);
    }
  }

  for (const {error, diagnostic} of shown) {
    if (UNSWITCHABLE.has(error.rule)) {
      continue;
    }
    const line = error.line - 1;
    if (error.line > 0 && line < lines.length && inDocString[line] !== true && !ABOUT_THE_FILE.has(error.rule)) {
      // A directive already above the line - written by hand, or by this
      // fix for another rule - takes the rule in. A second one put between
      // it and the line would switch the first off: it covers the line
      // directly below it, which would then be the new comment.
      const above = line > 0 && inDocString[line - 1] !== true ? withRuleAdded(lines[line - 1]!, error.rule) : undefined;
      const indentation = /^\s*/u.exec(lines[line]!)![0];
      add(
        `line:${error.rule}`,
        (count) => `Disable ${error.rule} for ${count === 1 ? 'this line' : 'these lines'}`,
        above === undefined
          ? insert(line, `${indentation}# gurkencheck-disable-next-line ${error.rule}${lineBreak}`)
          : {range: {start: {line: line - 1, character: 0}, end: {line: line - 1, character: lines[line - 1]!.length}}, newText: above},
        error,
        diagnostic,
      );
    }
  }

  for (const {error, diagnostic} of shown) {
    if (UNSWITCHABLE.has(error.rule)) {
      continue;
    }
    // Below a `# language:` header rather than above it, where the header
    // is easier to miss.
    add(
      `file:${error.rule}`,
      () => `Disable ${error.rule} for this file`,
      insert(header?.line ?? 0, `# gurkencheck-disable-file ${error.rule}${lineBreak}`),
      error,
      diagnostic,
    );
  }

  const order = (key: string): number => (key.startsWith('fix:') ? 0 : 1);
  return [...pending]
    .sort(([a], [b]) => order(a) - order(b))
    .map(([, action]) => ({
      title: action.title(action.lines.size),
      kind: 'quickfix',
      diagnostics: action.diagnostics,
      ...(action.isPreferred ? {isPreferred: true} : {}),
      edit: {
        changes: {
          [uri]: [...action.edits.values()].map((edit) => (marked ? {...edit, range: afterByteOrderMark(edit.range)} : edit)),
        },
      },
    }));
}

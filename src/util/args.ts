/**
 * Saying what is wrong with the command line in gurkencheck's own words.
 */
import fs from 'node:fs';
import {reasonOf} from './thrown.ts';

/**
 * The arguments before `--` that read as options but name a file or
 * directory that exists.
 *
 * A list of changed files passed through xargs, or an unquoted glob, hands
 * over whatever names are committed - and a file called --ignore=** would
 * be taken for the option, skipping every file, and one called
 * --rulesdir=x would load and run the code beside it. An option is not a
 * file anybody has, so one that is a file is refused rather than obeyed.
 */
export function optionsThatAreFiles(argv: readonly string[]): string[] {
  const found: string[] = [];
  for (const argument of argv) {
    if (argument === '--') break;
    if (!argument.startsWith('-') || argument === '-') continue;
    try {
      fs.lstatSync(argument);
      found.push(argument);
    } catch {
      // Not a file: an option, as it looks.
    }
  }
  return found;
}

/** What to say about an argument that is a file but reads as an option. */
export function optionThatIsFileMessage(argument: string, command: string): string {
  return `"${argument}" is a file, but reads as an option. Put file names after --, as in ${command} -- <files>`;
}

/**
 * The message for an error `parseArgs` threw.
 *
 * Node's own message for an unknown option ends in a quote it never closes,
 * `as in '-- "--bogus"`, and talks about positional arguments rather than
 * the files you were trying to name.
 *
 * A command that takes no files says so with `takesFiles`: the way to name a
 * file that starts with a dash is no help to it, and following it only led
 * to the next refusal.
 */
export function describeArgumentError(thrown: unknown, usage = '', {takesFiles = true}: {takesFiles?: boolean} = {}): string {
  const message = reasonOf(thrown);
  const code = (thrown as {code?: unknown} | undefined)?.code;

  // Node names what is missing `<value>`; the help calls it a <path>, a
  // <format> or <globs>, and the two should agree.
  const missing = /^Option '(-\w, )?(--[\w-]+) <value>' argument missing/u.exec(message);
  if (missing !== null) {
    const [, short = '', long] = missing;
    const placeholder = new RegExp(`${long} (<[^>]+>)`, 'u').exec(usage)?.[1] ?? '<value>';
    return `${short}${long} needs a value: ${short}${long} ${placeholder}`;
  }

  // A value starting with a dash, as in -c -x.json: Node's three lines come
  // down to one, with the way to pass it.
  const ambiguous = /^Option '(-{1,2}[\w-]+)' argument is ambiguous/u.exec(message);
  if (ambiguous !== null) {
    const option = ambiguous[1]!;
    const long = option.startsWith('--') ? option : new RegExp(`${option}, (--[\\w-]+)`, 'u').exec(usage)?.[1] ?? option;
    return `${option} was given a value starting with -. Write it as ${long}=<value> to pass one, or give ${option} a value.`;
  }

  // A switch given a value, as in --help=yes.
  const noValue = /^Option '(?:-\w, )?(--[\w-]+)' does not take an argument/u.exec(message);
  if (noValue !== null) {
    return `${noValue[1]} takes no value.`;
  }

  if (code === 'ERR_PARSE_ARGS_UNKNOWN_OPTION') {
    const option = /^Unknown option '([^']*)'/u.exec(message)?.[1];
    if (option !== undefined) {
      return takesFiles
        ? `Unknown option "${option}". To name a file starting with -, put it after --, as in -- ${option}`
        : `Unknown option "${option}".`;
    }
  }
  if (code === 'ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL' && !takesFiles) {
    const argument = /^Unexpected argument '([^']*)'/u.exec(message)?.[1];
    if (argument !== undefined) {
      return `"${argument}" is one argument too many: this command takes options only, and no files.`;
    }
  }
  return message;
}

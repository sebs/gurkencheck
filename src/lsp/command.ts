/**
 * `gurkencheck lsp`: the language server, over stdin and stdout.
 */
import fs from 'node:fs';
import {Writable} from 'node:stream';
import {parseArgs} from 'node:util';
import {EXIT_OK, EXIT_USAGE} from '../exit-codes.ts';
import type {Diagnostics} from '../diagnostics.ts';
import {splitIgnoreList} from '../feature-finder.ts';
import {describeArgumentError} from '../util/args.ts';
import {Connection} from './connection.ts';
import {serve} from './server.ts';

function isDirectory(name: string): boolean {
  try {
    return fs.statSync(name).isDirectory();
  } catch {
    return false;
  }
}

export function lspUsage(): string {
  return [
    'Usage: gurkencheck lsp [options]',
    '',
    'Runs gurkencheck as a language server, speaking the Language Server',
    'Protocol over stdin and stdout, for an editor to start.',
    '',
    'Options:',
    '  --stdio                 talk over stdin and stdout (the default, and only, way)',
    '  -c, --config <path>     configuration file (default: the nearest .gurkencheckrc)',
    '  -i, --ignore <globs>    comma separated globs to skip, overriding .gurkencheckignore;',
    '                          may be given more than once',
    '  -r, --rulesdir <dir>    directory of custom rules; may be given more than once',
    '  -l, --language <code>   dialect for files with no "# language:" header',
    '  -h, --help              show this message',
    '',
    'The workspace folder the editor opens is the working directory: the',
    'configuration, the ignore file and the feature files are found from there,',
    'as the command line finds them.',
  ].join('\n');
}

/**
 * Runs the server until the editor tells it to exit.
 *
 * Standard output belongs to the protocol while it runs. Anything else
 * written there - a custom rule's console.log - would be read by the editor
 * as a broken message and could end the session, so the console, and what
 * is written to standard output directly, is pointed at standard error for
 * as long as the server runs.
 */
export async function runLsp(argv: readonly string[], diagnostics: Diagnostics): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      options: {
        stdio: {type: 'boolean'},
        config: {type: 'string', short: 'c'},
        ignore: {type: 'string', short: 'i', multiple: true},
        rulesdir: {type: 'string', short: 'r', multiple: true},
        language: {type: 'string', short: 'l'},
        help: {type: 'boolean', short: 'h'},
      },
      allowPositionals: false,
    });
  } catch (thrown) {
    diagnostics.report({level: 'error', message: describeArgumentError(thrown, lspUsage(), {takesFiles: false})});
    diagnostics.report({level: 'notice', message: 'Run "gurkencheck lsp --help" to see the options.'});
    return EXIT_USAGE;
  }
  const {values} = parsed;
  if (values.help === true) {
    console.log(lspUsage());
    return EXIT_OK;
  }
  // `gurkencheck lsp` checked the directory called lsp before there was a
  // language server, and a script that still means it gets a process that
  // waits on standard input and says nothing. An editor passes --stdio.
  if (values.stdio !== true && isDirectory('lsp')) {
    diagnostics.report({
      level: 'notice',
      message: 'Running as a language server, which waits for an editor on standard input. To check the directory "lsp", name it "./lsp".',
    });
  }

  // Every way of printing a rule may reach for: the console's methods that
  // write to standard output, and standard output itself. `dir` and
  // `dirxml` do not go through `log`, and were left writing into the
  // protocol's stream when only `log` and its kin were pointed away.
  const onStderr = new console.Console(process.stderr, process.stderr);
  const toStderr = (...args: unknown[]): void => console.error(...args);
  const saved = {log: console.log, info: console.info, debug: console.debug, warn: console.warn, dir: console.dir, dirxml: console.dirxml};
  Object.assign(console, {
    log: toStderr,
    info: toStderr,
    debug: toStderr,
    warn: toStderr,
    dir: onStderr.dir.bind(onStderr),
    dirxml: onStderr.dirxml.bind(onStderr),
  });
  const write = process.stdout.write;
  const writeMessage = write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  // The one writer left on standard output: the connection, through here.
  const output = new Writable({
    write(chunk: Buffer, _encoding, done) {
      writeMessage(chunk, (failed) => done(failed));
    },
  });
  const closed = (thrown: Error): void => {
    output.destroy(thrown);
  };
  process.stdout.on('error', closed);
  try {
    const connection = new Connection(process.stdin, output);
    return await serve(connection, {
      config: values.config,
      rulesdirs: values.rulesdir ?? [],
      ignore: values.ignore?.flatMap(splitIgnoreList),
      language: values.language,
    });
  } finally {
    Object.assign(console, saved);
    process.stdout.write = write;
    process.stdout.off('error', closed);
    // Left listening, stdin would keep the process running after the exit.
    process.stdin.destroy();
  }
}

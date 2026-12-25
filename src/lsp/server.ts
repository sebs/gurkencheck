/**
 * gurkencheck as a language server.
 *
 * An editor tells the server which feature files are open and what is in
 * them, unsaved changes included, and the server tells it what is wrong with
 * them as they stand. The whole workspace is checked as well, so a file that
 * is not open still shows up with what is wrong with it.
 *
 * Two kinds of check run:
 *
 * - The file being edited, after each change. Rules looking across files -
 *   two features sharing a name - are left out of this one: a run over one
 *   file cannot see a second, and would say the duplicate had gone.
 * - Every file in the workspace, open ones as they stand in the editor, when
 *   the server starts, when a file is saved, when a feature file, the
 *   configuration or the ignore file changes on disk, and - when a rule
 *   looking across files is on - once typing stops for a moment and when a
 *   document is closed, its unsaved changes with it. This is the
 *   run the command line does, and the one the rules looking across files
 *   report from; their findings are kept, and shown with the edited file's
 *   own until the next such run.
 *
 * Configuration, ignore file and files are found as the command line finds
 * them, from the working directory - which is the workspace folder the
 * editor names, so a server serves one folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {DEFAULT_CONFIG_FILE_NAME, readConfiguration} from '../config-parser.ts';
import {DEFAULT_IGNORE_FILE_NAME, findFeatureFiles, wouldBeFound} from '../feature-finder.ts';
import {isDocumented} from '../formatters/sarif.ts';
import {isKnownLanguage, unknownLanguageMessage} from '../gherkin/dialects.ts';
import {toLines} from '../gherkin/parse.ts';
import {inReadingOrder, lint} from '../linter.ts';
import {isRuleEnabled, loadRules} from '../rules.ts';
import type {Configuration, RuleError, RuleRegistry} from '../types.ts';
import {reasonOf} from '../util/thrown.ts';
import {version} from '../version.ts';
import {codeActionsFor} from './code-actions.ts';
import type {Shown} from './code-actions.ts';
import {ErrorCodes, ResponseError} from './connection.ts';
import type {Connection} from './connection.ts';
import {BYTE_ORDER_MARK, afterByteOrderMark, toDiagnostic} from './positions.ts';
import {MessageType, TextDocumentSyncKind} from './protocol.ts';
import type {
  CodeAction,
  CodeActionParams,
  Diagnostic,
  DidChangeParams,
  DidOpenParams,
  DocumentParams,
  FileSystemWatcher,
  InitializeParams,
} from './protocol.ts';

/** What the command line can be told, that a server can be told too. */
export interface ServerOptions {
  /** The configuration file, in place of the nearest `.gurkencheckrc`. */
  config?: string;
  /** Directories of custom rules. */
  rulesdirs?: readonly string[];
  /** Globs to skip, in place of the nearest `.gurkencheckignore`. */
  ignore?: readonly string[];
  /** The dialect for files with no `# language:` header. */
  language?: string;
  /**
   * How long to wait after a change before checking the file, in
   * milliseconds, so that typing a word is one check rather than one a key.
   */
  settleMs?: number;
}

/** The name the request to watch files is made, and taken back, under. */
const WATCHED_FILES = 'gurkencheck-watched-files';

/** The default wait after a change: under what reads as a pause. */
const DEFAULT_SETTLE_MS = 150;

/**
 * How many times that wait typing has to stop for before the whole workspace
 * is checked again, when a rule looking across files is on.
 */
const PAUSE_FACTOR = 5;

interface OpenDocument {
  uri: string;
  version: number;
  text: string;
}

interface Settings {
  configuration: Configuration;
  language: string | undefined;
  files: readonly string[];
}

/**
 * Where a file really is. The editor names a file by the path it opened,
 * the search by the path it walked, and the two differ wherever a link is on
 * the way - on macOS, the temporary directory and often the home folder are
 * behind one - and in case, on a disk that ignores it. Without this, an open
 * file was not one the search had found, and was never checked.
 */
function canonical(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    // Not saved yet: below where the nearest folder that is there really
    // is - its own, or for a file in a folder still to be made, one above.
    const parent = path.dirname(file);
    return parent === file ? file : path.join(canonical(parent), path.basename(file));
  }
}

/** True for a `file:` URI. A scheme is the same in any case: `FILE:` is one too. */
const isFileUri = (uri: string): boolean => /^file:/iu.test(uri);

function toPath(uri: string): string | undefined {
  if (!isFileUri(uri)) {
    return undefined;
  }
  try {
    return canonical(path.resolve(fileURLToPath(uri)));
  } catch {
    return undefined;
  }
}

/** The path a `file:` URI spells out, links and letter case left as they are. */
function toNamedPath(uri: string): string | undefined {
  if (!isFileUri(uri)) {
    return undefined;
  }
  try {
    return path.resolve(fileURLToPath(uri));
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

const isOptionalString = (value: unknown): boolean => value === undefined || value === null || typeof value === 'string';

/** Refuses a request whose parameters are not what the method takes. */
function invalid(what: string): never {
  throw new ResponseError(ErrorCodes.InvalidParams, what);
}

function isInside(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== '' && !relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative);
}

/**
 * Runs a language server over a connection, until the client says to exit.
 * Settles with the exit code the protocol asks for: 0 after a shutdown, 1
 * without one.
 */
export function serve(connection: Connection, options: ServerOptions = {}): Promise<number> {
  const settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
  const documents = new Map<string, OpenDocument>();
  /** The feature files the last search of the workspace found. */
  let workspaceFiles = new Set<string>();
  /** Each of them as the search named it: relative to the folder. */
  let asFound = new Map<string, string>();
  /**
   * A file as the command line would be given it. The rules see that name,
   * and one of them puts it in its message: handed the full path, "Feature
   * name is also used in" went on to name a file by where it is on the
   * machine, where the command line says `features/login.feature`.
   */
  const asGiven = (file: string): string => asFound.get(file) ?? (isInside(root, file) ? path.relative(root, file) : file);
  /** What the rules looking across files found in each file, last time. */
  let acrossFiles = new Map<string, RuleError[]>();
  /** What each file was last shown, for the quick fixes to find. */
  const shown = new Map<string, Shown[]>();
  /** The version of the open document those findings are of. */
  const shownAt = new Map<string, number | undefined>();
  let rules: RuleRegistry | undefined;
  let acrossFileRules = new Set<string>();
  let settings: Settings | undefined;
  /** The open files it was said of that they are not checked. */
  const saidUnchecked = new Set<string>();
  /** The last problem told to the user, so a broken file is said once. */
  let lastProblem: string | undefined;
  let root = process.cwd();
  /**
   * The folder as the editor names it: `root` itself, or a link to it, or
   * the same path in another case on a disk that ignores case.
   */
  let rootAsNamed = root;
  /** The URI each file's findings were last sent under. */
  const publishedAs = new Map<string, string>();
  /** The findings each file was last sent, to tell a change from none. */
  const sentAs = new Map<string, string>();
  /**
   * Why nothing is checked, when the editor named a folder that cannot be
   * served. Such a folder used to be noted in the log and the directory the
   * server happened to be started in checked in its place - a tree the
   * editor had not asked about, which may be the home folder.
   */
  let unusable: string | undefined;
  /** True once `initialize` has been asked for, and once it was answered. */
  let initializing = false;
  let initialized = false;
  let shuttingDown = false;
  let watchers: {dynamic: boolean; relative: boolean} = {dynamic: false, relative: false};

  const log = (message: string): void => {
    connection.notify('window/logMessage', {type: MessageType.Log, message});
  };
  connection.onProblem = log;

  /** Tells the user, once, about a problem that stops files being checked. */
  const tell = (message: string | undefined): void => {
    if (message !== undefined && message !== lastProblem) {
      connection.notify('window/showMessage', {type: MessageType.Error, message: `gurkencheck: ${message}`});
      log(message);
    }
    lastProblem = message;
  };

  /**
   * What the editor calls a file. An open one is called what the editor
   * opened it as. One nobody opened is placed below the folder as the editor
   * names it - not below where the folder really is, which is where the
   * search found it: named that way, a folder reached through a link had
   * all its findings under paths outside the workspace, and each file a
   * second set of them once it was opened.
   */
  const uriOf = (file: string): string => {
    const open = documents.get(file)?.uri;
    if (open !== undefined) {
      return open;
    }
    const named = rootAsNamed !== root && isInside(root, file) ? path.join(rootAsNamed, path.relative(root, file)) : file;
    return pathToFileURL(named).href;
  };

  /** Sends a file's findings, or none, to the editor. */
  const publish = (
    file: string,
    errors: readonly RuleError[],
    lines: readonly string[] | undefined,
    {onlyIfChanged = false}: {onlyIfChanged?: boolean} = {},
  ): void => {
    // A run that was going when `shutdown` came has nobody left to tell.
    if (shuttingDown) {
      return;
    }
    const uri = uriOf(file);
    const isDocumentedHere = (rule: string): boolean => isDocumented(rule, rules);
    // An editor may hand the byte order mark over with the text. The
    // findings are placed without it, as the linter counts, and moved along
    // the first line by it: placed with it, they were one character short.
    const marked = lines?.[0]?.startsWith(BYTE_ORDER_MARK) === true;
    const text = marked ? [lines![0]!.slice(BYTE_ORDER_MARK.length), ...lines!.slice(1)] : (lines ?? (errors.length > 0 ? readLines(file) : []));
    const entries = errors.map((error) => {
      const diagnostic = toDiagnostic(error, text, isDocumentedHere);
      return {error, diagnostic: marked ? {...diagnostic, range: afterByteOrderMark(diagnostic.range)} : diagnostic};
    });
    if (entries.length === 0) {
      shown.delete(file);
      shownAt.delete(file);
    } else {
      shown.set(file, entries);
      shownAt.set(file, documents.get(file)?.version);
    }
    // Opened or closed since, under another spelling of its name: what was
    // shown under the old one would stay there for good.
    const before = publishedAs.get(file);
    if (before !== undefined && before !== uri) {
      connection.notify('textDocument/publishDiagnostics', {uri: before, diagnostics: []});
    }
    if (entries.length === 0) {
      publishedAs.delete(file);
    } else {
      publishedAs.set(file, uri);
    }
    // A run over the workspace has a result for every file in it, and most
    // of them say what was said before - or, for a file with no findings
    // and none before, nothing: two thousand files were two thousand
    // messages after every save. Only what changed is sent from there.
    const diagnostics = entries.map((entry) => entry.diagnostic);
    const said = entries.length === 0 ? undefined : JSON.stringify([uri, diagnostics]);
    const unchanged = sentAs.get(file) === said;
    if (said === undefined) {
      sentAs.delete(file);
    } else {
      sentAs.set(file, said);
    }
    if (onlyIfChanged && unchanged) {
      return;
    }
    const document = documents.get(file);
    connection.notify('textDocument/publishDiagnostics', {
      uri,
      ...(document === undefined ? {} : {version: document.version}),
      diagnostics,
    });
  };

  const readText = (file: string): string => {
    try {
      return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/u, '');
    } catch {
      return '';
    }
  };
  const readLines = (file: string): string[] => toLines(readText(file));

  /** Reads the configuration again, saying what is wrong with it if anything. */
  const readSettings = async (): Promise<Settings | undefined> => {
    if (rules === undefined) {
      return undefined;
    }
    const read = await readConfiguration(options.config, rules);
    if (!read.ok) {
      // One line, as a message in an editor is, with the errors kept apart:
      // run together with spaces, five of them read as one sentence.
      tell((read.details ?? []).length > 0 ? `${read.message} ${read.details!.join('; ')}` : read.message);
      return undefined;
    }
    const language = options.language ?? read.language;
    if (language !== undefined && !isKnownLanguage(language)) {
      tell(unknownLanguageMessage(language, ''));
      return undefined;
    }
    acrossFileRules = new Set(
      [...rules.values()]
        .filter((rule) => rule.onRunEnd !== undefined && isRuleEnabled(read.configuration[rule.name]))
        .map((rule) => rule.name),
    );
    return {configuration: read.configuration, language, files: read.files ?? []};
  };

  /**
   * True when the server checks this file: one the search of the workspace
   * found - which leaves out what the ignore file skips - or one that the
   * search will find the next time it runs. An unsaved new file in an
   * ignored directory or under node_modules was checked like any other,
   * and lost its findings at the first save.
   */
  const isChecked = (file: string): boolean => {
    if (workspaceFiles.has(file)) {
      return true;
    }
    // Not found by the last search, but one the next will find: a document
    // that is not saved yet, or a file that came to be since - made, or
    // renamed, a moment before it was opened.
    try {
      return wouldBeFound(file, options.ignore);
    } catch {
      // An ignore file that cannot be read: said by the run over the workspace.
      return false;
    }
  };

  // Checking the workspace, one run at a time: one asked for while another
  // is going is run once that one is done, and asks in between are one ask.
  let workspaceRun: Promise<void> | undefined;
  let workspaceAgain = false;
  let workspaceTimer: NodeJS.Timeout | undefined;

  const checkWorkspace = async (): Promise<void> => {
    if (unusable !== undefined) {
      tell(unusable);
      settings = undefined;
      return;
    }
    settings = await readSettings();
    const previous = new Set(shown.keys());
    if (settings === undefined) {
      // Nothing can be checked, and findings from a configuration that is
      // no longer the one in force would be wrong; what is wrong was said.
      workspaceFiles = new Set();
      acrossFiles = new Map();
      for (const file of previous) publish(file, [], undefined, {onlyIfChanged: true});
      return;
    }
    let found;
    try {
      found = findFeatureFiles([], options.ignore);
    } catch (thrown) {
      tell(reasonOf(thrown));
      return;
    }
    tell(undefined);
    for (const {directory, reason} of found.unreadable) {
      log(`Could not read the directory "${directory}": ${reason}.`);
    }
    asFound = new Map(found.files.map((file) => [canonical(path.resolve(file)), file]));
    workspaceFiles = new Set(asFound.keys());
    const files = [...workspaceFiles];
    for (const file of documents.keys()) {
      if (!workspaceFiles.has(file) && isChecked(file)) files.push(file);
    }
    const contents = new Map([...documents].map(([file, document]) => [file, document.text]));
    const versions = new Map([...documents].map(([file, document]) => [file, document.version]));

    const results = await lint(files.map(asGiven), settings.configuration, rules!, {language: settings.language, contents});
    const across = new Map<string, RuleError[]>();
    const overtaken: string[] = [];
    for (const result of results) {
      const file = canonical(path.resolve(result.filePath));
      const fromAcross = result.errors.filter((error) => acrossFileRules.has(error.rule));
      if (fromAcross.length > 0) across.set(file, fromAcross);
      if (!file.endsWith('.feature')) {
        // A finding about the run rather than a file - a rule that failed
        // looking back over it, in a workspace with no feature files.
        for (const error of result.errors) log(`${error.rule}: ${error.message}`);
        continue;
      }
      previous.delete(file);
      const document = documents.get(file);
      if (document !== undefined && document.version !== versions.get(file)) {
        // Opened or changed while the run went on: the check of that one
        // file shows it as it is now.
        overtaken.push(file);
        continue;
      }
      // An open document is always answered, with the version the answer is of.
      publish(file, result.errors, document === undefined ? undefined : toLines(document.text), {onlyIfChanged: document === undefined});
    }
    acrossFiles = across;
    // That check left the rules looking across files out, and showed what
    // they found last time - which, when it ran before this run had ended,
    // was not this. A file opened while the first run was going, as the
    // files an editor has open when its server starts are, showed none of
    // those findings until something was saved. It is checked once more,
    // now that they are known.
    for (const file of overtaken) {
      scheduleFile(file, 0);
    }
    for (const file of previous) {
      // Gone, or ignored now: nothing to show for it.
      if (!documents.has(file) || !isChecked(file)) publish(file, [], undefined, {onlyIfChanged: true});
    }
  };

  /** What the client was last asked to watch. */
  let watched: string | undefined;
  /** The asking itself, so that one request follows the other. */
  let asking: Promise<void> = Promise.resolve();

  /**
   * Asks the client to watch what there is to watch, after each run over
   * the workspace, when that is not what it watches already. Asked once,
   * after the first run, the list was that run's for good: a file the
   * configuration came to extend later - or extended all along, behind a
   * mistake that kept the configuration from being read at the start - was
   * never watched.
   */
  const watch = (): void => {
    if (!watchers.dynamic || shuttingDown || unusable !== undefined) {
      return;
    }
    const wanted = watchersFor();
    const key = JSON.stringify(wanted);
    if (key === watched) {
      return;
    }
    const before = watched;
    watched = key;
    // One after the other, and not waited for by the runs: a client that
    // never answers is not one the workspace stops being checked for.
    asking = asking.then(async () => {
      try {
        if (before !== undefined) {
          // `unregisterations` is how the protocol spells it.
          await connection.request('client/unregisterCapability', {
            unregisterations: [{id: WATCHED_FILES, method: 'workspace/didChangeWatchedFiles'}],
          });
        }
        await connection.request('client/registerCapability', {
          registrations: [{id: WATCHED_FILES, method: 'workspace/didChangeWatchedFiles', registerOptions: {watchers: wanted}}],
        });
      } catch (thrown) {
        log(`The client would not watch files: ${reasonOf(thrown)}`);
      }
    });
  };

  const runWorkspace = (): Promise<void> => {
    if (workspaceRun !== undefined) {
      workspaceAgain = true;
      return workspaceRun;
    }
    workspaceRun = (async () => {
      do {
        workspaceAgain = false;
        try {
          await checkWorkspace();
        } catch (thrown) {
          log(`Checking the workspace failed: ${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}`);
        }
        watch();
      } while (workspaceAgain && !shuttingDown);
    })().finally(() => {
      workspaceRun = undefined;
    });
    return workspaceRun;
  };

  const scheduleWorkspace = (wait = settleMs): void => {
    clearTimeout(workspaceTimer);
    workspaceTimer = setTimeout(() => void runWorkspace(), wait);
  };

  /** Checks one file as it stands in the editor, or on disk once closed. */
  const checkFile = async (file: string): Promise<void> => {
    if (settings === undefined || rules === undefined) return;
    const document = documents.get(file);
    if (!isChecked(file)) {
      // Said once, while it is open: an open feature file showing nothing
      // reads as one with nothing wrong, and the command line, given the
      // file by name, may well find something.
      if (document !== undefined && file.endsWith('.feature') && !saidUnchecked.has(file)) {
        saidUnchecked.add(file);
        log(
          `"${file}" is open but not checked: a run in "${root}" does not find it. ` +
            'It is outside that folder, skipped by an ignore pattern, hidden by a name starting with a dot, or reached through a link.',
        );
      }
      publish(file, [], undefined);
      return;
    }
    saidUnchecked.delete(file);
    if (document === undefined && !fs.existsSync(file)) {
      publish(file, [], undefined);
      return;
    }
    const startedAt = document?.version;
    // The rules looking across files are switched off for a run of one file,
    // and what they found last time is shown in their place.
    const configuration: Configuration = {...settings.configuration};
    for (const name of acrossFileRules) configuration[name] = 'off';
    const results = await lint([asGiven(file)], configuration, rules, {
      language: settings.language,
      ...(document === undefined ? {} : {contents: new Map([[file, document.text]])}),
    });
    const now = documents.get(file);
    if (now?.version !== startedAt) {
      return;
    }
    const own = results.flatMap((result) => result.errors);
    const errors = inReadingOrder([...own, ...(acrossFiles.get(file) ?? [])]);
    publish(file, errors, document === undefined ? undefined : toLines(document.text));
  };

  const fileTimers = new Map<string, NodeJS.Timeout>();
  const scheduleFile = (file: string, wait: number): void => {
    clearTimeout(fileTimers.get(file));
    fileTimers.set(
      file,
      setTimeout(() => {
        fileTimers.delete(file);
        checkFile(file).catch((thrown: unknown) => {
          log(`Checking "${file}" failed: ${thrown instanceof Error ? (thrown.stack ?? thrown.message) : String(thrown)}`);
        });
      }, wait),
    );
  };

  /** The files to watch on disk, for a client that watches them for us. */
  const watchersFor = (): FileSystemWatcher[] => {
    const list: FileSystemWatcher[] = [
      {globPattern: '**/*.feature'},
      {globPattern: `**/${DEFAULT_CONFIG_FILE_NAME}`},
      {globPattern: `**/${DEFAULT_IGNORE_FILE_NAME}`},
    ];
    if (watchers.relative) {
      const watched = new Set<string>();
      const watch = (directory: string, name: string): void => {
        const key = path.join(directory, name);
        if (watched.has(key)) return;
        watched.add(key);
        list.push({globPattern: {baseUri: pathToFileURL(directory).href, pattern: name}});
      };
      // The nearest configuration and ignore file are used, and the nearest
      // may be in a folder above this one - a workspace folder is often a
      // part of a repository - where the patterns above, which the editor
      // reads from the workspace folder, do not reach. Every folder on the
      // way up is watched for the two, so that one appearing there, nearer
      // than the one in use, is seen as well.
      for (let directory = path.dirname(root); ; directory = path.dirname(directory)) {
        watch(directory, DEFAULT_CONFIG_FILE_NAME);
        watch(directory, DEFAULT_IGNORE_FILE_NAME);
        if (path.dirname(directory) === directory) break;
      }
      // A file the configuration extends may be called anything, anywhere.
      for (const file of settings?.files ?? []) {
        const absolute = path.resolve(file);
        if (path.basename(absolute) === DEFAULT_CONFIG_FILE_NAME && isInside(root, absolute)) continue;
        watch(path.dirname(absolute), path.basename(absolute));
      }
    }
    return list;
  };

  // The order the protocol gives a session: nothing before `initialize`,
  // `initialize` once, and after `shutdown` only `exit`. Only the quick
  // fixes used to ask whether the server had been initialized; a second
  // `initialize` moved it to another folder, and after `shutdown` it went
  // on answering and publishing as if nothing had been said.
  connection.gate = (method, isRequest) => {
    if (method === 'exit') {
      return true;
    }
    if (shuttingDown) {
      if (isRequest) throw new ResponseError(ErrorCodes.InvalidRequest, 'The server is shutting down');
      return false;
    }
    if (!initialized && method !== 'initialize') {
      if (isRequest) throw new ResponseError(ErrorCodes.ServerNotInitialized, 'The server has not been initialized');
      return false;
    }
    return true;
  };

  connection.onRequest('initialize', async (raw) => {
    if (initializing) {
      throw new ResponseError(ErrorCodes.InvalidRequest, 'The server has been initialized already');
    }
    if (raw !== undefined && raw !== null && !isRecord(raw)) {
      invalid('The parameters of initialize are not an object');
    }
    const given = (raw ?? {}) as Record<string, unknown>;
    const folders = given['workspaceFolders'];
    if (
      !isOptionalString(given['rootUri']) ||
      !isOptionalString(given['rootPath']) ||
      !(folders === undefined || folders === null || (Array.isArray(folders) && folders.every((entry) => isRecord(entry) && typeof entry['uri'] === 'string')))
    ) {
      invalid('initialize names its folder with rootUri or rootPath as text, or with workspaceFolders as a list of {uri}');
    }
    initializing = true;
    const params = given as InitializeParams;
    const folder =
      params.workspaceFolders?.[0]?.uri ?? params.rootUri ?? (params.rootPath ? pathToFileURL(params.rootPath).href : undefined);
    const folderPath = folder === undefined ? undefined : toPath(folder);
    if (folder !== undefined && folderPath === undefined) {
      unusable = `The workspace folder "${folder}" is not a folder on this machine, so nothing is checked.`;
    } else if (folderPath !== undefined && folderPath !== process.cwd()) {
      try {
        process.chdir(folderPath);
      } catch (thrown) {
        unusable = `The workspace folder "${folderPath}" cannot be used, so nothing is checked: ${reasonOf(thrown)}`;
      }
    }
    root = process.cwd();
    const asNamed = folder === undefined ? undefined : toNamedPath(folder);
    rootAsNamed = asNamed !== undefined && canonical(asNamed) === root ? asNamed : root;
    if ((params.workspaceFolders?.length ?? 0) > 1) {
      log(`Serving the first workspace folder, "${root}", only: a server serves one folder.`);
    }
    const watch = params.capabilities?.workspace?.didChangeWatchedFiles;
    watchers = {dynamic: watch?.dynamicRegistration === true, relative: watch?.relativePatternSupport === true};

    try {
      rules = await loadRules(options.rulesdirs ?? []);
    } catch (thrown) {
      tell(reasonOf(thrown));
    }
    initialized = true;
    return {
      capabilities: {
        positionEncoding: 'utf-16',
        textDocumentSync: {openClose: true, change: TextDocumentSyncKind.Full, save: {includeText: false}},
        codeActionProvider: {codeActionKinds: ['quickfix']},
      },
      serverInfo: {name: 'gurkencheck', version: version()},
    };
  });

  connection.onNotification('initialized', () => {
    void runWorkspace();
  });

  /**
   * True when a notification names a document as it has to. One that does
   * not is dropped, with a line in the log: a document taken in with no
   * text made every run over the workspace fail for as long as it was open.
   */
  const names = (method: string, raw: unknown, ...also: [string, (value: unknown) => boolean][]): boolean => {
    const textDocument = isRecord(raw) ? raw['textDocument'] : undefined;
    const ok =
      isRecord(textDocument) &&
      typeof textDocument['uri'] === 'string' &&
      also.every(([key, holds]) => holds(key.startsWith('.') ? (raw as Record<string, unknown>)[key.slice(1)] : textDocument[key]));
    if (!ok) {
      log(`Ignored a ${method} that does not name its document as the protocol has it.`);
    }
    return ok;
  };
  const isText = (value: unknown): boolean => typeof value === 'string';
  const isVersion = (value: unknown): boolean => typeof value === 'number';

  connection.onNotification('textDocument/didOpen', (raw) => {
    if (!names('textDocument/didOpen', raw, ['text', isText], ['version', isVersion])) return;
    const {textDocument} = raw as DidOpenParams;
    const file = toPath(textDocument.uri);
    if (file === undefined) return;
    documents.set(file, {uri: textDocument.uri, version: textDocument.version, text: textDocument.text});
    // Checked straight away: opening is not typing.
    if (settings !== undefined) scheduleFile(file, 0);
  });

  connection.onNotification('textDocument/didChange', (raw) => {
    const isChanges = (value: unknown): boolean =>
      Array.isArray(value) && value.every((change) => isRecord(change) && typeof change['text'] === 'string');
    if (!names('textDocument/didChange', raw, ['version', isVersion], ['.contentChanges', isChanges])) return;
    const {textDocument, contentChanges} = raw as DidChangeParams;
    const file = toPath(textDocument.uri);
    const document = file === undefined ? undefined : documents.get(file);
    const change = contentChanges.at(-1);
    if (file === undefined || document === undefined || change === undefined) return;
    if (change.range !== undefined) {
      // The server asks for whole documents; a change to part of one cannot
      // be applied to text it no longer has the right version of.
      log(`Ignored a change to part of "${file}": the server takes whole documents.`);
      return;
    }
    document.version = textDocument.version;
    document.text = change.text;
    scheduleFile(file, settleMs);
    // A duplicate renamed away is gone once typing stops, not once saved.
    if (acrossFileRules.size > 0) scheduleWorkspace(settleMs * PAUSE_FACTOR);
  });

  connection.onNotification('textDocument/didSave', () => {
    scheduleWorkspace();
  });

  connection.onNotification('textDocument/didClose', (raw) => {
    if (!names('textDocument/didClose', raw)) return;
    const {textDocument} = raw as DocumentParams;
    const file = toPath(textDocument.uri);
    if (file === undefined || !documents.delete(file)) return;
    saidUnchecked.delete(file);
    // What is on disk is what counts again - which is not what the editor
    // showed, if the changes were thrown away.
    scheduleFile(file, 0);
    // And for the rules looking across files, in the other files too: a
    // duplicate typed and never saved was left on both until the next save.
    if (acrossFileRules.size > 0) scheduleWorkspace();
  });

  connection.onNotification('workspace/didChangeWatchedFiles', () => {
    scheduleWorkspace();
  });

  connection.onRequest('textDocument/codeAction', (raw): CodeAction[] => {
    const context = isRecord(raw) ? raw['context'] : undefined;
    const kinds = isRecord(context) ? context['only'] : undefined;
    if (
      !isRecord(raw) ||
      !isRecord(raw['textDocument']) ||
      typeof raw['textDocument']['uri'] !== 'string' ||
      !isRecord(context) ||
      !Array.isArray(context['diagnostics']) ||
      !(kinds === undefined || kinds === null || (Array.isArray(kinds) && kinds.every((kind) => typeof kind === 'string')))
    ) {
      invalid('textDocument/codeAction takes {textDocument: {uri}, context: {diagnostics, only?}}');
    }
    const params = raw as unknown as CodeActionParams;
    const only = params.context.only ?? undefined;
    if (only !== undefined && !only.some((kind) => kind === 'quickfix' || 'quickfix'.startsWith(`${kind}.`) || kind === '')) {
      return [];
    }
    const file = toPath(params.textDocument.uri);
    if (file === undefined) return [];
    // The findings shown are of the text as it was: in the moment between
    // a change and the check of it, a fix built from them would be written
    // onto the lines of the text as it is now - a directive above a line
    // that has moved away. No fix until the findings are of this text.
    const open = documents.get(file);
    if (open !== undefined && shownAt.get(file) !== open.version) return [];
    const entries = shown.get(file) ?? [];
    const asked = entries.filter(({diagnostic}) =>
      params.context.diagnostics.some(
        (given: Partial<Diagnostic> | null) =>
          given?.code === diagnostic.code &&
          given.message === diagnostic.message &&
          given.range?.start?.line === diagnostic.range.start.line,
      ),
    );
    if (asked.length === 0) return [];
    const text = documents.get(file)?.text ?? readText(file);
    return codeActionsFor(params.textDocument.uri, text, asked, settings?.language);
  });

  connection.onRequest('shutdown', () => {
    shuttingDown = true;
    clearTimeout(workspaceTimer);
    for (const timer of fileTimers.values()) clearTimeout(timer);
    return null;
  });

  return new Promise((resolve) => {
    const stop = (code: number): void => {
      clearTimeout(workspaceTimer);
      for (const timer of fileTimers.values()) clearTimeout(timer);
      resolve(code);
    };
    connection.onNotification('exit', () => stop(shuttingDown ? 0 : 1));
    // The client going away without a word is an exit without a shutdown.
    void connection.closed.then(() => stop(shuttingDown ? 0 : 1));
  });
}

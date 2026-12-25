/**
 * The VS Code extension: a client for gurkencheck's language server.
 *
 * It starts one server per workspace folder, as the server finds the
 * configuration and the files from the folder it runs in, and does what a
 * language client does for it - tells it which feature files are open and
 * what is in them, shows what it finds, asks it for quick fixes, and watches
 * the files it asks to have watched.
 *
 * The server is the package's own command line, `gurkencheck lsp`, run on
 * the Node that VS Code brings with it, so nothing has to be installed.
 */
import {spawn} from 'node:child_process';
import type {ChildProcessWithoutNullStreams} from 'node:child_process';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type * as vscode from 'vscode';
import {Connection} from '../lsp/connection.ts';
import {DiagnosticSeverity, FileChangeType, MessageType} from '../lsp/protocol.ts';
import type {
  CodeAction,
  Diagnostic,
  FileSystemWatcher,
  PublishDiagnosticsParams,
  Range,
} from '../lsp/protocol.ts';

type Vscode = typeof vscode;

/** The command line the server is: `main.js` beside this file's folder. */
const here = fileURLToPath(import.meta.url);
const SERVER = path.join(path.dirname(here), '..', `main${path.extname(here)}`);

/** How long a server is given to shut down before it is stopped outright. */
const SHUTDOWN_MS = 2000;

/** The buttons on the message that a server is not running. */
const RESTART = 'Restart';
const SHOW_OUTPUT = 'Show Output';

const SOURCE = 'gurkencheck';

/**
 * The settings of a folder that are the command line's options, by the
 * option each one is. Without them a project that needs one of the options
 * - custom rules above all, which only `--rulesdir` names - could not be
 * checked in the editor at all: its configuration was refused for naming a
 * rule that does not exist.
 */
const SETTINGS = [
  {setting: 'config', option: '--config'},
  {setting: 'rulesdir', option: '--rulesdir'},
  {setting: 'ignore', option: '--ignore'},
  {setting: 'language', option: '--language'},
] as const;

function isFeatureFile(document: vscode.TextDocument): boolean {
  return document.uri.scheme === 'file' && document.uri.path.endsWith('.feature');
}

function toLspRange(range: vscode.Range): Range {
  return {
    start: {line: range.start.line, character: range.start.character},
    end: {line: range.end.line, character: range.end.character},
  };
}

function codeOf(diagnostic: vscode.Diagnostic): string {
  const code = diagnostic.code;
  return typeof code === 'object' ? String(code.value) : String(code ?? '');
}

/** One folder's server, from start to stop. */
class FolderServer {
  readonly #api: Vscode;
  readonly #folder: vscode.WorkspaceFolder;
  readonly #output: vscode.OutputChannel;
  readonly #diagnostics: vscode.DiagnosticCollection;
  #child: ChildProcessWithoutNullStreams | undefined;
  /** Settles when the server process has gone, however it went. */
  #exited: Promise<void> = Promise.resolve();
  #connection: Connection | undefined;
  /**
   * The connection once the server has answered `initialize`. Until then
   * the protocol allows it to be sent nothing else, and a server that
   * keeps to that drops what it is sent: a document opened in that moment
   * was one the server never heard of.
   */
  #session: Connection | undefined;
  /** The documents the server has been told are open. */
  readonly #open = new Set<string>();
  /** The files the server has shown findings for, to clear when it stops. */
  readonly #published = new Set<string>();
  /** What the server found in each file, shown or not. */
  readonly #found = new Map<string, Diagnostic[]>();
  readonly #watchers = new Map<string, vscode.Disposable[]>();
  readonly #server: string;
  #stopping = false;
  /** True once the user was told that this start of the server failed. */
  #told = false;

  constructor(
    api: Vscode,
    folder: vscode.WorkspaceFolder,
    output: vscode.OutputChannel,
    diagnostics: vscode.DiagnosticCollection,
    server: string,
  ) {
    this.#api = api;
    this.#folder = folder;
    this.#output = output;
    this.#diagnostics = diagnostics;
    this.#server = server;
  }

  /**
   * Says that the server is not running. What went wrong goes to the output
   * channel, as before - but a channel nobody has open is no way to learn
   * that nothing is being checked, so it is said in a message as well, once
   * for each start, with the two things there are to do about it.
   */
  #failed(reason: string): void {
    this.#output.appendLine(reason);
    if (this.#told) return;
    this.#told = true;
    void this.#api.window
      .showErrorMessage(
        `gurkencheck is not running for "${this.#folder.name}", so its feature files are not checked. The Output panel says why.`,
        RESTART,
        SHOW_OUTPUT,
      )
      .then((choice) => {
        if (choice === RESTART) {
          void this.restart();
        } else if (choice === SHOW_OUTPUT) {
          this.#output.show(true);
        }
      });
  }

  /**
   * What a server said, with the folder it said it of where more than one
   * is open. Every folder's server writes to the one channel, and a server
   * names files relative to its folder: `Error(s) in configuration file
   * ".gurkencheckrc"` said nothing about which of six that was.
   */
  #named(message: string): string {
    return (this.#api.workspace.workspaceFolders?.length ?? 0) > 1 ? `[${this.#folder.name}] ${message}` : message;
  }

  /** The folder this server serves. */
  get folder(): vscode.WorkspaceFolder {
    return this.#folder;
  }

  /** The options the folder's settings give its server. */
  #options(): string[] {
    const settings = this.#api.workspace.getConfiguration(SOURCE, this.#folder.uri);
    return SETTINGS.flatMap(({setting, option}) => {
      const value = settings.get<unknown>(setting);
      const values = Array.isArray(value) ? value : [value];
      return values
        .filter((entry): entry is string => typeof entry === 'string' && entry.trim() !== '')
        // As one argument each, so that a value starting with a dash is
        // still the option's value.
        .map((entry) => `${option}=${entry}`);
    });
  }

  async start(): Promise<void> {
    this.#stopping = false;
    this.#told = false;
    const child = spawn(process.execPath, [this.#server, 'lsp', '--stdio', ...this.#options()], {
      cwd: this.#folder.uri.fsPath,
      // VS Code's own executable, run as plain Node.
      env: {...process.env, ELECTRON_RUN_AS_NODE: '1'},
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    this.#child = child;
    // Listened for first, and by nothing that can fail: stopping waits for
    // this, and used to listen only once it had asked the server to go - by
    // when a server that went on its own had gone unheard, and after a
    // listener that threw where the editor had already taken the findings
    // away. Either left the stop, and with it the extension host's own
    // shutdown or the next restart, waiting for good.
    this.#exited = new Promise((resolve) => {
      child.once('exit', () => resolve());
      child.once('error', () => resolve());
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (text: string) => this.#output.append(text));
    child.on('error', (thrown) => {
      this.#failed(`Could not start the server for "${this.#folder.name}": ${thrown.message}`);
    });
    child.on('exit', (code, signal) => {
      if (this.#child === child) {
        try {
          this.#gone();
        } catch {
          // The editor is closing, and has disposed of what there was to clear.
        }
      }
      if (!this.#stopping) {
        this.#failed(
          `The server for "${this.#folder.name}" stopped (${signal ?? `exit code ${code}`}). Run "gurkencheck: Restart the language server" to start it again.`,
        );
      }
    });

    const connection = new Connection(child.stdout, child.stdin);
    this.#connection = connection;
    connection.onProblem = (message) => this.#output.appendLine(this.#named(message));
    connection.onNotification('textDocument/publishDiagnostics', (raw) => this.#show(raw as PublishDiagnosticsParams));
    connection.onNotification('window/logMessage', (raw) => {
      this.#output.appendLine(this.#named((raw as {message: string}).message));
    });
    connection.onNotification('window/showMessage', (raw) => {
      const {type, message} = raw as {type: number; message: string};
      const show =
        type === MessageType.Error
          ? this.#api.window.showErrorMessage
          : type === MessageType.Warning
            ? this.#api.window.showWarningMessage
            : this.#api.window.showInformationMessage;
      void show(this.#named(message));
    });
    connection.onRequest('client/registerCapability', (raw) => {
      this.#register(raw as {registrations: {id: string; method: string; registerOptions?: {watchers?: FileSystemWatcher[]}}[]});
      return null;
    });
    connection.onRequest('client/unregisterCapability', (raw) => {
      for (const {id} of (raw as {unregisterations?: {id: string}[]}).unregisterations ?? []) {
        this.#unwatch(id);
      }
      return null;
    });

    try {
      await connection.request('initialize', {
        processId: process.pid,
        clientInfo: {name: 'gurkencheck for VS Code'},
        rootUri: this.#folder.uri.toString(),
        workspaceFolders: [{uri: this.#folder.uri.toString(), name: this.#folder.name}],
        capabilities: {
          general: {positionEncodings: ['utf-16']},
          workspace: {didChangeWatchedFiles: {dynamicRegistration: true, relativePatternSupport: true}},
          textDocument: {
            synchronization: {didSave: true},
            publishDiagnostics: {versionSupport: true, codeDescriptionSupport: true},
            codeAction: {codeActionLiteralSupport: {codeActionKind: {valueSet: ['quickfix']}}, isPreferredSupport: true},
          },
        },
      });
    } catch (thrown) {
      if (!this.#stopping) {
        this.#failed(
          `The server for "${this.#folder.name}" did not start: ${thrown instanceof Error ? thrown.message : String(thrown)}`,
        );
      }
      return;
    }
    connection.notify('initialized', {});
    this.#session = connection;
    for (const document of this.#api.workspace.textDocuments) {
      this.open(document);
    }
  }

  /**
   * True when a file is this folder's to check: when this is the innermost
   * workspace folder holding it. A folder may be open that lies inside
   * another one that is open too, and the outer one's server finds the
   * inner one's files as it searches. Both then reported on them, each with
   * its own configuration, and whichever spoke last was what the file
   * showed. The inner folder is the nearer one, as its configuration is.
   */
  #mine(uri: vscode.Uri): boolean {
    return this.#api.workspace.getWorkspaceFolder(uri)?.uri.toString() === this.#folder.uri.toString();
  }

  /** True when the document is a feature file this folder's server checks. */
  owns(document: vscode.TextDocument): boolean {
    return isFeatureFile(document) && this.#mine(document.uri);
  }

  /**
   * Called when a folder was opened or closed, which may have changed whose
   * a file is: lets go of the files that are another folder's now, takes on
   * the ones that are this folder's again, and has the server look again.
   */
  foldersChanged(): void {
    for (const uri of [...this.#published]) {
      if (!this.#mine(this.#api.Uri.parse(uri))) {
        this.#diagnostics.delete(this.#api.Uri.parse(uri));
        this.#published.delete(uri);
      }
    }
    // What the server found in files that were another folder's until now:
    // it has said it, and does not say again what has not changed.
    for (const [uri, diagnostics] of this.#found) {
      if (!this.#published.has(uri) && this.#mine(this.#api.Uri.parse(uri))) {
        this.#show({uri, diagnostics});
      }
    }
    for (const uri of [...this.#open]) {
      if (!this.#mine(this.#api.Uri.parse(uri))) {
        this.#open.delete(uri);
        this.#session?.notify('textDocument/didClose', {textDocument: {uri}});
      }
    }
    for (const document of this.#api.workspace.textDocuments) {
      this.open(document);
    }
    this.#session?.notify('workspace/didChangeWatchedFiles', {changes: []});
  }

  open(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    if (this.#session === undefined || !this.owns(document) || this.#open.has(uri)) return;
    this.#open.add(uri);
    this.#session.notify('textDocument/didOpen', {
      textDocument: {uri, languageId: document.languageId, version: document.version, text: document.getText()},
    });
  }

  change(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    if (this.#session === undefined || !this.#open.has(uri)) return;
    this.#session.notify('textDocument/didChange', {
      textDocument: {uri, version: document.version},
      contentChanges: [{text: document.getText()}],
    });
  }

  save(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    if (this.#session === undefined || !this.#open.has(uri)) return;
    this.#session.notify('textDocument/didSave', {textDocument: {uri}});
  }

  close(document: vscode.TextDocument): void {
    const uri = document.uri.toString();
    if (this.#session === undefined || !this.#open.delete(uri)) return;
    this.#session.notify('textDocument/didClose', {textDocument: {uri}});
  }

  async codeActions(document: vscode.TextDocument, range: vscode.Range, context: vscode.CodeActionContext): Promise<vscode.CodeAction[]> {
    const api = this.#api;
    const ours = context.diagnostics.filter((diagnostic) => diagnostic.source === SOURCE);
    if (this.#session === undefined || ours.length === 0) return [];
    if (context.only !== undefined && !api.CodeActionKind.QuickFix.intersects(context.only)) return [];

    const asLsp = (diagnostic: vscode.Diagnostic): Diagnostic => ({
      range: toLspRange(diagnostic.range),
      severity: diagnostic.severity === api.DiagnosticSeverity.Warning ? DiagnosticSeverity.Warning : DiagnosticSeverity.Error,
      code: codeOf(diagnostic),
      source: SOURCE,
      message: diagnostic.message,
    });
    let answer: CodeAction[] | null;
    try {
      answer = await this.#session.request<CodeAction[] | null>('textDocument/codeAction', {
        textDocument: {uri: document.uri.toString()},
        range: toLspRange(range),
        context: {diagnostics: ours.map(asLsp)},
      });
    } catch {
      return [];
    }
    return (answer ?? []).map((given) => {
      const action = new api.CodeAction(given.title, api.CodeActionKind.QuickFix);
      action.isPreferred = given.isPreferred === true;
      action.diagnostics = ours.filter((diagnostic) =>
        (given.diagnostics ?? []).some(
          (about) =>
            about.code === codeOf(diagnostic) &&
            about.message === diagnostic.message &&
            about.range.start.line === diagnostic.range.start.line,
        ),
      );
      const edit = new api.WorkspaceEdit();
      for (const [uri, edits] of Object.entries(given.edit.changes)) {
        for (const {range: at, newText} of edits) {
          edit.replace(api.Uri.parse(uri), this.#range(at), newText);
        }
      }
      action.edit = edit;
      return action;
    });
  }

  async stop(): Promise<void> {
    this.#stopping = true;
    // What it showed goes at once, not when it has shut down: by then a
    // file of a folder that was closed may be showing what the server of
    // the folder around it found, and that is not this server's to clear.
    this.#clear();
    this.#session = undefined;
    const child = this.#child;
    const connection = this.#connection;
    if (child !== undefined && connection !== undefined && child.exitCode === null) {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          connection.request('shutdown'),
          new Promise((_resolve, reject) => {
            timer = setTimeout(() => reject(new Error('no answer')), SHUTDOWN_MS);
          }),
        ]);
        connection.notify('exit');
      } catch {
        // Not answering is the same as having gone: it is stopped below.
      } finally {
        clearTimeout(timer);
      }
      const killer = setTimeout(() => child.kill(), SHUTDOWN_MS);
      await this.#exited;
      clearTimeout(killer);
    }
    try {
      this.#gone();
    } catch {
      // As above.
    }
  }

  /** One at a time: a second asked for while one is going waits its turn. */
  #restarting: Promise<void> = Promise.resolve();

  restart(): Promise<void> {
    this.#restarting = this.#restarting.then(async () => {
      await this.stop();
      await this.start();
    });
    return this.#restarting;
  }

  /** Forgets the server, and clears what it showed. */
  #gone(): void {
    this.#child = undefined;
    this.#connection = undefined;
    this.#session = undefined;
    this.#found.clear();
    this.#open.clear();
    this.#clear();
    for (const id of [...this.#watchers.keys()]) {
      this.#unwatch(id);
    }
  }

  /** Takes away the findings this server showed. */
  #clear(): void {
    for (const uri of this.#published) {
      this.#diagnostics.delete(this.#api.Uri.parse(uri));
    }
    this.#published.clear();
  }

  #range(range: Range): vscode.Range {
    return new this.#api.Range(range.start.line, range.start.character, range.end.line, range.end.character);
  }

  #show({uri, diagnostics}: PublishDiagnosticsParams): void {
    const api = this.#api;
    const target = api.Uri.parse(uri);
    if (this.#stopping) {
      return;
    }
    // Kept whoever's the file is: the server says what it finds once, and
    // a file that is another folder's now may be this folder's later.
    if (diagnostics.length === 0) {
      this.#found.delete(uri);
    } else {
      this.#found.set(uri, diagnostics);
    }
    // Another folder's file is not this server's to show, and not its to
    // clear either.
    if (!this.#mine(target)) {
      return;
    }
    if (diagnostics.length === 0) {
      this.#diagnostics.delete(target);
      this.#published.delete(uri);
      return;
    }
    this.#published.add(uri);
    this.#diagnostics.set(
      target,
      diagnostics.map((given) => {
        const severity =
          given.severity === DiagnosticSeverity.Warning
            ? api.DiagnosticSeverity.Warning
            : given.severity === DiagnosticSeverity.Error
              ? api.DiagnosticSeverity.Error
              : api.DiagnosticSeverity.Information;
        const diagnostic = new api.Diagnostic(this.#range(given.range), given.message, severity);
        diagnostic.source = given.source;
        diagnostic.code =
          given.codeDescription === undefined
            ? given.code
            : {value: given.code, target: api.Uri.parse(given.codeDescription.href)};
        return diagnostic;
      }),
    );
  }

  #register({registrations}: {registrations: {id: string; method: string; registerOptions?: {watchers?: FileSystemWatcher[]}}[]}): void {
    const api = this.#api;
    for (const {id, method, registerOptions} of registrations) {
      if (method !== 'workspace/didChangeWatchedFiles') continue;
      this.#unwatch(id);
      const disposables: vscode.Disposable[] = [];
      for (const {globPattern} of registerOptions?.watchers ?? []) {
        const pattern =
          typeof globPattern === 'string'
            ? new api.RelativePattern(this.#folder, globPattern)
            : new api.RelativePattern(api.Uri.parse(globPattern.baseUri), globPattern.pattern);
        const watcher = api.workspace.createFileSystemWatcher(pattern);
        const tell = (type: number) => (uri: vscode.Uri) => {
          this.#session?.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uri.toString(), type}]});
        };
        disposables.push(
          watcher,
          watcher.onDidCreate(tell(FileChangeType.Created)),
          watcher.onDidChange(tell(FileChangeType.Changed)),
          watcher.onDidDelete(tell(FileChangeType.Deleted)),
        );
      }
      this.#watchers.set(id, disposables);
    }
  }

  #unwatch(id: string): void {
    for (const disposable of this.#watchers.get(id) ?? []) disposable.dispose();
    this.#watchers.delete(id);
  }
}

/** What the entry point needs to stop the extension again. */
export interface Client {
  deactivate(): Promise<void>;
}

/** What a test may put in the place of what the extension ships with. */
export interface ClientOptions {
  /** The module run as the server, in place of the package's command line. */
  server?: string;
}

/**
 * Starts the extension: a server for every folder of the workspace that
 * holds a feature file, now or later.
 */
export function activate(api: Vscode, context: vscode.ExtensionContext, options: ClientOptions = {}): Client {
  const output = api.window.createOutputChannel('gurkencheck');
  const diagnostics = api.languages.createDiagnosticCollection(SOURCE);
  const servers = new Map<string, FolderServer>();

  const startFor = (folder: vscode.WorkspaceFolder): void => {
    const key = folder.uri.toString();
    if (folder.uri.scheme !== 'file' || servers.has(key)) return;
    const server = new FolderServer(api, folder, output, diagnostics, options.server ?? SERVER);
    servers.set(key, server);
    void server.start();
  };
  const serverFor = (uri: vscode.Uri): FolderServer | undefined => {
    const folder = api.workspace.getWorkspaceFolder(uri);
    return folder === undefined ? undefined : servers.get(folder.uri.toString());
  };

  const isOpen = (folder: vscode.WorkspaceFolder): boolean =>
    (api.workspace.workspaceFolders ?? []).some((open) => open.uri.toString() === folder.uri.toString());

  /**
   * Starts a folder's server if the folder holds a feature file.
   *
   * VS Code starts the extension where a workspace holds a feature file
   * when it is opened, and for a language of feature files that only
   * another extension brings. The first feature file of a project, created
   * in a window that was open already, started nothing, and was not checked
   * until the window was loaded again. So the extension is started in every
   * window now - and a server only where there is something to check, as
   * each is a process of its own.
   */
  const startIfNeeded = async (folder: vscode.WorkspaceFolder): Promise<void> => {
    if (folder.uri.scheme !== 'file' || servers.has(folder.uri.toString())) return;
    const found = await api.workspace.findFiles(new api.RelativePattern(folder, '**/*.feature'), undefined, 1);
    // Closed while the search went on, or started by a file opened since.
    if (found.length > 0 && isOpen(folder)) startFor(folder);
  };
  /** The feature files it was said of that no folder's server checks them. */
  const saidOutside = new Set<string>();
  /**
   * Starts the server of the folder a feature file is in. For a file in no
   * folder - opened on its own, or from somewhere else - there is none: a
   * server serves a folder, and finds its configuration from there. It is
   * said in the output channel, once, so that an open feature file showing
   * nothing is not taken for one with nothing wrong.
   */
  const startForFile = (uri: vscode.Uri): void => {
    if (uri.scheme !== 'file') return;
    const folder = api.workspace.getWorkspaceFolder(uri);
    if (folder !== undefined) {
      startFor(folder);
    } else if (!saidOutside.has(uri.toString())) {
      saidOutside.add(uri.toString());
      output.appendLine(`"${uri.fsPath}" is in no folder of the workspace, so it is not checked: open the folder it is in.`);
    }
  };

  for (const folder of api.workspace.workspaceFolders ?? []) {
    void startIfNeeded(folder);
  }
  // What is open already - the file a window was opened for, with no folder.
  for (const document of api.workspace.textDocuments) {
    if (isFeatureFile(document)) startForFile(document.uri);
  }
  // The first feature file of a folder, whoever writes it.
  const created = api.workspace.createFileSystemWatcher('**/*.feature');

  context.subscriptions.push(
    output,
    diagnostics,
    created,
    created.onDidCreate(startForFile),
    api.workspace.onDidChangeWorkspaceFolders(({added, removed}) => {
      for (const folder of removed) {
        const key = folder.uri.toString();
        void servers.get(key)?.stop();
        servers.delete(key);
      }
      for (const folder of added) void startIfNeeded(folder);
      for (const server of servers.values()) server.foldersChanged();
    }),
    // The settings are the server's command line, which it reads once.
    api.workspace.onDidChangeConfiguration((event) => {
      for (const server of servers.values()) {
        if (event.affectsConfiguration(SOURCE, server.folder.uri)) void server.restart();
      }
    }),
    api.workspace.onDidOpenTextDocument((document) => {
      // One the search does not find, or has not found yet. A server that
      // is only starting takes the document with the others that are open.
      if (isFeatureFile(document)) startForFile(document.uri);
      serverFor(document.uri)?.open(document);
    }),
    api.workspace.onDidChangeTextDocument(({document}) => serverFor(document.uri)?.change(document)),
    api.workspace.onDidSaveTextDocument((document) => serverFor(document.uri)?.save(document)),
    api.workspace.onDidCloseTextDocument((document) => serverFor(document.uri)?.close(document)),
    api.languages.registerCodeActionsProvider(
      {scheme: 'file', pattern: '**/*.feature'},
      {
        provideCodeActions: (document, range, context) =>
          serverFor(document.uri)?.codeActions(document, range, context) ?? [],
      },
      {providedCodeActionKinds: [api.CodeActionKind.QuickFix]},
    ),
    api.commands.registerCommand('gurkencheck.restart', async () => {
      await Promise.all([
        ...[...servers.values()].map((server) => server.restart()),
        ...(api.workspace.workspaceFolders ?? []).map((folder) => startIfNeeded(folder)),
      ]);
    }),
  );

  return {
    async deactivate() {
      await Promise.all([...servers.values()].map((server) => server.stop()));
      servers.clear();
    },
  };
}

/**
 * As much of the VS Code API as the extension uses, for running its client
 * against a real server without an editor: workspace folders, documents and
 * their events, a diagnostic collection that can be read back, file
 * watchers that are fired by hand, settings, and the messages shown.
 *
 * It keeps to what VS Code does where the client depends on it - the
 * innermost folder owns a file, a watcher only reports what its pattern
 * matches - and leaves out everything else.
 */
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import type * as vscode from 'vscode';

type Listener<T> = (value: T) => unknown;

class Emitter<T> {
  readonly #listeners = new Set<Listener<T>>();

  readonly event = (listener: Listener<T>): {dispose(): void} => {
    this.#listeners.add(listener);
    return {dispose: () => this.#listeners.delete(listener)};
  };

  fire(value: T): void {
    for (const listener of [...this.#listeners]) listener(value);
  }
}

class Uri {
  readonly scheme: string;
  readonly path: string;
  readonly #text: string;

  private constructor(scheme: string, pathname: string, text: string) {
    this.scheme = scheme;
    this.path = pathname;
    this.#text = text;
  }

  static file(file: string): Uri {
    return new Uri('file', file, pathToFileURL(file).href);
  }

  static parse(text: string): Uri {
    if (text.startsWith('file:')) {
      return Uri.file(fileURLToPath(text));
    }
    const colon = text.indexOf(':');
    return new Uri(text.slice(0, colon), text.slice(colon + 1), text);
  }

  get fsPath(): string {
    return this.path;
  }

  toString(): string {
    return this.#text;
  }
}

class Range {
  readonly start: {line: number; character: number};
  readonly end: {line: number; character: number};

  constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number) {
    this.start = {line: startLine, character: startCharacter};
    this.end = {line: endLine, character: endCharacter};
  }
}

const DiagnosticSeverity = {Error: 0, Warning: 1, Information: 2, Hint: 3} as const;

class Diagnostic {
  source: string | undefined;
  code: string | {value: string; target: Uri} | undefined;
  readonly range: Range;
  readonly message: string;
  readonly severity: number;

  constructor(range: Range, message: string, severity: number) {
    this.range = range;
    this.message = message;
    this.severity = severity;
  }
}

class RelativePattern {
  readonly base: string;
  readonly pattern: string;

  constructor(base: Uri | {uri: Uri}, pattern: string) {
    this.base = 'uri' in base ? base.uri.fsPath : base.fsPath;
    this.pattern = pattern;
  }
}

class CodeActionKind {
  static readonly QuickFix = new CodeActionKind('quickfix');
  readonly value: string;

  constructor(value: string) {
    this.value = value;
  }

  intersects(other: CodeActionKind): boolean {
    return this.value.startsWith(other.value) || other.value.startsWith(this.value);
  }
}

class CodeAction {
  isPreferred = false;
  diagnostics: Diagnostic[] = [];
  edit: WorkspaceEdit | undefined;
  readonly title: string;
  readonly kind: CodeActionKind;

  constructor(title: string, kind: CodeActionKind) {
    this.title = title;
    this.kind = kind;
  }
}

class WorkspaceEdit {
  readonly replacements: {uri: Uri; range: Range; newText: string}[] = [];

  replace(uri: Uri, range: Range, newText: string): void {
    this.replacements.push({uri, range, newText});
  }
}

/** A glob as the client writes them: two stars and a slash for any depth, one star within a name. */
function matches(pattern: string, relative: string): boolean {
  const source = pattern
    .split('**/')
    .map((part) => part.replace(/[.+^${}()|[\]\\]/gu, '\\$&').replaceAll('*', '[^/]*'))
    .join('(?:.*/)?');
  return new RegExp(`^${source}$`, 'u').test(relative.split(path.sep).join('/'));
}

function isBelow(directory: string, file: string): boolean {
  const relative = path.relative(directory, file);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function walk(directory: string): string[] {
  return fs.readdirSync(directory, {withFileTypes: true}).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? walk(full) : [full];
  });
}

export interface Folder {
  uri: Uri;
  name: string;
  index: number;
}

export interface Document {
  uri: Uri;
  languageId: string;
  version: number;
  getText(): string;
}

/** A message the extension showed, and the button to press on it. */
export interface Shown {
  message: string;
  items: string[];
  choose(item?: string): void;
}

interface Watcher {
  pattern: string | RelativePattern;
  created: Emitter<Uri>;
  changed: Emitter<Uri>;
  deleted: Emitter<Uri>;
  disposed: boolean;
}

type Settings = Record<string, unknown>;

/** The stand-in, and the hands a test moves it with. */
export interface FakeVscode {
  api: typeof vscode;
  context: vscode.ExtensionContext;
  /** Everything written to the output channel. */
  output: string[];
  /** How often the output channel was brought to the front. */
  revealed: number;
  /** The error messages shown, oldest first. */
  errors: Shown[];
  /** The registered commands, by name. */
  commands: Map<string, (...args: unknown[]) => unknown>;
  /** What each file shows, by path: `line rule`, as a list. */
  findings(): Record<string, string[]>;
  /** The patterns being watched right now. */
  watching(): (string | {base: string; pattern: string})[];
  open(file: string, text?: string): Document;
  change(document: Document, text: string): void;
  save(document: Document): void;
  close(document: Document): void;
  addFolder(folder: string): void;
  removeFolder(folder: string): void;
  /** A change on disk, told to every watcher whose pattern it matches. */
  onDisk(kind: 'created' | 'changed' | 'deleted', file: string): void;
  /** The `gurkencheck` settings of a folder, or of every folder. */
  configure(settings: Settings, folder?: string): void;
  /** The quick fixes the extension offers for a file's findings on a line. */
  quickFixes(document: Document, line: number): Promise<CodeAction[]>;
  /** Disposes of what the extension registered, as VS Code does when it stops it. */
  dispose(): void;
}

export function fakeVscode(folderPaths: readonly string[]): FakeVscode {
  let folders: Folder[] = [];
  const setFolders = (paths: readonly string[]): void => {
    folders = paths.map((folder, index) => ({uri: Uri.file(folder), name: path.basename(folder), index}));
  };
  setFolders(folderPaths);

  const documents: Document[] = [];
  const diagnostics = new Map<string, Diagnostic[]>();
  const watchers: Watcher[] = [];
  const commands = new Map<string, (...args: unknown[]) => unknown>();
  const output: string[] = [];
  const errors: Shown[] = [];
  const settings = new Map<string, Settings>();
  let everywhere: Settings = {};
  let provider: {provideCodeActions(document: Document, range: Range, context: object): unknown} | undefined;

  const foldersChanged = new Emitter<{added: Folder[]; removed: Folder[]}>();
  const opened = new Emitter<Document>();
  const changed = new Emitter<{document: Document}>();
  const saved = new Emitter<Document>();
  const closed = new Emitter<Document>();
  const configured = new Emitter<{affectsConfiguration(section: string, scope?: {uri: Uri} | Uri): boolean}>();

  const folderOf = (uri: Uri): Folder | undefined =>
    folders
      .filter((folder) => uri.scheme === 'file' && isBelow(folder.uri.fsPath, uri.fsPath))
      .sort((a, b) => b.uri.fsPath.length - a.uri.fsPath.length)[0];

  const show = (message: string, ...items: string[]): Promise<string | undefined> =>
    new Promise((resolve) => {
      errors.push({message, items, choose: resolve});
    });

  const fake: FakeVscode = {
    api: undefined as unknown as typeof vscode,
    context: {subscriptions: []} as unknown as vscode.ExtensionContext,
    output,
    revealed: 0,
    errors,
    commands,
    findings() {
      return Object.fromEntries(
        [...diagnostics]
          .filter(([, list]) => list.length > 0)
          .map(([uri, list]) => [
            fileURLToPath(uri),
            list.map((diagnostic) => {
              const code = typeof diagnostic.code === 'object' ? diagnostic.code.value : diagnostic.code;
              return `${diagnostic.range.start.line} ${code}`;
            }),
          ]),
      );
    },
    watching() {
      return watchers
        .filter((watcher) => !watcher.disposed)
        .map(({pattern}) => (typeof pattern === 'string' ? pattern : {base: pattern.base, pattern: pattern.pattern}));
    },
    open(file, text) {
      let content = text ?? fs.readFileSync(file, 'utf8');
      const document: Document & {set(text: string): void} = {
        uri: Uri.file(file),
        languageId: 'plaintext',
        version: 1,
        getText: () => content,
        set(next) {
          content = next;
          this.version++;
        },
      };
      documents.push(document);
      opened.fire(document);
      return document;
    },
    change(document, text) {
      (document as Document & {set(text: string): void}).set(text);
      changed.fire({document});
    },
    save(document) {
      fs.writeFileSync(document.uri.fsPath, document.getText());
      saved.fire(document);
    },
    close(document) {
      documents.splice(documents.indexOf(document), 1);
      closed.fire(document);
    },
    addFolder(folder) {
      setFolders([...folders.map((known) => known.uri.fsPath), folder]);
      foldersChanged.fire({added: [folders.at(-1)!], removed: []});
    },
    removeFolder(folder) {
      const removed = folders.filter((known) => known.uri.fsPath === folder);
      setFolders(folders.filter((known) => known.uri.fsPath !== folder).map((known) => known.uri.fsPath));
      foldersChanged.fire({added: [], removed});
    },
    onDisk(kind, file) {
      for (const watcher of watchers.filter((candidate) => !candidate.disposed)) {
        const {pattern} = watcher;
        const hit =
          typeof pattern === 'string'
            ? folders.some((folder) => isBelow(folder.uri.fsPath, file) && matches(pattern, path.relative(folder.uri.fsPath, file)))
            : isBelow(pattern.base, file) && matches(pattern.pattern, path.relative(pattern.base, file));
        if (hit) watcher[kind].fire(Uri.file(file));
      }
    },
    configure(next, folder) {
      if (folder === undefined) {
        everywhere = next;
      } else {
        settings.set(folder, next);
      }
      // As VS Code has it: a folder's setting is a change for that folder only.
      configured.fire({
        affectsConfiguration: (section, scope) => {
          const where = scope === undefined ? undefined : 'uri' in scope ? scope.uri.fsPath : scope.fsPath;
          const named = section === 'gurkencheck' || section.startsWith('gurkencheck.');
          return named && (folder === undefined || where === undefined || where === folder);
        },
      });
    },
    dispose() {
      for (const subscription of (fake.context.subscriptions as {dispose(): void}[]).splice(0)) {
        subscription.dispose();
      }
    },
    async quickFixes(document, line) {
      const text = document.getText().split('\n')[line] ?? '';
      const range = new Range(line, 0, line, text.length);
      const on = (diagnostics.get(document.uri.toString()) ?? []).filter((diagnostic) => diagnostic.range.start.line === line);
      return ((await provider?.provideCodeActions(document, range, {diagnostics: on})) ?? []) as CodeAction[];
    },
  };

  const api = {
    Uri,
    Range,
    Diagnostic,
    DiagnosticSeverity,
    RelativePattern,
    CodeAction,
    CodeActionKind,
    WorkspaceEdit,
    workspace: {
      get workspaceFolders() {
        return folders.length === 0 ? undefined : folders;
      },
      get textDocuments() {
        return [...documents];
      },
      getWorkspaceFolder: folderOf,
      onDidChangeWorkspaceFolders: foldersChanged.event,
      onDidOpenTextDocument: opened.event,
      onDidChangeTextDocument: changed.event,
      onDidSaveTextDocument: saved.event,
      onDidCloseTextDocument: closed.event,
      onDidChangeConfiguration: configured.event,
      getConfiguration(section: string, scope?: Uri | {uri: Uri}) {
        const where = scope === undefined ? undefined : 'uri' in scope ? scope.uri.fsPath : scope.fsPath;
        const values = {...everywhere, ...(where === undefined ? {} : settings.get(where))};
        return {
          get: <T>(key: string, fallback?: T): T | undefined => (values[`${section}.${key}`] as T | undefined) ?? fallback,
        };
      },
      createFileSystemWatcher(pattern: string | RelativePattern) {
        const watcher: Watcher = {pattern, created: new Emitter(), changed: new Emitter(), deleted: new Emitter(), disposed: false};
        watchers.push(watcher);
        return {
          onDidCreate: watcher.created.event,
          onDidChange: watcher.changed.event,
          onDidDelete: watcher.deleted.event,
          dispose: () => {
            watcher.disposed = true;
          },
        };
      },
      findFiles(include: RelativePattern, _exclude?: unknown, maxResults?: number) {
        const found = fs.existsSync(include.base)
          ? walk(include.base).filter((file) => matches(include.pattern, path.relative(include.base, file)))
          : [];
        return Promise.resolve(found.slice(0, maxResults).map((file) => Uri.file(file)));
      },
    },
    window: {
      createOutputChannel: () => ({
        append: (text: string) => output.push(text),
        appendLine: (text: string) => output.push(`${text}\n`),
        show: () => {
          fake.revealed++;
        },
        dispose: () => undefined,
      }),
      showErrorMessage: show,
      showWarningMessage: show,
      showInformationMessage: show,
    },
    languages: {
      createDiagnosticCollection: () => {
        // As VS Code has it: used after it was disposed of, it throws.
        let disposed = false;
        const live = (): void => {
          if (disposed) throw new Error('illegal state - object is disposed');
        };
        return {
          set: (uri: Uri, list: Diagnostic[]) => {
            live();
            diagnostics.set(uri.toString(), list);
          },
          delete: (uri: Uri) => {
            live();
            diagnostics.delete(uri.toString());
          },
          dispose: () => {
            disposed = true;
            diagnostics.clear();
          },
        };
      },
      registerCodeActionsProvider(_selector: unknown, given: typeof provider) {
        provider = given;
        return {dispose: () => undefined};
      },
    },
    commands: {
      registerCommand(name: string, run: (...args: unknown[]) => unknown) {
        commands.set(name, run);
        return {dispose: () => commands.delete(name)};
      },
    },
  };
  fake.api = api as unknown as typeof vscode;
  return fake;
}

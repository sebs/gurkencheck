/**
 * The language server, driven as an editor drives it: over a connection,
 * with a project on disk and documents that may differ from it.
 */
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {afterEach, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {Connection, ErrorCodes, ResponseError, frame} from '../src/lsp/connection.ts';
import type {CodeAction, Diagnostic, PublishDiagnosticsParams} from '../src/lsp/protocol.ts';
import {rangeOf} from '../src/lsp/positions.ts';
import {serve} from '../src/lsp/server.ts';
import type {ServerOptions} from '../src/lsp/server.ts';

const startedIn = process.cwd();
const projects: string[] = [];

afterEach(() => {
  // The server changes to the folder it serves.
  process.chdir(startedIn);
  for (const project of projects.splice(0)) {
    fs.rmSync(project, {recursive: true, force: true});
  }
});

/** A project on disk: file name to content. */
function project(files: Record<string, string>): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-lsp-'));
  projects.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

const uriOf = (root: string, name: string): string => pathToFileURL(path.join(root, name)).href;

/** A client talking to a server in this process, and what it was told. */
interface Session {
  client: Connection;
  exit: Promise<number>;
  messages: {type: number; message: string}[];
  /** The next diagnostics for a file that pass the test, or the last ones if they do already. */
  diagnostics(uri: string, until?: (diagnostics: Diagnostic[]) => boolean): Promise<Diagnostic[]>;
  /** Every file diagnostics were published for. */
  published: Map<string, PublishDiagnosticsParams>;
  /** Everything published, in order and under the URI it was sent with. */
  sent: PublishDiagnosticsParams[];
  /** What the server asked to have watched, as it asked. */
  watched: Promise<(string | {baseUri: string; pattern: string})[]>;
  /** Every time it asked, and every request it took back. */
  registered: (string | {baseUri: string; pattern: string})[][];
  unregistered: string[];
}

async function start(
  root: string,
  options: ServerOptions = {},
  watching: object = {dynamicRegistration: true},
): Promise<Session> {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const server = new Connection(toServer, toClient);
  const client = new Connection(toClient, toServer);
  const published = new Map<string, PublishDiagnosticsParams>();
  const sent: PublishDiagnosticsParams[] = [];
  const waiting: {uri: string; until: (diagnostics: Diagnostic[]) => boolean; resolve: (d: Diagnostic[]) => void}[] = [];
  const messages: {type: number; message: string}[] = [];

  // Matched by the file's real path, so that a test may name a file through
  // a link or not: on macOS the temporary directory is behind one.
  const real = (uri: string): string => {
    const file = new URL(uri).pathname;
    try {
      return fs.realpathSync.native(decodeURIComponent(file));
    } catch {
      return decodeURIComponent(file);
    }
  };

  client.onNotification('textDocument/publishDiagnostics', (raw) => {
    const params = raw as PublishDiagnosticsParams;
    sent.push(params);
    published.set(real(params.uri), params);
    for (const waiter of [...waiting]) {
      if (waiter.uri === real(params.uri) && waiter.until(params.diagnostics)) {
        waiting.splice(waiting.indexOf(waiter), 1);
        waiter.resolve(params.diagnostics);
      }
    }
  });
  client.onNotification('window/showMessage', (raw) => messages.push(raw as {type: number; message: string}));
  let registered: (watchers: (string | {baseUri: string; pattern: string})[]) => void = () => undefined;
  const watched = new Promise<(string | {baseUri: string; pattern: string})[]>((resolve) => {
    registered = resolve;
  });
  const registrations: (string | {baseUri: string; pattern: string})[][] = [];
  const unregistered: string[] = [];
  client.onRequest('client/registerCapability', (raw) => {
    const asked = raw as {registrations: {registerOptions: {watchers: {globPattern: string | {baseUri: string; pattern: string}}[]}}[]};
    const patterns = asked.registrations.flatMap((registration) => registration.registerOptions.watchers.map((watcher) => watcher.globPattern));
    registrations.push(patterns);
    registered(patterns);
    return null;
  });
  client.onRequest('client/unregisterCapability', (raw) => {
    unregistered.push(...(raw as {unregisterations: {id: string}[]}).unregisterations.map((entry) => entry.id));
    return null;
  });

  const exit = serve(server, {settleMs: 5, ...options});
  const result = (await client.request('initialize', {
    rootUri: pathToFileURL(root).href,
    capabilities: {workspace: {didChangeWatchedFiles: watching}},
  })) as {capabilities: {textDocumentSync: {change: number}}};
  assert.equal(result.capabilities.textDocumentSync.change, 1);
  client.notify('initialized', {});

  return {
    client,
    exit,
    messages,
    published,
    sent,
    watched,
    registered: registrations,
    unregistered,
    diagnostics(uri, until = () => true) {
      const key = real(uri);
      const last = published.get(key);
      if (last !== undefined && until(last.diagnostics)) {
        return Promise.resolve(last.diagnostics);
      }
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`No diagnostics as expected for ${uri}; last: ${JSON.stringify(published.get(key))}`)), 3000);
        waiting.push({
          uri: key,
          until,
          resolve: (diagnostics) => {
            clearTimeout(timer);
            resolve(diagnostics);
          },
        });
      });
    },
  };
}

async function stop(session: Session): Promise<number> {
  await session.client.request('shutdown');
  session.client.notify('exit');
  return session.exit;
}

const rulesOf = (diagnostics: Diagnostic[]): string[] => diagnostics.map((diagnostic) => diagnostic.code).sort();

/** Waits until a check passes, for up to three seconds, and fails with what it last said. */
async function eventually(check: () => void): Promise<void> {
  const deadline = Date.now() + 3000;
  for (;;) {
    try {
      check();
      return;
    } catch (thrown) {
      if (Date.now() > deadline) throw thrown;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }
}

const CLEAN = 'Feature: Clean\n\n  Scenario: Works\n    Given a thing\n    When it runs\n    Then it works\n';

test('the framing survives messages split anywhere, a character included', async () => {
  const input = new PassThrough();
  const connection = new Connection(input, new PassThrough());
  const seen: unknown[] = [];
  connection.onNotification('note', (params) => seen.push(params));
  const bytes = Buffer.concat([frame({jsonrpc: '2.0', method: 'note', params: 'grüße 😀'}), frame({jsonrpc: '2.0', method: 'note', params: 2})]);
  for (let index = 0; index < bytes.length; index++) {
    input.write(bytes.subarray(index, index + 1));
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, ['grüße 😀', 2]);
});

test('a request nobody handles is answered as not found', async () => {
  const a = new PassThrough();
  const b = new PassThrough();
  const one = new Connection(a, b);
  new Connection(b, a);
  await assert.rejects(one.request('nothing/here'), (thrown: unknown) => thrown instanceof ResponseError && thrown.code === ErrorCodes.MethodNotFound);
});

test('columns count UTF-16, as the protocol does, not characters', () => {
  // The finding is at character 14; the emoji before it takes two units.
  const line = '    Given 😀 x ';
  assert.deepEqual(rangeOf({line: 1, column: 14}, [line]), {start: {line: 0, character: 14}, end: {line: 0, character: 15}});
  // A finding about the whole file marks the first line.
  assert.deepEqual(rangeOf({line: 0}, ['Feature: x', '']), {start: {line: 0, character: 0}, end: {line: 0, character: 10}});
  // One past the end - the file ended too early - is put on the last line.
  assert.equal(rangeOf({line: 9}, ['a', 'b']).start.line, 1);
});

test('the workspace is checked on start, files nobody opened included', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on", "no-unnamed-scenarios": "warn"}',
    'features/a.feature': 'Feature: A\n\n  Scenario:\n    Given x \n',
    'features/b.feature': CLEAN,
  });
  const session = await start(root);
  const diagnostics = await session.diagnostics(uriOf(root, 'features/a.feature'), (d) => d.length > 0);
  assert.deepEqual(rulesOf(diagnostics), ['no-trailing-spaces', 'no-unnamed-scenarios']);
  const warning = diagnostics.find((d) => d.code === 'no-unnamed-scenarios')!;
  assert.equal(warning.severity, 2);
  assert.equal(warning.source, 'gurkencheck');
  assert.match(warning.codeDescription!.href, /rules\/no-unnamed-scenarios\.html$/);
  assert.equal(await stop(session), 0);
});

test('an open document is checked as it stands, unsaved changes and all', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': CLEAN});
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, languageId: 'feature', version: 1, text: CLEAN}});
  await session.diagnostics(uri, (d) => d.length === 0);

  session.client.notify('textDocument/didChange', {
    textDocument: {uri, version: 2},
    contentChanges: [{text: CLEAN.replace('Given a thing', 'Given a thing   ')}],
  });
  const changed = await session.diagnostics(uri, (d) => d.length === 1);
  assert.equal(changed[0]!.code, 'no-trailing-spaces');
  assert.deepEqual(changed[0]!.range, {start: {line: 3, character: 17}, end: {line: 3, character: 20}});
  assert.equal(session.published.get(fs.realpathSync.native(path.join(root, 'a.feature')))!.version, 2);

  // Closed without saving: what is on disk counts again.
  session.client.notify('textDocument/didClose', {textDocument: {uri}});
  await session.diagnostics(uri, (d) => d.length === 0);
  assert.equal(await stop(session), 0);
});

test('a duplicate across files stays shown while one of them is edited, and goes once fixed', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-dupe-feature-names": "on", "no-trailing-spaces": "on"}',
    'one.feature': CLEAN,
    'two.feature': CLEAN,
  });
  const session = await start(root);
  const uri = uriOf(root, 'two.feature');
  await session.diagnostics(uri, (d) => rulesOf(d).includes('no-dupe-feature-names'));

  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: CLEAN}});
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: `${CLEAN.trimEnd()} \n`}]});
  // A run over the one file cannot see the other, and must not take the
  // duplicate for gone.
  const edited = await session.diagnostics(uri, (d) => rulesOf(d).includes('no-trailing-spaces'));
  assert.deepEqual(rulesOf(edited), ['no-dupe-feature-names', 'no-trailing-spaces']);

  // Renamed and not saved: gone once typing stops, from both files.
  const renamed = CLEAN.replace('Feature: Clean', 'Feature: Another');
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 3}, contentChanges: [{text: renamed}]});
  await session.diagnostics(uri, (d) => d.length === 0);
  await session.diagnostics(uriOf(root, 'one.feature'), (d) => d.length === 0);
  assert.equal(await stop(session), 0);
});

test('a finding that names another file names it as the command line does', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-dupe-feature-names": "on"}',
    'features/one.feature': CLEAN,
    'features/sub/two.feature': CLEAN,
  });
  const session = await start(root);
  const two = uriOf(root, 'features/sub/two.feature');
  const [closed] = await session.diagnostics(two, (d) => d.length === 1);
  assert.equal(closed!.message, `Feature name is also used in: ${path.join('features', 'one.feature')}`);

  // The same from the check of one open file, and of a new one not saved yet.
  session.client.notify('textDocument/didOpen', {textDocument: {uri: two, version: 1, text: CLEAN}});
  const three = uriOf(root, 'three.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri: three, version: 1, text: ''}});
  session.client.notify('textDocument/didChange', {textDocument: {uri: three, version: 2}, contentChanges: [{text: CLEAN}]});
  const [unsaved] = await session.diagnostics(three, (d) => d.length === 1);
  assert.equal(unsaved!.message, `Feature name is also used in: ${path.join('features', 'one.feature')}, ${path.join('features', 'sub', 'two.feature')}`);
  const [one] = await session.diagnostics(uriOf(root, 'features/one.feature'), (d) => d[0]?.message.includes('three.feature') === true);
  assert.equal(one!.message, `Feature name is also used in: ${path.join('features', 'sub', 'two.feature')}, three.feature`);
  assert.equal(await stop(session), 0);
});

test('a document opened while the workspace is being checked still gets its findings across files', async () => {
  const root = project({
    // Slow enough for a document to be opened while the run is going.
    'rules/slow.mjs': "export default {name: 'slow', run: async () => { await new Promise((resolve) => setTimeout(resolve, 150)); return []; }};\n",
    '.gurkencheckrc': '{"slow": "on", "no-dupe-feature-names": "on", "no-trailing-spaces": "on"}',
    'one.feature': CLEAN,
    'two.feature': `${CLEAN.trimEnd()} \n`,
  });
  const session = await start(root, {rulesdirs: [path.join(root, 'rules')]});
  const uri = uriOf(root, 'two.feature');
  // What an editor does with the files it has open when its server starts.
  await new Promise((resolve) => setTimeout(resolve, 50));
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: `${CLEAN.trimEnd()} \n`}});

  const diagnostics = await session.diagnostics(uri, (d) => rulesOf(d).includes('no-dupe-feature-names'));
  assert.deepEqual(rulesOf(diagnostics), ['no-dupe-feature-names', 'no-trailing-spaces']);
  // The one check of the file that ran meanwhile knew nothing of the other file yet.
  assert.ok(session.sent.some((params) => params.uri === uri && params.diagnostics.length === 1));
  assert.equal(await stop(session), 0);
});

test('a duplicate typed and then thrown away is gone from both files once the document is closed', async () => {
  const other = CLEAN.replace('Feature: Clean', 'Feature: Another');
  const root = project({
    '.gurkencheckrc': '{"no-dupe-feature-names": "on"}',
    'one.feature': CLEAN,
    'two.feature': other,
  });
  const session = await start(root);
  const uri = uriOf(root, 'two.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: other}});
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: CLEAN}]});
  await session.diagnostics(uri, (d) => rulesOf(d).includes('no-dupe-feature-names'));
  await session.diagnostics(uriOf(root, 'one.feature'), (d) => rulesOf(d).includes('no-dupe-feature-names'));

  // Closed without saving: on disk the two names never were the same.
  session.client.notify('textDocument/didClose', {textDocument: {uri}});
  await session.diagnostics(uri, (d) => d.length === 0);
  await session.diagnostics(uriOf(root, 'one.feature'), (d) => d.length === 0);
  assert.equal(await stop(session), 0);
});

test('a folder named through a link gets its findings under the name the editor uses', async () => {
  const real = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
    'features/a.feature': 'Feature: A \n',
    'features/b.feature': 'Feature: B \n',
  });
  const link = `${real}-link`;
  fs.symlinkSync(real, link);
  projects.push(link);

  const session = await start(link);
  const uri = uriOf(link, 'features/a.feature');
  await session.diagnostics(uri, (d) => d.length === 1);
  await session.diagnostics(uriOf(link, 'features/b.feature'), (d) => d.length === 1);
  // Not under where the folder really is: the editor knows no such files.
  const below = `${pathToFileURL(link).href}/`;
  assert.deepEqual(session.sent.filter((params) => !params.uri.startsWith(below)), []);

  // Opened, fixed and closed: one set of findings throughout, and none left.
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: A \n'}});
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: 'Feature: A\n'}]});
  await session.diagnostics(uri, (d) => d.length === 0);
  fs.writeFileSync(path.join(link, 'features/a.feature'), 'Feature: A\n');
  session.client.notify('textDocument/didSave', {textDocument: {uri}});
  session.client.notify('textDocument/didClose', {textDocument: {uri}});
  await eventually(() => {
    const last = new Map(session.sent.map((params) => [params.uri, params.diagnostics.length]));
    assert.deepEqual([...last], [[uri, 0], [uriOf(link, 'features/b.feature'), 1]]);
  });
  assert.deepEqual(session.sent.filter((params) => !params.uri.startsWith(below)), []);
  assert.equal(await stop(session), 0);
});

test('a file opened under another spelling of its name leaves nothing behind under the first', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n'});
  const session = await start(root);
  const plain = uriOf(root, 'a.feature');
  await session.diagnostics(plain, (d) => d.length === 1);

  // The same file, as another client might spell it.
  const spelt = plain.replace('file:///', 'file://localhost/');
  // What each spelling shows now: the count last sent under it.
  const shows = (): [string, number][] => [...new Map(session.sent.map((params) => [params.uri, params.diagnostics.length]))];
  session.client.notify('textDocument/didOpen', {textDocument: {uri: spelt, version: 1, text: 'Feature: A \n'}});
  await eventually(() => assert.deepEqual(shows(), [[plain, 0], [spelt, 1]]));

  // Closed again: back under the first, and gone from the second.
  session.client.notify('textDocument/didClose', {textDocument: {uri: spelt}});
  await eventually(() => assert.deepEqual(shows(), [[plain, 1], [spelt, 0]]));
  assert.equal(await stop(session), 0);
});

test('an ignored file is not checked, even when open', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
    '.gurkencheckignore': 'legacy\n',
    'legacy/old.feature': 'Feature: Old \n',
    'a.feature': 'Feature: A \n',
  });
  const session = await start(root);
  await session.diagnostics(uriOf(root, 'a.feature'), (d) => d.length === 1);
  const uri = uriOf(root, 'legacy/old.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: Old \n'}});
  assert.deepEqual(await session.diagnostics(uri), []);
  assert.equal(await stop(session), 0);
});

test('a new file that is not saved yet is checked', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}'});
  const session = await start(root);
  const uri = uriOf(root, 'new.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: New \n'}});
  assert.deepEqual(rulesOf(await session.diagnostics(uri, (d) => d.length > 0)), ['no-trailing-spaces']);
  assert.equal(await stop(session), 0);
});

test('a new file that is not saved yet is not checked where the search would skip it once saved', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
    '.gurkencheckignore': 'drafts/\n*.wip.feature\n',
    'a.feature': 'Feature: A \n',
  });
  const session = await start(root);
  await session.diagnostics(uriOf(root, 'a.feature'), (d) => d.length === 1);
  for (const name of ['drafts/new.feature', 'node_modules/pkg/new.feature', '.hidden/new.feature', 'half.wip.feature', '../outside.feature']) {
    const uri = uriOf(root, name);
    session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: New \n'}});
    assert.deepEqual(await session.diagnostics(uri), [], name);
  }
  // One the search will find is checked, in a directory that is not there yet either.
  const uri = uriOf(root, 'features/new.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: New \n'}});
  assert.deepEqual(rulesOf(await session.diagnostics(uri, (d) => d.length > 0)), ['no-trailing-spaces']);
  assert.equal(await stop(session), 0);
});

test('a broken configuration is said, once, and nothing is checked', async () => {
  const root = project({'.gurkencheckrc': '{"no-such-rule": "on"}', 'a.feature': 'Feature: A \n'});
  const session = await start(root);
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, '.gurkencheckrc'), type: 2}]});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0]!.type, 1);
  assert.match(session.messages[0]!.message, /no-such-rule/);
  assert.equal(session.published.size, 0);

  // Fixed on disk: checked again.
  fs.writeFileSync(path.join(root, '.gurkencheckrc'), '{"no-trailing-spaces": "on"}');
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, '.gurkencheckrc'), type: 2}]});
  await session.diagnostics(uriOf(root, 'a.feature'), (d) => d.length === 1);
  assert.equal(await stop(session), 0);
});

test('the configuration and the ignore file are watched in the folders above the workspace folder too', async () => {
  const repository = fs.realpathSync.native(
    project({
      '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
      'shared/base.json': '{}',
      'packages/app/features/a.feature': 'Feature: A \n\n  Scenario:\n    Given x\n',
    }),
  );
  const root = path.join(repository, 'packages', 'app');
  const session = await start(root, {}, {dynamicRegistration: true, relativePatternSupport: true});
  const uri = uriOf(root, 'features/a.feature');
  assert.deepEqual(rulesOf(await session.diagnostics(uri, (d) => d.length > 0)), ['no-trailing-spaces']);

  const watched = await session.watched;
  assert.deepEqual(watched.slice(0, 3), ['**/*.feature', '**/.gurkencheckrc', '**/.gurkencheckignore']);
  const above = watched.slice(3) as {baseUri: string; pattern: string}[];
  for (const directory of [path.join(repository, 'packages'), repository, path.dirname(repository), path.parse(repository).root]) {
    for (const pattern of ['.gurkencheckrc', '.gurkencheckignore']) {
      assert.ok(
        above.some((watcher) => watcher.baseUri === pathToFileURL(directory).href && watcher.pattern === pattern),
        `${pattern} in ${directory}`,
      );
    }
  }
  // Each asked for once, the configuration in use included.
  assert.equal(new Set(above.map((watcher) => `${watcher.baseUri}/${watcher.pattern}`)).size, above.length);

  // The change itself, as an editor watching there reports it.
  fs.writeFileSync(path.join(repository, '.gurkencheckrc'), '{"no-trailing-spaces": "on", "no-unnamed-scenarios": "on"}');
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(repository, '.gurkencheckrc'), type: 2}]});
  assert.deepEqual(rulesOf(await session.diagnostics(uri, (d) => d.length === 2)), ['no-trailing-spaces', 'no-unnamed-scenarios']);
  assert.equal(await stop(session), 0);
});

test('a run over the workspace says only what changed', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
    'a.feature': 'Feature: A \n',
    'b.feature': 'Feature: B\n',
    'c.feature': 'Feature: C\n',
  });
  const session = await start(root);
  // What was published since the last look: once what is expected has come, and a moment after it.
  const settled = async (expected: number): Promise<[string, number][]> => {
    await eventually(() => assert.ok(session.sent.length >= expected));
    await new Promise((resolve) => setTimeout(resolve, 100));
    return session.sent.splice(0).map((params) => [path.basename(new URL(params.uri).pathname), params.diagnostics.length]);
  };
  // Nothing for the two files with nothing to say.
  assert.deepEqual(await settled(1), [['a.feature', 1]]);

  // A save that changes nothing: nothing.
  session.client.notify('textDocument/didSave', {textDocument: {uri: uriOf(root, 'a.feature')}});
  assert.deepEqual(await settled(0), []);

  // One file changed on disk: that file.
  fs.writeFileSync(path.join(root, 'b.feature'), 'Feature: B \n');
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, 'b.feature'), type: 2}]});
  assert.deepEqual(await settled(1), [['b.feature', 1]]);

  // And put right again: that it is.
  fs.writeFileSync(path.join(root, 'b.feature'), 'Feature: B\n');
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, 'b.feature'), type: 2}]});
  assert.deepEqual(await settled(1), [['b.feature', 0]]);
  assert.equal(await stop(session), 0);
});

test('a file the configuration comes to extend later is watched from then on', async () => {
  const root = fs.realpathSync.native(
    project({
      '.gurkencheckrc': '{"no-trailing-spaces": "on"',
      'team/base.json': '{"no-unnamed-scenarios": "on"}',
      'a.feature': 'Feature: A \n\n  Scenario:\n    Given x\n',
    }),
  );
  const session = await start(root, {}, {dynamicRegistration: true, relativePatternSupport: true});
  const base = {baseUri: pathToFileURL(path.join(root, 'team')).href, pattern: 'base.json'};
  const watchesBase = (patterns: (string | {baseUri: string; pattern: string})[]): boolean =>
    patterns.some((pattern) => typeof pattern !== 'string' && pattern.baseUri === base.baseUri && pattern.pattern === base.pattern);
  // The configuration cannot be read: nothing is known of what it extends.
  assert.equal(watchesBase(await session.watched), false);

  // Repaired, and extending a file: asked again, with that file.
  fs.writeFileSync(path.join(root, '.gurkencheckrc'), '{"extends": "./team/base.json", "no-trailing-spaces": "on"}');
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, '.gurkencheckrc'), type: 2}]});
  await session.diagnostics(uriOf(root, 'a.feature'), (d) => d.length === 2);
  await eventually(() => assert.equal(session.registered.length, 2));
  assert.equal(watchesBase(session.registered[1]!), true);
  assert.deepEqual(session.unregistered, ['gurkencheck-watched-files']);

  // Nothing new to watch: not asked again.
  session.client.notify('workspace/didChangeWatchedFiles', {changes: [{uri: uriOf(root, 'a.feature'), type: 2}]});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(session.registered.length, 2);
  assert.equal(await stop(session), 0);
});

test('a client that takes no patterns outside the folder is asked for none', async () => {
  const root = project({'.gurkencheckrc': '{}', 'a.feature': CLEAN});
  const session = await start(root);
  assert.deepEqual(await session.watched, ['**/*.feature', '**/.gurkencheckrc', '**/.gurkencheckignore']);
  assert.equal(await stop(session), 0);
});

test('several errors in the configuration are told apart in the one message', async () => {
  const root = project({'.gurkencheckrc': '{"no-such-rule": "on", "nor-this-one": "on"}', 'a.feature': 'Feature: A \n'});
  const session = await start(root);
  await eventually(() =>
    assert.deepEqual(
      session.messages.map((shown) => shown.message),
      ['gurkencheck: Error(s) in configuration file ".gurkencheckrc": Rule "no-such-rule" does not exist; Rule "nor-this-one" does not exist'],
    ),
  );
  assert.equal(await stop(session), 0);
});

test('quick fixes: the fix itself, and switching the rule off for the line or the file', async () => {
  const text = '# language: en\nFeature: A\n\n  Scenario: B\n    Given x  \n';
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': text});
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const [diagnostic] = await session.diagnostics(uri, (d) => d.length === 1);

  const actions = (await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: diagnostic!.range,
    context: {diagnostics: [diagnostic]},
  })) as CodeAction[];
  assert.deepEqual(
    actions.map((action) => [action.title, action.isPreferred === true, action.edit.changes[uri]]),
    [
      ['Remove the trailing spaces', true, [{range: {start: {line: 4, character: 11}, end: {line: 4, character: 13}}, newText: ''}]],
      [
        'Disable no-trailing-spaces for this line',
        false,
        [{range: {start: {line: 4, character: 0}, end: {line: 4, character: 0}}, newText: '    # gurkencheck-disable-next-line no-trailing-spaces\n'}],
      ],
      [
        'Disable no-trailing-spaces for this file',
        false,
        // Below the language header.
        [{range: {start: {line: 1, character: 0}, end: {line: 1, character: 0}}, newText: '# gurkencheck-disable-file no-trailing-spaces\n'}],
      ],
    ],
  );
  assert.equal(await stop(session), 0);
});

test('switching a second rule off for a line adds it to the directive already above', async () => {
  const text =
    'Feature: A\n\n  # gurkencheck-disable-next-line name-length -- the ticket title\n  Scenario: A very long scenario name  \n    Given x\n';
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on", "name-length": ["on", {"Scenario": 10}]}',
    'a.feature': text,
  });
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const [diagnostic] = await session.diagnostics(uri, (d) => d.length === 1);
  assert.equal(diagnostic!.code, 'no-trailing-spaces');

  const actions = (await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: diagnostic!.range,
    context: {diagnostics: [diagnostic]},
  })) as CodeAction[];
  const forLine = actions.find((action) => action.title === 'Disable no-trailing-spaces for this line')!;
  assert.deepEqual(forLine.edit.changes[uri], [
    {
      range: {start: {line: 2, character: 0}, end: {line: 2, character: 65}},
      newText: '  # gurkencheck-disable-next-line name-length, no-trailing-spaces -- the ticket title',
    },
  ]);

  // With the edit in, neither rule reports the line.
  const lines = text.split('\n');
  lines[2] = forLine.edit.changes[uri]![0]!.newText;
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: lines.join('\n')}]});
  await session.diagnostics(uri, (d) => d.length === 0);
  assert.equal(await stop(session), 0);
});

test('quick fixes asked for a selection cover every finding in it', async () => {
  const text = 'Feature: A  \n\n  Scenario: A very long scenario name  \n    Given x  \n\n  Scenario: Another very long name\n    Given y\n';
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on", "name-length": ["on", {"Scenario": 10}]}',
    'a.feature': text,
  });
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const diagnostics = await session.diagnostics(uri, (d) => d.length === 5);
  const actions = (await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: {start: {line: 0, character: 0}, end: {line: 6, character: 0}},
    context: {diagnostics},
  })) as CodeAction[];
  assert.deepEqual(
    actions.map((action) => [action.title, action.edit.changes[uri]!.map((edit) => edit.range.start.line), action.diagnostics!.length]),
    [
      ['Remove the trailing spaces', [0, 2, 3], 3],
      ['Disable no-trailing-spaces for these lines', [0, 2, 3], 3],
      ['Disable name-length for these lines', [2, 5], 2],
      ['Disable no-trailing-spaces for this file', [0], 3],
      ['Disable name-length for this file', [0], 2],
    ],
  );

  // Each does what it says for all of them: applied from the last edit back, as an editor does.
  const apply = (action: CodeAction): string => {
    const lines = text.split('\n');
    for (const edit of [...action.edit.changes[uri]!].reverse()) {
      const line = lines[edit.range.start.line]!;
      lines[edit.range.start.line] = line.slice(0, edit.range.start.character) + edit.newText + line.slice(edit.range.end.character);
    }
    return lines.join('\n');
  };
  let version = 1;
  for (const [title, left] of [
    ['Remove the trailing spaces', ['name-length', 'name-length']],
    ['Disable no-trailing-spaces for these lines', ['name-length', 'name-length']],
    ['Disable name-length for these lines', ['no-trailing-spaces', 'no-trailing-spaces', 'no-trailing-spaces']],
  ] as const) {
    const fixed = apply(actions.find((action) => action.title === title)!);
    session.client.notify('textDocument/didChange', {textDocument: {uri, version: ++version}, contentChanges: [{text: fixed}]});
    assert.deepEqual(rulesOf(await session.diagnostics(uri, (d) => d.length === left.length)), [...left], title);
  }
  assert.equal(await stop(session), 0);
});

test('a byte order mark handed over with the text is counted where the editor counts it', async () => {
  const text = '\uFEFFFeature: A  \n\n  Scenario: B  \n    Given x\n';
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': text});
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  // Read from disk, the mark is no character of the first line.
  const closed = await session.diagnostics(uri, (d) => d.length === 2);
  assert.deepEqual(closed.map((d) => d.range), [
    {start: {line: 0, character: 10}, end: {line: 0, character: 12}},
    {start: {line: 2, character: 13}, end: {line: 2, character: 15}},
  ]);

  // Handed over by the editor, it is the first one, and the spaces are one further along.
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const open = await session.diagnostics(uri, (d) => d[0]?.range.start.character === 11);
  assert.deepEqual(open.map((d) => d.range), [
    {start: {line: 0, character: 11}, end: {line: 0, character: 13}},
    {start: {line: 2, character: 13}, end: {line: 2, character: 15}},
  ]);

  const actions = (await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: open[0]!.range,
    context: {diagnostics: [open[0]]},
  })) as CodeAction[];
  assert.deepEqual(
    actions.map((action) => [action.title, action.edit.changes[uri]]),
    [
      ['Remove the trailing spaces', [{range: {start: {line: 0, character: 11}, end: {line: 0, character: 13}}, newText: ''}]],
      // After the mark, not in front of it.
      ['Disable no-trailing-spaces for this line', [{range: {start: {line: 0, character: 1}, end: {line: 0, character: 1}}, newText: '# gurkencheck-disable-next-line no-trailing-spaces\n'}]],
      ['Disable no-trailing-spaces for this file', [{range: {start: {line: 0, character: 1}, end: {line: 0, character: 1}}, newText: '# gurkencheck-disable-file no-trailing-spaces\n'}]],
    ],
  );
  assert.equal(await stop(session), 0);
});

test('no quick fix is offered for findings older than the text', async () => {
  const text = 'Feature: A\n\n  Scenario: B\n    Given x  \n';
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': text});
  // Slow to check, so that there is a moment between a change and the check of it.
  const session = await start(root, {settleMs: 200});
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const [stale] = await session.diagnostics(uri, (d) => d.length === 1);
  const ask = (diagnostic: Diagnostic): Promise<CodeAction[]> =>
    session.client.request('textDocument/codeAction', {textDocument: {uri}, range: diagnostic.range, context: {diagnostics: [diagnostic]}});
  assert.equal((await ask(stale!)).length, 3);

  // Two lines put in front, and the fix asked for at once with the finding as it was shown.
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: `# one\n# two\n${text}`}]});
  assert.deepEqual(await ask(stale!), []);

  // Checked again, the finding is on its new line, and so is the fix.
  const [moved] = await session.diagnostics(uri, (d) => d[0]?.range.start.line === 5);
  const actions = await ask(moved!);
  assert.deepEqual(actions[0]!.edit.changes[uri]![0]!.range, {start: {line: 5, character: 11}, end: {line: 5, character: 13}});
  assert.equal(await stop(session), 0);
});

test('no offer to switch off for one line what is about the whole file', async () => {
  // Both rules report line 1 wherever a comment is put, so a directive
  // above it would be line 1 itself and cover nothing.
  const root = project({'.gurkencheckrc': '{"no-files-without-scenarios": "on", "no-empty-file": "on"}'});
  const session = await start(root);
  for (const [name, text, rule] of [
    ['started.feature', 'Feature: only a title so far\n', 'no-files-without-scenarios'],
    ['empty.feature', '', 'no-empty-file'],
  ] as const) {
    const uri = uriOf(root, name);
    session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
    const diagnostics = await session.diagnostics(uri, (d) => d.length === 1);
    assert.equal(diagnostics[0]!.code, rule);
    const actions = (await session.client.request('textDocument/codeAction', {
      textDocument: {uri},
      range: diagnostics[0]!.range,
      context: {diagnostics},
    })) as CodeAction[];
    assert.deepEqual(
      actions.map((action) => action.title),
      [`Disable ${rule} for this file`],
    );

    // And the one offered does what it says.
    const fixed = actions[0]!.edit.changes[uri]![0]!.newText + text;
    session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: fixed}]});
    await session.diagnostics(uri, (d) => d.length === 0);
  }
  assert.equal(await stop(session), 0);
});

test('no offer to switch off what the parser refuses', async () => {
  const text = 'Feature: A\n\n  Background:\n    Given x\n\n  Background:\n    Given y\n';
  const root = project({'.gurkencheckrc': '{}', 'a.feature': text});
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text}});
  const diagnostics = await session.diagnostics(uri, (d) => d.length > 0);
  assert.equal(diagnostics[0]!.code, 'up-to-one-background-per-file');
  const actions = await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: diagnostics[0]!.range,
    context: {diagnostics},
  });
  assert.deepEqual(actions, []);
  assert.equal(await stop(session), 0);
});

test('a missing new line at the end is added, in the line endings the file uses', async () => {
  const text = 'Feature: A\r\n\r\n  Scenario: B\r\n    Given x';
  const root = project({'.gurkencheckrc': '{"new-line-at-eof": ["on", "yes"]}', 'a.feature': text});
  const session = await start(root);
  const uri = uriOf(root, 'a.feature');
  const [diagnostic] = await session.diagnostics(uri, (d) => d.length === 1);
  const actions = (await session.client.request('textDocument/codeAction', {
    textDocument: {uri},
    range: diagnostic!.range,
    context: {diagnostics: [diagnostic]},
  })) as CodeAction[];
  assert.deepEqual(actions[0]!.edit.changes[uri], [{range: {start: {line: 3, character: 11}, end: {line: 3, character: 11}}, newText: '\r\n'}]);
  assert.equal(await stop(session), 0);
});

test('exit without a shutdown first exits 1, as the protocol asks', async () => {
  const root = project({'a.feature': CLEAN});
  const session = await start(root);
  session.client.notify('exit');
  assert.equal(await session.exit, 1);
});

test('gurkencheck lsp speaks the protocol on stdout, and a rule that logs does not break it', async () => {
  const root = project({
    'rules/noisy.mjs': `export default {
  name: 'noisy',
  run() {
    console.log('chatter');
    console.dir({via: 'dir'});
    console.dirxml('via dirxml');
    console.table([{via: 'table'}]);
    process.stdout.write('via stdout\\n');
    return [];
  },
};
`,
    '.gurkencheckrc': '{"noisy": "on", "no-trailing-spaces": "on"}',
    'a.feature': 'Feature: A \n',
  });
  const child = spawn(process.execPath, [path.join(startedIn, 'src/main.ts'), 'lsp', '--stdio', '--rulesdir', 'rules'], {cwd: root});
  const client = new Connection(child.stdout, child.stdin);
  const problems: string[] = [];
  client.onProblem = (message) => problems.push(message);
  let stdout = '';
  child.stdout.on('data', (chunk) => (stdout += chunk));
  let stderr = '';
  child.stderr.on('data', (chunk) => (stderr += chunk));
  const published = new Promise<PublishDiagnosticsParams>((resolve) => {
    client.onNotification('textDocument/publishDiagnostics', (raw) => resolve(raw as PublishDiagnosticsParams));
  });
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));

  await client.request('initialize', {rootUri: pathToFileURL(root).href, capabilities: {}});
  client.notify('initialized', {});
  const {diagnostics} = await published;
  assert.deepEqual(rulesOf(diagnostics), ['no-trailing-spaces']);
  await client.request('shutdown');
  client.notify('exit');
  assert.equal(await exited, 0);
  // Whatever way the rule printed, it went to standard error, and standard
  // output held nothing but messages.
  for (const printed of ['chatter', "via: 'dir'", 'via dirxml', 'table', 'via stdout']) {
    assert.ok(stderr.includes(printed), `${printed} on standard error`);
    assert.ok(!stdout.includes(printed), `${printed} not on standard output`);
  }
  assert.deepEqual(problems, []);
});

test('a server told to exit is gone, even with a rule that keeps a timer running', async () => {
  const root = project({
    'rules/ticking.mjs': "setInterval(() => {}, 1000);\nexport default {name: 'ticking', run: () => []};\n",
    '.gurkencheckrc': '{"ticking": "on"}',
    'a.feature': 'Feature: A\n',
  });
  const child = spawn(process.execPath, [path.join(startedIn, 'src/main.ts'), 'lsp', '--stdio', '--rulesdir', 'rules'], {cwd: root});
  const client = new Connection(child.stdout, child.stdin);
  const exited = new Promise<number | null>((resolve) => child.on('exit', resolve));
  try {
    await client.request('initialize', {rootUri: pathToFileURL(root).href, capabilities: {}});
    client.notify('initialized', {});
    assert.equal(await client.request('shutdown'), null);
    const told = Date.now();
    client.notify('exit');
    const code = await Promise.race([exited, new Promise<string>((resolve) => setTimeout(() => resolve('still running'), 10_000))]);
    assert.equal(code, 0);
    assert.ok(Date.now() - told < 5000, 'gone at once, not when the timer lets it');
  } finally {
    child.kill('SIGKILL');
  }
});

test('a directory called lsp is checked as ./lsp, and lsp alone says that it is the language server', async () => {
  const root = project({'lsp/bad.feature': 'Feature:\n', '.gurkencheckrc': '{"no-unnamed-features": "on"}'});
  const run = (...args: string[]): Promise<{code: number | null; stdout: string; stderr: string}> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [path.join(startedIn, 'src/main.ts'), ...args], {cwd: root});
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      child.on('exit', (code) => resolve({code, stdout, stderr}));
      // No editor on the other end.
      child.stdin.end();
    });

  const named = await run('./lsp');
  assert.equal(named.code, 1);
  assert.match(named.stdout, /Missing Feature name/u);

  const alone = await run('lsp');
  assert.equal(alone.stdout, '');
  assert.match(alone.stderr, /Running as a language server.*To check the directory "lsp", name it "\.\/lsp"\./su);

  // What an editor runs says nothing.
  const served = await run('lsp', '--stdio');
  assert.equal(served.stderr, '');
});

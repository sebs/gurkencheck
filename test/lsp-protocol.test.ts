/**
 * What the language server does with a client that does not keep to the
 * protocol: frames that are wrong, messages that are not ones, requests out
 * of turn. None of it is what an editor sends on a good day, and none of it
 * may leave the server unable to hear the next thing said.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {PassThrough} from 'node:stream';
import {afterEach, test} from 'node:test';
import {pathToFileURL} from 'node:url';
import {Connection, frame} from '../src/lsp/connection.ts';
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
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-protocol-')));
  projects.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

/** A server in this process, a client talking to it, and the stream to write to it by hand. */
interface Served {
  client: Connection;
  raw: PassThrough;
  exit: Promise<number>;
  /** Every notification the server sent, as `[method, params]`. */
  told: [string, unknown][];
  root: string;
}

function served(root: string, options: ServerOptions = {}): Served {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const client = new Connection(toClient, toServer);
  const told: [string, unknown][] = [];
  for (const method of ['textDocument/publishDiagnostics', 'window/showMessage', 'window/logMessage']) {
    client.onNotification(method, (params) => told.push([method, params]));
  }
  client.onRequest('client/registerCapability', () => null);
  client.onRequest('client/unregisterCapability', () => null);
  const exit = serve(new Connection(toServer, toClient), {settleMs: 5, ...options});
  return {client, raw: toServer, exit, told, root};
}

/** The same, initialized for a folder as an editor would. */
async function started(root: string, options: ServerOptions = {}): Promise<Served> {
  const session = served(root, options);
  await session.client.request('initialize', {rootUri: pathToFileURL(root).href, capabilities: {}});
  session.client.notify('initialized', {});
  return session;
}

const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** One end, with the bytes to it written by hand and the messages from it read back. */
function end(): {connection: Connection; input: PassThrough; sent: {id?: number | string | null; method?: string; result?: unknown; error?: {code: number; message: string}}[]; problems: string[]} {
  const input = new PassThrough();
  const output = new PassThrough();
  const connection = new Connection(input, output);
  const sent: {id?: number | string | null; method?: string; result?: unknown; error?: {code: number; message: string}}[] = [];
  const problems: string[] = [];
  connection.onProblem = (message) => problems.push(message);
  output.on('data', (chunk: Buffer) => {
    // One frame a write, as the connection writes them.
    sent.push(JSON.parse(chunk.toString('utf8').split('\r\n\r\n')[1]!) as (typeof sent)[number]);
  });
  return {connection, input, sent, problems};
}

test('a reply with a null error next to its result is an answer', async () => {
  const {connection, input, sent} = end();
  const answer = connection.request('client/registerCapability', {});
  await turn();
  input.write(frame({jsonrpc: '2.0', id: sent[0]!.id, result: null, error: null}));
  assert.equal(await answer, null);
});

const note = (text: string): Buffer => frame({jsonrpc: '2.0', method: 'note', params: text});

/** What a connection hears of the bytes given, and what it says about them. */
async function heard(...chunks: (Buffer | string)[]): Promise<{notes: unknown[]; problems: string[]}> {
  const {connection, input, problems} = end();
  const notes: unknown[] = [];
  connection.onNotification('note', (params) => notes.push(params));
  for (const chunk of chunks) {
    input.write(chunk);
    await turn();
  }
  return {notes, problems};
}

test('a length counted in characters costs that message, and not the ones after it', async () => {
  const body = JSON.stringify({jsonrpc: '2.0', method: 'note', params: 'Prüfung'});
  // One byte short: the ü is two.
  const {notes, problems} = await heard(`Content-Length: ${body.length}\r\n\r\n${body}`, note('second'), note('third'));
  assert.deepEqual(notes, ['second', 'third']);
  assert.match(problems.join('\n'), /not JSON/u);
  assert.match(problems.join('\n'), /Passed over 1 bytes/u);
});

for (const [what, header] of [
  ['no length', 'Content-Type: application/vscode-jsonrpc\r\n\r\n'],
  ['a negative length', 'Content-Length: -5\r\n\r\n'],
  ['a length that is no number', 'Content-Length: many\r\n\r\n'],
  ['a length with a fraction', 'Content-Length: 44.0\r\n\r\n'],
  ['a length beyond any message', 'Content-Length: 99999999999\r\n\r\n'],
] as const) {
  test(`a header with ${what} is passed over, and the next message is heard`, async () => {
    const {notes} = await heard(`${header}{"jsonrpc":"2.0","method":"note","params":"lost"}`, note('second'));
    assert.deepEqual(notes, ['second']);
  });
}

test('a length that is too big does not take the next message with it', async () => {
  const body = JSON.stringify({jsonrpc: '2.0', method: 'note', params: 'first'});
  const {notes, problems} = await heard(`Content-Length: ${body.length + 500}\r\n\r\n${body}`, note('second'));
  // The first is all there, whatever its header says.
  assert.deepEqual(notes, ['first', 'second']);
  assert.match(problems.join('\n'), /gave its length as \d+ bytes, and the next message starts after \d+/u);
});

test('bytes in front of a header are passed over: a byte order mark, text, the rest of a body', async () => {
  const {notes, problems} = await heard(
    Buffer.concat([Buffer.from('\uFEFF', 'utf8'), note('after a mark')]),
    Buffer.concat([Buffer.from('}}stray', 'utf8'), note('after text')]),
  );
  assert.deepEqual(notes, ['after a mark', 'after text']);
  assert.equal(problems.length, 2);
});

test('header lines ending in a bare line feed are read', async () => {
  const body = JSON.stringify({jsonrpc: '2.0', method: 'note', params: 'bare'});
  const {notes, problems} = await heard(`Content-Length: ${Buffer.byteLength(body)}\n\n${body}`, note('second'));
  assert.deepEqual(notes, ['bare', 'second']);
  assert.deepEqual(problems, []);
});

test('other header lines, before or after the length, are no problem', async () => {
  const body = JSON.stringify({jsonrpc: '2.0', method: 'note', params: 'typed'});
  const length = `Content-Length: ${Buffer.byteLength(body)}\r\n`;
  const type = 'Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n';
  const {notes, problems} = await heard(`${type}${length}\r\n${body}`, `${length}${type}\r\n${body}`, `content-length:${Buffer.byteLength(body)}\r\n\r\n${body}`);
  assert.deepEqual(notes, ['typed', 'typed', 'typed']);
  assert.deepEqual(problems, []);
});

test('a bad frame arriving a byte at a time is still only that frame', async () => {
  const bytes = Buffer.concat([Buffer.from('Content-Length: x\r\n\r\n{"lost":true}', 'utf8'), note('grüße 😀'), note('last')]);
  const {notes} = await heard(...[...bytes].map((byte) => Buffer.from([byte])));
  assert.deepEqual(notes, ['grüße 😀', 'last']);
});

test('a large message is not cut where its text happens to name a header', async () => {
  const text = `${'x'.repeat(100_000)} Content-Length: 5 and so on`;
  const big = note(text);
  const {notes, problems} = await heard(big.subarray(0, 50_000), big.subarray(50_000, 100_500), big.subarray(100_500), note('next'));
  assert.deepEqual(notes, [text, 'next']);
  assert.deepEqual(problems, []);
});

test('a server that was sent a bad frame still answers, and still exits when told to', async () => {
  const session = await started(project({'a.feature': 'Feature: A\n'}));
  session.raw.write('Content-Length: 12\r\n\r\n{"jsonrpc":"2.0","method":"textDocument/didOpen","params":{}}');
  assert.equal(await session.client.request('shutdown'), null);
  session.client.notify('exit');
  assert.equal(await session.exit, 0);
  assert.ok(session.told.some(([method, params]) => method === 'window/logMessage' && /not JSON|Passed over/u.test((params as {message: string}).message)));
});

/** The error a request is refused with, as `code`. */
async function refusal(request: Promise<unknown>): Promise<number | undefined> {
  try {
    await request;
    return undefined;
  } catch (thrown) {
    return (thrown as {code?: number}).code;
  }
}

test('before initialize every request is refused as such, and notifications are dropped', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n'});
  const session = served(root);
  assert.equal(await refusal(session.client.request('shutdown')), -32002);
  assert.equal(await refusal(session.client.request('textDocument/codeAction', {})), -32002);
  assert.equal(await refusal(session.client.request('no/such/method')), -32002);
  session.client.notify('initialized', {});
  session.client.notify('textDocument/didOpen', {
    textDocument: {uri: pathToFileURL(path.join(root, 'a.feature')).href, version: 1, text: 'Feature: A \n'},
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(session.told, []);

  // And the session can still begin, as if nothing had been said.
  await session.client.request('initialize', {rootUri: pathToFileURL(root).href, capabilities: {}});
  session.client.notify('exit');
  assert.equal(await session.exit, 1);
});

test('a second initialize is refused, and the server stays in its folder', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n'});
  const elsewhere = project({'b.feature': 'Feature: B\n'});
  const session = await started(root);
  assert.equal(await refusal(session.client.request('initialize', {rootUri: pathToFileURL(elsewhere).href, capabilities: {}})), -32600);
  assert.equal(process.cwd(), root);
  assert.equal(await session.client.request('shutdown'), null);
  session.client.notify('exit');
  assert.equal(await session.exit, 0);
});

test('after shutdown requests are refused, and nothing more is published', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n'});
  const session = await started(root);
  const uri = pathToFileURL(path.join(root, 'a.feature')).href;
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: A \n'}});
  assert.equal(await session.client.request('shutdown'), null);
  const before = session.told.length;

  assert.equal(await refusal(session.client.request('shutdown')), -32600);
  assert.equal(await refusal(session.client.request('textDocument/codeAction', {})), -32600);
  assert.equal(await refusal(session.client.request('initialize', {})), -32600);
  session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: 'Feature: A  \n'}]});
  session.client.notify('textDocument/didSave', {textDocument: {uri}});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(session.told.length, before);

  session.client.notify('exit');
  assert.equal(await session.exit, 0);
});

test('what is neither a request, a notification nor an answer is answered as not a request', async () => {
  const {input, sent, problems} = end();
  for (const body of ['[{"jsonrpc":"2.0","id":1,"method":"a"}]', '{}', '{"jsonrpc":"2.0","id":7}', '{"jsonrpc":"2.0","id":"x","method":5}', '5', 'null']) {
    input.write(`Content-Length: ${body.length}\r\n\r\n${body}`);
  }
  // An answer to nothing asked is still passed over without a word.
  input.write(frame({jsonrpc: '2.0', id: 99, result: null}));
  input.write(frame({jsonrpc: '2.0', id: null, error: {code: -32700, message: 'Not JSON'}}));
  await turn();
  assert.deepEqual(
    sent.map((message) => [message.id, message.error?.code]),
    [[null, -32600], [null, -32600], [7, -32600], ['x', -32600], [null, -32600], [null, -32600]],
  );
  assert.equal(problems.length, 6);
});

test('parameters of the wrong shape are refused as such, not as a failure of the server', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n'});
  const session = served(root);
  assert.equal(await refusal(session.client.request('initialize', {rootUri: 5})), -32602);
  assert.equal(await refusal(session.client.request('initialize', [])), -32602);
  assert.equal(await refusal(session.client.request('initialize', {workspaceFolders: ['here']})), -32602);
  // Refused, so not begun: the session can still be.
  await session.client.request('initialize', {rootUri: pathToFileURL(root).href, capabilities: {}});
  session.client.notify('initialized', {});

  const uri = pathToFileURL(path.join(root, 'a.feature')).href;
  for (const params of [{}, {textDocument: {uri}}, {textDocument: {uri}, context: {}}, {textDocument: {uri}, context: {diagnostics: [], only: 'quickfix'}}, {textDocument: {}, context: {diagnostics: []}}]) {
    assert.equal(await refusal(session.client.request('textDocument/codeAction', params)), -32602, JSON.stringify(params));
  }
  // Diagnostics the server never sent, or that are none, match nothing.
  assert.deepEqual(await session.client.request('textDocument/codeAction', {textDocument: {uri}, context: {diagnostics: [null, {}, {code: 'x'}], only: null}}), []);
  assert.ok(!session.told.some(([method, params]) => method === 'window/logMessage' && /failed/u.test((params as {message: string}).message)));
  assert.equal(await session.client.request('shutdown'), null);
  session.client.notify('exit');
  assert.equal(await session.exit, 0);
});

test('a document opened with no text is not taken in, and the workspace is still checked', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A \n', 'b.feature': 'Feature: B\n'});
  const session = await started(root);
  const a = pathToFileURL(path.join(root, 'a.feature')).href;
  const b = pathToFileURL(path.join(root, 'b.feature')).href;
  session.client.notify('textDocument/didOpen', {textDocument: {uri: b, version: 1}});
  session.client.notify('textDocument/didOpen', {textDocument: {uri: b, version: 1, text: 5}});
  session.client.notify('textDocument/didOpen', {textDocument: {uri: b, version: 'one', text: 'Feature: B \n'}});
  session.client.notify('textDocument/didChange', {textDocument: {uri: a, version: 'x'}, contentChanges: [{text: 'Feature: A\n'}]});
  session.client.notify('textDocument/didChange', {textDocument: {uri: a, version: 2}, contentChanges: 'Feature: A\n'});
  session.client.notify('textDocument/didSave', {textDocument: {uri: a}});
  await new Promise((resolve) => setTimeout(resolve, 150));

  const published = session.told.filter(([method]) => method === 'textDocument/publishDiagnostics').map(([, params]) => params as {uri: string; diagnostics: unknown[]});
  // b.feature is as it is on disk, and the run over the workspace went through.
  assert.equal(published.findLast((params) => params.uri === a)?.diagnostics.length, 1);
  assert.equal(published.findLast((params) => params.uri === b)?.diagnostics.length ?? 0, 0);
  const logged = session.told.filter(([method]) => method === 'window/logMessage').map(([, params]) => (params as {message: string}).message);
  assert.equal(logged.filter((message) => /^Ignored a textDocument\/did(?:Open|Change) that does not name its document/u.test(message)).length, 5);
  assert.ok(!logged.some((message) => /failed/u.test(message)));
  assert.equal(await session.client.request('shutdown'), null);
  session.client.notify('exit');
  assert.equal(await session.exit, 0);
});

/** What the server said and showed, a moment after being started for a folder named this way. */
async function startedFor(rootUri: string | null): Promise<{shown: string[]; published: string[]; session: Served}> {
  const session = served(process.cwd());
  await session.client.request('initialize', {rootUri, capabilities: {}});
  session.client.notify('initialized', {});
  await new Promise((resolve) => setTimeout(resolve, 150));
  return {
    shown: session.told.filter(([method]) => method === 'window/showMessage').map(([, params]) => (params as {message: string}).message),
    published: session.told.filter(([method]) => method === 'textDocument/publishDiagnostics').map(([, params]) => (params as {uri: string}).uri),
    session,
  };
}

test('a folder that cannot be served is said, and the directory the server was started in is not checked in its place', async () => {
  // Where the server is started: a project with something to find.
  const startedInProject = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'here.feature': 'Feature: Here \n', 'a-file': ''});
  for (const [rootUri, said] of [
    [pathToFileURL(path.join(startedInProject, 'no-such-folder')).href, /cannot be used, so nothing is checked: ENOENT/u],
    [pathToFileURL(path.join(startedInProject, 'a-file')).href, /cannot be used, so nothing is checked: ENOTDIR/u],
    ['vscode-remote://ssh-remote+host/home/me/project', /is not a folder on this machine, so nothing is checked/u],
  ] as const) {
    process.chdir(startedInProject);
    const {shown, published, session} = await startedFor(rootUri);
    assert.equal(shown.length, 1, rootUri);
    assert.match(shown[0]!, said);
    assert.deepEqual(published, [], rootUri);
    // An open document is not checked either.
    const uri = pathToFileURL(path.join(startedInProject, 'here.feature')).href;
    session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: Here \n'}});
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.ok(!session.told.some(([method]) => method === 'textDocument/publishDiagnostics'));
    session.client.notify('exit');
    await session.exit;
  }
});

test('a folder named with the scheme in capitals is served, and with no folder named the directory the server is in', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'here.feature': 'Feature: Here \n'});
  const elsewhere = project({});
  for (const [startIn, rootUri] of [
    [elsewhere, pathToFileURL(root).href.replace(/^file:/u, 'FILE:')],
    [root, null],
  ] as const) {
    process.chdir(startIn);
    const {shown, published, session} = await startedFor(rootUri);
    assert.deepEqual(shown, []);
    assert.deepEqual(published, [pathToFileURL(path.join(root, 'here.feature')).href]);
    session.client.notify('exit');
    await session.exit;
  }
});

test('an open feature file that is not checked is said in the log, once', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-trailing-spaces": "on"}',
    '.gurkencheckignore': 'legacy\n',
    'legacy/old.feature': 'Feature: Old \n',
    '.hidden/h.feature': 'Feature: H \n',
    'a.feature': 'Feature: A \n',
  });
  const outside = project({'o.feature': 'Feature: O \n'});
  const session = await started(root);
  const logged = (): string[] =>
    session.told.filter(([method]) => method === 'window/logMessage').map(([, params]) => (params as {message: string}).message);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(logged(), []);

  for (const file of [path.join(root, 'legacy/old.feature'), path.join(root, '.hidden/h.feature'), path.join(outside, 'o.feature'), path.join(root, 'a.feature')]) {
    const uri = pathToFileURL(file).href;
    session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: X \n'}});
    session.client.notify('textDocument/didChange', {textDocument: {uri, version: 2}, contentChanges: [{text: 'Feature: X  \n'}]});
  }
  session.client.notify('textDocument/didSave', {textDocument: {uri: pathToFileURL(path.join(root, 'a.feature')).href}});
  await new Promise((resolve) => setTimeout(resolve, 200));
  // One line for each of the three, none for the file that is checked.
  assert.deepEqual(
    logged().map((message) => /^"(.*)" is open but not checked/u.exec(message)?.[1]).sort(),
    [path.join(root, '.hidden/h.feature'), path.join(root, 'legacy/old.feature'), path.join(outside, 'o.feature')].sort(),
  );
  session.client.notify('exit');
  await session.exit;
});

test('a client that never answers the request to watch files still has its workspace checked', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A\n'});
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  const client = new Connection(toClient, toServer);
  const published: {uri: string; diagnostics: unknown[]}[] = [];
  client.onNotification('textDocument/publishDiagnostics', (params) => published.push(params as (typeof published)[number]));
  client.onRequest('client/registerCapability', () => new Promise(() => {}));
  const exit = serve(new Connection(toServer, toClient), {settleMs: 5});
  await client.request('initialize', {
    rootUri: pathToFileURL(root).href,
    capabilities: {workspace: {didChangeWatchedFiles: {dynamicRegistration: true}}},
  });
  client.notify('initialized', {});
  await new Promise((resolve) => setTimeout(resolve, 100));

  fs.writeFileSync(path.join(root, 'a.feature'), 'Feature: A \n');
  client.notify('workspace/didChangeWatchedFiles', {changes: []});
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.equal(published.at(-1)?.diagnostics.length, 1);
  client.notify('exit');
  await exit;
});

test('a file made a moment before it is opened is checked, and not said to be skipped', async () => {
  const root = project({'.gurkencheckrc': '{"no-trailing-spaces": "on"}', 'a.feature': 'Feature: A\n'});
  const session = await started(root);
  await new Promise((resolve) => setTimeout(resolve, 100));

  // On disk, and opened before any search has seen it: a file renamed in the editor.
  const made = path.join(root, 'renamed.feature');
  fs.writeFileSync(made, 'Feature: Renamed \n');
  const uri = pathToFileURL(made).href;
  session.client.notify('textDocument/didOpen', {textDocument: {uri, version: 1, text: 'Feature: Renamed \n'}});
  await new Promise((resolve) => setTimeout(resolve, 150));

  const published = session.told.filter(([method]) => method === 'textDocument/publishDiagnostics').map(([, params]) => params as {uri: string; diagnostics: unknown[]});
  assert.equal(published.findLast((params) => params.uri === uri)?.diagnostics.length, 1);
  assert.deepEqual(session.told.filter(([method]) => method === 'window/logMessage'), []);
  session.client.notify('exit');
  await session.exit;
});

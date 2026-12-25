/**
 * The VS Code extension's client, run as the editor runs it - against a
 * real server, in a folder on disk - with a stand-in for the editor itself.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {afterEach, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {activate} from '../src/vscode/client.ts';
import type {Client, ClientOptions} from '../src/vscode/client.ts';
import {fakeVscode} from './vscode/fake-vscode.ts';
import type {FakeVscode} from './vscode/fake-vscode.ts';

const FIXTURES = fileURLToPath(new URL('./vscode/', import.meta.url));
const running: Client[] = [];
const projects: string[] = [];

afterEach(async () => {
  await Promise.all(running.splice(0).map((client) => client.deactivate()));
  for (const project of projects.splice(0)) {
    fs.rmSync(project, {recursive: true, force: true});
  }
});

/** A folder on disk: file name to content. Named by where it really is. */
function project(files: Record<string, string>): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-vscode-')));
  projects.push(root);
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), {recursive: true});
    fs.writeFileSync(path.join(root, name), content);
  }
  return root;
}

/** The extension, started in an editor that has these folders open. */
function editor(folders: readonly string[], options?: ClientOptions): FakeVscode {
  const fake = fakeVscode(folders);
  running.push(activate(fake.api, fake.context, options));
  return fake;
}

const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

// Generous: a server started from the sources takes most of a second, and
// the tests of other files run at the same time.
async function until(what: string, holds: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!holds()) {
    if (Date.now() > deadline) {
      throw new Error(`Waited ${ms} ms for ${what}`);
    }
    await pause(10);
  }
}

const TRAILING = '{"no-trailing-spaces": "on"}';

test('the findings of a folder are shown, files nobody opened included, and nothing is said when it stops', async () => {
  const root = project({'.gurkencheckrc': TRAILING, 'features/a.feature': 'Feature: A \n'});
  const fake = editor([root]);
  await until('the findings', () => Object.keys(fake.findings()).length === 1);
  assert.deepEqual(fake.findings(), {[path.join(root, 'features/a.feature')]: ['0 no-trailing-spaces']});

  await running.pop()!.deactivate();
  assert.deepEqual(fake.errors, []);
});

test('a server that cannot start is said in a message, once, naming the folder', async () => {
  const root = project({'a.feature': 'Feature: A \n'});
  const fake = editor([root], {server: path.join(FIXTURES, 'dies-at-once.mjs')});
  await until('the message', () => fake.errors.length === 1);
  await until('both reasons in the output', () => /did not start[\s\S]*stopped \(exit code 1\)|stopped \(exit code 1\)[\s\S]*did not start/u.test(fake.output.join('')));
  // Two things went wrong - no answer, then the exit - and one message says so.
  assert.equal(fake.errors.length, 1);
  assert.equal(
    fake.errors[0]!.message,
    `gurkencheck is not running for "${path.basename(root)}", so its feature files are not checked. The Output panel says why.`,
  );
  assert.deepEqual(fake.errors[0]!.items, ['Restart', 'Show Output']);
  assert.match(fake.output.join(''), /Cannot find package '@cucumber\/gherkin'/u);

  fake.errors[0]!.choose('Show Output');
  await until('the output channel to be shown', () => fake.revealed === 1);
});

test('Restart on that message starts the server again, and a second failure is said again', async () => {
  const root = project({'a.feature': 'Feature: A \n'});
  const fake = editor([root], {server: path.join(FIXTURES, 'dies-at-once.mjs')});
  await until('the message', () => fake.errors.length === 1);
  fake.errors[0]!.choose('Restart');
  await until('the message of the second start', () => fake.errors.length === 2);
});

test('a server that dies while running is said, and Restart brings the findings back', async () => {
  const root = project({'.gurkencheckrc': TRAILING, 'a.feature': 'Feature: A \n'});
  const fake = editor([root], {server: path.join(FIXTURES, 'dies-on-demand.mjs')});
  await until('the findings', () => Object.keys(fake.findings()).length === 1);

  fs.writeFileSync(path.join(root, 'die'), '');
  await until('the message', () => fake.errors.length === 1);
  assert.deepEqual(fake.findings(), {});
  assert.match(fake.output.join(''), /The server for ".*" stopped \(exit code 7\)/u);

  fs.rmSync(path.join(root, 'die'));
  fake.errors[0]!.choose('Restart');
  await until('the findings to come back', () => Object.keys(fake.findings()).length === 1);
  assert.equal(fake.errors.length, 1);
});

test('a folder inside another open folder is checked by its own server only', async () => {
  const both = 'Feature: A \n\n  Scenario:\n    Given x\n';
  const outer = project({
    '.gurkencheckrc': TRAILING,
    'o.feature': both,
    'inner/.gurkencheckrc': '{"no-unnamed-scenarios": "on"}',
    'inner/i.feature': both,
  });
  const inner = path.join(outer, 'inner');
  const o = path.join(outer, 'o.feature');
  const i = path.join(inner, 'i.feature');
  const fake = editor([outer, inner]);
  await until('both files', () => Object.keys(fake.findings()).length === 2);
  assert.deepEqual(fake.findings(), {[o]: ['0 no-trailing-spaces'], [i]: ['2 no-unnamed-scenarios']});

  // An unsaved change in the inner folder, then the outer folder's server
  // going over everything below it again - the inner folder included.
  const document = fake.open(i);
  fake.change(document, `${both}\n  Scenario:\n    Given y\n`);
  await until('the unsaved change', () => fake.findings()[i]?.length === 2);
  fs.writeFileSync(o, `${both}\n  Scenario: B \n    Given y\n`);
  fake.onDisk('changed', o);
  await until('the outer folder checked again', () => fake.findings()[o]?.length === 2);
  await pause(100);
  assert.deepEqual(fake.findings()[i], ['2 no-unnamed-scenarios', '5 no-unnamed-scenarios']);

  // The inner folder closed: its files are the outer folder's now, with
  // that folder's rules - and the document still open is read as it stands.
  fake.removeFolder(inner);
  await until('the outer rules on the inner file', () => fake.findings()[i]?.[0] === '0 no-trailing-spaces');
  assert.deepEqual(fake.findings()[i], ['0 no-trailing-spaces']);
  fake.change(document, `${both}\n  Scenario: C \n    Given y\n`);
  await until('the open document checked by the outer server', () => fake.findings()[i]?.length === 2);

  // And opened again.
  fake.addFolder(inner);
  await until('the inner rules again', () => fake.findings()[i]?.[0] === '2 no-unnamed-scenarios');
  await pause(100);
  assert.deepEqual(fake.findings()[i], ['2 no-unnamed-scenarios']);
  assert.deepEqual(fake.errors, []);
});

const NO_LOREM = `export default {
  name: 'no-lorem',
  run: (feature) => (feature?.name.includes('lorem') ? [{message: 'Placeholder text', line: feature.location.line}] : []),
};
`;

test('a project with custom rules is checked once the folder says where they are', async () => {
  const root = project({
    '.gurkencheckrc': '{"no-lorem": "on", "no-trailing-spaces": "on"}',
    'rules/no-lorem.mjs': NO_LOREM,
    'a.feature': 'Feature: lorem ipsum \n',
  });
  const a = path.join(root, 'a.feature');
  const fake = editor([root]);
  // Without the setting, the configuration names a rule that does not exist.
  await until('the refusal', () => fake.errors.some((shown) => /Rule "no-lorem" does not exist/u.test(shown.message)));
  assert.deepEqual(fake.findings(), {});

  // Set, the server is started again with it.
  fake.configure({'gurkencheck.rulesdir': ['rules']}, root);
  await until('the findings', () => fake.findings()[a]?.length === 2);
  assert.deepEqual(fake.findings()[a]?.sort(), ['0 no-lorem', '0 no-trailing-spaces']);

  // And taken away again, it is as before.
  fake.configure({}, root);
  await until('the findings to go', () => Object.keys(fake.findings()).length === 0);
});

test('the other options of the command line are settings too, each folder with its own', async () => {
  const one = project({
    '.gurkencheckrc': TRAILING,
    'other.json': '{"no-unnamed-scenarios": "on"}',
    'a.feature': 'Feature: A \n\n  Scenario:\n    Given x\n',
    'legacy/old.feature': 'Feature: Old \n\n  Scenario:\n    Given x\n',
  });
  const two = project({
    '.gurkencheckrc': '{"no-unnamed-scenarios": "on"}',
    'b.feature': 'Funktionalität: B\n\n  Szenario:\n    Angenommen x\n',
  });
  const fake = editor([one, two]);
  await until('the files as the folders have them', () => Object.keys(fake.findings()).length === 3);
  assert.deepEqual(fake.findings()[path.join(one, 'legacy/old.feature')], ['0 no-trailing-spaces']);
  // German read as English is no feature at all.
  assert.equal(fake.findings()[path.join(two, 'b.feature')]?.[0], '0 unexpected-error');

  fake.configure({'gurkencheck.config': 'other.json', 'gurkencheck.ignore': ['legacy', '-x']}, one);
  fake.configure({'gurkencheck.language': 'de'}, two);
  await until('the settings to be in force', () => fake.findings()[path.join(two, 'b.feature')]?.[0] === '2 no-unnamed-scenarios');
  await until('the other configuration', () => fake.findings()[path.join(one, 'a.feature')]?.[0] === '2 no-unnamed-scenarios');
  assert.deepEqual(fake.findings(), {
    [path.join(one, 'a.feature')]: ['2 no-unnamed-scenarios'],
    [path.join(two, 'b.feature')]: ['2 no-unnamed-scenarios'],
  });
});

test('a folder with no feature file has no server, and gets one with its first', async () => {
  const root = project({'.gurkencheckrc': TRAILING, 'README.md': 'No features yet.\n'});
  const fake = editor([root]);
  await pause(300);
  // Only the extension's own watch for a first feature file: a server asks for more.
  assert.deepEqual(fake.watching(), ['**/*.feature']);
  assert.deepEqual(fake.output, []);

  const first = path.join(root, 'features', 'first.feature');
  fs.mkdirSync(path.dirname(first));
  fs.writeFileSync(first, 'Feature: First \n');
  fake.onDisk('created', first);
  await until('the findings of the first feature file', () => fake.findings()[first]?.length === 1);
  // The server asks for its files to be watched once it has gone over them.
  await until('the watchers of the server', () => fake.watching().length > 1);
  assert.deepEqual(fake.errors, []);
});

test('opening a feature file starts the server of its folder too', async () => {
  const root = project({'.gurkencheckrc': TRAILING});
  const fake = editor([root]);
  await pause(100);
  // Written with nobody watching, and opened.
  const file = path.join(root, 'new.feature');
  fs.writeFileSync(file, 'Feature: New\n');
  const document = fake.open(file);
  fake.change(document, 'Feature: New \n');
  await until('the unsaved text to be checked', () => fake.findings()[file]?.length === 1);
});

test('a folder opened later is given a server if it has feature files, and not otherwise', async () => {
  const empty = project({'notes.txt': 'nothing to check\n'});
  const full = project({'.gurkencheckrc': TRAILING, 'a.feature': 'Feature: A \n'});
  const fake = editor([empty]);
  fake.addFolder(full);
  await until('the findings of the folder added', () => fake.findings()[path.join(full, 'a.feature')]?.length === 1);
  // One server, for the one folder with feature files: it asks for its
  // files to be watched once it has gone over them, and nobody else does.
  const servers = (): number =>
    fake.watching().filter((pattern) => typeof pattern !== 'string' && pattern.pattern === '**/*.feature').length;
  await until('the watchers of the server', () => servers() === 1);
  await pause(200);
  assert.equal(servers(), 1);
});

test('the extension stops cleanly when VS Code disposes of what it registered before its servers are gone', async () => {
  const root = project({'.gurkencheckrc': TRAILING, 'a.feature': 'Feature: A \n'});
  const fake = editor([root]);
  await until('the findings', () => Object.keys(fake.findings()).length === 1);

  // VS Code's order: deactivate is called, and what the extension
  // registered is disposed of at once, not when deactivate has settled.
  const uncaught: unknown[] = [];
  const note = (thrown: unknown): void => void uncaught.push(thrown);
  process.on('uncaughtException', note);
  try {
    const stopped = running.pop()!.deactivate();
    fake.dispose();
    const took = Date.now();
    await stopped;
    assert.ok(Date.now() - took < 4000, 'no waiting out a timeout');
    await pause(50);
    assert.deepEqual(uncaught, []);
  } finally {
    process.off('uncaughtException', note);
  }
});

test('stopping a server that goes before it has answered does not wait for good', async () => {
  const root = project({'a.feature': 'Feature: A\n'});
  const fake = editor([root], {server: path.join(FIXTURES, 'goes-when-asked-to-shut-down.mjs')});
  await pause(1500);
  const stopped = await Promise.race([running.pop()!.deactivate().then(() => 'stopped'), pause(8000).then(() => 'still waiting')]);
  assert.equal(stopped, 'stopped');
  assert.deepEqual(fake.errors, []);
});

test('what a server says names its folder where more than one is open', async () => {
  const broken = project({'.gurkencheckrc': '{"no-such-rule": "on"}', 'a.feature': 'Feature: A\n'});
  const fine = project({'.gurkencheckrc': TRAILING, 'legacy/.hidden.feature': '', 'b.feature': 'Feature: B\n'});
  const fake = editor([broken, fine]);
  await until('the refusal of the configuration', () => fake.errors.length === 1);
  const said = `[${path.basename(broken)}] gurkencheck: Error(s) in configuration file ".gurkencheckrc": Rule "no-such-rule" does not exist`;
  assert.equal(fake.errors[0]!.message, said);
  // And in the channel the two servers share.
  await until('the line in the output', () => fake.output.some((line) => line.startsWith(`[${path.basename(broken)}] Error(s) in configuration file`)));
});

test('with one folder open there is nothing to tell apart, and no name', async () => {
  const broken = project({'.gurkencheckrc': '{"no-such-rule": "on"}', 'a.feature': 'Feature: A\n'});
  const fake = editor([broken]);
  await until('the refusal of the configuration', () => fake.errors.length === 1);
  assert.equal(fake.errors[0]!.message, 'gurkencheck: Error(s) in configuration file ".gurkencheckrc": Rule "no-such-rule" does not exist');
});

test('a feature file in no folder of the workspace is said not to be checked, once', async () => {
  const root = project({'.gurkencheckrc': TRAILING, 'a.feature': 'Feature: A \n'});
  const elsewhere = project({'o.feature': 'Feature: O \n'});
  const outside = path.join(elsewhere, 'o.feature');
  const fake = editor([root]);
  await until('the findings of the folder', () => Object.keys(fake.findings()).length === 1);

  const document = fake.open(outside);
  fake.change(document, 'Feature: O  \n');
  fake.close(document);
  fake.open(outside);
  await pause(200);
  assert.deepEqual(Object.keys(fake.findings()), [path.join(root, 'a.feature')]);
  assert.deepEqual(
    fake.output.filter((line) => line.includes('o.feature')),
    [`"${outside}" is in no folder of the workspace, so it is not checked: open the folder it is in.\n`],
  );
});

test('a window opened for one feature file, with no folder, says the same', async () => {
  const lone = path.join(project({'n.feature': 'Feature: N \n'}), 'n.feature');
  const fake = fakeVscode([]);
  fake.open(lone);
  running.push(activate(fake.api, fake.context));
  await pause(100);
  assert.deepEqual(fake.output, [`"${lone}" is in no folder of the workspace, so it is not checked: open the folder it is in.\n`]);
  assert.deepEqual(fake.findings(), {});
});

test('a folder closed and opened again shows its findings again', async () => {
  const kept = project({'.gurkencheckrc': TRAILING, 'a.feature': 'Feature: A \n'});
  const other = project({'x.feature': 'Feature: X\n\n  Scenario:\n    Given x\n'});
  const x = path.join(other, 'x.feature');
  const fake = editor([kept, other]);
  await until('the findings of both folders', () => Object.keys(fake.findings()).length === 2);

  fake.removeFolder(other);
  await until('the findings of the closed folder to go', () => fake.findings()[x] === undefined);
  fake.addFolder(other);
  await until('the findings of the folder opened again', () => fake.findings()[x]?.length === 1);
});

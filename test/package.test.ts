/**
 * What package.json has to get right for the two things the package is: an
 * npm package, and a VS Code extension packed from the same directory.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {test} from 'node:test';

const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  files: string[];
  main: string;
  dependencies?: Record<string, string>;
  contributes: {configuration: {properties: Record<string, {scope: string}>}};
  activationEvents: string[];
};

test('the VS Code extension is packed with the packages it runs on', () => {
  // vsce packs what `files` lists and nothing else. With only `dist` in it,
  // 0.4.0 went out without @cucumber/gherkin, and the server could not start.
  // npm leaves node_modules out of the tarball whatever `files` says, so the
  // npm package is not changed by it.
  assert.ok(Object.keys(manifest.dependencies ?? {}).length > 0, 'the check is only needed while there are dependencies');
  assert.ok(manifest.files.includes('node_modules'), '"files" has to list node_modules for the .vsix to hold the dependencies');
});

test('the extension entry point is among the packed files', () => {
  assert.ok(manifest.files.some((entry) => manifest.main.replace(/^\.\//u, '').startsWith(`${entry}/`)));
});

test('the settings the extension reads are the ones it tells VS Code about', () => {
  const client = fs.readFileSync(new URL('../src/vscode/client.ts', import.meta.url), 'utf8');
  const read = [...client.matchAll(/\{setting: '(\w+)', option: '--\1'\}/gu)].map((match) => `gurkencheck.${match[1]}`);
  assert.deepEqual(Object.keys(manifest.contributes.configuration.properties), read);
  assert.deepEqual(read, ['gurkencheck.config', 'gurkencheck.rulesdir', 'gurkencheck.ignore', 'gurkencheck.language']);
  // Each folder of a workspace may have its own.
  for (const property of Object.values(manifest.contributes.configuration.properties)) {
    assert.equal(property.scope, 'resource');
  }
});

test('the extension is started in a window with no feature file yet', () => {
  // workspaceContains is looked at once, when the window opens, and the
  // onLanguage events need another extension to bring the language: neither
  // sees the first feature file of a project being created.
  assert.ok(manifest.activationEvents.includes('onStartupFinished'));
});

test('main, loaded by something that is not VS Code, is the library', async () => {
  // What a resolver that does not read `exports` hands over: the file `main`
  // names, which is the extension's entry point. There is no `vscode` to
  // require here, as there is none in any such tool.
  const require = createRequire(import.meta.url);
  const viaMain = require(`../src/vscode/${manifest.main.split('/').at(-1)!.replace(/\.cjs$/u, '.cts')}`) as Record<string, unknown>;
  const library = (await import('../src/index.ts')) as Record<string, unknown>;
  assert.deepEqual(Object.keys(viaMain).sort(), Object.keys(library).sort());
  assert.equal(viaMain['lint'], library['lint']);
  assert.equal(viaMain['activate'], undefined);
});

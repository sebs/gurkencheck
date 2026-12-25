/**
 * What package.json has to get right for the two things the package is: an
 * npm package, and a VS Code extension packed from the same directory.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';

const manifest = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
  files: string[];
  main: string;
  dependencies?: Record<string, string>;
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

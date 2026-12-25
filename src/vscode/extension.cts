/**
 * The VS Code extension's entry point, named by `main` in package.json.
 *
 * CommonJS, because that is what every VS Code release loads an extension
 * as, and the `vscode` module exists only for `require` inside one. The
 * client is the same ECMAScript module code as the rest of the package, so
 * this loads it and hands it the API.
 */
import type * as vscode from 'vscode';
import type {Client} from './client.ts';

const path = require('node:path') as typeof import('node:path');

/**
 * The editor's API, or `undefined` outside VS Code.
 *
 * `main` has to name this file, as VS Code reads nothing else, and what
 * imports the package reads `exports`, which names the library. A tool that
 * resolves a package the way Node did before there were `exports` - the
 * `resolve` package, an older bundler or test runner - is sent here, and
 * got "Cannot find module 'vscode'" where 0.3.0 gave it the library.
 */
function editor(): typeof vscode | undefined {
  try {
    return require('vscode') as typeof vscode;
  } catch (thrown) {
    if ((thrown as {code?: unknown}).code !== 'MODULE_NOT_FOUND') {
      throw thrown;
    }
    return undefined;
  }
}

const api = editor();

let client: Client | undefined;

async function activate(context: vscode.ExtensionContext): Promise<void> {
  const {activate: start} = await import('./client.ts');
  client = start(api!, context);
}

async function deactivate(): Promise<void> {
  await client?.deactivate();
  client = undefined;
}

// Outside VS Code this is the library, as `exports` has it: `index` beside
// this file's folder, with the extension this file was built to.
module.exports =
  api === undefined
    ? require(path.join(__dirname, '..', `index${path.extname(__filename) === '.cts' ? '.ts' : '.js'}`))
    : {activate, deactivate};

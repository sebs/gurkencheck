# gurkencheck

[![CI](https://github.com/sebs/gurkencheck/actions/workflows/ci.yml/badge.svg)](https://github.com/sebs/gurkencheck/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/gurkencheck.svg)](https://www.npmjs.com/package/gurkencheck)

A linter for Gherkin feature files. It reads your `.feature` files and tells you where
they drift from the conventions your team has agreed on.

**[Documentation](https://sebs.maschinenlesbar.org/gurkencheck/)** — every rule has its own
page with an example that passes and one that fails.

## Install

```sh
npm install --save-dev gurkencheck
```

Requires Node.js 22 or newer.

## Get started

Just run it:

```sh
npx gurkencheck
```

With no configuration file, gurkencheck uses its **recommended** rules: the ones that catch
a mistake rather than express a preference — an empty file, a scenario with no name, a
variable that will never be substituted. Nothing in that set depends on how you lay a file
out, so it should be quiet on a codebase that has never been linted.

When you want something different, create a `.gurkencheckrc` and list the rules you want.
gurkencheck uses the nearest one, in the directory it runs in or any directory above it, so
it finds the project's configuration from a subdirectory too. A configuration file replaces
the recommended set rather than adding to it, so every rule is off until you switch it on:

```jsonc
{
  "no-unnamed-features": "on",
  "no-unnamed-scenarios": "on",
  "no-trailing-spaces": "on",
  "indentation": ["on", {"Feature": 0, "Scenario": 2, "Step": 4}]
}
```

With no paths given it searches the current directory for `.feature` files. A path, directory
or glob that matches none - a typo in a glob, or a directory holding no feature files - is an
error rather than a clean run, as is a working directory with none below it. Quote a glob
so the shell leaves it to gurkencheck: it is searched as a glob even where a file of that
very name exists, and only a glob that matches nothing is taken as a name - which is how
`features/[draft].feature` is still found.

| Exit code | Meaning |
|---|---|
| `0` | Nothing worse than a warning |
| `1` | At least one rule set to `"on"` was broken |
| `2` | The linter could not run: bad arguments, an invalid config, or a path or glob that matches no feature files |

Findings go to **stdout**, so `gurkencheck > report.json` and `gurkencheck | less` work.
Anything that stops the linter running — a bad option, an invalid config — goes to stderr.

A rule is set to `"on"`, `"warn"` or `"off"`. `"warn"` reports exactly the same findings but
does not fail the run — for a rule the team is working towards rather than enforcing:

```json
{"no-unnamed-scenarios": "on", "use-and": "warn"}
```

## Command line

```
gurkencheck [options] <feature-files>

  -f, --format <format>   output format: stylish, json, junit, sarif, tap, xunit,
                          or the path to a formatter of your own
                          (default: stylish)
  -c, --config <path>     configuration file (default: .gurkencheckrc)
  -i, --ignore <globs>    comma separated globs to skip, overriding .gurkencheckignore;
                          may be given more than once
  -r, --rulesdir <dir>    directory of custom rules; may be given more than once
  -l, --language <code>   dialect for files with no "# language:" header
  -w, --watch             keep running, checking again whenever a file changes
  -h, --help              show this message
  -v, --version           show the version number

Commands:
  stats [paths]           report on the shape of your feature files,
                          rather than on what is wrong with them
  lsp [options]           run as a language server, for an editor
```

## Rules

There are 36 rules you switch on, covering naming, tags, indentation, structure and size,
plus five that are always on because Gherkin itself refuses to read a file that breaks
them. Each one is documented at
**[sebs.maschinenlesbar.org/gurkencheck](https://sebs.maschinenlesbar.org/gurkencheck/)** with a
good and a bad example.

The configuration file is JSON and may contain comments. A rule is either a state:

```json
{"no-empty-file": "on"}
```

or a state plus that rule's own settings:

```json
{"name-length": ["on", {"Feature": 70, "Scenario": 70, "Step": 70}]}
```

Mistyped rule names and settings are reported before any file is read.

## Statistics

`gurkencheck stats` describes a suite instead of judging it: what is in the files, how
much of the step vocabulary is shared, and where it has drifted apart.

```sh
npx gurkencheck stats features
```

`stats` has to be the first argument, before any option. A directory that is really called
`stats` is linted as `./stats`.

```
124 files, 124 features, 811 test cases

Inventory
  Features            124
  Rules                18
  Backgrounds          61
  Scenarios           402
  Scenario Outlines    57
  Examples tables      61   409 rows
  Steps              2314   as written
  ...

Scenarios
  Test cases            811   one per Scenario, one per Examples row
  Steps per scenario    min 1   median 5   p90 11   max 27   mean 5.5

  Longest
    27  Checkout with every payment method  features/checkout.feature:88
    ...

Steps
  Written          2314   Background steps included
  Distinct          871   38% of all steps - lower is more reuse
  Written once      512   59% of distinct steps
  ...

  Nearly the same (14 groups)
    9  i am logged in   features/login.feature:4
    2  i'm logged in    features/profile.feature:9
```

Once it has run it exits `0`, whatever the numbers say; it exits `2` only when it could not
run at all, such as a format that does not exist, a `--top` that is not a whole number, or a
path that matches no feature files.
Statistics are for reading, not for failing a build — that is what the rules are for.

```
gurkencheck stats [options] <feature-files>

  -f, --format <format>   output format: text, json, md (default: text)
  -c, --config <path>     configuration file to take the language from
                          (default: .gurkencheckrc)
  -i, --ignore <globs>    comma separated globs to skip; may be given more than once
  -l, --language <code>   dialect for files with no "# language:" header
      --top <n>           how many entries each list shows (default: 10)
  -h, --help              show this message
```

### What the numbers mean

**Test cases** counts one per Scenario and one per row of every Examples table, because a
Scenario Outline with twelve rows is twelve tests. It is usually well above the number
people carry in their heads, and it is the one that predicts how long a run takes.

**Distinct steps** is the number to watch. Two steps count as one when they differ only in
what a step definition would capture anyway, so these are all the same step:

```gherkin
Given I have 3 items in my cart
Given I have 17 items in my cart
Given I have 3 items in my cart.
```

Numbers, `"quoted strings"` and `<placeholders>` are each replaced by a marker; case,
spacing and a trailing full stop or exclamation mark are ignored; and the keyword is left
out, so a `Given`
and an `And` of the same text are one step. Single quotes are left alone — `the user's
cart is 'empty'` has three of them, and pairing them up would eat half the sentence.

A low share of distinct steps means the team shares a vocabulary. A high one means
everybody invents their own phrasing, and the step definitions rot.

**Nearly the same** groups steps a few single-character edits apart: `I am logged in`
against `I'm logged in`, or a `<placeholder>` against a value written in its place. Those
are one behaviour costing two step definitions. The budget is at most three edits, and no
more than about a seventh of the longer of the two, so a short step is allowed only one;
steps under eight characters are left out altogether. Every step in a group is within that
budget of the group's first, most used, step, so a chain of small edits cannot gather steps
that are nothing alike. That is deliberately tight — further
apart than that and a step is a different sentence rather than the same one spelled two
ways.

**Written once** lists the steps used exactly once. Some are genuine; most are a phrasing
somebody invented because they could not find the one that already existed.

**Untagged scenarios** counts the scenarios carrying no tag of their own, none on their
Examples tables, and none inherited from their Feature or Rule, and so reachable by no tag
expression.

Files the parser refuses are listed at the end rather than counted, because half a broken
file would quietly make every number wrong.

### Keeping a record

`--format json` writes the whole dataset, with none of the lists cut short, indented so
that two runs can be diffed:

```sh
npx gurkencheck stats features --format json > stats.json
```

`--format md` writes the same report as Markdown tables, for pasting into a pull request.

## Watching for changes

`--watch` checks once, then again whenever a feature file or your configuration
changes, until you stop it with Ctrl-C.

```sh
npx gurkencheck --watch features
```

Every pass is a whole run rather than an update of the last one. Rules that look
across files — two files sharing a name, a scenario name used twice — have to see
every file to know what they have found, so there is little to reuse between
passes, and keeping every parsed file in memory between keystrokes costs more
than reading them again.

Directories are watched rather than the files found at startup, so a feature file
created after it started is picked up too. `node_modules` and `.git` are skipped.

## In your editor

The package is also a VS Code extension, and a language server any other editor can start.
Either way you see the findings as you type, unsaved changes included. Every feature file in
the workspace shows up in the Problems panel, open or not, and quick fixes are on offer:

- remove trailing spaces
- add or remove the new line at the end of the file
- switch a rule off for one line or for the whole file, with the directives described
  under [Switching a rule off for one place](#switching-a-rule-off-for-one-place)

Each finding links to the page for its rule.

The configuration, the ignore file and the feature files are found from the workspace folder
just as the command line finds them from the directory it runs in, so the editor and the
build agree. A change to `.gurkencheckrc` or `.gurkencheckignore` takes effect at once.

Rules that look across files, such as two features sharing a name, need every file to know
what they have found. They are checked again when you save, when you close a file, and once
you stop typing for a moment. While you type, the file you are editing is checked on its own, and their
findings from the last whole run stay where they were.

### VS Code

Install the extension. It needs no Node of its own: the server runs on the one VS Code
ships with. VS Code starts one server per workspace folder, and a file is checked by the
server of the innermost folder holding it: a folder opened inside another one that is open
too is checked with its own configuration. **gurkencheck: Restart the
language server**, from the command palette, picks up a change to a custom rule.

The extension checks the files ending in `.feature` in the folders of the workspace,
whatever language mode they are in, so it
works next to the Cucumber extension or any Gherkin syntax highlighter. A folder's server is
started with the first feature file in it - one that is there when the folder is opened, or
one created later - so a project with none costs nothing. A feature file opened on its own,
with no folder open, or from outside the folders that are, is not checked: a server serves a
folder, and finds the configuration from there. The **gurkencheck** channel of the Output
panel says so when such a file is opened.

A server that cannot start, or stops while it is running, is said in a message that offers
to restart it and to show the **gurkencheck** channel of the Output panel, where the reason
is.

What the command line takes as options, the extension takes as settings, for the workspace
or for one folder of it. A project with custom rules needs the first, as its configuration
names rules that exist only once the directory is read:

| Setting | Command line | What it is |
|---|---|---|
| `gurkencheck.rulesdir` | `--rulesdir` | Directories of custom rules, as a list |
| `gurkencheck.config` | `--config` | The configuration file, in place of the nearest `.gurkencheckrc` |
| `gurkencheck.ignore` | `--ignore` | Globs to skip, as a list, in place of the nearest `.gurkencheckignore` |
| `gurkencheck.language` | `--language` | The dialect of files with no `# language:` header |

```json
{"gurkencheck.rulesdir": ["rules"]}
```

A relative path is read from the workspace folder. Changing a setting starts the folder's
server again. As custom rules and shared configurations are code the workspace brings, the
extension is switched off in a workspace VS Code has not been told to trust.

### Other editors

Start `gurkencheck lsp --stdio` from the project. It takes the command line's `--config`,
`--ignore`, `--rulesdir` and `--language`. Like `stats`, `lsp` has to be the first argument,
and a directory that is really called `lsp` is linted as `./lsp`. In Neovim 0.11 or later:

```lua
vim.lsp.config('gurkencheck', {
  cmd = {'npx', 'gurkencheck', 'lsp', '--stdio'},
  filetypes = {'cucumber'},
  root_markers = {'.gurkencheckrc', 'package.json', '.git'},
})
vim.lsp.enable('gurkencheck')
```

A server serves one folder: the root the editor names when it starts it. Named none, it
serves the directory it was started in. Named one it cannot use - a folder that is not
there, or not on this machine - it says so and checks nothing.

## Machine-readable output

`--format json` writes eslint's shape, so tools built around eslint's JSON read it as they
are: one entry per file, with the findings under `messages`, and a severity of `2` for an
error and `1` for a warning.

```json
[
  {
    "filePath": "/work/features/login.feature",
    "messages": [
      {"ruleId": "no-unnamed-scenarios", "severity": 2, "message": "Missing Scenario name", "line": 4, "column": 3}
    ],
    "errorCount": 1,
    "warningCount": 0
  }
]
```

`column` is left out of a finding that has none, and a finding about the whole file has
`line` 0. `--format junit`, `sarif` and `tap` write those formats as their tools expect.

## Reporting to GitHub code scanning

`--format sarif` writes a SARIF 2.1.0 log, which GitHub reads directly:

```yaml
- run: npx gurkencheck --format sarif > gurkencheck.sarif
  continue-on-error: true

- uses: github/codeql-action/upload-sarif@v3
  with:
    sarif_file: gurkencheck.sarif
```

Paths in the log are relative to the directory gurkencheck ran in, which is what code
scanning needs to match a finding to a file in the repository, so run it from the repository
root. A file outside that directory is named by an absolute `file:` URI instead.

## Switching a rule off for one place

Write a comment in the feature file:

```gherkin
# gurkencheck-disable-next-line name-length
  Scenario: A name that is long for a good reason and stays that way

# gurkencheck-disable use-and, name-length
  ... everything below here skips those two rules ...
# gurkencheck-enable use-and

# gurkencheck-disable-file no-trailing-spaces
```

| Directive | What it covers |
|---|---|
| `gurkencheck-disable-next-line` | The line directly below the comment |
| `gurkencheck-disable` | From the comment to the end of the file, or to the next `gurkencheck-enable`. Written above the `Feature`, it also covers findings about the whole file, such as `file-name` |
| `gurkencheck-enable` | Resumes the rules a `gurkencheck-disable` switched off |
| `gurkencheck-disable-file` | The whole file, wherever the comment appears |

Name the rules you mean, separated by commas or spaces; a directive naming no rules covers
all of them. As in eslint, ` -- ` ends the rule names and starts a note saying why:
`# gurkencheck-disable-file name-length -- generated from the API spec`. A directive naming
a rule that does not exist, or one that cannot be switched off, gets a warning,
`unknown-rule-in-directive`, and a comment that looks like a directive but is misspelt gets
`unknown-directive` - neither switches anything off. Both warn unless the configuration names
them: `"off"` quiets one, `"on"` makes it fail the run. Comments inside a doc string are text and are left alone. The five always-on
rules cannot be switched off this way — a file that breaks one of them cannot be read at
all, so hiding the message would leave nothing in its place.

## Feature files in another language

Gherkin is translated into dozens of languages. A file says which one it is written in with
a header on its first line:

```gherkin
# language: fr
Fonctionnalité: Se déconnecter

  Scénario: Se déconnecter
    Quand Ulrick se déconnecte
```

If every file in your project is written in the same language, set it once instead — with
`--language fr` or a `language` key in your configuration file. A header in a file always
wins over that setting, so a project can be mostly one language with exceptions.

## Sharing a configuration

Build on top of another configuration with `extends`. What your file says wins over what it
extends, and later entries in a list win over earlier ones.

```jsonc
{
  "extends": "gurkencheck:recommended",
  "indentation": ["on", {"Scenario": 2, "Step": 4}],
  "no-dupe-scenario-names": ["on", "in-feature"]
}
```

| Entry | What it means |
|---|---|
| `gurkencheck:recommended` | The built-in recommended rules |
| `./team/.gurkencheckrc` | Another file, resolved from the file doing the extending |
| `@acme/gurkencheck-config` | An installed package exporting a configuration, as JSON or as a module |

## Skipping files

Put one glob per line in a `.gurkencheckignore` file, or pass `--ignore` on the command
line. `node_modules` is always skipped, and the patterns you give add to it rather than
replace it; write `!node_modules` among them to check it after all. Like the configuration,
the nearest `.gurkencheckignore` in the directory gurkencheck runs in or any directory above
it is used, and `--ignore` takes its place.

A search of a directory, like a glob's `*` and `**`, also passes over anything whose name
starts with a dot, such as `.git` or `.hidden.feature`, and does not follow symlinks. Name
such a file or directory on the command line to check it, or use a glob that spells the dot
out, such as `.github/**`.

A feature file named on the command line is still skipped when an ignore pattern matches
it, so a list of changed files can be passed as it is, but gurkencheck says that it
skipped it. Pass such a list after `--`, as in `git diff --name-only | xargs gurkencheck --`,
so that no file name is read as an option; a file whose name reads as one is refused
otherwise.

Patterns are read the way `.gitignore` reads them:

- A pattern that matches a directory skips everything below it, so `build` is enough and
  you do not have to write `build/**`.
- A pattern with no slash in it, such as `build` or `*.wip.feature`, matches at any depth.
  One with a slash, such as `features/legacy`, is anchored to the directory the ignore
  file is in - for `--ignore`, the one gurkencheck runs in.
- A trailing slash, as in `tmp/`, matches only a directory.
- A leading `!` brings back something an earlier pattern skipped. The last pattern to match
  decides, and nothing inside a skipped directory can be brought back.

Blank lines and lines starting with `#` are ignored.

## Custom formatters

Pass a path or a package name to `--format`. The module exports a function taking the
results; it may print the output itself, or return a string and let gurkencheck print it.

```js
// count.mjs
export default function count(results) {
  const findings = results.reduce((total, file) => total + file.errors.length, 0);
  return `${findings} findings in ${results.length} files`;
}
```

```sh
npx gurkencheck --format ./count.mjs
```

Each result is `{filePath, errors}`, and each error is
`{message, rule, line, column, severity}` - gurkencheck's own shape, not the eslint one that
`--format json` writes. A second argument, `{rules}`, holds the rules the run had, custom
ones included. A default export, a `printResults` export, or a module that is itself the
function all work.

A formatter like that is handed the whole run once it is over. One that should write as
the files are checked, as `stylish` and `tap` do, also exports `startRun`. It is called
once per run, with `{rules}` as a whole-run formatter's second argument is, and returns the
hooks for that run, each giving back the text to write, or a
promise of it:

```js
// progress.mjs
export function startRun() {
  let failed = 0;
  return {
    start: () => 'checking\n', // optional, before the first file
    file(result) {
      // as soon as each file is done
      if (result.errors.some((error) => error.severity === 'error')) failed++;
      return `${result.filePath}: ${result.errors.length}\n`;
    },
    end: () => `${failed} files failed\n`, // optional, after the last file
  };
}
```

Text is written exactly as returned, so each hook ends its own lines. A module exporting
`startRun` is used that way even when it exports a whole-run formatter too.

## Custom rules

Point `--rulesdir` at a directory of your own modules. Each exports an object with a
`name` and a `run` function, and is called once per file. CommonJS, ES modules and
TypeScript all work: `.js`, `.mjs`, `.cjs`, `.ts`, `.mts` and `.cts`. A rule in TypeScript
needs Node 22.18 or newer, which reads it without a flag. Node reads a `.js`
file as the nearest `package.json` has it - as CommonJS, unless that says
`"type": "module"` - so a rule written with `export`, like this one, is best named `.mjs`,
which is an ES module wherever it is.

```js
// rules/no-lorem.mjs
const name = 'no-lorem';

export default {
  name,
  run(feature, file) {
    if (feature === undefined) return [];
    return feature.children
      .filter((child) => child.scenario?.name.includes('lorem'))
      .map((child) => ({
        message: 'Placeholder text left in a scenario name',
        rule: name,
        line: child.scenario.location.line,
      }));
  },
};
```

Like any other rule, it runs only once the configuration switches it on:

```json
{"no-lorem": "on"}
```

```sh
npx gurkencheck --rulesdir ./rules
```

gurkencheck says so when a rule from `--rulesdir` is left out of the configuration.

A custom rule may reuse a built-in rule's name to replace it. Two of your own may not share
a name.

Every module directly inside the directory has to be a rule; TypeScript declaration files
(`.d.ts`) and tests (`*.test.js`, `*.spec.ts` and the like) are skipped. Code the rules share
belongs in a subdirectory, which is not read.

`run` may also be `async` and return a promise, for a rule that has to wait for
something — reading a file, or asking an issue tracker whether a tag refers to a real
ticket. Files are checked one after another, so rules see a predictable order.

`run(feature, file, settings, context)` is handed four things:

| Argument | What it is |
|---|---|
| `feature` | The parsed Gherkin document's feature, or `undefined` for a file with none, such as an empty one |
| `file` | `{relativePath, lines}`: the path as it was given, and the file's lines |
| `settings` | What the configuration gives the rule after its state: `{"max": 3}` from `["on", {"max": 3}]`, or `undefined` for `"on"` |
| `context` | The same object for every file of one run. `context.state(() => new Map())` makes the rule's state on first use and hands back the same one after, for a rule that remembers something between files |

Each finding is `{message, line, column?}`. The rule's name and how loudly it reports are
filled in from the rule and the configuration. A rule that can only report once every file
has been seen, such as one looking for two files with the same name, adds
`onRunEnd(settings, context)`, returning findings that each carry the `filePath` they are
about.

## Using it as a library

```ts
import {findFeatureFiles, lint, loadRules, readConfiguration} from 'gurkencheck';

const rules = await loadRules();
// No path: the nearest .gurkencheckrc, or the recommended rules, as on the command line.
const config = await readConfiguration(undefined, rules);

if (config.ok) {
  const {files} = findFeatureFiles(['features']);
  const results = await lint(files, config.configuration, rules);
}
```

Given a path, `readConfiguration` reads that file and reports it missing if it is not there,
as `--config` does.

The package is an ES module with its own type declarations. `import` it, or `require` it on
Node 22.12 or newer. The declarations are written for TypeScript 5.0 or newer: they name the
files they import with the `.ts` extension, which an older compiler refuses unless
`skipLibCheck` is on.

Each error carries `message`, `rule`, `line` and, where the rule knows one, `column` —
both 1-based, so an editor can underline exactly the right text. Errors about a whole file
or a whole line, such as a missing new line at the end of the file, have no `column`.

Nothing in the library exits the process, and the parts that lint, read configuration or
find files never write to the console; that is the command line's job. The exceptions are
the ones whose job is printing: each formatter's `printResults`, the functions in
`FORMATTERS`, and `runStats`, which runs the `stats` command and writes its report to
stdout. To get the text instead, use `toJson`, `toSarif`, or `getStatsFormatter`.

## Developing

The project is TypeScript with two runtime dependencies:
[`@cucumber/gherkin`](https://github.com/cucumber/gherkin) and its own `@cucumber/messages`.
Everything else — argument parsing, globbing, JSON-with-comments, XML output, the
collection helpers — is plain TypeScript in `src/util`, and the language server's JSON-RPC
is plain TypeScript in `src/lsp`. Tests run on node's built-in test
runner, straight off the sources using node's type stripping, so there is no build step
to run before testing.

```sh
npm test              # node --test over test/**/*.test.ts
npm run coverage      # the same, with node's coverage reporter
npm run typecheck     # tsc over src, test, site and scripts
npm run build         # compile src into dist
npm run docs          # regenerate the documentation site into docs/
npm run demo          # lint the deliberately broken files in examples/
npm run package:vscode  # build, then pack the VS Code extension into a .vsix
```

The VS Code extension is this package: `main` in `package.json` is the extension's entry
point (`dist/vscode/extension.cjs`), while `exports` is what `import 'gurkencheck'` and
`require('gurkencheck')` load. `src/vscode/client.ts` is the language client, and
`gurkencheck lsp` is the server it starts. To try a change, open the repository in VS Code
and run the extension with **Run > Start Debugging** after `npm run build`, or install the
`.vsix` with **Extensions: Install from VSIX…**. The extension's page on the Marketplace is
`src/vscode/README.md`, which the script packs in place of this file. Use `@vscode/vsce`, as the script does: the
old `vsce` package only accepts an entry point ending in `.js`, and reports
`extension.cjs` as missing.

### Releasing

Versions are bumped and tagged locally; everything after that is a workflow.

```sh
npm version patch        # bumps package.json, commits, and tags v0.0.4
git push --follow-tags
```

Pushing the tag runs two workflows:

| Workflow | Trigger | What it does |
|---|---|---|
| **Release** | the tag | Checks the tag matches `package.json`, runs the tests, builds, and creates the GitHub release with the npm tarball and the VS Code extension (`.vsix`) attached |
| **Pages** | the tag | Builds the documentation site from that version and deploys it |

Publishing is deliberately a separate step, so a release can be looked at before it goes
out. Run the **Publish** workflow by hand, from the release's tag or from `master`, and give
it the version. It builds nothing: it
checks that the release holds both files, then publishes those exact files at the same time,
the tarball to npm with provenance and the `.vsix` to the VS Code Marketplace. There is no
token in the repository for either: npm Trusted Publishing and Microsoft Entra workload
identity federation each mint a short-lived credential for the run. The one-time setup for
both is at the top of `publish.yml`.

The site is not committed. `docs/` is generated during the Pages run, so the published site
always matches the version it was built from. Run the Pages workflow by hand with a version
to re-publish or to roll the site back; leave the version empty to publish from the branch
you run it on, which is useful for previewing a docs change.

### Adding a rule

1. Add `src/rules/<name>.ts`, exporting a default object with `name` and `run`.
2. Run `npm run generate:rules` to add it to the registry.
3. Add `test/rules/<name>/<name>.test.ts` and its fixtures.
4. Add an entry to `site/content.ts` and run `npm run docs`.

Steps 2 and 4 are enforced by tests, so a rule cannot ship undocumented or unregistered.

## History

gurkencheck is a fork of [gherkin-lint](https://github.com/gherkin-lint/gherkin-lint),
rewritten in TypeScript. See [MIGRATING.md](MIGRATING.md) if you are coming from it.

## Licence

ISC. See [LICENSE](LICENSE).

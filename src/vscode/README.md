# gurkencheck

A linter for Gherkin feature files. It reads the `.feature` files of your workspace and
shows, as you type, where they drift from the conventions your team has agreed on.

- **Findings while you type**, unsaved changes included, and for every feature file of the
  workspace in the Problems panel, open or not.
- **Each finding links to the page for its rule**, with an example that passes and one that
  fails.
- **Quick fixes**: remove trailing spaces, add or remove the new line at the end of the
  file, and switch a rule off for one line or for the whole file.
- **The same result as your build.** The extension is the
  [gurkencheck](https://www.npmjs.com/package/gurkencheck) command line running as a
  language server: it finds the configuration, the ignore file and the feature files from
  the workspace folder as the command line finds them from the directory it runs in.

There is nothing else to install. The server runs on the Node that VS Code ships with.

## Getting started

Open a folder with feature files in it. With no configuration, gurkencheck uses its
**recommended** rules: the ones that catch a mistake rather than express a preference - an
empty file, a scenario with no name, a variable that will never be substituted.

When you want something different, create a `.gurkencheckrc` in the folder and list the
rules you want. A configuration file replaces the recommended set, so every rule is off
until you switch it on:

```jsonc
{
  "no-unnamed-scenarios": "on",
  "no-trailing-spaces": "on",
  "use-and": "warn",
  "indentation": ["on", {"Feature": 0, "Scenario": 2, "Step": 4}]
}
```

A rule is `"on"`, `"warn"` or `"off"`. A change to the file takes effect at once. All 36
rules are described at
**[sebs.maschinenlesbar.org/gurkencheck](https://sebs.maschinenlesbar.org/gurkencheck/)**.

## Switching a rule off for one place

Use the quick fix on a finding, or write the comment yourself:

```gherkin
# gurkencheck-disable-next-line name-length
  Scenario: A name that is long for a good reason and stays that way
```

`gurkencheck-disable-file` covers the whole file, and `gurkencheck-disable` with
`gurkencheck-enable` a stretch of it.

## Settings

What the command line takes as options, the extension takes as settings, for the workspace
or for one folder of it.

| Setting | What it is |
|---|---|
| `gurkencheck.rulesdir` | Directories of custom rules, as a list. A project whose configuration names rules of its own needs this |
| `gurkencheck.config` | The configuration file, in place of the nearest `.gurkencheckrc` |
| `gurkencheck.ignore` | Globs to skip, as a list, in place of the nearest `.gurkencheckignore` |
| `gurkencheck.language` | The dialect of files with no `# language:` header |

A relative path is read from the workspace folder.

## Good to know

- The extension checks files ending in `.feature` whatever language mode they are in, so it
  works next to the Cucumber extension or any Gherkin syntax highlighter. It brings no
  syntax highlighting of its own.
- Each workspace folder has a server of its own, started with the first feature file in it.
  A feature file opened on its own, outside every folder, is not checked.
- **gurkencheck: Restart the language server**, from the command palette, picks up a change
  to a custom rule.
- Custom rules and shared configurations are code the workspace brings, so the extension
  is switched off in a workspace you have not told VS Code to trust.

## The command line

The same checks run in a build with `npx gurkencheck`, which also writes JUnit, SARIF, TAP
and JSON and reports statistics on a suite. See the
[package on npm](https://www.npmjs.com/package/gurkencheck) and the
[documentation](https://sebs.maschinenlesbar.org/gurkencheck/).

## Licence

ISC.

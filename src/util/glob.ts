/**
 * A small glob implementation, replacing the `glob` package.
 *
 * Supports the subset of glob syntax that feature-file discovery needs:
 * `*`, `?`, `**`, character classes (`[abc]`, `[!abc]`), brace alternatives
 * (`{a,b}`) and backslash escapes.
 *
 * As with the `glob` package's defaults, `*` and `**` do not match entries
 * whose name starts with a dot, and symlinked directories are not traversed.
 */
import fs from 'node:fs';
import path from 'node:path';

const REGEXP_SPECIAL_CHARACTERS = new Set('.+^$()|\\[]{}*?'.split(''));

/**
 * Translates a glob pattern into an anchored regular expression matching
 * slash-separated paths.
 */
export function globToRegExp(pattern: string, flags = '', dot = true): RegExp {
  // Without dot, a wildcard does not match a name starting with one, as the
  // glob package's defaults have it: only a pattern spelling the dot out does.
  const noDot = dot ? '' : '(?!\\.)';
  let source = '';
  let braceDepth = 0;
  let index = 0;

  while (index < pattern.length) {
    const character = pattern[index]!;

    if (character === '*') {
      const start = index;
      while (pattern[index] === '*') index++;

      const isGlobstar = index - start >= 2;
      const atSegmentStart = start === 0 || pattern[start - 1] === '/';
      const atSegmentEnd = index === pattern.length || pattern[index] === '/';

      if (isGlobstar && atSegmentStart && atSegmentEnd) {
        if (pattern[index] === '/') {
          // `**/` matches any number of leading path segments, including none.
          source += `(?:${noDot}[^/]*/)*`;
          index++;
        } else {
          source += dot ? '.*' : `(?:${noDot}[^/]*(?:/${noDot}[^/]*)*)?`;
        }
      } else {
        // A `*` anywhere else matches within a single path segment.
        source += `${atSegmentStart ? noDot : ''}[^/]*`;
      }
      continue;
    }

    index++;

    if (character === '?') {
      source += `${index === 1 || pattern[index - 2] === '/' ? noDot : ''}[^/]`;
    } else if (character === '[') {
      const closing = findClosingBracket(pattern, index);
      if (closing === -1) {
        source += '\\[';
      } else {
        const negated = pattern[index] === '!' || pattern[index] === '^';
        const body = pattern.slice(negated ? index + 1 : index, closing);
        source += `[${negated ? '^' : ''}${body.replace(/\\/g, '\\\\')}]`;
        index = closing + 1;
      }
    } else if (character === '{') {
      // A brace with nothing closing it is taken literally, as an unclosed
      // `[` is, rather than leaving a group open in the regular expression.
      if (findClosingBrace(pattern, index) === -1) {
        source += '\\{';
      } else {
        braceDepth++;
        source += '(?:';
      }
    } else if (character === '}' && braceDepth > 0) {
      braceDepth--;
      source += ')';
    } else if (character === ',' && braceDepth > 0) {
      source += '|';
    } else if (character === '\\' && index < pattern.length) {
      source += escapeLiteral(pattern[index]!);
      index++;
    } else {
      source += escapeLiteral(character);
    }
  }

  // The s flag, so that ** - written as .* - takes a line break or a line
  // separator in a name as it takes any other character, as [^/] does: a
  // file called login\u2028.feature slipped past legacy/** and was left
  // out by a negation !features/**.
  return new RegExp(`^${source}$`, flags.includes('s') ? flags : `${flags}s`);
}

function escapeLiteral(character: string): string {
  return REGEXP_SPECIAL_CHARACTERS.has(character) ? `\\${character}` : character;
}

/** Where the brace opened just before `from` closes, or -1 when it never does. */
function findClosingBrace(pattern: string, from: number): number {
  let depth = 1;
  for (let index = from; index < pattern.length; index++) {
    const character = pattern[index];
    if (character === '\\') {
      index++;
    } else if (character === '{') {
      depth++;
    } else if (character === '}' && --depth === 0) {
      return index;
    }
  }
  return -1;
}

function findClosingBracket(pattern: string, from: number): number {
  for (let index = from + 1; index < pattern.length; index++) {
    if (pattern[index] === ']') return index;
  }
  return -1;
}

/** Escapes every character glob syntax would read, so the text matches only itself. */
export function escapeGlob(literal: string): string {
  return literal.replace(/[*?[\]{}\\]/g, '\\$&');
}

/**
 * The path a pattern names when it holds no glob syntax, with its escapes
 * removed, or `undefined` when it is a real pattern.
 */
export function literalPath(pattern: string): string | undefined {
  let literal = '';
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (character === '\\' && index + 1 < pattern.length) {
      literal += pattern[++index]!;
    } else if ('*?[]{}'.includes(character)) {
      return undefined;
    } else {
      literal += character;
    }
  }
  return literal;
}

/**
 * The leading run of literal segments, used as the directory to start walking
 * from so that `a/b/**` does not scan the whole tree, with its escapes
 * removed - and what is left of the pattern after it.
 */
function splitPattern(pattern: string): {prefix: string; rest: string} {
  const segments = pattern.split('/');
  const literal: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    const name = literalPath(segment);
    if (name === undefined) break;
    literal.push(name);
  }
  return {prefix: literal.join('/'), rest: segments.slice(literal.length).join('/')};
}

/**
 * The directory a pattern's search starts from - the leading run of literal
 * segments, resolved against `cwd`. What you would watch to be told about
 * anything the pattern could match.
 */
export function globRoot(pattern: string, cwd: string = process.cwd()): string {
  return path.resolve(cwd, splitPattern(pattern.split(path.sep).join('/')).prefix);
}

function isHidden(name: string): boolean {
  return name.startsWith('.');
}

/**
 * Orders the entries of a directory so that walking depth-first reaches files
 * in the same order that sorting the finished paths would.
 *
 * Everything inside a directory `d` has a path starting `d/`, so `d` has to
 * be ordered as `d/` rather than as `d`. Otherwise a sibling file called
 * `d-1.feature` comes after the directory here and before it in a sorted
 * list, because `-` sorts before `/` - and a walk that hands files over as it
 * finds them would quietly report them in a different order from one that
 * collects and sorts.
 */
function byPathOrder(a: fs.Dirent, b: fs.Dirent): number {
  const left = a.isDirectory() ? `${a.name}/` : a.name;
  const right = b.isDirectory() ? `${b.name}/` : b.name;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** Told about each directory a walk could not read, and why. */
export type OnUnreadable = (directory: string, reason: string) => void;

function readEntries(directory: string, onUnreadable?: OnUnreadable): fs.Dirent[] {
  try {
    return fs.readdirSync(directory, {withFileTypes: true}).sort(byPathOrder);
  } catch (thrown) {
    // A directory gone since it was listed contributes no matches. One that
    // is there and cannot be read is said so: passed over in silence, the
    // files in it were never checked and the run looked clean.
    const code = (thrown as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') {
      onUnreadable?.(directory, code === 'EACCES' || code === 'EPERM' ? 'permission denied' : String(code));
    }
    return [];
  }
}

function walk(
  directory: string,
  onFile: (absolutePath: string) => void,
  onUnreadable?: OnUnreadable,
  hidden = false,
  pruned: (absolutePath: string) => boolean = () => false,
): void {
  for (const entry of readEntries(directory, onUnreadable)) {
    if (!hidden && isHidden(entry.name)) {
      continue;
    }
    const absolutePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      if (pruned(absolutePath)) continue;
      walk(absolutePath, onFile, onUnreadable, hidden, pruned);
    } else if (entry.isFile()) {
      onFile(absolutePath);
    }
  }
}

/**
 * The same walk, handing each file over as it is reached.
 *
 * Each directory is still read synchronously. `fs.promises.readdir` was tried
 * and is about 40% slower over a tree of a couple of thousand directories -
 * a promise for each directory costs more than reading it does - and it
 * bought nothing, because the only thing waiting on this walk is the work
 * being fed by it. What matters is that the walk is no longer one long block:
 * it gives way at every file, and the reading and checking downstream happen
 * in the gaps.
 */
async function* walkStream(
  root: string,
  onUnreadable?: OnUnreadable,
  hidden = false,
  pruned: (absolutePath: string) => boolean = () => false,
): AsyncGenerator<string> {
  // An explicit stack rather than recursion: a recursive async generator
  // delegates through one `yield*` per level of nesting for every file it
  // hands over, so a deep tree pays for its depth on every single file.
  const stack = [{directory: root, entries: readEntries(root, onUnreadable), index: 0}];

  while (stack.length > 0) {
    const top = stack[stack.length - 1]!;
    if (top.index >= top.entries.length) {
      stack.pop();
      continue;
    }

    const entry = top.entries[top.index++]!;
    if (!hidden && isHidden(entry.name)) {
      continue;
    }

    const absolutePath = path.join(top.directory, entry.name);
    if (entry.isDirectory()) {
      if (pruned(absolutePath)) continue;
      // Pushed so that its contents come before the entries after it here,
      // which is what a depth-first walk means.
      stack.push({directory: absolutePath, entries: readEntries(absolutePath, onUnreadable), index: 0});
    } else if (entry.isFile()) {
      yield absolutePath;
    }
  }
}

export interface GlobOptions {
  /** Directory that relative patterns and returned paths are relative to. */
  cwd?: string;
  /**
   * Patterns whose matches are dropped from the result, read as .gitignore
   * reads them. A pattern matching a directory drops everything below it.
   */
  ignore?: readonly string[];
  /**
   * The directory the ignore patterns are relative to: where the ignore file
   * is, which need not be `cwd`. Left out, `cwd`.
   */
  ignoreBase?: string;
  /** Told about each directory that could not be read. */
  onUnreadable?: OnUnreadable;
  /** Told about each path that matched but an ignore pattern skipped. */
  onIgnored?: (relativePath: string) => void;
}

/** One line of an ignore list, read the way .gitignore reads it. */
interface IgnoreRule {
  matches: RegExp;
  /** A `!` pattern, bringing back what an earlier one left out. */
  negated: boolean;
  /** A pattern ending in `/`, which only ever matches a directory. */
  directoryOnly: boolean;
}

/**
 * Reads an ignore pattern as .gitignore does. A pattern with no slash, other
 * than a trailing one, matches a name at any depth; one with a slash is
 * anchored to the working directory, whether or not it starts with `./` or
 * `/`; a trailing slash means directories only; and a leading `!` brings back
 * what an earlier pattern left out.
 */
function toIgnoreRule(pattern: string, ignoreCase = false): IgnoreRule {
  let text = pattern.split(path.sep).join('/');
  const negated = text.startsWith('!');
  if (negated) {
    text = text.slice(1);
  }
  const directoryOnly = text.endsWith('/');
  text = text.replace(/\/+$/u, '').replace(/^(?:\.\/)+/u, '');
  const anchored = text.includes('/');
  text = text.replace(/^\/+/u, '');
  return {matches: globToRegExp(anchored ? text : `**/${text}`, ignoreCase ? 'i' : ''), negated, directoryOnly};
}

/**
 * True when the path, or any directory leading to it, is ignored.
 *
 * Testing the parent directories is what makes an entry like `build` or `o*e`
 * skip the whole directory rather than only a file of that exact name. Without
 * it an ignore file has to spell out `build/**` everywhere, which is not how
 * .gitignore or .eslintignore behave. As there, the last pattern to match a
 * path decides, and nothing inside an ignored directory can be brought back.
 */
function isIgnored(relativePath: string, rules: readonly IgnoreRule[], lastIsDirectory = false): boolean {
  if (rules.length === 0) {
    return false;
  }
  const segments = relativePath.split('/');
  for (let depth = 1; depth <= segments.length; depth++) {
    const prefix = segments.slice(0, depth).join('/');
    const isDirectory = depth < segments.length || lastIsDirectory;
    let ignored = false;
    for (const rule of rules) {
      if ((isDirectory || !rule.directoryOnly) && rule.matches.test(prefix)) {
        ignored = !rule.negated;
      }
    }
    if (ignored) {
      return true;
    }
  }
  return false;
}

const caseInsensitive = new Map<string, boolean>();

/**
 * True when the file system holding `directory` ignores case, as macOS and
 * Windows do by default. There `Build` and `build` are one directory, and an
 * ignore pattern naming one has to skip the other - as git, which ignores
 * case on such a file system, does.
 */
export function ignoresCase(directory: string): boolean {
  const resolved = path.resolve(directory);
  const known = caseInsensitive.get(resolved);
  if (known !== undefined) {
    return known;
  }
  // The same directory spelled in the other case: found, and the same one, on
  // a file system that ignores case.
  const flipped = resolved.replace(/\p{L}/gu, (letter) =>
    letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase(),
  );
  let answer = false;
  if (flipped !== resolved) {
    try {
      answer = fs.realpathSync.native(flipped) === fs.realpathSync.native(resolved);
    } catch {
      answer = false;
    }
  }
  caseInsensitive.set(resolved, answer);
  return answer;
}

/**
 * True when the ignore patterns skip this whole directory - which they do
 * when it, or any directory above it, matches - read from `ignoreBase`.
 */
export function isDirectoryIgnored(
  directory: string,
  ignore: readonly string[],
  ignoreBase: string = process.cwd(),
): boolean {
  const relativePath = path.relative(ignoreBase, path.resolve(directory)).split(path.sep).join('/');
  if (relativePath === '' || relativePath.startsWith('../') || relativePath === '..') {
    return false;
  }
  const ignoreCase = ignoresCase(ignoreBase);
  return isIgnored(relativePath, ignore.map((pattern) => toIgnoreRule(pattern, ignoreCase)), true);
}

/**
 * True when the ignore patterns skip this file - it, or a directory on the
 * way to it, matches - read from `ignoreBase`. The file need not exist.
 */
export function isFileIgnored(file: string, ignore: readonly string[], ignoreBase: string = process.cwd()): boolean {
  const relativePath = path.relative(ignoreBase, path.resolve(file)).split(path.sep).join('/');
  if (relativePath === '' || relativePath.startsWith('../') || relativePath === '..') {
    return false;
  }
  const ignoreCase = ignoresCase(ignoreBase);
  return isIgnored(relativePath, ignore.map((pattern) => toIgnoreRule(pattern, ignoreCase)));
}

/** A relative path with forward slashes, and without the ../ it starts with. */
function withoutLeadingParents(relativePath: string): string {
  const segments = relativePath.split(path.sep);
  let first = 0;
  while (segments[first] === '..') first++;
  return segments.slice(first).join('/');
}

/** Everything a pattern needs in order to judge one path, worked out once. */
interface Search {
  /** Where the walk starts, so `a/b/**` does not scan the whole tree. */
  searchRoot: string;
  /** Whether the walk goes into names starting with a dot. */
  walksHidden: boolean;
  /**
   * True for a directory the ignore patterns skip whole. It is not walked:
   * nothing below it could be a match, and walking it anyway read every
   * file of node_modules, and failed the run on a directory there it could
   * not read.
   */
  pruned(absolutePath: string): boolean;
  /** The path to report, or `undefined` when this entry is not a match. */
  match(absolutePath: string): string | undefined;
}

function newSearch(pattern: string, options: GlobOptions): Search {
  const cwd = options.cwd ?? process.cwd();
  const normalisedPattern = pattern.split(path.sep).join('/');
  const ignoreCase = (options.ignore ?? []).length > 0 && ignoresCase(options.ignoreBase ?? cwd);
  const ignores = (options.ignore ?? []).map((pattern) => toIgnoreRule(pattern, ignoreCase));

  // Matched against absolute paths, with the literal start of the pattern
  // resolved first. Comparing the pattern as written with a path relative to
  // cwd goes wrong whenever the two spell the same place differently -
  // `./features/a.feature` against `features/a.feature`, or `../**` against
  // a file below cwd, which has no `../` at all - and the search comes back
  // empty rather than wrong, which reads as "nothing to report".
  //
  // A pattern holding no glob syntax names one path, which is looked at
  // directly rather than searched for, so a file named on purpose is found
  // even where a search would pass it by: a dotfile, or a symlink.
  const literal = literalPath(normalisedPattern);
  let searchRoot: string;
  let matches: RegExp;
  let walksHidden = false;
  if (literal !== undefined) {
    searchRoot = path.resolve(cwd, literal);
    matches = globToRegExp(escapeGlob(searchRoot.split(path.sep).join('/')));
  } else {
    const {prefix, rest} = splitPattern(normalisedPattern);
    searchRoot = path.resolve(cwd, prefix);
    const root = searchRoot.split(path.sep).join('/').replace(/\/$/, '');
    matches = globToRegExp(`${escapeGlob(root)}/${rest}`, '', false);
    // A segment spelling out a leading dot - .github/**, .h*, or one
    // alternative of a brace, {specs,.github/specs} - asks for names a search
    // passes over otherwise.
    walksHidden = /(?:^|[/{,])\\?\./u.test(rest);
  }

  const ignoreBase = path.resolve(cwd, options.ignoreBase ?? cwd);
  return {
    searchRoot,
    walksHidden,
    pruned(absolutePath: string): boolean {
      return ignores.length > 0 && isIgnored(withoutLeadingParents(path.relative(ignoreBase, absolutePath)), ignores, true);
    },
    match(absolutePath: string): string | undefined {
      const relativePath = path.relative(cwd, absolutePath).split(path.sep).join('/');
      if (!matches.test(absolutePath.split(path.sep).join('/'))) return undefined;
      // A file outside the ignore file's directory is reached through ../,
      // and those steps are not part of its name: matched too, a pattern
      // like .* skipped everything outside, .. being a name starting with a
      // dot. Only the names below where the two paths part are judged.
      const fromIgnoreBase = withoutLeadingParents(path.relative(ignoreBase, absolutePath));
      if (isIgnored(fromIgnoreBase, ignores)) {
        options.onIgnored?.(relativePath);
        return undefined;
      }
      return relativePath;
    },
  };
}

/**
 * Returns the files matching `pattern`, as paths relative to `cwd` using
 * forward slashes. Directories are never returned. Results are sorted.
 */
export function globSync(pattern: string, options: GlobOptions = {}): string[] {
  const search = newSearch(pattern, options);
  const found: string[] = [];

  const consider = (absolutePath: string): void => {
    const relativePath = search.match(absolutePath);
    if (relativePath !== undefined) {
      found.push(relativePath);
    }
  };

  const stats = statOrUndefined(search.searchRoot);
  if (stats === undefined) {
    return [];
  }
  if (stats.isFile()) {
    consider(search.searchRoot);
  } else {
    walk(search.searchRoot, consider, options.onUnreadable, search.walksHidden, search.pruned);
  }

  return found.sort();
}

/**
 * The same search, handing each match over as it is found.
 *
 * Collecting a whole tree before anything else starts is time in which
 * nothing is read, parsed or checked. This hands each match over as it is
 * reached, so the work after it starts on the first file rather than on the
 * last.
 *
 * The order is the order `globSync` returns, without anything being collected
 * to sort: `byPathOrder` is what makes the two agree.
 */
export async function* globStream(
  pattern: string,
  options: GlobOptions = {},
): AsyncGenerator<string> {
  const search = newSearch(pattern, options);

  const stats = statOrUndefined(search.searchRoot);
  if (stats === undefined) {
    return;
  }

  if (stats.isFile()) {
    const relativePath = search.match(search.searchRoot);
    if (relativePath !== undefined) {
      yield relativePath;
    }
    return;
  }

  for await (const absolutePath of walkStream(search.searchRoot, options.onUnreadable, search.walksHidden, search.pruned)) {
    const relativePath = search.match(absolutePath);
    if (relativePath !== undefined) {
      yield relativePath;
    }
  }
}

function statOrUndefined(target: string): fs.Stats | undefined {
  try {
    return fs.statSync(target);
  } catch {
    return undefined;
  }
}

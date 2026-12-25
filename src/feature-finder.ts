/**
 * Turning the paths, directories and globs given on the command line into a
 * list of feature files.
 */
import fs from 'node:fs';
import path from 'node:path';
import {escapeGlob, globRoot, globStream, globSync, isDirectoryIgnored, isFileIgnored, literalPath} from './util/glob.ts';

/** The ignore file looked for when `--ignore` is not given. */
export const DEFAULT_IGNORE_FILE_NAME = '.gurkencheckignore';

/**
 * Never worth linting, and expensive to walk into. Always skipped, whatever
 * else is ignored, unless an ignore list says `!node_modules`.
 */
export const DEFAULT_IGNORED_PATTERNS = ['node_modules'];

export interface FeatureSearch {
  /** Matching feature files, relative to the working directory. */
  files: string[];
  /** Arguments that were neither a feature file, a directory nor a glob. */
  invalidPatterns: string[];
  /** Feature files named outright that the ignore patterns skip. */
  ignoredFiles: string[];
  /** Directories the search could not read, each with why. */
  unreadable: {directory: string; reason: string}[];
  /**
   * Arguments that matched no feature files - a glob with a typo in it, or a
   * directory holding none - other than ones the ignore patterns skip, which
   * are in `ignoredFiles`.
   */
  unmatched: string[];
  /** Arguments every feature file of which an ignore pattern skips. */
  allIgnored: string[];
}

export interface FeatureFileStream {
  /**
   * Matching feature files, found as the walk reaches them, in the order
   * `findFeatureFiles` returns them in.
   */
  files: AsyncGenerator<string>;
  /**
   * Arguments that were neither a feature file, a directory nor a glob.
   *
   * Known before anything is walked, so a caller can give up on a bad
   * argument without having searched for the good ones.
   */
  invalidPatterns: string[];
  /**
   * Feature files named outright that the ignore patterns skip.
   *
   * They stay skipped, so a list of changed files can be handed over whole,
   * but a file you asked for by name and did not get is worth a word: said
   * nothing about, it reads as a clean result.
   */
  ignoredFiles: string[];
  /**
   * Directories the search could not read, each with why. Filled in as the
   * walk meets them, so complete once `files` has been read to the end.
   */
  unreadable: {directory: string; reason: string}[];
  /**
   * Arguments that matched no feature files, other than ones the ignore
   * patterns skip. Known only once `files` has been read to the end.
   */
  unmatched: string[];
  /** Arguments every feature file of which an ignore pattern skips; known at the end too. */
  allIgnored: string[];
}

/**
 * A path that exists, spelled as the disk spells it: on a file system that
 * ignores case, `features/LOGIN.feature` names `features/Login.feature`, and
 * reported as typed, file-name would judge a name the file does not have.
 * Only the case is put right; a symlink stays the name it was given.
 */
function onDiskSpelling(given: string): string {
  const absolute = path.resolve(given);
  // Most paths are spelled as they are on disk already, which one call says;
  // listing every directory on the way, for each of thousands of files named
  // on the command line, made naming them fifty times slower than a walk.
  try {
    if (fs.realpathSync.native(absolute) === absolute) {
      return given;
    }
  } catch {
    return given;
  }
  const {root} = path.parse(absolute);
  let spelled = root;
  for (const segment of absolute.slice(root.length).split(path.sep).filter((part) => part !== '')) {
    let entries: string[] = [];
    try {
      entries = fs.readdirSync(spelled);
    } catch {
      return given;
    }
    const match = entries.includes(segment)
      ? segment
      : entries.find((entry) => entry.toLowerCase() === segment.toLowerCase());
    spelled = path.join(spelled, match ?? segment);
  }
  if (spelled === absolute) {
    return given;
  }
  return path.isAbsolute(given) ? spelled : path.relative(process.cwd(), spelled) || '.';
}

/** The argument with forward slashes, whatever the platform writes. */
function toSlashes(pattern: string): string {
  return pattern.split(path.sep).join('/');
}

/**
 * Expands one command line argument into the globs to search, or `undefined`
 * when it does not name anything usable. Only feature files are kept from
 * what they match.
 *
 * Something that exists is taken as a name rather than as a glob, and
 * escaped, so a file or directory whose name holds glob characters - `[wip]`,
 * `{x}` - is still found, and a directory called `x.feature` is searched. A
 * name without glob syntax that does not exist is reported rather than
 * searched for: matching nothing, it would end in a clean run.
 *
 * Any other glob is searched as written, and the directories it matches are
 * searched as well, so `features/*`, `**` and `features/**\/` all mean what a
 * shell would make of them.
 */
function toFeatureGlobs(given: string): FeatureGlobs | undefined {
  if (given === '.') {
    return {globs: ['**/*.feature']};
  }
  // A file named with a slash after it - tab completion leaves one after a
  // directory, and a name like c.feature is easily taken for one - is the
  // file all the same; asking the file system for it with the slash says
  // it is not there.
  const withoutSlash = given.replace(/(?<=[^/])\/+$/u, '');
  const pattern = withoutSlash !== given && isFile(withoutSlash) ? withoutSlash : given;
  const literal = literalGlobs(pattern);

  const glob = withPrefixAsOnDisk(toSlashes(pattern).replace(/(?<=.)\/+$/, ''));
  if (literalPath(glob) === undefined) {
    // A glob is searched as a glob, as a shell would expand it, and taken as a
    // name only when it matches nothing - which is how [wip].feature is still
    // found. Taken as a name first, one committed file called *.feature, or a
    // directory called **, narrowed the glob CI passes to itself, and every
    // other feature file went unchecked with exit 0.
    return {globs: globForms(glob), ...(literal === undefined ? {} : {fallback: literal})};
  }
  return literal === undefined ? undefined : {globs: literal};
}

/**
 * A glob with its leading run of plain directories spelled as the disk spells
 * them: FEATURES/*.feature on a file system that ignores case reported
 * FEATURES/bad.feature, a path no listing shows, where a path named outright
 * is already put right.
 */
function withPrefixAsOnDisk(glob: string): string {
  const segments = glob.split('/');
  let literal = 0;
  while (literal < segments.length - 1 && literalPath(segments[literal]!) !== undefined) literal++;
  const prefix = segments.slice(0, literal).join('/');
  if (prefix === '' || !isDirectory(prefix)) {
    return glob;
  }
  return [toSlashes(onDiskSpelling(prefix)), ...segments.slice(literal)].join('/');
}

/** The globs searching a path that exists, as the name it is, or undefined. */
function literalGlobs(pattern: string): string[] | undefined {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(pattern);
  } catch {
    return undefined;
  }
  if (stats.isDirectory()) {
    return [`${escapeGlob(toSlashes(onDiskSpelling(pattern))).replace(/\/+$/, '')}/**/*.feature`];
  }
  if (stats.isFile()) {
    const spelled = onDiskSpelling(pattern);
    return isFeatureFile(spelled) ? [escapeGlob(toSlashes(spelled))] : undefined;
  }
  return undefined;
}

/**
 * The globs a glob argument stands for: what it matches, and below the
 * directories it matches - one ending in .feature too, as the shell's
 * expansion of it would search a directory called checkout.feature.
 */
function globForms(glob: string): string[] {
  if (/(?:^|\/)\*\*$/.test(glob)) {
    return [`${glob}/*.feature`];
  }
  return [glob, `${glob}/**/*.feature`];
}

/** What one argument is searched as. */
interface FeatureGlobs {
  globs: string[];
  /** Searched instead when `globs` match no feature file: the argument as a name. */
  fallback?: string[];
}

function isDirectory(name: string): boolean {
  try {
    return fs.statSync(name).isDirectory();
  } catch {
    return false;
  }
}

function isFile(name: string): boolean {
  try {
    return fs.statSync(name).isFile();
  } catch {
    return false;
  }
}

function isFeatureFile(name: string): boolean {
  return name.endsWith('.feature');
}

/**
 * What makes two paths the same file: where they lead, in the case the disk
 * has it in. `a.feature` and `A.feature` on a file system that ignores case,
 * or a file and a symlink to it, are one file and should be checked once.
 */
function identityOf(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return path.resolve(file);
  }
}

/** The files with any repeat of one already listed left out, in order. */
function withoutRepeats(files: readonly string[]): string[] {
  const seen = new Set<string>();
  return files.filter((file) => {
    const identity = identityOf(file);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

/**
 * Why an argument the search refused names nothing to check, in a sentence.
 *
 * Only a name can be refused - any glob is searched - and a name is refused
 * for one of three reasons, each with its own remedy. Calling all three an
 * invalid format sent you looking at the spelling of a file that was there.
 */
export function describeInvalidPattern(pattern: string): string {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(pattern);
  } catch (thrown) {
    // Each of these is there in some sense, and "does not exist" sent you
    // looking for a typo.
    const code = (thrown as NodeJS.ErrnoException).code;
    if (code === 'ELOOP') {
      return `"${pattern}" is a symlink that leads back to itself.`;
    }
    if (code === 'EACCES' || code === 'EPERM') {
      return `"${pattern}" cannot be reached: permission denied.`;
    }
    try {
      if (fs.lstatSync(pattern).isSymbolicLink()) {
        return `"${pattern}" is a symlink to ${fs.readlinkSync(pattern)}, which does not exist.`;
      }
    } catch {
      // Not there at all.
    }
    return `"${pattern}" does not exist.`;
  }
  // Asked about one that is fine - as a caller of the library may - it says
  // so rather than finding fault with it.
  if (stats.isDirectory()) {
    return `"${pattern}" is a directory, which names feature files to check.`;
  }
  if (stats.isFile()) {
    // Judged by the name on disk, as the search judged it: typed in another
    // case on a file system that ignores it, c.feature reaches c.FEATURE,
    // and was refused with a message calling it a feature file.
    const spelled = onDiskSpelling(pattern);
    if (isFeatureFile(spelled)) {
      return `"${pattern}" is a feature file, which names itself to check.`;
    }
    return isFeatureFile(pattern)
      ? `"${pattern}" is "${spelled}" on disk, which is not a .feature file.`
      : `"${pattern}" is not a .feature file.`;
  }
  return `"${pattern}" is neither a file nor a directory.`;
}

/**
 * True when the argument names a feature file, or a directory, that the
 * ignore patterns skip.
 */
function isIgnoredFile(pattern: string, globs: readonly string[], ignore: IgnoreList): boolean {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(pattern);
  } catch {
    stats = undefined;
  }
  if (stats?.isDirectory() === true) {
    return isDirectoryIgnored(pattern, ignore.patterns, ignore.base);
  }
  const [featureGlob] = globs;
  if (globs.length !== 1 || !isFeatureFile(pattern) || literalPath(featureGlob!) === undefined) {
    return false;
  }
  return (
    globSync(featureGlob!).length > 0 &&
    globSync(featureGlob!, {ignore: ignore.patterns, ignoreBase: ignore.base}).length === 0
  );
}

/**
 * The ignore file a run with no --ignore uses: the nearest
 * `.gurkencheckignore` in the working directory or any directory above it,
 * or `undefined` when there is none - found the way the configuration is, so
 * that running from a subdirectory of a project skips what the project
 * skips.
 */
export function findIgnoreFile(cwd: string = process.cwd()): string | undefined {
  let directory = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(directory, DEFAULT_IGNORE_FILE_NAME);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return undefined;
    }
    directory = parent;
  }
}

/** Ignore patterns, and the directory they are relative to. */
interface IgnoreList {
  patterns: string[];
  base: string;
}

/**
 * The patterns a run skips: --ignore's, relative to the working directory, or
 * the nearest ignore file's, relative to where it is.
 */
function readIgnoreList(ignoreArgument: readonly string[] | undefined): IgnoreList {
  const given = ignoreArgument?.filter((pattern) => pattern.trim() !== '') ?? [];
  const file = given.length > 0 ? undefined : findIgnoreFile();
  return {
    patterns: readIgnorePatterns(ignoreArgument, file ?? DEFAULT_IGNORE_FILE_NAME),
    base: file === undefined ? process.cwd() : path.dirname(file),
  };
}

/**
 * True when a search of the working directory would find this feature file
 * once it is saved: it is below that directory, nothing on the way to it -
 * nor the file itself - is hidden by a name starting with a dot, and the
 * ignore patterns do not skip it. For a file that is not on disk yet, which
 * no search can find: an editor's new document.
 */
export function wouldBeFound(file: string, ignoreArgument?: readonly string[]): boolean {
  const relative = path.relative(process.cwd(), path.resolve(file));
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative) || !isFeatureFile(file)) {
    return false;
  }
  if (relative.split(path.sep).some((segment) => segment.startsWith('.'))) {
    return false;
  }
  const ignore = readIgnoreList(ignoreArgument);
  return !isFileIgnored(file, ignore.patterns, ignore.base);
}

/**
 * The patterns a run skips: node_modules, always, then --ignore's or the
 * ignore file's, one per line, leaving out blank lines and comments.
 *
 * The list adds to node_modules rather than replacing it. Replacing it meant
 * that writing an ignore file for anything else - build, legacy - started
 * linting every installed package. As the last pattern to match decides,
 * `!node_modules` in the list still brings it back for anyone who wants it.
 */
export function readIgnorePatterns(
  ignoreArgument: readonly string[] | undefined,
  ignoreFileName: string = findIgnoreFile() ?? DEFAULT_IGNORE_FILE_NAME,
): string[] {
  const given = ignoreArgument?.filter((pattern) => pattern.trim() !== '') ?? [];
  if (given.length > 0) {
    return withDefaults(given);
  }

  let contents: string;
  try {
    // A FIFO is waited on for ever by a read; anything but a regular file
    // (or a directory, which reports itself) is refused before it is read.
    const stats = fs.statSync(ignoreFileName);
    if (!stats.isFile() && !stats.isDirectory()) {
      throw Object.assign(new Error('not a regular file'), {code: 'ENOTFILE'});
    }
    contents = fs.readFileSync(ignoreFileName, 'utf8');
  } catch (thrown) {
    // No ignore file: the defaults alone. Reading it outright rather than
    // checking that it exists first closes the gap between the two, in which
    // it can be moved or removed. One that is there and cannot be read is an
    // error, as an unreadable configuration is: passed over, the files it
    // skips were linted without a word.
    const code = (thrown as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return [...DEFAULT_IGNORED_PATTERNS];
    }
    throw new Error(
      `Could not read the ignore file "${path.relative(process.cwd(), ignoreFileName) || ignoreFileName}": ${
        code === 'EACCES' || code === 'EPERM'
          ? 'permission denied'
          : code === 'EISDIR'
            ? 'it is a directory'
            : code === 'ENOTFILE'
              ? 'it is not a regular file'
              : String(code)
      }.`,
    );
  }

  const patterns = contents
    .replace(/^\uFEFF/u, '')
    .split(/\r\n|\r|\n/)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
  return withDefaults(patterns);
}

/**
 * The patterns with node_modules skipped as well. Put after them, where the
 * last pattern to match decides, so that a negation meant for something
 * else - the !*\/ of a list that skips everything but feature files - does
 * not bring node_modules back; put before them only when one of them names
 * node_modules to bring it back.
 */
function withDefaults(patterns: readonly string[]): string[] {
  const bringsBack = patterns.some((pattern) => /^!(?:\*\*\/|\/)?node_modules\/?$/u.test(pattern.trim()));
  return bringsBack ? [...DEFAULT_IGNORED_PATTERNS, ...patterns] : [...patterns, ...DEFAULT_IGNORED_PATTERNS];
}

/**
 * The patterns of a comma separated --ignore list. A comma inside braces or
 * brackets belongs to the glob - {legacy,drafts} - and split there, neither
 * was skipped and a directory called {legacy was instead.
 */
export function splitIgnoreList(list: string): string[] {
  const patterns: string[] = [];
  let depth = 0;
  let current = '';
  for (let index = 0; index < list.length; index++) {
    const character = list[index]!;
    if (character === '\\' && index + 1 < list.length) {
      current += character + list[++index]!;
      continue;
    }
    if (character === '{' || character === '[') depth++;
    else if ((character === '}' || character === ']') && depth > 0) depth--;
    if (character === ',' && depth === 0) {
      patterns.push(current.trim());
      current = '';
    } else {
      current += character;
    }
  }
  patterns.push(current.trim());
  return patterns;
}

/**
 * Refuses a string where a list belongs, for a caller in plain JavaScript,
 * whom the type does not stop. findFeatureFiles('features') searched for
 * each of its letters, found none of them, and handed back no files - and
 * lint over no files passed.
 */
function refuseString(given: unknown, what: string): void {
  if (typeof given === 'string') {
    throw new TypeError(`Expected a list of ${what}, not the string "${given}". Put it in an array.`);
  }
}

/**
 * Finds the feature files named by the given patterns. With no patterns, the
 * working directory is searched recursively.
 */
export function findFeatureFiles(
  patterns: readonly string[],
  ignoreArgument?: readonly string[],
): FeatureSearch {
  refuseString(patterns, 'paths');
  refuseString(ignoreArgument, 'ignore patterns');
  const searched = patterns.length > 0 ? patterns : ['.'];
  const ignore = readIgnoreList(ignoreArgument);

  const files: string[] = [];
  const invalidPatterns: string[] = [];
  const ignoredFiles: string[] = [];
  const unmatched: string[] = [];
  const allIgnored: string[] = [];
  const unreadable: {directory: string; reason: string}[] = [];
  const onUnreadable = (directory: string, reason: string): void => {
    if (!unreadable.some((entry) => entry.directory === directory)) {
      unreadable.push({directory: path.relative(process.cwd(), directory) || '.', reason});
    }
  };

  for (const pattern of searched) {
    const expanded = toFeatureGlobs(pattern);
    if (expanded === undefined) {
      invalidPatterns.push(pattern);
      continue;
    }
    if (isIgnoredFile(pattern, expanded.globs, ignore)) {
      (isDirectory(pattern) ? allIgnored : ignoredFiles).push(pattern);
      continue;
    }
    let matched = 0;
    let skipped = 0;
    const onIgnored = (file: string): void => {
      if (isFeatureFile(file)) skipped++;
    };
    const search = (globs: readonly string[]): void => {
      for (const featureGlob of globs) {
        const found = globSync(featureGlob, {
          ignore: ignore.patterns,
          ignoreBase: ignore.base,
          onUnreadable,
          onIgnored,
        }).filter(isFeatureFile);
        matched += found.length;
        files.push(...found);
      }
    };
    search(expanded.globs);
    if (matched === 0 && skipped === 0 && expanded.fallback !== undefined) {
      search(expanded.fallback);
    }
    if (matched === 0) {
      (skipped > 0 ? allIgnored : unmatched).push(pattern);
    }
  }

  return {files: withoutRepeats(files), invalidPatterns, ignoredFiles, unreadable, unmatched, allIgnored};
}

/**
 * The same search, handing each file over as it is found.
 *
 * Walking a large tree to the end before anything else starts is time in
 * which nothing is read, parsed or checked. Handing files over as they turn
 * up lets the rest of the work begin on the first one.
 *
 * Only a run given more than one pattern remembers what it has already
 * handed over: one walk cannot reach the same file twice, and remembering is
 * what a stream is trying to avoid.
 */
export function findFeatureFileStream(
  patterns: readonly string[],
  ignoreArgument?: readonly string[],
): FeatureFileStream {
  refuseString(patterns, 'paths');
  refuseString(ignoreArgument, 'ignore patterns');
  const searched = patterns.length > 0 ? patterns : ['.'];
  const ignore = readIgnoreList(ignoreArgument);

  /** Each argument still to search, with the globs it stands for. */
  const searches: {pattern: string; globs: string[]; fallback?: string[]}[] = [];
  const invalidPatterns: string[] = [];
  const ignoredFiles: string[] = [];
  const unmatched: string[] = [];
  const allIgnored: string[] = [];
  const unreadable: {directory: string; reason: string}[] = [];
  const onUnreadable = (directory: string, reason: string): void => {
    const shown = path.relative(process.cwd(), directory) || '.';
    if (!unreadable.some((entry) => entry.directory === shown)) {
      unreadable.push({directory: shown, reason});
    }
  };

  for (const pattern of searched) {
    const expanded = toFeatureGlobs(pattern);
    if (expanded === undefined) {
      invalidPatterns.push(pattern);
    } else {
      if (isIgnoredFile(pattern, expanded.globs, ignore)) {
        // A file named and skipped is a notice, so a list of changed files
        // can hold ignored ones; a directory named and skipped whole checked
        // nothing, as a glob matching only ignored files does, and says so.
        (isDirectory(pattern) ? allIgnored : ignoredFiles).push(pattern);
      } else {
        searches.push({pattern, ...expanded});
      }
    }
  }

  async function* files(): AsyncGenerator<string> {
    const globCount = searches.reduce(
      (count, search) => count + search.globs.length + (search.fallback?.length ?? 0),
      0,
    );
    const seen = globCount > 1 ? new Set<string>() : undefined;

    for (const {pattern, globs, fallback} of searches) {
      // Counted before repeats are dropped: a pattern whose files another
      // one handed over already did match something.
      let matched = 0;
      let skipped = 0;
      const search = async function* (featureGlobs: readonly string[]): AsyncGenerator<string> {
        for (const featureGlob of featureGlobs) {
          for await (const file of globStream(featureGlob, {
            ignore: ignore.patterns,
            ignoreBase: ignore.base,
            onUnreadable,
            onIgnored: (ignored) => {
              if (isFeatureFile(ignored)) skipped++;
            },
          })) {
            if (!isFeatureFile(file)) continue;
            matched++;
            if (seen !== undefined) {
              const identity = identityOf(file);
              if (seen.has(identity)) continue;
              seen.add(identity);
            }
            yield file;
          }
        }
      };
      yield* search(globs);
      // The argument as a name only when, as a glob, it found nothing.
      if (matched === 0 && skipped === 0 && fallback !== undefined) {
        yield* search(fallback);
      }
      if (matched === 0) {
        (skipped > 0 ? allIgnored : unmatched).push(pattern);
      }
    }
  }

  return {files: files(), invalidPatterns, ignoredFiles, unreadable, unmatched, allIgnored};
}

/**
 * What to say about the arguments that matched no feature files: each by
 * name, or, given none, the working directory.
 */
export function unmatchedMessages(
  search: {unmatched: readonly string[]; allIgnored: readonly string[]},
  given: readonly string[],
): string[] {
  if (given.length === 0) {
    if (search.allIgnored.length > 0) {
      return ['Every feature file in the working directory or below is skipped by an ignore pattern.'];
    }
    return search.unmatched.length === 0 ? [] : ['No feature files found in the working directory or below.'];
  }
  return [
    ...search.unmatched.map((pattern) => `"${pattern}" matched no feature files.`),
    ...search.allIgnored.map((pattern) => `Every feature file "${pattern}" matched is skipped by an ignore pattern.`),
  ];
}

/**
 * The directories a set of patterns could draw feature files from.
 *
 * What to watch, in other words. A directory rather than the files
 * themselves, so that a file created after the run started is noticed too -
 * watching only what was found would never hear about anything new.
 *
 * A directory inside another one in the list is dropped: a recursive watch on
 * the parent already covers it, and two watches over one place would report
 * every change twice.
 */
export function featureRoots(patterns: readonly string[]): string[] {
  const searched = patterns.length > 0 ? patterns : ['.'];
  const roots = new Set<string>();

  for (const pattern of searched) {
    const expanded = toFeatureGlobs(pattern);
    for (const featureGlob of [...(expanded?.globs ?? []), ...(expanded?.fallback ?? [])]) {
      roots.add(globRoot(featureGlob));
    }
  }

  // Shorter paths sort first, so a parent is always seen before its children.
  const sorted = [...roots].sort();
  const kept: string[] = [];
  for (const root of sorted) {
    const covered = kept.some(
      (parent) => root === parent || root.startsWith(`${parent}${path.sep}`),
    );
    if (!covered) {
      kept.push(root);
    }
  }
  return kept;
}

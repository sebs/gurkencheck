/**
 * Word splitting and case conversion, as used by the `file-name` rule.
 * Replaces lodash's `startCase`/`camelCase`/`kebabCase`/`snakeCase`.
 */

/** Capital letters, in any script. */
const UPPER = String.raw`\p{Lu}\p{Lt}`;
/**
 * Small letters, letters with no case at all - Japanese, Chinese, Arabic -
 * combining marks, and symbols such as emoji with what joins them, all of
 * which carry on a word the way small letters do. Without the marks, a
 * Devanagari vowel sign, or the accent of an é stored as e and a combining
 * acute (as macOS stores file names), ended the word in the middle; without
 * the symbols, an emoji in a name was dropped from the suggested one.
 */
const LOWER = String.raw`\p{Ll}\p{Lm}\p{Lo}\p{M}\p{So}\p{Sk}\u200D`;
const DIGIT = String.raw`\p{Nd}`;

const WORD = new RegExp(
  [
    `[${UPPER}]{2,}(?=[${UPPER}][${LOWER}]+[${DIGIT}]*|(?![${UPPER}${LOWER}${DIGIT}]))`,
    // Small letters carry a word on through digits, however often the two
    // take turns: e2e, i18n, k8s and base64url are each one word. Only a
    // capital starts the next one, so they could never pass kebab-case
    // while a digit ended the word - the hint was "e2-e".
    `[${UPPER}]?[${LOWER}]+(?:[${DIGIT}]+[${LOWER}]*)*`,
    // The same word with its first letter a capital, as PascalCase writes
    // it: E2e, K8s, I18n.
    `[${UPPER}][${DIGIT}]+[${LOWER}]+(?:[${DIGIT}]+[${LOWER}]*)*`,
    // A capital followed by a small letter starts the next word, so OAuth
    // is O and Auth rather than OA and uth.
    `[${UPPER}]+(?![${LOWER}])[${DIGIT}]*`,
    // Digits and the small letters after them are one word: 2fa, 3d, 4k -
    // and 6in4 and 1080p60, as above.
    `[${DIGIT}]+(?:[${LOWER}]+[${DIGIT}]*)*`,
  ].join('|'),
  'gu',
);

/**
 * Splits an identifier into words, breaking on separators, on lower-to-upper
 * transitions and between a run of capitals and a following capitalised word
 * (so `XMLHttpRequest` becomes `XML`, `Http`, `Request`). Letters outside
 * ASCII are letters too: `Über` is one word, not `Ber`.
 */
export function words(value: string): string[] {
  return value.match(WORD) ?? [];
}

function upperFirst(word: string): string {
  return word.charAt(0).toUpperCase() + word.slice(1);
}

/** `my fancy feature` -> `My Fancy Feature` */
export function titleCase(value: string): string {
  return words(value).map(upperFirst).join(' ');
}

/** `my fancy feature` -> `MyFancyFeature` */
export function pascalCase(value: string): string {
  return words(value).map(upperFirst).join('');
}

/** `my fancy feature` -> `myFancyFeature` */
export function camelCase(value: string): string {
  return words(value)
    .map((word, index) => (index === 0 ? word.toLowerCase() : upperFirst(word.toLowerCase())))
    .join('');
}

/** `my fancy feature` -> `my-fancy-feature` */
export function kebabCase(value: string): string {
  return words(value)
    .map((word) => word.toLowerCase())
    .join('-');
}

/** `my fancy feature` -> `my_fancy_feature` */
export function snakeCase(value: string): string {
  return words(value)
    .map((word) => word.toLowerCase())
    .join('_');
}

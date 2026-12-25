import assert from 'node:assert/strict';
import {test} from 'node:test';
import {camelCase, kebabCase, pascalCase, snakeCase, titleCase, words} from '../../src/util/case.ts';

test('words splits on separators and case changes', () => {
  assert.deepEqual(words('my-fancy_feature file'), ['my', 'fancy', 'feature', 'file']);
  assert.deepEqual(words('PascalCaseWithFiveWords'), [
    'Pascal',
    'Case',
    'With',
    'Five',
    'Words',
  ]);
  assert.deepEqual(words('XMLHttpRequest'), ['XML', 'Http', 'Request']);
  assert.deepEqual(words('version2Point3'), ['version2', 'Point3']);
  assert.deepEqual(words('OAuthLogin'), ['O', 'Auth', 'Login']);
  assert.deepEqual(words('IOStream'), ['IO', 'Stream']);
  assert.deepEqual(words('ABC'), ['ABC']);
});

test('a name already in a style stays as it is', () => {
  assert.equal(pascalCase('OAuthLogin'), 'OAuthLogin');
  assert.equal(pascalCase('OAuth2Login'), 'OAuth2Login');
  assert.equal(kebabCase('OAuthLogin'), 'o-auth-login');
});

const SAMPLES = ['PascalCaseWithFiveWords', 'pascal case with five words', 'pascal_case_with_five_words'];

for (const sample of SAMPLES) {
  test(`converts "${sample}" into every style`, () => {
    assert.equal(pascalCase(sample), 'PascalCaseWithFiveWords');
    assert.equal(titleCase(sample), 'Pascal Case With Five Words');
    assert.equal(camelCase(sample), 'pascalCaseWithFiveWords');
    assert.equal(kebabCase(sample), 'pascal-case-with-five-words');
    assert.equal(snakeCase(sample), 'pascal_case_with_five_words');
  });
}

test('handles an empty name', () => {
  assert.equal(pascalCase(''), '');
  assert.equal(kebabCase(''), '');
});

test('keeps letters outside ASCII', () => {
  assert.deepEqual(words('Über Größe'), ['Über', 'Größe']);
  assert.equal(pascalCase('über größe'), 'ÜberGröße');
  assert.equal(kebabCase('ÜberGröße'), 'über-größe');
  assert.equal(kebabCase('日本語'), '日本語');
  assert.equal(snakeCase('ÉTÉ Été'), 'été_été');
});

test('a combining mark carries on the word it is in', () => {
  assert.deepEqual(words('हिन्दी-पाठ'), ['हिन्दी', 'पाठ']);
  assert.equal(kebabCase('हिन्दी-पाठ'), 'हिन्दी-पाठ');
  const decomposed = 'café-login';
  assert.equal(kebabCase(decomposed), decomposed);
  assert.equal(pascalCase('Été plan'), 'ÉtéPlan');
});

test('a word may start with digits', () => {
  assert.deepEqual(words('user-2fa'), ['user', '2fa']);
  assert.equal(kebabCase('user-2fa'), 'user-2fa');
  assert.equal(snakeCase('render_3d_model'), 'render_3d_model');
  assert.equal(kebabCase('4k-video'), '4k-video');
});

test('small letters and digits taking turns are one word', () => {
  for (const name of ['e2e', 'i18n', 'k8s', 'a11y', 'l10n', 'base64url', 'sha256sum', 'web3js', '6in4', '1080p60']) {
    assert.deepEqual(words(name), [name]);
  }
  assert.equal(kebabCase('e2e-smoke'), 'e2e-smoke');
  assert.equal(kebabCase('ipv4-to-6in4'), 'ipv4-to-6in4');
  assert.equal(snakeCase('e2e_checkout'), 'e2e_checkout');
  assert.equal(camelCase('e2e smoke'), 'e2eSmoke');
  assert.equal(pascalCase('e2e-smoke'), 'E2eSmoke');
});

test('a name written in a style reads as written in it', () => {
  // Otherwise the rule refuses the very name it suggested.
  const styles = [pascalCase, titleCase, camelCase, kebabCase, snakeCase];
  for (const name of ['e2e-smoke', 'k8s pod', 'i18n', 'ipv4_to_6in4', 'base64url', 'user-2fa', 'OAuth2Login', '1080p60 video']) {
    for (const style of styles) {
      assert.equal(style(style(name)), style(name), `${style.name} of "${name}"`);
    }
  }
  assert.deepEqual(words('E2eSmoke'), ['E2e', 'Smoke']);
  assert.deepEqual(words('K8sPod'), ['K8s', 'Pod']);
});

test('a capital still starts a word after digits', () => {
  assert.deepEqual(words('e2eSmoke'), ['e2e', 'Smoke']);
  assert.deepEqual(words('E2ESmoke'), ['E2', 'E', 'Smoke']);
  assert.equal(pascalCase('E2ESmoke'), 'E2ESmoke');
  assert.equal(pascalCase('Base64Url'), 'Base64Url');
  assert.equal(kebabCase('Base64Url'), 'base64-url');
});

test('an emoji in a name is part of a word, not dropped', () => {
  assert.equal(kebabCase('🚀-launch'), '🚀-launch');
  assert.equal(kebabCase('👨‍👩‍👧-family'), '👨‍👩‍👧-family');
  assert.equal(kebabCase('___'), '');
});

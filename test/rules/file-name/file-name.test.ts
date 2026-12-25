import assert from 'node:assert/strict';
import {test} from 'node:test';
import rule from '../../../src/rules/file-name.ts';
import {checkRule, runRule} from '../../helpers.ts';

const FIXTURES = {
  PascalCase: 'PascalCaseWithFiveWords',
  'Title Case': 'Title Case',
  camelCase: 'camelCase',
  'kebab-case': 'kebab-case',
  snake_case: 'snake_case',
};

/** What each fixture's name should look like once converted to each style. */
const EXPECTED: Record<string, Record<string, string>> = {
  'kebab-case': {
    PascalCase: 'pascal-case-with-five-words',
    'Title Case': 'title-case',
    camelCase: 'camel-case',
    snake_case: 'snake-case',
  },
  camelCase: {
    PascalCase: 'pascalCaseWithFiveWords',
    'Title Case': 'titleCase',
    'kebab-case': 'kebabCase',
    snake_case: 'snakeCase',
  },
  PascalCase: {
    'Title Case': 'TitleCase',
    camelCase: 'CamelCase',
    'kebab-case': 'KebabCase',
    snake_case: 'SnakeCase',
  },
  'Title Case': {
    PascalCase: 'Pascal Case With Five Words',
    camelCase: 'Camel Case',
    'kebab-case': 'Kebab Case',
    snake_case: 'Snake Case',
  },
  snake_case: {
    PascalCase: 'pascal_case_with_five_words',
    'Title Case': 'title_case',
    camelCase: 'camel_case',
    'kebab-case': 'kebab_case',
  },
};

for (const [style, fixture] of Object.entries(FIXTURES)) {
  test(`accepts a file already written in ${style}`, async () => {
    await checkRule(rule, `file-name/${fixture}.feature`, {style}, []);
  });
}

for (const [style, cases] of Object.entries(EXPECTED)) {
  for (const [fixtureStyle, corrected] of Object.entries(cases)) {
    test(`reports a ${fixtureStyle} file name when ${style} is required`, async () => {
      await checkRule(rule, `file-name/${FIXTURES[fixtureStyle as keyof typeof FIXTURES]}.feature`, {style}, [
        {
          message: `File names should be written in ${style} e.g. "${corrected}.feature"`,
          line: 0,
        },
      ]);
    });
  }
}

test('rejects a style it does not know', async () => {
  assert.throws(
    () => runRule(rule, 'file-name/camelCase.feature', {style: 'SHOUTING'}),
    /style "SHOUTING" is not supported by the file-name rule/u,
  );
});

test('a name with no letters or digits gets no example of an empty name', async () => {
  const {parseFeature} = await import('../../../src/gherkin/parse.ts');
  const {newRunContext} = await import('../../../src/rules.ts');
  const {feature, file} = parseFeature('features/___.feature', 'Feature: A\n');
  const errors = await rule.run(feature, file, {style: 'kebab-case'}, newRunContext());
  assert.deepEqual(
    errors.map((error) => error.message),
    ['File names should be written in kebab-case, but "___" holds no letters or digits to write that way'],
  );
});

test('a name with a word such as e2e or i18n in it can be written in every style', async () => {
  const {parseFeature} = await import('../../../src/gherkin/parse.ts');
  const {newRunContext} = await import('../../../src/rules.ts');
  const accepted: [string, string][] = [
    ['e2e-smoke', 'kebab-case'],
    ['i18n', 'kebab-case'],
    ['k8s-pod', 'kebab-case'],
    ['ipv4_to_6in4', 'snake_case'],
    ['e2eSmoke', 'camelCase'],
    ['E2eSmoke', 'PascalCase'],
    ['E2e Smoke', 'Title Case'],
  ];
  for (const [name, style] of accepted) {
    const {feature, file} = parseFeature(`features/${name}.feature`, 'Feature: A\n');
    assert.deepEqual(await rule.run(feature, file, {style}, newRunContext()), [], `${name} in ${style}`);
  }
});

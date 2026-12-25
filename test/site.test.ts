/**
 * Guards the parts of the generated site that nothing else looks at.
 *
 * A broken link or a missing preview tag does not fail a build and does not
 * show up in a screenshot: it shows up weeks later as a bare link in somebody
 * else's feed, or as a page a search engine quietly dropped. So it is checked
 * here instead.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {build} from '../site/build.ts';
import {RULE_DOCS} from '../site/content.ts';
import {RECOMMENDED} from '../src/presets.ts';
import {SITE_URL, SOCIAL_CARD} from '../site/site.ts';
import {canonicalise} from '../scripts/canonicalise-docs.ts';

/** Builds the site once into a temporary directory and reads it all back. */
function site(): {directory: string; pages: Map<string, string>; written: string[]} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-site-'));
  const written = build(directory);
  const pages = new Map(
    written
      .filter((file) => file.endsWith('.html'))
      .map((file) => [file, fs.readFileSync(path.join(directory, file), 'utf8')]),
  );
  return {directory, pages, written};
}

const {directory, pages, written} = site();

/** The value of a meta tag, whichever attribute names it. */
function meta(html: string, name: string): string | undefined {
  const pattern = new RegExp(
    `<meta (?:name|property)="${name}" content="([^"]*)"`,
    'i',
  );
  return pattern.exec(html)?.[1];
}

test('every page says enough for a link preview to be worth showing', () => {
  for (const [file, html] of pages) {
    for (const tag of ['og:title', 'og:description', 'og:type', 'og:site_name']) {
      assert.ok((meta(html, tag) ?? '').length > 0, `${file} has no ${tag}`);
    }
    assert.equal(meta(html, 'twitter:card'), 'summary_large_image', `${file} preview is small`);

    // A preview is fetched by a machine that never loaded the page, so every
    // address it is handed has to stand on its own.
    for (const tag of ['og:url', 'og:image', 'twitter:image']) {
      const value = meta(html, tag) ?? '';
      assert.ok(value.startsWith(`${SITE_URL}/`), `${file} has a relative ${tag}: ${value}`);
    }
  }
});

test('the preview image is a PNG of the size the tags promise', () => {
  const bytes = fs.readFileSync(path.join(directory, SOCIAL_CARD.file));
  assert.deepEqual([...bytes.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10], 'not a PNG');
  assert.equal(bytes.readUInt32BE(16), SOCIAL_CARD.width);
  assert.equal(bytes.readUInt32BE(20), SOCIAL_CARD.height);
});

test('every page names the address it should be indexed under', () => {
  for (const [file, html] of pages) {
    const canonical = /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1];
    const expected =
      file === '404.html' ? `${SITE_URL}/404.html` : `${SITE_URL}/${file.replace(/index\.html$/, '')}`;
    assert.equal(canonical, expected, `${file} points somewhere else`);
  }
});

test('the page that is not a page is kept out of search results', () => {
  assert.match(pages.get('404.html') ?? '', /<meta name="robots" content="noindex/);
  for (const [file, html] of pages) {
    if (file === '404.html') continue;
    assert.match(html, /<meta name="robots" content="index/, `${file} is not indexable`);
  }
});

test('the 404 page works from any address it might be served at', () => {
  // GitHub Pages serves it for a missing path at any depth, so a relative
  // link on it would point at a directory the reader was never in.
  const html = pages.get('404.html') ?? '';
  const body = html.slice(html.indexOf('<body>'));
  for (const match of body.matchAll(/(?:href|src)="([^"]+)"/g)) {
    const target = match[1] ?? '';
    assert.ok(
      /^(https?:|#)/.test(target),
      `the 404 page links to ${target}, which depends on where it is served from`,
    );
  }
});

test('every link inside the site goes somewhere', () => {
  for (const [file, html] of pages) {
    const from = path.dirname(file);
    for (const match of html.matchAll(/(?:href|src)="([^"#][^"]*)"/g)) {
      const target = match[1] ?? '';
      if (/^(https?:|mailto:|data:)/.test(target)) continue;
      const relativePath = target.split('#')[0] ?? '';
      assert.ok(
        fs.existsSync(path.join(directory, from, relativePath)),
        `${file} links to ${target}, which was never written`,
      );
    }
  }
});

test('every link to a section on the same page lands on one', () => {
  for (const [file, html] of pages) {
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) {
      assert.ok(html.includes(`id="${id}"`), `${file} links to #${id}, which is not there`);
    }
  }
});

test('no two sections on a page share an id', () => {
  for (const [file, html] of pages) {
    const ids = [...html.matchAll(/ id="([^"]+)"/g)].map(([, id]) => id);
    assert.equal(new Set(ids).size, ids.length, `${file} uses an id twice`);
  }
});

test('the sitemap lists every page a reader can land on, and nothing else', () => {
  const sitemap = fs.readFileSync(path.join(directory, 'sitemap.xml'), 'utf8');
  const listed = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map(([, url]) => url).sort();

  // Taken from the pages that were actually written rather than from a second
  // hand-written list: two literals kept in step by hand only guard each
  // other, and would agree with each other about a page neither knew about.
  const expected = [...pages.keys()]
    .filter((file) => file !== '404.html')
    .map((file) => `${SITE_URL}/${file.replace(/index\.html$/u, '')}`)
    .sort();

  assert.deepEqual(listed, expected);
  assert.ok(!sitemap.includes('404'), 'a page that is not there should not be advertised');
});

test('robots.txt points at the sitemap', () => {
  const robots = fs.readFileSync(path.join(directory, 'robots.txt'), 'utf8');
  assert.match(robots, new RegExp(`Sitemap: ${SITE_URL}/sitemap.xml`));
});

test('every rule page describes itself to a search engine', () => {
  for (const rule of RULE_DOCS) {
    const html = pages.get(`rules/${rule.name}.html`) ?? '';
    const json = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1];
    assert.ok(json !== undefined, `${rule.name} has no structured data`);

    const blocks = JSON.parse(json.replaceAll('\\u003c', '<')) as {'@type': string}[];
    const types = blocks.map((block) => block['@type']);
    assert.deepEqual(types, ['TechArticle', 'BreadcrumbList'], `${rule.name} describes itself oddly`);
  }
});

test('structured data cannot break out of the script tag it sits in', () => {
  for (const [file, html] of pages) {
    const json = /<script type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '';
    assert.ok(!json.includes('<'), `${file} has an unescaped < in its structured data`);
  }
});

test('the assets the pages ask for are copied in', () => {
  for (const asset of ['style.css', 'icon.svg', 'apple-touch-icon.png', SOCIAL_CARD.file]) {
    assert.ok(written.includes(asset), `${asset} was not written`);
  }
});

/**
 * The link test above proves that a link which exists resolves. It says
 * nothing about a link that was dropped, and a page nothing points at is a
 * page nobody reads.
 */
test('every page offers the way to the stats page', () => {
  for (const [file, html] of pages) {
    const root = file === '404.html' ? SITE_URL : path.dirname(file) === '.' ? '.' : '..';
    assert.ok(
      html.includes(`href="${root}/stats.html"`),
      `${file} does not link to the stats page`,
    );
  }
});

test('every page says it is a fork, and links to where it comes from', () => {
  for (const [file, html] of pages) {
    const root = file === '404.html' ? SITE_URL : path.dirname(file) === '.' ? '.' : '..';
    assert.ok(html.includes('href="https://github.com/gherkin-lint/gherkin-lint"'), `${file} does not name the upstream`);
    assert.ok(
      html.includes(`href="${root}/migrating.html#where-gurkencheck-comes-from"`),
      `${file} does not link to where it comes from`,
    );
  }
});

test('the migration page credits the original without republishing anybody', () => {
  const html = pages.get('migrating.html') ?? '';
  assert.match(html, /<h1>Migrating from gherkin-lint<\/h1>/);
  assert.match(html, /<h2 id="where-gurkencheck-comes-from">/);
  // The original author is named once, as LICENSE names them.
  const licence = fs.readFileSync(path.join(import.meta.dirname, '..', 'LICENSE'), 'utf8');
  const author = /Copyright \(c\) \d{4}, (.+)/.exec(licence)?.[1] ?? '';
  assert.ok(author !== '' && html.includes(author), 'the original author is not named');
  // Everybody else is linked to, not listed.
  assert.ok(html.includes('https://github.com/gherkin-lint/gherkin-lint/graphs/contributors'));
  for (const [file, page] of pages) {
    assert.doesNotMatch(page, /[\w.+-]+@[\w-]+\.[\w.]+/, `${file} carries an email address`);
  }
});

test('the recommended badge is on exactly the recommended rules', () => {
  for (const rule of RULE_DOCS) {
    const html = pages.get(`rules/${rule.name}.html`) ?? '';
    const marked = html.includes('<span class="badge">Recommended</span>');
    assert.equal(marked, Object.hasOwn(RECOMMENDED, rule.name), `${rule.name} is marked wrongly`);
  }
  for (const name of Object.keys(RECOMMENDED)) {
    assert.ok(RULE_DOCS.some((rule) => rule.name === name), `${name} is recommended but undocumented`);
  }
});

test('every page links to the source on GitHub', () => {
  for (const [file, html] of pages) {
    assert.ok(html.includes('https://github.com/sebs/gurkencheck"'), `${file} does not link to GitHub`);
  }
});

test('a rule comes before the list of every other rule', () => {
  // The list is put beside the page by the stylesheet. Written first, it
  // stood between a phone and the rule its reader had searched for.
  for (const rule of RULE_DOCS) {
    const html = pages.get(`rules/${rule.name}.html`) ?? '';
    const page = html.indexOf('<main');
    const list = html.indexOf('<nav class="rules');
    assert.ok(page !== -1 && list !== -1, `${rule.name} is missing a part`);
    assert.ok(page < list, `${rule.name} puts the list of rules before the rule`);
  }
});

test('the header says which part of the site a page is in', () => {
  const marked = (file: string): string[] => {
    const html = pages.get(file) ?? '';
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    return [...header.matchAll(/<a href="[^"]*\/([^"/]+)" aria-current="(\w+)">/g)].map(
      ([, target, state]) => `${target} ${state}`,
    );
  };

  assert.deepEqual(marked('index.html'), []);
  assert.deepEqual(marked('404.html'), []);
  assert.deepEqual(marked('stats.html'), ['stats.html page']);
  assert.deepEqual(marked('migrating.html'), ['migrating.html page']);
  assert.deepEqual(marked('rules/index.html'), ['index.html page']);
  // A rule is under Rules rather than being that page.
  assert.deepEqual(marked('rules/indentation.html'), ['index.html true']);
});

test('a failing example marks the line its finding is on', () => {
  for (const rule of RULE_DOCS) {
    const html = pages.get(`rules/${rule.name}.html`) ?? '';
    const flagged = html.match(/class="line flagged"/g)?.length ?? 0;
    const lines = rule.bad.split('\n').length;

    if (rule.at === undefined || rule.at.line === 0) {
      // A sketch, or a finding about the whole file: no one line to mark.
      assert.equal(flagged, 0, `${rule.name} marks a line with no finding on it`);
    } else {
      assert.ok(rule.at.line <= lines, `${rule.name} is reported on a line its example does not have`);
      assert.equal(flagged, 1, `${rule.name} does not mark the line its finding is on`);
    }

    // The finding is set out as the linter prints one, the rule last.
    assert.ok(
      html.includes(`<span class="rule">${rule.name}</span></code></p>`),
      `${rule.name} does not show what is reported`,
    );
  }
});

test('every code block can be scrolled from the keyboard', () => {
  for (const [file, html] of pages) {
    for (const [tag] of html.matchAll(/<pre[^>]*>/g)) {
      assert.ok(tag.includes('tabindex="0"'), `${file} has a code block a keyboard cannot scroll`);
    }
  }
});

test('a table says what its parts are', () => {
  // A phone restacks the rows as blocks, and a browser stops treating as a
  // table one that is no longer laid out as one - unless it is told.
  for (const [file, html] of pages) {
    for (const [tag] of html.matchAll(/<(?:table|thead|tbody|tr|th|td)(?=[\s>])[^>]*>/g)) {
      assert.ok(tag.includes('role="'), `${file} has a ${tag} that does not say what it is`);
    }
  }
});

test('every rule leads to the rules either side of it', () => {
  const linked = (rule: string): {prev?: string; next?: string} => {
    const html = pages.get(`rules/${rule}.html`) ?? '';
    return Object.fromEntries(
      [...html.matchAll(/<a rel="(prev|next)" href="\.\.\/rules\/([^"]+)\.html">/g)].map(([, rel, name]) => [rel, name]),
    );
  };

  // Followed from the first rule, the links reach every rule exactly once.
  const first = RULE_DOCS.map((rule) => rule.name).filter((name) => linked(name).prev === undefined);
  assert.equal(first.length, 1, 'more than one rule has nothing before it');

  const visited: string[] = [];
  for (let name = first[0]; name !== undefined && !visited.includes(name); name = linked(name).next) {
    visited.push(name);
  }
  assert.deepEqual([...visited].sort(), RULE_DOCS.map((rule) => rule.name).sort());

  // And each link is answered by the one coming back.
  for (const name of visited) {
    const next = linked(name).next;
    if (next !== undefined) assert.equal(linked(next).prev, name, `${next} does not lead back to ${name}`);
  }
});

test('a long page offers the list of its sections, and the way back to it', () => {
  for (const file of ['index.html', 'stats.html', 'migrating.html']) {
    const html = pages.get(file) ?? '';
    const list = /<nav class="toc"[\s\S]*?<\/nav>/.exec(html)?.[0] ?? '';
    const sections = [...html.matchAll(/<h2 id="([^"]+)">/g)].map(([, id]) => id);

    assert.ok(sections.length > 3, `${file} is not a long page`);
    for (const id of sections) {
      if (id === 'on-this-page') continue;
      assert.ok(list.includes(`href="#${id}"`), `${file} leaves ${id} out of its list of sections`);
    }
    assert.ok(html.includes('<a class="to-contents" href="#on-this-page">'), `${file} has no way back to the list`);
  }
});

/**
 * The site is published once per release, so the same rule exists at a dozen
 * addresses. What keeps that from reading as a dozen competing pages is that
 * every copy names the one at the root, and only that one, as the page to
 * index. It is worth checking, because getting it wrong is invisible.
 */
const PUBLISHED = ['9.9.9', '0.0.4'];

/** Builds one archived version into a temporary directory and reads it back. */
function archived(): {directory: string; pages: Map<string, string>; written: string[]} {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-archived-'));
  const written = build(directory, {version: '0.0.4', latest: false, published: PUBLISHED});
  const html = new Map(
    written
      .filter((file) => file.endsWith('.html'))
      .map((file) => [file, fs.readFileSync(path.join(directory, file), 'utf8')]),
  );
  return {directory, pages: html, written};
}

const old = archived();

test('an archived version points at the copy at the root, not at itself', () => {
  const canonicalOf = (html: string): string =>
    /<link rel="canonical" href="([^"]+)"/.exec(html)?.[1] ?? '';

  for (const [file, html] of old.pages) {
    const claimed = canonicalOf(html);
    assert.ok(
      !claimed.includes('/0.0.4/'),
      `${file} in 0.0.4 claims to be its own canonical page: ${claimed}`,
    );

    const atTheRoot = pages.get(file);
    assert.ok(atTheRoot !== undefined, `${file} exists in 0.0.4 but not at the root`);
    assert.equal(claimed, canonicalOf(atTheRoot), `${file} in 0.0.4 points somewhere else`);
  }
});

test('an archived version says so, and the latest one does not', () => {
  for (const [file, html] of old.pages) {
    assert.match(html, /<p class="archived">/, `${file} in 0.0.4 does not say it is archived`);
  }
  for (const [file, html] of pages) {
    assert.ok(!html.includes('class="archived"'), `${file} at the root claims to be archived`);
  }
});

test('the version picker keeps the reader on the same page', () => {
  const html = old.pages.get('rules/indentation.html') ?? '';
  const picker = /<details class="versions">[\s\S]*?<\/details>/.exec(html)?.[0] ?? '';
  const links = [...picker.matchAll(/href="([^"]+)"/g)].map(([, url]) => url);

  assert.deepEqual(links, [
    `${SITE_URL}/rules/indentation.html`,
    `${SITE_URL}/9.9.9/rules/indentation.html`,
    `${SITE_URL}/0.0.4/rules/indentation.html`,
  ]);
  // The version being read is the one marked, wherever it sits in the list.
  assert.match(picker, /href="[^"]*\/0\.0\.4\/rules\/indentation\.html" aria-current="true"/);
});

test('the version picker sits with the rules and nowhere else', () => {
  // A rule is what differs between releases; the home page and the 404 read
  // the same whichever release you are on.
  for (const [file, html] of old.pages) {
    const offered = html.includes('class="versions"');
    assert.equal(
      offered,
      file.startsWith('rules/'),
      offered ? `${file} offers a version picker and should not` : `${file} has no version picker`,
    );
  }
});

test('only the copy at the root lists the published versions', () => {
  assert.ok(!old.written.includes('versions.json'), 'an archived version listed the others');

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-latest-'));
  build(directory, {version: '9.9.9', latest: true, published: PUBLISHED});
  const listed = JSON.parse(fs.readFileSync(path.join(directory, 'versions.json'), 'utf8')) as {
    latest: {version: string; url: string};
    versions: {version: string; url: string}[];
  };

  assert.deepEqual(listed.latest, {version: '9.9.9', url: `${SITE_URL}/`});
  assert.deepEqual(listed.versions, [
    {version: '9.9.9', url: `${SITE_URL}/9.9.9/`},
    {version: '0.0.4', url: `${SITE_URL}/0.0.4/`},
  ]);
});

test('a build that knows of no releases leaves the picker out', () => {
  for (const [file, html] of pages) {
    assert.ok(!html.includes('class="versions"'), `${file} offers a picker with nothing in it`);
  }
});

test('filling in a version notice leaves a page that already has one alone', () => {
  // The pass exists for releases tagged before the generator wrote these, and
  // has to become a no-op rather than a duplicate as those fall out of view.
  assert.deepEqual(canonicalise(old.directory, '0.0.4'), []);
});

test('a release built while the site lived elsewhere is pointed at where it lives now', () => {
  // Every release is rebuilt from its own tag, and the tags from before the
  // move still name the old address in their package.json.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'gurkencheck-moved-'));
  const former = 'https://sebs.github.io/gurkencheck';
  fs.mkdirSync(path.join(directory, 'rules'));
  fs.writeFileSync(
    path.join(directory, 'rules', 'indentation.html'),
    `<html><head>\n<link rel="canonical" href="${former}/rules/indentation.html">\n` +
      `<meta property="og:url" content="${former}/rules/indentation.html">\n</head><body>\n</body></html>`,
  );
  fs.writeFileSync(path.join(directory, 'sitemap.xml'), `<urlset><url><loc>${former}/</loc></url></urlset>`);

  canonicalise(directory, '0.0.4');

  const html = fs.readFileSync(path.join(directory, 'rules', 'indentation.html'), 'utf8');
  assert.match(html, new RegExp(`<link rel="canonical" href="${SITE_URL}/rules/indentation.html">`));
  assert.ok(!html.includes(former), 'a page still names the old address');
  assert.ok(!fs.readFileSync(path.join(directory, 'sitemap.xml'), 'utf8').includes(former));
});

test('the latest docs name nothing but the address the site lives at', () => {
  for (const [file, html] of pages) {
    assert.ok(!html.includes('sebs.github.io'), `${file} still names the old address`);
  }
});

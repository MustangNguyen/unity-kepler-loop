import { readFileSync } from 'node:fs';

export type TestResult = 'Passed' | 'Failed' | 'Skipped' | 'Inconclusive';
export type TestResults = Record<string, TestResult>;

const attribute = String.raw`\s+[\w:.-]+\s*=\s*(?:"[^"]*"|'[^']*')`;
const severity: TestResult[] = ['Passed', 'Skipped', 'Inconclusive', 'Failed'];
const named: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };

function decode(value: string) {
  return value.replace(/&(?:#x([\da-f]+)|#(\d+)|(\w+));/gi, (whole, hex, decimal, entity) => {
    if (entity) return named[entity] ?? whole;
    const code = hex ? parseInt(hex, 16) : Number(decimal);
    return code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });
}

/** Read test names and results from an NUnit 3 report. Test output is ignored, even when it looks like XML. */
export function parseNunit(xml: string): TestResults {
  const markup = xml.replace(/<!\[CDATA\[[\s\S]*?\]\]>|<!--[\s\S]*?-->/g, '');
  if (!/<test-run[\s>]/.test(markup) || !/<\/test-run>\s*$/.test(markup)) throw new Error('Not a complete NUnit 3 report.');
  const results = new Map<string, TestResult>();
  let cases = 0;
  for (const match of markup.matchAll(new RegExp(`<test-case((?:${attribute})*)\\s*/?>`, 'g'))) {
    const values = new Map([...match[1].matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)].map(item => [item[1], decode(item[2] ?? item[3])]));
    const fullname = values.get('fullname'), result = values.get('result') as TestResult;
    if (!fullname || !severity.includes(result)) throw new Error('The NUnit report has a test case without a name or a known result.');
    const previous = results.get(fullname);
    if (!previous || severity.indexOf(result) > severity.indexOf(previous)) results.set(fullname, result);
    cases++;
  }
  if (cases !== (markup.match(/<test-case[\s/>]/g)?.length ?? 0)) throw new Error('The NUnit report has a malformed test case.');
  return Object.fromEntries(results);
}

export const readNunit = (path: string) => parseNunit(readFileSync(path, 'utf8'));

/** Match an exact test, a parameterized test, or everything under a class or namespace. */
export const matchesTest = (test: string, pattern: string) =>
  test === pattern || (test.startsWith(pattern) && '.(+'.includes(test[pattern.length]));

/** Compare against the tests recorded before the task changed anything. */
export function compareTests(baseline: TestResults | undefined, current: TestResults, removed: string[]) {
  const before = baseline ?? {};
  const names = Object.keys(current);
  const failed = names.filter(test => current[test] === 'Failed');
  const missing = Object.keys(before).filter(test => !(test in current));
  return {
    total: names.length, passed: names.filter(test => current[test] === 'Passed').length,
    known_failures: failed.filter(test => before[test] === 'Failed'),
    new_failures: failed.filter(test => before[test] !== 'Failed'),
    no_longer_passing: names.filter(test => before[test] === 'Passed' && !['Passed', 'Failed'].includes(current[test])),
    disappeared: missing.filter(test => before[test] === 'Passed' && !removed.some(pattern => matchesTest(test, pattern))),
  };
}

import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = file => readFileSync(resolve(process.cwd(), file), 'utf8');

// Storage access levels cover sync and local storage only from Chrome 140,
// and the worker relies on them to keep stored settings away from web pages.
const REQUIRED_MINIMUM = 140;

describe('minimum Chrome version', () => {
  const manifest = JSON.parse(read('manifest.json'));
  const pkg = JSON.parse(read('package.json'));

  it('requires at least the version that limits sync and local storage', () => {
    expect(Number(manifest.minimum_chrome_version)).toBeGreaterThanOrEqual(
      REQUIRED_MINIMUM
    );
  });

  it('states the same minimum in browserslist, README and CONTRIBUTING', () => {
    const minimum = manifest.minimum_chrome_version;
    expect(pkg.browserslist).toContain(`Chrome >= ${minimum}`);
    expect(read('README.md')).toContain(`Chrome ${minimum}+`);
    expect(read('CONTRIBUTING.md')).toContain(`Chrome >=${minimum}`);
    expect(read('docs/SECURITY.md')).toContain(`Chrome ${minimum} or later`);
  });
});

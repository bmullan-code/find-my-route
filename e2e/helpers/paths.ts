import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * CJS/ESM-safe path resolver for files inside `e2e/` using `process.cwd()`.
 */
export function resolveE2eRoot(): string {
  const cwd = process.cwd();
  const nestedE2e = path.resolve(cwd, 'e2e');
  if (fs.existsSync(path.resolve(nestedE2e, 'playwright.config.ts'))) {
    return nestedE2e;
  }
  if (fs.existsSync(path.resolve(cwd, 'playwright.config.ts'))) {
    return cwd;
  }
  return nestedE2e;
}

export function resolveE2ePath(...segments: string[]): string {
  return path.resolve(resolveE2eRoot(), ...segments);
}

export function readE2eFixture(relativeFixturePath: string): string {
  return fs.readFileSync(resolveE2ePath('fixtures', relativeFixturePath), 'utf8');
}

export function readE2eFixtureBuffer(relativeFixturePath: string): Buffer {
  return fs.readFileSync(resolveE2ePath('fixtures', relativeFixturePath));
}

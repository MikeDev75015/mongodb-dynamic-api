import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { run } from './cli';

// Simulates the optional "ts-morph" peer dependency not being installed: the codemod module
// imports it at load time, so loading the codemod fails exactly as it does on a real project
// without ts-morph. (The package IS installed here, as this repo's own devDependency.)
vi.mock('ts-morph', () => {
  throw new Error("Cannot find module 'ts-morph'");
});

describe('migrate-v5 cli — ts-morph not installed', () => {
  let logSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    process.exitCode = undefined;
  });

  afterEach(() => {
    logSpy.mockRestore();
    process.exitCode = undefined;
  });

  it('prints how to install ts-morph and exits non-zero instead of crashing', async () => {
    await expect(run(['migrate-v5', './src'])).resolves.toBeUndefined();

    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy).toHaveBeenCalledWith(
      'mongodb-dynamic-api migrate-v5 requires the optional "ts-morph" package. '
      + 'Install it with: npm install --save-dev ts-morph — then run the command again.',
    );
  });

  it('still prints the usage, without loading the codemod, when the arguments are invalid', async () => {
    await run(['migrate-v5']);

    expect(process.exitCode).toBe(1);
    expect(logSpy).toHaveBeenCalledWith('Usage: npx mongodb-dynamic-api migrate-v5 <path> [--dry-run]');
  });
});

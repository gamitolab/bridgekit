import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';

import { jest } from '@jest/globals';

export type RunBridgekitCommand = (args: string[]) => Promise<number>;

export const cliRoot = process.cwd();

// Each in-process `generate` spawns one loader process per contract file. A test
// that runs generate two or three times exceeds Jest's 5 s default when the
// machine is loaded (the Gradle-backed suites run in parallel), so files that
// use this helper get a 30 s budget per test.
jest.setTimeout(30_000);

/**
 * Import the CLI entry without letting its bottom-level `runBridgekitCommand(argv)`
 * call print help or exit the Jest worker.
 */
export async function loadInProcessCli(): Promise<RunBridgekitCommand> {
  const originalArgv = process.argv;
  const stdoutSpy = jest.spyOn(process.stdout, 'write').mockImplementation(() => true);
  const exitSpy = jest
    .spyOn(process, 'exit')
    .mockImplementation((() => undefined) as unknown as typeof process.exit);
  process.argv = ['node', 'bridgekit'];
  const { runBridgekitCommand } = require('../../index') as {
    runBridgekitCommand: RunBridgekitCommand;
  };
  await Promise.resolve();
  process.argv = originalArgv;
  stdoutSpy.mockRestore();
  exitSpy.mockRestore();
  return runBridgekitCommand;
}

export function makeTempDir(prefix: string): string {
  mkdirSync(path.join(cliRoot, 'build'), { recursive: true });
  return mkdtempSync(path.join(cliRoot, `build/${prefix}-`));
}

export function removeTempDir(dir: string): void {
  rmSync(dir, { recursive: true, force: true });
}

export function writeFile(filePath: string, content: string): void {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, 'utf8');
}

/** Capture process.stdout/stderr writes for the duration of `fn`. */
export async function captureOutput<T>(
  fn: () => Promise<T>,
): Promise<{ result: T; stdout: string; stderr: string }> {
  let stdout = '';
  let stderr = '';
  const outSpy = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
    stdout += String(chunk);
    return true;
  });
  const errSpy = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
    stderr += String(chunk);
    return true;
  });
  try {
    const result = await fn();
    return { result, stdout, stderr };
  } finally {
    outSpy.mockRestore();
    errSpy.mockRestore();
  }
}

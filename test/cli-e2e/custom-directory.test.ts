import { afterAll, describe, expect, it } from 'vitest';
import { existsSync, promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { runCLI } from '../helpers/run-cli.js';

/**
 * End-to-end coverage for a project-declared OpenSpec directory
 * (`openspec init --directory <rel>`): the marker file, the relocated
 * config, the environment override, and the diagnostics for bad
 * declarations.
 */
const tempRoots: string[] = [];
afterAll(async () => {
  await Promise.all(tempRoots.map((dir) => fs.rm(dir, { recursive: true, force: true })));
});
const TIMEOUT = 120_000;

async function makeProject(): Promise<string> {
  const base = await fs.mkdtemp(path.join(os.tmpdir(), 'openspec-custom-dir-e2e-'));
  tempRoots.push(base);
  return base;
}

describe('custom OpenSpec directory', () => {
  it('init --directory writes the marker and relocates config', async () => {
    const project = await makeProject();
    const result = await runCLI(['init', '--tools', 'none', '--directory', 'ai/openspec'], {
      cwd: project,
      timeoutMs: TIMEOUT,
    });
    expect(result.exitCode).toBe(0);

    const marker = path.join(project, 'openspec.config.yaml');
    expect(existsSync(marker)).toBe(true);
    const markerText = await fs.readFile(marker, 'utf-8');
    expect(markerText).toContain('directory: ai/openspec');

    expect(existsSync(path.join(project, 'ai', 'openspec', 'config.yaml'))).toBe(true);
    expect(existsSync(path.join(project, 'ai', 'openspec', 'changes'))).toBe(true);
    expect(existsSync(path.join(project, 'openspec'))).toBe(false);
  });

  it('status, list, and new change work against the declared directory', async () => {
    const project = await makeProject();
    const init = await runCLI(['init', '--tools', 'none', '--directory', 'ai/openspec'], {
      cwd: project,
      timeoutMs: TIMEOUT,
    });
    expect(init.exitCode).toBe(0);

    const status = await runCLI(['status', '--json'], { cwd: project });
    expect(status.exitCode).toBe(0);

    const created = await runCLI(['new', 'change', 'demo-change', '--json'], { cwd: project });
    expect(created.exitCode).toBe(0);
    expect(existsSync(path.join(project, 'ai', 'openspec', 'changes', 'demo-change'))).toBe(true);

    const list = await runCLI(['list', '--json'], { cwd: project });
    expect(list.exitCode).toBe(0);
    expect(list.stdout).toContain('demo-change');
  });

  it('OPENSPEC_DIR selects the directory when no marker exists', async () => {
    const project = await makeProject();
    await fs.mkdir(path.join(project, 'custom', 'openspec'), { recursive: true });
    await fs.writeFile(
      path.join(project, 'custom', 'openspec', 'config.yaml'),
      'schema: spec-driven\n'
    );

    const found = await runCLI(['list', '--json'], {
      cwd: project,
      env: { OPENSPEC_DIR: 'custom/openspec' },
    });
    expect(found.exitCode).toBe(0);

    const rejected = await runCLI(['status', '--json'], {
      cwd: project,
      env: { OPENSPEC_DIR: '/absolute/path' },
    });
    expect(rejected.exitCode).not.toBe(0);
    expect(rejected.stdout + rejected.stderr).toMatch(/absolute|invalid/i);
  });

  it('a malformed marker declaration fails with a diagnostic', async () => {
    const project = await makeProject();
    await fs.writeFile(path.join(project, 'openspec.config.yaml'), 'directory: ../escape\n');
    await fs.mkdir(path.join(project, 'openspec'), { recursive: true });

    const result = await runCLI(['status', '--json'], { cwd: project });
    expect(result.exitCode).not.toBe(0);
    expect(result.stdout + result.stderr).toMatch(/invalid|parent|absolute/i);
  });
});
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import {
  OPENSPEC_DIR_ENV_VAR,
  OPENSPEC_DIR_NAME,
  OPENSPEC_ROOT_MARKER_FILE,
  anchoredOpenSpecDirs,
  markerPath,
  normalizeOpenSpecRelDir,
  openSpecConfigCandidates,
  openSpecDirPath,
  resolveOpenSpecRelDir,
  restoreOpenspecDir,
  substituteOpenspecDir,
  writeOpenSpecRootMarker,
} from '../../src/core/project-dir.js';

describe('normalizeOpenSpecRelDir', () => {
  it('keeps a single-segment rename', () => {
    expect(normalizeOpenSpecRelDir('.openspec')).toEqual({ ok: true, value: '.openspec' });
  });

  it('keeps a multi-segment relocation', () => {
    expect(normalizeOpenSpecRelDir('ai/openspec')).toEqual({ ok: true, value: 'ai/openspec' });
  });

  it('normalizes backslash separators', () => {
    expect(normalizeOpenSpecRelDir('ai\\openspec')).toEqual({ ok: true, value: 'ai/openspec' });
  });

  it('collapses empty segments and trailing slashes', () => {
    expect(normalizeOpenSpecRelDir('a//b')).toEqual({ ok: true, value: 'a/b' });
    expect(normalizeOpenSpecRelDir('a/b/')).toEqual({ ok: true, value: 'a/b' });
    expect(normalizeOpenSpecRelDir('a//')).toEqual({ ok: true, value: 'a' });
  });

  it('trims each segment', () => {
    expect(normalizeOpenSpecRelDir(' a / b ')).toEqual({ ok: true, value: 'a/b' });
  });

  it('rejects empty values', () => {
    expect(normalizeOpenSpecRelDir('')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeOpenSpecRelDir('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(normalizeOpenSpecRelDir('//')).toEqual({ ok: false, reason: 'absolute path' });
  });

  it('rejects parent references', () => {
    expect(normalizeOpenSpecRelDir('..')).toEqual({ ok: false, reason: 'parent reference' });
    expect(normalizeOpenSpecRelDir('a/../b')).toEqual({ ok: false, reason: 'parent reference' });
    expect(normalizeOpenSpecRelDir('./a')).toEqual({ ok: false, reason: 'parent reference' });
  });

  it('rejects absolute paths', () => {
    expect(normalizeOpenSpecRelDir('/abs/path')).toEqual({ ok: false, reason: 'absolute path' });
    expect(normalizeOpenSpecRelDir('\\abs\\path')).toEqual({ ok: false, reason: 'absolute path' });
    expect(normalizeOpenSpecRelDir('C:/abs')).toEqual({ ok: false, reason: 'absolute path' });
    expect(normalizeOpenSpecRelDir('a/C:/x')).toEqual({ ok: false, reason: 'absolute path' });
  });

  it('rejects NUL bytes', () => {
    expect(normalizeOpenSpecRelDir('a\0b')).toEqual({ ok: false, reason: 'invalid path' });
  });
});

describe('resolveOpenSpecRelDir', () => {
  let box: string;

  beforeEach(async () => {
    box = await fs.mkdtemp(path.join(os.tmpdir(), 'openspec-projdir-'));
  });

  afterEach(async () => {
    await fs.rm(box, { recursive: true, force: true });
  });

  const writeMarker = async (content: string): Promise<void> => {
    await fs.writeFile(markerPath(box), content, 'utf-8');
  };

  it('defaults to openspec when nothing is declared', () => {
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'openspec',
      source: 'default',
    });
  });

  it('reads the env var over the default', () => {
    expect(resolveOpenSpecRelDir(box, { [OPENSPEC_DIR_ENV_VAR]: 'ai/openspec' })).toEqual({
      relDir: 'ai/openspec',
      source: 'env',
    });
  });

  it('lets the env var win over a marker', async () => {
    await writeMarker('directory: marker/dir\n');
    expect(
      resolveOpenSpecRelDir(box, { [OPENSPEC_DIR_ENV_VAR]: 'env/dir' })
    ).toEqual({ relDir: 'env/dir', source: 'env' });
  });

  it('keeps an invalid env var as a problem instead of falling back', async () => {
    await writeMarker('directory: marker/dir\n');
    const resolution = resolveOpenSpecRelDir(box, { [OPENSPEC_DIR_ENV_VAR]: '../escape' });
    expect(resolution.relDir).toBe(OPENSPEC_DIR_NAME);
    expect(resolution.source).toBe('env');
    expect(resolution.problem).toEqual({
      kind: 'invalid_value',
      message: 'parent reference',
    });
  });

  it('treats an empty or whitespace-only env var as unset', async () => {
    await writeMarker('directory: marker/dir\n');
    expect(resolveOpenSpecRelDir(box, { [OPENSPEC_DIR_ENV_VAR]: '  ' })).toEqual({
      relDir: 'marker/dir',
      source: 'marker',
    });
  });

  it('reads a valid marker', async () => {
    await writeMarker('directory: ai/openspec\n');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'ai/openspec',
      source: 'marker',
    });
  });

  it('normalizes the marker value', async () => {
    await writeMarker('directory: ai\\openspec\n');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'ai/openspec',
      source: 'marker',
    });
  });

  it('reports an unparseable marker', async () => {
    await writeMarker('directory: [unclosed\n');
    const resolution = resolveOpenSpecRelDir(box, {});
    expect(resolution.relDir).toBe(OPENSPEC_DIR_NAME);
    expect(resolution.source).toBe('marker');
    expect(resolution.problem).toEqual({
      kind: 'unparseable',
      message: 'the file could not be read as YAML',
    });
  });

  it('treats a non-mapping marker as no declaration', async () => {
    await writeMarker('- a\n- b\n');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'openspec',
      source: 'marker',
    });
  });

  it('treats an empty marker as no declaration', async () => {
    await writeMarker('# just a comment\n');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'openspec',
      source: 'marker',
    });
  });

  it('reports a non-string directory', async () => {
    await writeMarker('directory: 42\n');
    const resolution = resolveOpenSpecRelDir(box, {});
    expect(resolution.problem).toEqual({
      kind: 'non_string',
      message: 'directory must be a single project-relative path string',
    });
    expect(resolution.source).toBe('marker');
  });

  it('reports an invalid marker value', async () => {
    await writeMarker('directory: /absolute\n');
    const resolution = resolveOpenSpecRelDir(box, {});
    expect(resolution.relDir).toBe(OPENSPEC_DIR_NAME);
    expect(resolution.problem).toEqual({
      kind: 'invalid_value',
      message: 'absolute path',
    });
  });

  it('treats a marker without a directory key as no declaration', async () => {
    await writeMarker('other: value\n');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'openspec',
      source: 'marker',
    });
  });

  it('never throws for a missing root', () => {
    expect(resolveOpenSpecRelDir(path.join(box, 'does', 'not', 'exist'), {})).toEqual({
      relDir: 'openspec',
      source: 'default',
    });
  });
});

describe('marker writing', () => {
  let box: string;

  beforeEach(async () => {
    box = await fs.mkdtemp(path.join(os.tmpdir(), 'openspec-marker-'));
  });

  afterEach(async () => {
    await fs.rm(box, { recursive: true, force: true });
  });

  it('round-trips through the marker file', async () => {
    writeOpenSpecRootMarker(box, 'ai/openspec');
    const written = await fs.readFile(markerPath(box), 'utf-8');
    expect(written).toBe(
      '# OpenSpec root declaration — generated by `openspec init --directory ai/openspec`.\n' +
        "# All OpenSpec commands read this file to locate the project's OpenSpec directory.\n" +
        'directory: ai/openspec\n'
    );
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'ai/openspec',
      source: 'marker',
    });
  });

  it('overwrites an existing marker', () => {
    writeOpenSpecRootMarker(box, 'a/openspec');
    writeOpenSpecRootMarker(box, 'b/openspec');
    expect(resolveOpenSpecRelDir(box, {})).toEqual({
      relDir: 'b/openspec',
      source: 'marker',
    });
  });

  it('uses the fixed marker file name', () => {
    expect(path.basename(markerPath(box))).toBe(OPENSPEC_ROOT_MARKER_FILE);
  });
});

describe('path helpers', () => {
  it('joins the relDir segments onto a root', () => {
    expect(openSpecDirPath('/root', 'ai/openspec')).toBe(path.join('/root', 'ai', 'openspec'));
    expect(openSpecDirPath('/root', 'openspec')).toBe(path.join('/root', 'openspec'));
  });

  it('probes .yaml before .yml', () => {
    expect(openSpecConfigCandidates('/root', 'ai/openspec')).toEqual([
      path.join('/root', 'ai', 'openspec', 'config.yaml'),
      path.join('/root', 'ai', 'openspec', 'config.yml'),
    ]);
  });

  it('anchors specs and the archive directory', () => {
    expect(anchoredOpenSpecDirs('ai/openspec')).toEqual([
      'ai/openspec/specs',
      'ai/openspec/changes/archive',
    ]);
  });
});

describe('substituteOpenspecDir / restoreOpenspecDir', () => {
  const sample = [
    'Read openspec/specs/x/spec.md',
    'and openspec/changes/y/spec.md plus openspec/changes/archive/z.',
  ].join('\n');

  it('is the identity for the default relDir', () => {
    expect(substituteOpenspecDir(sample, 'openspec')).toBe(sample);
    expect(restoreOpenspecDir(sample, 'openspec')).toBe(sample);
  });

  it('rewrites openspec/ references to the declared dir', () => {
    const substituted = substituteOpenspecDir(sample, 'ai/docs');
    expect(substituted).toBe(
      [
        'Read ai/docs/specs/x/spec.md',
        'and ai/docs/changes/y/spec.md plus ai/docs/changes/archive/z.',
      ].join('\n')
    );
    expect(substituted).not.toContain('openspec/');
  });

  it('rewrites even when the declared dir itself contains openspec/', () => {
    // `ai/openspec/specs` legitimately contains the substring `openspec/specs`;
    // only the leading path prefix matters, and restore must still invert.
    const substituted = substituteOpenspecDir(sample, 'ai/openspec');
    expect(substituted).toContain('Read ai/openspec/specs/x/spec.md');
    expect(restoreOpenspecDir(substituted, 'ai/openspec')).toBe(sample);
  });

  it('restores exactly what it substituted', () => {
    const substituted = substituteOpenspecDir(sample, 'ai/openspec');
    expect(restoreOpenspecDir(substituted, 'ai/openspec')).toBe(sample);
  });

  it('handles a single-segment rename', () => {
    const substituted = substituteOpenspecDir(sample, '.openspec');
    expect(substituted).toContain('.openspec/specs/x/spec.md');
    expect(restoreOpenspecDir(substituted, '.openspec')).toBe(sample);
  });
});
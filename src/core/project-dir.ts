/**
 * Resolution home for a project's OpenSpec directory.
 *
 * The default project-local directory is `openspec/` (issue #697 and
 * discussion #1555 allow relocating or renaming it). The declared value is
 * a project-relative path, resolved here in one precedence order:
 *
 * 1. `OPENSPEC_DIR` environment variable (process-global override; wins
 *    even when invalid, so a typo surfaces instead of silently falling back).
 * 2. Root-level marker `openspec.config.yaml` with a `directory:` field
 *    (found by an ancestor walk by callers; this module reads it at the
 *    given project root).
 * 3. The default `openspec`.
 *
 * The marker exists because `openspec/config.yaml` lives INSIDE the
 * directory it would describe and cannot locate its own directory; both
 * sources live outside the directory they describe.
 *
 * Store roots keep their fixed inner `openspec/` layout (stores already
 * register arbitrary locations via `openspec store register`), so this
 * module is only ever consulted for project-local roots.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { createRequire } from 'node:module';

const requireCjs = createRequire(import.meta.url);

/**
 * Parse the marker file's YAML. `yaml` is required lazily: the CLI startup
 * budget pins what the module graph loads before a command runs, and paths
 * like shell completion never resolve a directory.
 */
function parseMarkerYaml(content: string): unknown {
  const { parse } = requireCjs('yaml') as { parse: (text: string) => unknown };
  return parse(content);
}

/** The default project-relative OpenSpec directory. */
export const OPENSPEC_DIR_NAME = 'openspec';

/** Environment variable that overrides the project's OpenSpec directory. */
export const OPENSPEC_DIR_ENV_VAR = 'OPENSPEC_DIR';

/** Root-level marker file declaring the directory via its `directory:` field. */
export const OPENSPEC_ROOT_MARKER_FILE = 'openspec.config.yaml';

export type NormalizedRelDir =
  | { ok: true; value: string }
  | { ok: false; reason: string };

/**
 * Normalize a user-declared project-relative OpenSpec directory.
 *
 * Accepts both `/` and `\` separators (normalized to `/`), collapses empty
 * segments, and trims each segment. Rejects absolute paths, drive roots,
 * `.`/`..` segments, NUL bytes, and empty values. The result is safe to
 * join onto a project root and to embed in generated text.
 */
export function normalizeOpenSpecRelDir(raw: string): NormalizedRelDir {
  if (raw.includes('\0')) {
    return { ok: false, reason: 'invalid path' };
  }
  if (raw.startsWith('/') || raw.startsWith('\\')) {
    return { ok: false, reason: 'absolute path' };
  }

  const segments = raw
    .split(/[/\\]/)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  if (segments.length === 0) {
    return { ok: false, reason: 'empty' };
  }

  for (const segment of segments) {
    if (segment === '.' || segment === '..') {
      return { ok: false, reason: 'parent reference' };
    }
    if (/^[A-Za-z]:/.test(segment)) {
      return { ok: false, reason: 'absolute path' };
    }
  }

  return { ok: true, value: segments.join('/') };
}

export interface OpenSpecDirProblem {
  kind: 'unparseable' | 'non_string' | 'invalid_value';
  message: string;
}

export interface OpenSpecDirResolution {
  /** Normalized project-relative directory; `openspec` on any problem. */
  relDir: string;
  /** Which source supplied the value (env wins over marker, marker over default). */
  source: 'env' | 'marker' | 'default';
  /**
   * Set when a configured value was found but rejected. Never thrown from
   * here: root resolution surfaces it as an error, init exits, and
   * best-effort read sites ignore it.
   */
  problem?: OpenSpecDirProblem;
}

function isFileSync(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isFile();
  } catch {
    return false;
  }
}

/**
 * Resolve the project's OpenSpec directory for `projectRoot`.
 *
 * The env var wins even when invalid (an invalid override must not silently
 * become the marker or the default). A marker whose parsed content is not a
 * mapping, or that lacks the `directory:` key, behaves like "no declaration"
 * without a problem: the default applies, provenance stays `marker`.
 */
export function resolveOpenSpecRelDir(
  projectRoot: string,
  env: NodeJS.ProcessEnv = process.env
): OpenSpecDirResolution {
  const envValue = env[OPENSPEC_DIR_ENV_VAR];
  if (envValue !== undefined && envValue.trim().length > 0) {
    const normalized = normalizeOpenSpecRelDir(envValue);
    if (normalized.ok) {
      return { relDir: normalized.value, source: 'env' };
    }
    // The env var wins even when invalid: no silent fallback.
    return {
      relDir: OPENSPEC_DIR_NAME,
      source: 'env',
      problem: { kind: 'invalid_value', message: normalized.reason },
    };
  }

  const marker = markerPath(projectRoot);
  if (!isFileSync(marker)) {
    return { relDir: OPENSPEC_DIR_NAME, source: 'default' };
  }

  let content: string;
  try {
    content = fs.readFileSync(marker, 'utf-8');
  } catch {
    return {
      relDir: OPENSPEC_DIR_NAME,
      source: 'marker',
      problem: { kind: 'unparseable', message: 'the file could not be read as YAML' },
    };
  }

  let parsed: unknown;
  try {
    parsed = parseMarkerYaml(content);
  } catch {
    return {
      relDir: OPENSPEC_DIR_NAME,
      source: 'marker',
      problem: { kind: 'unparseable', message: 'the file could not be read as YAML' },
    };
  }

  // Empty, comments-only, scalar, or list content carries no declaration.
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { relDir: OPENSPEC_DIR_NAME, source: 'marker' };
  }

  const record = parsed as Record<string, unknown>;
  if (!('directory' in record)) {
    return { relDir: OPENSPEC_DIR_NAME, source: 'marker' };
  }

  const directory = record.directory;
  if (typeof directory !== 'string') {
    return {
      relDir: OPENSPEC_DIR_NAME,
      source: 'marker',
      problem: {
        kind: 'non_string',
        message: 'directory must be a single project-relative path string',
      },
    };
  }

  const normalized = normalizeOpenSpecRelDir(directory);
  if (!normalized.ok) {
    return {
      relDir: OPENSPEC_DIR_NAME,
      source: 'marker',
      problem: { kind: 'invalid_value', message: normalized.reason },
    };
  }

  return { relDir: normalized.value, source: 'marker' };
}

/** Join a project root with a declared (normalized) relDir. */
export function openSpecDirPath(rootPath: string, relDir: string): string {
  return path.join(rootPath, ...relDir.split('/'));
}

/** The `.yaml`/`.yml` config candidates inside the declared directory, in probe order. */
export function openSpecConfigCandidates(rootPath: string, relDir: string): string[] {
  const dir = openSpecDirPath(rootPath, relDir);
  return [path.join(dir, 'config.yaml'), path.join(dir, 'config.yml')];
}

/**
 * Directory anchors (relative to the project root) that receive a `.gitkeep`
 * so empty directories survive a clone. Mirrors ANCHORED_OPENSPEC_DIRS for
 * an arbitrary relDir.
 */
export function anchoredOpenSpecDirs(relDir: string): string[] {
  return [`${relDir}/specs`, `${relDir}/changes/archive`];
}

/** The root-level marker file path for a project root. */
export function markerPath(projectRoot: string): string {
  return path.join(projectRoot, OPENSPEC_ROOT_MARKER_FILE);
}

/**
 * Write (overwrite) the root-level marker declaring `relDir`. Consumed by
 * `openspec init --directory`; also hand-writable.
 */
export function writeOpenSpecRootMarker(projectRoot: string, relDir: string): void {
  const content =
    `# OpenSpec root declaration — generated by \`openspec init --directory ${relDir}\`.\n` +
    `# All OpenSpec commands read this file to locate the project's OpenSpec directory.\n` +
    `directory: ${relDir}\n`;
  fs.writeFileSync(markerPath(projectRoot), content, 'utf-8');
}

/**
 * Rewrite generated-content path references from the default `openspec/`
 * prefix to a declared relDir. Identity for the default, so default output
 * stays byte-identical. Single-pass whole-string replacement: generated
 * templates never contain a user-chosen relDir, so collisions are impossible.
 */
export function substituteOpenspecDir(text: string, relDir: string): string {
  if (relDir === OPENSPEC_DIR_NAME) {
    return text;
  }
  return text.split('openspec/').join(`${relDir}/`);
}

/** The exact inverse of {@link substituteOpenspecDir} (fingerprint/tamper checks). */
export function restoreOpenspecDir(text: string, relDir: string): string {
  if (relDir === OPENSPEC_DIR_NAME) {
    return text;
  }
  return text.split(`${relDir}/`).join('openspec/');
}
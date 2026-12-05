/**
 * Shared OpenSpec root resolution for normal commands.
 *
 * Normal commands (`new change`, `status`, `instructions`, `list`, `show`,
 * `validate`, `archive`) resolve one OpenSpec root through this module:
 *
 * - `--store <id>` selects a registered store's root.
 * - Without `--store`, the nearest ancestor containing `openspec/` wins.
 *   Leftover workspace view state is never considered a root here.
 * - With no nearest root, a global `defaultStore` (if set) is the last
 *   machine-level fallback before the selection hint error.
 * - With no nearest root and no default, registered stores produce a
 *   selection hint error; otherwise commands may treat the current
 *   directory as an implicit root.
 *
 * Diagnostic codes reuse the store taxonomy where an error passes
 * through unchanged (`invalid_store_id`, metadata parse failures);
 * resolver-specific failures use the normal-command codes below
 * (`unknown_store`, `no_registered_stores`, `store_identity_mismatch`,
 * `unhealthy_store_root`, `store_path_not_supported`,
 * `invalid_store_pointer`, `no_root_with_registered_stores`,
 * `no_openspec_root`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { StoreError } from './store/errors.js';
import {
  getStoreMetadataPath,
  listStoreRegistryEntries,
  readStoreRegistryState,
  readOptionalStoreMetadataState,
  validateStoreId,
} from './store/foundation.js';
import { getStoreRootForBackend } from './store/registry.js';
import { gitOriginUrl, repoNameFromGitUrl } from './store/git.js';
import { toKebabCase, isKebabId } from './id.js';
import { inspectOpenSpecRoot } from './openspec-root.js';
import { findRepoPlanningRootSync, type PlanningHome } from './planning-home.js';
import {
  OPENSPEC_DIR_ENV_VAR,
  OPENSPEC_DIR_NAME,
  OPENSPEC_ROOT_MARKER_FILE,
  markerPath,
  openSpecDirPath,
  resolveOpenSpecRelDir,
} from './project-dir.js';
import { classifyOpenSpecDir, storePointerProblem } from './project-config.js';
import { getGlobalConfig } from './global-config.js';
import { FileSystemUtils } from '../utils/file-system.js';

export type OpenSpecRootSource =
  | 'store'
  | 'declared'
  | 'global_default'
  | 'nearest'
  | 'implicit';

export interface StoreSelectorOptions {
  store?: string;
  storePath?: string;
}

export interface ResolveOpenSpecRootOptions extends StoreSelectorOptions {
  startPath?: string;
  allowImplicitRoot?: boolean;
  globalDataDir?: string;
}

export interface ResolvedOpenSpecRoot {
  path: string;
  /**
   * Project-relative OpenSpec directory inside {@link path} (usually
   * `openspec`; stores always use the fixed default). Every join of a
   * root-relative planning path goes through this.
   */
  relDir: string;
  changesDir: string;
  specsDir: string;
  archiveDir: string;
  defaultSchema: 'spec-driven';
  source: OpenSpecRootSource;
  storeId?: string;
}

export interface RootSelectionDiagnostic {
  severity: 'error';
  code: string;
  message: string;
  target?: string;
  fix?: string;
}

export class RootSelectionError extends Error {
  readonly diagnostic: RootSelectionDiagnostic;

  constructor(
    message: string,
    code: string,
    options: { target?: string; fix?: string } = {}
  ) {
    super(message);
    this.name = 'RootSelectionError';
    this.diagnostic = {
      severity: 'error',
      code,
      message,
      ...options,
    };
  }
}

export function isRootSelectionError(error: unknown): error is RootSelectionError {
  return error instanceof RootSelectionError;
}

function fromStoreError(error: unknown): never {
  if (error instanceof StoreError) {
    throw new RootSelectionError(error.message, error.diagnostic.code, {
      ...(error.diagnostic.target ? { target: error.diagnostic.target } : {}),
      ...(error.diagnostic.fix ? { fix: error.diagnostic.fix } : {}),
    });
  }

  throw error;
}

function doctorFix(id: string): string {
  return `Run openspec store doctor ${id} to inspect it.`;
}

function makeRoot(
  rootPath: string,
  source: OpenSpecRootSource,
  storeId?: string,
  relDir: string = OPENSPEC_DIR_NAME
): ResolvedOpenSpecRoot {
  const openspecDir = openSpecDirPath(rootPath, relDir);
  return {
    path: rootPath,
    relDir,
    changesDir: path.join(openspecDir, 'changes'),
    specsDir: path.join(openspecDir, 'specs'),
    archiveDir: path.join(openspecDir, 'changes', 'archive'),
    defaultSchema: 'spec-driven',
    source,
    ...(storeId ? { storeId } : {}),
  };
}

function canonicalDirectory(startPath: string): string {
  const resolved = path.resolve(startPath);

  try {
    const stats = fs.statSync(resolved);
    const dir = stats.isDirectory() ? resolved : path.dirname(resolved);
    return FileSystemUtils.canonicalizeExistingPath(dir);
  } catch {
    return resolved;
  }
}

async function resolveStoreRoot(
  id: string,
  globalDataDir?: string,
  source: OpenSpecRootSource = 'store'
): Promise<ResolvedOpenSpecRoot> {
  try {
    validateStoreId(id);
  } catch (error) {
    fromStoreError(error);
  }

  let registry;
  try {
    registry = await readStoreRegistryState(globalDataDir ? { globalDataDir } : {});
  } catch (error) {
    fromStoreError(error);
  }
  const entries = registry ? listStoreRegistryEntries(registry) : [];
  const entry = entries.find((candidate) => candidate.id === id);

  if (!entry) {
    if (entries.length === 0) {
      throw new RootSelectionError(
        `Unknown store '${id}'. No stores are registered.`,
        'no_registered_stores',
        {
          target: 'store.id',
          fix: `Run openspec store setup ${id} or openspec store register <path> first.`,
        }
      );
    }

    throw new RootSelectionError(
      `Unknown store '${id}'. Registered stores: ${entries
        .map((candidate) => candidate.id)
        .join(', ')}.`,
      'unknown_store',
      {
        target: 'store.id',
        fix: 'Pass a registered store id, or run openspec store list.',
      }
    );
  }

  const storeRoot = getStoreRootForBackend(entry.backend);
  const inspection = await inspectRegisteredStore(id, storeRoot);

  switch (inspection.kind) {
    case 'metadata_error':
      return fromStoreError(inspection.error);
    case 'metadata_missing':
      // The doctor pointer lives in the message because human-mode command
      // wrappers print only the message, not the fix field.
      throw new RootSelectionError(
        `Store '${id}' is missing identity metadata at ${inspection.metadataPath}. ${doctorFix(id)}`,
        'store_identity_mismatch',
        { target: 'store.metadata', fix: doctorFix(id) }
      );
    case 'metadata_id_mismatch':
      throw new RootSelectionError(
        `Store '${id}' metadata id '${inspection.actualId}' does not match its registered id. ${doctorFix(id)}`,
        'store_identity_mismatch',
        { target: 'store.metadata', fix: doctorFix(id) }
      );
    case 'unhealthy_root':
      throw new RootSelectionError(
        `Store '${id}' does not have a healthy OpenSpec root at ${storeRoot}: ${inspection.problems} ${doctorFix(id)}`,
        'unhealthy_store_root',
        { target: 'openspec.root', fix: doctorFix(id) }
      );
    case 'ok':
      return makeRoot(inspection.canonicalRoot, source, id);
    default: {
      // Exhaustiveness guard: a new inspection kind must be handled
      // here explicitly, not fall through to an undefined root.
      const unhandled: never = inspection;
      throw new Error(`Unhandled store inspection kind: ${JSON.stringify(unhandled)}`);
    }
  }
}

/**
 * The metadata-identity and root-health stages of registered-store
 * resolution, as a non-throwing result. `resolveStoreRoot` maps each
 * failure kind to its established error; the reference index assembler
 * maps them to warnings. One shared inspection path — never fork it.
 */
export type RegisteredStoreInspection =
  | { kind: 'ok'; canonicalRoot: string }
  | { kind: 'metadata_error'; error: unknown }
  | { kind: 'metadata_missing'; metadataPath: string }
  | { kind: 'metadata_id_mismatch'; actualId: string }
  | { kind: 'unhealthy_root'; problems: string };

export async function inspectRegisteredStore(
  id: string,
  storeRoot: string
): Promise<RegisteredStoreInspection> {
  // Identity (metadata) failures win before root-health diagnostics.
  let metadata;
  try {
    metadata = await readOptionalStoreMetadataState(storeRoot);
  } catch (error) {
    return { kind: 'metadata_error', error };
  }

  if (!metadata) {
    return { kind: 'metadata_missing', metadataPath: getStoreMetadataPath(storeRoot) };
  }

  if (metadata.id !== id) {
    return { kind: 'metadata_id_mismatch', actualId: metadata.id };
  }

  const inspection = await inspectOpenSpecRoot(storeRoot);
  if (!inspection.healthy) {
    const problems =
      inspection.diagnostics.map((diagnostic) => diagnostic.message).join(' ') ||
      'OpenSpec root is missing or incomplete.';
    return { kind: 'unhealthy_root', problems };
  }

  return { kind: 'ok', canonicalRoot: FileSystemUtils.canonicalizeExistingPath(storeRoot) };
}

/**
 * The nearest-root walk, qualified: an OpenSpec directory alone is
 * not a root — it must carry a planning shape or a config file.
 * Without this, the recommended `~/openspec/<id>` store layout would
 * make $HOME a phantom root that captures every command under the
 * home tree.
 */
function findQualifyingRootFrom(startPath: string, relDir: string): string | null {
  let candidate = findRepoPlanningRootSync(startPath, relDir);
  while (candidate) {
    const { hasPlanningShape, pointer } = classifyOpenSpecDir(candidate, relDir);
    if (hasPlanningShape || pointer.filePath) {
      return candidate;
    }
    const parent = path.dirname(candidate);
    if (parent === candidate) {
      return null;
    }
    candidate = findRepoPlanningRootSync(parent, relDir);
  }
  return null;
}

/** The nearest ancestor carrying the root-level marker file, if any. */
function findNearestAncestorWithMarker(startPath: string): string | null {
  let currentDir = canonicalDirectory(startPath);
  while (true) {
    if (fs.existsSync(path.join(currentDir, OPENSPEC_ROOT_MARKER_FILE))) {
      return currentDir;
    }
    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }
    currentDir = parentDir;
  }
}

/**
 * Local (non-store) root resolution in three phases:
 *
 * 1. **Env** — `OPENSPEC_DIR` is an override, not a preference: an invalid
 *    value is reported, and a valid one that matches no project directory
 *    falls through (`env_not_found`) instead of erroring, because the var
 *    is machine/shell-global and unrelated projects must keep working.
 * 2. **Marker** — only when the env var is unset: the nearest ancestor
 *    carrying `openspec.config.yaml` declares the directory for the whole
 *    tree above it.
 * 3. **Default** — today's walk for a qualifying `openspec/` directory.
 */
export type LocalRootResolution =
  | { kind: 'found'; rootPath: string; relDir: string; source: 'env' | 'marker' | 'default' }
  | { kind: 'env_not_found'; relDir: string }
  | { kind: 'declaration_missing_dir'; rootPath: string; relDir: string }
  | { kind: 'invalid_env'; message: string }
  | { kind: 'invalid_declaration'; filePath: string; message: string }
  | { kind: 'none' };

export function resolveLocalRootSync(startPath: string): LocalRootResolution {
  // Phase 1: env override.
  const envResolution = resolveOpenSpecRelDir(startPath);
  if (envResolution.source === 'env') {
    if (envResolution.problem) {
      return { kind: 'invalid_env', message: envResolution.problem.message };
    }
    const envRoot = findQualifyingRootFrom(startPath, envResolution.relDir);
    if (envRoot) {
      return {
        kind: 'found',
        rootPath: envRoot,
        relDir: envResolution.relDir,
        source: 'env',
      };
    }
    return { kind: 'env_not_found', relDir: envResolution.relDir };
  }

  // Phase 2: root-level marker declaration.
  const markerRoot = findNearestAncestorWithMarker(startPath);
  if (markerRoot) {
    // X-local read: env is unset in this phase, so this reads the marker.
    const markerResolution = resolveOpenSpecRelDir(markerRoot);
    if (markerResolution.problem) {
      return {
        kind: 'invalid_declaration',
        filePath: markerPath(markerRoot),
        message: markerResolution.problem.message,
      };
    }
    const { hasPlanningShape, pointer } = classifyOpenSpecDir(
      markerRoot,
      markerResolution.relDir
    );
    if (hasPlanningShape || pointer.filePath) {
      return {
        kind: 'found',
        rootPath: markerRoot,
        relDir: markerResolution.relDir,
        source: 'marker',
      };
    }
    return {
      kind: 'declaration_missing_dir',
      rootPath: markerRoot,
      relDir: markerResolution.relDir,
    };
  }

  // Phase 3: the default `openspec/` walk.
  const defaultRoot = findQualifyingRootFrom(startPath, OPENSPEC_DIR_NAME);
  if (defaultRoot) {
    return { kind: 'found', rootPath: defaultRoot, relDir: OPENSPEC_DIR_NAME, source: 'default' };
  }
  return { kind: 'none' };
}

/**
 * Classifies the nearest OpenSpec directory (slice 3.2): a planning
 * shape (specs/ or changes/ directories) is a real root and wins —
 * fallback never override. A config-only directory with a `store:`
 * pointer resolves the declared store; without one, it stays a root
 * (today's behavior for freshly initialized minimal roots).
 */
async function resolveNearestOrDeclaredRoot(
  nearestRoot: string,
  globalDataDir?: string,
  relDir: string = OPENSPEC_DIR_NAME
): Promise<ResolvedOpenSpecRoot> {
  const { hasPlanningShape, pointer } = classifyOpenSpecDir(nearestRoot, relDir);

  if (hasPlanningShape) {
    if (pointer.value !== undefined) {
      console.error(
        `Warning: ${pointer.filePath} declares store '${pointer.value}', but this directory is a real OpenSpec root; the declaration is ignored.`
      );
    }
    return makeRoot(nearestRoot, 'nearest', undefined, relDir);
  }

  if (pointer.malformed) {
    const problem = storePointerProblem(pointer.malformed);
    throw new RootSelectionError(
      `Invalid store declaration in ${pointer.filePath}: ${problem}.`,
      'invalid_store_pointer',
      {
        target: 'store.pointer',
        fix:
          pointer.malformed === 'unparseable'
            ? `Fix the YAML syntax in ${pointer.filePath}.`
            : `Edit ${pointer.filePath} so the store key is a registered store id, or remove it.`,
      }
    );
  }

  if (pointer.value === undefined) {
    return makeRoot(nearestRoot, 'nearest', undefined, relDir);
  }

  try {
    return await resolveStoreRoot(pointer.value, globalDataDir, 'declared');
  } catch (error) {
    if (error instanceof RootSelectionError) {
      // Rewrap with the declaration origin. The unknown-store fix is
      // reshaped for the actual mistake: the user declared a pointer,
      // they did not pass --store.
      const declarationFix =
        error.diagnostic.code === 'unknown_store'
          ? `Register the store (openspec store register <path> --id ${pointer.value}) or edit ${pointer.filePath} to name a registered store.`
          : error.diagnostic.fix;
      throw new RootSelectionError(
        `Declared in ${pointer.filePath}: ${error.message}`,
        error.diagnostic.code,
        {
          ...(error.diagnostic.target ? { target: error.diagnostic.target } : {}),
          ...(declarationFix ? { fix: declarationFix } : {}),
        }
      );
    }
    throw error;
  }
}

/**
 * The machine-level fallback: the global `defaultStore` resolved as a root,
 * with its own provenance (`global_default`) so JSON surfaces can tell a
 * machine-wide default from a repo's `store:` pointer. Mirrors the
 * declared-pointer catch — a stale or unregistered id degrades to the
 * underlying error, reshaped to point at clearing the global default
 * rather than passing --store.
 */
async function resolveDefaultStoreRoot(
  id: string,
  globalDataDir?: string
): Promise<ResolvedOpenSpecRoot> {
  try {
    return await resolveStoreRoot(id, globalDataDir, 'global_default');
  } catch (error) {
    if (error instanceof RootSelectionError) {
      const staleFix =
        error.diagnostic.code === 'unknown_store' ||
        error.diagnostic.code === 'no_registered_stores'
          ? `Register the store (openspec store register <path> --id ${id}) or clear the stale global default (openspec config unset defaultStore).`
          : error.diagnostic.fix;
      throw new RootSelectionError(
        `Global defaultStore '${id}': ${error.message}`,
        error.diagnostic.code,
        {
          ...(error.diagnostic.target ? { target: error.diagnostic.target } : {}),
          ...(staleFix ? { fix: staleFix } : {}),
        }
      );
    }
    throw error;
  }
}

/**
 * Git-remote store suggestion (#2076): the registered store whose id matches
 * this repo's origin name, or null. Only ever named in the no-root error, never
 * selected: a basename is not enough authority to redirect writes, because
 * `company-a/api` and `company-b/api` both match a store called `api`.
 */
async function suggestStoreFromGitRemote(
  startPath: string,
  registeredIds: string[]
): Promise<string | null> {
  // `git -C <path>` needs a directory; a file entry path would make the probe
  // fail. canonicalDirectory resolves that.
  const url = await gitOriginUrl(canonicalDirectory(startPath));
  if (!url) return null;

  const repoName = repoNameFromGitUrl(url);
  if (!repoName) return null;

  const candidateId = toKebabCase(repoName);
  if (!candidateId || !isKebabId(candidateId)) return null;

  return registeredIds.includes(candidateId) ? candidateId : null;
}

/**
 * Resolve the OpenSpec root for a command, in precedence order: `--store <id>`,
 * the nearest local `openspec/` directory, the global `defaultStore`, then the
 * registered-store hint (which names a store matching the repo's origin, if
 * any) or an implicit root.
 */
export async function resolveOpenSpecRoot(
  options: ResolveOpenSpecRootOptions = {}
): Promise<ResolvedOpenSpecRoot> {
  if (options.storePath !== undefined) {
    throw new RootSelectionError(
      '--store-path is not supported. Register the path with openspec store register <path>, then select it with --store <id>.',
      'store_path_not_supported',
      {
        target: 'store.id',
        fix: 'openspec store register <path>, then rerun with --store <id>.',
      }
    );
  }

  if (options.store !== undefined) {
    return resolveStoreRoot(options.store, options.globalDataDir);
  }

  const startPath = options.startPath ?? process.cwd();
  const local = resolveLocalRootSync(startPath);
  if (local.kind === 'found') {
    return resolveNearestOrDeclaredRoot(local.rootPath, options.globalDataDir, local.relDir);
  }
  // A broken declaration is an error, never a silent fallback: the env var
  // wins even when invalid, and a marker that cannot be honored must not
  // quietly hand out a different root. `env_not_found` and
  // `declaration_missing_dir` fall through instead (see resolveLocalRootSync).
  if (local.kind === 'invalid_env') {
    throw new RootSelectionError(
      `Invalid ${OPENSPEC_DIR_ENV_VAR} value: ${local.message}.`,
      'invalid_openspec_dir_env',
      {
        target: OPENSPEC_DIR_ENV_VAR,
        fix: `Set ${OPENSPEC_DIR_ENV_VAR} to a project-relative path (for example "ai/openspec"), or unset it.`,
      }
    );
  }
  if (local.kind === 'invalid_declaration') {
    throw new RootSelectionError(
      `Invalid OpenSpec directory declaration in ${local.filePath}: ${local.message}.`,
      'invalid_openspec_dir_declaration',
      {
        target: OPENSPEC_ROOT_MARKER_FILE,
        fix: `Fix the "directory" key in ${local.filePath} to a project-relative path (for example "ai/openspec"), or remove the file.`,
      }
    );
  }

  // Machine-level fallback: a global defaultStore is consulted only after
  // --store, the nearest local root, and project-level pointers have all
  // failed to resolve — it changes the failure path, never the precedence.
  const defaultStore = getGlobalConfig().defaultStore;
  if (defaultStore) {
    return resolveDefaultStoreRoot(defaultStore, options.globalDataDir);
  }

  let registry;
  try {
    registry = await readStoreRegistryState(
      options.globalDataDir ? { globalDataDir: options.globalDataDir } : {}
    );
  } catch (error) {
    fromStoreError(error);
  }
  const registeredIds = registry
    ? listStoreRegistryEntries(registry).map((entry) => entry.id)
    : [];

  if (registeredIds.length > 0) {
    // Only spawn git on this failure path: a repo whose origin name matches a
    // registered store gets that store suggested, never selected.
    const suggested = await suggestStoreFromGitRemote(startPath, registeredIds);
    if (suggested) {
      throw new RootSelectionError(
        `No OpenSpec root found in the current directory or its ancestors. This repo's origin name matches the registered store "${suggested}". To use it, rerun with --store ${suggested}, or add "store: ${suggested}" to openspec/config.yaml so every command here uses it.`,
        'no_root_with_registered_stores',
        {
          target: 'openspec.root',
          fix: `Rerun with --store ${suggested}, or add "store: ${suggested}" to openspec/config.yaml.`,
        }
      );
    }
    throw new RootSelectionError(
      `No OpenSpec root found in the current directory or its ancestors. Registered stores: ${registeredIds.join(', ')}. Pass --store <id> to use one, or run openspec init to create a local root.`,
      'no_root_with_registered_stores',
      {
        target: 'openspec.root',
        fix: `Rerun with --store <id> (registered: ${registeredIds.join(', ')}) or run openspec init.`,
      }
    );
  }

  if (options.allowImplicitRoot === false) {
    throw new RootSelectionError(
      'No OpenSpec root found from the current directory.',
      'no_openspec_root',
      { target: 'openspec.root', fix: 'Run openspec init to create a root here.' }
    );
  }

  return makeRoot(
    canonicalDirectory(startPath),
    'implicit',
    undefined,
    resolveOpenSpecRelDir(startPath).relDir
  );
}

// -----------------------------------------------------------------------------
// Output helpers
// -----------------------------------------------------------------------------

export interface RootOutput {
  path: string;
  source: OpenSpecRootSource;
  store_id?: string;
}

export function toRootOutput(root: ResolvedOpenSpecRoot): RootOutput {
  return {
    path: root.path,
    source: root.source,
    ...(root.storeId ? { store_id: root.storeId } : {}),
  };
}

/**
 * A store-selected root — explicit `--store`, a declared pointer, or the
 * global default. Cross-root behavior (absolute paths, --store hints,
 * suppressed noun-form suggestions) keys on this, never on `source` directly.
 */
export function isStoreSelectedRoot(
  root: ResolvedOpenSpecRoot
): root is ResolvedOpenSpecRoot & { storeId: string } {
  return root.storeId !== undefined;
}

/**
 * The project on the current path whose `store:` pointer names `storeId`,
 * as a canonical path (the root walk resolves aliases). Null when the
 * nearest root is a real planning root or points at a different store.
 */
export function findDeclaringProjectRoot(
  storeId: string,
  startPath: string = process.cwd()
): string | null {
  const local = resolveLocalRootSync(startPath);
  if (local.kind !== 'found') {
    return null;
  }
  const { hasPlanningShape, pointer } = classifyOpenSpecDir(local.rootPath, local.relDir);
  if (hasPlanningShape || pointer.value !== storeId) {
    return null;
  }
  return local.rootPath;
}

/**
 * Human-mode verification signal for a selected store. Written to stderr so
 * raw-Markdown and agent-consumed stdout payloads stay clean.
 */
export function emitStoreRootBanner(root: ResolvedOpenSpecRoot): void {
  if (isStoreSelectedRoot(root)) {
    console.error(`Using OpenSpec root: ${root.storeId} (${root.path})`);
  }
}

/**
 * Keeps follow-up command hints inside the selected store: a hint a user can
 * paste verbatim must carry `--store <id>` when a store was selected.
 */
export function withStoreFlag(root: ResolvedOpenSpecRoot, command: string): string {
  return isStoreSelectedRoot(root)
    ? `${command} --store ${root.storeId}`
    : command;
}

/**
 * Compatibility bridge for workflow code that still expects a PlanningHome.
 * The planning home is always repo-shaped.
 */
export function toPlanningHome(root: ResolvedOpenSpecRoot): PlanningHome {
  return {
    kind: 'repo',
    root: root.path,
    changesDir: root.changesDir,
    defaultSchema: root.defaultSchema,
  };
}

/**
 * CLI adapter shared by the supported commands. In JSON mode a resolution
 * failure is reported as a machine-readable payload on stdout (no human prose
 * or blank lines) with a non-zero exit code; the caller must return when this
 * resolves to null. In human mode the error propagates to the command's
 * standard error handling so message text and exit behavior stay consistent.
 */
export async function resolveRootForCommand(
  selector: StoreSelectorOptions,
  output: {
    json?: boolean;
    failurePayload?: Record<string, unknown>;
    /** Commands that require an existing root set this to false. */
    allowImplicitRoot?: boolean;
  } = {}
): Promise<ResolvedOpenSpecRoot | null> {
  try {
    const root = await resolveOpenSpecRoot({
      ...(selector.store !== undefined ? { store: selector.store } : {}),
      ...(selector.storePath !== undefined ? { storePath: selector.storePath } : {}),
      ...(output.allowImplicitRoot !== undefined
        ? { allowImplicitRoot: output.allowImplicitRoot }
        : {}),
    });

    // Emitted at resolution time so the banner survives command failures
    // that happen after the root was successfully selected.
    if (!output.json) {
      emitStoreRootBanner(root);
    }

    return root;
  } catch (error) {
    if (output.json && isRootSelectionError(error)) {
      console.log(
        JSON.stringify(
          { ...(output.failurePayload ?? {}), status: [error.diagnostic] },
          null,
          2
        )
      );
      process.exitCode = 1;
      return null;
    }

    throw error;
  }
}

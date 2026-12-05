import * as fs from 'node:fs';
import * as path from 'node:path';

import { FileSystemUtils } from '../utils/file-system.js';
import { OPENSPEC_DIR_NAME, resolveOpenSpecRelDir } from './project-dir.js';

export type PlanningHomeKind = 'repo';

export interface PlanningHome {
  kind: PlanningHomeKind;
  root: string;
  changesDir: string;
  defaultSchema: string;
}

export interface ResolvePlanningHomeOptions {
  startPath?: string;
  allowImplicitRepoRoot?: boolean;
  /**
   * Project-relative OpenSpec directory. Callers holding a resolved root
   * pass it explicitly; otherwise it is resolved from the start path
   * (env var, marker at the start path, or the default).
   */
  relDir?: string;
}

const REPO_DEFAULT_SCHEMA = 'spec-driven';

function pathExistsAsDirectory(candidatePath: string): boolean {
  try {
    return fs.statSync(candidatePath).isDirectory();
  } catch {
    return false;
  }
}

function getSearchStartDirectory(startPath: string): string {
  const resolved = path.resolve(startPath);

  try {
    const stats = fs.statSync(resolved);
    const searchStart = stats.isDirectory() ? resolved : path.dirname(resolved);
    return FileSystemUtils.canonicalizeExistingPath(searchStart);
  } catch {
    return resolved;
  }
}

function findNearestAncestor(startPath: string, predicate: (dirPath: string) => boolean): string | null {
  let currentDir = getSearchStartDirectory(startPath);

  while (true) {
    if (predicate(currentDir)) {
      return FileSystemUtils.canonicalizeExistingPath(currentDir);
    }

    const parentDir = path.dirname(currentDir);
    if (parentDir === currentDir) {
      return null;
    }

    currentDir = parentDir;
  }
}

export function findRepoPlanningRootSync(
  startPath = process.cwd(),
  relDir: string = OPENSPEC_DIR_NAME
): string | null {
  return findNearestAncestor(startPath, (dirPath) =>
    pathExistsAsDirectory(path.join(dirPath, ...relDir.split('/')))
  );
}

function repoPlanningHome(repoRoot: string, relDir: string = OPENSPEC_DIR_NAME): PlanningHome {
  return {
    kind: 'repo',
    root: repoRoot,
    changesDir: path.join(repoRoot, ...relDir.split('/'), 'changes'),
    defaultSchema: REPO_DEFAULT_SCHEMA,
  };
}

export function resolveCurrentPlanningHomeSync(
  options: ResolvePlanningHomeOptions = {}
): PlanningHome {
  const startPath = options.startPath ?? process.cwd();
  const searchStart = getSearchStartDirectory(startPath);
  const relDir = options.relDir ?? resolveOpenSpecRelDir(searchStart).relDir;
  const repoRoot = findRepoPlanningRootSync(searchStart, relDir);

  if (repoRoot) {
    return repoPlanningHome(repoRoot, relDir);
  }

  if (options.allowImplicitRepoRoot === false) {
    throw new Error('No OpenSpec planning home found from the current directory.');
  }

  return repoPlanningHome(FileSystemUtils.canonicalizeExistingPath(searchStart), relDir);
}

export function getChangeDir(planningHome: PlanningHome, changeName: string): string {
  return FileSystemUtils.joinPath(planningHome.changesDir, changeName);
}

export function formatChangeLocation(planningHome: PlanningHome, changeName: string): string {
  // Repo homes always nest changesDir under the root.
  return path.relative(planningHome.root, getChangeDir(planningHome, changeName));
}

import { promises as fsp } from 'node:fs';
import type { Logging } from 'homebridge';

/** Everything an engine needs that is independent of the auth method. */
export interface GitEngineContext {
  repositoryUrl: string;
  branch: string;
  workDir: string;
  /** Path of the backed-up config within the repository, relative to workDir. */
  filePath: string;
  commitName: string;
  commitEmail: string;
  log: Logging;
}

/**
 * A transport-specific Git backend. HTTPS is served by isomorphic-git (no git
 * binary); SSH is served by simple-git (the git binary + ssh). The orchestrating
 * service is engine-agnostic: it writes the config file into the work tree, then
 * asks the engine to fast-forward, commit, and push.
 */
export interface GitEngine {
  /** Clone the remote into workDir, or init an empty repo if it's unreachable. Idempotent. */
  ensureRepo(): Promise<void>;
  /**
   * Best-effort sync of the local branch from the remote. Never throws. Keeps
   * local commits that sit on top of the remote head (a pending push), but
   * resets a diverged/history-less workdir onto the remote head — the service
   * rewrites the backed-up file immediately afterwards, and a stranded local
   * history could otherwise never be pushed.
   */
  fastForward(): Promise<void>;
  /**
   * Stage filePath; if it changed, commit `message` and push to the branch.
   * If unchanged but HEAD is not on the remote (an earlier push failed), push
   * the pending commit. Returns the pushed commit SHA, or null when the remote
   * already holds this exact content.
   */
  commitAndPush(message: string): Promise<string | null>;
}

export async function pathExists(p: string): Promise<boolean> {
  try {
    await fsp.access(p);
    return true;
  } catch {
    return false;
  }
}

export function errMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

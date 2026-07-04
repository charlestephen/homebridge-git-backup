import * as fs from 'node:fs';
import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import git from 'isomorphic-git';
import http from 'isomorphic-git/http/node';

import { GitEngine, GitEngineContext, errMessage, pathExists } from './git-engine';

export interface HttpsAuth {
  username: string;
  token: string;
}

/**
 * HTTPS / Personal-Access-Token engine backed by isomorphic-git. Pure JS — needs
 * no `git` binary, so it works in the official (slim) Homebridge Docker image.
 */
export class IsomorphicGitEngine implements GitEngine {
  private initialized = false;

  constructor(
    private readonly ctx: GitEngineContext,
    private readonly auth: HttpsAuth,
  ) {}

  private readonly onAuth = () => ({
    username: this.auth.username,
    password: this.auth.token,
  });

  async ensureRepo(): Promise<void> {
    if (this.initialized) return;

    const gitDir = path.join(this.ctx.workDir, '.git');
    if (!(await pathExists(gitDir))) {
      await fsp.mkdir(this.ctx.workDir, { recursive: true });
      this.ctx.log.info(`Cloning ${this.ctx.repositoryUrl} (branch ${this.ctx.branch}) over HTTPS...`);
      try {
        // Full history of the single branch (no `depth`): a shallow clone breaks
        // isomorphic-git's push object negotiation with ReadObjectFail (#682).
        await git.clone({
          fs,
          http,
          dir: this.ctx.workDir,
          url: this.ctx.repositoryUrl,
          ref: this.ctx.branch,
          singleBranch: true,
          onAuth: this.onAuth,
        });
      } catch (err) {
        this.ctx.log.warn(`Clone failed (${errMessage(err)}). Initializing empty repo for first push.`);
        await git.init({ fs, dir: this.ctx.workDir, defaultBranch: this.ctx.branch });
        await git.addRemote({ fs, dir: this.ctx.workDir, remote: 'origin', url: this.ctx.repositoryUrl });
      }

      // Cloning an EMPTY remote succeeds but leaves HEAD on the server's unborn
      // default branch (often not ours). Commits then land off-branch and every
      // push fails with "Could not find <branch>". Pin HEAD to the configured
      // branch so the first commit creates it.
      try {
        await git.resolveRef({ fs, dir: this.ctx.workDir, ref: `refs/heads/${this.ctx.branch}` });
      } catch {
        await git.writeRef({
          fs,
          dir: this.ctx.workDir,
          ref: 'HEAD',
          value: `refs/heads/${this.ctx.branch}`,
          symbolic: true,
          force: true,
        });
      }
    }

    this.initialized = true;
  }

  async fastForward(): Promise<void> {
    try {
      await git.fastForward({
        fs,
        http,
        dir: this.ctx.workDir,
        ref: this.ctx.branch,
        singleBranch: true,
        onAuth: this.onAuth,
      });
    } catch (err) {
      this.ctx.log.debug(`Fast-forward skipped: ${errMessage(err)}`);
    }
  }

  async commitAndPush(message: string): Promise<string | null> {
    // Compare working file bytes against the HEAD blob directly. statusMatrix
    // trusts (size, whole-second mtime) and skips hashing, so a same-size write
    // within the same second is silently treated as clean — unacceptable for a
    // backup tool. Byte comparison is deterministic and this is a single small file.
    const workContent = await fsp.readFile(path.join(this.ctx.workDir, this.ctx.filePath));
    try {
      const head = await git.resolveRef({ fs, dir: this.ctx.workDir, ref: 'HEAD' });
      const { blob } = await git.readBlob({
        fs,
        dir: this.ctx.workDir,
        oid: head,
        filepath: this.ctx.filePath,
      });
      if (Buffer.from(blob).equals(workContent)) return null;
    } catch {
      // No HEAD commit yet, or file absent from HEAD — treat as changed.
    }

    await git.add({ fs, dir: this.ctx.workDir, filepath: this.ctx.filePath });
    const sha = await git.commit({
      fs,
      dir: this.ctx.workDir,
      message,
      author: { name: this.ctx.commitName, email: this.ctx.commitEmail },
    });

    // isomorphic-git reports per-ref rejections in the result instead of
    // throwing; a backup must never claim success on a rejected push.
    const result = await git.push({
      fs,
      http,
      dir: this.ctx.workDir,
      remote: 'origin',
      ref: `refs/heads/${this.ctx.branch}`,
      remoteRef: `refs/heads/${this.ctx.branch}`,
      onAuth: this.onAuth,
    });
    if (result.ok === false) {
      throw new Error(`Push failed: ${result.error ?? 'unknown error'}`);
    }
    const refError = result.refs?.[`refs/heads/${this.ctx.branch}`]?.error;
    if (refError) {
      throw new Error(`Push rejected for ${this.ctx.branch}: ${refError}`);
    }
    return sha;
  }
}

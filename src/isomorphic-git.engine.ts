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
 * Turn an isomorphic-git HTTP failure into an actionable message, or return null
 * for non-HTTP errors. A PAT failure (401/403) or a missing/inaccessible repo
 * (404) must surface as-is: falling back to `git init` would mask the real cause
 * and strand a disconnected local commit that can never be pushed.
 */
function describeHttpFailure(err: unknown, repositoryUrl: string): Error | null {
  const match = /HTTP Error: (\d{3})/.exec(errMessage(err));
  if (!match) {
    return null;
  }
  const status = match[1];
  if (status === '401' || status === '403') {
    return new Error(
      `Authentication failed (HTTP ${status}) for ${repositoryUrl}. Check that git_token is a ` +
        'valid, unexpired Personal Access Token with write access to this repository ' +
        '(GitHub fine-grained PAT: Contents: Read and Write on this repository; classic PAT: the "repo" scope).',
    );
  }
  if (status === '404') {
    return new Error(
      `Repository not found (HTTP 404): ${repositoryUrl}. Check the URL, and that the token can access this repository.`,
    );
  }
  return new Error(`HTTP ${status} from ${repositoryUrl}: ${errMessage(err)}`);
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
    const hadGit = await pathExists(gitDir);
    if (hadGit) {
      try {
        const remotes = await git.listRemotes({ fs, dir: this.ctx.workDir });
        // An existing workdir is never re-cloned, so repair a stale origin:
        // a changed repositoryUrl (or a fallback init) must not keep pushing
        // to the wrong remote forever.
        const origin = remotes.find((r) => r.remote === 'origin');
        if (!origin) {
          await git.addRemote({ fs, dir: this.ctx.workDir, remote: 'origin', url: this.ctx.repositoryUrl });
        } else if (origin.url !== this.ctx.repositoryUrl) {
          await git.deleteRemote({ fs, dir: this.ctx.workDir, remote: 'origin' });
          await git.addRemote({ fs, dir: this.ctx.workDir, remote: 'origin', url: this.ctx.repositoryUrl });
        }
      } catch (err) {
        this.ctx.log.warn(`Could not inspect the existing backup repo: ${errMessage(err)}`);
      }
    }
    if (!hadGit) {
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
        // The server answered with an HTTP status (bad token, repo missing):
        // surface it. Initializing an empty repo here would mask the cause and
        // strand a history-less local commit that no later push can reconcile.
        const httpFailure = describeHttpFailure(err, this.ctx.repositoryUrl);
        if (httpFailure) {
          throw httpFailure;
        }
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
      await git.fetch({
        fs,
        http,
        dir: this.ctx.workDir,
        remote: 'origin',
        ref: this.ctx.branch,
        singleBranch: true,
        onAuth: this.onAuth,
      });
      const remoteOid = await git
        .resolveRef({ fs, dir: this.ctx.workDir, ref: `refs/remotes/origin/${this.ctx.branch}` })
        .catch(() => null);
      if (!remoteOid) {
        return; // Empty remote: local commits (if any) become the first push.
      }
      const headOid = await git
        .resolveRef({ fs, dir: this.ctx.workDir, ref: 'HEAD' })
        .catch(() => null);
      if (headOid === remoteOid) {
        return;
      }
      if (headOid) {
        // Local commits on top of the remote head are a pending push — keep them.
        const history = await git.log({ fs, dir: this.ctx.workDir, ref: headOid });
        if (history.some((entry) => entry.oid === remoteOid)) {
          return;
        }
      }
      // Diverged or history-less local state (e.g. an earlier `git init`
      // fallback after a failed clone) can never fast-forward and every push
      // is rejected. The workdir is disposable — the service rewrites the
      // config file right after this — so reset the branch onto the remote
      // head and let the next commit land on top of real history.
      this.ctx.log.warn(
        'Local backup history does not contain the remote head; resetting the backup workdir to the remote branch.',
      );
      await git.writeRef({
        fs,
        dir: this.ctx.workDir,
        ref: `refs/heads/${this.ctx.branch}`,
        value: remoteOid,
        force: true,
      });
      await git.checkout({ fs, dir: this.ctx.workDir, ref: this.ctx.branch, force: true });
    } catch (err) {
      if (describeHttpFailure(err, this.ctx.repositoryUrl)) {
        this.ctx.log.warn(`Could not fetch from ${this.ctx.repositoryUrl}: ${errMessage(err)}`);
      } else {
        this.ctx.log.debug(`Fast-forward skipped: ${errMessage(err)}`);
      }
    }
  }

  private async pushBranch(): Promise<void> {
    let result;
    try {
      result = await git.push({
        fs,
        http,
        dir: this.ctx.workDir,
        remote: 'origin',
        ref: `refs/heads/${this.ctx.branch}`,
        remoteRef: `refs/heads/${this.ctx.branch}`,
        onAuth: this.onAuth,
      });
    } catch (err) {
      throw describeHttpFailure(err, this.ctx.repositoryUrl) ?? err;
    }
    // isomorphic-git reports per-ref rejections in the result instead of
    // throwing; a backup must never claim success on a rejected push.
    if (result.ok === false) {
      throw new Error(`Push failed: ${result.error ?? 'unknown error'}`);
    }
    const refError = result.refs?.[`refs/heads/${this.ctx.branch}`]?.error;
    if (refError) {
      throw new Error(`Push rejected for ${this.ctx.branch}: ${refError}`);
    }
  }

  async commitAndPush(message: string): Promise<string | null> {
    // Compare working file bytes against the HEAD blob directly. statusMatrix
    // trusts (size, whole-second mtime) and skips hashing, so a same-size write
    // within the same second is silently treated as clean — unacceptable for a
    // backup tool. Byte comparison is deterministic and this is a single small file.
    const workContent = await fsp.readFile(path.join(this.ctx.workDir, this.ctx.filePath));
    const headOid = await git
      .resolveRef({ fs, dir: this.ctx.workDir, ref: 'HEAD' })
      .catch(() => null);
    if (headOid) {
      const unchanged = await git
        .readBlob({ fs, dir: this.ctx.workDir, oid: headOid, filepath: this.ctx.filePath })
        .then(({ blob }) => Buffer.from(blob).equals(workContent))
        .catch(() => false); // File absent from HEAD — treat as changed.
      if (unchanged) {
        // Content matches HEAD, but a previous run may have committed without
        // a successful push (e.g. the token was fixed afterwards). Comparing
        // only file bytes would report success while the remote never receives
        // the commit — push whenever HEAD is not the fetched remote head.
        const remoteOid = await git
          .resolveRef({ fs, dir: this.ctx.workDir, ref: `refs/remotes/origin/${this.ctx.branch}` })
          .catch(() => null);
        if (remoteOid === headOid) {
          return null;
        }
        await this.pushBranch();
        return headOid;
      }
    }

    await git.add({ fs, dir: this.ctx.workDir, filepath: this.ctx.filePath });
    const sha = await git.commit({
      fs,
      dir: this.ctx.workDir,
      message,
      author: { name: this.ctx.commitName, email: this.ctx.commitEmail },
    });

    await this.pushBranch();
    return sha;
  }
}

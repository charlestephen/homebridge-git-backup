import { promises as fsp } from 'node:fs';
import * as path from 'node:path';
import { simpleGit, type SimpleGit } from 'simple-git';

import { GitEngine, GitEngineContext, errMessage, pathExists } from './git-engine';

export interface SshAuth {
  /** Absolute path to the private key file used for the deployment key. */
  keyPath: string;
}

/**
 * SSH / deployment-key engine backed by simple-git. isomorphic-git has no SSH
 * transport (isomorphic-git#231), so the SSH path shells out to the system `git`
 * binary with GIT_SSH_COMMAND pointing at the deploy key. This requires `git`
 * and `ssh` on the host — they are NOT present in the official Homebridge Docker
 * image, where HTTPS auth should be used instead.
 */
export class SshGitEngine implements GitEngine {
  private initialized = false;
  private readonly sshCommand: string;

  constructor(
    private readonly ctx: GitEngineContext,
    auth: SshAuth,
  ) {
    // IdentitiesOnly: ignore any agent/default keys and use only this one.
    // accept-new: trust the host key on first contact (TOFU), but fail if it changes.
    // BatchMode: never prompt — fail fast instead of hanging a backup.
    this.sshCommand =
      `ssh -i "${auth.keyPath}" -o IdentitiesOnly=yes ` +
      '-o StrictHostKeyChecking=accept-new -o BatchMode=yes';
  }

  private client(dir: string): SimpleGit {
    // simple-git's .env() replaces the child environment, so we spread
    // process.env to keep PATH etc. — but it refuses an inherited GIT_EDITOR /
    // GIT_SEQUENCE_EDITOR (they can execute arbitrary commands during git ops).
    // We never invoke an editor (commits use -m), so strip them.
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.GIT_EDITOR;
    delete env.GIT_SEQUENCE_EDITOR;
    // simple-git >= 4 also refuses an inherited PAGER / GIT_PAGER without an
    // unsafe opt-in; we never page output, so strip those too.
    delete env.PAGER;
    delete env.GIT_PAGER;
    // allowUnsafeSshCommand: simple-git blocks GIT_SSH_COMMAND by default as an
    // arbitrary-command-execution guard. Driving the deploy key through a custom
    // SSH command is exactly this engine's purpose, so we opt in deliberately.
    return simpleGit({
      baseDir: dir,
      unsafe: { allowUnsafeSshCommand: true },
      // simple-git >= 4's environment guard also blocks GIT_SSH_COMMAND unless
      // the variable is explicitly allowed, on top of the unsafe opt-in above.
      allowEnvironment: ['GIT_SSH_COMMAND', 'GIT_TERMINAL_PROMPT'],
    }).env({
      ...env,
      GIT_SSH_COMMAND: this.sshCommand,
      GIT_TERMINAL_PROMPT: '0',
    });
  }

  async ensureRepo(): Promise<void> {
    if (this.initialized) return;

    // Preflight: simple-git needs the git binary. Give a clear error if absent.
    try {
      await this.client(path.dirname(this.ctx.workDir)).version();
    } catch (err) {
      throw new Error(
        `SSH auth requires the "git" binary on the host, which could not be run (${errMessage(err)}). ` +
          'The official Homebridge Docker image does not include git — use HTTPS auth there instead.',
      );
    }

    const gitDir = path.join(this.ctx.workDir, '.git');
    if (!(await pathExists(gitDir))) {
      await fsp.mkdir(this.ctx.workDir, { recursive: true });
      this.ctx.log.info(`Cloning ${this.ctx.repositoryUrl} (branch ${this.ctx.branch}) over SSH...`);
      try {
        await this.client(path.dirname(this.ctx.workDir)).clone(this.ctx.repositoryUrl, this.ctx.workDir, [
          '--single-branch',
          '--branch',
          this.ctx.branch,
        ]);
      } catch (err) {
        this.ctx.log.warn(`Clone failed (${errMessage(err)}). Initializing empty repo for first push.`);
        const g = this.client(this.ctx.workDir);
        await g.init();
        // Point HEAD at the configured branch before the first commit, without
        // relying on `git init -b` (git >= 2.28) — works on any git version.
        await g.raw(['symbolic-ref', 'HEAD', `refs/heads/${this.ctx.branch}`]);
        await g.addRemote('origin', this.ctx.repositoryUrl);
      }
    } else {
      // An existing workdir is never re-cloned; repair a stale origin so a
      // changed repositoryUrl does not keep pushing to the wrong remote.
      const g = this.client(this.ctx.workDir);
      const origin = (await g.getRemotes(true)).find((r) => r.name === 'origin');
      if (!origin) {
        await g.addRemote('origin', this.ctx.repositoryUrl);
      } else if (origin.refs.fetch !== this.ctx.repositoryUrl) {
        await g.removeRemote('origin');
        await g.addRemote('origin', this.ctx.repositoryUrl);
      }
    }

    // Ensure commits have an author regardless of host-level git config.
    const g = this.client(this.ctx.workDir);
    await g.addConfig('user.name', this.ctx.commitName);
    await g.addConfig('user.email', this.ctx.commitEmail);

    this.initialized = true;
  }

  async fastForward(): Promise<void> {
    const g = this.client(this.ctx.workDir);
    try {
      await g.fetch('origin', this.ctx.branch);
    } catch (err) {
      this.ctx.log.debug(`Fast-forward skipped: ${errMessage(err)}`);
      return;
    }
    const remoteRef = `origin/${this.ctx.branch}`;
    const remoteHead = await g.revparse([remoteRef]).catch(() => '');
    if (!remoteHead.trim()) {
      return; // Empty remote: local commits (if any) become the first push.
    }
    try {
      await g.merge(['--ff-only', remoteRef]);
      return;
    } catch {
      // Behind is ff-only above; reaching here means divergence (or unborn HEAD).
    }
    try {
      // Local commits on top of the remote head are a pending push — keep them.
      await g.raw(['merge-base', '--is-ancestor', remoteRef, 'HEAD']);
      return;
    } catch {
      // Diverged or history-less local state (e.g. an earlier `git init`
      // fallback) can never fast-forward. The workdir is disposable — the
      // service rewrites the config file right after this — so reset onto the
      // remote head and let the next commit land on real history.
    }
    try {
      this.ctx.log.warn(
        'Local backup history does not contain the remote head; resetting the backup workdir to the remote branch.',
      );
      await g.reset(['--hard', remoteRef]);
    } catch {
      // Unborn HEAD (no local commit yet): `reset --hard` cannot resolve HEAD,
      // so point the branch ref at the remote head first.
      try {
        await g.raw(['update-ref', `refs/heads/${this.ctx.branch}`, remoteRef]);
        await g.reset(['--hard', remoteRef]);
      } catch (err) {
        this.ctx.log.debug(`Fast-forward skipped: ${errMessage(err)}`);
      }
    }
  }

  async commitAndPush(message: string): Promise<string | null> {
    const g = this.client(this.ctx.workDir);
    await g.add(this.ctx.filePath);

    // Nothing staged for our file => identical content. Still push when HEAD
    // is not the fetched remote head: a previous run may have committed
    // without a successful push (e.g. credentials fixed afterwards).
    const staged = await g.diff(['--cached', '--name-only']);
    if (!staged.trim()) {
      const head = (await g.revparse(['HEAD']).catch(() => '')).trim();
      if (!head) return null;
      const remote = (await g.revparse([`origin/${this.ctx.branch}`]).catch(() => '')).trim();
      if (remote === head) return null;
      await g.push('origin', this.ctx.branch);
      return head;
    }

    const result = await g.commit(message);
    await g.push('origin', this.ctx.branch);
    return result.commit || null;
  }
}

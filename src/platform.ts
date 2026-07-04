import * as fs from 'node:fs';
import * as path from 'node:path';
import type {
  API,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
} from 'homebridge';
import { APIEvent } from 'homebridge';
import chokidar, { FSWatcher } from 'chokidar';

import { GitBackupService } from './git-backup.service';
import { GitEngine, GitEngineContext } from './git-engine';
import { IsomorphicGitEngine } from './isomorphic-git.engine';
import { SshGitEngine } from './ssh-git.engine';
import { AuthMethod, GitBackupConfig } from './interfaces';
import { PLATFORM_NAME } from './settings';

const DEFAULT_INTERVAL_MINUTES = 1440;
const MINIMUM_INTERVAL_MINUTES = 5;
const WATCHER_DEBOUNCE_MS = 5000;
const WATCHER_POLL_MS = 30000;
const SSH_KEY_FILENAME = '.git-backup-ssh-key';

export class GitBackupPlatform implements DynamicPlatformPlugin {
  private readonly cfg: GitBackupConfig;
  private service?: GitBackupService;
  private watcher?: FSWatcher;
  private pollTimer?: NodeJS.Timeout;
  private intervalTimer?: NodeJS.Timeout;
  private inFlight = false;
  private pending = false;
  private polling = false;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.cfg = config as GitBackupConfig;

    if (!this.validate()) return;

    this.api.on(APIEvent.DID_FINISH_LAUNCHING, () => {
      // Never let plugin startup take Homebridge down (e.g. EMFILE thrown
      // synchronously by fs.watch when the host is out of inotify instances).
      try {
        this.start();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.error(`${PLATFORM_NAME} failed to start (${msg}). Scheduled backups disabled.`);
      }
    });
    this.api.on(APIEvent.SHUTDOWN, () => this.stop());
  }

  configureAccessory(_accessory: PlatformAccessory): void {
    // No accessories - this is a service-only platform plugin.
  }

  private authMethod(): AuthMethod {
    return this.cfg.auth_method === 'ssh' ? 'ssh' : 'https';
  }

  private validate(): boolean {
    if (!this.cfg) {
      this.log.error(`${PLATFORM_NAME}: missing platform config block.`);
      return false;
    }
    if (!this.cfg.repository_url) {
      this.log.error(`${PLATFORM_NAME}: "repository_url" is required.`);
      return false;
    }

    if (this.authMethod() === 'ssh') {
      if (!this.cfg.ssh_private_key && !this.cfg.ssh_key_path) {
        this.log.error(`${PLATFORM_NAME}: SSH auth requires "ssh_private_key" or "ssh_key_path".`);
        return false;
      }
      if (/^https?:\/\//i.test(this.cfg.repository_url)) {
        this.log.warn(
          `${PLATFORM_NAME}: auth_method is "ssh" but repository_url looks like HTTPS. ` +
            'Use an SSH URL, e.g. git@github.com:you/homebridge-backups.git',
        );
      }
    } else {
      if (!this.cfg.git_token) {
        this.log.error(`${PLATFORM_NAME}: HTTPS auth requires "git_token".`);
        return false;
      }
      if (/^(git@|ssh:\/\/)/i.test(this.cfg.repository_url)) {
        this.log.warn(
          `${PLATFORM_NAME}: auth_method is "https" but repository_url looks like SSH. ` +
            'Use an HTTPS URL, e.g. https://github.com/you/homebridge-backups.git',
        );
      }
    }

    return true;
  }

  /** Resolve a private-key file path: use ssh_key_path, or materialize the inline key with 0600 perms. */
  private resolveSshKeyPath(): string {
    if (this.cfg.ssh_key_path) return this.cfg.ssh_key_path;

    const keyFile = path.join(this.api.user.storagePath(), SSH_KEY_FILENAME);
    let key = (this.cfg.ssh_private_key ?? '').replace(/\r\n/g, '\n');
    if (!key.endsWith('\n')) key += '\n'; // OpenSSH rejects keys without a trailing newline
    fs.writeFileSync(keyFile, key, { mode: 0o600 });
    fs.chmodSync(keyFile, 0o600); // enforce perms even if the file already existed
    return keyFile;
  }

  private start(): void {
    const branch = this.cfg.branch ?? 'main';
    const filePath = this.cfg.file_path ?? 'homebridge-config.json';
    const commitName = this.cfg.commit_name ?? 'Homebridge Git Backup';
    const commitEmail = this.cfg.commit_email ?? 'homebridge@localhost';

    const intervalMinutes = Math.max(
      MINIMUM_INTERVAL_MINUTES,
      this.cfg.backup_interval ?? DEFAULT_INTERVAL_MINUTES,
    );

    const workDir = path.join(this.api.user.storagePath(), 'git-backup-workdir');

    const ctx: GitEngineContext = {
      repositoryUrl: this.cfg.repository_url,
      branch,
      workDir,
      filePath,
      commitName,
      commitEmail,
      log: this.log,
    };

    let engine: GitEngine;
    if (this.authMethod() === 'ssh') {
      engine = new SshGitEngine(ctx, { keyPath: this.resolveSshKeyPath() });
      this.log.info(`${PLATFORM_NAME} using SSH (deployment key) auth.`);
    } else {
      engine = new IsomorphicGitEngine(ctx, {
        username: this.cfg.git_username ?? 'git',
        token: this.cfg.git_token ?? '',
      });
      this.log.info(`${PLATFORM_NAME} using HTTPS (token) auth.`);
    }

    this.service = new GitBackupService(engine, ctx);

    const configPath = this.api.user.configPath();

    void this.runBackup('startup');

    this.setupConfigWatch(configPath);

    this.intervalTimer = setInterval(
      () => void this.runBackup('scheduled'),
      intervalMinutes * 60 * 1000,
    );

    this.log.info(
      `${PLATFORM_NAME} watching ${configPath}; ` +
        `scheduled every ${intervalMinutes} minute(s).`,
    );
  }

  /**
   * Primary watcher: a single inotify watch on the storage directory, scoped to
   * config.json via `ignored`. Watching the directory (not the file path) lets us
   * survive Homebridge's atomic write+rename saves; `ignored` keeps the footprint
   * to one directory watch so we don't open an fs.watch per sibling file (EMFILE).
   */
  private setupConfigWatch(configPath: string): void {
    const configDir = path.dirname(configPath);
    const resolvedDir = path.resolve(configDir);
    const resolvedConfig = path.resolve(configPath);

    try {
      const watcher = chokidar.watch(configDir, {
        persistent: true,
        ignoreInitial: true,
        depth: 0,
        ignored: (entry: string): boolean => {
          const r = path.resolve(entry);
          return r !== resolvedDir && r !== resolvedConfig;
        },
        awaitWriteFinish: { stabilityThreshold: WATCHER_DEBOUNCE_MS, pollInterval: 100 },
      });
      this.watcher = watcher;
      this.wireWatcher(watcher, configPath);
    } catch (err) {
      // fs.watch throws EMFILE/ENOSPC *synchronously* when inotify_init fails;
      // chokidar propagates it out of watch() before any 'error' handler exists.
      const msg = err instanceof Error ? err.message : String(err);
      this.log.warn(
        `Could not start the inotify config watcher (${msg}). Falling back to polling.`,
      );
      this.fallBackToPolling(configPath);
    }
  }

  /**
   * Fallback watcher used when inotify is exhausted (EMFILE/ENOSPC): a bare
   * fs.stat interval loop. No chokidar, no inotify instances, no descriptors
   * held between ticks — nothing left that can fail under FD pressure. A stat
   * error on one tick (e.g. mid atomic-rename) is simply skipped.
   */
  private fallBackToPolling(configPath: string): void {
    if (this.polling) return; // already degraded; don't stack pollers
    this.polling = true;

    if (this.watcher) {
      this.watcher.close().catch(() => {});
      this.watcher = undefined;
    }

    let last: { mtimeMs: number; size: number } | undefined;
    this.pollTimer = setInterval(() => {
      fs.stat(configPath, (err, st) => {
        if (err) return; // transient (atomic rename in progress) — next tick catches up
        const changed =
          last !== undefined && (st.mtimeMs !== last.mtimeMs || st.size !== last.size);
        last = { mtimeMs: st.mtimeMs, size: st.size };
        if (changed) void this.runBackup('config change (poll)');
      });
    }, WATCHER_POLL_MS);

    this.log.info(
      `Now polling ${configPath} every ${Math.round(WATCHER_POLL_MS / 1000)}s for changes.`,
    );
  }

  private wireWatcher(watcher: FSWatcher, configPath: string): void {
    const configName = path.basename(configPath);
    const onConfigEvent = (changedPath: string): void => {
      if (path.basename(changedPath) === configName) {
        void this.runBackup('config change');
      }
    };
    watcher.on('add', onConfigEvent);
    watcher.on('change', onConfigEvent);
    watcher.on('error', (err: unknown) => {
      const code = (err as NodeJS.ErrnoException)?.code;
      const msg = err instanceof Error ? err.message : String(err);
      // inotify/FD exhaustion on the efficient watcher -> switch to polling once.
      if (!this.polling && (code === 'EMFILE' || code === 'ENOSPC')) {
        this.log.warn(
          `Config watcher hit ${code} — the host is out of inotify watches/instances. ` +
            'Falling back to polling config.json. For the efficient inotify watcher, raise ' +
            'fs.inotify.max_user_instances and fs.inotify.max_user_watches on the host.',
        );
        try {
          this.fallBackToPolling(configPath);
        } catch (fallbackErr) {
          const m = fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr);
          this.log.error(`Polling fallback failed (${m}). Relying on scheduled backups only.`);
        }
        return;
      }
      // Never fatal: a dead watcher just means we rely on scheduled backups.
      if (this.polling) {
        this.log.debug(`Watcher error after fallback (${msg}).`);
      } else {
        this.log.warn(`Config watcher error (${msg}). Continuing with scheduled backups.`);
      }
    });
  }

  private async runBackup(trigger: string): Promise<void> {
    if (!this.service) return;

    if (this.inFlight) {
      this.pending = true;
      this.log.debug(`Backup already running; coalescing trigger "${trigger}".`);
      return;
    }

    this.inFlight = true;
    try {
      this.log.debug(`Running backup (trigger: ${trigger}).`);
      await this.service.backup(this.api.user.configPath());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log.error(`Backup failed (${trigger}): ${msg}`);
    } finally {
      this.inFlight = false;
      if (this.pending) {
        this.pending = false;
        void this.runBackup('coalesced');
      }
    }
  }

  private stop(): void {
    this.log.info(`${PLATFORM_NAME} shutting down.`);
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    if (this.watcher) {
      this.watcher.close().catch(() => {});
      this.watcher = undefined;
    }
  }
}

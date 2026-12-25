import { Monty, type MontySession } from "@pydantic/monty";
import { MountDir } from "@pydantic/monty/node";
import { buildTypeCheckStubs, type WorkspaceMountMode } from "./bridge.ts";

export const MAX_SNAPSHOT_SLOTS = 10;
export const MAX_SNAPSHOT_TOTAL_BYTES = 16 * 1024 * 1024; // 16 MB

// Specific error classes to avoid false positives on user exception messages
export class SandboxTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SandboxTimeoutError";
  }
}

export class SandboxUserAbortError extends Error {
  constructor(message = "Execution aborted by user") {
    super(message);
    this.name = "SandboxUserAbortError";
  }
}

export class MontySessionManager {
  private montyPool: Monty | null = null;
  private montyPoolPromise: Promise<Monty> | null = null;
  private currentSession: MontySession | null = null;
  private readonly snapshots = new Map<string, Buffer>();
  private snapshotTotalBytes = 0;

  private workspaceMount: MountDir | null = null;
  private workspaceMountCwd: string | null = null;

  private readonly bridgeEnabled: boolean;
  private readonly mountMode: WorkspaceMountMode | null;

  constructor(opts: {
    bridgeEnabled: boolean;
    mountMode: WorkspaceMountMode | null;
  }) {
    this.bridgeEnabled = opts.bridgeEnabled;
    this.mountMode = opts.mountMode;
  }

  getWorkspaceMount(cwd: string): MountDir | undefined {
    if (!this.mountMode) return undefined;
    if (this.workspaceMount && this.workspaceMountCwd !== cwd) {
      this.closeWorkspaceMount();
    }
    if (!this.workspaceMount) {
      this.workspaceMount = new MountDir({
        hostPath: cwd,
        virtualPath: "/workspace",
        mode: this.mountMode,
      });
      this.workspaceMountCwd = cwd;
    }
    return this.workspaceMount;
  }

  closeWorkspaceMount(): void {
    if (this.workspaceMount) {
      try {
        this.workspaceMount.close();
      } catch {
        // Идемпотентное закрытие — ошибка не критична
      }
      this.workspaceMount = null;
      this.workspaceMountCwd = null;
    }
  }

  /** Ленивая инициализация пула воркеров с защитой от залипания rejected promise. */
  private async getMontyPool(): Promise<Monty> {
    if (this.montyPool) return this.montyPool;
    if (!this.montyPoolPromise) {
      this.montyPoolPromise = Monty.create({
        minProcesses: 1,
        requestTimeout: 35, // Watchdog с запасом выше максимального таймаута execute (30с)
        feedDurationLimitGrace: 1,
        streamAsyncCalls: true, // Конкурентный запуск async-вызовов бриджа (asyncio.gather за 1 round-trip)
      })
        .then((pool) => {
          this.montyPool = pool;
          return pool;
        })
        .catch((err) => {
          this.montyPoolPromise = null;
          throw err;
        });
    }
    return this.montyPoolPromise;
  }

  /** Мягкое закрытие сессии для здоровых воркеров (возврат в пул за ~3-5мс). */
  private async closeSessionGracefully(
    session: MontySession | null,
  ): Promise<void> {
    if (!session) return;
    try {
      await session.close();
    } catch {
      try {
        if (session.workerPid) {
          process.kill(session.workerPid, "SIGKILL");
        }
      } catch {
        // Процесс уже мог завершиться
      }
    }
  }

  /** Принудительное мгновенное уничтожение зависшего воркера. */
  private killHungWorker(
    workerPid: number | undefined,
    session: MontySession,
  ): void {
    if (workerPid) {
      try {
        process.kill(workerPid, "SIGKILL");
      } catch {
        // Процесс уже мог завершиться
      }
    }
    session.close().catch(() => {});
  }

  private async createFreshSession(): Promise<MontySession> {
    const pool = await this.getMontyPool();
    const stubs = buildTypeCheckStubs({ bridge: this.bridgeEnabled });
    return pool.checkout({
      typeCheck: true,
      typeCheckFormat: "concise",
      ...(stubs ? { typeCheckStubs: stubs } : {}),
      limits: {
        maxMemory: 128 * 1024 * 1024, // 128 МБ RAM
        maxFeedDurationSecs: 35,
        maxTotalSleepSecs: 300,
        maxSuspensions: 100_000,
      },
      osPolicy: {
        sleep: "system",
        sleepSystemMax: 5,
      },
    });
  }

  async getOrCreateSession(reset = false): Promise<MontySession> {
    if (reset && this.currentSession) {
      await this.closeSessionGracefully(this.currentSession);
      this.currentSession = null;
    }
    if (reset && this.mountMode === "overlay") {
      this.closeWorkspaceMount();
    }
    if (!this.currentSession) {
      this.currentSession = await this.createFreshSession();
    }
    return this.currentSession;
  }

  /** Обработка терминальной ошибки (таймаут, abort, crash, OOM): убивает воркер и сбрасывает overlay. */
  handleTerminalError(
    workerPid: number | undefined,
    session: MontySession,
  ): void {
    this.killHungWorker(workerPid, session);
    if (this.currentSession === session) {
      this.currentSession = null;
    }
    if (this.mountMode === "overlay") {
      this.closeWorkspaceMount();
    }
  }

  async resetSession(): Promise<void> {
    if (this.currentSession) {
      await this.closeSessionGracefully(this.currentSession);
      this.currentSession = null;
    }
    if (this.mountMode === "overlay") {
      this.closeWorkspaceMount();
    }
  }

  listSnapshotNames(): string[] {
    return Array.from(this.snapshots.keys());
  }

  async saveSnapshot(name: string): Promise<{ bytes: number } | null> {
    if (!this.currentSession) return null;
    const dump = await this.currentSession.dump();
    const prevBytes = this.snapshots.get(name)?.byteLength ?? 0;
    const isNewSlot = !this.snapshots.has(name);

    if (isNewSlot && this.snapshots.size >= MAX_SNAPSHOT_SLOTS) {
      throw new Error(
        `Snapshot limit reached (max ${MAX_SNAPSHOT_SLOTS} slots). Overwrite an existing slot or /pyreset.`,
      );
    }
    const nextTotal = this.snapshotTotalBytes - prevBytes + dump.byteLength;
    if (nextTotal > MAX_SNAPSHOT_TOTAL_BYTES) {
      throw new Error(
        `Snapshot memory budget exceeded (max ${Math.round(MAX_SNAPSHOT_TOTAL_BYTES / (1024 * 1024))} MB total).`,
      );
    }

    this.snapshots.set(name, dump);
    this.snapshotTotalBytes = nextTotal;
    return { bytes: dump.byteLength };
  }

  async restoreSnapshot(name: string): Promise<boolean> {
    const blob = this.snapshots.get(name);
    if (!blob) return false;
    const fresh = await this.createFreshSession();
    try {
      await fresh.loadSession(blob);
    } catch (err) {
      await this.closeSessionGracefully(fresh);
      throw err;
    }
    const prev = this.currentSession;
    this.currentSession = fresh;
    if (prev) {
      await this.closeSessionGracefully(prev);
    }
    return true;
  }

  async shutdown(): Promise<void> {
    this.snapshots.clear();
    this.snapshotTotalBytes = 0;
    if (this.currentSession) {
      await this.closeSessionGracefully(this.currentSession);
      this.currentSession = null;
    }
    this.closeWorkspaceMount();
    const pool =
      this.montyPool ||
      (this.montyPoolPromise
        ? await this.montyPoolPromise.catch(() => null)
        : null);
    if (pool) {
      try {
        await pool.close();
      } catch {
        // Пул уже закрыт или воркер умер
      }
      this.montyPool = null;
      this.montyPoolPromise = null;
    }
  }
}

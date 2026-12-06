import type { EventKind, EventPayload } from '../contracts/events.js';
import type { SubsystemContext } from '../contracts/subsystem.js';
import type {
  HarnessPlugin,
  SubstrateAttachment,
  SubstrateClient,
  SubstrateKey,
} from '../contracts/substrate-contract.js';
import { discoverTranscript, harnessRefFromTranscriptPath } from '../session/transcript-ref.js';
import {
  createSessionWithAdoption,
  transcriptSnapshot,
  verifyRelaunchLiveness,
  type RelaunchLivenessResult,
} from '../session/relaunch-liveness.js';
import {
  SessionTranscriptTailer,
  type SessionTranscriptActivity,
} from '../session/transcript-tailer.js';
import type { OmpSessionExitRecord } from '../session/omp-record-parser.js';
import {
  terminalCreateOptions,
  type SessionTerminalIdentity,
} from '../session/terminal-identity.js';

export interface StartWorkerMessage {
  readonly type: 'start';
  readonly session_id: string;
  readonly stream_id: string;
  readonly provider: string;
  readonly prompt: string;
  readonly cwd?: string;
  readonly resumeRef?: string;
  readonly storageDir?: string;
}

export interface TurnWorkerMessage {
  readonly type: 'turn';
  readonly stream_id: string;
  readonly prompt: string;
}

export interface StopWorkerMessage {
  readonly type: 'stop';
  readonly stream_id: string;
}

export interface WorkerEventMessage {
  readonly type: 'event';
  readonly stream_id: string;
  readonly event_type: EventKind;
  readonly payload: EventPayload;
}

export interface WorkerDoneMessage {
  readonly type: 'done';

  readonly stream_id: string;
}

export interface WorkerErrorMessage {
  readonly type: 'error';
  readonly stream_id: string;
  readonly message: string;
}

export type WorkerMessage = StartWorkerMessage | TurnWorkerMessage | StopWorkerMessage;
export type WorkerOutputMessage = WorkerEventMessage | WorkerDoneMessage | WorkerErrorMessage;
export interface PersistentSessionWorkerOptions {
  readonly substrate: SubstrateClient;
  readonly plugin: HarnessPlugin;
  readonly sessionId: string;
  readonly streamId: string;
  readonly provider: string;
  readonly substrateName: string;
  readonly storageDir: string;
  readonly transcriptPath: string;
  readonly harnessRef?: string;
  readonly cwd?: string;
  readonly model?: string;
  /** Opener terminal identity, forwarded to the substrate environ (#122). */
  readonly terminal?: SessionTerminalIdentity;
  readonly append: SubsystemContext['append'];
  readonly now?: () => number;
  readonly startAtEnd?: boolean;
  readonly initialTurn?: number;
  readonly initialOutputIndex?: number;
  readonly onSessionExit?: (record: OmpSessionExitRecord) => void;
  readonly onActivity?: (activity: SessionTranscriptActivity) => void;
}
export interface PersistentSessionStartResult {
  readonly transcriptPath: string;
  readonly harnessRef: string;
}
export class PersistentSessionWorker {
  public readonly sessionId: string;
  public readonly streamId: string;
  public readonly provider: string;
  public readonly substrateName: string;
  public readonly storageDir: string;
  private readonly substrate: SubstrateClient;
  private readonly plugin: HarnessPlugin;
  private readonly transcriptFallback: string;
  private readonly configuredHarnessRef: string | undefined;
  private readonly cwd: string | undefined;
  private readonly model: string | undefined;
  private readonly terminal: SessionTerminalIdentity | undefined;
  private readonly append: SubsystemContext['append'];
  private readonly now: (() => number) | undefined;
  private readonly startAtEnd: boolean;
  private readonly initialTurn: number;
  private readonly initialOutputIndex: number;
  private readonly onSessionExit: ((record: OmpSessionExitRecord) => void) | undefined;
  private readonly onActivity: ((activity: SessionTranscriptActivity) => void) | undefined;
  private attachment: SubstrateAttachment | undefined;
  private tailer: SessionTranscriptTailer | undefined;
  private started = false;
  private stopping = false;
  private busy = false;
  private nextTurn: number;
  private transcriptPath: string;
  private harnessRef: string;
  private launchTranscriptPath: string;
  private launchTranscriptSize = -1;
  private launchTranscriptMtimeMs = -1;
  public constructor(options: PersistentSessionWorkerOptions) {
    this.substrate = options.substrate;
    this.plugin = options.plugin;
    this.sessionId = options.sessionId;
    this.streamId = options.streamId;
    this.provider = options.provider;
    this.substrateName = options.substrateName;
    this.storageDir = options.storageDir;
    this.transcriptFallback = options.transcriptPath;
    this.configuredHarnessRef = options.harnessRef;
    this.cwd = options.cwd;
    this.model = options.model;
    this.terminal = options.terminal;
    this.append = options.append;
    this.now = options.now;
    this.startAtEnd = options.startAtEnd ?? false;
    this.initialTurn = options.initialTurn ?? 0;
    this.initialOutputIndex = options.initialOutputIndex ?? 0;
    this.onSessionExit = options.onSessionExit;
    this.onActivity = options.onActivity;
    this.nextTurn = this.initialTurn;
    this.transcriptPath = options.transcriptPath;
    this.harnessRef = options.harnessRef ?? options.sessionId;
    this.launchTranscriptPath = options.transcriptPath;
  }
  public get isBusy(): boolean {
    return this.busy;
  }
  public get isIdle(): boolean {
    return this.tailer?.isIdle ?? false;
  }
  public get lastActivityAt(): number {
    return this.tailer?.lastActivityAt ?? 0;
  }
  public get currentTurn(): number {
    return Math.max(this.nextTurn, this.tailer?.currentTurn ?? 0);
  }
  public get currentTranscriptPath(): string {
    return this.transcriptPath;
  }
  public get currentHarnessRef(): string {
    return this.harnessRef;
  }

  public async start(prompt?: string, resumeRef?: string): Promise<PersistentSessionStartResult> {
    if (this.started) throw new Error(`persistent session already started: ${this.sessionId}`);
    this.transcriptPath = await discoverTranscript(
      this.storageDir,
      this.transcriptFallback,
      this.transcriptPath,
    );
    this.harnessRef =
      harnessRefFromTranscriptPath(this.transcriptPath) ??
      this.configuredHarnessRef ??
      this.harnessRef;
    this.launchTranscriptPath = this.transcriptPath;
    const launchBaseline = await transcriptSnapshot(this.transcriptPath);
    this.launchTranscriptSize = launchBaseline?.size ?? -1;
    this.launchTranscriptMtimeMs = launchBaseline?.mtimeMs ?? -1;
    const launchResumeRef =
      resumeRef === undefined
        ? undefined
        : (harnessRefFromTranscriptPath(this.transcriptPath) ?? resumeRef);
    const created = await createSessionWithAdoption(
      this.substrate,
      this.substrateName,
      this.plugin.launchArgv({
        sessionId: this.sessionId,
        cwd: this.cwd ?? process.cwd(),
        ...(prompt === undefined ? {} : { prompt }),
        ...(launchResumeRef === undefined ? {} : { resumeRef: launchResumeRef }),
        ...(this.model === undefined ? {} : { model: this.model }),
        storageDir: this.storageDir,
        transcriptPath: this.transcriptPath,
      }),
      terminalCreateOptions(this.terminal ?? {}, this.cwd),
    );
    if (!created.live) throw new Error(`substrate session did not start: ${this.substrateName}`);
    this.busy = prompt !== undefined;
    await this.attachAndTail(false);
    return { transcriptPath: this.transcriptPath, harnessRef: this.harnessRef };
  }
  public async attachExisting(): Promise<PersistentSessionStartResult> {
    if (this.started) throw new Error(`persistent session already started: ${this.sessionId}`);
    await this.attachAndTail(true);
    return { transcriptPath: this.transcriptPath, harnessRef: this.harnessRef };
  }
  public async sendPrompt(prompt: string): Promise<number> {
    if (!this.started || this.stopping) throw new Error('persistent session is not live');
    const turn = this.busy
      ? Math.max(this.nextTurn, this.tailer?.currentTurn ?? 0)
      : Math.max(this.nextTurn, this.tailer?.currentTurn ?? 0) + 1;
    if (!this.busy) this.nextTurn = turn;
    this.busy = true;
    try {
      await this.inject(prompt);
    } catch (error) {
      this.busy = false;
      throw error;
    }
    return turn;
  }
  public async sendKeys(keys: readonly SubstrateKey[]): Promise<number> {
    if (!this.started || this.stopping) throw new Error('persistent session is not live');
    for (const key of keys) await this.substrate.sendKey(this.substrateName, key);
    return keys.length;
  }
  public async stop(): Promise<void> {
    await this.close(true);
  }
  public async shutdown(): Promise<void> {
    await this.close(false);
  }
  public async reap(): Promise<void> {
    await this.close(true);
  }
  public async cleanupAfterHarnessExit(): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.busy = false;
    await this.substrate.kill(this.substrateName).catch(() => undefined);
    await this.tailer?.stop().catch(() => undefined);
    this.tailer = undefined;
    await this.attachment?.detach().catch(() => undefined);
    this.attachment = undefined;
    this.started = false;
  }
  public flushTranscript(): Promise<void> {
    return this.tailer?.readAvailable() ?? Promise.resolve();
  }
  public verifyRelaunchLiveness(timeoutMs = 3_000): Promise<RelaunchLivenessResult> {
    return verifyRelaunchLiveness({
      substrate: this.substrate,
      substrateName: this.substrateName,
      transcriptPath: () => this.transcriptPath,
      baselinePath: this.launchTranscriptPath,
      baselineSize: this.launchTranscriptSize,
      baselineMtimeMs: this.launchTranscriptMtimeMs,
      timeoutMs,
    });
  }
  private async attachAndTail(startAtEnd: boolean): Promise<void> {
    this.transcriptPath = await discoverTranscript(
      this.storageDir,
      this.transcriptFallback,
      this.transcriptPath,
    );
    this.harnessRef =
      harnessRefFromTranscriptPath(this.transcriptPath) ??
      this.configuredHarnessRef ??
      this.harnessRef;
    this.attachment = await this.substrate.attach(this.substrateName);
    this.tailer = new SessionTranscriptTailer({
      transcriptPath: this.transcriptPath,
      sessionId: this.sessionId,
      streamId: this.streamId,
      plugin: this.plugin,
      append: this.append,
      ...(this.now === undefined ? {} : { now: this.now }),
      startAtEnd: startAtEnd || this.startAtEnd,
      initialTurn: this.initialTurn,
      initialOutputIndex: this.initialOutputIndex,
      onTranscriptPath: (transcriptPath) => {
        this.transcriptPath = transcriptPath;
        const derivedHarnessRef = harnessRefFromTranscriptPath(transcriptPath);
        if (derivedHarnessRef !== undefined) this.harnessRef = derivedHarnessRef;
      },
      onSessionExit: (record) => this.onSessionExit?.(record),
      onActivity: (activity) => {
        this.busy = !activity.idle;
        this.onActivity?.(activity);
      },
    });
    await this.tailer.start();
    if (startAtEnd || this.startAtEnd) await this.tailer.seedFromTranscriptTail();
    this.started = true;
  }
  private async inject(prompt: string): Promise<void> {
    for (const key of this.plugin.injectionRecipe.clearKeys) {
      await this.substrate.sendKey(this.substrateName, key);
    }
    if (prompt.length > 0) {
      await this.substrate.write(
        this.substrateName,
        new TextEncoder().encode(`\x1b[200~${prompt}\x1b[201~`),
      );
    }
    for (const key of this.plugin.injectionRecipe.submitKeys) {
      await this.substrate.sendKey(this.substrateName, key);
    }
  }
  private async close(kill: boolean): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.busy = false;
    await this.tailer?.stop();
    this.tailer = undefined;
    if (kill) await this.substrate.kill(this.substrateName);
    await this.attachment?.detach();
    this.attachment = undefined;
    this.started = false;
  }
}

export { startSessionWorker } from './session-fork-worker.js';

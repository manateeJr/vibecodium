import { randomUUID } from 'node:crypto';
import { fork as nodeFork } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { migrateSessionStorage, sessionStorageRootFromEnvironment } from './session-storage.js';
import { answerAskHandler, SESSION_ANSWER_ASK_COMMAND } from './answer-ask.js';
import { registerAttachLeases } from './session-attach-leases.js';
import { COMMAND_NAMES } from '../contracts/commands.js';
import type * as SessionCommands from '../contracts/commands.js';
import type { MachineSessionResolver } from '../machine-sessions/index.js';
import {
  hydrateExternalSession,
  resolveExternalSession,
  type ExternalResumeStorage,
} from './external-session-guard.js';
import type { EventEnvelope, SessionStateReason } from '../contracts/events.js';
import type { Subsystem, SubsystemContext } from '../contracts/subsystem.js';
import type { TurnWorkerMessage, WorkerOutputMessage } from '../server/session-worker.js';
import type {
  SubstrateAttachment,
  SubstrateClient,
  SubstrateSessionRecord,
  SubstrateSessionState,
} from '../contracts/substrate-contract.js';
import { projectSessionEvent, type SessionSummaryRecord } from './session-summary-projector.js';
import { AdmissionBudget, admissionConfigFromEnv } from './admission.js';
import { PersistentSessionManager } from './persistent-session-manager.js';
import { registerRecentSessions } from './recent-sessions.js';
import { pinSession } from './session-pinning.js';
import { archiveSession } from './session-archive.js';
import {
  errorMessage,
  forkSession,
  listSessions,
  sessionAttachInfo,
  sessionOpenArgs,
  sessionRenameArgs,
  sessionResumeArgs,
  sessionSendArgs,
  sessionStopArgs,
} from './session-helpers.js';
import type { SessionTable } from './session-table.js';
import { createPtySubscription, type PtySubscriptionHub } from './pty-subscriptions.js';
import { requireContext, requireSessionTable } from './session-context.js';
import { startPersistentSession } from './persistent-session-start.js';
import { stopAllSessions } from './session-shutdown.js';
import { startSession as spawnSession } from './worker-lifecycle.js';
import { applySessionSubstrateState } from './session-state.js';
import { isSubstrateSessionLive } from './relaunch-liveness.js';
import { attachReconciledRecord } from './session-attach-reconciler.js';
import { reconcileSubstrateSessions } from './substrate-reconciliation.js';
import { registerSessionProbes } from './substrate-probe.js';
import { SessionSendIdempotency } from './send-idempotency.js';
import type { SessionFork, SessionState } from './worker-lifecycle.js';
export const DEFAULT_SESSION_STORAGE_ROOT = sessionStorageRootFromEnvironment();
export interface SessionSubsystemOptions {
  readonly workerPath?: string;
  readonly fork?: SessionFork;
  readonly idFactory?: () => string;
  readonly admission?: AdmissionBudget;
  readonly sessionStorageRoot?: string;
  readonly substrate?: SubstrateClient;
  readonly sessionTable?: SessionTable;
  readonly idleTimeoutMs?: number;
  readonly reaperIntervalMs?: number;
  readonly now?: () => Date;
  readonly machineSessions?: MachineSessionResolver;
}
export class SessionSubsystem implements Subsystem {
  public readonly name = 'session';
  public readonly substrate: SubstrateClient | undefined;
  public readonly sessionTable: SessionTable | undefined;
  private readonly workerPath: string;
  private readonly forkProcess: SessionFork;
  private readonly idFactory: () => string;
  private readonly sessions = new Map<string, SessionState>();
  private readonly sessionRecords = new Map<string, SessionSummaryRecord>();
  private readonly sessionStorageDirs = new Map<string, string>();
  private readonly stoppedSessions = new Set<string>();
  private readonly substrateAttachments = new Map<string, SubstrateAttachment>();
  private persistentManager: PersistentSessionManager | undefined;
  private readonly reconciledSubstrateSessions = new Set<string>();
  private readonly machineSessions: MachineSessionResolver | undefined;
  private readonly sessionStorageRoot: string;
  private readonly admission: AdmissionBudget;
  private readonly sendIdempotency = new SessionSendIdempotency(() => this.now().getTime());
  private context: SubsystemContext | undefined;
  public subscribePty!: PtySubscriptionHub['subscribe'];
  private reconciliationPromise: Promise<void> | undefined;
  private readonly idleTimeoutMs: number | undefined;
  private readonly reaperIntervalMs: number | undefined;
  private readonly now: () => Date;
  public constructor(options: SessionSubsystemOptions = {}) {
    const forkWorkerUrl = new URL('../server/session-fork-worker.js', import.meta.url);
    this.workerPath = options.workerPath ?? fileURLToPath(forkWorkerUrl);
    this.forkProcess = options.fork ?? nodeFork;
    this.idFactory = options.idFactory ?? randomUUID;
    this.sessionStorageRoot = options.sessionStorageRoot ?? sessionStorageRootFromEnvironment();
    this.admission = options.admission ?? new AdmissionBudget(admissionConfigFromEnv());
    this.substrate = options.substrate;
    this.sessionTable = options.sessionTable;
    this.idleTimeoutMs = options.idleTimeoutMs;
    this.reaperIntervalMs = options.reaperIntervalMs;
    this.machineSessions = options.machineSessions;
    this.now = options.now ?? (() => new Date());
  }
  public register(context: SubsystemContext): void {
    if (this.context) throw new Error('session subsystem is already registered');
    this.context = context;
    this.subscribePty = createPtySubscription(this.substrate, this.sessionTable);
    registerSessionProbes(context, this.subscribePty, this.substrate, this.sessionTable);
    if (this.substrate) {
      this.persistentManager = new PersistentSessionManager({
        substrate: this.substrate,
        ...registerAttachLeases(context, this.sessionTable),
        sessionStorageRoot: this.sessionStorageRoot,
        sessionStorageDirs: this.sessionStorageDirs,
        append: context.append.bind(context),
        summaryFor: (sessionId) => this.sessionRecords.get(sessionId)?.summary,
        onStateChange: (sessionId, state, reason) =>
          this.emitSessionState(sessionId, state, reason),
        now: this.now,
        ...(this.idleTimeoutMs === undefined ? {} : { idleTimeoutMs: this.idleTimeoutMs }),
        ...(this.reaperIntervalMs === undefined ? {} : { reaperIntervalMs: this.reaperIntervalMs }),
      });
      this.persistentManager.startReaper();
    }
    context.registerProjector('session-summaries', (event) => this.projectEvent(event), 0);
    context.registerCommand(COMMAND_NAMES.sessionOpen, (command: unknown) => this.open(command));
    context.registerCommand(COMMAND_NAMES.sessionResume, (command: unknown) =>
      this.resume(command),
    );
    context.registerCommand(COMMAND_NAMES.sessionRename, (command: unknown) =>
      this.rename(command),
    );
    context.registerCommand(COMMAND_NAMES.sessionPin, (command: unknown) => this.pin(command));
    context.registerCommand(COMMAND_NAMES.sessionArchive, (command: unknown) =>
      this.archive(command),
    );
    context.registerCommand(COMMAND_NAMES.sessionSend, (command: unknown) => this.send(command));
    context.registerCommand(COMMAND_NAMES.sessionStop, (command: unknown) => this.stop(command));
    context.registerCommand(COMMAND_NAMES.sessionList, (command: unknown) => this.list(command));
    registerRecentSessions(context, this.sessionRecords, {
      substrate: this.substrate,
      sessionTable: this.sessionTable,
      reconciledSubstrateSessions: this.reconciledSubstrateSessions,
    });
    context.registerCommand(COMMAND_NAMES.sessionFork, (command: unknown) => this.fork(command));
    context.registerCommand(
      COMMAND_NAMES.sessionEnsureLive,
      (command: unknown) =>
        this.persistentManager?.ensureLiveCommand(command) ??
        Promise.reject(new Error('persistent substrate is not configured')),
    );
    context.registerCommand(
      COMMAND_NAMES.sessionSendKeys,
      (command: unknown) =>
        this.persistentManager?.sendKeysCommand(command) ??
        Promise.reject(new Error('persistent substrate is not configured')),
    );
    context.registerCommand(COMMAND_NAMES.sessionAttachInfo, (command: unknown) =>
      sessionAttachInfo(this.sessionTable, command, this.substrate?.socketDir),
    );
    const answerAsk = answerAskHandler(context, this.persistentManager);
    context.registerCommand(SESSION_ANSWER_ASK_COMMAND, answerAsk);
    void this.reconcile().catch(() => undefined);
  }
  public reconcile(): Promise<void> {
    if (!this.sessionTable) return Promise.resolve();
    if (this.reconciliationPromise) return this.reconciliationPromise;
    this.reconciliationPromise = this.reconcileRecords();
    return this.reconciliationPromise;
  }
  public saveSessionRecord(record: SubstrateSessionRecord): SubstrateSessionRecord {
    const table = requireSessionTable(this.sessionTable);
    const saved = table.upsert(record);
    applySessionSubstrateState(
      this.sessionRecords,
      record.sessionId,
      record.state,
      record.updatedAt,
    );
    return saved;
  }
  public updateSessionState(
    session_id: string,
    state: SubstrateSessionState,
    updatedAt?: string,
  ): SubstrateSessionRecord {
    const table = requireSessionTable(this.sessionTable);
    const record =
      updatedAt === undefined
        ? table.updateState(session_id, state)
        : table.updateState(session_id, state, updatedAt);
    applySessionSubstrateState(this.sessionRecords, session_id, state, record.updatedAt);
    return record;
  }
  public emitSessionState(
    session_id: string,
    state: SubstrateSessionState,
    reason: SessionStateReason,
  ): void {
    if (state === 'resumable' && this.sessionTable?.get(session_id)?.state === 'closed') return;
    const current = this.sessionRecords.get(session_id);
    const stream_id = current?.summary.stream_id ?? `session:${session_id}`;
    requireContext(this.context).append(stream_id, 'session_state', {
      session_id,
      state,
      reason,
    });
    if (this.sessionTable?.get(session_id) !== undefined) {
      this.updateSessionState(session_id, state);
    }
  }
  private async reconcileRecords(): Promise<void> {
    const substrate = this.substrate;
    const table = this.sessionTable;
    if (!table) return;
    await migrateSessionStorage(table, {
      storageRoot: this.sessionStorageRoot,
      now: this.now,
    });
    if (!substrate) return;
    await reconcileSubstrateSessions({
      table,
      substrate,
      sessionRecords: this.sessionRecords,
      sessionStorageRoot: this.sessionStorageRoot,
      sessionStorageDirs: this.sessionStorageDirs,
      now: this.now,
      reconcileRecord: (record) => this.reconcileRecord(record, substrate),
    });
  }
  private async reconcileRecord(
    record: SubstrateSessionRecord,
    substrate: SubstrateClient,
  ): Promise<void> {
    const live = await isSubstrateSessionLive(substrate, record.substrateName);
    if (!live) {
      this.reconciledSubstrateSessions.delete(record.sessionId);
      if (record.state !== 'closed')
        this.emitSessionState(record.sessionId, 'resumable', 'reconciled');
      return;
    }
    this.reconciledSubstrateSessions.add(record.sessionId);
    this.emitSessionState(record.sessionId, 'live', 'reconciled');
    await attachReconciledRecord(
      record,
      substrate,
      this.persistentManager,
      this.sessionStorageDirs,
      this.substrateAttachments,
      this.reconciledSubstrateSessions,
      this.emitSessionState.bind(this),
    );
  }
  public async open(command: unknown): Promise<SessionCommands.SessionOpenResult> {
    return this.startSession(sessionOpenArgs(command));
  }
  public async resume(command: unknown): Promise<SessionCommands.SessionResumeResult> {
    const args = sessionResumeArgs(command);
    const external = await resolveExternalSession(this.machineSessions, args.source, args.ref, () =>
      this.now().getTime(),
    );
    const resumeRef = external?.ref ?? args.ref;
    const cwd = args.cwd ?? external?.cwd;
    const result = await this.startSession(
      {
        provider: args.source,
        prompt: args.prompt,
        ...(cwd === undefined ? {} : { cwd }),
        ...(args.project === undefined ? {} : { project: args.project }),
        origin: args.origin ?? 'agent',
      },
      resumeRef,
      external === undefined
        ? undefined
        : { storageDir: path.dirname(external.path), transcriptPath: external.path },
    );
    if (external)
      hydrateExternalSession(
        this.sessionRecords,
        this.sessionTable,
        result.session_id,
        external,
        args.origin,
      );
    return result;
  }
  public list(command: unknown): SessionCommands.SessionListResult {
    return listSessions(this.sessionRecords, command);
  }
  public rename(command: unknown): { label: string } {
    const args = sessionRenameArgs(command);
    const record = this.sessionRecords.get(args.session_id);
    if (!record) throw new Error('session not found');
    const updatedAt = this.now().toISOString();
    if (this.sessionTable?.get(args.session_id) !== undefined) {
      this.sessionTable.rename(args.session_id, args.label, updatedAt);
    }
    record.summary = { ...record.summary, label: args.label, updated_at: updatedAt };
    return { label: args.label };
  }
  public pin(command: unknown): SessionCommands.SessionPinResult {
    return pinSession(this.sessionRecords, this.sessionTable, command);
  }
  public archive(command: unknown): SessionCommands.SessionArchiveResult {
    return archiveSession(this.sessionRecords, this.sessionTable, command);
  }
  public async fork(command: unknown): Promise<SessionCommands.SessionForkResult> {
    return forkSession(command, {
      context: requireContext(this.context),
      sessionRecords: this.sessionRecords,
      idFactory: this.idFactory,
      sessionStorageRoot: this.sessionStorageRoot,
      sessionStorageDirs: this.sessionStorageDirs,
      ...(this.machineSessions === undefined ? {} : { machineSessions: this.machineSessions }),
      ...(this.sessionTable === undefined ? {} : { sessionTable: this.sessionTable }),
      now: this.now,
    });
  }
  private startSession(
    args: SessionCommands.SessionOpenArgs,
    resumeRef?: string,
    resumeStorage?: ExternalResumeStorage,
  ): Promise<SessionCommands.SessionOpenResult> {
    if (this.persistentManager?.supports(args.provider)) {
      const active =
        [...this.sessions.values()].filter((state) => state.terminal === false).length +
        (this.persistentManager.activeCount ?? 0);
      return startPersistentSession({
        args,
        ...(resumeRef === undefined ? {} : { resumeRef }),
        ...(resumeStorage === undefined
          ? {}
          : {
              storageDir: resumeStorage.storageDir,
              transcriptPath: resumeStorage.transcriptPath,
            }),
        active,
        admission: this.admission,
        idFactory: this.idFactory,
        context: requireContext(this.context),
        manager: this.persistentManager,
        onStarted: (sessionId) => this.markSessionLive(sessionId),
      });
    }
    return spawnSession({
      args,
      ...(resumeRef === undefined ? {} : { resumeRef }),
      context: requireContext(this.context),
      active:
        [...this.sessions.values()].filter((state) => state.terminal === false).length +
        (this.persistentManager?.activeCount ?? 0),
      admission: this.admission,
      sessionStorageDirs: this.sessionStorageDirs,
      idFactory: this.idFactory,
      workerPath: this.workerPath,
      forkProcess: this.forkProcess,
      sessionStorageRoot: this.sessionStorageRoot,
      defaultSessionStorageRoot: sessionStorageRootFromEnvironment(),
      sessions: this.sessions,
      onSessionStarted: (session_id) => this.markSessionLive(session_id),
      onWorkerMessage: (state, message) => this.handleWorkerMessage(state, message),
      onWorkerError: (state, message, terminal) => this.failSession(state, message, terminal),
    });
  }
  public send(
    command: unknown,
  ): SessionCommands.SessionSendResult | Promise<SessionCommands.SessionSendResult> {
    const args = sessionSendArgs(command);
    return this.sendIdempotency.run(args.session_id, args.idempotency_key, () => {
      if (
        this.persistentManager?.has(args.session_id) ||
        this.sessionTable?.get(args.session_id)?.state === 'resumable'
      ) {
        const turn = this.persistentManager?.send(args.session_id, args.prompt);
        if (turn === undefined) throw new Error('persistent substrate is not configured');
        if (typeof turn === 'number') return { stream_id: `session:${args.session_id}`, turn };
        return turn.then((value) => ({ stream_id: `session:${args.session_id}`, turn: value }));
      }
      const state = this.sessions.get(args.session_id);
      if (!state || state.terminal) throw new Error('session not found');
      if (state.busy) throw new Error('session is busy');
      const turn = ++state.turn;
      requireContext(this.context).append(state.stream_id, 'session_input', {
        session_id: state.session_id,
        turn,
        text: args.prompt,
      });
      state.busy = true;
      const message: TurnWorkerMessage = {
        type: 'turn',
        stream_id: state.stream_id,
        prompt: args.prompt,
      };
      try {
        state.worker.send(message, (error) => {
          if (error) this.failSession(state, errorMessage(error));
        });
      } catch (error: unknown) {
        this.failSession(state, errorMessage(error));
      }
      return { stream_id: state.stream_id, turn };
    });
  }
  public async stop(command: unknown): Promise<SessionCommands.SessionStopResult> {
    const args = sessionStopArgs(command);
    const persistentRecord = this.sessionTable?.get(args.session_id);
    if (this.persistentManager?.has(args.session_id) || persistentRecord?.state === 'resumable') {
      const provider = persistentRecord?.provider ?? 'omp';
      requireContext(this.context).append(`session:${args.session_id}`, 'session_complete', {
        session_id: args.session_id,
        provider,
      });
      this.stoppedSessions.add(args.session_id);
      await this.persistentManager?.stop(args.session_id);
      if (this.sessionTable?.get(args.session_id) !== undefined) {
        this.sessionTable.updateState(args.session_id, 'closed');
      }
      return { stopped: true };
    }
    const state = this.sessions.get(args.session_id);
    if (!state || state.terminal) return { stopped: false };
    state.terminal = true;
    this.stoppedSessions.add(args.session_id);
    requireContext(this.context).append(state.stream_id, 'session_complete', {
      session_id: state.session_id,
      provider: state.provider,
    });
    try {
      state.worker.send({ type: 'stop', stream_id: state.stream_id });
    } catch {
      // Stopping is best effort; the terminal event is already durable.
    }
    if (state.worker.connected || !state.worker.killed) state.worker.kill();
    this.sessions.delete(args.session_id);
    return { stopped: true };
  }
  public stopAll(): void {
    stopAllSessions(
      this.sessionTable,
      this.sessions,
      (sessionId) => this.emitSessionState(sessionId, 'resumable', 'shutdown'),
      () => void this.persistentManager?.shutdown(),
    );
    this.substrate?.dispose?.();
  }
  private handleWorkerMessage(state: SessionState, message: WorkerOutputMessage): void {
    if (state.terminal || !message || message.stream_id !== state.stream_id) return;
    if (message.type === 'event') {
      requireContext(this.context).append(message.stream_id, message.event_type, message.payload);
      if (message.event_type === 'turn_complete') state.busy = false;
      return;
    }
    if (message.type === 'error') this.failSession(state, message.message);
  }
  private failSession(state: SessionState, message: string, terminal = false): void {
    if (state.terminal) return;
    requireContext(this.context).append(state.stream_id, 'verify_failed', {
      session_id: state.session_id,
      stage: 'session',
      error: message,
    });
    state.busy = false;
    if (terminal) {
      state.terminal = true;
      this.sessions.delete(state.session_id);
    }
  }
  public reapIdle(): Promise<readonly string[]> {
    return this.persistentManager?.runReaper() ?? Promise.resolve([]);
  }
  private projectEvent(event: EventEnvelope): void {
    projectSessionEvent(event, {
      records: this.sessionRecords,
      ...(this.sessionTable === undefined ? {} : { sessionTable: this.sessionTable }),
      sessionStartStatus: (sessionId) => this.sessionStartStatus(sessionId),
      isLive: (sessionId) =>
        (this.substrate === undefined && this.sessionTable === undefined) ||
        this.sessions.has(sessionId) ||
        this.persistentManager?.has(sessionId) === true ||
        this.reconciledSubstrateSessions.has(sessionId),
    });
  }
  private sessionStartStatus(session_id: string): SessionCommands.SessionSummary['status'] {
    if (this.substrate === undefined && this.sessionTable === undefined) return 'live';
    if (this.sessions.has(session_id) || this.persistentManager?.has(session_id) === true)
      return 'live';
    const state = this.sessionTable?.get(session_id)?.state;
    return state === 'live' ? 'live' : state === 'resumable' ? 'resumable' : 'stopped';
  }
  private markSessionLive(session_id: string): void {
    applySessionSubstrateState(this.sessionRecords, session_id, 'live', this.now().toISOString());
  }
}
export function createSessionSubsystem(options: SessionSubsystemOptions = {}): SessionSubsystem {
  return new SessionSubsystem(options);
}

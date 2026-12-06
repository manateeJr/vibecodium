import { cp, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type {
  SessionArchiveArgs,
  SessionAttachInfoArgs,
  SessionAttachInfoResult,
  SessionEnsureLiveArgs,
  SessionForkResult,
  SessionListArgs,
  SessionListResult,
  SessionOpenArgs,
  SessionPinArgs,
  SessionRenameArgs,
  SessionResumeArgs,
  SessionSendArgs,
  SessionSendKeysArgs,
  SessionStopArgs,
  SessionSummary,
} from '../contracts/commands.js';
import type {
  SessionAttachHeartbeatArgs,
  SessionAttachHeartbeatResult,
  SessionAttachReleaseArgs,
  SessionAttachReleaseResult,
} from '../contracts/session-commands.js';
import type { SessionAttachLeases } from './session-attach-leases.js';
import type { SubstrateKey } from '../contracts/substrate-contract.js';
import { abducoBinaryPath } from '../substrate/paths.js';
import type { SessionTable } from './session-table.js';
import type { MachineSessionResolver } from '../machine-sessions/index.js';
import type { SubsystemContext } from '../contracts/subsystem.js';
import type { SubstrateSessionRecord } from '../contracts/substrate-contract.js';

export async function copySessionStore(
  sourcePath: string,
  targetStorageDir: string,
): Promise<void> {
  let sourceStats;
  try {
    sourceStats = await stat(sourcePath);
  } catch {
    throw new Error(`session store not found at ${sourcePath}`);
  }
  if (sourceStats.isDirectory()) {
    await cp(sourcePath, targetStorageDir, { recursive: true, force: false, errorOnExist: true });
    return;
  }
  await mkdir(targetStorageDir);
  await cp(sourcePath, path.join(targetStorageDir, path.basename(sourcePath)), {
    force: false,
    errorOnExist: true,
  });
}

export function continueCommand(provider: string, session_id: string, storageDir: string): string {
  const quotedStorageDir = /^[A-Za-z0-9_./:-]+$/.test(storageDir)
    ? storageDir
    : `'${storageDir.replaceAll("'", "'\\''")}'`;
  if (provider === 'omp' || provider === 'claude') {
    return `${provider} --resume ${session_id} --session-dir ${quotedStorageDir}`;
  }
  if (provider === 'codex') return `codex resume ${session_id}`;
  return `${provider} --resume ${session_id} --session-dir ${quotedStorageDir}`;
}

export function sessionOpenArgs(command: unknown): SessionOpenArgs {
  const value = asRecord(command);
  if (!value || typeof value.provider !== 'string' || !value.provider.trim())
    throw new Error('provider is required');
  if (value.prompt !== undefined && typeof value.prompt !== 'string')
    throw new Error('prompt must be a string');
  if (value.cwd !== undefined && (typeof value.cwd !== 'string' || !value.cwd.trim()))
    throw new Error('cwd must be a non-empty string');
  if (value.project !== undefined && (typeof value.project !== 'string' || !value.project.trim()))
    throw new Error('project must be a non-empty string');
  if (value.model !== undefined && (typeof value.model !== 'string' || !value.model.trim()))
    throw new Error('model must be a non-empty string');
  if (value.origin !== undefined && value.origin !== 'operator' && value.origin !== 'agent')
    throw new Error('origin must be operator or agent');
  if (
    value.source !== undefined &&
    value.source !== 'pocket' &&
    value.source !== 'cli' &&
    value.source !== 'api'
  )
    throw new Error('source must be pocket, cli, or api');
  if (value.term !== undefined && (typeof value.term !== 'string' || !value.term.trim()))
    throw new Error('term must be a non-empty string');
  if (
    value.colorterm !== undefined &&
    (typeof value.colorterm !== 'string' || !value.colorterm.trim())
  )
    throw new Error('colorterm must be a non-empty string');
  if (value.lang !== undefined && (typeof value.lang !== 'string' || !value.lang.trim()))
    throw new Error('lang must be a non-empty string');
  if (
    value.cols !== undefined &&
    (typeof value.cols !== 'number' || !Number.isInteger(value.cols) || value.cols <= 0)
  )
    throw new Error('cols must be a positive integer');
  if (
    value.rows !== undefined &&
    (typeof value.rows !== 'number' || !Number.isInteger(value.rows) || value.rows <= 0)
  )
    throw new Error('rows must be a positive integer');
  return {
    provider: value.provider,
    ...(value.prompt === undefined ? {} : { prompt: value.prompt }),
    origin: value.origin === undefined ? 'agent' : value.origin,
    source: value.source === undefined ? 'api' : value.source,
    ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
    ...(value.project === undefined ? {} : { project: value.project }),
    ...(value.model === undefined ? {} : { model: value.model }),
    ...(value.term === undefined ? {} : { term: value.term }),
    ...(value.colorterm === undefined ? {} : { colorterm: value.colorterm }),
    ...(value.lang === undefined ? {} : { lang: value.lang }),
    ...(value.cols === undefined ? {} : { cols: value.cols }),
    ...(value.rows === undefined ? {} : { rows: value.rows }),
  };
}
export function sessionPinArgs(command: unknown): SessionPinArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim())
    throw new Error('session_id is required');
  if (typeof value.pinned !== 'boolean') throw new Error('pinned must be a boolean');
  return { session_id: value.session_id, pinned: value.pinned };
}

export function sessionArchiveArgs(command: unknown): SessionArchiveArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim())
    throw new Error('session_id is required');
  if (typeof value.archived !== 'boolean') throw new Error('archived must be a boolean');
  return { session_id: value.session_id, archived: value.archived };
}

export function sessionRenameArgs(command: unknown): SessionRenameArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim())
    throw new Error('session_id is required');
  if (typeof value.label !== 'string' || !value.label.trim()) throw new Error('label is required');
  return { session_id: value.session_id, label: value.label.trim() };
}

export function sessionResumeArgs(command: unknown): SessionResumeArgs {
  const value = asRecord(command);
  if (!value || (value.source !== 'omp' && value.source !== 'codex'))
    throw new Error('source must be omp or codex');
  if (typeof value.ref !== 'string' || !value.ref.trim()) throw new Error('ref is required');
  if (typeof value.prompt !== 'string') throw new Error('prompt is required');
  if (value.cwd !== undefined && (typeof value.cwd !== 'string' || !value.cwd.trim()))
    throw new Error('cwd must be a non-empty string');
  if (value.project !== undefined && (typeof value.project !== 'string' || !value.project.trim()))
    throw new Error('project must be a non-empty string');
  if (value.origin !== undefined && value.origin !== 'operator' && value.origin !== 'agent')
    throw new Error('origin must be operator or agent');
  return {
    source: value.source,
    ref: value.ref,
    prompt: value.prompt,
    origin: value.origin === undefined ? 'agent' : value.origin,
    ...(value.cwd === undefined ? {} : { cwd: value.cwd }),
    ...(value.project === undefined ? {} : { project: value.project }),
  };
}

export function sessionSendArgs(command: unknown): SessionSendArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim())
    throw new Error('session_id is required');
  if (typeof value.prompt !== 'string') throw new Error('prompt is required');
  if (value.idempotency_key !== undefined && typeof value.idempotency_key !== 'string')
    throw new Error('idempotency_key must be a string');
  return {
    session_id: value.session_id,
    prompt: value.prompt,
    ...(value.idempotency_key === undefined ? {} : { idempotency_key: value.idempotency_key }),
  };
}

export function sessionEnsureLiveArgs(command: unknown): SessionEnsureLiveArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  return { session_id: value.session_id };
}

export function sessionAttachInfoArgs(command: unknown): SessionAttachInfoArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  return { session_id: value.session_id };
}

export function sessionAttachInfo(
  table: SessionTable | undefined,
  command: unknown,
  socketDir?: string,
): SessionAttachInfoResult {
  const args = sessionAttachInfoArgs(command);
  if (!table) throw new Error('session table is not configured');
  const record = table.get(args.session_id);
  if (!record) throw new Error('session not found');
  return {
    substrate_name: record.substrateName,
    abduco_bin_path: abducoBinaryPath(),
    state: record.state,
    ...(socketDir === undefined ? {} : { socket_dir: socketDir }),
  };
}

export function sessionAttachHeartbeatArgs(command: unknown): SessionAttachHeartbeatArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  if (
    value.substrate_name !== undefined &&
    (typeof value.substrate_name !== 'string' || !value.substrate_name.trim())
  ) {
    throw new Error('substrate_name must be a non-empty string');
  }
  if (value.ttl_ms !== undefined && typeof value.ttl_ms !== 'number') {
    throw new Error('ttl_ms must be a number');
  }
  return {
    session_id: value.session_id,
    ...(value.substrate_name === undefined
      ? {}
      : { substrate_name: value.substrate_name as string }),
    ...(value.ttl_ms === undefined ? {} : { ttl_ms: value.ttl_ms as number }),
  };
}

export function sessionAttachHeartbeat(
  leases: SessionAttachLeases | undefined,
  table: SessionTable | undefined,
  command: unknown,
): SessionAttachHeartbeatResult {
  if (!leases) throw new Error('attach leases are not configured');
  const args = sessionAttachHeartbeatArgs(command);
  const record = table?.get(args.session_id);
  if (table && !record) throw new Error('session not found');
  const substrateName = args.substrate_name ?? record?.substrateName;
  if (!substrateName) throw new Error('substrate_name is required');
  return { lease_until_ms: leases.heartbeat(args.session_id, substrateName, args.ttl_ms) };
}

export function sessionAttachReleaseArgs(command: unknown): SessionAttachReleaseArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  return { session_id: value.session_id };
}

export function sessionAttachRelease(
  leases: SessionAttachLeases | undefined,
  command: unknown,
  nowMs: number = Date.now(),
): SessionAttachReleaseResult {
  if (!leases) throw new Error('attach leases are not configured');
  const args = sessionAttachReleaseArgs(command);
  const held = leases.isLeased(args.session_id, nowMs);
  leases.release(args.session_id);
  return { released: held };
}

export function sessionSendKeysArgs(command: unknown): SessionSendKeysArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  if (
    !Array.isArray(value.keys) ||
    value.keys.some(
      (key) =>
        key !== 'ctrl_u' &&
        key !== 'enter' &&
        key !== 'escape' &&
        key !== 'interrupt' &&
        key !== 'ctrl_l',
    )
  ) {
    throw new Error('keys must contain valid substrate keys');
  }
  return { session_id: value.session_id, keys: value.keys as SubstrateKey[] };
}

export function sessionStopArgs(command: unknown): SessionStopArgs {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim())
    throw new Error('session_id is required');
  return { session_id: value.session_id };
}

export function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
interface SessionRecordLike {
  readonly summary: SessionSummary;
  readonly startedSeq: number;
}

export interface ForkSessionOptions {
  readonly context: SubsystemContext;
  readonly sessionRecords: ReadonlyMap<string, SessionRecordLike>;
  readonly idFactory: () => string;
  readonly sessionStorageRoot: string;
  readonly sessionStorageDirs: Map<string, string>;
  readonly machineSessions?: MachineSessionResolver;
  readonly sessionTable?: SessionTable;
  readonly now?: () => Date;
}

export function listSessions(
  records: ReadonlyMap<string, SessionRecordLike>,
  command: unknown,
): SessionListResult {
  const value = command === undefined ? {} : asRecord(command);
  if (!value) throw new Error('session.list command must be an object');
  const project = value.project;
  if (project !== undefined && (typeof project !== 'string' || !project.trim())) {
    throw new Error('project must be a non-empty string');
  }
  const limitValue = value.limit;
  if (limitValue !== undefined && (!Number.isInteger(limitValue) || (limitValue as number) < 0)) {
    throw new Error('limit must be a non-negative integer');
  }
  const scopeValue = value.scope;
  if (scopeValue !== undefined && scopeValue !== 'active' && scopeValue !== 'archived') {
    throw new Error('scope must be active or archived');
  }
  const scope: 'active' | 'archived' = scopeValue === 'archived' ? 'archived' : 'active';
  const args: Required<Pick<SessionListArgs, 'limit' | 'scope'>> &
    Pick<SessionListArgs, 'project'> = {
    ...(project === undefined ? {} : { project }),
    limit: (limitValue as number | undefined) ?? 10,
    scope,
  };
  const sessions = [...records.values()]
    .filter((record) => args.project === undefined || record.summary.project === args.project)
    .filter((record) =>
      args.scope === 'archived'
        ? record.summary.archived === true
        : record.summary.archived !== true,
    )
    .sort((left, right) => {
      const leftStarted = left.summary.started_at
        ? Date.parse(left.summary.started_at)
        : Number.NaN;
      const rightStarted = right.summary.started_at
        ? Date.parse(right.summary.started_at)
        : Number.NaN;
      const leftTimestamp = Number.isFinite(leftStarted) ? leftStarted : 0;
      const rightTimestamp = Number.isFinite(rightStarted) ? rightStarted : 0;
      return rightTimestamp - leftTimestamp || right.startedSeq - left.startedSeq;
    })
    .slice(0, args.limit)
    .map((record) => ({ ...record.summary, archived: record.summary.archived === true }));
  return { sessions };
}

export async function forkSession(
  command: unknown,
  options: ForkSessionOptions,
): Promise<SessionForkResult> {
  const value = asRecord(command);
  if (!value || typeof value.session_id !== 'string' || !value.session_id.trim()) {
    throw new Error('session_id is required');
  }
  const session_id = value.session_id;
  const local = options.sessionRecords.get(session_id);
  const external = local ? undefined : await options.machineSessions?.resolve(session_id);
  if (!local && !external) throw new Error('session not found');
  if (external?.source === 'codex') throw new Error('codex fork not yet supported');
  const provider = local?.summary.provider ?? external?.source;
  if (!provider) throw new Error('session not found');
  const new_session_id = options.idFactory();
  if (
    !new_session_id.trim() ||
    new_session_id === session_id ||
    new_session_id.includes('/') ||
    new_session_id.includes('\\') ||
    options.sessionRecords.has(new_session_id) ||
    options.sessionTable?.get(new_session_id) !== undefined
  ) {
    throw new Error('forked session id is invalid or already exists');
  }
  const sourcePath = external
    ? external.path
    : await findSessionStorePath(
        options.sessionStorageDirs.get(session_id),
        options.sessionStorageRoot,
        session_id,
      );
  const targetStorageDir = path.join(options.sessionStorageRoot, new_session_id);
  await copySessionStore(sourcePath, targetStorageDir);
  options.sessionStorageDirs.set(new_session_id, targetStorageDir);
  const summary = local?.summary ?? {
    session_id,
    stream_id: `machine:${external!.source}:${external!.ref}`,
    provider,
    label: '',
    origin: 'agent' as const,
    status: 'stopped' as const,
    prompt: external!.title,
    started_at: external!.updated_at,
    updated_at: external!.updated_at,
    cwd: external!.cwd,
  };
  const now = (options.now ?? (() => new Date()))().toISOString();
  if (options.sessionTable && provider === 'omp') {
    const sourceRecord = options.sessionTable.get(session_id);
    const record: SubstrateSessionRecord = {
      sessionId: new_session_id,
      provider,
      harnessRef: external?.ref ?? sourceRecord?.harnessRef ?? session_id,
      substrateName: `substrate-${new_session_id}`,
      transcriptPath: path.join(targetStorageDir, 'session.jsonl'),
      storageDir: targetStorageDir,
      state: 'resumable',
      label: summary.label,
      origin: summary.origin,
      ...(summary.source === undefined ? {} : { source: summary.source }),
      updatedAt: now,
    };
    options.sessionTable.upsert(record);
  }
  const stream_id = `session:${new_session_id}`;
  options.context.append(stream_id, 'session_started', {
    session_id: new_session_id,
    provider,
    prompt: summary.prompt ?? '',
    origin: summary.origin,
    ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
    ...(summary.project === undefined ? {} : { project: summary.project }),
    ...(summary.source === undefined ? {} : { source: summary.source }),
  });
  options.context.append(stream_id, 'session_forked', {
    session_id: new_session_id,
    source_session_id: session_id,
    provider,
  });
  return {
    new_session_id,
    provider,
    continue_command: continueCommand(provider, new_session_id, targetStorageDir),
  };
}

export async function findSessionStorePath(
  knownPath: string | undefined,
  sessionStorageRoot: string,
  session_id: string,
): Promise<string> {
  const candidates = [
    knownPath,
    path.join(sessionStorageRoot, session_id),
    path.join(sessionStorageRoot, `${session_id}.jsonl`),
  ].filter((candidate): candidate is string => candidate !== undefined);
  for (const candidate of candidates) {
    try {
      await stat(candidate);
      return candidate;
    } catch {
      // Try the next provider storage shape.
    }
  }
  throw new Error(`session store not found for ${session_id}`);
}

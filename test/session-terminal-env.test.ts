import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import type { EventEnvelope, EventKind, EventPayload } from '../src/contracts/events.js';
import type { EventHandler, SubsystemContext } from '../src/contracts/subsystem.js';
import type {
  SubstrateAttachment,
  SubstrateClient,
  SubstrateCreateOptions,
  SubstrateKey,
  SubstrateOutputListener,
  SubstrateSessionInfo,
} from '../src/contracts/substrate-contract.js';
import type { SessionOpenArgs } from '../src/contracts/session-commands.js';
import type { VibecodiumClient } from '../src/client/index.js';
import { main } from '../src/cli.js';
import { openAndAttach, terminalIdentity } from '../src/cli-omp.js';
import { SessionSubsystem } from '../src/session/index.js';
import { sessionOpenArgs } from '../src/session/session-helpers.js';
import { SessionTable } from '../src/session/session-table.js';
import {
  AbducoSubstrateClient,
  DEFAULT_SUBSTRATE_COLORTERM,
  DEFAULT_SUBSTRATE_LANG,
  DEFAULT_SUBSTRATE_TERM,
} from '../src/substrate/index.js';
import { abducoBinaryPath } from '../src/substrate/paths.js';
import { createTestSocketDir } from './helpers/socket-dir.js';

class TestContext implements SubsystemContext {
  public readonly events: EventEnvelope[] = [];
  private readonly projectors = new Map<string, EventHandler>();
  private nextSequence = 1;

  public registerProjector(name: string, onEvent: EventHandler, from_seq = 0): void {
    this.projectors.set(name, onEvent);
    for (const event of this.events) if (event.seq > from_seq) onEvent(event);
  }

  public registerCommand(): void {}

  public registerListener(): void {}

  public subscribe(): () => void {
    return () => undefined;
  }

  public append<K extends EventKind>(stream_id: string, type: K, payload: EventPayload<K>): number {
    const event: EventEnvelope<K> = {
      stream_id,
      seq: this.nextSequence++,
      type,
      payload,
      ts: new Date(this.nextSequence * 1000).toISOString(),
    };
    this.events.push(event);
    for (const projector of this.projectors.values()) projector(event);
    return event.seq;
  }
}

class RecordingSubstrate implements SubstrateClient {
  public readonly created: Array<{
    name: string;
    argv: readonly string[];
    options: SubstrateCreateOptions | undefined;
  }> = [];
  public readonly liveNames = new Set<string>();

  public async createSession(
    name: string,
    argv: readonly string[],
    options?: SubstrateCreateOptions,
  ): Promise<SubstrateSessionInfo> {
    this.created.push({ name, argv, options });
    this.liveNames.add(name);
    return { name, live: true };
  }

  public async attach(name: string): Promise<SubstrateAttachment> {
    return { name, detach: async () => undefined };
  }

  public async write(name: string, bytes: Uint8Array): Promise<void> {
    void name;
    void bytes;
  }

  public async sendKey(name: string, key: SubstrateKey): Promise<void> {
    void name;
    void key;
  }

  public onOutput(listener: SubstrateOutputListener): () => void {
    void listener;
    return () => undefined;
  }

  public async isLive(name: string): Promise<boolean> {
    return this.liveNames.has(name);
  }

  public async kill(name: string): Promise<void> {
    this.liveNames.delete(name);
  }

  public async listSessions(): Promise<readonly SubstrateSessionInfo[]> {
    return [...this.liveNames].map((name) => ({ name, live: true }));
  }
}

test('session.open args pass terminal identity through and reject bad shapes', () => {
  assert.deepEqual(
    sessionOpenArgs({
      provider: 'omp',
      term: 'xterm-256color',
      colorterm: 'truecolor',
      lang: 'en_US.UTF-8',
      cols: 120,
      rows: 40,
    }),
    {
      provider: 'omp',
      origin: 'agent',
      source: 'api',
      term: 'xterm-256color',
      colorterm: 'truecolor',
      lang: 'en_US.UTF-8',
      cols: 120,
      rows: 40,
    },
  );
  assert.deepEqual(sessionOpenArgs({ provider: 'omp' }), {
    provider: 'omp',
    origin: 'agent',
    source: 'api',
  });
  assert.throws(() => sessionOpenArgs({ provider: 'omp', term: '' }), /term/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', term: 7 }), /term/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', colorterm: '' }), /colorterm/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', lang: '' }), /lang/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', cols: 0 }), /cols/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', cols: 80.5 }), /cols/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', cols: '80' }), /cols/);
  assert.throws(() => sessionOpenArgs({ provider: 'omp', rows: -1 }), /rows/);
});

test('terminalIdentity captures env and size, skipping blanks and bad sizes', () => {
  assert.deepEqual(
    terminalIdentity(
      { TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8' },
      120,
      40,
    ),
    { term: 'xterm-256color', colorterm: 'truecolor', lang: 'en_US.UTF-8', cols: 120, rows: 40 },
  );
  assert.deepEqual(terminalIdentity({}, undefined, undefined), {});
  assert.deepEqual(terminalIdentity({ TERM: '  ', COLORTERM: '', LANG: 'C' }, 0, -3), {
    lang: 'C',
  });
  assert.deepEqual(terminalIdentity({}, 80.5, Number.NaN), {});
});

test('open forwards terminal identity to the substrate create options', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-term-env-'));
  const table = new SessionTable({ filename: ':memory:' });
  const context = new TestContext();
  const substrate = new RecordingSubstrate();
  const subsystem = new SessionSubsystem({
    substrate,
    sessionTable: table,
    sessionStorageRoot: root,
    idFactory: () => 'term-env-session',
    reaperIntervalMs: 60_000,
  });
  subsystem.register(context);
  try {
    await subsystem.reconcile();
    const opened = await subsystem.open({
      provider: 'omp',
      prompt: 'hello',
      term: 'foot',
      colorterm: 'truecolor',
      lang: 'en_US.UTF-8',
      cols: 100,
      rows: 30,
    });
    assert.equal(opened.session_id, 'term-env-session');
    assert.equal(substrate.created.length, 1);
    assert.deepEqual(substrate.created[0]?.options, {
      env: { TERM: 'foot', COLORTERM: 'truecolor', LANG: 'en_US.UTF-8' },
      cols: 100,
      rows: 30,
    });
  } finally {
    subsystem.stopAll();
    table.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('open without terminal identity passes no create options', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-term-env-bare-'));
  const table = new SessionTable({ filename: ':memory:' });
  const context = new TestContext();
  const substrate = new RecordingSubstrate();
  const subsystem = new SessionSubsystem({
    substrate,
    sessionTable: table,
    sessionStorageRoot: root,
    idFactory: () => 'bare-session',
    reaperIntervalMs: 60_000,
  });
  subsystem.register(context);
  try {
    await subsystem.reconcile();
    await subsystem.open({ provider: 'omp', prompt: 'hello' });
    assert.equal(substrate.created.length, 1);
    assert.equal(substrate.created[0]?.options, undefined);
  } finally {
    subsystem.stopAll();
    table.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('openAndAttach forwards the invoking terminal identity to session.open', async () => {
  const seen: SessionOpenArgs[] = [];
  const client = {
    openSession: async (args: SessionOpenArgs) => {
      seen.push(args);
      return { session_id: 'cli-term', stream_id: 'session:cli-term' };
    },
    sessionAttachInfo: async () => ({
      substrate_name: 'substrate-cli-term',
      abduco_bin_path: '/bin/true',
      state: 'live' as const,
    }),
    sessionEnsureLive: async () => ({
      state: 'live' as const,
      substrate_name: 'substrate-cli-term',
    }),
  } as unknown as VibecodiumClient;
  const previousTerm = process.env.TERM;
  const previousColorterm = process.env.COLORTERM;
  const previousLang = process.env.LANG;
  const originalWrite = process.stdout.write;
  process.env.TERM = 'test-term-122';
  process.env.COLORTERM = 'test-color-122';
  process.env.LANG = 'test-lang-122';
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    await openAndAttach(client, '/tmp', () => ({ status: 0 }) as never);
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.term, 'test-term-122');
    assert.equal(seen[0]?.colorterm, 'test-color-122');
    assert.equal(seen[0]?.lang, 'test-lang-122');
  } finally {
    process.stdout.write = originalWrite;
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
    if (previousColorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = previousColorterm;
    if (previousLang === undefined) delete process.env.LANG;
    else process.env.LANG = previousLang;
  }
});

test('session open forwards the invoking terminal identity to session.open', async () => {
  const seen: SessionOpenArgs[] = [];
  const client = {
    openSession: async (args: SessionOpenArgs) => {
      seen.push(args);
      return { session_id: 'cli-term-2', stream_id: 'session:cli-term-2' };
    },
  } as unknown as VibecodiumClient;
  const previousTerm = process.env.TERM;
  const originalWrite = process.stdout.write;
  process.env.TERM = 'test-term-122-open';
  process.stdout.write = (() => true) as typeof process.stdout.write;
  try {
    await main(['session', 'open', '--provider', 'omp', '--prompt', 'hi'], { client });
    assert.equal(seen.length, 1);
    assert.equal(seen[0]?.provider, 'omp');
    assert.equal(seen[0]?.term, 'test-term-122-open');
  } finally {
    process.stdout.write = originalWrite;
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
  }
});

async function waitForFile(filePath: string, timeoutMs = 8000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const content = fs.readFileSync(filePath, 'utf8');
      if (content.length > 0) return content;
    } catch {
      // Not written yet.
    }
    await delay(50);
  }
  throw new Error(`timed out waiting for ${filePath}`);
}

function parseEnvDump(content: string): Map<string, string> {
  const entries = new Map<string, string>();
  for (const line of content.split('\n')) {
    const separator = line.indexOf('=');
    if (separator > 0) entries.set(line.slice(0, separator), line.slice(separator + 1));
  }
  return entries;
}

test('created sessions default TERM/COLORTERM/LANG when the service env lacks them', async (t) => {
  const binaryPath = abducoBinaryPath();
  if (!fs.existsSync(binaryPath)) {
    t.skip(`live substrate test skipped: ${binaryPath} is absent; run npm run setup:substrate`);
    return;
  }
  // The client snapshots process.env at construction like the systemd service
  // would, so simulate the bare service env by removing the vars outright.
  const previousTerm = process.env.TERM;
  const previousColorterm = process.env.COLORTERM;
  const previousLang = process.env.LANG;
  delete process.env.TERM;
  delete process.env.COLORTERM;
  delete process.env.LANG;
  const socket = createTestSocketDir();
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-term-default-'));
  const dumpPath = path.join(workdir, 'env.txt');
  const sessionName = `substrate-${randomUUID()}`;
  const client = new AbducoSubstrateClient({
    binaryPath,
    socketDir: socket.socketDir,
    operationTimeoutMs: 5000,
  });
  try {
    await client.createSession(sessionName, ['/bin/sh', '-c', `env > ${dumpPath}; sleep 30`]);
    const entries = parseEnvDump(await waitForFile(dumpPath));
    assert.equal(entries.get('TERM'), DEFAULT_SUBSTRATE_TERM);
    assert.equal(entries.get('COLORTERM'), DEFAULT_SUBSTRATE_COLORTERM);
    assert.equal(entries.get('LANG'), DEFAULT_SUBSTRATE_LANG);
  } finally {
    await client.kill(sessionName).catch(() => undefined);
    socket.dispose();
    fs.rmSync(workdir, { recursive: true, force: true });
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
    if (previousColorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = previousColorterm;
    if (previousLang === undefined) delete process.env.LANG;
    else process.env.LANG = previousLang;
  }
});

test('service env and opener overrides win over the TERM default', async (t) => {
  const binaryPath = abducoBinaryPath();
  if (!fs.existsSync(binaryPath)) {
    t.skip(`live substrate test skipped: ${binaryPath} is absent; run npm run setup:substrate`);
    return;
  }
  const socket = createTestSocketDir();
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-term-service-'));
  const serviceDump = path.join(workdir, 'service.txt');
  const overrideDump = path.join(workdir, 'override.txt');
  const baseName = randomUUID();
  const names = [`substrate-${baseName}-service`, `substrate-${baseName}-override`];
  const serviceClient = new AbducoSubstrateClient({
    binaryPath,
    socketDir: socket.socketDir,
    env: { TERM: 'service-term-122' },
    operationTimeoutMs: 5000,
  });
  try {
    await serviceClient.createSession(names[0]!, [
      '/bin/sh',
      '-c',
      `env > ${serviceDump}; sleep 30`,
    ]);
    await serviceClient.createSession(
      names[1]!,
      ['/bin/sh', '-c', `env > ${overrideDump}; sleep 30`],
      { env: { TERM: 'opener-term-122' } },
    );
    assert.equal(parseEnvDump(await waitForFile(serviceDump)).get('TERM'), 'service-term-122');
    assert.equal(parseEnvDump(await waitForFile(overrideDump)).get('TERM'), 'opener-term-122');
  } finally {
    await serviceClient.kill(names[0]!).catch(() => undefined);
    await serviceClient.kill(names[1]!).catch(() => undefined);
    socket.dispose();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

test('created sessions apply the opener size via resize', async (t) => {
  const binaryPath = abducoBinaryPath();
  if (!fs.existsSync(binaryPath)) {
    t.skip(`live substrate test skipped: ${binaryPath} is absent; run npm run setup:substrate`);
    return;
  }
  const socket = createTestSocketDir();
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecodium-term-size-'));
  const sizePath = path.join(workdir, 'size.txt');
  const sessionName = `substrate-${randomUUID()}`;
  const client = new AbducoSubstrateClient({
    binaryPath,
    socketDir: socket.socketDir,
    operationTimeoutMs: 5000,
  });
  try {
    // The resize is sent before createSession resolves; the sleep keeps the
    // size read ordered after it.
    await client.createSession(
      sessionName,
      ['/bin/sh', '-c', `sleep 2; stty size > ${sizePath}; sleep 30`],
      { cols: 137, rows: 41 },
    );
    assert.equal((await waitForFile(sizePath)).trim(), '41 137');
  } finally {
    await client.kill(sessionName).catch(() => undefined);
    socket.dispose();
    fs.rmSync(workdir, { recursive: true, force: true });
  }
});

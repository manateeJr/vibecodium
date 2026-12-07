import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import type { VibecodiumClient } from '../src/client/index.js';
import { attachSession, type AttachSpawner, type AttachSessionOptions } from '../src/cli-attach.js';
import {
  PULSE_RESTORE_DELAY_MS,
  PULSE_SETTLE_DELAY_MS,
  PULSE_TOGGLE_DELAY_MS,
  sendAttachResizePulse,
  type AttachResizePulseClient,
} from '../src/attach-resize-pulse.js';

const SESSION_ID = 'session-test';
const SUBSTRATE_NAME = 'substrate-test';

type ResizeCall = { readonly rows: number; readonly cols: number };

class FakeChild extends EventEmitter {
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
}

function asChildProcess(child: FakeChild): ChildProcess {
  return child as unknown as ChildProcess;
}

function fakeClient(sendKeysCalls: unknown[][]): VibecodiumClient {
  return {
    sessionAttachInfo: async () => ({
      substrate_name: SUBSTRATE_NAME,
      abduco_bin_path: '/tmp/abduco',
      state: 'live',
      socket_dir: '/run/vc-test',
    }),
    sessionEnsureLive: async () => ({ state: 'live', substrate_name: SUBSTRATE_NAME }),
    sessionSendKeys: async (...args: unknown[]) => {
      sendKeysCalls.push(args);
      return { sent: 1 };
    },
  } as unknown as VibecodiumClient;
}

test('attach never injects keystrokes for repaint (#124)', async () => {
  const sendKeysCalls: unknown[][] = [];
  const child = new FakeChild();
  const repaintCalls: { name: string; socketDir: string | undefined }[] = [];
  const options: AttachSessionOptions = {
    repaintAfterAttach: async (name, socketDir) => {
      repaintCalls.push({ name, socketDir });
      queueMicrotask(() => {
        child.exitCode = 0;
        child.emit('close', 0, null);
      });
    },
  };
  const spawn: AttachSpawner = () => asChildProcess(child);
  const originalExitCode = process.exitCode;
  try {
    await attachSession(fakeClient(sendKeysCalls), SESSION_ID, spawn, options);
  } finally {
    process.exitCode = originalExitCode;
  }
  assert.equal(sendKeysCalls.length, 0);
  assert.equal(repaintCalls.length, 1);
  assert.equal(repaintCalls[0]?.name, SUBSTRATE_NAME);
  assert.equal(repaintCalls[0]?.socketDir, '/run/vc-test');
});

test('resize pulse toggles cols-1 then restores the real size twice', async () => {
  const calls: ResizeCall[] = [];
  const sleeps: number[] = [];
  const client: AttachResizePulseClient = {
    sendResize: async (_name, rows, cols) => {
      calls.push({ rows, cols });
    },
  };
  const child = new FakeChild();
  await sendAttachResizePulse(client, SUBSTRATE_NAME, asChildProcess(child), {
    rows: 40,
    cols: 120,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  assert.deepEqual(calls, [
    { rows: 40, cols: 119 },
    { rows: 40, cols: 120 },
    { rows: 40, cols: 120 },
  ]);
  assert.deepEqual(sleeps, [PULSE_TOGGLE_DELAY_MS, PULSE_RESTORE_DELAY_MS, PULSE_SETTLE_DELAY_MS]);
});

test('resize pulse stops when the attached child exits early', async () => {
  const calls: ResizeCall[] = [];
  const client: AttachResizePulseClient = {
    sendResize: async (_name, rows, cols) => {
      calls.push({ rows, cols });
    },
  };
  const child = new FakeChild();
  await sendAttachResizePulse(client, SUBSTRATE_NAME, asChildProcess(child), {
    rows: 40,
    cols: 120,
    sleep: async () => {
      child.exitCode = 0;
    },
  });
  assert.equal(calls.length, 0);
});

test('resize pulse skips invalid terminal sizes', async () => {
  let calls = 0;
  const client: AttachResizePulseClient = {
    sendResize: async () => {
      calls += 1;
    },
  };
  const child = new FakeChild();
  for (const options of [
    { rows: 0, cols: 120 },
    { rows: 40, cols: 1 },
    { rows: Number.NaN, cols: 120 },
  ]) {
    await sendAttachResizePulse(client, SUBSTRATE_NAME, asChildProcess(child), {
      ...options,
      sleep: async () => undefined,
    });
  }
  assert.equal(calls, 0);
});

import type { ChildProcess } from 'node:child_process';

/**
 * Minimal surface the attach repaint needs: resize the substrate PTY and
 * observe whether the attached `abduco -a` child is still alive. Declared
 * locally so cli-attach stays decoupled from the concrete substrate client.
 */
export interface AttachResizePulseClient {
  sendResize(name: string, rows: number, cols: number): Promise<void>;
}

export interface AttachResizePulseChild {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}

export interface AttachResizePulseOptions {
  readonly rows: number;
  readonly cols: number;
  /** Delay before the toggle frame. Defaults to PULSE_TOGGLE_DELAY_MS. */
  readonly toggleDelayMs?: number;
  /** Delay between toggle and restore frames. Defaults to PULSE_RESTORE_DELAY_MS. */
  readonly restoreDelayMs?: number;
  /** Extra settle delay before the final restore. Defaults to PULSE_SETTLE_DELAY_MS. */
  readonly settleDelayMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

/** Delay after attach before the toggle frame, so `abduco -a` is connected. */
export const PULSE_TOGGLE_DELAY_MS = 50;
/** Gap between the toggle frame and the restore frame. */
export const PULSE_RESTORE_DELAY_MS = 80;
/** Extra settle delay before re-sending the real size for slow-starting TUIs. */
export const PULSE_SETTLE_DELAY_MS = 1000;

/**
 * Repaint a freshly attached fullscreen TUI without injecting keystrokes.
 *
 * Sends a resize toggle (cols−1, then the real size, then the real size again
 * after a settle delay) over a transient substrate connection. The vendored
 * abduco server applies TIOCSWINSZ only for the head client and always
 * broadcasts SIGWINCH, so the pulse nudges the hosted program to redraw while
 * the real attached client re-asserts the true size (server.c MSG_RESIZE,
 * client.c need_resize). Never touches the head client otherwise.
 */
export async function sendAttachResizePulse(
  client: AttachResizePulseClient,
  name: string,
  child: AttachResizePulseChild | ChildProcess,
  options: AttachResizePulseOptions,
): Promise<void> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const toggleDelayMs = options.toggleDelayMs ?? PULSE_TOGGLE_DELAY_MS;
  const restoreDelayMs = options.restoreDelayMs ?? PULSE_RESTORE_DELAY_MS;
  const settleDelayMs = options.settleDelayMs ?? PULSE_SETTLE_DELAY_MS;
  const { rows, cols } = options;
  if (!Number.isInteger(rows) || rows <= 0 || !Number.isInteger(cols) || cols <= 1) return;

  const alive = (): boolean => child.exitCode === null && child.signalCode === null;
  await sleep(toggleDelayMs);
  if (!alive()) return;
  await client.sendResize(name, rows, cols - 1).catch(() => undefined);
  if (!alive()) return;
  await sleep(restoreDelayMs);
  if (!alive()) return;
  await client.sendResize(name, rows, cols).catch(() => undefined);
  if (!alive()) return;
  await sleep(settleDelayMs);
  if (!alive()) return;
  await client.sendResize(name, rows, cols).catch(() => undefined);
}

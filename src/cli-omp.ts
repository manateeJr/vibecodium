import type { VibecodiumClient } from './client/index.js';
import type { SessionOpenArgs } from './contracts/session-commands.js';
import { attachSession, type AttachSpawner } from './cli-attach.js';

export type TerminalIdentity = Pick<
  SessionOpenArgs,
  'term' | 'colorterm' | 'lang' | 'cols' | 'rows'
>;

/**
 * Captures the invoking terminal's identity for the session.open request so a
 * session created from this tab is born with the right environ and pty size
 * (#122). Parameters default to the live process values; tests inject fakes.
 */
export function terminalIdentity(
  env: NodeJS.ProcessEnv = process.env,
  columns: number | undefined = process.stdout.columns,
  rows: number | undefined = process.stdout.rows,
): TerminalIdentity {
  const term = env.TERM?.trim();
  const colorterm = env.COLORTERM?.trim();
  const lang = env.LANG?.trim();
  return {
    ...(term === undefined || term.length === 0 ? {} : { term }),
    ...(colorterm === undefined || colorterm.length === 0 ? {} : { colorterm }),
    ...(lang === undefined || lang.length === 0 ? {} : { lang }),
    ...(columns === undefined || !Number.isInteger(columns) || columns <= 0
      ? {}
      : { cols: columns }),
    ...(rows === undefined || !Number.isInteger(rows) || rows <= 0 ? {} : { rows }),
  };
}

export async function runOmpCommand(
  client: VibecodiumClient,
  args: string[],
  spawnProcess: AttachSpawner,
): Promise<boolean> {
  let cwd = process.cwd();
  let model: string | undefined;
  let cwdProvided = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag !== '--model' && flag !== '--cwd') return false;
    const value = args[index + 1];
    if (value === undefined || value.length === 0 || value.startsWith('--')) return false;
    if (flag === '--model') {
      if (model !== undefined) return false;
      model = value;
    } else {
      if (cwdProvided) return false;
      cwd = value;
      cwdProvided = true;
    }
    index += 1;
  }
  await openAndAttach(client, cwd, spawnProcess, model, true);
  return true;
}

export async function runOpenCommand(
  client: VibecodiumClient,
  args: string[],
  spawnProcess: AttachSpawner,
): Promise<boolean> {
  if (args[0] === '--attach') {
    if (args.length > 2 || (args[1] !== undefined && args[1].startsWith('--'))) return false;
    await openAndAttach(client, args[1] ?? process.cwd(), spawnProcess, undefined, true);
    return true;
  }
  if (args.length !== 1 || !args[0]) return false;
  await openAndAttach(client, args[0], spawnProcess);
  return true;
}

export async function openAndAttach(
  client: VibecodiumClient,
  cwd: string,
  spawnProcess: AttachSpawner,
  model?: string,
  announce = false,
): Promise<void> {
  const result = await client.openSession({
    provider: 'omp',
    cwd,
    origin: 'operator',
    source: 'cli',
    ...(model === undefined ? {} : { model }),
    ...terminalIdentity(),
  });
  if (announce)
    process.stderr.write(
      `session ${result.session_id} — reattach with: vibecodium attach ${result.session_id}\n`,
    );
  await attachSession(client, result.session_id, spawnProcess);
}

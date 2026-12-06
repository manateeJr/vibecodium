import type { SubstrateCreateOptions } from '../contracts/substrate-contract.js';
import type { SessionOpenArgs } from '../contracts/session-commands.js';

/** Opener terminal identity carried on SessionOpenArgs, keyed by env name. */
export interface SessionTerminalIdentity {
  readonly term?: string;
  readonly colorterm?: string;
  readonly lang?: string;
  readonly cols?: number;
  readonly rows?: number;
}

/**
 * Builds the abduco create options for an opener's terminal identity (plus
 * cwd); undefined when there is nothing to pass (#122).
 */
export function terminalCreateOptions(
  identity: SessionTerminalIdentity,
  cwd?: string,
): SubstrateCreateOptions | undefined {
  const env: Record<string, string> = {};
  if (identity.term !== undefined) env.TERM = identity.term;
  if (identity.colorterm !== undefined) env.COLORTERM = identity.colorterm;
  if (identity.lang !== undefined) env.LANG = identity.lang;
  if (
    cwd === undefined &&
    Object.keys(env).length === 0 &&
    identity.cols === undefined &&
    identity.rows === undefined
  )
    return undefined;
  return {
    ...(cwd === undefined ? {} : { cwd }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(identity.cols === undefined ? {} : { cols: identity.cols }),
    ...(identity.rows === undefined ? {} : { rows: identity.rows }),
  };
}

/** Picks the terminal-identity fields off validated open args. */
export function terminalIdentityFromOpenArgs(args: SessionOpenArgs): SessionTerminalIdentity {
  return {
    ...(args.term === undefined ? {} : { term: args.term }),
    ...(args.colorterm === undefined ? {} : { colorterm: args.colorterm }),
    ...(args.lang === undefined ? {} : { lang: args.lang }),
    ...(args.cols === undefined ? {} : { cols: args.cols }),
    ...(args.rows === undefined ? {} : { rows: args.rows }),
  };
}

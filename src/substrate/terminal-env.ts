/**
 * Terminal identity fallback for sessions created from env-less paths (the
 * systemd service carries no TERM/COLORTERM/LANG). Ptyxis/VTE is the only
 * client, so xterm-256color is the correct assumption (#122).
 */
export const DEFAULT_SUBSTRATE_TERM = 'xterm-256color';
export const DEFAULT_SUBSTRATE_COLORTERM = 'truecolor';
export const DEFAULT_SUBSTRATE_LANG = 'en_US.UTF-8';

/**
 * Fills TERM/COLORTERM/LANG on an already-merged (service + opener) environ so
 * the hosted TUI never renders with an unknown terminal. Mutates in place.
 */
export function applyTerminalEnvDefaults(environment: NodeJS.ProcessEnv): void {
  if (!environment.TERM) environment.TERM = DEFAULT_SUBSTRATE_TERM;
  if (!environment.COLORTERM) environment.COLORTERM = DEFAULT_SUBSTRATE_COLORTERM;
  if (!environment.LANG) environment.LANG = DEFAULT_SUBSTRATE_LANG;
}

/**
 * Pins the invoking-terminal identity captured by open/omp paths (#122) so
 * session.open assertions stay deterministic regardless of the runner env.
 * Returns a restore function for the test's finally block.
 */
export function stubTerminalIdentity(): () => void {
  const previousTerm = process.env.TERM;
  const previousColorterm = process.env.COLORTERM;
  const previousLang = process.env.LANG;
  process.env.TERM = 'cli-test-term';
  process.env.COLORTERM = 'cli-test-colorterm';
  process.env.LANG = 'cli-test-lang';
  return () => {
    if (previousTerm === undefined) delete process.env.TERM;
    else process.env.TERM = previousTerm;
    if (previousColorterm === undefined) delete process.env.COLORTERM;
    else process.env.COLORTERM = previousColorterm;
    if (previousLang === undefined) delete process.env.LANG;
    else process.env.LANG = previousLang;
  };
}

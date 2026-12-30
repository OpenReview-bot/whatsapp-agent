/**
 * Run a command capturing its console lines instead of printing them.
 * Restores console.log/error even when the command throws. Lives in
 * its own module so the no-console lint override stays scoped to CLI
 * surface files.
 */
export async function captureConsoleLines(run: () => Promise<void>): Promise<string[]> {
  const lines: string[] = [];
  const originalLog = console.log;
  const originalError = console.error;
  const capture = (...parts: unknown[]): void => {
    lines.push(parts.map((part) => (typeof part === 'string' ? part : JSON.stringify(part))).join(' '));
  };
  console.log = capture;
  console.error = capture;
  try {
    await run();
  } finally {
    console.log = originalLog;
    console.error = originalError;
  }
  return lines;
}

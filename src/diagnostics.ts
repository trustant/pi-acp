/**
 * Diagnostic events on stderr (stdout carries the ACP protocol). TruACP copies
 * them, redacted and timestamped, to Trustant's truacp.err, which explains why
 * a run stopped (trustant/trustant#338). Never pass prompts or replies here.
 */
export type DiagnosticFields = Record<string, unknown>

export function diagnostic(event: string, fields: DiagnosticFields = {}): void {
  const text = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ` ${key}=${typeof value === 'number' ? value : JSON.stringify(value)}`)
    .join('')
  writeLine(`[pi-acp] ${event}${text}`)
}

export function piStderrLine(line: string): void {
  if (line.trim()) writeLine(`[pi] ${line}`)
}

function writeLine(line: string): void {
  try {
    process.stderr.write(`${line}\n`)
  } catch {
    // The client is gone; there is nobody left to tell.
  }
}

/** Log a crash without changing it: Node still prints the stack and exits. */
export function installProcessDiagnostics(): void {
  process.on('uncaughtExceptionMonitor', (error, origin) => {
    diagnostic('crash', { origin, error: String(error) })
  })
  process.stderr.on('error', () => {})
}

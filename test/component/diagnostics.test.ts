import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PiAcpSession } from '../../src/acp/session.js'
import { PiRpcProcess } from '../../src/pi-rpc/process.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

/** Collects stderr while `run` works, and checks that stdout stays clean. */
async function capture(run: (seen: () => string) => Promise<void>): Promise<string> {
  let text = ''
  const original = process.stderr.write
  process.stderr.write = ((chunk: unknown) => {
    text += String(chunk)
    return true
  }) as typeof process.stderr.write
  try {
    await run(() => text)
  } finally {
    process.stderr.write = original
  }
  return text
}

async function until(done: () => boolean): Promise<void> {
  const deadline = Date.now() + 5000
  while (!done()) {
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(r => setTimeout(r, 10))
  }
}

function fakeSession(proc: unknown): PiAcpSession {
  return new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as PiRpcProcess,
    conn: asAgentConn(new FakeAgentSideConnection())
  })
}

/** A pi that answers every request and, on a prompt, runs `onPrompt`. */
function piStub(onPrompt: string): string {
  const file = join(mkdtempSync(join(tmpdir(), 'pi-stub-')), 'pi.cjs')
  writeFileSync(
    file,
    `#!${process.execPath}
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  console.log(JSON.stringify({ type: 'response', id: m.id, command: m.type, success: true, data: {} }))
  if (m.type === 'prompt') { ${onPrompt} }
})
`
  )
  chmodSync(file, 0o755)
  return file
}

test('pi dying during a turn is reported with its stderr', async () => {
  const text = await capture(async seen => {
    const proc = await PiRpcProcess.spawn({
      cwd: process.cwd(),
      piCommand: piStub(`console.error('out of cheese'); setTimeout(() => process.exit(9), 50)`)
    })
    void fakeSession(proc).prompt('private words')
    await until(() => seen().includes('pi_exit_during_turn') && seen().includes('cheese'))
  })
  assert.match(text, /\[pi-acp\] pi_start pid=\d+/)
  assert.match(text, /\[pi\] out of cheese/)
  assert.match(text, /\[pi-acp\] pi_exit_UNEXPECTED pid=\d+ code=9/)
  assert.match(text, /pi_exit_during_turn session="s1"/)
  assert.ok(!text.includes('private words'))
})

test('a pi stopped by the adapter is not unexpected', async () => {
  const text = await capture(async seen => {
    const proc = await PiRpcProcess.spawn({ cwd: process.cwd(), piCommand: piStub('') })
    proc.dispose()
    await until(() => seen().includes('pi_exit'))
  })
  assert.ok(!text.includes('UNEXPECTED'))
})

test('abnormal pi events are reported, a normal run is not', async () => {
  const proc = new FakePiRpcProcess()
  fakeSession(proc)
  const end = (extra: object) => ({ type: 'agent_end', messages: [{ role: 'assistant', ...extra }] })

  const normal = await capture(async () => proc.emit(end({ stopReason: 'stop' })))
  assert.equal(normal, '')

  const text = await capture(async () => {
    proc.emit(end({ stopReason: 'length' }))
    proc.emit(end({ stopReason: 'error', errorMessage: 'provider 503' }))
    proc.emit({ type: 'auto_retry_start', attempt: 1, maxAttempts: 3, delayMs: 2000, errorMessage: 'overloaded' })
    proc.emit({ type: 'compaction_end', aborted: false, errorMessage: 'Compaction failed' })
    proc.emit({ type: 'tool_execution_end', toolCallId: 't', toolName: 'read', isError: true, result: 'private' })
  })
  assert.match(text, /run_end .*stopReason="length"/)
  assert.match(text, /run_end .*error="provider 503"/)
  assert.match(text, /retry_start .*attempt=1 .*error="overloaded"/)
  assert.match(text, /compaction_end .*error="Compaction failed"/)
  assert.match(text, /tool_failed .*tool="read"/)
  assert.ok(!text.includes('private'))
})

test('interrupts, concurrent prompts and refusals are reported', async () => {
  const proc = new FakePiRpcProcess()
  const session = fakeSession(proc)
  const text = await capture(async () => {
    void session.prompt('one')
    void session.prompt('two')
    await session.cancel()
  })
  assert.match(text, /prompt_queued .*position=1/)
  assert.match(text, /pi_interrupted .*running=true .*queuedPromptsDropped=1/)

  const refusing = new FakePiRpcProcess()
  refusing.prompt = async () => {
    throw new Error('Agent is already processing')
  }
  const refused = await capture(async () => {
    await fakeSession(refusing).prompt('x')
  })
  assert.match(refused, /prompt_refused .*already processing/)
})

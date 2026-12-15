import test from 'node:test'
import assert from 'node:assert/strict'
import { PiAcpSession, resetPiCapabilitiesForTest } from '../../src/acp/session.js'
import { FakeAgentSideConnection, FakePiRpcProcess, asAgentConn } from '../helpers/fakes.js'

// trustant/trustant#315: a prompt must stay open until pi's whole run is over
// (retries, compaction), and a failed run must not read as end_turn.

function makeSession() {
  const conn = new FakeAgentSideConnection()
  const proc = new FakePiRpcProcess()
  const session = new PiAcpSession({
    sessionId: 's1',
    cwd: process.cwd(),
    mcpServers: [],
    proc: proc as any,
    conn: asAgentConn(conn),
    fileCommands: []
  })
  return { conn, proc, session }
}

async function settledWithin<T>(p: Promise<T>, ms = 50): Promise<T | 'pending'> {
  return Promise.race([p, new Promise<'pending'>(r => setTimeout(() => r('pending'), ms))])
}

const ok = [{ role: 'assistant', stopReason: 'stop' }]
const failed = [{ role: 'assistant', stopReason: 'error', errorMessage: '429 rate limited' }]

test('agent_end with willRetry keeps the prompt open until the retried run ends', async () => {
  resetPiCapabilitiesForTest()
  const { proc, session } = makeSession()
  const turn = session.prompt('one')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'agent_end', messages: failed, willRetry: true })
  assert.equal(await settledWithin(turn), 'pending')

  proc.emit({ type: 'agent_start' })
  proc.emit({ type: 'agent_end', messages: ok, willRetry: false })
  assert.equal(await turn, 'end_turn')
})

test('once pi is known to emit agent_settled, the prompt ends there, not at agent_end', async () => {
  resetPiCapabilitiesForTest()
  const { proc, session } = makeSession()

  const first = session.prompt('one')
  proc.emit({ type: 'agent_end', messages: ok, willRetry: false })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await first, 'end_turn')

  const second = session.prompt('two')
  proc.emit({ type: 'agent_end', messages: ok, willRetry: false })
  // A threshold compaction runs after agent_end and before the settle.
  proc.emit({ type: 'compaction_start', reason: 'threshold' })
  assert.equal(await settledWithin(second), 'pending')
  proc.emit({ type: 'compaction_end', reason: 'threshold', willRetry: false })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await second, 'end_turn')
})

test('a late settle of a run finished at agent_end does not end the next queued prompt', async () => {
  resetPiCapabilitiesForTest()
  const { proc, session } = makeSession()

  const first = session.prompt('one')
  const second = session.prompt('two')
  proc.emit({ type: 'agent_end', messages: ok, willRetry: false })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await first, 'end_turn')

  // Let finishTurn start the queued prompt.
  await new Promise(r => setTimeout(r, 0))
  assert.equal(proc.prompts.length, 2)
  assert.equal(await settledWithin(second), 'pending')

  proc.emit({ type: 'agent_end', messages: ok, willRetry: false })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await second, 'end_turn')
})

test('a run that ends on a provider error resolves as error with its message', async () => {
  resetPiCapabilitiesForTest()
  const { proc, session } = makeSession()
  const turn = session.prompt('one')
  proc.emit({ type: 'agent_end', messages: failed, willRetry: false })
  proc.emit({ type: 'agent_settled' })
  assert.equal(await turn, 'error')
  assert.equal(session.takeLastError(), '429 rate limited')
  assert.equal(session.takeLastError(), null)
})

test('compaction_start is shown as compacting activity', async () => {
  resetPiCapabilitiesForTest()
  const { conn, proc, session } = makeSession()
  void session.prompt('one')
  proc.emit({ type: 'compaction_start', reason: 'overflow' })
  await new Promise(r => setTimeout(r, 0))
  const states = conn.updates.map(u => (u.update as any)?._meta?.piAcp?.activity?.state).filter(Boolean)
  assert.ok(states.includes('compacting'), `activity states: ${states.join(',')}`)
})

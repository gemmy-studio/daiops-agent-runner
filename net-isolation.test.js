/** 셸의 네트워크를 뗄지 정하는 규칙(net-isolation.js). 실제로 떼는 것은 net-isolation.live.test.js 가 리눅스에서 본다 */
import { describe, it, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  beginTurnIsolation,
  onEgressPolicyChange,
  planNetwork,
  setOpenShellStopper,
  prepareSocketPath,
  setNetIsolationAvailable,
  setEgressRoute,
  setEgressRefresh,
  netIsolationState,
  _resetNetIsolationForTest,
} from './net-isolation.js'

const route = (enforcing) => ({ port: 1234, socketPath: '/run/x.sock', isEnforcing: () => enforcing })

describe('planNetwork', () => {
  beforeEach(() => _resetNetIsolationForTest())

  it('차단하지 않는 AI 팀원의 셸은 떼지 않는다', async () => {
    setNetIsolationAvailable(true)
    setEgressRoute(route(false))
    assert.deepEqual(await planNetwork(undefined), { isolate: false })
    assert.deepEqual(await planNetwork('something-new'), { isolate: false })
  })

  it('앱이 보내지 않아도 프록시가 차단 중이면 뗀다', async () => {
    setNetIsolationAvailable(true)
    setEgressRoute(route(true))
    assert.deepEqual(await planNetwork(undefined), { isolate: true, route: { port: 1234, socketPath: '/run/x.sock' } })
    assert.equal(netIsolationState().isolated, 1)
  })

  it('뗄 수 없는 곳: required 는 명령을 거절하고, preferred 와 매니저가 켠 차단은 그대로 돌린다', async () => {
    setEgressRoute(route(true))
    const required = await planNetwork('required')
    assert.equal(required.isolate, false)
    assert.match(required.refusal, /company database/)
    assert.deepEqual(await planNetwork('preferred'), { isolate: false })
    assert.deepEqual(await planNetwork(undefined), { isolate: false })
  })

  it('허용 목록을 받지 못했으면 한 번 더 받아 보고, 그래도 없으면 떼어서 띄운다', async () => {
    setNetIsolationAvailable(true)
    let calls = 0
    setEgressRefresh(async () => { calls++ })
    const now = 1_000_000
    assert.deepEqual(await planNetwork('required', now), { isolate: true, route: null })
    assert.deepEqual(await planNetwork('required', now + 1_000), { isolate: true, route: null })
    assert.equal(calls, 1)
    await planNetwork('required', now + 16_000)
    assert.equal(calls, 2)
  })

  it('다시 받아 차단이 켜지면 프록시 길을 준다', async () => {
    setNetIsolationAvailable(true)
    setEgressRefresh(async () => setEgressRoute(route(true)))
    assert.deepEqual(await planNetwork('required', 1_000_000), { isolate: true, route: { port: 1234, socketPath: '/run/x.sock' } })
  })

  it('다시 받기가 실패해도 떼어서 띄운다', async () => {
    setNetIsolationAvailable(true)
    setEgressRefresh(async () => { throw new Error('down') })
    assert.equal((await planNetwork('required', 1_000_000)).isolate, true)
  })

  it('명령 여럿이 한꺼번에 와도 한 번만 받는다', async () => {
    setNetIsolationAvailable(true)
    let calls = 0
    setEgressRefresh(() => new Promise((resolve) => { calls++; setTimeout(resolve, 20) }))
    await Promise.all([1, 2, 3].map(() => planNetwork('required', 1_000_000)))
    assert.equal(calls, 1)
  })
})

describe('떼기 시작하는 순간', () => {
  let stops
  beforeEach(() => {
    _resetNetIsolationForTest()
    stops = 0
    setOpenShellStopper(async () => ++stops)
  })

  it('요구하는 턴이 시작되면 열린 셸을 한 번 끝내고, 그 전에 시작한 턴의 명령도 떼어서 띄운다', async () => {
    setNetIsolationAvailable(true)
    await beginTurnIsolation('required')
    await beginTurnIsolation('required')
    assert.equal(stops, 1)
    assert.equal((await planNetwork(undefined)).isolate, true)
  })

  it('명령은 열린 셸이 끝난 뒤에 뜬다', async () => {
    setNetIsolationAvailable(true)
    setEgressRoute(route(true))
    const order = []
    setOpenShellStopper(() => new Promise((resolve) => setTimeout(() => { order.push('끝냄'); resolve(1) }, 20)))
    void beginTurnIsolation('required')
    await planNetwork('required')
    order.push('띄움')
    assert.deepEqual(order, ['끝냄', '띄움'])
  })

  it('허용 목록이 차단으로 바뀌어도 끝낸다. 풀렸다가 다시 켜지면 또 끝낸다', async () => {
    setNetIsolationAvailable(true)
    let enforcing = true
    setEgressRoute({ port: 1, socketPath: '/x', isEnforcing: () => enforcing })
    await onEgressPolicyChange(true)
    await onEgressPolicyChange(true)
    assert.equal(stops, 1)
    enforcing = false
    await onEgressPolicyChange(false)
    assert.deepEqual(await planNetwork(undefined), { isolate: false })
    enforcing = true
    await onEgressPolicyChange(true)
    assert.equal(stops, 2)
  })

  it('뗄 수 없는 곳: required 면 열린 셸을 끝내고 거절한다. preferred 와 매니저가 켠 차단은 셸을 그대로 둔다', async () => {
    setEgressRoute(route(true))
    await beginTurnIsolation('preferred')
    await onEgressPolicyChange(true)
    assert.equal(stops, 0)
    await beginTurnIsolation('required')
    await onEgressPolicyChange(true)
    assert.equal(stops, 1)
    assert.equal(netIsolationState().refused, true)
    assert.match((await planNetwork(undefined)).refusal, /company database/)
  })

  it('DB 연결을 끊어 차단이 풀리면 거절 표시와 앞선 턴의 단계를 지운다', async () => {
    setEgressRoute(route(false))
    await beginTurnIsolation('required')
    await onEgressPolicyChange(false)
    assert.equal(netIsolationState().refused, false)
    assert.deepEqual(await planNetwork(undefined), { isolate: false })
  })

  it('끝내지 못했으면 다음 턴에 다시 한다. 명령은 멈추지 않는다', async () => {
    setNetIsolationAvailable(true)
    setOpenShellStopper(async () => { stops++; throw new Error('남음') })
    await beginTurnIsolation('required')
    assert.equal((await planNetwork('required')).isolate, true)
    await beginTurnIsolation('required')
    assert.equal(stops, 2)
  })
})

describe('prepareSocketPath', () => {
  it('폴더를 만들고 남은 소켓을 지운다', () => {
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'net-iso-')), 'run')
    const socket = prepareSocketPath(dir)
    assert.equal(fs.statSync(dir).mode & 0o777, 0o700)
    fs.writeFileSync(socket, 'old')
    assert.equal(prepareSocketPath(dir), socket)
    assert.equal(fs.existsSync(socket), false)
  })
})

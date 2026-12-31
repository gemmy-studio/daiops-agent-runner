/** 네트워크가 열린 셸 끝내기(open-network-shells.js). /proc 를 흉내 낸 폴더로 본다. 진짜 셸은 net-isolation.live.test.js 가 본다 */
import { describe, it, beforeEach, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openNetworkShells, stopOpenNetworkShells } from './open-network-shells.js'

const RUNNER = { net: 'net:[1]', pid: 'pid:[1]' }
let proc
beforeEach(() => {
  proc = mkdtempSync(path.join(os.tmpdir(), 'proc-'))
  add('self', { nspid: '10' })
  add(10, { nspid: '10' })
})
afterEach(() => rmSync(proc, { recursive: true, force: true }))

function add(pid, { net = RUNNER.net, ns = RUNNER.pid, nspid, state = 'S' }) {
  const dir = path.join(proc, String(pid))
  mkdirSync(path.join(dir, 'ns'), { recursive: true })
  if (net) symlinkSync(net, path.join(dir, 'ns', 'net'))
  if (ns) symlinkSync(ns, path.join(dir, 'ns', 'pid'))
  writeFileSync(path.join(dir, 'status'), `Name:\tx\n${nspid ? `NSpid:\t${nspid}\n` : ''}Threads:\t1\n`)
  writeFileSync(path.join(dir, 'stat'), `${pid} (a) b) ${state} 1 1 1`)
}
const remove = (pid) => rmSync(path.join(proc, String(pid)), { recursive: true, force: true })

describe('openNetworkShells', () => {
  it('감싼 셸 가운데 네트워크가 러너와 같은 것만 찾는다', () => {
    add(20, { nspid: '20 1', ns: 'pid:[2]' }) // 열린 셸
    add(21, { nspid: '21 2', ns: 'pid:[2]' }) // 그 자식
    add(30, { nspid: '30 1', ns: 'pid:[3]', net: 'net:[9]' }) // 뗀 셸
    add(40, { nspid: '40' }) // 감싸지 않은 프로그램
    assert.deepEqual(openNetworkShells(proc).sort(), [20, 21])
  })

  it('NSpid 줄이 없는 커널에서는 pid 이름공간으로 가른다', () => {
    remove('self')
    add('self', {})
    add(20, { ns: 'pid:[2]' })
    add(30, { ns: 'pid:[3]', net: 'net:[9]' })
    add(40, {})
    assert.deepEqual(openNetworkShells(proc), [20])
  })

  it('네트워크를 읽지 못하게 감춘 것은 열린 것으로 보고, 이미 끝난 것은 뺀다', () => {
    add(20, { nspid: '20 1', net: null, ns: null })
    add(21, { nspid: '21 1', net: null, ns: null, state: 'Z' })
    assert.deepEqual(openNetworkShells(proc), [20])
  })

  it('/proc 가 없으면 없다', () => {
    assert.deepEqual(openNetworkShells(path.join(proc, 'none')), [])
  })
})

describe('stopOpenNetworkShells', () => {
  it('먼저 끝내 달라고 하고, 듣지 않으면 강제로 끝낸다', async () => {
    add(20, { nspid: '20 1' })
    add(21, { nspid: '21 1' })
    const sent = []
    const kill = (pid, signal) => { sent.push(`${pid} ${signal}`); if (pid === 20 || signal === 'SIGKILL') remove(pid) }
    assert.equal(await stopOpenNetworkShells({ procRoot: proc, kill, graceMs: 100 }), 2)
    assert.deepEqual(sent.sort(), ['20 SIGTERM', '21 SIGKILL', '21 SIGTERM'])
  })

  it('끝내는 사이에 새로 생긴 것도 끝낸다', async () => {
    add(20, { nspid: '20 1' })
    const kill = (pid, signal) => {
      if (pid === 20 && signal === 'SIGTERM') { remove(20); add(22, { nspid: '22 1' }) }
      if (signal === 'SIGKILL') remove(pid)
    }
    await stopOpenNetworkShells({ procRoot: proc, kill, graceMs: 100 })
    assert.deepEqual(openNetworkShells(proc), [])
  })

  it('끝내지 못하면 실패로 알린다', async () => {
    add(20, { nspid: '20 1' })
    await assert.rejects(stopOpenNetworkShells({ procRoot: proc, kill: () => {}, graceMs: 0 }), /끝나지 않음/)
  })
})

import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import {
  EGRESS_HOST_NOT_ALLOWED,
  buildEgressPolicy,
  egressBlockPayload,
  isHostAllowed,
  normalizePattern,
} from './egress-policy.js'
import { CertManager } from './cert-manager.js'
import { InjectionProxy } from './injection-proxy.js'

describe('egress-policy (ADR 42 2단계)', () => {
  it('패턴: 호스트 이름만 받고 포트, 경로, 스킴, 가운데 와일드카드는 버린다', () => {
    assert.equal(normalizePattern(' Registry.NPMjs.org. '), 'registry.npmjs.org')
    assert.equal(normalizePattern('*.vercel.app'), '*.vercel.app')
    for (const bad of ['https://a.com', 'a.com:443', 'a.com/x', 'a.*.com', '*', 'com', '..a.com', '-a.com', '']) {
      assert.equal(normalizePattern(bad), null, bad)
    }
  })

  it('정확한 호스트와 하위 호스트 와일드카드. *.x.com 은 x.com 자체를 허용하지 않는다', () => {
    const p = buildEgressPolicy({ mode: 'enforce', allowHosts: ['pypi.org', '*.gemmy-studio.vercel.app'] })
    assert.equal(isHostAllowed(p, 'PYPI.org'), true)
    assert.equal(isHostAllowed(p, 'files.pypi.org'), false)
    assert.equal(isHostAllowed(p, 'daiops-abc-gemmy-studio.vercel.app'), false)
    assert.equal(isHostAllowed(p, 'x.gemmy-studio.vercel.app'), true)
    assert.equal(isHostAllowed(p, 'gemmy-studio.vercel.app'), false)
    assert.equal(isHostAllowed(p, 'evil-gemmy-studio.vercel.app.attacker.com'), false)
  })

  it('샌드박스 안쪽 주소는 늘 허용', () => {
    const p = buildEgressPolicy({ mode: 'enforce', allowHosts: [] })
    for (const h of ['localhost', '127.0.0.1', '::1']) assert.equal(isHostAllowed(p, h), true)
  })

  it('정책이 없거나 모드가 낯설면 관측만(막지 않음)', () => {
    assert.equal(egressBlockPayload(buildEgressPolicy(null), 'httpbin.org'), null)
    assert.equal(egressBlockPayload(buildEgressPolicy({ mode: 'block', allowHosts: [] }), 'httpbin.org'), null)
    assert.equal(egressBlockPayload(buildEgressPolicy({ mode: 'observe', allowHosts: [] }), 'httpbin.org'), null)
  })

  it('enforce 에서 목록 밖이면 사유를 담은 본문', () => {
    const body = JSON.parse(egressBlockPayload(buildEgressPolicy({ mode: 'enforce', allowHosts: ['pypi.org'] }), 'httpbin.org'))
    assert.equal(body.error, EGRESS_HOST_NOT_ALLOWED)
    assert.equal(body.host, 'httpbin.org')
    assert.match(body.message, /매니저/)
  })
})

/** 프록시에 plain http 절대 주소 요청을 보낸다(차단은 업스트림 연결 전에 일어나 없는 호스트로도 시험된다) */
function getThroughProxy(proxyPort, url) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxyPort, method: 'GET', path: url, headers: { host: new URL(url).host } })
    req.on('error', reject)
    req.on('response', (res) => {
      let data = ''
      res.on('data', (d) => (data += d))
      res.on('end', () => resolve({ status: res.statusCode, body: data }))
    })
    req.end()
  })
}

describe('InjectionProxy + 허용 목록', () => {
  let dir, proxy, port
  const seen = []
  before(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'egress-'))
    proxy = new InjectionProxy({
      injectionMap: new Map(),
      certManager: new CertManager({ baseDir: dir }),
      observer: { record: (host, opts) => seen.push({ host, blocked: !!opts?.blocked }) },
    })
    port = (await proxy.start(0)).port
  })
  after(async () => {
    await proxy.stop()
    await rm(dir, { recursive: true, force: true })
  })

  it('enforce: 목록 밖 호스트는 업스트림에 닿기 전에 403, 관측에는 blocked 로 남는다', async () => {
    proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: ['pypi.org'] })
    const res = await getThroughProxy(port, 'http://not-allowed.invalid/x')
    assert.equal(res.status, 403)
    assert.equal(JSON.parse(res.body).error, EGRESS_HOST_NOT_ALLOWED)
    assert.deepEqual(seen.at(-1), { host: 'not-allowed.invalid', blocked: true })
  })

  it('observe: 막지 않고 업스트림으로 보낸다(없는 호스트라 502)', async () => {
    proxy.updateEgressPolicy({ mode: 'observe', allowHosts: [] })
    const res = await getThroughProxy(port, 'http://not-allowed.invalid/x')
    assert.equal(res.status, 502)
    assert.deepEqual(seen.at(-1), { host: 'not-allowed.invalid', blocked: false })
  })
})

/** 네트워크를 뗀 셸이 쓰는 문(InjectionProxy.startIsolated)과 셸 안의 중계(shell-relay.js). 네트워크를 떼는 것 없이 볼 수 있는 부분이다 */
import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import tls from 'node:tls'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'

import { startInjectionBroker } from './bootstrap.js'
import { CertManager } from './cert-manager.js'
import { SHELL_RELAY } from '../net-isolation.js'

let dir, broker, upstream, socketPath, upstreamHits

before(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'iso-'))
  socketPath = path.join(dir, 'p.sock')
  upstreamHits = []
  upstream = http.createServer((req, res) => { upstreamHits.push(req.url); res.end('업스트림') })
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r))
  broker = await startInjectionBroker({ secrets: [], certManager: new CertManager({ baseDir: dir }), isolatedSocket: socketPath })
})
after(async () => {
  await broker.proxy.stop()
  await new Promise((r) => upstream.close(r))
  await rm(dir, { recursive: true, force: true })
})

const get = (options) => new Promise((resolve, reject) => {
  http.get({ agent: false, ...options }, (res) => {
    let body = ''
    res.on('data', (d) => (body += d))
    res.on('end', () => resolve({ status: res.statusCode, body }))
  }).on('error', reject)
})
const viaSocket = (url) => get({ socketPath, path: url })
const upstreamUrl = (p) => `http://localhost:${upstream.address().port}${p}`

describe('네트워크를 뗀 셸이 쓰는 문', () => {
  it('허용 목록을 받기 전에는 모두 막는다. 떼지 않은 셸은 지금처럼 나간다', async () => {
    for (const policy of [null, { mode: 'observe', allowHosts: ['ok.example.com'] }]) {
      broker.proxy.updateEgressPolicy(policy)
      const blocked = await viaSocket('http://ok.example.com/')
      assert.equal(blocked.status, 403)
      assert.equal(JSON.parse(blocked.body).error, 'egress_policy_pending')
    }
    assert.equal((await get({ host: '127.0.0.1', port: broker.proxyPort, path: upstreamUrl('/open') })).status, 200)
    assert.deepEqual(upstreamHits.splice(0), ['/open'])
  })

  it('차단 중에는 허용한 곳만 나간다', async () => {
    broker.proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: ['ok.example.com'] })
    const blocked = await viaSocket('http://evil.example.com/')
    assert.equal(blocked.status, 403)
    assert.equal(JSON.parse(blocked.body).error, 'egress_host_not_allowed')
    // 이 이름은 없다. 403 이 아니라 502 면 프록시가 접속을 시도했다는 뜻이다
    assert.equal((await viaSocket('http://ok.example.com/')).status, 502)
  })

  it('러너 쪽 localhost 로는 이어 주지 않는다. 허용 목록에 적혀 있어도 같다', async () => {
    broker.proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: ['localhost', '127.0.0.1'] })
    const port = upstream.address().port
    for (const host of ['localhost', 'LOCALHOST', 'localhost.', '127.0.0.1', '[::1]', '127.1', '0.0.0.0', '2130706433']) {
      const r = await viaSocket(`http://${host}:${port}/loop`)
      assert.equal(r.status, 403, host)
      assert.equal(JSON.parse(r.body).error, 'egress_host_not_allowed', host)
    }
    assert.deepEqual(upstreamHits, [])
    assert.equal((await get({ host: '127.0.0.1', port: broker.proxyPort, path: upstreamUrl('/open') })).status, 200)
    assert.deepEqual(upstreamHits.splice(0), ['/open'])
  })

  it('https 도 허용 목록을 받기 전에는 막는다', async () => {
    broker.proxy.updateEgressPolicy(null)
    const answer = await new Promise((resolve, reject) => {
      const req = http.request({ socketPath, method: 'CONNECT', path: 'example.com:443' })
      req.on('error', reject)
      req.on('connect', (_res, socket) => {
        // 인증서는 cert-manager.test.js 가 본다. 여기서는 막는지만 본다
        const t = tls.connect({ socket, servername: 'example.com', rejectUnauthorized: false }, () => {
          t.write('GET / HTTP/1.1\r\nHost: example.com\r\nConnection: close\r\n\r\n')
        })
        let data = ''
        t.on('data', (d) => (data += d))
        t.on('end', () => resolve(data))
        t.on('error', reject)
      })
      req.end()
    })
    assert.match(answer, /^HTTP\/1\.1 403/)
    assert.match(answer, /egress_policy_pending/)
  })

  describe('CONNECT 터널로 온 평문 http (Node 22 의 fetch 가 이렇게 보낸다)', () => {
    /** 터널을 열고 `chunks` 를 차례로 보낸 뒤, 상대가 닫을 때까지 받은 글을 돌려준다 */
    const tunnel = (where, target, chunks) => new Promise((resolve, reject) => {
      const req = http.request({ ...where, agent: false, method: 'CONNECT', path: target })
      req.on('error', reject)
      req.on('connect', async (_res, socket) => {
        let data = ''
        socket.on('data', (d) => (data += d))
        socket.on('close', () => resolve(data))
        socket.on('error', reject)
        for (const c of chunks) {
          socket.write(c)
          await new Promise((r) => setTimeout(r, 20))
        }
        if (chunks.length === 0) socket.end()
      })
      req.end()
    })
    const ask = (host, more = 'Connection: close\r\n') => `GET /t HTTP/1.1\r\nHost: ${host}\r\n${more}\r\n`
    const isolated = () => ({ socketPath })
    const open = () => ({ host: '127.0.0.1', port: broker.proxyPort })

    it('막힌 곳은 이유가 담긴 403, 허용한 곳은 접속을 시도한다', async () => {
      broker.proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: ['ok.example.com'] })
      const blocked = await tunnel(isolated(), 'evil.example.com:80', [ask('evil.example.com')])
      assert.match(blocked, /^HTTP\/1\.1 403 [^]*egress_host_not_allowed/)
      assert.match(await tunnel(isolated(), 'ok.example.com:80', [ask('ok.example.com')]), /^HTTP\/1\.1 502 [^]*upstream_unreachable/)
    })

    it('터널은 허용한 곳으로 열고 요청은 다른 곳으로 보내도, 요청의 목적지로 막는다', async () => {
      broker.proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: ['ok.example.com', 'localhost'] })
      assert.match(await tunnel(isolated(), 'ok.example.com:80', [ask('evil.example.com')]), /^HTTP\/1\.1 403 [^]*egress_host_not_allowed/)
      const loop = await tunnel(isolated(), 'ok.example.com:80', [ask(`localhost:${upstream.address().port}`)])
      assert.match(loop, /^HTTP\/1\.1 403 [^]*egress_host_not_allowed/)
      assert.deepEqual(upstreamHits, [])
    })

    it('허용 목록을 받기 전에는 막는다', async () => {
      broker.proxy.updateEgressPolicy(null)
      assert.match(await tunnel(isolated(), 'example.com:80', [ask('example.com')]), /^HTTP\/1\.1 403 [^]*egress_policy_pending/)
    })

    it('요청이 조각나서 와도, 한 터널로 여러 번 와도 업스트림까지 간다', async () => {
      broker.proxy.updateEgressPolicy(null)
      const host = `localhost:${upstream.address().port}`
      const got = await tunnel(open(), host, ['G', ask(host, '').slice(1), ask(host)])
      assert.equal(got.match(/HTTP\/1\.1 200/g)?.length, 2, got)
      assert.deepEqual(upstreamHits.splice(0), ['/t', '/t'])
    })

    it('WebSocket 업그레이드도 같은 검사를 받는다', async () => {
      broker.proxy.updateEgressPolicy(null)
      const got = await tunnel(isolated(), 'evil.example.com:80', [ask('evil.example.com', 'Connection: Upgrade\r\nUpgrade: websocket\r\n')])
      assert.match(got, /^HTTP\/1\.1 403 [^]*egress_policy_pending/)
    })

    it('http 도 TLS 도 아니거나 아무것도 보내지 않고 닫으면 끊는다', async () => {
      assert.equal(await tunnel(isolated(), 'evil.example.com:22', ['SSH-2.0-x\r\n\r\n']), '')
      assert.equal(await tunnel(isolated(), 'evil.example.com:22', []), '')
    })
  })

  it('소켓을 열 수 없으면 프록시는 그대로 뜨고 사유를 돌려준다', async () => {
    const other = await startInjectionBroker({ secrets: [], certManager: new CertManager({ baseDir: dir }), isolatedSocket: path.join(dir, 'none', 'p.sock') })
    assert.ok(other.isolatedError instanceof Error)
    assert.ok(other.proxyPort > 0)
    await other.proxy.stop()
  })
})

describe('shell-relay', () => {
  /** 중계는 포트를 받아서 뜬다. 비어 있는 것을 골라 준다 */
  const freePort = () => new Promise((resolve) => {
    const probe = net.createServer().listen(0, '127.0.0.1', () => {
      const { port } = probe.address()
      probe.close(() => resolve(port))
    })
  })
  const run = (args, onSpawn) => new Promise((resolve) => {
    const child = spawn(process.execPath, [SHELL_RELAY, ...args])
    let out = ''
    child.stdout.on('data', (d) => { out += d; onSpawn?.(child, out) })
    child.stderr.on('data', (d) => (out += d))
    child.on('exit', (code, signal) => resolve({ code, signal, out }))
  })

  it('127.0.0.1 로 온 요청을 소켓으로 잇는다', async () => {
    broker.proxy.updateEgressPolicy({ mode: 'enforce', allowHosts: [] })
    const port = await freePort()
    const script = `require('http').get({host:'127.0.0.1',port:${port},path:'http://evil.example.com/'},r=>{console.log(r.statusCode);r.resume()})`
    const r = await run([String(port), socketPath, process.execPath, '-e', script])
    assert.equal(r.out.trim(), '403')
    assert.equal(r.code, 0)
  })

  it('Node 가 프록시 변수를 읽게 하는 값은 명령에만 준다. 중계가 받으면 명령마다 Node 경고가 찍힌다', async () => {
    const r = await run([String(await freePort()), socketPath, '/bin/sh', '-c', 'echo "[$NODE_USE_ENV_PROXY]"'])
    assert.equal(r.out, '[1]\n')
  })

  it('명령의 종료 코드로 끝난다. 신호로 죽으면 128 을 더한다', async () => {
    assert.equal((await run([String(await freePort()), socketPath, '/bin/sh', '-c', 'exit 7'])).code, 7)
    assert.equal((await run([String(await freePort()), socketPath, '/bin/sh', '-c', 'kill -KILL $$'])).code, 137)
    const missing = await run([String(await freePort()), socketPath, '/no/such/program'])
    assert.equal(missing.code, 127)
    assert.match(missing.out, /no\/such\/program/)
  })

  it('끝내라는 신호를 받아도 명령이 정리할 때까지 기다린다', async () => {
    const r = await run([String(await freePort()), socketPath, '/bin/sh', '-c', 'echo ready; sleep 0.4; echo done'], (child, out) => {
      if (out === 'ready\n') child.kill('SIGTERM')
    })
    assert.equal(r.out, 'ready\ndone\n')
    assert.equal(r.code, 0)
  })

  it('프록시 소켓이 없으면 그 접속만 끊긴다', async () => {
    const port = await freePort()
    const script = `require('http').get({host:'127.0.0.1',port:${port}},()=>console.log('답')).on('error',e=>console.log(e.code))`
    const r = await run([String(port), path.join(dir, 'gone.sock'), process.execPath, '-e', script])
    assert.equal(r.out.trim(), 'ECONNRESET')
  })

  it('--check 는 본 것을 한 줄에 하나씩 찍는다', async () => {
    const r = await run(['--check'])
    assert.match(r.out, /^netns=.+\ninterfaces=.+\nloopback=up\n$/)
  })
})

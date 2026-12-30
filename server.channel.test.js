/**
 * 진짜 server.js 를 띄워 클라우드와 주고받는 방식을 본다(CONTRACT.md 2-0, 3-2).
 * 여기서는 앱이 하는 계산을 손으로 적는다. 서로 다르게 계산하면 이 시험과 `channel-auth.test.js` 의 공용 자료가 함께 깨진다.
 */
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes } from 'node:crypto'
import { createServer, connect } from 'node:net'
import { createServer as createHttpServer, request as httpRequest } from 'node:http'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const TOKEN = 'runner-token-for-test'
const GRANT = 'secrets-grant-for-test'
const HERE = dirname(fileURLToPath(import.meta.url))
const hmac = (...lines) => createHmac('sha256', TOKEN).update(lines.join('\n')).digest('hex')
const sha256 = (text) => createHash('sha256').update(text).digest('hex')
const keyFor = (purpose, chal) => createHmac('sha256', TOKEN).update(`daiops-runner-${purpose}-key-v1\n${chal}`).digest()

function sealBody(chal, body) {
  if (!body) return Buffer.alloc(0)
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyFor('request', chal), iv)
  return Buffer.concat([iv, cipher.update(body), cipher.final(), cipher.getAuthTag()])
}

/** 감싼 답을 줄마다 푼다 */
function openAnswer(chal, status, text) {
  const lines = text.split('\n').slice(0, -1)
  assert.ok(lines.at(-1).startsWith('.'), '끝 줄이 있다')
  return lines.map((line, i) => {
    const ends = i === lines.length - 1
    const bytes = Buffer.from(ends ? line.slice(1) : line, 'base64')
    const iv = Buffer.alloc(12)
    iv.writeUInt32BE(i, 8)
    const decipher = createDecipheriv('aes-256-gcm', keyFor('response', chal), iv)
    decipher.setAAD(Buffer.from(ends ? `${status}|end` : `${status}`))
    decipher.setAuthTag(bytes.subarray(-16))
    return decipher.update(bytes.subarray(0, -16), undefined, 'utf8') + decipher.final('utf8')
  })
}

/** @type {import('node:child_process').ChildProcess} */
let runner
let base
let port
let cloud
/** 러너가 비밀 값을 받으러 올 때 실어 온 머리글 */
const materializeCalls = []

function freePort() {
  return new Promise((resolve) => {
    const s = createServer().listen(0, () => {
      const { port: free } = s.address()
      s.close(() => resolve(free))
    })
  })
}

async function waitUntil(check, ms = 15_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    if (await check().catch(() => false)) return
    await new Promise((r) => setTimeout(r, 50))
  }
  throw new Error('기다리던 상태가 되지 않음')
}

before(async () => {
  cloud = createHttpServer((req, res) => {
    if (req.url === '/api/internal/secrets/materialize') materializeCalls.push(req.headers)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: { secrets: [{ key: 'STRIPE_API_KEY', value: 'real-value', allowedHosts: ['api.stripe.com'] }] } }))
  })
  await new Promise((r) => cloud.listen(0, '127.0.0.1', r))
  port = await freePort()
  base = `http://127.0.0.1:${port}`
  const dir = mkdtempSync(join(tmpdir(), 'runner-channel-'))
  runner = spawn(process.execPath, [join(HERE, 'server.js')], {
    env: {
      PATH: process.env.PATH,
      HOME: dir,
      AGENT_RUNNER_TOKEN: TOKEN,
      AGENT_RUNNER_SECRETS_GRANT: GRANT,
      AGENT_RUNNER_PORT: String(port),
      AGENT_RUNNER_LOG_DIR: join(dir, 'logs'),
      AGENT_RUNNER_INTEGRATIONS_ENV: join(dir, '.integrations.env'),
      AGENT_RUNNER_TOOL_SANDBOX: 'off',
      LLM_PROXY_URL: `http://127.0.0.1:${cloud.address().port}/api/internal/llm`,
      WORKSPACE_ID: 'ws-1',
    },
    stdio: 'ignore',
  })
  await waitUntil(async () => (await fetch(`${base}/health`)).ok)
  await waitUntil(async () => materializeCalls.length > 0)
})

after(() => {
  runner?.kill('SIGKILL')
  cloud?.close()
})

const health = async (nonce) =>
  (await fetch(`${base}/health`, { headers: nonce ? { 'x-daiops-runner-nonce': nonce } : {} })).json()

async function challenge() {
  return (await health(randomBytes(16).toString('hex'))).channel.challenge
}

function signed(chal, path, body = '', { method = 'POST', signedPath = path, signedBody, wire = sealBody(chal, body), to = base, retryOf = '' } = {}) {
  const digest = sha256(signedBody ?? wire)
  const mac = hmac('daiops-runner-request-v1', chal, method, signedPath, digest, retryOf)
  return fetch(`${to}${path}`, {
    method,
    headers: { 'content-type': 'application/json', 'x-daiops-runner-auth': `v1.${chal}.${digest}.${mac}`, ...(retryOf && { 'x-daiops-runner-retry-of': retryOf }) },
    ...(method === 'GET' ? {} : { body: wire }),
  })
}

// 결재 번호가 없으면 409 다. 인증을 지나 본문까지 읽었다는 뜻이다
const APPROVAL = '/v1/approval/none'
const DENY = JSON.stringify({ decision: 'deny' })

test('상태 확인에 챌린지를 실으면 토큰을 아는 러너만 할 수 있는 답이 온다', async () => {
  const nonce = randomBytes(16).toString('hex')
  const { channel } = await health(nonce)
  assert.equal(channel.proof, hmac('daiops-runner-proof-v1', nonce, channel.challenge))
})

test('챌린지가 없거나 형식이 틀리면 답을 싣지 않는다', async () => {
  assert.equal((await health()).channel, undefined)
  assert.equal((await health('../../etc')).channel, undefined)
  assert.equal((await health('ab')).channel, undefined)
})

test('서명한 요청을 받는다', async () => {
  assert.equal((await signed(await challenge(), APPROVAL, DENY)).status, 409)
})

test('답도 감싸서 돌려준다. 실패한 답도 같다', async () => {
  const chal = await challenge()
  const res = await signed(chal, APPROVAL, DENY)
  assert.equal(res.headers.get('x-daiops-runner-sealed'), '1')
  const text = await res.text()
  assert.doesNotMatch(text, /[{"]/)
  assert.equal(typeof JSON.parse(openAnswer(chal, 409, text).join('')), 'object')
  assert.throws(() => openAnswer(chal, 200, text), '상태 코드를 바꾸면 풀리지 않는다')
})

test('흘려보내는 채팅 답도 조각마다 감싼다', async () => {
  const chal = await challenge()
  const res = await signed(chal, '/v1/chat', JSON.stringify({ message: '시험', session_id: 'sealed', tools: [], mcp_servers: [] }))
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'text/event-stream')
  const text = await res.text()
  assert.doesNotMatch(text, /event:|data:/)
  assert.match(openAnswer(chal, 200, text).join(''), /event: (error|done)\n/)
})

test('감싸지 않았거나 다른 챌린지로 감싼 본문은 거절한다', async () => {
  const other = await challenge()
  for (const wire of [Buffer.from(DENY), Buffer.from('ab'), sealBody(other, DENY)]) {
    assert.equal((await signed(await challenge(), APPROVAL, DENY, { wire })).status, 401)
  }
})

test('둘 사이에서 그대로 전해 주는 프로그램은 본문도 답도 읽지 못한다', async () => {
  const captured = []
  const relay = createHttpServer((req, res) => {
    const onward = httpRequest({ port, host: '127.0.0.1', path: req.url, method: req.method, headers: req.headers }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers)
      answer.on('data', (c) => { captured.push(c); res.write(c) }).on('end', () => res.end())
    })
    req.on('data', (c) => { captured.push(c); onward.write(c) }).on('end', () => onward.end())
  })
  await new Promise((r) => relay.listen(0, '127.0.0.1', r))
  try {
    const chal = await challenge()
    const res = await signed(chal, '/v1/secret/s1', JSON.stringify({ action: 'provide', value: 'typed-by-person' }), { to: `http://127.0.0.1:${relay.address().port}` })
    const answer = JSON.parse(openAnswer(chal, res.status, await res.text()).join(''))
    assert.equal(typeof answer, 'object')
    const seen = Buffer.concat(captured).toString('latin1')
    assert.ok(seen.length > 0)
    assert.doesNotMatch(seen, /typed-by-person|provide/)
  } finally {
    relay.closeAllConnections()
    relay.close()
  }
})

test('같은 서명을 다시 보내면 거절한다', async () => {
  const chal = await challenge()
  assert.equal((await signed(chal, APPROVAL, DENY)).status, 409)
  assert.equal((await signed(chal, APPROVAL, DENY)).status, 401)
})

test('서명한 것과 다른 본문, 주소, 방법은 거절한다', async () => {
  assert.equal((await signed(await challenge(), APPROVAL, DENY, { signedBody: JSON.stringify({ decision: 'allow_once' }) })).status, 401)
  assert.equal((await signed(await challenge(), APPROVAL, DENY, { signedPath: '/v1/approval/other' })).status, 401)
  const chal = await challenge()
  const mac = hmac('daiops-runner-request-v1', chal, 'GET', APPROVAL, sha256(DENY), '')
  const res = await fetch(`${base}${APPROVAL}`, { method: 'POST', headers: { 'x-daiops-runner-auth': `v1.${chal}.${sha256(DENY)}.${mac}` }, body: DENY })
  assert.equal(res.status, 401)
})

test('이미 실행한 요청을 다시 보내면 실행하지 않는다. 본문이 바뀌어 거절된 것은 다시 받는다', async () => {
  const done = await challenge()
  assert.equal((await signed(done, APPROVAL, DENY)).status, 409)
  assert.equal((await signed(await challenge(), APPROVAL, DENY, { retryOf: done })).status, 425)
  const broken = await challenge()
  const digest = sha256(sealBody(broken, DENY))
  const mac = hmac('daiops-runner-request-v1', broken, 'POST', APPROVAL, digest, '')
  const res = await fetch(`${base}${APPROVAL}`, { method: 'POST', headers: { 'x-daiops-runner-auth': `v1.${broken}.${digest}.${mac}` }, body: 'changed' })
  assert.equal(res.status, 401)
  assert.equal((await signed(await challenge(), APPROVAL, DENY, { retryOf: broken })).status, 409)
})

test('러너가 다시 뜬 뒤 다시 보낸 채팅은 앞의 러너가 시작한 대화면 실행하지 않는다', async () => {
  const unknown = `1a2b-${'c'.repeat(32)}-${'d'.repeat(64)}`
  const ask = async (id, retryOf) => {
    const chal = await challenge()
    const res = await signed(chal, '/v1/chat', JSON.stringify({ message: '시험', session_id: id, tools: [], mcp_servers: [] }), { retryOf })
    await res.text()
    return res.status
  }
  assert.equal(await ask('started-before'), 200)
  assert.equal(await ask('started-before', unknown), 425)
  assert.equal(await ask('never-started', unknown), 200)
  assert.equal((await signed(await challenge(), APPROVAL, DENY, { retryOf: unknown })).status, 409, '채팅이 아니면 지금처럼 처리한다')
})

test('끝난 세션을 마지막 뒤부터 이어받으면 내용 없이 끝 줄만 온다', async () => {
  const first = await challenge()
  const started = openAnswer(first, 200, await (await signed(first, '/v1/chat', JSON.stringify({ message: '시험', session_id: 'finished', tools: [], mcp_servers: [] }))).text()).join('')
  const seq = Math.max(...[...started.matchAll(/^id: (\d+)$/gm)].map((m) => Number(m[1])))
  const chal = await challenge()
  const res = await signed(chal, '/v1/chat', JSON.stringify({ resume_session_id: 'finished', from_seq: seq }))
  assert.equal(res.status, 200)
  assert.deepEqual(openAnswer(chal, 200, await res.text()), [''])
})

test('러너가 내준 적 없는 챌린지로 서명하면 거절한다', async () => {
  const [stamp] = (await challenge()).split('-')
  assert.equal((await signed(`${stamp}-${'0'.repeat(32)}-${'0'.repeat(64)}`, APPROVAL, DENY)).status, 401)
})

test('토큰을 모르면 거절한다', async () => {
  const chal = await challenge()
  const res = await fetch(`${base}${APPROVAL}`, { method: 'POST', headers: { 'x-daiops-runner-auth': `v1.${chal}.${sha256(DENY)}.${'0'.repeat(64)}` }, body: DENY })
  assert.equal(res.status, 401)
  assert.equal((await fetch(`${base}${APPROVAL}`, { method: 'POST', body: DENY })).status, 401)
})

test('옛 앱이 보내는 Bearer 도 받는다', async () => {
  const res = await fetch(`${base}${APPROVAL}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: DENY })
  assert.equal(res.status, 409)
  assert.equal(res.headers.get('x-daiops-runner-sealed'), null)
  assert.equal(typeof (await res.json()), 'object')
})

test('본문 없는 요청도 서명으로 받는다', async () => {
  assert.equal((await signed(await challenge(), '/v1/cancel/none')).status, 404)
  assert.equal((await signed(await challenge(), '/v1/none', '', { method: 'GET' })).status, 404)
})

test('비밀 값을 받을 때 전용 키를 싣는다', async () => {
  assert.equal(materializeCalls[0]['x-daiops-secrets-grant'], GRANT)
  const res = await signed(await challenge(), '/v1/secrets/refresh')
  assert.equal(res.status, 200)
  assert.equal(materializeCalls.at(-1)['x-daiops-secrets-grant'], GRANT)
})

test('러너가 떠 있는 동안 다른 프로그램이 IPv6 루프백의 같은 포트를 잡지 못한다', async (t) => {
  const hasV6 = await new Promise((resolve) => {
    const s = createServer().once('error', () => resolve(false)).listen(0, '::1', () => s.close(() => resolve(true)))
  })
  if (!hasV6) return t.skip('IPv6 없음')
  // macOS 는 겹쳐 잡기를 허용하므로, 러너가 IPv6 로도 듣고 있는지로 본다
  const reached = await new Promise((resolve) => {
    const c = connect(port, '::1', () => { c.destroy(); resolve(true) }).once('error', () => resolve(false))
  })
  assert.equal(reached, true)
})

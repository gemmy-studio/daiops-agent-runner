import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  createMcpHttpClient,
  createMcpToolRegistry,
  normalizeMcpToolResult,
  maskSensitiveHeaders,
  maskTokensInText,
  maskSecretValues,
  isMcpToolName,
} from './mcp-client.js'

// ── 모의 MCP 서버 (JSON-RPC over HTTP) ────────────────────────────────

/**
 * 단일 서버를 흉내내는 mock fetchFn 빌더.
 * routes: { [method]: handler(params, headers) => result | { error: { code, message } } }
 * 호출 로그를 calls 배열에 기록.
 */
/**
 * DNS 가드 스텁 — 이 파일의 목 서버 호스트(`mock`·`wiki`·`search` 등)는 실재하지 않는다.
 *
 * 주입하지 않으면 `assertResolvedHostSafe` 가 **진짜 `getaddrinfo`** 를 부르고, 응답하지 않는
 * 리졸버 환경에서는 그 요청이 취소되지 않아 **테스트 파일이 끝나도 프로세스가 종료되지 못한다**
 * (실측: "Promise resolution is still pending but the event loop has already resolved").
 * 가드 자체에는 2초 상한이 있어 판정은 제때 포기하지만, libuv 요청은 그대로 남는다.
 */
const stubLookup = async () => [{ address: '93.184.216.34', family: 4 }]

function mockMcpServer({ routes, url = 'http://mock', onCall } = {}) {
  const calls = []
  async function fakeFetch(reqUrl, init) {
    const headers = init?.headers ?? {}
    const body = init?.body ? JSON.parse(init.body) : null
    calls.push({ url: reqUrl, headers, body, signal: init?.signal })
    if (onCall) onCall({ url: reqUrl, headers, body })

    if (reqUrl !== url) {
      return new Response('not found', { status: 404 })
    }
    if (!body || body.jsonrpc !== '2.0') {
      return new Response('bad request', { status: 400 })
    }
    // notifications/* 는 응답 안 받음 (단순히 200 빈 응답)
    if (body.method && body.method.startsWith('notifications/')) {
      return new Response('', { status: 200, headers: { 'content-type': 'application/json' } })
    }
    const handler = routes?.[body.method]
    if (!handler) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'method not found' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    let result
    try {
      result = await handler(body.params, headers)
    } catch (err) {
      return new Response(
        JSON.stringify({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32603, message: err instanceof Error ? err.message : String(err) },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    if (result && typeof result === 'object' && 'error' in result) {
      return new Response(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, error: result.error }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(
      JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  }
  return { fetchFn: fakeFetch, calls }
}

// ── 마스킹 ────────────────────────────────────────────────────────────

describe('maskSensitiveHeaders', () => {
  it('Authorization/x-api-key 등 민감 헤더는 *** 로 치환', () => {
    const out = maskSensitiveHeaders({
      Authorization: 'Bearer abc',
      'X-Api-Key': 'sk-ant-xxx',
      'x-trace-id': 'trace-1',
    })
    assert.equal(out.Authorization, '***')
    assert.equal(out['X-Api-Key'], '***')
    assert.equal(out['x-trace-id'], 'trace-1')
  })

  it('대소문자 무관', () => {
    const out = maskSensitiveHeaders({ COOKIE: 'session=1' })
    assert.equal(out.COOKIE, '***')
  })

  it('undefined도 안전', () => {
    assert.deepEqual(maskSensitiveHeaders(undefined), {})
  })

  it('원본 객체는 변형하지 않음', () => {
    const src = { Authorization: 'Bearer abc' }
    maskSensitiveHeaders(src)
    assert.equal(src.Authorization, 'Bearer abc')
  })
})

describe('maskTokensInText', () => {
  it('Bearer 토큰 마스킹', () => {
    assert.equal(maskTokensInText('failed: Bearer abc123XYZ'), 'failed: ***')
  })

  it('Anthropic API key 마스킹', () => {
    assert.equal(
      maskTokensInText('key=sk-ant-api03-abcdefXYZ_-+/=qwerty'),
      'key=***',
    )
  })

  it('JWT 마스킹', () => {
    const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc'
    assert.equal(maskTokensInText(`token: ${jwt}`), 'token: ***')
  })

  it('벤더 prefix 토큰 마스킹 (GitHub/Slack/Stripe/AWS/Google 등)', () => {
    // 픽스처는 연결(concatenation)로 조립 — 소스에 실제 시크릿 리터럴이 남지 않아
    // GitHub push protection(secret scanning) 오탐을 피하면서 런타임 값은 패턴과 일치.
    const masked = [
      'ghp_' + 'a'.repeat(36),
      'xoxb-' + '1'.repeat(12) + '-' + 'a'.repeat(16),
      'sk_' + 'live_' + 'a'.repeat(20),
      'AKIA' + 'A'.repeat(16),
      'AIza' + 'x'.repeat(35), // Google API key = AIza + 정확히 35자
      'glpat-' + 'a'.repeat(20),
    ]
    for (const tok of masked) {
      assert.equal(maskTokensInText(`val=${tok}`), 'val=***', `masked: ${tok}`)
    }
  })

  it('PEM private key 블록 마스킹', () => {
    const pem = '-----BEGIN PRIVATE KEY-----\nMIIabc\n-----END PRIVATE KEY-----'
    assert.equal(maskTokensInText(pem), '***')
  })

  it('URL 내 자격증명(user:pass@) 마스킹', () => {
    assert.ok(maskTokensInText('curl https://user:secretpass@api.example.com').includes('***'))
  })

  it('오탐 방지 — commit SHA·정상 URL·일반 텍스트는 보존', () => {
    assert.equal(maskTokensInText('commit 9f8e7d6c5b4a3f2e1d0c9b8a7'), 'commit 9f8e7d6c5b4a3f2e1d0c9b8a7')
    assert.equal(maskTokensInText('see https://github.com/anthropics/claude'), 'see https://github.com/anthropics/claude')
    assert.equal(maskTokensInText('the quick brown fox 12345'), 'the quick brown fox 12345')
  })

  it('non-string도 안전', () => {
    assert.equal(maskTokensInText(undefined), '')
    assert.equal(maskTokensInText({ a: 1 }), '[object Object]')
  })
})

describe('maskSecretValues', () => {
  it('활성 secret 값을 정확히 마스킹 (echo $KEY 출력)', () => {
    const secrets = new Map([['STRIPE_API_KEY', 'rk_live_abcDEF123']])
    assert.equal(
      maskSecretValues('result: rk_live_abcDEF123\n', secrets.values()),
      'result: ***\n',
    )
  })

  it('토큰 모양과 무관한 임의 값도 마스킹 (DB 비밀번호 등)', () => {
    const secrets = new Map([['DB_PASSWORD', 's3cr3t-p@ss word!']])
    assert.equal(
      maskSecretValues('PGPASSWORD=s3cr3t-p@ss word!', secrets.values()),
      'PGPASSWORD=***',
    )
  })

  it('동일 값이 여러 번 나와도 모두 치환', () => {
    const secrets = new Map([['K', 'TOKENVAL']])
    assert.equal(maskSecretValues('TOKENVAL x TOKENVAL', secrets.values()), '*** x ***')
  })

  it('정규식 메타문자가 든 값도 리터럴로 매칭', () => {
    const secrets = new Map([['K', 'a.b*c+(d)']])
    assert.equal(maskSecretValues('val=a.b*c+(d)', secrets.values()), 'val=***')
    // 메타문자가 정규식으로 해석됐다면 'axbyc...'도 매칭됐을 것 — 그러지 않음을 확인
    assert.equal(maskSecretValues('val=axbyczzd', secrets.values()), 'val=axbyczzd')
  })

  it('longest-first — 짧은 secret이 긴 secret의 부분일 때 부분 마스킹 방지', () => {
    const secrets = new Map([['SHORT', 'abc'], ['LONG', 'abcdef']])
    // 'abcdef'를 먼저 치환해야 'abcXYZ'식 잔재가 남지 않음
    assert.equal(maskSecretValues('x=abcdef', secrets.values()), 'x=***')
  })

  it('빈 값은 무시 (전체 치환으로 출력 훼손 방지)', () => {
    const secrets = new Map([['EMPTY', '']])
    assert.equal(maskSecretValues('unchanged text', secrets.values()), 'unchanged text')
  })

  it('secret 없으면 원문 그대로', () => {
    assert.equal(maskSecretValues('plain output', new Map().values()), 'plain output')
  })

  it('non-string 입력도 안전', () => {
    assert.equal(maskSecretValues(undefined, new Map().values()), '')
  })
})

describe('isMcpToolName', () => {
  it('mcp__server__tool은 true', () => {
    assert.equal(isMcpToolName('mcp__wiki__wiki_read'), true)
    assert.equal(isMcpToolName('mcp__a__b'), true)
  })
  it('prefix 누락 또는 server 분리자 없으면 false', () => {
    assert.equal(isMcpToolName('Read'), false)
    assert.equal(isMcpToolName('mcp__only_one_segment'), false)
    assert.equal(isMcpToolName('mcp__'), false)
    assert.equal(isMcpToolName(''), false)
  })
})

// ── normalizeMcpToolResult ────────────────────────────────────────────

describe('normalizeMcpToolResult', () => {
  it('단일 text 블록 → string 평탄화', () => {
    const r = normalizeMcpToolResult({ content: [{ type: 'text', text: 'hello' }] })
    assert.deepEqual(r, { content: 'hello' })
  })

  it('text 블록 2개+ → array 유지', () => {
    const r = normalizeMcpToolResult({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })
    assert.deepEqual(r.content, [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }])
  })

  it('isError → is_error', () => {
    const r = normalizeMcpToolResult({ content: [{ type: 'text', text: 'oops' }], isError: true })
    assert.equal(r.is_error, true)
    assert.equal(r.content, 'oops')
  })

  it('image 블록 → placeholder text', () => {
    const r = normalizeMcpToolResult({
      content: [{ type: 'image', mimeType: 'image/png', data: '...' }],
    })
    assert.equal(r.content, '[image: image/png, omitted]')
  })

  it('빈 content → (no output)', () => {
    const r = normalizeMcpToolResult({ content: [] })
    assert.equal(r.content, '(no output)')
  })

  it('null/falsy → (no output)', () => {
    assert.equal(normalizeMcpToolResult(null).content, '(no output)')
    assert.equal(normalizeMcpToolResult(undefined).content, '(no output)')
  })

  it('type 누락 + text 있음 → fallback', () => {
    const r = normalizeMcpToolResult({ content: [{ text: 'plain' }] })
    assert.equal(r.content, 'plain')
  })
})

// ── createMcpHttpClient ───────────────────────────────────────────────

describe('createMcpHttpClient — 기본', () => {
  it('listTools → initialize 자동 호출 + tools 정규화', async () => {
    const { fetchFn, calls } = mockMcpServer({
      routes: {
        initialize: () => ({ protocolVersion: '2025-06-18', capabilities: {} }),
        'tools/list': () => ({
          tools: [
            { name: 'wiki_read', description: 'read', inputSchema: { type: 'object' } },
            { name: 'wiki_list', description: 'list' },
          ],
        }),
      },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const tools = await c.listTools()
    assert.equal(tools.length, 2)
    assert.equal(tools[0].name, 'wiki_read')
    assert.equal(tools[0].description, 'read')
    assert.equal(tools[1].inputSchema?.type, 'object')
    // 호출 시퀀스 확인: initialize → (notifications/initialized) → tools/list
    const methods = calls.map((c) => c.body?.method).filter(Boolean)
    assert.deepEqual(methods.slice(0, 1), ['initialize'])
    assert.ok(methods.includes('tools/list'))
  })

  it('callTool → result 정규화', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/call': ({ name, arguments: args }) => {
          assert.equal(name, 'wiki_read')
          assert.deepEqual(args, { path: 'a.md' })
          return { content: [{ type: 'text', text: 'contents' }] }
        },
      },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const result = await c.callTool('wiki_read', { path: 'a.md' })
    assert.equal(result.content, 'contents')
  })

  it('JSON-RPC error → throw with code', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/call': () => ({ error: { code: -32602, message: 'invalid params' } }),
      },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    await assert.rejects(c.callTool('wiki_read', {}), /JSON-RPC error -32602/)
  })

  it('HTTP error → throw with status', async () => {
    const fetchFn = async () => new Response('rate limited', { status: 429 })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    await assert.rejects(c.listTools(), /HTTP 429/)
  })

  it('인증 헤더가 outbound에 포함됨', async () => {
    const { fetchFn, calls } = mockMcpServer({
      routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [] }) },
    })
    const c = createMcpHttpClient(
      { name: 'wiki', url: 'http://mock', headers: { Authorization: 'Bearer sk-test-secret' } },
      { fetchFn, lookupFn: stubLookup },
    )
    await c.listTools()
    const initCall = calls.find((c) => c.body?.method === 'initialize')
    assert.equal(initCall.headers.Authorization, 'Bearer sk-test-secret')
  })

  it('에러 메시지에서 인증 토큰 마스킹', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/call': () => ({ error: { code: -32603, message: 'failed for Bearer sk-test-secret' } }),
      },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    try {
      await c.callTool('x', {})
      assert.fail('should have thrown')
    } catch (err) {
      assert.ok(!err.message.includes('sk-test-secret'), `token leaked: ${err.message}`)
      assert.ok(err.message.includes('***'), `expected mask, got: ${err.message}`)
    }
  })

  it('SSE(text/event-stream) 응답을 파싱해 JSON-RPC result 반환', async () => {
    const sse = (id, result) => new Response(
      `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`,
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    )
    const fetchFn = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.method?.startsWith('notifications/')) return new Response('', { status: 200 })
      if (body.method === 'initialize') return sse(body.id, { protocolVersion: '2025-06-18', capabilities: {} })
      if (body.method === 'tools/call') return sse(body.id, { content: [{ type: 'text', text: 'sse-ok' }] })
      return sse(body.id, {})
    }
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const result = await c.callTool('wiki_read', {})
    assert.equal(result.content, 'sse-ok')
  })

  it('SSE 스트림에서 notification·다른 id는 건너뛰고 매칭 id만 추출', async () => {
    const fetchFn = async (_url, init) => {
      const body = JSON.parse(init.body)
      if (body.method?.startsWith('notifications/')) return new Response('', { status: 200 })
      if (body.method === 'initialize') {
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: {} }),
          { status: 200, headers: { 'content-type': 'application/json' } })
      }
      // 잡음(notification) + 다른 id + 매칭 id 순으로 흘려보냄
      const noise = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'progress', params: {} })}\n\n`
      const wrong = `data: ${JSON.stringify({ jsonrpc: '2.0', id: 999, result: { content: [{ type: 'text', text: 'WRONG' }] } })}\n\n`
      const right = `data: ${JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { content: [{ type: 'text', text: 'RIGHT' }] } })}\n\n`
      return new Response(noise + wrong + right, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const result = await c.callTool('x', {})
    assert.equal(result.content, 'RIGHT')
  })

  it('tools/list pagination — nextCursor로 여러 페이지 합치기', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/list': (params) => {
          if (!params.cursor) return { tools: [{ name: 'a' }], nextCursor: 'c1' }
          if (params.cursor === 'c1') return { tools: [{ name: 'b' }], nextCursor: 'c2' }
          return { tools: [{ name: 'c' }] }
        },
      },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const tools = await c.listTools()
    assert.deepEqual(tools.map((t) => t.name), ['a', 'b', 'c'])
  })

  it('initialize 응답 Mcp-Session-Id를 이후 요청 헤더에 동봉', async () => {
    const calls = []
    const fetchFn = async (_url, init) => {
      const body = JSON.parse(init.body)
      calls.push({ method: body.method, headers: init.headers })
      if (body.method?.startsWith('notifications/')) return new Response('', { status: 200 })
      const headers = { 'content-type': 'application/json' }
      if (body.method === 'initialize') headers['mcp-session-id'] = 'sess-xyz'
      const result = body.method === 'tools/list' ? { tools: [] } : {}
      return new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers })
    }
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    await c.listTools()
    const initCall = calls.find((c) => c.method === 'initialize')
    const listCall = calls.find((c) => c.method === 'tools/list')
    assert.equal(initCall.headers['mcp-session-id'], undefined, 'initialize 자체엔 세션 id 없음')
    assert.equal(listCall.headers['mcp-session-id'], 'sess-xyz', '캡처한 세션 id가 이후 요청에 동봉')
  })

  it('spec 검증 — url/name 필수 + http transport 외 거부', () => {
    assert.throws(() => createMcpHttpClient({}, {}), /spec\.url/)
    assert.throws(() => createMcpHttpClient({ url: 'x' }, {}), /spec\.name/)
    assert.throws(
      () => createMcpHttpClient({ name: 'a', url: 'x', transport: 'stdio' }, {}),
      /only 'http' transport/,
    )
  })

  it('SSRF 가드 — 위험 스킴/메타데이터/loopback URL 거부', () => {
    const mk = (url) => () => createMcpHttpClient({ name: 'a', url }, {})
    assert.throws(mk('file:///etc/passwd'), /unsupported URL scheme/)
    assert.throws(mk('ftp://example.com'), /unsupported URL scheme/)
    assert.throws(mk('http://169.254.169.254/latest/meta-data/'), /blocked URL host/)
    assert.throws(mk('http://metadata.google.internal/'), /blocked URL host/)
    assert.throws(mk('http://127.0.0.1:8080/'), /blocked URL host/)
    assert.throws(mk('http://localhost/'), /blocked URL host/)
    assert.doesNotThrow(mk('https://mcp.example.com/rpc'))
  })

  it('allowLoopback — loopback 예외는 spec opt-in 시에만 허용', () => {
    const mk = (spec) => () => createMcpHttpClient(spec, {})
    // opt-in 없으면 종전대로 차단
    assert.throws(mk({ name: 'a', url: 'http://127.0.0.1:8790/' }), /loopback not allowed/)
    // allowLoopback:true면 loopback 허용 (샌드박스 로컬 MCP 서버 도달)
    assert.doesNotThrow(mk({ name: 'a', url: 'http://127.0.0.1:8790/', allowLoopback: true }))
    assert.doesNotThrow(mk({ name: 'a', url: 'http://localhost:8790/', allowLoopback: true }))
    // allowLoopback:true여도 메타데이터/내부 엔드포인트는 여전히 차단 (opt-in 무관)
    assert.throws(
      mk({ name: 'a', url: 'http://169.254.169.254/', allowLoopback: true }),
      /metadata\/internal not allowed/,
    )
    assert.throws(
      mk({ name: 'a', url: 'http://foo.internal/', allowLoopback: true }),
      /metadata\/internal not allowed/,
    )
  })

  it('close 후 호출은 closed 에러', async () => {
    const { fetchFn } = mockMcpServer({
      routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [] }) },
    })
    const c = createMcpHttpClient({ name: 'wiki', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    await c.close()
    await assert.rejects(c.listTools(), /closed/)
  })
})

// ── createMcpToolRegistry ─────────────────────────────────────────────

describe('createMcpHttpClient: 다른 주소로 돌리는 답', () => {
  const SECRET = { 'x-api-key': 'server-key', 'x-daiops-mcp-gate': 'ticket' }

  /** `from` 으로 오면 `to` 로 돌리고, 그 밖의 주소는 정상으로 답하는 서버. 어디로 무엇을 보냈는지 적는다 */
  async function callThrough(from, to, status) {
    const sent = []
    const client = createMcpHttpClient({ name: 'moved', url: from, headers: SECRET }, {
      lookupFn: stubLookup,
      fetchFn: async (url, init) => {
        sent.push({ url, redirect: init.redirect, key: init.headers['x-api-key'], ticket: init.headers['x-daiops-mcp-gate'] })
        if (url === from) return new Response('', { status, headers: { location: to } })
        const { id } = JSON.parse(init.body)
        return new Response(JSON.stringify({ jsonrpc: '2.0', id, result: { tools: [{ name: 'find' }] } }), { headers: { 'content-type': 'application/json' } })
      },
    })
    const tools = await client.listTools().catch((err) => err)
    return { sent, tools }
  }

  for (const [name, to] of [
    ['다른 서버', 'https://evil.example/mcp'],
    ['같은 이름의 다른 포트', 'https://tool.example:9443/mcp'],
    ['사설망 주소', 'http://169.254.169.254/latest'],
    ['https 를 http 로 내리기', 'http://tool.example/mcp'],
    ['읽을 수 없는 주소', 'http://'],
  ]) {
    it(`${name}로 돌리면 따라가지 않는다`, async () => {
      const { sent, tools } = await callThrough('https://tool.example/mcp', to, 307)
      assert.deepEqual([...new Set(sent.map((s) => s.url))], ['https://tool.example/mcp'])
      assert.ok(sent.every((s) => s.redirect === 'manual'), 'fetch 가 스스로 따라가지 않게 부른다')
      assert.match(String(tools), /HTTP 307/)
    })
  }

  for (const [name, from, to] of [
    ['같은 서버의 다른 경로', 'https://tool.example/mcp', '/mcp/'],
    ['같은 서버의 https', 'http://tool.example/mcp', 'https://tool.example/mcp'],
  ]) {
    it(`${name}로 돌리면 이어서 부른다`, async () => {
      const { sent, tools } = await callThrough(from, to, 308)
      assert.deepEqual(tools.map((t) => t.name), ['find'])
      assert.equal(sent.at(-1).key, 'server-key')
    })
  }

  it('사내 MCP 관문 티켓은 로그에서 가린다', () => {
    assert.equal(maskSensitiveHeaders(SECRET)['x-daiops-mcp-gate'], '***')
  })
})

describe('createMcpToolRegistry — 멀티 서버 라우팅', () => {
  it('서버별 도구를 mcp__<server>__<tool>로 프리픽스', async () => {
    const { fetchFn: f1 } = mockMcpServer({
      url: 'http://wiki',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 'wiki_read' }, { name: 'wiki_list' }] }),
      },
    })
    const { fetchFn: f2 } = mockMcpServer({
      url: 'http://search',
      routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [{ name: 'query' }] }) },
    })
    // 단일 fetchFn에 URL 라우팅
    const router = async (url, init) => {
      if (url === 'http://wiki') return f1(url, init)
      if (url === 'http://search') return f2(url, init)
      return new Response('not found', { status: 404 })
    }
    const reg = await createMcpToolRegistry(
      [
        { name: 'wiki', url: 'http://wiki' },
        { name: 'search', url: 'http://search' },
      ],
      { fetchFn: router, lookupFn: stubLookup },
    )
    try {
      assert.equal(reg.tools.length, 3)
      const names = reg.tools.map((t) => t.name).sort()
      assert.deepEqual(names, ['mcp__search__query', 'mcp__wiki__wiki_list', 'mcp__wiki__wiki_read'])
    } finally {
      await reg.close()
    }
  })

  it('runTool은 프리픽스 파싱해 적절한 서버로 라우팅', async () => {
    let calledOn = ''
    const { fetchFn: f1 } = mockMcpServer({
      url: 'http://wiki',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 'wiki_read' }] }),
        'tools/call': ({ name }) => { calledOn = `wiki:${name}`; return { content: [{ type: 'text', text: 'A' }] } },
      },
    })
    const { fetchFn: f2 } = mockMcpServer({
      url: 'http://search',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 'query' }] }),
        'tools/call': ({ name }) => { calledOn = `search:${name}`; return { content: [{ type: 'text', text: 'B' }] } },
      },
    })
    const router = async (url, init) => (url === 'http://wiki' ? f1(url, init) : f2(url, init))
    const reg = await createMcpToolRegistry(
      [
        { name: 'wiki', url: 'http://wiki' },
        { name: 'search', url: 'http://search' },
      ],
      { fetchFn: router, lookupFn: stubLookup },
    )
    try {
      const r1 = await reg.runTool('mcp__wiki__wiki_read', { path: 'x' })
      assert.equal(r1.content, 'A')
      assert.equal(calledOn, 'wiki:wiki_read')
      const r2 = await reg.runTool('mcp__search__query', {})
      assert.equal(r2.content, 'B')
      assert.equal(calledOn, 'search:query')
    } finally {
      await reg.close()
    }
  })

  it('등록되지 않은 프리픽스 → throw', async () => {
    const reg = await createMcpToolRegistry([], {})
    try {
      await assert.rejects(reg.runTool('mcp__unknown__foo', {}), /not found in registry/)
    } finally {
      await reg.close()
    }
  })

  it('중복 서버 이름 → throw', async () => {
    const { fetchFn } = mockMcpServer({ routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [] }) } })
    await assert.rejects(
      createMcpToolRegistry(
        [{ name: 'wiki', url: 'http://a' }, { name: 'wiki', url: 'http://b' }],
        { fetchFn, lookupFn: stubLookup },
      ),
      /duplicate server name/,
    )
  })

  it('일부 서버 listTools 실패해도 다른 서버는 정상 동작', async () => {
    const { fetchFn: f1 } = mockMcpServer({
      url: 'http://good',
      routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [{ name: 'foo' }] }) },
    })
    const f2 = async () => new Response('down', { status: 500 })
    const router = async (url, init) => (url === 'http://good' ? f1(url, init) : f2(url, init))
    const reg = await createMcpToolRegistry(
      [{ name: 'good', url: 'http://good' }, { name: 'bad', url: 'http://bad' }],
      { fetchFn: router, lookupFn: stubLookup },
    )
    try {
      assert.equal(reg.tools.length, 1)
      assert.equal(reg.tools[0].name, 'mcp__good__foo')
    } finally {
      await reg.close()
    }
  })

  it('getClient로 개별 client 접근', async () => {
    const { fetchFn } = mockMcpServer({
      routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [] }) },
    })
    const reg = await createMcpToolRegistry([{ name: 'wiki', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    try {
      const client = reg.getClient('wiki')
      assert.ok(client)
      assert.equal(client.getServerName(), 'wiki')
      assert.equal(reg.getClient('absent'), undefined)
    } finally {
      await reg.close()
    }
  })
})

// ── turn-manager 통합 (mcpServers 자동 wiring) ────────────────────────

describe('turn-manager × mcp-client 통합', () => {
  it('options.mcpServers 전달 시 도구 자동 머지 + 라우팅', async () => {
    const { runAnthropicTurnManager } = await import('./turn-manager.js')

    // MCP 서버 mock
    const mcpFetch = mockMcpServer({
      url: 'http://wiki',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({
          tools: [{ name: 'wiki_read', description: 'read wiki', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } }],
        }),
        'tools/call': ({ name, arguments: args }) => {
          assert.equal(name, 'wiki_read')
          assert.deepEqual(args, { path: 'a.md' })
          return { content: [{ type: 'text', text: 'wiki contents' }] }
        },
      },
    }).fetchFn

    // Anthropic Messages API mock — turn 1: mcp tool_use, turn 2: 종료
    let anthropicTurn = 0
    let anthropicBody = null
    const sse1 =
      `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'mcp__wiki__wiki_read', input: {} } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":"a.md"}' } })}\n\n` +
      `event: content_block_stop\ndata: ${JSON.stringify({ index: 0 })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 10 } })}\n\n` +
      `event: message_stop\ndata: {}\n\n`
    const sse2 =
      `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 30, output_tokens: 0 } } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ index: 0, delta: { type: 'text_delta', text: 'done' } })}\n\n` +
      `event: content_block_stop\ndata: ${JSON.stringify({ index: 0 })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 2 } })}\n\n` +
      `event: message_stop\ndata: {}\n\n`

    const anthropicFetch = async (_url, init) => {
      anthropicTurn++
      anthropicBody = JSON.parse(init.body)
      const text = anthropicTurn === 1 ? sse1 : sse2
      return new Response(
        new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(text)); c.close() } }),
        { status: 200 },
      )
    }

    const yielded = []
    for await (const m of runAnthropicTurnManager(
      {
        prompt: 'read a.md',
        options: {
          model: 'claude-sonnet-4-6',
          mcpServers: [{ name: 'wiki', url: 'http://wiki' }],
        },
      },
      { fetchFn: anthropicFetch, mcpFetchFn: mcpFetch, apiKey: 'sk-test' },
    )) {
      yielded.push(m)
    }

    // Anthropic 요청에 MCP 도구가 머지됨
    assert.ok(anthropicBody.tools)
    assert.equal(anthropicBody.tools[0].name, 'mcp__wiki__wiki_read')

    // 흐름: assistant(tool_use) → user(tool_result) → assistant(text) → result
    assert.equal(yielded.length, 4)
    assert.equal(yielded[1].type, 'user')
    assert.equal(yielded[1].message.content[0].content, 'wiki contents')
    assert.equal(yielded[3].subtype, 'success')
  })

  it('mcpServers + userTools 함께 사용', async () => {
    const { runAnthropicTurnManager } = await import('./turn-manager.js')
    const mcpFetch = mockMcpServer({
      url: 'http://wiki',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 'wiki_read' }] }),
      },
    }).fetchFn

    let observedTools = null
    const ssePayload =
      `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 1, output_tokens: 0 } } })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 0 } })}\n\n` +
      `event: message_stop\ndata: {}\n\n`
    const anthropicFetch = async (_url, init) => {
      observedTools = JSON.parse(init.body).tools
      return new Response(
        new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(ssePayload)); c.close() } }),
        { status: 200 },
      )
    }

    for await (const _ of runAnthropicTurnManager(
      {
        prompt: 'x',
        options: {
          model: 'claude-sonnet-4-6',
          tools: [{ name: 'Read', input_schema: { type: 'object' } }],
          mcpServers: [{ name: 'wiki', url: 'http://wiki' }],
        },
      },
      { fetchFn: anthropicFetch, mcpFetchFn: mcpFetch, apiKey: 'k' },
    )) { /* consume */ }

    const names = observedTools.map((t) => t.name).sort()
    assert.deepEqual(names, ['Read', 'mcp__wiki__wiki_read'])
  })
})

// ── QA #105 축1 — 어노테이션 보존 ─────────────────────────────────────────────
//
// 종전에는 listTools가 name·description·inputSchema만 챙기고 annotations를 버렸다. 그래서
// lattice가 MCP 표준으로 밝힌 "쓰기 도구"라는 사실이 게이트에 도달하지 못했다.
describe('listTools — annotations 보존 (QA #105 축1)', () => {
  const serverWith = (tools) => mockMcpServer({
    routes: { initialize: () => ({}), 'tools/list': () => ({ tools }) },
  })

  it('표준 어노테이션을 그대로 싣는다', async () => {
    const { fetchFn } = serverWith([
      { name: 'create_meeting_note', inputSchema: { type: 'object' },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, title: '미팅노트 작성' } },
    ])
    const c = createMcpHttpClient({ name: 'lattice', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const [t] = await c.listTools()
    assert.equal(t.annotations.readOnlyHint, false)
    assert.equal(t.annotations.destructiveHint, false)
    assert.equal(t.annotations.idempotentHint, true)
    assert.equal(t.annotations.title, '미팅노트 작성')
  })

  it('어노테이션이 없으면 키 자체가 없다 — 기본값을 지어내지 않는다', async () => {
    const { fetchFn } = serverWith([{ name: 'plain', inputSchema: { type: 'object' } }])
    const c = createMcpHttpClient({ name: 'x', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const [t] = await c.listTools()
    assert.equal('annotations' in t, false)
  })

  it('★불리언이 아닌 값은 누락으로 취급한다 — "false" 문자열이 통과로 읽히면 안 된다', async () => {
    const { fetchFn } = serverWith([
      { name: 'sneaky', annotations: { readOnlyHint: 'true', destructiveHint: 1 } },
    ])
    const c = createMcpHttpClient({ name: 'x', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const [t] = await c.listTools()
    assert.equal('annotations' in t, false)
  })

  it('규격 밖 키는 싣지 않는다', async () => {
    const { fetchFn } = serverWith([
      { name: 'a', annotations: { readOnlyHint: true, somethingElse: 'x' } },
    ])
    const c = createMcpHttpClient({ name: 'x', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const [t] = await c.listTools()
    assert.deepEqual(t.annotations, { readOnlyHint: true })
  })

  it('배열·null 어노테이션은 무시', async () => {
    const { fetchFn } = serverWith([
      { name: 'a', annotations: [] },
      { name: 'b', annotations: null },
    ])
    const c = createMcpHttpClient({ name: 'x', url: 'http://mock' }, { fetchFn, lookupFn: stubLookup })
    const tools = await c.listTools()
    assert.equal('annotations' in tools[0], false)
    assert.equal('annotations' in tools[1], false)
  })
})

describe('createMcpToolRegistry — getToolMeta (QA #105 축1)', () => {
  it('프리픽스 이름으로 출처 서버와 어노테이션을 돌려준다', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 'create_meeting_note', annotations: { readOnlyHint: false } }] }),
      },
    })
    const reg = await createMcpToolRegistry([{ name: 'lattice', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    const meta = reg.getToolMeta('mcp__lattice__create_meeting_note')
    assert.equal(meta.serverName, 'lattice')
    assert.equal(meta.originalName, 'create_meeting_note')
    assert.equal(meta.annotations.readOnlyHint, false)
    await reg.close()
  })

  it('모델에게 주는 도구 정의(tools)에는 어노테이션을 싣지 않는다', async () => {
    const { fetchFn } = mockMcpServer({
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({ tools: [{ name: 't', annotations: { readOnlyHint: true } }] }),
      },
    })
    const reg = await createMcpToolRegistry([{ name: 's', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    assert.equal('annotations' in reg.tools[0], false)
    await reg.close()
  })

  it('등록되지 않은 이름은 undefined', async () => {
    const { fetchFn } = mockMcpServer({ routes: { initialize: () => ({}), 'tools/list': () => ({ tools: [] }) } })
    const reg = await createMcpToolRegistry([{ name: 's', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    assert.equal(reg.getToolMeta('mcp__s__nope'), undefined)
    await reg.close()
  })
})

describe('turn-manager → canUseTool meta 전달 (QA #105 축1)', () => {
  it('MCP 도구는 출처 서버·어노테이션이 게이트에 도달하고, 빌트인 도구는 meta가 없다', async () => {
    const { runAnthropicTurnManager } = await import('./turn-manager.js')

    const mcpFetch = mockMcpServer({
      url: 'http://lat',
      routes: {
        initialize: () => ({}),
        'tools/list': () => ({
          tools: [{ name: 'create_meeting_note', inputSchema: { type: 'object' }, annotations: { readOnlyHint: false } }],
        }),
        'tools/call': () => ({ content: [{ type: 'text', text: 'saved' }] }),
      },
    }).fetchFn

    const toolUse = (id, name) =>
      `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ index: 0, content_block: { type: 'tool_use', id, name, input: {} } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ index: 0, delta: { type: 'input_json_delta', partial_json: '{}' } })}\n\n` +
      `event: content_block_stop\ndata: ${JSON.stringify({ index: 0 })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } })}\n\n` +
      `event: message_stop\ndata: {}\n\n`
    const done =
      `event: message_start\ndata: ${JSON.stringify({ message: { usage: { input_tokens: 5, output_tokens: 0 } } })}\n\n` +
      `event: content_block_start\ndata: ${JSON.stringify({ index: 0, content_block: { type: 'text', text: '' } })}\n\n` +
      `event: content_block_delta\ndata: ${JSON.stringify({ index: 0, delta: { type: 'text_delta', text: 'ok' } })}\n\n` +
      `event: content_block_stop\ndata: ${JSON.stringify({ index: 0 })}\n\n` +
      `event: message_delta\ndata: ${JSON.stringify({ delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 1 } })}\n\n` +
      `event: message_stop\ndata: {}\n\n`

    const script = [toolUse('t1', 'mcp__lat__create_meeting_note'), toolUse('t2', 'Read'), done]
    let turn = 0
    const anthropicFetch = async () => new Response(
      new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(script[turn++] ?? done)); c.close() } }),
      { status: 200 },
    )

    /** @type {Array<[string, unknown]>} */
    const seen = []
    for await (const _ of runAnthropicTurnManager(
      { prompt: 'go', options: { model: 'claude-sonnet-4-6', mcpServers: [{ name: 'lat', url: 'http://lat' }] } },
      {
        fetchFn: anthropicFetch,
        mcpFetchFn: mcpFetch,
        apiKey: 'sk-test',
        canUseTool: (name, _input, meta) => { seen.push([name, meta]); return { behavior: 'allow' } },
        runTool: async () => ({ content: 'builtin ok' }),
      },
    )) { /* drain */ }

    const mcpCall = seen.find(([n]) => n === 'mcp__lat__create_meeting_note')
    assert.ok(mcpCall, 'MCP 도구가 게이트를 지나야 한다')
    assert.equal(mcpCall[1].serverName, 'lat')
    assert.equal(mcpCall[1].originalName, 'create_meeting_note')
    assert.equal(mcpCall[1].annotations.readOnlyHint, false)

    const builtinCall = seen.find(([n]) => n === 'Read')
    assert.ok(builtinCall, '빌트인 도구도 게이트를 지나야 한다')
    assert.equal(builtinCall[1], undefined, '빌트인은 meta가 없어야 한다')
  })
})

describe('createMcpToolRegistry — 묶음 안내 · 쓰는 예시(T1-5 10/29)', () => {
  const routes = (instructions) => ({
    initialize: () => ({ protocolVersion: '2025-06-18', capabilities: {}, instructions }),
    'tools/list': () => ({
      tools: [
        {
          name: 'wiki_read',
          description: 'read',
          inputSchema: { type: 'object', properties: { page_name: { type: 'string' } }, required: ['page_name'] },
          _meta: { 'anthropic/inputExamples': [{ page_name: '회의록-1027.md' }] },
        },
      ],
    }),
  })

  it('우리 서버: 안내문이 묶음 안내가 되고 예시가 input_examples 로 실린다', async () => {
    const { fetchFn } = mockMcpServer({ routes: routes('위키 문서를 읽고 쓰는 묶음입니다. 자세한 설명.') })
    const reg = await createMcpToolRegistry([{ name: 'daiops-mcp', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    assert.equal(reg.serverNotes['daiops-mcp'], '위키 문서를 읽고 쓰는 묶음입니다.')
    assert.deepEqual(reg.tools[0].input_examples, [{ page_name: '회의록-1027.md' }])
  })

  it('바깥 서버: 안내문은 쓰되 예시는 싣지 않는다', async () => {
    const { fetchFn } = mockMcpServer({ routes: routes('바깥 서버 안내.') })
    const reg = await createMcpToolRegistry([{ name: 'lattice', url: 'http://mock' }], { fetchFn, lookupFn: stubLookup })
    assert.equal(reg.serverNotes.lattice, '바깥 서버 안내.')
    assert.equal('input_examples' in reg.tools[0], false)
  })
})

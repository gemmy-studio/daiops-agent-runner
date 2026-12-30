import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createChannelAuth, NONCE_HEADER, proofFor, requestMac, RETRY_HEADER, sha256Hex, SIGNATURE_HEADER } from './channel-auth.js'

const vectors = JSON.parse(readFileSync(new URL('./test-fixtures/runner-channel-vectors.json', import.meta.url), 'utf8'))
const TOKEN = 'token'
const NONCE = 'a'.repeat(32)
const PATH = '/v1/chat'

function sign(challenge, { token = TOKEN, method = 'POST', path = PATH, body = '{}', retryOf } = {}) {
  const bodyHash = sha256Hex(body)
  const signature = `v1.${challenge}.${bodyHash}.${requestMac(token, { challenge, method, path, bodyHash, retryOf })}`
  return { method, headers: { [SIGNATURE_HEADER]: signature, ...(retryOf && { [RETRY_HEADER]: retryOf }) } }
}

describe('클라우드와 같은 계산', () => {
  it('공용 자료의 답과 서명이 나온다', () => {
    const { token, nonce, challenge, proof, requests } = vectors
    assert.equal(proofFor(token, nonce, challenge), proof)
    for (const { method, path, sealed, retryOf, signature } of requests) {
      const bodyHash = sha256Hex(Buffer.from(sealed, 'base64'))
      assert.equal(`v1.${challenge}.${bodyHash}.${requestMac(token, { challenge, method, path, bodyHash, retryOf })}`, signature)
    }
  })
  it('머리글 이름은 소문자다(node 가 소문자로 준다)', () => {
    for (const name of [NONCE_HEADER, SIGNATURE_HEADER, RETRY_HEADER]) assert.equal(name, name.toLowerCase())
  })
})

describe('createChannelAuth', () => {
  it('1분이 지난 챌린지는 받지 않는다', () => {
    let now = 5_000
    const auth = createChannelAuth(TOKEN, { now: () => now })
    const early = auth.prove(NONCE).challenge
    const late = auth.prove(NONCE).challenge
    now += 59_000
    assert.ok(auth.verify(sign(early), PATH))
    now += 2_000
    assert.equal(auth.verify(sign(late), PATH), null)
    now += 60 * 60_000
    assert.ok(auth.verify(sign(auth.prove(NONCE).challenge), PATH))
    assert.equal(auth.verify(sign(early), PATH), null, '쓴 챌린지를 치운 뒤에도 다시 쓰지 못한다')
  })

  it('다른 러너(또는 다시 뜬 러너)가 내준 챌린지는 받지 않는다', () => {
    const before = createChannelAuth(TOKEN).prove(NONCE).challenge
    assert.equal(createChannelAuth(TOKEN).verify(sign(before), PATH), null)
  })

  it('챌린지 앞의 시각을 늘리면 받지 않는다', () => {
    const auth = createChannelAuth(TOKEN)
    const [, ...rest] = auth.prove(NONCE).challenge.split('-')
    assert.equal(auth.verify(sign(['zzzzzzzz', ...rest].join('-')), PATH), null)
  })

  it('본문을 1분 넘게 끌다가 마친 요청은 실행하지 않는다', () => {
    let now = 5_000
    const auth = createChannelAuth(TOKEN, { now: () => now })
    const accepted = auth.verify(sign(auth.prove(NONCE).challenge), PATH)
    const held = auth.verify(sign(auth.prove(NONCE).challenge), PATH)
    now += 60_000
    assert.equal(auth.accept(accepted), 'ok')
    now += 61_000
    assert.equal(auth.accept(held), 'revoked')
  })

  describe('401 을 받은 클라우드가 다시 보낼 때', () => {
    let now
    const setup = () => {
      now = 5_000
      const auth = createChannelAuth(TOKEN, { now: () => now })
      const first = auth.prove(NONCE).challenge
      const retry = (retryOf = first) => auth.verify(sign(auth.prove(NONCE).challenge, { retryOf }), PATH)
      return { auth, first, retry }
    }
    it('앞의 것을 이미 실행했으면 다시 실행하지 않는다. 12분 뒤에도 기억한다', () => {
      const { auth, first, retry } = setup()
      assert.equal(auth.accept(auth.verify(sign(first), PATH)), 'ok')
      assert.equal(auth.accept(retry()), 'duplicate')
      now += 13 * 60_000
      assert.equal(auth.accept(retry()), 'duplicate')
    })
    it('앞의 것이 오지 않았으면 실행하고, 늦게 온 앞의 것은 받지 않는다', () => {
      const { auth, first, retry } = setup()
      assert.equal(auth.accept(retry()), 'ok')
      assert.equal(auth.verify(sign(first), PATH), null)
    })
    it('앞의 것이 본문을 보내는 중이었으면 새 것만 실행한다', () => {
      const { auth, first, retry } = setup()
      const slow = auth.verify(sign(first), PATH)
      assert.equal(auth.accept(retry()), 'ok')
      assert.equal(auth.accept(slow), 'revoked')
    })
    it('앞의 것이 시한이 지나 거절됐거나 다른 러너의 것이면 실행한다', () => {
      const { auth, first, retry } = setup()
      now += 61_000
      assert.equal(auth.verify(sign(first), PATH), null)
      assert.equal(auth.accept(retry()), 'ok')
      assert.equal(auth.accept(retry(createChannelAuth(TOKEN).prove(NONCE).challenge)), 'unsure', '다시 뜨기 전의 러너가 받았을 수 있다')
      assert.equal(auth.accept(retry('아무 글자')), 'unsure')
    })
    it('다시 보낸다는 표시를 떼거나 바꾸면 받지 않는다', () => {
      const { auth, first } = setup()
      const request = sign(auth.prove(NONCE).challenge, { retryOf: first })
      delete request.headers[RETRY_HEADER]
      assert.equal(auth.verify(request, PATH), null)
      request.headers[RETRY_HEADER] = auth.prove(NONCE).challenge
      assert.equal(auth.verify(request, PATH), null)
    })
  })

  it('틀린 서명은 챌린지를 쓴 것으로 치지 않는다', () => {
    const auth = createChannelAuth(TOKEN)
    const { challenge } = auth.prove(NONCE)
    assert.equal(auth.verify(sign(challenge, { token: 'other' }), PATH), null)
    assert.equal(auth.verify(sign(challenge), '/v1/other'), null)
    assert.deepEqual(auth.verify(sign(challenge), PATH), { challenge, bodyHash: sha256Hex('{}'), retryOf: '' })
  })

  it('서명이 틀리면 함께 온 Bearer 로 넘어가지 않는다', () => {
    const auth = createChannelAuth(TOKEN)
    const req = sign(auth.prove(NONCE).challenge, { token: 'other' })
    req.headers.authorization = `Bearer ${TOKEN}`
    assert.equal(auth.verify(req, PATH), null)
  })

  for (const bad of ['', 'v1', 'v1...', `v1.${'a'.repeat(4000)}`, 'v2.x.y.z', `v1.1-${NONCE}-${'b'.repeat(64)}.${'c'.repeat(64)}`]) {
    it(`형식이 틀린 서명은 받지 않는다: ${bad.slice(0, 20) || '(빈 값)'}`, () => {
      assert.equal(createChannelAuth(TOKEN).verify({ method: 'POST', headers: { [SIGNATURE_HEADER]: bad } }, PATH), null)
    })
  }

  it('Bearer 는 값이 똑같을 때만 받는다', () => {
    const auth = createChannelAuth(TOKEN)
    const withBearer = (value) => auth.verify({ method: 'POST', headers: value === undefined ? {} : { authorization: value } }, PATH)
    assert.deepEqual(withBearer(`Bearer ${TOKEN}`), { challenge: null })
    for (const value of [undefined, '', 'Bearer ', `bearer ${TOKEN}`, `Bearer ${TOKEN}x`, 'Bearer toker']) assert.equal(withBearer(value), null)
  })
})

import { it } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createResponseSealer, openRequest, sealResponse } from './channel-seal.js'

const { token, challenge, requests, response } = JSON.parse(
  readFileSync(new URL('./test-fixtures/runner-channel-vectors.json', import.meta.url), 'utf8'),
)
const sealedBody = Buffer.from(requests[0].sealed, 'base64')

it('공용 자료의 본문을 풀고 같은 답을 만든다', () => {
  for (const { body, sealed } of requests) {
    assert.equal(openRequest(token, challenge, Buffer.from(sealed, 'base64')).toString(), body)
  }
  const sealer = createResponseSealer(token, challenge)
  const lines = [...response.chunks.map((c) => sealer.chunk(response.status, c)), sealer.end(response.status)]
  assert.deepEqual(lines, response.lines.map((l) => `${l}\n`))
})

it('한 글자라도 바뀌거나 잘리거나 토큰, 챌린지가 다르면 풀지 않는다', () => {
  for (let i = 0; i < sealedBody.length; i++) {
    const broken = Buffer.from(sealedBody)
    broken[i] ^= 1
    assert.throws(() => openRequest(token, challenge, broken), `${i}번째 바이트`)
  }
  for (const n of [1, 4, 12, 15, 16, 27, 28, sealedBody.length - 1]) assert.throws(() => openRequest(token, challenge, sealedBody.subarray(0, n)), `${n}바이트`)
  assert.throws(() => openRequest('other', challenge, sealedBody))
  assert.throws(() => openRequest(token, `${challenge}0`, sealedBody))
})

/** 쓴 것을 모으는 응답 대역. 진짜처럼 끝난 뒤에 쓰면 던진다 */
function fakeResponse() {
  const sent = []
  const put = (args) => {
    const [chunk] = args
    if (typeof chunk === 'string') {
      if (res.writableEnded) throw new Error('write after end')
      sent.push(chunk)
    }
    args.find((a) => typeof a === 'function')?.()
  }
  const res = {
    sent, statusCode: 200, headers: {}, writableEnded: false,
    setHeader(k, v) { this.headers[k] = v },
    write(...args) { put(args); return true },
    end(...args) { put(args); this.writableEnded = true; return this },
  }
  sealResponse(res, token, challenge)
  return res
}

it('쓰는 방법이 달라도 같은 답이 나가고 마침 함수가 불린다', () => {
  const res = fakeResponse()
  let finished = 0
  const done = () => { finished++ }
  res.write('가', 'utf-8', done)
  res.write(Buffer.from('가'), done)
  res.write('6162', 'hex')
  res.end(done)
  const sealer = createResponseSealer(token, challenge)
  assert.deepEqual(res.sent, [sealer.chunk(200, '가'), sealer.chunk(200, '가'), sealer.chunk(200, 'ab'), sealer.end(200)])
  assert.equal(finished, 3)
})

it('내용이 있든 없든 끝 줄로 끝난다. 두 번 끝내도 한 번만 나간다', () => {
  const sealer = createResponseSealer(token, challenge)
  const empty = fakeResponse()
  empty.end()
  empty.end()
  assert.deepEqual(empty.sent, [sealer.end(200)])
  const other = createResponseSealer(token, challenge)
  const full = fakeResponse()
  full.statusCode = 409
  full.end('{}')
  assert.deepEqual(full.sent, [other.chunk(409, '{}') + other.end(409)])
})

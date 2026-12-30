/**
 * 서명한 요청의 본문과 답을 암호문으로 주고받는다(CONTRACT.md 2-0).
 *
 * 증명(`channel-auth.js`)은 러너가 토큰을 안다는 것만 보인다. 둘 사이에서 그대로 전해 주는 프로그램이 있어도 내용을 읽거나
 * 답을 지어내지 못하게, 토큰과 챌린지에서 뽑은 열쇠로 감싼다. 챌린지는 요청마다 다르므로 열쇠도 요청마다 다르다.
 *
 * 계산은 클라우드 `src/lib/security/runner-token-protection/runner-seal.ts` 와 같아야 한다.
 */
import { createCipheriv, createDecipheriv, createHmac } from 'node:crypto'

const SEALED_HEADER = 'x-daiops-runner-sealed'
const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16

const keyFor = (token, purpose, challenge) =>
  createHmac('sha256', token).update(`daiops-runner-${purpose}-key-v1\n${challenge}`).digest()

/** 요청 본문을 푼다. 빈 본문은 감싸지 않는다. 풀리지 않으면 던진다 */
export function openRequest(token, challenge, body) {
  if (body.length === 0) return body
  const decipher = createDecipheriv(ALGORITHM, keyFor(token, 'request', challenge), body.subarray(0, IV_BYTES), { authTagLength: TAG_BYTES })
  decipher.setAuthTag(body.subarray(-TAG_BYTES))
  return Buffer.concat([decipher.update(body.subarray(IV_BYTES, -TAG_BYTES)), decipher.final()])
}

/**
 * 답의 조각을 하나씩 감싼 줄(base64)로 만든다. 조각마다 번호를 매겨, 순서가 바뀌거나 빠지면 받는 쪽에서 풀리지 않는다.
 * 상태 코드도 함께 묶는다. 실패를 성공으로 바꿔 전하지 못한다. `end` 는 답이 여기까지라는 줄이다(`.` 으로 시작한다)
 */
export function createResponseSealer(token, challenge) {
  const key = keyFor(token, 'response', challenge)
  let count = 0
  const seal = (aad, chunk) => {
    const iv = Buffer.alloc(IV_BYTES)
    iv.writeUInt32BE(count++, IV_BYTES - 4)
    const cipher = createCipheriv(ALGORITHM, key, iv, { authTagLength: TAG_BYTES })
    cipher.setAAD(Buffer.from(aad))
    return Buffer.concat([cipher.update(chunk), cipher.final(), cipher.getAuthTag()]).toString('base64')
  }
  return {
    chunk: (status, chunk) => `${seal(`${status}`, chunk)}\n`,
    end: (status) => `.${seal(`${status}|end`, '')}\n`,
  }
}

/**
 * 이 뒤로 `res` 에 쓰는 것을 모두 감싼다. 핸들러는 지금처럼 `write` 와 `end` 를 부른다. 내용이 없는 답에도 끝 줄은 나간다
 * @param {import('node:http').ServerResponse} res
 */
export function sealResponse(res, token, challenge) {
  const sealer = createResponseSealer(token, challenge)
  const write = res.write.bind(res)
  const end = res.end.bind(res)
  const lineOf = (chunk, encoding) =>
    sealer.chunk(res.statusCode, typeof chunk === 'string' ? Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf-8') : chunk)
  res.write = (chunk, encoding, done) => write(lineOf(chunk, encoding), typeof encoding === 'function' ? encoding : done)
  res.end = (...args) => {
    if (res.writableEnded) return end(...args)
    const [chunk, encoding] = args
    const last = chunk === undefined || chunk === null || typeof chunk === 'function' ? '' : lineOf(chunk, encoding)
    return end(last + sealer.end(res.statusCode), args.find((a) => typeof a === 'function'))
  }
  res.setHeader(SEALED_HEADER, '1')
}

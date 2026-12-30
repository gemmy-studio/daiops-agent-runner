/**
 * 클라우드와 러너가 토큰을 보내지 않고 서로를 확인하는 방법(CONTRACT.md 2-0).
 *
 * 종전에는 클라우드가 8430 포트에 누가 있든 토큰을 Bearer 로 보냈다. 러너가 잠시 내려간 사이 샌드박스 안의 다른 프로그램이
 * 그 포트를 잡으면 토큰을 받을 수 있었다.
 *
 *  1. 클라우드가 `/health` 에 챌린지를 싣는다. 러너는 토큰으로 계산한 답과, 요청 하나에 쓸 자기 챌린지를 돌려준다
 *  2. 클라우드는 답이 맞을 때만 요청을 보낸다. 요청에는 토큰 대신 러너의 챌린지, 방법, 주소, 본문을 묶은 서명을 싣는다
 *  3. 본문과 답은 암호문이다(`channel-seal.js`)
 *
 * 계산은 클라우드 `src/lib/security/runner-token-protection/runner-channel.ts` 와 같아야 한다. 두 저장소가 같은 시험 자료
 * (`test-fixtures/runner-channel-vectors.json`)로 확인한다.
 */
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export const NONCE_HEADER = 'x-daiops-runner-nonce'
export const SIGNATURE_HEADER = 'x-daiops-runner-auth'
/** 401 을 받고 다시 보낼 때, 앞서 쓴 챌린지. 앞의 것을 이미 받았으면 두 번 실행하지 않는다 */
export const RETRY_HEADER = 'x-daiops-runner-retry-of'

/** 러너가 내준 챌린지를 쓸 수 있는 시간. 시각은 러너 것만 보므로 클라우드와 시계가 달라도 된다 */
const CHALLENGE_TTL_MS = 60 * 1000
/** 본문까지 다 받는 데 더 주는 시간 */
const BODY_GRACE_MS = 60 * 1000
/** 쓴 챌린지를 기억하는 시간. 클라우드가 한 요청을 기다리는 가장 긴 시간(12분 30초)보다 길어야 한다 */
const REMEMBER_MS = 30 * 60 * 1000
const NONCE_RE = /^[0-9a-f]{32}$/
const SIGNATURE_RE = /^v1\.([0-9a-z]{1,12}-[0-9a-f]{32}-[0-9a-f]{64})\.([0-9a-f]{64})\.([0-9a-f]{64})$/

const hmac = (key, ...lines) => createHmac('sha256', key).update(lines.join('\n')).digest('hex')
const sameHex = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b))

export const sha256Hex = (body) => createHash('sha256').update(body).digest('hex')
export const proofFor = (token, nonce, challenge) => hmac(token, 'daiops-runner-proof-v1', nonce, challenge)
export const requestMac = (token, { challenge, method, path, bodyHash, retryOf = '' }) =>
  hmac(token, 'daiops-runner-request-v1', challenge, method, path, bodyHash, retryOf)

/**
 * @param {string} token
 * @param {{ now?: () => number }} [opts]
 */
export function createChannelAuth(token, { now = () => performance.now() } = {}) {
  // 내준 챌린지는 적어 두지 않는다. `/health` 는 누구나 부르므로 적으면 메모리가 는다. 서명해 두고 돌아온 것을 확인한다
  const issuerKey = randomBytes(32)
  /**
   * 쓴 챌린지. `accepted` 는 본문까지 맞아 실행한 것이다. 토큰을 아는 쪽만 늘릴 수 있다
   * @type {Map<string, { forgetAt: number, accepted: boolean, revoked: boolean }>}
   */
  const used = new Map()

  function issue() {
    const body = `${Math.floor(now()).toString(36)}-${randomBytes(16).toString('hex')}`
    return `${body}-${hmac(issuerKey, body)}`
  }

  /** 이 러너가 내준 챌린지면 내준 시각. 아니면 null */
  function issuedAt(challenge) {
    const body = challenge.slice(0, challenge.lastIndexOf('-'))
    return sameHex(challenge.slice(body.length + 1), hmac(issuerKey, body)) ? parseInt(body.split('-')[0], 36) : null
  }

  function remember(challenge, revoked = false) {
    // 넣은 차례가 곧 시간 차례다
    for (const [old, { forgetAt }] of used) {
      if (forgetAt > now()) break
      used.delete(old)
    }
    used.set(challenge, { forgetAt: now() + REMEMBER_MS, accepted: false, revoked })
  }

  return {
    /** `/health` 답에 실을 것. 챌린지가 없거나 형식이 틀리면 undefined */
    prove(nonce) {
      if (typeof nonce !== 'string' || !NONCE_RE.test(nonce)) return undefined
      const challenge = issue()
      return { proof: proofFor(token, nonce, challenge), challenge }
    },

    /**
     * 서명이 맞으면 `{ challenge, bodyHash, retryOf }`. 본문은 아직 읽기 전이라 부른 쪽이 읽은 뒤 `bodyHash` 와 견주고 `accept` 를 부른다.
     * 옛 앱의 Bearer 는 `{ challenge: null }`. 둘 다 아니면 null
     * @param {{ method?: string, headers: Record<string, string | string[] | undefined> }} req
     * @param {string} path
     */
    verify(req, path) {
      const signature = req.headers[SIGNATURE_HEADER]
      if (typeof signature === 'string') {
        const [, challenge, bodyHash, mac] = SIGNATURE_RE.exec(signature) ?? []
        const earlier = req.headers[RETRY_HEADER]
        const retryOf = typeof earlier === 'string' ? earlier : ''
        if (!challenge || !sameHex(mac, requestMac(token, { challenge, method: req.method ?? '', path, bodyHash, retryOf }))) return null
        const issued = issuedAt(challenge)
        if (issued === null || issued + CHALLENGE_TTL_MS <= now() || used.has(challenge)) return null
        remember(challenge)
        return { challenge, bodyHash, retryOf }
      }
      const a = Buffer.from(req.headers.authorization ?? '')
      const b = Buffer.from(`Bearer ${token}`)
      return a.length === b.length && timingSafeEqual(a, b) ? { challenge: null } : null
    },

    /**
     * 본문까지 맞는 요청을 실행하기 바로 전에 부른다.
     * - `duplicate`: 앞서 보낸 것을 이미 실행했다
     * - `revoked`: 클라우드가 이 요청을 포기하고 다시 보냈거나, 본문이 너무 늦게 왔다
     * - `unsure`: 다시 보낸 것인데 앞의 챌린지를 모른다. 다시 뜨기 전의 러너가 받았을 수 있다
     * @returns {'ok' | 'duplicate' | 'revoked' | 'unsure'}
     */
    accept({ challenge, retryOf }) {
      const mine = used.get(challenge)
      if (!mine || mine.revoked || issuedAt(challenge) + CHALLENGE_TTL_MS + BODY_GRACE_MS <= now()) return 'revoked'
      mine.accepted = true
      if (retryOf) {
        const earlier = used.get(retryOf)
        if (earlier?.accepted) return 'duplicate'
        if (!earlier && issuedAt(retryOf) === null) return 'unsure'
        // 아직 오는 중이거나 늦게 올 수 있다. 이제부터 받지 않는다
        if (earlier) earlier.revoked = true
        else remember(retryOf, true)
      }
      return 'ok'
    },
  }
}

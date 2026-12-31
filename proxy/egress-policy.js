/**
 * 바깥 통신 허용 목록(ADR 42 2단계, 2026-12-20 대표 결정 「이번에 함께 만든다」).
 *
 * 자식 셸(Bash 도구가 띄우는 curl, python, npm, 스킬 프로그램)의 아웃바운드가 주입 프록시를 지날 때 목적지 호스트를
 * 허용 목록과 대조한다. 목록은 cloud 가 materialize 응답의 `egress` 로 내려 준다(기본 목록 + 연동 + 그 AI 팀원의 추가 주소
 * + 자기 앱 주소). 모드는 셋이다.
 * - `observe`(기본): 막지 않는다. 지금까지와 같다(1단계 관측).
 * - `enforce`: 목록에 없는 호스트는 403 과 사유를 돌려주고 업스트림에 아무것도 보내지 않는다.
 * - 정책을 받지 못하면 `observe` 로 둔다. 켜지 않은 AI 팀원의 정상 업무를 막지 않기 위해서다.
 *
 * 이 목록만으로는 프록시를 쓰지 않는 길(HTTP_PROXY 를 지운 프로세스, 날 소켓)을 막지 못한다. 차단 중인 AI 팀원의 셸은 네트워크를 떼어
 * 프록시로만 나가게 한다(`net-isolation.js`, 0.49.0). 허용한 호스트 안에서 다른 곳으로 넘기는 것(domain fronting)은 남는다.
 *
 * 패턴: `example.com`(그 호스트만), `*.example.com`(하위 호스트만, `example.com` 자체는 아님). Claude Code
 * `WebFetch(domain:)` 와 GitHub Copilot 방화벽의 꼴을 따른다. 대소문자는 가리지 않는다.
 */

/** 샌드박스 안쪽 주소. 떼지 않은 셸에는 늘 허용한다. 바깥 통신이 아니다 */
const LOOPBACK = new Set(['localhost', '127.0.0.1', '::1'])

export const EGRESS_HOST_NOT_ALLOWED = 'egress_host_not_allowed'

/** 호스트 패턴 하나를 다듬는다. 꼴이 아니면 null */
export function normalizePattern(raw) {
  const p = String(raw ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!p) return null
  const body = p.startsWith('*.') ? p.slice(2) : p
  // 호스트 이름 글자만(포트, 경로, 스킴은 받지 않는다). 와일드카드는 맨 앞 한 번만
  if (!/^[a-z0-9.-]+$/.test(body) || body.includes('..') || body.startsWith('.') || body.startsWith('-')) return null
  if (!body.includes('.') && !LOOPBACK.has(body)) return null
  return p
}

/**
 * @param {{ mode?: string, allowHosts?: string[] } | null | undefined} input
 * @returns {{ mode: 'observe' | 'enforce', exact: Set<string>, suffixes: string[] }}
 */
export function buildEgressPolicy(input) {
  const mode = input?.mode === 'enforce' ? 'enforce' : 'observe'
  const exact = new Set()
  const suffixes = []
  for (const raw of Array.isArray(input?.allowHosts) ? input.allowHosts : []) {
    const p = normalizePattern(raw)
    if (!p) continue
    if (p.startsWith('*.')) suffixes.push(p.slice(1)) // '.example.com'
    else exact.add(p)
  }
  return { mode, exact, suffixes }
}

const plainHost = (host) => String(host ?? '').trim().toLowerCase().replace(/\.$/, '')

/** 이 호스트가 목록에 있나(모드와 무관) */
export function isHostAllowed(policy, host) {
  const h = plainHost(host)
  if (!h) return false
  if (LOOPBACK.has(h)) return true
  if (policy.exact.has(h)) return true
  return policy.suffixes.some((s) => h.endsWith(s))
}

/**
 * 네트워크를 뗀 셸의 요청을 막아야 하나. 막으면 응답 본문, 아니면 null.
 * 이 셸의 localhost 는 셸 안에 따로 있어 프록시로 올 일이 없다. 프록시가 받으면 러너 쪽 localhost 로 이어지므로 목록과 상관없이 막는다
 */
export function isolatedBlockPayload(policy, host) {
  if (LOOPBACK.has(plainHost(host))) {
    return JSON.stringify({
      error: EGRESS_HOST_NOT_ALLOWED,
      host,
      message: '이 명령의 localhost 는 명령 안에만 있습니다. 프록시를 거치지 말고 직접 접속하고, 서버는 같은 명령 안에서 띄우세요',
    })
  }
  // 허용 목록을 받기 전에는 아무 데도 보내지 않는다
  return policy?.mode === 'enforce' ? egressBlockPayload(policy, host) : egressPendingPayload(host)
}

function egressPendingPayload(host) {
  return JSON.stringify({
    error: 'egress_policy_pending',
    host,
    message:
      `이 AI 팀원의 바깥 통신 허용 목록을 아직 받지 못해 ${host} 에 보내지 않았습니다. 잠시 뒤 다시 시도하고, 계속되면 사람에게 알려 주세요. ` +
      '다른 주소로 돌아가거나 프록시를 끄려 하지 마세요',
  })
}

/**
 * 막아야 하나. 막으면 응답 본문(JSON 문자열)을, 아니면 null.
 * 본문은 64-error-messages.md B4 꼴(기계 코드 + 구조화 필드 + 사람 문장)이고 주입 프록시의 시크릿 403 과 같다.
 */
export function egressBlockPayload(policy, host) {
  if (!policy || policy.mode !== 'enforce') return null
  if (isHostAllowed(policy, host)) return null
  return JSON.stringify({
    error: EGRESS_HOST_NOT_ALLOWED,
    host,
    message:
      `${host} 은(는) 이 AI 팀원의 바깥 통신 허용 목록에 없어 막았습니다. 꼭 필요한 주소면 사람에게 이유를 말하고, ` +
      '매니저가 AI 팀원 설정의 허용 주소에 추가하도록 요청하세요. 다른 주소로 돌아가거나 프록시를 끄려 하지 마세요',
  })
}

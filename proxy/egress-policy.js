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
 * ⚠️ 보안 경계가 아니다. 프록시를 쓰지 않는 길(HTTP_PROXY 를 지운 프로세스, 날 소켓)은 여기를 지나지 않는다.
 * 그 길은 3단계(네트워크 계층) 몫이다. 이 단계의 목적은 흔한 유출과 실수를 막고, 막힌 이유를 AI 팀원과 사람에게 보이는 것이다.
 * 레퍼런스: Claude Code 샌드박스 문서도 프록시 허용 목록을 같은 한계로 적는다(domain fronting, 프록시 무시 도구).
 *
 * 패턴: `example.com`(그 호스트만), `*.example.com`(하위 호스트만, `example.com` 자체는 아님). Claude Code
 * `WebFetch(domain:)` 와 GitHub Copilot 방화벽의 꼴을 따른다. 대소문자는 가리지 않는다.
 */

/** 늘 허용: 샌드박스 안쪽 주소. 프록시를 지나도 바깥 통신이 아니다 */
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

/** 이 호스트가 목록에 있나(모드와 무관) */
export function isHostAllowed(policy, host) {
  const h = String(host ?? '').trim().toLowerCase().replace(/\.$/, '')
  if (!h) return false
  if (LOOPBACK.has(h)) return true
  if (policy.exact.has(h)) return true
  return policy.suffixes.some((s) => h.endsWith(s))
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

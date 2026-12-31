/**
 * Agent Runner 핸들러 — Anthropic API 스트림(raw HTTP, turn-manager 경유) 호출 + SSE 변환.
 * (Claude Agent SDK 자체는 미사용 — 출력은 SDK 호환 메시지 형식, llm-wrapper.js 참조.)
 * Plan Mode: 위험 도구 사용 시 canUseTool 훅에서 in-flight pause(T1).
 *
 * 순수 JS(ESM) — 컴파일 없이 실행 가능.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { statSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { ApprovalManager } from './approval-manager.js'
import { REQUEST_SECRET_TOOL, isValidSecretKey, isReservedKey, normalizeAllowedHosts } from './tools/request-secret.js'
import { REMEMBER_TOOL, isValidRememberContent, REMEMBER_CONTENT_MAX, isRememberFailure, blockedRememberGuidance } from './tools/remember.js'
import { FORGET_TOOL, REVISE_TOOL, isValidRuleText, MEMORY_RULE_MAX, resolveMemoryOps, readRuleTarget, formatRuleList } from './tools/memory-edit.js'
import { INSTALL_SYSTEM_PACKAGE_TOOL_NAME, REMOVE_SYSTEM_PACKAGE_TOOL_NAME, validatePackageNames, ensureApprovedSystemPackages } from './tools/install-system-package.js'
import { appendEvent, ensureBuffer, getEventsSince, getBufferState, forceCleanup } from './event-buffer.js'
import { postTerminalIngest } from './ingest-client.js'
import { runAnthropicSdkStream } from './llm-wrapper.js'
import { asyncIteratorWithFirstYieldRetry, classifyLlmError, sanitizeErrorDetail } from './retry-utils.js'
import { maskTokensInText, maskSecretValues } from './mcp-client.js'
import { maskPlaceholders } from './proxy/injection-core.js'
import { RepeatFailureGuard } from './repeat-failure-guard.js'
import { WikiBudget } from './wiki-budget.js'
import { logError } from './logger.js'
import { beginTurnIsolation } from './net-isolation.js'

/**
 * 샌드박스 기본 작업 디렉토리.
 * SYNC: src/lib/constants.ts `SANDBOX_PATHS.BASE`와 수동 동기.
 * 자세한 contract는 ./CONTRACT.md §1-1 참조.
 */
const DEFAULT_CWD = '/workspace'

/** 이 실행기 프로세스가 뜬 시각. 결재 · 차단 판정 로그에 함께 남겨 「그때 떠 있던 프로세스」를 가린다(2026-11-05). */
const RUNNER_STARTED_AT = new Date().toISOString()

/**
 * Phase B — 워크스페이스 secret store. 모듈 레벨(= agent-runner 프로세스 = 샌드박스/워크스페이스 1개
 * 수명)이라 handleChat(턴)마다 새로 만들지 않는다. 한 번 제공된 secret이 같은 샌드박스의 후속 턴에서도
 * 유지돼 "이미 사용 가능"으로 인식된다(턴마다 재요청되던 갭 해소). getToolEnv가 이 맵을 도구 자식 env로 주입.
 * agent-runner 한 프로세스는 한 워크스페이스만 서빙하므로 워크스페이스 스코프(교차 유출 없음).
 */
const workspaceSecrets = new Map()

/** 재시작 시 vault→writeWorkspaceEnv가 주입하는 파일. Bash가 BASH_ENV로 source해 자식 env로 export. */
const INTEGRATIONS_ENV_PATH = '/workspace/.integrations.env'

/**
 * 키가 .integrations.env(재시작 시 vault 주입분)에 export돼 있는지 확인. 있으면 Bash 자식이 BASH_ENV로
 * 이미 보유하므로 request_secret 재요청이 불필요하다. keyName은 isValidSecretKey(^[A-Z][A-Z0-9_]*$)로
 * 검증된 뒤에만 호출되므로 정규식 인젝션 안전.
 * @param {string} keyName
 * @returns {Promise<boolean>}
 */
async function isKeyInIntegrationsEnv(keyName) {
  try {
    const content = await readFile(INTEGRATIONS_ENV_PATH, 'utf8')
    return new RegExp(`^(?:export\\s+)?${keyName}=`, 'm').test(content)
  } catch {
    return false
  }
}

/**
 * cloud(params.model) 미전달 시 fallback.
 * agent-runner는 별개 npm 패키지(의존성 0)라 src/lib import 불가.
 * SYNC: src/lib/llm/models.ts `MODEL_REGISTRY.sonnet.id`와 수동 동기.
 * 자세한 contract는 ./CONTRACT.md §1-2 참조.
 */
const DEFAULT_FALLBACK_MODEL = 'claude-sonnet-5-6'

/** 결재 대기 기본 타임아웃 (10분). cloud가 Vercel timeout으로 끊겨도 T4/T5 resume으로 회복. */
const DEFAULT_APPROVAL_TIMEOUT_MS = 10 * 60 * 1000

/** Turn cap 도달 시 사용자 결재 없이 자동 연장하는 최대 횟수. 초과하면 깔끔 종료.
 *  비개발자에게 "도구 N/M턴 사용" 카운터를 노출하지 않는 게 목적 — 한도는 개발자 튜닝
 *  파라미터이지 사용자 의사결정 거리가 아님. */
const MAX_AUTO_EXTENSIONS = 3

/** 한 번 자동 연장 시 추가되는 turn budget. 기본 50 + 3회 연장 = 최대 140 silent. */
const AUTO_EXTEND_INCREMENT = 30

/** SDK maxTurns의 절대 상한. 자체 카운터가 단독 통제하므로 SDK는 brake 역할만. */
const SDK_HARD_MAX_TURNS = 300

/**
 * turn budget 도달 시 다음 행동 결정 (P1 — 호출자 명시 max_turns 하드캡).
 * - turnCount < budget: 'continue' (아직 여유)
 * - budget 도달 + 호출자가 max_turns 명시(maxTurnsHard): 'stop' (auto-extend 없이 정확히 그 턴에서 종료)
 * - budget 도달 + 미명시 + 연장 여유: 'extend' (자율 작업이 조기 종료되지 않게)
 * - budget 도달 + 연장 소진: 'stop'
 * @returns {'continue'|'extend'|'stop'}
 */
export function decideTurnBudget({ turnCount, turnBudget, extensionsUsed, maxTurnsHard, maxAutoExtensions }) {
  if (turnCount < turnBudget) return 'continue'
  if (!maxTurnsHard && extensionsUsed < maxAutoExtensions) return 'extend'
  return 'stop'
}

/**
 * SDK에 넘길 allowedTools 최종 목록 계산 (P3 — 배타적 화이트리스트).
 * - toolAllowlist 미지정: [빌트인 ∪ userTools] 그대로 (제한 없음).
 * - toolAllowlist 지정(위키 전용 등): 목록 밖 도구 제거(bare 매칭) → WebSearch/WebFetch server-side
 *   도구까지 request tools[]에서 빠져 웹 이탈 차단. **단** MCP 도구(mcp__daiops-mcp__wiki_search)는
 *   mcpServers로 별도 주입되어 [빌트인+userTools] 배열엔 없으므로, cloud(resolveToolAllowlist)가 정식
 *   이름으로 해석해 넣어준 mcp__ 항목을 되살려야 SDK가 노출한다(availability). 러너는 이름 구성 로직
 *   없이 opaque 식별자만 전달 — cloud=해석 단일지점, 러너=데이터 강제(ADR21).
 * @returns {string[]}
 */
export function resolveAllowedTools({ builtins, userTools, toolAllowlist, denyTools }) {
  let allowedTools = [...new Set([...(builtins ?? []), ...(userTools ?? [])])]
  // 서버측 도구(WebSearch/WebFetch)는 canUseTool 을 거치지 않으므로 channel deny 를 여기서 집행한다
  // (감사 A-301). 미확인 발신자 턴의 `buildUnverifiedToolOverrides` 가 두 도구를 deny 에 넣지만,
  // 종전에는 evaluatePolicy 에서만 읽혀 요청 tools[] 에 그대로 실렸다. 로컬 도구는 canUseTool 이 막는다.
  if (Array.isArray(denyTools) && denyTools.length > 0) {
    allowedTools = allowedTools.filter((t) => !(SERVER_SIDE_TOOL_NAMES.has(t) && denyTools.includes(t)))
  }
  if (Array.isArray(toolAllowlist) && toolAllowlist.length > 0) {
    allowedTools = allowedTools.filter((t) => {
      const bare = t.replace(/^mcp__.+?__/, '')
      return toolAllowlist.includes(t) || toolAllowlist.includes(bare)
    })
    const mcpAllowEntries = toolAllowlist.filter((t) => t.startsWith('mcp__'))
    if (mcpAllowEntries.length > 0) {
      allowedTools = [...new Set([...allowedTools, ...mcpAllowEntries])]
    }
  }
  return allowedTools
}

/**
 * SSE heartbeat 간격 (ms). 프록시/CDN idle timeout(일반적 60초)의 절반.
 * 결재 대기·도구 무응답 구간에서도 30초 안에 한 번씩 빈 comment를 push해
 * idle proxy timeout(SSE 무응답 종료)을 방지한다.
 * EventBuffer에는 누적하지 않음(seq 낭비 방지) — 휘발성 keepalive comment.
 *
 * 근거: 30s heartbeat tick으로 idle proxy timeout 방지.
 */
const HEARTBEAT_INTERVAL_MS = 30 * 1000

/**
 * 활성 res에 SSE comment(`: keepalive\n\n`)를 주기적으로 push.
 * 반환값은 stop 함수 — req close / 응답 종료 / 새 res로 swap 시 호출.
 *
 * @param {string} sessionId
 * @returns {() => void}
 */
function startHeartbeat(sessionId) {
  const tick = setInterval(() => {
    const res = activeSessions.get(sessionId)?.res
    if (!res || res.writableEnded) return
    try {
      res.write(': keepalive\n\n')
    } catch {
      /* 연결 끊김은 무시 — emitSseEvent와 동일한 invariant */
    }
  }, HEARTBEAT_INTERVAL_MS)
  tick.unref?.()
  return () => clearInterval(tick)
}

/**
 * SSE 이벤트를 전송 + EventBuffer(T4)에 누적.
 * 라이브 전송 대상 res는 activeSessions[sessionId].res에서 매번 조회 —
 * T5 resume이 res를 swap한 후에도 emit가 새 res로 흘러간다.
 * 세션이 없거나 res가 죽었어도 buffer 누적은 보장.
 *
 * @param {string} sessionId
 * @param {string} event
 * @param {Record<string, unknown>} data
 */
function emitSseEvent(sessionId, event, data) {
  const evt = appendEvent(sessionId, event, data)
  const payload = { ...data, seq: evt.seq, session_id: sessionId }
  const res = activeSessions.get(sessionId)?.res
  if (res && !res.writableEnded) {
    try {
      res.write(`event: ${event}\nid: ${evt.seq}\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      /* 연결 끊김은 무시 — buffer는 유지 */
    }
  }
}

/**
 * EventBuffer에 누적하지 않는 휘발성 SSE 이벤트 (tool_progress 등 도구 실행 중 라이브 tail).
 * seq를 부여하지 않으므로 resume 시 replay되지 않는다 — 진행 중 화면 갱신용 transient 신호.
 * heartbeat와 동일하게 buffer 누적 없이 활성 res로만 push.
 *
 * @param {string} sessionId
 * @param {string} event
 * @param {Record<string, unknown>} data
 */
function emitEphemeralSse(sessionId, event, data) {
  const res = activeSessions.get(sessionId)?.res
  if (res && !res.writableEnded) {
    try {
      res.write(`event: ${event}\ndata: ${JSON.stringify({ ...data, session_id: sessionId })}\n\n`)
    } catch {
      /* 연결 끊김 무시 — 휘발성이라 buffer 보존 불필요 */
    }
  }
}

/**
 * 연속 턴 안내 — history가 비어있지 않은(=진행 중 대화의 후속) 턴에만 system prompt 끝에 덧붙인다.
 * 후속 턴을 "첫 턴"으로 오인해 매번 재인사 + 세션 시작 절차를 반복하는 회귀를 막는다.
 * 멀티턴 대화 프레이밍은 실행 글루의 책임이므로 runner에 둔다 — 워크스페이스 고유의
 * 메모리/페르소나 구조 같은 도메인 규약은 호출자(system_prompt)가 소유한다.
 */
const CONTINUATION_NOTICE = `
## Continuing conversation (follow-up turn)

This call is a follow-up turn in an ongoing conversation, not the first turn of a new session. The prior conversation and tool results are the earlier messages in this conversation.

- Do not greet again ("hello", "I'm back", etc.) or re-introduce yourself — you have already done so.
- Do not repeat any session-start setup. It has already run this session; only revisit it if the user explicitly points at persistent memory/knowledge or instructs a fact change.
- Build on work already done in previous turns (file attachments, conversions, uploads, tool results) using the conversation history. Do not re-ask what was already handled or start over.
`.trim()

/** Tool 호출 정책 평가. 호출자가 보낸 policy(security/ask/allowlist)와 동일 스키마 —
 *  policy 미전달 시 아래 DEFAULT_POLICY(deny-on-miss)로 보수적 fallback. */
const RISKY_TOOL_NAMES = new Set(['Bash', 'Write', 'Edit', 'MultiEdit', 'NotebookEdit'])
/** Anthropic 서버측 도구 — 실행이 API 안에서 일어나 canUseTool 을 거치지 않는다. */
const SERVER_SIDE_TOOL_NAMES = new Set(['WebSearch', 'WebFetch'])
const SAFE_BINS = new Set(['jq', 'grep', 'cut', 'sort', 'uniq', 'head', 'tail', 'tr', 'wc'])

/**
 * 게이트 프로토콜 핸드셰이크. cloud가 `toolOverrides.v >= 2`를 선언하면 deny/ask/askSoft가
 * **전 등급**(외향발신·비가역·루틴·외부쓰기)을 담고 있다는 뜻이다.
 *
 * P3에서 러너의 도구 이름 목록 3종을 **삭제**했다 — 판정 지식이 양쪽에 있으면 한쪽만 고치는
 * 사고가 반복되기 때문(QA #31·#64). 러너는 이제 cloud가 보낸 데이터만 강제하는 실행기다.
 * 이름 목록이 존재하지 않으므로 드리프트라는 실패 모드 자체가 사라진다.
 *
 * cloud policy.ts `TOOL_GATES_PROTOCOL_VERSION`과 짝.
 */
const TOOL_GATES_PROTOCOL_MIN = 2
function cloudOwnsToolGates(overrides) {
  return Number(overrides?.v ?? 0) >= TOOL_GATES_PROTOCOL_MIN
}

/** 기본 정책 — 클라우드에서 policy를 보내지 않은 경우 fallback */
const DEFAULT_POLICY = {
  security: 'allowlist',
  ask: 'on-miss',
  askFallback: 'deny',
  allowlist: [],
}

/** /workspace/knowledge/ 하위 경로 감지용 프리픽스. SANDBOX_PATHS와 일치. */
const KNOWLEDGE_PATH_PREFIX = '/workspace/knowledge/'

/**
 * 도구 호출이 지식 경로 읽기인지 판정. 맞으면 {path, source} 반환, 아니면 null.
 * 클라우드 측에서 recordDocumentAccess(workspaceId, path, {context, source, messageId})로 연결.
 */
function detectKnowledgeAccess(toolName, input) {
  if (toolName === 'Read' || toolName === 'Grep') {
    const path = String(input.file_path ?? input.path ?? '')
    if (path.startsWith(KNOWLEDGE_PATH_PREFIX)) {
      return { path, source: toolName === 'Read' ? 'read' : 'grep' }
    }
    return null
  }
  // MCP wiki_read는 도구명이 'mcp__...__wiki_read' 형태로 올 수 있음.
  if (toolName.endsWith('wiki_read') || toolName === 'wiki_read') {
    const name = String(input.page ?? input.name ?? '')
    const category = String(input.category ?? '')
    if (!name) return null
    const path = category
      ? `${KNOWLEDGE_PATH_PREFIX}wiki/${category}/${name}`
      : `${KNOWLEDGE_PATH_PREFIX}wiki/${name}`
    return { path, source: 'wiki_read' }
  }
  return null
}

/** glob → RegExp (case-insensitive). `**` → `.*`, `*` → `[^/]*`, `?` → `.` */
function globToRegex(pattern) {
  let body = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        body += '.*'
        i++
      } else {
        body += '[^/]*'
      }
    } else if (ch === '?') {
      body += '.'
    } else if (/[a-z0-9_/-]/i.test(ch)) {
      body += ch
    } else {
      body += '\\' + ch
    }
  }
  return new RegExp(`^${body}$`, 'i')
}

function matchesAllowlist(value, patterns) {
  if (!Array.isArray(patterns) || patterns.length === 0) return false
  return patterns.some((p) => globToRegex(String(p)).test(value))
}

function extractBashHead(command) {
  const trimmed = String(command ?? '').trim()
  if (!trimmed) return null
  const tokens = trimmed.split(/\s+/)
  return { bin: tokens[0], args: tokens.slice(1) }
}

/** 인용부호 밖에 셸 메타문자로 취급되는 문자들. $( 와 서브셸은 ( 로 함께 걸린다. */
const SHELL_METACHARS = new Set([';', '&', '|', '<', '>', '`', '(', ')', '\n', '\r'])

/**
 * 인용부호(', ") 밖에 셸 메타문자가 있는지 검사한다 (SEC-T7).
 *
 * extractBashHead는 공백으로만 토큰을 쪼개 첫 토큰(bin)만 추출하므로, allowlist에 든 bin이
 * 명령 맨 앞에만 오면 `git log; curl 169.254.169.254 | sh` 같은 체인/파이프/서브셸이
 * 결재 없이 통과해 bash -c로 전체 실행된다. 메타문자가 인용부호 밖에 하나라도 있으면
 * safe-bin/allowlist 자동 통과를 막고 결재(plan_request)로 강등한다.
 * cloud(policy.ts hasUnquotedShellMetachar)와 동일 구현 — 드리프트 금지.
 */
export function hasUnquotedShellMetachar(command) {
  let quote = null
  const str = String(command ?? '')
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i++
        continue
      }
      // 큰따옴표 안에서도 셸은 명령 치환(`$(…)`·백틱)을 실행한다(감사 A-208). 작은따옴표 안은 리터럴.
      if (quote === '"' && (ch === '`' || (ch === '$' && str[i + 1] === '('))) return true
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === '\\') {
      i++
      continue
    }
    if (SHELL_METACHARS.has(ch)) return true
  }
  return false
}

/**
 * 엮인 명령을 부분 명령으로 쪼갠다(11/04). cloud `policy.ts splitSimpleCommandChain` 과 같은 구현, 드리프트 금지.
 *
 * 쪼개는 것은 인용 밖의 `&&` · `||` · `;` · `|` · 줄바꿈뿐이다. 그 밖의 메타문자(리다이렉트 · `&` · `|&` · 서브셸 ·
 * 백틱 · `$(`)가 하나라도 있으면 null(결재). 빈 조각도 null.
 */
export function splitSimpleCommandChain(command) {
  const str = String(command ?? '')
  const segments = []
  let current = ''
  let quote = null
  const push = () => {
    const seg = current.trim()
    current = ''
    if (!seg) return false
    segments.push(seg)
    return true
  }
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (quote) {
      if (quote === '"' && ch === '\\') {
        current += ch + (str[i + 1] ?? '')
        i++
        continue
      }
      if (quote === '"' && (ch === '`' || (ch === '$' && str[i + 1] === '('))) return null
      if (ch === quote) quote = null
      current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '\\') {
      current += ch + (str[i + 1] ?? '')
      i++
      continue
    }
    const next = str[i + 1]
    if ((ch === '&' && next === '&') || (ch === '|' && next === '|')) {
      if (!push()) return null
      i++
      continue
    }
    if (ch === '|' && next === '&') return null
    if (ch === ';' || ch === '|' || ch === '\n') {
      if (!push()) return null
      continue
    }
    if (SHELL_METACHARS.has(ch)) return null
    current += ch
  }
  if (quote) return null
  if (!push()) return null
  return segments
}

/** 혼자서는 하는 일이 없는 셸 내장 명령. 엮인 명령 안에서는 통과시킨다. cloud `NO_OP_SHELL_BUILTINS` 와 같다 */
const NO_OP_SHELL_BUILTINS = new Set(['cd', 'pushd', 'popd', 'chdir', 'true', ':'])

/**
 * Bash 명령의 allowlist 자동 통과 판정(11/04). 단독 명령은 종전과 같고, 엮인 명령은 쪼갠 조각이 전부 통과해야 한다.
 * cloud `policy.ts bashAllowlistReason` 과 같은 구현, 드리프트 금지.
 */
export function bashAllowlistReason(command, allowlist) {
  if (isDangerousCommand(command)) return null
  // 바깥으로 보내는 명령(망 도구, git push, gh)은 상시 허용에 든 bin 이어도 결재로 간다. 종전에는 위험 명령만 봐서
  // curl 을 상시 허용하면 다른 목적지로 보내는 curl 도 결재 없이 통과했다(보안 2차-가 1-2, 11/25 재현).
  // git fetch, pull 같은 반입은 종전대로 상시 허용을 따른다(내보내지 않는다)
  if (OUTWARD_SEND_RE.test(normalizeCommandForDetection(String(command ?? '')))) return null
  const chained = hasUnquotedShellMetachar(command)
  const segments = chained ? splitSimpleCommandChain(command) : [String(command ?? '')]
  if (!segments) return null
  let viaAllowlist = false
  for (const seg of segments) {
    const head = extractBashHead(seg)
    if (!head) return null
    if (chained && NO_OP_SHELL_BUILTINS.has(head.bin)) continue
    if (isSafeBinCall(head)) continue
    if (matchesAllowlist(head.bin, allowlist)) {
      viaAllowlist = true
      continue
    }
    return null
  }
  return viaAllowlist ? 'allowlist' : 'safe-bin'
}

// ── SEC-T3: sticky allowlist 안전성 (hermes approval.py 패턴 이식). cloud policy.ts와 동일 ──

const ANSI_REGEX = new RegExp(
  '[\\u001B\\u009B][[\\]()#;?]*' +
    '(?:(?:(?:;[-a-zA-Z\\d/#&.:=?%@~_]+)*|[a-zA-Z\\d]+(?:;[-a-zA-Z\\d/#&.:=?%@~_]*)*)?' +
    '|(?:\\d{1,4}(?:;\\d{0,4})*)?[\\dA-PR-TZcf-nq-uy=><~])',
  'g',
)

/** 위험 명령 탐지 전 정규화(ANSI/null 제거 + NFKC) — 난독화 우회 차단. */
function normalizeCommandForDetection(command) {
  return String(command ?? '')
    .replace(ANSI_REGEX, '')
    .replace(new RegExp('\\u0000', 'g'), '')
    .normalize('NFKC')
}

const INTERPRETER_BINS = new Set([
  'bash', 'sh', 'zsh', 'ksh', 'dash', 'fish', 'csh', 'tcsh',
  'python', 'python2', 'python3', 'node', 'nodejs', 'deno', 'bun',
  'ruby', 'perl', 'php', 'lua',
  'env', 'xargs', 'eval', 'exec',
  'sudo', 'doas', 'su', 'ssh', 'scp', 'sftp',
])

// 버전 접미 인터프리터(python3.11, node20, php8.2 등)는 위 정확 집합에 없으므로
// 접두 매칭으로 함께 차단한다. 누락 시 sticky allowlist 등록·위험탐지를 모두 우회한다.
const INTERPRETER_PREFIXES = [/^python\d/, /^node\d/, /^php\d/, /^ruby\d/, /^perl\d/]
function isInterpreterBin(name) {
  const n = String(name ?? '').toLowerCase()
  if (INTERPRETER_BINS.has(n)) return true
  return INTERPRETER_PREFIXES.some((re) => re.test(n))
}

const DANGEROUS_COMMAND_PATTERNS = [
  /\b(?:bash|sh|zsh|ksh|dash|fish)\s+-[^\s]*c(?:\s|$)/i,
  /\b(?:python[\d.]*|perl[\d.]*|ruby[\d.]*|node[\d.]*|nodejs|deno|bun|php[\d.]*)\s+-[ec]\s/i,
  /\b(?:python[\d.]*|perl[\d.]*|ruby[\d.]*|node[\d.]*|nodejs|deno|bun|php[\d.]*|bash|sh|zsh|ksh)\s*<</i,
  /\b(?:curl|wget)\b[^\n]*\|\s*(?:ba)?sh\b/i,
  /\bxargs\b[^\n]*\brm\b/i,
  /\bfind\b[^\n]*-exec\b/i,
  /\bchmod\s+\+x\b[^\n]*[;&|]+\s*\.\//i,
  /\beval\b/i,
]

export function isDangerousCommand(command) {
  const normalized = normalizeCommandForDetection(command)
  return DANGEROUS_COMMAND_PATTERNS.some((re) => re.test(normalized))
}

// -- ADR 21 §2.4: 샌드박스 격리 예외 --
//
// ⚠️ 이 블록의 정규식은 cloud `src/lib/daytona/policy.ts`와 **동일해야** 한다. Bash 명령은
// cloud가 볼 수 없고(샌드박스 안 canUseTool에서 실행 직전 판정) 여기가 유일한 게이트다.
// 과거 cloud만 공급망 규칙을 추가하고 여기를 빼먹어 `git clone`이 무결재 통과했다(QA #31).
// 주석 의존을 끊기 위해 `policy-sandbox-gate.json` 스냅샷 + parity 테스트로 강제한다 —
// 규칙을 바꾸려면 ①양쪽 코드 ②양쪽 스냅샷 ③스냅샷 minRunnerVersion ④러너 package.json 버전
// ⑤cloud AGENT_RUNNER_IMAGE 핀을 함께 올려야 테스트가 통과한다(어느 하나만 빠지면 실패).

/**
 * 네트워크 egress 도구. 샌드박스는 파일시스템만 격리되고 네트워크는 열려 있으므로,
 * 데이터 유출·원격 전송 벡터는 샌드박스 자동 허용에서 제외하고 결재로 남긴다.
 */
const NETWORK_TOOLS = ['curl', 'wget', 'nc', 'ncat', 'netcat', 'telnet', 'ssh', 'scp', 'sftp', 'ftp', 'rsync', 'socat']
const NETWORK_TOOL_SET = new Set(NETWORK_TOOLS)
const NETWORK_EGRESS_RE = new RegExp(`\\b(?:${NETWORK_TOOLS.join('|')})\\b`, 'i')
/** 상시 허용으로도 넘기지 않는 바깥 전송: 망 도구 전부, git push, gh(저장소, PR, 이슈를 바깥에 만든다) */
const OUTWARD_SEND_RE = new RegExp(`${NETWORK_EGRESS_RE.source}|\\bgit\\s+(?:-[cC]\\s+\\S+\\s+|--?\\S+\\s+)*push\\b|\\bgh\\s+\\S`, 'i')

/**
 * 공급망 반입 도구 — 원격에서 코드·패키지를 로컬로 받아오는 명령(git clone·npm/pip install 등).
 * 임의 원격 코드가 샌드박스로 유입되는 벡터라 curl/wget과 동일하게 결재로 남긴다.
 *
 * 네트워크를 유발하는 *서브커맨드*만 매칭한다 — git commit/status/add·npm run·pip list 등 로컬 전용
 * 명령은 통과시켜 과도한 결재 요구를 피한다. git은 옵션(-C dir, -c k=v, --opt)을 건너뛰고 원격
 * 서브커맨드를 본다.
 */
const SUPPLY_CHAIN_EGRESS_RE = new RegExp(
  [
    'git\\s+(?:-[cC]\\s+\\S+\\s+|--?\\S+\\s+)*(?:clone|fetch|pull|push|ls-remote|remote\\s+(?:add|set-url)|submodule\\s+(?:update|add))\\b',
    '(?:npm|pnpm|yarn|bun)\\s+(?:install|i|add|ci|dlx|create|exec|update|upgrade)\\b',
    'npx\\s',
    // gh 는 저장소, PR, 이슈를 바깥에 만들고 올린다(보안 2차-가 1-2, 11/25)
    'gh\\s+\\S',
    'uvx\\s',
    'pip[23]?\\s+(?:install|download)\\b',
    'python[23]?\\s+-m\\s+pip\\s+(?:install|download)\\b',
    '(?:uv|poetry|pipenv)\\s+(?:add|install|sync)\\b',
    'gem\\s+install\\b',
    'cargo\\s+(?:install|add)\\b',
    'go\\s+(?:get|install)\\b',
    '(?:apt|apt-get|dnf|yum|apk|zypper|pacman)\\s+(?:install|add|-S)\\b',
    'brew\\s+(?:install|tap)\\b',
    'docker\\s+(?:pull|run)\\b',
  ].join('|'),
  'i',
)

/**
 * 샌드박스 격리 예외 게이트의 정규식 묶음 — parity 테스트(`handler.policy.test.js`)가
 * `policy-sandbox-gate.json` 스냅샷과 `.source` 일치를 단정한다. 런타임 판정에는 쓰지 않는다.
 */
export const SANDBOX_GATE_REGEXES = {
  networkTools: NETWORK_TOOLS,
  networkEgress: NETWORK_EGRESS_RE,
  supplyChain: SUPPLY_CHAIN_EGRESS_RE,
  dangerousCommands: DANGEROUS_COMMAND_PATTERNS,
}

/**
 * 샌드박스 내부에서 결재 없이 허용해도 되는 Bash 명령인지
 * (원격실행·네트워크 egress·공급망 반입만 게이트).
 */
export function isSandboxSafeCommand(command) {
  const cmd = String(command ?? '')
  if (!cmd.trim()) return true
  if (isDangerousCommand(cmd)) return false
  const normalized = normalizeCommandForDetection(cmd)
  if (NETWORK_EGRESS_RE.test(normalized)) return false
  if (SUPPLY_CHAIN_EGRESS_RE.test(normalized)) return false
  return true
}

/**
 * 샌드박스 자유 쓰기에서 제외할 거버넌스 경로 — cloud 미전송 시 폴백.
 *
 * ⚠️ cloud `daytona/policy.ts` `PROTECTED_HARNESS_PATHS`와 **같은 값**이어야 한다.
 * 두 벌인 이유: 강제 지점이 러너인데 구버전 cloud는 이 목록을 안 보내므로, 러너가 자기
 * 기본값을 갖고 있어야 어떤 버전 조합에서도 닫힌다. parity 테스트가 동치를 단정한다.
 *
 * 여기 없는 것도 의도적이다 — `.daiops/MEMORY.md`는 시스템 프롬프트가 직접 쓰라고 지시하고,
 * `knowledge/`(위키)는 baked CLI(Bash)로 저장돼 Write 차단이 무의미하다.
 */
export const PROTECTED_HARNESS_PATHS = [
  '/workspace/.daiops/skills/',
  // 인재 스킬은 이 아래 레포 사본을 가리키는 링크로 심긴다. 위 줄은 링크 쪽만 막는다(cloud R25, v7)
  '/workspace/.daiops/harness/',
  '/workspace/.daiops/instructions/',
  '/workspace/.daiops/persona_overrides.yaml',
  '/workspace/schema/persona.yaml',
  '/workspace/.integrations.env',
]

/** 경로가 보호 대상인지. 접두사 매칭 — 디렉토리 항목은 `/`로 끝나 하위 전체를 덮는다. */
export function isProtectedHarnessPath(filePath, protectedPaths) {
  if (!filePath) return false
  return protectedPaths.some((p) => (p.endsWith('/') ? filePath.startsWith(p) : filePath === p))
}

/**
 * 파일 도구의 `file_path`를 절대경로로 푼다. 상대경로는 cwd(=sandboxRoot, 없으면 /workspace) 기준.
 * 보호 목록이 절대경로라 상대경로를 그대로 비교하면 `.daiops/skills/x` 가 빠져나간다.
 */
export function resolveToolFilePath(filePath, sandboxRoot) {
  const fp = String(filePath ?? '')
  if (!fp) return ''
  return path.posix.resolve(sandboxRoot || '/workspace', fp)
}

// Bash 가 보호 경로에 **쓰는지** 가르는 판정. 보는 것은 쓰기 목적지 하나다(회귀 R2 2-a: 종전에는 「경로 언급 +
// 명령 어딘가의 쓰기 낱말」이라 스킬 스크립트를 실행해 결과를 밖으로 리다이렉트하거나, 이름에 install 이 든 스킬을
// cat 하는 것까지 막았다). 정본 판정은 아니다: 스크립트 파일을 만들어 실행하는 우회는 명령 문자열로 못 막는다.
//
// 목적지로 보는 자리: 리다이렉트(`>`·`>>`·`&>`) 대상, `tee` 인자, `cp`·`install`·`rsync`·`ln` 의 마지막 인자(`-t DIR`
// 포함), `mv` 의 모든 경로 인자(옮겨 나가는 것도 스킬을 끄는 쓰기다), `rm`·`touch`·`mkdir`·`truncate`·`chmod` 등의
// 인자, `sed -i`·`perl -i` 의 파일 인자, `dd of=`, `tar -x … -C DIR`·`unzip -d DIR`. `cd` 는 따라가 상대경로를 푼다.
// 간접 쓰기(2026-11-25 보안 2차-가 2-1): `bash -c`·`sh -c`·`eval` 의 문자열은 다시 판정하고, `xargs` 로 넘기는 쓰기는
// 명령에 보호 이름이 보이거나 지금 폴더가 보호 경로 안이면 막고, `find -delete`·`-exec 쓰는 명령` 은 시작 경로가 보호 경로
// 이거나 그 안이거나 그 위(조상)면 막는다. 조상 규칙 때문에 `/workspace` 에서 `find . -name x -delete` 도 막힌다(보호 파일까지 닿는다).

/** 셸 단어로 쪼갠다. 따옴표는 벗기고, 분리자(`;` `&&` `||` `|` 개행)와 리다이렉트는 별도 토큰으로 남긴다. */
function tokenizeShell(command) {
  const tokens = []
  let cur = ''
  let has = false
  let quote = null
  const push = () => { if (has) tokens.push({ word: cur }); cur = ''; has = false }
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (quote) {
      if (ch === quote) { quote = null; continue }
      if (quote === '"' && ch === '\\' && i + 1 < command.length) { cur += command[++i]; continue }
      cur += ch
      continue
    }
    if (ch === "'" || ch === '"') { quote = ch; has = true; continue }
    if (ch === '\\' && i + 1 < command.length) { cur += command[++i]; has = true; continue }
    if (ch === ' ' || ch === '\t') { push(); continue }
    if (ch === '\n' || ch === ';') { push(); tokens.push({ op: ';' }); continue }
    if (ch === '&' && command[i + 1] === '&') { push(); tokens.push({ op: ';' }); i++; continue }
    if (ch === '|') { push(); tokens.push({ op: ';' }); if (command[i + 1] === '|') i++; continue }
    if (ch === '>' || (ch === '&' && command[i + 1] === '>')) {
      // 앞 글자가 숫자 하나뿐인 단어(2>)면 그 숫자는 fd 다.
      const fd = /^\d$/.test(cur) ? cur : null
      if (fd !== null) { cur = ''; has = false } else push()
      let j = ch === '&' ? i + 1 : i
      const append = command[j + 1] === '>'
      if (append) j++
      if (command[j + 1] === '&') { i = j + 1; continue } // 2>&1 · >&2 — fd 복제, 파일 아님
      tokens.push({ op: append ? '>>' : '>' })
      i = j
      continue
    }
    if (ch === '&') { push(); tokens.push({ op: ';' }); continue }
    cur += ch
    has = true
  }
  push()
  return tokens
}

const ARG_DEST_ALL = new Set(['rm', 'rmdir', 'touch', 'mkdir', 'truncate', 'chmod', 'chown', 'chgrp', 'unlink', 'shred', 'tee', 'mv'])
const ARG_DEST_LAST = new Set(['cp', 'install', 'rsync', 'ln'])
const COMMAND_PREFIXES = new Set(['sudo', 'nohup', 'time', 'env', 'command', 'exec', 'nice'])

/** 앞붙이(sudo, env, 변수 대입 등)를 건너뛴 명령 이름과 인자 */
function commandWords(words) {
  let k = 0
  while (k < words.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]) || COMMAND_PREFIXES.has(words[k]))) k++
  return { cmd: (words[k] ?? '').split('/').pop(), args: words.slice(k + 1) }
}

/** 한 단순 명령의 쓰기 목적지 후보(원문 그대로)를 뽑는다. */
function writeTargetsOf(words) {
  const { cmd, args } = commandWords(words)
  const positional = args.filter((a) => !a.startsWith('-'))
  const targets = []
  const optValue = (names) => {
    for (let i = 0; i < args.length; i++) {
      for (const n of names) {
        if (args[i] === n && args[i + 1]) targets.push(args[i + 1])
        else if (n.startsWith('--') && args[i].startsWith(n + '=')) targets.push(args[i].slice(n.length + 1))
        else if (!n.startsWith('--') && args[i].startsWith(n) && args[i].length > n.length && /^-[A-Za-z]$/.test(n)) targets.push(args[i].slice(n.length))
      }
    }
  }
  if (ARG_DEST_ALL.has(cmd)) targets.push(...positional)
  else if (ARG_DEST_LAST.has(cmd)) {
    optValue(['-t', '--target-directory'])
    if (positional.length > 0) targets.push(positional[positional.length - 1])
  } else if ((cmd === 'sed' || cmd === 'perl') && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) {
    // 첫 positional 은 스크립트(-e 가 없을 때). 나머지가 고칠 파일이다.
    // `--expression=스크립트` 꼴도 스크립트를 따로 준 것이다. 빠지면 고칠 파일을 스크립트로 보고 놓친다(트랙 G5)
    const hasExpr = args.some((a) => a === '-e' || a === '--expression' || a.startsWith('--expression='))
    targets.push(...(hasExpr ? positional : positional.slice(1)))
  } else if (cmd === 'dd') {
    for (const a of args) if (a.startsWith('of=')) targets.push(a.slice(3))
  } else if (cmd === 'tar' && args.some((a) => /^-?[A-Za-z]*x/.test(a) || a === '--extract')) {
    optValue(['-C', '--directory'])
  } else if (cmd === 'unzip') {
    optValue(['-d'])
  } else if (cmd === 'patch') {
    targets.push(...positional)
  }
  return targets
}

// 셸이 문자열을 다시 읽거나(`bash -c`, `eval`) 다른 명령에 인자를 넘기는(`xargs`, `find -exec`, `find -delete`) 꼴.
// 목적지가 명령 문자열의 그 자리에 없어 writeTargetsOf 만으로는 놓쳤다(보안 2차-가 2-1, 트랙 G5 의 todo 시험 넷).
const SHELL_BINS = new Set(['bash', 'sh', 'dash', 'zsh', 'ksh'])
const XARGS_VALUE_OPTS = new Set(['-a', '-d', '-E', '-I', '-L', '-n', '-P', '-s'])
const FIND_EXEC_OPTS = new Set(['-exec', '-execdir', '-ok', '-okdir'])
const MAX_SHELL_DEPTH = 3
/** 목적지를 풀 수 없을 때 보는 보호 이름. 이것이 명령에 보이면 막는다 */
const PROTECTED_NAME_RE = /\.daiops\/+(skills|harness|instructions|persona_overrides)|persona\.yaml|\.integrations\.env/

/** 이 명령이 무언가를 쓰거나 지울 수 있는가(목적지를 몰라도). 셸, eval, xargs 는 무엇이든 할 수 있어 쓴다고 본다 */
function mayWrite(words) {
  const { cmd, args } = commandWords(words)
  if (SHELL_BINS.has(cmd) || cmd === 'eval' || cmd === 'xargs' || cmd === 'find') return true
  if (ARG_DEST_ALL.has(cmd) || ARG_DEST_LAST.has(cmd) || cmd === 'dd' || cmd === 'patch' || cmd === 'unzip') return true
  if ((cmd === 'sed' || cmd === 'perl') && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith('--in-place'))) return true
  return cmd === 'tar' && args.some((a) => /^-?[A-Za-z]*x/.test(a) || a === '--extract')
}

/**
 * 간접 쓰기. scripts 는 다시 판정할 셸 문자열, targets 는 그 자리에서 보이는 목적지,
 * opaque 는 목적지를 모르는 쓰기(xargs 가 표준 입력으로 받는 인자), findRoots 는 find 가 지우거나 고칠 수 있는 시작 경로.
 */
function indirectWritesOf(words) {
  const { cmd, args } = commandWords(words)
  if (SHELL_BINS.has(cmd)) {
    const i = args.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a))
    return i >= 0 && args[i + 1] !== undefined ? { scripts: [args[i + 1]] } : null
  }
  if (cmd === 'eval') return args.length > 0 ? { scripts: [args.join(' ')] } : null
  if (cmd === 'xargs') {
    let i = 0
    while (i < args.length && args[i].startsWith('-')) i += XARGS_VALUE_OPTS.has(args[i]) ? 2 : 1
    const sub = args.slice(i)
    // 하위 명령이 없으면 echo 다. 쓰는 명령이면 보이는 목적지는 잡고, 표준 입력으로 올 목적지는 opaque 로 둔다
    return sub.length > 0 && mayWrite(sub) ? { targets: writeTargetsOf(sub), opaque: true } : null
  }
  if (cmd === 'find') {
    const firstExpr = args.findIndex((a) => a.startsWith('-') || a === '(' || a === '!')
    const roots = firstExpr < 0 ? args : args.slice(0, firstExpr)
    const expr = firstExpr < 0 ? [] : args.slice(firstExpr)
    let writes = expr.includes('-delete')
    for (let i = 0; i < expr.length && !writes; i++) {
      if (!FIND_EXEC_OPTS.has(expr[i])) continue
      let j = i + 1
      while (j < expr.length && expr[j] !== ';' && expr[j] !== '+') j++
      writes = mayWrite(expr.slice(i + 1, j))
    }
    return writes ? { findRoots: roots.length > 0 ? roots : ['.'] } : null
  }
  return null
}

/** find 시작 경로가 보호 경로이거나 그 안이거나 그 위(조상)인가. 위면 -name 등으로 보호 파일까지 닿는다 */
function findRootReachesProtected(root, protectedPaths) {
  if (isProtectedTarget(root, protectedPaths)) return true
  const prefix = root.endsWith('/') ? root : root + '/'
  return protectedPaths.some((p) => p.startsWith(prefix))
}

function resolveShellPath(word, cwd) {
  if (word === '~' || word.startsWith('~/')) return path.posix.resolve('/workspace', word.slice(2))
  return path.posix.resolve(cwd, word)
}

function isProtectedTarget(resolved, protectedPaths) {
  // 디렉토리 항목은 그 디렉토리 자체로 쓰는 것(`cp x …/skills`)도 잡는다.
  return isProtectedHarnessPath(resolved, protectedPaths) ||
    protectedPaths.some((p) => p.endsWith('/') && resolved === p.slice(0, -1))
}

/** Bash 명령이 거버넌스 경로를 쓰기 목적지로 삼는지. */
export function bashWritesProtectedPath(command, opts = {}) {
  return bashProtectedWriteTarget(command, opts) !== null
}

/** Bash 명령의 쓰기 목적지 중 처음 걸린 보호 경로(없으면 null). 거절 안내를 경로에 맞추는 데 쓴다. */
function bashProtectedWriteTarget(command, { cwd = '/workspace', protectedPaths = PROTECTED_HARNESS_PATHS, depth = 0 } = {}) {
  const text = String(command ?? '')
  const tokens = tokenizeShell(text)
  let dir = cwd
  let words = []
  const targets = []
  let indirectHit = null
  const flush = () => {
    if (words[0] === 'cd') {
      dir = words[1] ? resolveShellPath(words[1], dir) : '/workspace'
    } else if (words.length > 0) {
      for (const t of writeTargetsOf(words)) targets.push(resolveShellPath(t, dir))
      indirectHit ??= indirectProtectedHit(words)
    }
    words = []
  }
  const indirectProtectedHit = (w) => {
    const ind = indirectWritesOf(w)
    if (!ind) return null
    for (const t of ind.targets ?? []) targets.push(resolveShellPath(t, dir))
    for (const script of ind.scripts ?? []) {
      // 셸 안의 셸. 깊이를 넘으면 안을 못 본 것이라 보호 이름이 보일 때 막는다
      if (depth >= MAX_SHELL_DEPTH) { if (PROTECTED_NAME_RE.test(script)) return script; continue }
      const hit = bashProtectedWriteTarget(script, { cwd: dir, protectedPaths, depth: depth + 1 })
      if (hit !== null) return hit
    }
    for (const root of ind.findRoots ?? []) {
      const resolved = resolveShellPath(root, dir)
      if (findRootReachesProtected(resolved, protectedPaths)) return resolved
    }
    // xargs: 목적지가 표준 입력으로 온다. 명령에 보호 이름이 보이거나 지금 폴더가 보호 경로 안이면 막는다
    if (ind.opaque && (PROTECTED_NAME_RE.test(text) || isProtectedTarget(dir, protectedPaths))) return dir
    return null
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.op === ';') { flush(); continue }
    if (t.op === '>' || t.op === '>>') {
      const next = tokens[i + 1]
      if (next && next.word !== undefined) { targets.push(resolveShellPath(next.word, dir)); i++ }
      continue
    }
    words.push(t.word)
  }
  flush()
  // 변수·치환이 남은 목적지는 풀 수 없다. 보호 경로 이름이 보이면 막는 쪽으로 판정한다.
  return targets.find((t) => (/[$`]/.test(t) ? PROTECTED_NAME_RE.test(t) : isProtectedTarget(t, protectedPaths))) ?? indirectHit
}

/**
 * 거버넌스 경로 쓰기는 전권(`security:'full'`)·샌드박스 자유 쓰기보다 먼저 막는다(감사 A-601).
 * 정식 창구(skill_manage·/remember)는 승인 원장을 지나는데, 파일 도구로 직접 쓰면 그걸 건너뛴다
 * (`active/` 폴더에 있으면 곧 활성이다).
 *
 * **결재 없이 거절한다**(2026-10-22 사용자 결정, cloud 21번 문서 §3.4 「권한 계층」). 종전에는 결재 채널이 있으면
 * 카드를 띄웠는데, 대화 중 멤버가 그 카드를 승인하면 매니저가 「수정 안 함」으로 둔 항목도 바뀌었다. 업무 방식은
 * 정식 도구로만 고쳐 세 칸 판정을 반드시 거친다(GitHub 보호 브랜치 · Claude Code 보호 파일과 같은 「자원에서 지킨다」).
 * @returns {null | { kind: 'deny', reason: 'protected-path', toolName: string, commandSummary: string }}
 */
// ── 인재 결과물 전 확인(talent gates, 0.45.0) ─────────────────────────────────────
// 인재 설정(daiops.yaml `gates`)이 「이 명령 전에 이 파일, 폴더가 있어야 한다」를 적으면 클라우드가 정책 칸
// `talentGates` 로 싣고, 여기서 Bash 실행 직전에 본다. 빠졌으면 결재 없이 거절하고 무엇을 먼저 하라는 문장을
// 모델에게 돌려준다(Claude Code PreToolUse 훅의 「실행 직전 차단 + 이유 문장」). 목적은 잊은 단계를 막는 것이지
// 악의 우회를 막는 것이 아니다: 못 푸는 경로(변수, 치환)는 막지 않는다. 칸이 없으면 종전과 같다.
// 계획: 아카이브 3-t2-talent/261220-plan-talent-deliverable-gates.md
export const TALENT_GATE_LIMITS = Object.freeze({ gates: 8, pattern: 200, requires: 4 })

const defaultGateFs = { statSync, readdirSync }

/** 비어 있지 않은 파일(`file`) 또는 비어 있지 않은 폴더(`dir`)인지 */
function pathHasContent(p, kind, fsImpl) {
  try {
    const st = fsImpl.statSync(p)
    if (kind === 'dir') return st.isDirectory() && fsImpl.readdirSync(p).length > 0
    return st.isFile() && st.size > 0
  } catch {
    return false
  }
}

function isDirectoryAt(p, fsImpl) {
  try { return fsImpl.statSync(p).isDirectory() } catch { return false }
}

/**
 * Bash 명령이 걸리는 인재 게이트 중 처음으로 조건이 빠진 것.
 * 명령을 단순 명령으로 쪼개 `cd` 를 따라가고, 앞붙이(env, sudo 등)를 뗀 「명령 이름 + 인자」에 `before` 정규식을 댄다.
 * 기준 폴더는 그 조각의 작업 폴더다. `root: 'arg-dir'` 이면 인자 중 처음으로 실제 폴더인 것을 기준으로 삼는다
 * (`hyperframes render ./my-video` 처럼 프로젝트 폴더를 인자로 받는 명령).
 * @returns {null | { gate: object, missing: string[], root: string }}
 */
export function talentGateMiss(gates, command, { cwd = '/workspace', fsImpl = defaultGateFs } = {}) {
  if (!Array.isArray(gates) || gates.length === 0) return null
  const usable = []
  for (const g of gates.slice(0, TALENT_GATE_LIMITS.gates)) {
    if (!g || typeof g.before !== 'string' || g.before.length === 0 || g.before.length > TALENT_GATE_LIMITS.pattern) continue
    if (!Array.isArray(g.requires) || g.requires.length === 0) continue
    try { usable.push({ g, re: new RegExp(g.before) }) } catch { /* 클라우드 심사가 거른다. 여기서는 건너뛴다 */ }
  }
  if (usable.length === 0) return null
  const tokens = tokenizeShell(String(command ?? ''))
  let dir = cwd
  let words = []
  let miss = null
  const check = () => {
    if (words[0] === 'cd') {
      dir = words[1] ? resolveShellPath(words[1], dir) : cwd
    } else if (words.length > 0 && !miss) {
      const { cmd, args } = commandWords(words)
      const line = [cmd, ...args].join(' ')
      for (const { g, re } of usable) {
        if (!re.test(line)) continue
        let root = dir
        if (g.root === 'arg-dir') {
          const hit = args.find((a) => !a.startsWith('-') && !/[$`]/.test(a) && isDirectoryAt(resolveShellPath(a, dir), fsImpl))
          if (hit) root = resolveShellPath(hit, dir)
        }
        const missing = []
        for (const r of g.requires.slice(0, TALENT_GATE_LIMITS.requires)) {
          const kind = typeof r?.dir === 'string' ? 'dir' : typeof r?.file === 'string' ? 'file' : null
          if (!kind) continue
          const rel = r[kind]
          if (/[$`]/.test(rel)) continue
          if (!pathHasContent(resolveShellPath(rel, root), kind, fsImpl)) missing.push(rel)
        }
        if (missing.length > 0) { miss = { gate: g, missing, root }; break }
      }
    }
    words = []
  }
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t.op === ';') { check(); continue }
    if (t.op === '>' || t.op === '>>') { i++; continue }
    words.push(t.word)
  }
  check()
  return miss
}

/** 막힌 게이트의 문장. 모델이 읽고 빠진 단계를 하러 간다 */
function talentGateGuidance({ gate, missing, root }) {
  const who = typeof gate.talent === 'string' && gate.talent ? ` (${gate.talent})` : ''
  const id = typeof gate.id === 'string' ? gate.id : 'gate'
  const extra = typeof gate.message === 'string' && gate.message.trim() ? ` ${gate.message.trim().slice(0, 600)}` : ''
  return `Blocked by talent gate "${id}"${who}: missing or empty ${missing.join(', ')} in ${root}.${extra} Retrying as is will be blocked again: do the missing step first, then retry the command.`
}

function guardTalentGates(policy, toolName, input) {
  if (toolName !== 'Bash') return null
  const miss = talentGateMiss(policy?.talentGates, input?.command, { cwd: policy?.sandboxRoot || '/workspace' })
  if (!miss) return null
  return { kind: 'deny', reason: 'talent-gate', toolName, commandSummary: summarizeToolInput(toolName, input), guidance: talentGateGuidance(miss) }
}

/** 파일을 쓰는 내장 도구. MultiEdit 도 같은 `file_path` 를 받는다 */
const FILE_WRITE_TOOL_NAMES = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])

function guardProtectedHarnessWrite(policy, toolName, input) {
  const protectedPaths = Array.isArray(policy?.protectedPaths) ? policy.protectedPaths : PROTECTED_HARNESS_PATHS
  let hit = null
  if (toolName === 'Bash') {
    hit = bashProtectedWriteTarget(input?.command, { cwd: policy?.sandboxRoot || '/workspace', protectedPaths })
  } else if (FILE_WRITE_TOOL_NAMES.has(toolName)) {
    const resolved = resolveToolFilePath(input?.file_path ?? input?.notebook_path, policy?.sandboxRoot)
    if (isProtectedHarnessPath(resolved, protectedPaths)) hit = resolved
  }
  if (hit === null) return null
  // 보호 경로 자체가 아니라 그 위 폴더에서 걸린 것(find 조상 규칙)이면 시작 경로를 좁혀 다시 하라고 안내한다(보안 검토 11-25)
  const reachesFromAbove = !isProtectedTarget(hit, protectedPaths) && findRootReachesProtected(hit, protectedPaths)
  const pathKind = reachesFromAbove ? 'scope' : protectedPathKind(hit)
  return { kind: 'deny', reason: 'protected-path', toolName, commandSummary: summarizeToolInput(toolName, input), ...(pathKind ? { pathKind } : {}) }
}

/**
 * 막힌 경로의 종류. 위키 폴더 · 기억 파일 · 표기 기준 파일은 앱이 메신저 턴에만 보호 경로에 더한다
 * (앱 `messenger-file-paths.ts`). 그 셋을 스킬 · 성격 파일과 같은 안내로 거절하면 직원이 엉뚱한 도구를 고른다
 * (11/06 3번 러너 0.39.1: 위키 Write 가 막혔는데 skill_patch · remember 를 안내받았다).
 */
function protectedPathKind(target) {
  const t = String(target)
  if (t === '/workspace/knowledge' || t.startsWith('/workspace/knowledge/')) return 'wiki'
  if (t === '/workspace/.daiops/MEMORY.md') return 'memory'
  if (t === '/workspace/schema/knowledge.md') return 'schema'
  return null
}

/** file_path가 샌드박스 루트 하위인지 (경로 탈출 `..` 거부, 상대경로는 cwd=sandboxRoot 기준 내부). */
export function isUnderSandbox(filePath, sandboxRoot) {
  const fp = String(filePath ?? '')
  if (!fp || !sandboxRoot) return false
  if (fp.includes('..')) return false
  if (fp === sandboxRoot || fp.startsWith(sandboxRoot + '/')) return true
  if (!fp.startsWith('/')) return true
  return false
}

export function isSafeAllowlistPattern(pattern) {
  const p = String(pattern ?? '').trim()
  if (!p) return false
  if (p.endsWith('/*')) {
    const base = p.slice(0, -2)
    return /^[a-zA-Z0-9_./-]+$/.test(base) && !base.includes('..') && !base.includes('*')
  }
  if (!/^[a-zA-Z0-9_.-]+$/.test(p)) return false
  if (isInterpreterBin(p)) return false
  // 망 밖 전송 도구는 상시 허용으로 등록하지 않는다(목적지를 가리지 못한다). gh 는 공급망 정규식이 같은 이유로 막는다
  if (NETWORK_TOOL_SET.has(p) || p === 'gh') return false
  return true
}

const CACHE_DIR = '/workspace/knowledge/sources/uploads/.cache'

function unquoteShellToken(token) {
  if (typeof token !== 'string' || token.length < 2) return token.replace(/\\(.)/g, '$1')
  const first = token[0]
  const last = token[token.length - 1]
  if (first === '"' && last === '"') {
    return token.slice(1, -1).replace(/\\(["$`\\])/g, '$1')
  }
  if (first === "'" && last === "'") {
    return token.slice(1, -1)
  }
  return token.replace(/\\(.)/g, '$1')
}

function doubleQuoteForShell(s) {
  return `"${String(s).replace(/(["$`\\])/g, '\\$1')}"`
}

/**
 * LLM이 cli.js read* 결과를 `.cache/<X>.md`로 redirect할 때, 출력 경로의 basename을
 * **입력 path basename으로 강제 정정**해 SDK에 돌려준다.
 *
 * 배경: 시스템 프롬프트가 `node /opt/document-X/cli.js read<Type> <in> > <.cache/X.md>`
 * 같은 패턴을 권장하는데(cloud `DOCUMENT_CLI`가 baked 경로에서 파생), LLM이 출력 경로를 자기 토큰으로 재생산하면서
 *   1) 한국어 한 글자를 한자로 hallucinate (예: '반' → '般')
 *   2) 공백/괄호/따옴표를 임의 정리
 * 가 함께 일어나 캐시 파일명이 원본과 어긋난다. 이 함수가 SDK가 명령을 실행하기 전에
 * `>` 다음 토큰을 결정론적으로 교정한다.
 *
 * 동작 조건 (모두 충족 시에만 변환, 아니면 원본 그대로):
 *  - command에 `/cli.js read<Word> ` 가 포함
 *  - 그 뒤에 `>` 또는 `>>` 리다이렉트가 등장 (stderr `2>` 제외)
 *  - 리다이렉트 우측 첫 토큰이 `.cache/` 경로 (잘못된 redirect를 마구 바꾸지 않도록)
 *
 * 안전 인용: 입력 basename에 공백/괄호/한국어/따옴표가 있을 수 있어 큰따옴표로 묶고
 * `"`, `$`, `` ` ``, `\` 만 이스케이프 (셸 전개 차단).
 *
 * @param {string} command
 * @returns {string} 교정된 명령 또는 원본
 */
export function correctCacheRedirect(command) {
  if (typeof command !== 'string' || command.length === 0) return command
  if (!/\/cli\.js\s+read\w+\s/.test(command)) return command

  // redirect operator + 우측 첫 토큰 매칭. 앞에 숫자(2>, 1>)가 붙으면 fd redirect라 제외.
  const redirectRe = /(^|[^0-9])(\s)(>>?)(\s+)("[^"]*"|'[^']*'|\S+)/
  const match = redirectRe.exec(command)
  if (!match) return command

  const matchStart = match.index + match[1].length
  const fullMatch = match[0].slice(match[1].length)
  const leadingWs = match[2]
  const redirectOp = match[3]
  const innerWs = match[4]
  const oldOutputToken = match[5]

  const oldOutputPath = unquoteShellToken(oldOutputToken)
  if (!oldOutputPath.includes('/.cache/')) return command

  // 좌측에서 input path 토큰 추출 (redirect 직전의 마지막 인용/비공백 토큰).
  const leftPart = command.slice(0, matchStart)
  const inputTokenRe = /("[^"]*"|'[^']*'|\S+)\s*$/
  const tokMatch = inputTokenRe.exec(leftPart)
  if (!tokMatch) return command

  const inputPath = unquoteShellToken(tokMatch[1])
  const lastSlash = inputPath.lastIndexOf('/')
  const inputBase = lastSlash >= 0 ? inputPath.slice(lastSlash + 1) : inputPath
  if (!inputBase) return command

  const correctedPath = `${CACHE_DIR}/${inputBase}.md`
  const safeOutput = doubleQuoteForShell(correctedPath)

  const before = command.slice(0, matchStart + leadingWs.length + redirectOp.length + innerWs.length)
  const after = command.slice(matchStart + fullMatch.length)
  return before + safeOutput + after
}

/** Bash 도구에 한해 input.command를 correctCacheRedirect로 교정해 새 input 객체를 반환. */
function applyCacheRedirectCorrection(toolName, input) {
  if (toolName !== 'Bash' || !input || typeof input.command !== 'string') return input
  const corrected = correctCacheRedirect(input.command)
  if (corrected === input.command) return input
  return { ...input, command: corrected }
}

function isSafeBinCall(head) {
  if (!head || !SAFE_BINS.has(head.bin)) return false
  for (const arg of head.args) {
    if (arg.startsWith('-')) continue
    if ((arg.startsWith("'") && arg.endsWith("'")) || (arg.startsWith('"') && arg.endsWith('"'))) continue
    return false
  }
  return true
}

/**
 * 설치 요청 판정(위 evaluatePolicy 참조). 시험을 위해 따로 둔다.
 * 매번 결재다. 전에 결재한 꾸러미라도 다시 묻는다(대표 11-27 「프로그램 설치 얘기니 매번 승인을 하자」). 0.42.x 는 승인 목록에
 * 든 이름이면 통과시켰다. 승인 목록은 이제 「재구성 뒤 다시 깔 것」과 「지워도 되는 것」의 목록이다
 */
export function evaluateSystemPackageInstall(policy, input, hasUiChannel) {
  const summary = summarizeToolInput(INSTALL_SYSTEM_PACKAGE_TOOL_NAME, input)
  const v = validatePackageNames(input)
  if (!v.ok) return { kind: 'allow', reason: 'install-invalid-input' }
  if (!hasUiChannel) return { kind: 'deny', reason: 'install-needs-approval', toolName: INSTALL_SYSTEM_PACKAGE_TOOL_NAME, commandSummary: summary }
  return { kind: 'plan_request', reason: 'install-package', toolName: INSTALL_SYSTEM_PACKAGE_TOOL_NAME, commandSummary: summary }
}

/**
 * 제거 요청 판정. 설치와 같이 매번 결재(대표 11-27 「제거도 동일해」). 승인 목록(이 길로 깐 것)에 없는 이름은 결재로 올리지 않고
 * 막는다. 기본 이미지 꾸러미를 결재 카드에 올려 사람이 실수로 누르게 하지 않으려는 것이다(이미지 목록 검사는 도구가 한 번 더 한다)
 */
export function evaluateSystemPackageRemove(policy, input, hasUiChannel) {
  const summary = summarizeToolInput(REMOVE_SYSTEM_PACKAGE_TOOL_NAME, input)
  const v = validatePackageNames(input)
  if (!v.ok) return { kind: 'allow', reason: 'remove-invalid-input' }
  const approved = Array.isArray(policy?.approvedSystemPackages) ? policy.approvedSystemPackages : []
  if (!v.names.every((n) => approved.includes(n))) {
    return { kind: 'deny', reason: 'remove-not-installed-by-request', toolName: REMOVE_SYSTEM_PACKAGE_TOOL_NAME, commandSummary: summary }
  }
  if (!hasUiChannel) return { kind: 'deny', reason: 'remove-needs-approval', toolName: REMOVE_SYSTEM_PACKAGE_TOOL_NAME, commandSummary: summary }
  return { kind: 'plan_request', reason: 'remove-package', toolName: REMOVE_SYSTEM_PACKAGE_TOOL_NAME, commandSummary: summary }
}

function summarizeToolInput(toolName, input) {
  if (toolName === 'Bash') return String(input.command ?? '').slice(0, 200)
  if (toolName === INSTALL_SYSTEM_PACKAGE_TOOL_NAME || toolName === REMOVE_SYSTEM_PACKAGE_TOOL_NAME) {
    const names = Array.isArray(input?.packages) ? input.packages.map(String).join(', ') : ''
    return `${names}: ${String(input?.reason ?? '')}`.slice(0, 200)
  }
  if (toolName === 'Write' || toolName === 'Edit' || toolName === 'NotebookEdit') {
    return String(input.file_path ?? '').slice(0, 200)
  }
  // 발신형 입력(수신자 + 본문)은 `→ 받는이: 내용`으로 요약한다. **입력 모양**으로 판정하므로
  // 도구 이름 목록이 필요 없다 — P3에서 게이트 목록을 지우면서 표시 로직도 이름 의존을 끊었다.
  // 새 발신 도구가 생겨도 목록 등록 없이 자동으로 같은 요약을 받는다.
  const recipient = input.channel_id ?? input.user_id ?? input.to
  const body = input.text ?? input.body ?? input.content
  if (recipient !== undefined && body !== undefined) {
    return `→ ${String(recipient)}: ${String(body)}`.slice(0, 200)
  }
  try {
    return JSON.stringify(input).slice(0, 200)
  } catch {
    return ''
  }
}

/** 결재 요청에 싣는 원래 인자 상한(직렬화 바이트). 넘으면 싣지 않는다 */
export const PLAN_TOOL_INPUT_MAX_BYTES = 120_000

/** 결재 요청 SSE 에 실을 `tool_input` 칸. 객체가 아니거나 너무 크면 빈 객체(칸 없음) */
export function toolInputField(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  try {
    const json = JSON.stringify(input)
    return Buffer.byteLength(json, 'utf8') <= PLAN_TOOL_INPUT_MAX_BYTES ? { tool_input: input } : {}
  } catch {
    return {}
  }
}

/**
 * 결재자가 고친 칸을 원래 인자에 얹는다(0.34.0). 고칠 수 있는 칸과 값 검사는 cloud 가 한다(`editable-input.ts`).
 * 여기서는 방어만 한다: 문자열 값만 얹고, 객체가 아니면 원래 인자 그대로
 */
export function mergeEditedInput(input, edited) {
  if (!edited || typeof edited !== 'object' || Array.isArray(edited)) return input
  if (!input || typeof input !== 'object' || Array.isArray(input)) return input
  const merged = { ...input }
  for (const [key, value] of Object.entries(edited)) {
    if (typeof value === 'string') merged[key] = value
  }
  return merged
}

/** UI/외부 채널 카드 본문에서 도구·이유를 사람이 읽을 한국어로 변환. */
const TOOL_LABEL_KO = {
  Bash: '터미널 명령 실행',
  Write: '파일 생성',
  Edit: '파일 수정',
  NotebookEdit: '노트북 수정',
  slack_post_message: '슬랙 메시지 보내기',
  slack_upload_file: '슬랙 파일 올리기',
  gmail_send: '이메일 보내기',
}

/** 도구 라벨 조회. MCP 도구명(mcp__server__tool)은 마지막 세그먼트로 매칭. */
function toolLabelKo(toolName) {
  if (TOOL_LABEL_KO[toolName]) return TOOL_LABEL_KO[toolName]
  const bare = String(toolName ?? '').split('__').pop()
  return TOOL_LABEL_KO[bare] || toolName || '알 수 없는 동작'
}

// 결재 사유 → 카드 문구. 키는 cloud policy.ts `ASK_SEMANTICS`의 reason과 일치해야 한다
// (cloud가 도구별 사유 키를 `toolOverrides.askReasons`로 보내고, 한국어 문구는 여기가 소유).
export const REASON_LABEL_KO = {
  'risky-default': '위험할 수 있는 동작이라 한 번 확인이 필요해요',
  'on-miss': '허용 목록에 없는 명령이라 확인이 필요해요',
  'always': '이 직원은 모든 도구 사용을 항상 결재받도록 설정되어 있어요',
  'outward-send': '직원 이름으로 외부에 메시지를 보내는 일이라 보내기 전 확인이 필요해요',
  'routine-write-ask': '반복 업무(자동 실행) 설정을 바꾸는 일이라 확인이 필요해요',
  'irreversible': '되돌릴 수 없는 일이라 진행 전 확인이 필요해요',
  'external-write': '바깥 서비스에 기록을 남기는 일이라 진행 전 확인이 필요해요',
  'channel-ask': '이 경로에서는 바로 진행할 수 없어 확인이 필요해요',
  // 아래 둘은 cloud `ASK_SEMANTICS`가 아니라 **러너가 직접 판정**하는 사유다(QA #105 축1) —
  // 외부 MCP 서버 도구는 cloud의 내장 도구 목록에 없어 `askReasons`에 담길 수 없기 때문이다.
  // 그래서 parity 스냅샷의 `askReasonKeys`와도 대응하지 않는다(그쪽은 cloud가 보내는 키의 집합).
  'external-mcp-write': '연동한 외부 서비스에 기록을 남기는 일이라 진행 전 확인이 필요해요',
  'external-mcp-undeclared':
    '연동한 외부 서비스의 도구인데 읽기 전용인지 밝히지 않아, 기록을 남길 수 있다고 보고 확인을 받아요',
}

/**
 * **거부 사유별 모델 안내** (2026-09-21 신설).
 *
 * 종전에는 `Tool 'X' blocked by policy: security-deny` 처럼 **코드 이름만** 돌려줬다. 그 문구만
 * 받은 직원이 원인을 짚지 못하고 존재하지 않는 처방을 지어내 고객이 실행할 뻔했다(실사고).
 *
 * 문구는 **영문 고정**이다 — 이건 모델이 읽는 자리라 사전을 타지 않는다(cloud 가 사용자에게
 * 보여 주는 한국어는 별도). 레퍼런스 실측에서 opencode 가 같은 구분을 하고 있었다.
 *
 * 각 문장은 **재시도가 의미 있는지**를 반드시 말한다. 그러지 않으면 모델이 같은 명령을 변형해
 * 다시 시도하는데, 정책 거부는 변형으로 풀리지 않는다.
 * (`saas/daiops/.claude/64-error-messages.md` 표면별 계약)
 */
/**
 * 규칙 저장·수정이 저장 검사에 걸렸을 때 모델에게 주는 안내(회귀 R2 3-b). 일시 장애가 아니므로 「다시 시도」를
 * 말하지 않는다. 그 문구를 받은 모델이 같은 문장으로 남은 턴을 태웠다.
 */
export const UNSAFE_MEMORY_CONTENT_GUIDANCE =
  '저장하려던 내용이 저장 검사에 걸렸어요(실제 키·토큰, 이전 지시를 무시하라는 명령, 글을 숨기는 문자 중 하나). 같은 내용으로 다시 시도하지 말고, 그 부분을 뺀 뒤 저장하거나 사용자에게 무엇이 걸렸는지 알리세요.'

export const DENY_GUIDANCE_EN = {
  'security-deny':
    'The command is not on this workspace allowlist, and this request has no channel to ask for approval. Retrying or rewriting the command will not help. Report what you could not do, and say that the workspace execution policy or the API key policy profile decides this.',
  'ask-fallback-deny':
    'This action needs approval and no approval channel is attached to this request. Retrying will not help. Report that approval is required.',
  'channel-deny':
    'This tool is not available on this channel, or this API key lacks the scope for it. Retrying will not help. Use a different approach, or report the limitation.',
  'auto-block':
    'The command was blocked as unsafe. A narrower command may be allowed, but do not retry this one as written.',
  'report-only':
    'This action is outside the delegated scope for this run. Do not retry. Summarize what you would have done instead.',
  'talent-gate':
    'A step this talent requires before this command has not been done yet. Retrying as is will be blocked again. Do that step first, then retry the command.',
  'protected-path':
    'Skill, instruction and persona files can only be changed through the skill tools (skill_create, skill_patch) or remember, revise and forget. Do not retry with another shell command. Use those tools, or report the change you wanted to make.',
  'repeat-failure':
    'The same call already failed repeatedly, so retrying it will not help. Change the approach, or report that it cannot be done here.',
  'install-needs-approval':
    'Installing OS packages needs approval and no approval channel is attached to this request. Retrying will not help. Ask the user to request it from the web chat.',
  'remove-needs-approval':
    'Removing OS packages needs approval and no approval channel is attached to this request. Retrying will not help. Ask the user to request it from the web chat.',
  'remove-not-installed-by-request':
    'Only packages installed with InstallSystemPackage can be removed; packages that came with the workspace stay. Do not retry. Report which package you wanted to remove.',
}

/** `protected-path` 중 경로 종류별 안내. 없으면 위 기본 문구(스킬 · 지시문 · 성격 파일)를 쓴다. */
export const PROTECTED_PATH_GUIDANCE_EN = {
  scope:
    'This command starts from a folder that contains skill, instruction or persona files, so it could delete or change them. Retry with the starting folder narrowed to a subfolder outside them (for example find ./src -name "*.pyc" -delete). Filtering them out with -not -path or similar is not accepted.',
  wiki:
    'Wiki files cannot be written in this conversation, and the wiki tools are not available here either. Do not retry with another tool or shell command. Tell the user that this change can be made from the web chat.',
  memory:
    'The memory file cannot be written in this conversation. Do not retry with another tool or shell command. To keep a work rule, use the remember tool (it may go to the manager for approval).',
  schema:
    'The naming and classification file cannot be written in this conversation. Do not retry with another tool or shell command. Tell the user that this change can be made from the web chat.',
}

/**
 * Plan request 본문 markdown 생성.
 * 카드 본문 + 외부 채널 forwarding(슬랙·팀즈)에서 사용자가 무엇을 결재하는지 즉시 파악 가능하도록 구성.
 * 직원 메타포 + 해요체 톤(.claude/rules/terminology.md, glossary.md). 슬랙 mrkdwn 호환.
 */
function buildPlanContent({ toolName, commandSummary, reason }) {
  const toolLabel = toolLabelKo(toolName)
  const reasonLabel = REASON_LABEL_KO[reason] || ''
  const trimmedSummary = String(commandSummary ?? '').trim()

  const lines = ['이 일을 진행하려면 결재가 필요해요', '', `**무엇** — ${toolLabel}`]
  if (trimmedSummary) {
    const safeSummary = trimmedSummary.length > 1000 ? `${trimmedSummary.slice(0, 1000)}…` : trimmedSummary
    lines.push('**명령**')
    lines.push('```')
    lines.push(safeSummary)
    lines.push('```')
  }
  if (reasonLabel) {
    lines.push(`**왜 결재가 필요한가** — ${reasonLabel}`)
  }
  return lines.join('\n')
}

/**
 * PreToolUse 정책 평가.
 *
 * @param {object} [toolMeta] — MCP 도구일 때만 채워진다(turn-manager가 registry에서 조회해 전달).
 *   `{ serverName, originalName, annotations? }`. 외부 서버 쓰기 도구 판정에만 쓴다(QA #105 축1).
 * @returns { kind: 'allow'|'plan_request'|'deny', reason, toolName?, commandSummary? }
 */
export function evaluatePolicy(policy, toolName, input, hasUiChannel, toolMeta) {
  // 채널-인식 도구 게이트 (ADR 21 §5.3) — 가장 먼저, 가장 제한적. cloud(policy.ts)가 인바운드
  // 채널 capability로 계산한 deny/ask 목록을 데이터로 강제(분류/채널 로직은 cloud 단일 소스).
  // 상태변경 MCP 도구(wiki_save 등)는 RISKY_TOOL_NAMES가 아니라 아래 non-risky로 새므로 여기서 막는다.
  // toolOverrides 미존재(web=owner 전권/구버전 cloud) → 무시 = 기존 동작(graceful degradation).
  const overrides = policy?.toolOverrides
  // MCP 도구는 런타임에 mcp__<server>__<tool> 접두사가 붙는다(예: mcp__daiops-mcp__wiki_save).
  // cloud는 bare 이름(wiki_save)으로 목록을 계산하므로 양쪽 형태를 모두 매칭한다.
  const bareName = toolName.replace(/^mcp__.+?__/, '')
  if (overrides) {
    const listed = (list) => Array.isArray(list) && (list.includes(toolName) || list.includes(bareName))
    const askReason = overrides.askReasons?.[bareName] ?? overrides.askReasons?.[toolName] ?? 'channel-ask'
    if (listed(overrides.deny)) {
      return { kind: 'deny', reason: 'channel-deny', toolName, commandSummary: summarizeToolInput(toolName, input) }
    }
    if (listed(overrides.ask)) {
      if (!hasUiChannel) {
        return { kind: 'deny', reason: 'channel-deny', toolName, commandSummary: summarizeToolInput(toolName, input) }
      }
      return { kind: 'plan_request', reason: askReason, toolName, commandSummary: summarizeToolInput(toolName, input) }
    }
    // askSoft: 결재 채널이 없으면 askFallback을 따른다(hard ask와 달리 자율 직원은 통과).
    // 종전 외향 발신 분기의 의미를 데이터로 옮긴 것 — cloud policy.ts ToolOverrides 참조.
    if (listed(overrides.askSoft)) {
      const summary = summarizeToolInput(toolName, input)
      return askOrFallback({ askFallback: policy?.askFallback ?? 'deny' }, toolName, summary, hasUiChannel, askReason)
    }
  }

  // 배타적 화이트리스트(P2) — 지정 시 목록 밖 도구는 전부 deny. RISKY/server-side 무관하게 여기서
  // 먼저 강제(위키 전용 등 "이 도구만"). MCP 접두사 벗겨 bare 매칭. cloud policy.ts와 동기화.
  if (Array.isArray(policy?.toolAllowlist)) {
    const bareName = toolName.replace(/^mcp__.+?__/, '')
    if (!policy.toolAllowlist.includes(toolName) && !policy.toolAllowlist.includes(bareName)) {
      return { kind: 'deny', reason: 'channel-deny', toolName, commandSummary: summarizeToolInput(toolName, input) }
    }
  }

  // OS 꾸러미 설치, 제거(0.42.0, 0.43.0): 감싸기 밖에서 root 로 도는 일이라 전권 직원의 터미널(감싸기 안)보다 힘이 크다. 그래서
  // security 와 무관하게 매번 결재다. 결재할 사람이 없으면 거절(askFallback 을 따르지 않는다). 이름이 틀리면 도구가 아무것도
  // 하지 않고 사유를 돌려준다. 누가 결재할 수 있는지는 클라우드가 정한다(결재 카드 권한)
  if (toolName === INSTALL_SYSTEM_PACKAGE_TOOL_NAME) return evaluateSystemPackageInstall(policy, input, hasUiChannel)
  if (toolName === REMOVE_SYSTEM_PACKAGE_TOOL_NAME) return evaluateSystemPackageRemove(policy, input, hasUiChannel)

  // ── 게이트 지시 부재 시 fail-safe (P3) ──────────────────────────────────────────
  // cloud가 v2 핸드셰이크를 선언하지 않았다 = 이 러너가 아는 게이트 지시가 없다는 뜻.
  // 종전에는 여기서 러너가 들고 있던 도구 이름 목록 3종으로 판정했지만, 그 사본이 cloud와
  // 갈라져 사고가 두 번 났다(QA #31·#64). 목록을 되살리는 대신 **이름을 모르는 규칙**으로 막는다:
  // 상태변경 가능성이 있는 MCP 도구는 결재를 요구한다. 드리프트할 데이터가 없으므로 재발 불가.
  //
  // 정상 운영에서는 도달하지 않는다(cloud의 모든 실행 경로가 v2 overrides를 싣는다). 구버전
  // cloud와 새 러너가 만나는 과도기에만 발동하며, 그 경우 과잉 결재(조회 도구까지)가 나되
  // 게이트가 뚫리지는 않는다 — 안전한 쪽으로 틀린다.
  if (!cloudOwnsToolGates(overrides) && toolName.startsWith('mcp__')) {
    const summary = summarizeToolInput(toolName, input)
    return askOrFallback({ askFallback: 'deny' }, toolName, summary, hasUiChannel, 'channel-ask')
  }

  // ── 외부 MCP 서버의 쓰기 가능 도구 (QA #105 축1) ──────────────────────────────
  // cloud의 deny/ask 목록은 **내장 도구 목록에서 파생**되므로 외부 서버 도구를 담을 수 없다.
  // 그래서 여기까지 오면 아래 non-risky에서 통과해 버렸다 — 미팅노트 작성 같은 쓰기가
  // 결재 없이 실행됐고, 그 통과는 security/ask를 읽는 지점보다 **앞**이라 다이얼과 무관했다.
  //
  // 판정 근거는 이름 목록이 아니라 **MCP 표준 어노테이션**이다(드리프트할 사본이 없다).
  // 규격이 `readOnlyHint`의 기본값을 false로 정의하므로 **미선언은 쓰기로 본다** — 침묵을
  // 안전으로 읽지 않는다(lattice catalog.test "침묵을 '안전'으로 읽히게 두지 않는다"와 같은 판단).
  const externalWrite = classifyExternalMcpWrite(policy, toolName, toolMeta)
  if (externalWrite) {
    // 전권(security:'full') 직원은 무변경 — 이 변경의 목적은 보수 설정을 되살리는 것이지
    // 자율 직원의 자동화를 멈추는 것이 아니다. 아래 일반 경로의 `security === 'full'` 통과와
    // 같은 의미를 여기서 먼저 적용한다(외부 도구는 RISKY_TOOL_NAMES가 아니라 거기 도달 못 한다).
    if ((policy?.security ?? 'allowlist') !== 'full') {
      const summary = summarizeToolInput(toolName, input)
      return askOrFallback(
        { askFallback: policy?.askFallback ?? 'deny' },
        toolName,
        summary,
        hasUiChannel,
        externalWrite.reason,
      )
    }
  }

  if (!RISKY_TOOL_NAMES.has(toolName)) {
    return { kind: 'allow', reason: 'non-risky' }
  }

  const security = policy?.security ?? 'allowlist'
  const ask = policy?.ask ?? 'on-miss'
  const askFallback = policy?.askFallback ?? 'deny'
  const allowlist = Array.isArray(policy?.allowlist) ? policy.allowlist : []

  // 거버넌스 경로 쓰기 — 전권·샌드박스 자유 쓰기보다 먼저 본다(감사 A-601).
  const protectedWrite = guardProtectedHarnessWrite(policy, toolName, input)
  if (protectedWrite) return protectedWrite

  // 인재 결과물 전 확인 — 전권(security 'full')이어도 본다. 결재가 아니라 「먼저 할 일」 안내라서다.
  const talentGate = guardTalentGates(policy, toolName, input)
  if (talentGate) return talentGate

  if (security === 'full') {
    return { kind: 'allow', reason: 'full' }
  }

  // 샌드박스 격리 예외 (ADR 21 §2.4). sandboxRoot 주입 시(격리 배포) 그 하위 파일작업·비-네트워크
  // Bash는 결재 없이 허용. 채널 게이트/외향 발신은 위에서, 원격실행·네트워크는 아래 헬퍼가 계속 게이트.
  if (policy?.sandboxRoot) {
    if (toolName === 'Bash') {
      if (isSandboxSafeCommand(String(input.command ?? ''))) return { kind: 'allow', reason: 'sandbox' }
    } else {
      const filePath = String(input.file_path ?? '')
      // 거버넌스 경로는 자유 쓰기에서 뺀다 — 정식 창구(skill_manage·/remember 등)가 따로 있다.
      // cloud가 목록을 지시하지만, 미전송(구버전 cloud)이면 내장 기본값을 쓴다(fail-closed).
      const protectedPaths = Array.isArray(policy.protectedPaths)
        ? policy.protectedPaths
        : PROTECTED_HARNESS_PATHS
      if (isUnderSandbox(filePath, policy.sandboxRoot) && !isProtectedHarnessPath(filePath, protectedPaths)) {
        return { kind: 'allow', reason: 'sandbox' }
      }
    }
  }

  const summary = summarizeToolInput(toolName, input)

  if (security === 'deny') {
    return askOrFallback({ ask, askFallback }, toolName, summary, hasUiChannel, 'risky-default')
  }

  // security === 'allowlist'
  if (toolName === 'Bash') {
    const command = String(input.command ?? '')
    // 위험 명령(인터프리터 -c/heredoc·curl|sh·find -exec 등, SEC-T3)은 allowlist 에 든 bin 이어도 결재로 강등한다.
    // 셸 메타문자(SEC-T7)는 쪼갤 수 있는 꼴(&& || ; |)만 조각마다 보고(11/04), 나머지는 결재로 강등한다.
    const passed = bashAllowlistReason(command, allowlist)
    if (passed) return { kind: 'allow', reason: passed }
  } else {
    const filePath = String(input.file_path ?? '')
    if (filePath && matchesAllowlist(filePath, allowlist)) return { kind: 'allow', reason: 'allowlist' }
  }

  if (ask === 'off') {
    return { kind: 'deny', reason: 'security-deny', toolName, commandSummary: summary }
  }
  return askOrFallback({ ask, askFallback }, toolName, summary, hasUiChannel, ask === 'always' ? 'always' : 'on-miss')
}

/**
 * 외부 MCP 서버의 쓰기 가능 도구인지 판정한다.
 *
 * 셋 다 만족해야 한다:
 *   1. cloud가 내장 서버 목록을 보냈다 — 없으면 구 cloud라 분류 자체가 불가능하다. 이때는
 *      게이트를 걸지 않는다(fail-open). 여기서 닫으면 구 cloud + 새 러너에서 내장 조회 도구까지
 *      전부 결재를 요구해 대화가 막힌다. 배포 핸드셰이크의 '모름'과 어노테이션의 '모름'은 다르다.
 *   2. 이 도구가 MCP 도구이고 출처 서버가 내장이 아니다.
 *   3. `readOnlyHint === true`가 **아니다** — 미선언 포함(MCP 규격 기본값이 false).
 *
 * @returns {{ reason: string } | null} 결재가 필요하면 사유 키, 아니면 null.
 */
function classifyExternalMcpWrite(policy, toolName, toolMeta) {
  const builtins = policy?.builtinMcpServers
  if (!Array.isArray(builtins)) return null
  if (!toolMeta || typeof toolMeta.serverName !== 'string') return null
  if (builtins.includes(toolMeta.serverName)) return null
  if (toolMeta.annotations?.readOnlyHint === true) return null
  // 사유를 둘로 가른다 — 결재 카드와 로그에서 "서버가 쓰기라고 밝혔다"와 "아무 말도 없었다"를
  // 구분할 수 있어야 한다. 후자는 그 서버 운영자에게 어노테이션을 붙이라고 말할 근거가 된다.
  return { reason: toolMeta.annotations ? 'external-mcp-write' : 'external-mcp-undeclared' }
}

function askOrFallback({ askFallback }, toolName, summary, hasUiChannel, reason) {
  if (hasUiChannel) {
    return { kind: 'plan_request', reason, toolName, commandSummary: summary }
  }
  if (askFallback === 'full') return { kind: 'allow', reason: 'full' }
  return { kind: 'deny', reason: 'ask-fallback-deny', toolName, commandSummary: summary }
}

/** 활성 세션 저장소 (resume + 결재 라우팅용). 세션별 abortController + ApprovalManager. */
const activeSessions = new Map()

/** 결재 라우팅용 — recordId → sessionId 역인덱스 (T3 endpoint에서 사용). */
const approvalRouting = new Map()

/**
 * Graceful shutdown용 — 모든 활성 세션 SDK query를 abort.
 * SIGTERM/SIGINT 수신 시 호출해 in-flight Claude Agent SDK 호출(OTel/toolbox/computer use 포함)이
 * cleanup 단계를 거치도록 한다. 호출하지 않으면 SIGKILL 시점까지 SDK가 비동기 정리를 못 끝내
 * "Error shutting down meter provider" / "Failed to stop computer use" 같은 로그가 남는다.
 *
 * @returns {number} abort 호출된 세션 수
 */
export function abortAllSessions() {
  let count = 0
  for (const session of activeSessions.values()) {
    try {
      session?.abortController?.abort?.()
      count++
    } catch {
      /* ignore — best-effort */
    }
  }
  return count
}

/**
 * T3 엔드포인트(POST /v1/approval/:id)에서 호출하는 라우팅 헬퍼.
 * 활성 세션의 ApprovalManager를 찾아 resolve. 없으면 false.
 *
 * @param {string} approvalId
 * @param {import('./approval-manager.js').ApprovalDecision} decision
 * @param {string|null} [resolvedBy]
 * @returns {boolean}
 */
export function resolveApproval(approvalId, decision, resolvedBy) {
  const sessionId = approvalRouting.get(approvalId)
  if (!sessionId) return false
  const session = activeSessions.get(sessionId)
  if (!session?.approvalManager) return false
  const ok = session.approvalManager.resolve(approvalId, decision, resolvedBy)
  if (ok) approvalRouting.delete(approvalId)
  return ok
}

/**
 * POST /v1/cancel/:sessionId 에서 호출 — 단일 세션 즉시 취소.
 * 순서가 중요: (1) pending approval을 deny로 강제 해소해 canUseTool await를 풀고,
 * (2) abortController.abort()로 진행 중 LLM fetch/SDK 루프를 중단시킨다.
 * SDK 루프는 다음 스텝의 `if (signal.aborted) break`(handleChat 내부)로 종료되며, 그 직후
 * 자연스럽게 'done'이 emit되고 finally가 세션을 정리한다(여기서 done/삭제를 하지 않아 이중 정리 회피).
 * 'aborted' 이벤트는 EventBuffer에 누적돼 cloud가 resume(from_seq)로도 취소 사실을 받는다.
 *
 * @param {string} sessionId
 * @param {string} [reason]
 * @returns {boolean} 세션이 존재해 취소를 트리거했으면 true, 없으면 false(404 대상)
 */
export function cancelSession(sessionId, reason = 'user_abort') {
  const session = activeSessions.get(sessionId)
  if (!session) return false
  const resolvedIds = session.approvalManager?.resolveAllPending?.(`Aborted: ${reason}`) ?? []
  for (const id of resolvedIds) approvalRouting.delete(id)
  try {
    session.abortController?.abort?.()
  } catch {
    /* best-effort */
  }
  emitSseEvent(sessionId, 'aborted', { reason, session_id: sessionId })
  return true
}

/**
 * Resume 모드 — 진행 중 세션의 res를 swap하고 from_seq 이후 이벤트 replay.
 * 스트림을 새로 시작하지 않음. 진행 중 turn-manager가 emit하는 신규 이벤트는
 * 이미 등록된 emitSseEvent가 새 res로 흘려보냄. session done까지 res를 잡아둠.
 *
 * @param {string} sessionId
 * @param {number} fromSeq
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:http').IncomingMessage} [req]
 */
async function handleResume(sessionId, fromSeq, res, req) {
  let bufState = getBufferState(sessionId)
  if (!bufState) {
    // 인메모리 buffer 부재 = 프로세스/샌드박스 재시작 (라이브 buffer는 done 후 RETENTION_AFTER_DONE_MS
    // 경과·forceCleanup으로만 삭제됨 — 값과 근거는 event-buffer.js 상수 주석이 정본).
    // → in-flight SDK 실행은 이미 죽었으므로 live tail로 재부착할 수 없다. 영속 파일에서 복원해 *완료된*
    //   턴만 salvage한다(#5). done이 없는(진행 중이던) buffer를 복원해 tail하면 오지 않을 done을 기다리며
    //   매달리므로, done인 경우에만 serve하고 그 외엔 410(정직한 "세션 유실, 재시도" 신호).
    //   레퍼런스(openclaw/hermes/opencode)는 라이브 스트림이 사라지면 깔끔히 포기 — done-only 복원이 그 선.
    const restored = await ensureBuffer(sessionId)
    if (restored.events.length > 0 && restored.done) {
      bufState = restored
    } else {
      // 복원할 파일이 없거나(진짜 유실) 진행 중이던 턴(재부착 불가). ensureBuffer가 만든 빈/부분 state는 정리.
      await forceCleanup(sessionId)
      res.writeHead(410, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ error: 'Session buffer gone', session_id: sessionId }))
      return
    }
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })

  // 이전 res가 살아있으면 정중하게 종료(같은 세션에 두 res가 동시에 매달려 있으면 안 됨).
  const session = activeSessions.get(sessionId)
  if (session) {
    const prevRes = session.res
    if (prevRes && prevRes !== res && !prevRes.writableEnded) {
      try { prevRes.end() } catch { /* ignore */ }
    }
    session.res = res
  }

  // 1) replay: from_seq 이후 buffer 이벤트
  const events = getEventsSince(sessionId, fromSeq)
  for (const evt of events) {
    const payload = { ...evt.data, seq: evt.seq, session_id: sessionId }
    try {
      res.write(`event: ${evt.event}\nid: ${evt.seq}\ndata: ${JSON.stringify(payload)}\n\n`)
    } catch {
      return
    }
  }

  // buffer가 이미 done이면 즉시 종료
  if (bufState.done) {
    if (!res.writableEnded) res.end()
    return
  }

  // 2) 클라이언트가 또 끊으면 res만 clear
  if (req) {
    req.on('close', () => {
      const cur = activeSessions.get(sessionId)
      if (cur && cur.res === res) cur.res = null
    })
  }

  // 3) live tail — buffer.done(`done` 이벤트가 들어오면 set) 또는 res 종료까지 대기.
  //    emitSseEvent가 활성 세션 res로 흘려보내고, done 이벤트도 그 경로로 도달.
  await new Promise((resolve) => {
    const tick = setInterval(() => {
      const cur = getBufferState(sessionId)
      if (res.writableEnded || cur?.done) {
        clearInterval(tick)
        if (!res.writableEnded) res.end()
        resolve(undefined)
      }
    }, 250)
    tick.unref?.()
  })
}

/**
 * cloud가 보낸 `thinking` 파라미터를 정규화한다 (E-1 — adaptive thinking effort 오버라이드).
 *
 * **미지정이면 반드시 undefined를 돌려준다** — `buildThinkingOptions`가 undefined를 기본 `medium`으로
 * 해석하므로, 이 필드를 보내지 않는 구버전 cloud와 동작이 완전히 같아진다(하위호환).
 *
 * 문자열 effort만 통과시키고 그 값이 유효한지는 판정하지 않는다. `buildThinkingOptions`의
 * `ADAPTIVE_EFFORT_MAP`이 이미 미지의 값을 `medium`으로 떨어뜨리므로 여기서 목록을 한 번 더
 * 복제하면 두 곳이 갈릴 뿐이다(cloud가 새 칸을 쓰기 시작할 때 러너를 다시 배포해야 한다).
 *
 * @param {unknown} raw
 * @returns {{ effort: string } | undefined}
 */
export function parseThinkingParam(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const effort = /** @type {{ effort?: unknown }} */ (raw).effort
  return typeof effort === 'string' && effort.length > 0 ? { effort } : undefined
}

/**
 * cloud가 보낸 `tool_exposure` 파라미터를 정규화한다 (A-1 — 도구 노출 정책).
 *
 * **미지정·빈 목록이면 undefined를 돌려준다** — `applyToolExposure`가 undefined를
 * "정책 없음 = 전량 로드"로 해석하므로 이 필드를 보내지 않는 구버전 cloud와 동작이 같다.
 *
 * 빈 배열을 undefined로 떨어뜨리는 것이 중요하다. 그대로 넘기면 **모든 MCP 도구가 지연 대상**이
 * 되고, `applyToolExposure`의 전량-지연 가드가 표시를 걷어내 결국 현행 동작으로 돌아오긴 하지만
 * 의도가 불분명해진다. "끄려면 필드를 빼거나 빈 목록을 보낸다"를 한 자리에서 확정한다.
 *
 * `toolRules` 는 목차에 덧붙일 「사람에게 알릴 규칙」(정식 도구 이름 → 한 문장, T1-5). 클라우드가 자기 도구에
 * 대해서만 보낸다. 문자열 값만 남기고, 없으면 칸을 싣지 않는다(구버전 cloud 와 같은 꼴).
 *
 * @param {unknown} raw
 * @returns {{ alwaysLoadTools: string[], toolRules?: Record<string, string> } | undefined}
 */
export function parseToolExposureParam(raw) {
  if (!raw || typeof raw !== 'object') return undefined
  const list = /** @type {{ alwaysLoadTools?: unknown }} */ (raw).alwaysLoadTools
  if (!Array.isArray(list)) return undefined
  const names = list.filter((n) => typeof n === 'string' && n.length > 0)
  if (names.length === 0) return undefined
  const rawRules = /** @type {{ toolRules?: unknown }} */ (raw).toolRules
  /** @type {Record<string, string>} */
  const toolRules = {}
  if (rawRules && typeof rawRules === 'object' && !Array.isArray(rawRules)) {
    for (const [k, v] of Object.entries(rawRules)) if (typeof v === 'string' && v.length > 0) toolRules[k] = v
  }
  return Object.keys(toolRules).length > 0 ? { alwaysLoadTools: names, toolRules } : { alwaysLoadTools: names }
}

/**
 * POST /v1/chat 핸들러.
 * Anthropic API 스트림(raw HTTP, turn-manager 경유)을 호출하고 결과를 SSE로 스트리밍합니다.
 * resume_session_id + from_seq 옵션 시 resume 모드(T5).
 *
 * @param {Record<string, unknown>} rawParams
 * @param {import('node:http').ServerResponse} res
 * @param {import('node:http').IncomingMessage} [req]
 */
export async function handleChat(rawParams, res, req) {
  // T5 — resume 분기: 새 SDK 시작하지 않고 buffer replay + live tail.
  const resumeSessionId = typeof rawParams.resume_session_id === 'string' ? rawParams.resume_session_id : ''
  if (resumeSessionId) {
    const fromSeq = typeof rawParams.from_seq === 'number' ? rawParams.from_seq : 0
    return handleResume(resumeSessionId, fromSeq, res, req)
  }

  const params = {
    message: String(rawParams.message ?? ''),
    model: rawParams.model ? String(rawParams.model) : undefined,
    system_prompt: rawParams.system_prompt ? String(rawParams.system_prompt) : undefined,
    history: rawParams.history,
    tools: rawParams.tools,
    mcp_servers: rawParams.mcp_servers,
    // cloud claude-sdk-loop.FETCH_TIMEOUT_MS와 짝. 결재 대기 10분 + 여유 = 12.5분.
    timeout_seconds: typeof rawParams.timeout_seconds === 'number' ? rawParams.timeout_seconds : 750,
    /**
     * 응답 벽시계 예산(초) — 호출자가 명시할 때만 전송. 도달 시 우아하게 종료(abort)한다.
     * timeout_seconds와 분리한 이유: timeout_seconds는 자율/스케줄 포함 모든 경로에 기본값(300/750)으로
     * 늘 전송되므로, 그걸 abort에 배선하면 기존 자율 작업이 조기 종료되는 회귀가 난다. 이 필드는
     * 미지정 시 undefined(=무제한, 기존 동작)이라 명시적 콜백-창 호출자에만 영향을 준다.
     */
    response_deadline_seconds: typeof rawParams.response_deadline_seconds === 'number' && rawParams.response_deadline_seconds > 0
      ? Math.floor(rawParams.response_deadline_seconds)
      : undefined,
    context_dir: rawParams.context_dir ? String(rawParams.context_dir) : undefined,
    /** 구조화 출력(AGENT-API-2): JSON Schema. 존재 시 submit_structured_response로 강제+검증+재시도. */
    response_schema:
      rawParams.response_schema && typeof rawParams.response_schema === 'object'
        ? rawParams.response_schema
        : undefined,
    /** PreToolUse 평가용 정책 (cloud-side에서 직렬화하여 전달) */
    policy: rawParams.policy && typeof rawParams.policy === 'object' ? rawParams.policy : DEFAULT_POLICY,
    /** 셸의 네트워크를 뗄지: `required`, `preferred`. 없으면 프록시가 차단 중일 때만 뗀다(`net-isolation.js`) */
    network_isolation: rawParams.network_isolation,
    /**
     * cloud가 처리할 수 있는 메모리 연산 선언(ADR 31). `['forget','revise']` 형태.
     * **미지정이면 `remember`만 노출**한다 — 구버전 cloud는 forget_request SSE를 처리하지 못해
     * LLM 호출이 결재 타임아웃까지 매달리기 때문(tools/memory-edit.js resolveMemoryOps 주석 참조).
     */
    memory_ops: rawParams.memory_ops,
    /** adaptive thinking effort 오버라이드 (E-1). 미지정이면 undefined = 러너 기본 medium. */
    thinking: parseThinkingParam(rawParams.thinking),
    /**
     * 도구 노출 정책(A-1). `{ alwaysLoadTools: string[] }` — 여기 없는 **MCP 도구**를
     * `defer_loading`으로 내린다. **미지정이면 undefined = 전량 로드(현행 동작)** 이라
     * 구버전 cloud와의 배포 순서에 의존하지 않는다.
     *
     * 이름 목록과 목차에 덧붙일 규칙(`toolRules`) 외에는 받지 않는다. 판정은 cloud 한 곳이다(ADR21).
     */
    tool_exposure: parseToolExposureParam(rawParams.tool_exposure),
    /** 사용자가 명시적으로 plan을 요구한 경우만 true. 메시지 텍스트 분류는 더 이상 사용하지 않음. */
    force_plan_mode: rawParams.force_plan_mode === true,
    session_id: rawParams.session_id ? String(rawParams.session_id) : undefined,
    /**
     * 진행 중 thinking 메시지의 DB id(ADR 41 Phase 3a-ii). 존재하면 turn 종료 시 terminal 결과를
     * cloud `/api/internal/ingest`로 POST(backstop). 미지정(비대화형·구버전 cloud)이면 POST 생략.
     */
    message_id: rawParams.message_id ? String(rawParams.message_id) : undefined,
    /** 도구 루프 자체 카운터의 초기 budget. 일반 50, 자율 100. 임계(80%) 도달 시 plan_request로
     *  사용자 결재 → 계속 시 +30씩 budget 증가. 진짜 brake는 timeout_seconds(시간 cap)와
     *  사용자 abort. SDK maxTurns는 별도로 매우 큰 값(SDK_HARD_MAX)으로 고정해 자체 카운터가
     *  단독 통제. 미지정 시 50. */
    max_turns: typeof rawParams.max_turns === 'number' && rawParams.max_turns > 0
      ? Math.floor(rawParams.max_turns)
      : 50,
    /**
     * 호출자가 max_turns를 명시했는지 — 명시 시 하드캡(auto-extend 안 함)으로 정확히 그 턴에서 멈춘다.
     * 미지정(기본 50)이면 기존 auto-extend 유지(자율 작업이 너무 일찍 멈추지 않게).
     */
    max_turns_hard: typeof rawParams.max_turns === 'number' && rawParams.max_turns > 0,
    /** 결재 대기 timeout (초). 미지정 시 10분. cloud Vercel timeout 초과 대비 길게. */
    approval_timeout_seconds: typeof rawParams.approval_timeout_seconds === 'number' && rawParams.approval_timeout_seconds > 0
      ? Math.floor(rawParams.approval_timeout_seconds)
      : Math.floor(DEFAULT_APPROVAL_TIMEOUT_MS / 1000),
    /**
     * 결재(plan_request)를 실제로 surface·수신할 수 있는 경로인지 (cloud가 전달, ADR 21 후속).
     * evaluatePolicy의 hasUiChannel 인자로 쓰인다 — 특히 외향 발신 도구의 "pause vs askFallback" 분기.
     * 미지정(구버전 cloud)이면 true로 폴백해 기존 하드코딩 동작 보존(하위호환). false는 헤드리스
     * 경로(cron·콜백 없는 트리거·MCP 블로킹 챗)가 명시할 때만 — 결재자 없는 pause→timeout-deny 낭비 제거.
     */
    has_approval_channel: rawParams.has_approval_channel !== false,
  }
  void beginTurnIsolation(params.network_isolation)

  // SSE 헤더
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    'Connection': 'keep-alive',
  })

  let toolIndex = 0
  // tool_use_id → 발행 toolIndex 매핑. SDK가 다음 turn에 user role tool_result 메시지를
  // 보낼 때 tool_use_id로 매칭해 정확한 toolIndex를 cloud에 전달 → cloud가 해당 entry의
  // duration_ms를 계산할 수 있게 한다(stream-handler.onToolResult).
  const toolIndexById = new Map()
  // tool_use_id → { toolName, toolInput } 매핑. tool_result 수신 시 어떤 호출의 결과인지
  // 역추적해 RepeatFailureGuard에 성공/실패를 기록하기 위함.
  const toolCallById = new Map()
  // 반복 실패 회로 차단기 — 같은 (도구,입력) 누적 실패 / 무진전 연속 실패를 canUseTool에서
  // 사전 차단한다. 요청(턴)마다 새 인스턴스. (openhuman tool_loop.rs 이식)
  const repeatGuard = new RepeatFailureGuard()
  // 위키 탐색 한도(T3-9): 한 턴의 위키 읽기 호출을 세다가 넘는 호출을 막고 「읽은 것으로 답하라」를 돌려준다.
  // 턴 한도와 달리 턴을 끊지 않는다(wiki-budget.js). 요청(턴)마다 새 인스턴스.
  const wikiBudget = new WikiBudget()
  // 도구 실행 중 idle progress emit — tool_use ~ tool_result 사이 30초 간격으로 SSE event 발생.
  // 효과: (a) SSE 트래픽 유지로 proxy idle 단절 방지, (b) EventBuffer에 누적되어 자동 resume 시
  // 누락 신호 없음, (c) (후속 이슈에서 cloud가 lastActivityAt 갱신에 활용 가능).
  // toolIndex → setInterval handle 매핑. tool_result 매칭 또는 cleanup 시 clearInterval.
  const TOOL_PROGRESS_INTERVAL_MS = 30_000
  const toolProgressTimers = new Map()
  const toolStartTimes = new Map()
  const startToolProgress = (toolIdx) => {
    const start = Date.now()
    toolStartTimes.set(toolIdx, start)
    const handle = setInterval(() => {
      // 세션이 사라졌으면 timer만 정리. emitSseEvent는 buffer 누적은 보장하지만 leak 방지.
      if (!activeSessions.has(sessionId)) {
        clearInterval(handle)
        toolProgressTimers.delete(toolIdx)
        return
      }
      emitSseEvent(sessionId, 'tool_progress', {
        tool_index: toolIdx,
        elapsed_ms: Date.now() - start,
      })
    }, TOOL_PROGRESS_INTERVAL_MS)
    toolProgressTimers.set(toolIdx, handle)
  }
  const stopToolProgress = (toolIdx) => {
    const h = toolProgressTimers.get(toolIdx)
    if (h) {
      clearInterval(h)
      toolProgressTimers.delete(toolIdx)
    }
    toolStartTimes.delete(toolIdx)
  }
  const stopAllToolProgress = () => {
    for (const h of toolProgressTimers.values()) clearInterval(h)
    toolProgressTimers.clear()
    toolStartTimes.clear()
  }
  let totalInputTokens = 0
  let totalOutputTokens = 0
  const sessionId = params.session_id ?? crypto.randomUUID()
  // ADR 41 Phase 3a-ii — turn 종료 시 cloud ingest로 POST할 terminal 결과. try/catch 양쪽에서 갱신하고
  // finally에서 1회 POST(fail-soft). finalContent가 try 스코프 내부라 여기(outer)에 복제한다.
  let terminalIngestContent = ''
  let terminalIngestStatus = 'completed'
  let terminalIngestErrorCode
  const abortController = new AbortController()
  const approvalManager = new ApprovalManager()
  const approvalTimeoutMs = params.approval_timeout_seconds * 1000
  // 기억 편집 도구 노출 여부 — cloud 선언 없으면 remember만(하위호환). tools/memory-edit.js 참조.
  const memoryOps = resolveMemoryOps(params.memory_ops)
  // Phase B — secret store는 모듈 레벨 workspaceSecrets(프로세스 수명)로 승격됨. 턴(handleChat)마다
  // 새로 만들지 않아 한 번 제공된 secret이 후속 턴에서도 유지된다(getToolEnv가 도구 자식 env로 주입).
  // res를 세션 맵에 저장 — emitSseEvent + T5 resume이 swap 가능.
  // heartbeatStop은 finally에서 호출. T5 resume이 res를 swap해도 heartbeat tick이
  // activeSessions.get(sessionId)?.res로 매번 조회하므로 자동으로 새 res로 흐름.
  activeSessions.set(sessionId, {
    abortController,
    approvalManager,
    res,
    heartbeatStop: startHeartbeat(sessionId),
  })

  // 응답 벽시계 예산(호출자 명시 시) — 도달하면 우아한 신호를 먼저 emit한 뒤 abort한다.
  // SDK 루프는 다음 이터레이션에서 signal.aborted를 보고 break하고(정상 종료 UX), 결재 대기 중이면
  // 그 await도 abort로 풀린다. finally에서 clearTimeout. 미지정이면 타이머 자체를 만들지 않음(기존 동작).
  let responseDeadlineTimer
  if (params.response_deadline_seconds) {
    responseDeadlineTimer = setTimeout(() => {
      if (abortController.signal.aborted) return
      emitSseEvent(sessionId, 'error', {
        code: 'response_deadline',
        category: 'response_deadline',
        message: '응답 시간이 예산을 초과해 여기서 멈췄어요. 더 짧게 나눠 다시 요청하거나 예산을 늘려주세요',
        recoverable: false,
      })
      abortController.abort()
    }, params.response_deadline_seconds * 1000)
    responseDeadlineTimer.unref?.()
  }

  // 클라이언트 연결 끊김: SDK 루프는 유지 (결재 대기 도중 끊겨도 cloud resume으로 회복).
  // res만 clear해 emitSseEvent가 buffer-only 모드로 동작. abort는 새 chat 호출이 들어오거나
  // 결재 timeout 시 자연스레 종료.
  if (req) {
    req.on('close', () => {
      const session = activeSessions.get(sessionId)
      if (session && session.res === res) session.res = null
    })
  }

  try {
    // 6개 파일 도구 + 백그라운드 잡 도구 2종(BashOutput/KillShell) + web server tool 2종.
    // WebSearch/WebFetch는 로컬 실행기가 없는 Anthropic server-side tool — allowlist에 노출되면
    // turn-manager가 request tools[]에 web_search_20250305 / web_fetch_20250910로 자동 등록한다 (llm-wrapper webTools 경유).
    // 배타적 화이트리스트(P3): WebSearch/WebFetch는 server-side tool이라 canUseTool(evaluatePolicy)을
    // 안 타므로, allowedTools 목록에서 직접 빼야 request tools[] 자동 등록을 막을 수 있다. MCP 위키 도구
    // 노출(availability) 복원 로직은 resolveAllowedTools에 위치(테스트 seam). 자세한 근거는 그 함수 doc 참조.
    const SDK_BUILTIN_TOOLS = ['Read', 'Edit', 'Glob', 'Grep', 'Bash', 'Write', 'BashOutput', 'KillShell', 'WebSearch', 'WebFetch']
    // OS 꾸러미 설치 요청(0.42.0)은 클라우드가 승인 목록 칸을 보낼 때만 보인다. 옛 클라우드, 사무실판은 기록과 다시 깔기가
    // 없어 깔아도 재구성 때 사라지므로 아예 보이지 않게 한다
    if (Array.isArray(params.policy?.approvedSystemPackages)) {
      SDK_BUILTIN_TOOLS.push(INSTALL_SYSTEM_PACKAGE_TOOL_NAME, REMOVE_SYSTEM_PACKAGE_TOOL_NAME)
      // 승인 목록에서 빠진 꾸러미(재구성, 복직 뒤)를 뒤에서 다시 깐다. 턴을 기다리게 하지 않는다
      void ensureApprovedSystemPackages(params.policy.approvedSystemPackages).catch(() => {})
    }
    const userTools = Array.isArray(params.tools) && params.tools.length > 0
      ? params.tools
      : []
    const allowedTools = resolveAllowedTools({
      builtins: SDK_BUILTIN_TOOLS,
      userTools,
      toolAllowlist: params.policy?.toolAllowlist,
      denyTools: params.policy?.toolOverrides?.deny,
    })

    // MCP 서버 설정 (HTTP transport)
    const mcpServers = Array.isArray(params.mcp_servers) ? params.mcp_servers : []

    let finalContent = ''
    /** done 이벤트에 실을 종료 사유. 지금은 refusal 만 싣는다(감사 A-203). */
    let stopReasonForDone = null

    /**
     * canUseTool 훅 (T1) — SDK가 도구 실행 직전 호출. 정책 평가 결과에 따라 분기:
     *  - allow → 즉시 통과
     *  - deny  → 차단(이유 메시지를 SDK에 반환)
     *  - plan_request → ApprovalManager.waitForDecision으로 in-flight pause.
     *    cloud가 SSE plan_request 수신 → 사용자 결재 → POST /v1/approval/:id로 resolve.
     */
    const canUseTool = async (toolName, input, toolMeta, toolUseId) => {
      // request_secret(Phase B)은 정책 게이트를 적용하지 않는다 — 도구 자체가 사용자 결재(secret_request)로
      // 안전성을 확보하고, 값은 LLM에 노출되지 않고 env로만 주입된다. 실행은 runTool→onRequestSecret이 담당.
      if (toolName === 'request_secret') {
        return { behavior: 'allow' }
      }

      // 반복 실패 회로 차단 — 정책 평가보다 먼저. 같은 (도구,입력)이 누적 실패했거나
      // 성공 없이 연속 실패가 쌓였으면, 정책상 allow여도 또 실행시키지 않고 근본 원인을
      // 모델에 돌려준다(deny). 모델이 같은 삽질 대신 다른 접근으로 전환하거나 한계를 보고하도록.
      const repeatBlockReason = repeatGuard.shouldBlock(toolName, input)
      if (repeatBlockReason) {
        emitSseEvent(sessionId, 'tool_use', {
          name: toolName,
          input,
          input_summary: `[반복 실패로 차단됨] ${summarizeToolInput(toolName, input)}`,
          tool_index: toolIndex++,
          blocked_by_policy: 'repeat-failure',
          // 막힌 호출의 id — 앱이 차단 표시를 이 호출 줄에 붙인다(이름만으로는 병렬 호출을 못 가린다).
          ...(typeof toolUseId === 'string' && toolUseId ? { tool_use_id: toolUseId } : {}),
        })
        return { behavior: 'deny', message: repeatBlockReason }
      }

      // 위키 탐색 한도는 정책 평가 전에 본다. 막힌 호출은 세지 않으며, 모델은 도구 없이 답으로 넘어간다.
      const wikiBudgetReason = wikiBudget.check(toolName)
      if (wikiBudgetReason) {
        emitSseEvent(sessionId, 'tool_use', {
          name: toolName,
          input,
          input_summary: `[위키 탐색 한도로 멈춤] ${summarizeToolInput(toolName, input)}`,
          tool_index: toolIndex++,
          blocked_by_policy: 'wiki-budget',
          ...(typeof toolUseId === 'string' && toolUseId ? { tool_use_id: toolUseId } : {}),
        })
        return { behavior: 'deny', message: wikiBudgetReason }
      }

      // 샌드박스 격리 예외(ADR 21 §2.4): 러너는 자기 cwd(=샌드박스 루트)를 알고 있으므로 여기서 주입한다.
      // cloud가 명시 sandboxRoot를 보냈으면 존중, 아니면 실행 cwd 사용. 끄는 스위치(DAIOPS_SANDBOX_WRITE_FREE)는
      // 어느 배포에서도 끄지 않아 없앴다(2026-11-05). 보호 경로는 그대로 막히고, 외향 발신 · 원격 실행 · 네트워크는 결재로 간다.
      const effectivePolicy = {
        ...params.policy,
        sandboxRoot: params.policy?.sandboxRoot ?? (params.context_dir ?? DEFAULT_CWD),
      }
      const decision = evaluatePolicy(effectivePolicy, toolName, input, params.has_approval_channel, toolMeta)

      if (decision.kind === 'allow') {
        return { behavior: 'allow', updatedInput: applyCacheRedirectCorrection(toolName, input) }
      }

      const summary = decision.commandSummary ?? summarizeToolInput(toolName, input)

      // 결재 · 차단이 생긴 이유를 한 줄 남긴다. 명령 원문은 비밀이 섞일 수 있어 남기지 않는다.
      // 11/04~05 작업 공간 안 단순 명령에 결재가 걸렸는데 판정 이유가 로그에 없어 원인을 못 잡았다(2026-11-05).
      console.log('[agent-runner] 도구 판정', JSON.stringify({
        tool: toolName,
        kind: decision.kind,
        reason: decision.reason,
        hasSandboxRoot: Boolean(effectivePolicy.sandboxRoot),
        runnerStartedAt: RUNNER_STARTED_AT,
      }))

      if (decision.kind === 'deny') {
        emitSseEvent(sessionId, 'tool_use', {
          name: toolName,
          input,
          input_summary: `[차단됨: ${decision.reason}] ${summary}`,
          tool_index: toolIndex++,
          blocked_by_policy: decision.reason,
          // 막힌 호출의 id — 앱이 차단 표시를 이 호출 줄에 붙인다(이름만으로는 병렬 호출을 못 가린다).
          ...(typeof toolUseId === 'string' && toolUseId ? { tool_use_id: toolUseId } : {}),
        })
        // 코드(`decision.reason`)와 문장을 함께 준다 — 코드는 기계가 분기하는 안정 계약이고
        // 문장은 모델이 다음 행동을 정하는 근거다. 한쪽만 주면 둘 다 못 한다.
        const guidance = decision.guidance ?? (decision.pathKind && PROTECTED_PATH_GUIDANCE_EN[decision.pathKind]) ?? DENY_GUIDANCE_EN[decision.reason] ?? 'Retrying the same call is unlikely to help. Report what you could not do.'
        return {
          behavior: 'deny',
          message: `Tool '${toolName}' was not run (policy: ${decision.reason}). ${guidance}`,
        }
      }

      // plan_request — in-flight pause
      const record = approvalManager.create(
        {
          toolName,
          commandSummary: summary,
          reason: decision.reason,
          sessionId,
        },
        approvalTimeoutMs,
      )
      approvalRouting.set(record.id, sessionId)

      emitSseEvent(sessionId, 'plan_request', {
        plan: buildPlanContent({ toolName, commandSummary: summary, reason: decision.reason }),
        operations: [`${toolName}: ${summary}`],
        session_id: sessionId,
        approval_id: record.id,
        tool_name: toolName,
        command_summary: summary,
        reason: decision.reason,
        // 원래 인자(0.34.0). 결재 카드가 받는 사람 · 본문 같은 칸을 고칠 수 있게 보인다(cloud 가 도구별로 고칠 칸을 정한다).
        // 요약(command_summary)은 200자에서 잘려 카드가 본문을 다 못 보였다. 너무 크면 싣지 않는다(카드는 고치기 칸 없이 요약만)
        ...toolInputField(input),
      })

      const result = await approvalManager.waitForDecision(record, approvalTimeoutMs)
      approvalRouting.delete(record.id)

      if (!result || result.kind === 'deny') {
        const blockedReason = result ? 'user-denied' : 'timeout'
        emitSseEvent(sessionId, 'tool_use', {
          name: toolName,
          input,
          input_summary: `[${result ? '거부됨' : '시간 초과'}] ${summary}`,
          tool_index: toolIndex++,
          blocked_by_policy: blockedReason,
          // 막힌 호출의 id — 앱이 차단 표시를 이 호출 줄에 붙인다(이름만으로는 병렬 호출을 못 가린다).
          ...(typeof toolUseId === 'string' && toolUseId ? { tool_use_id: toolUseId } : {}),
        })
        return { behavior: 'deny', message: result?.feedback || 'Approval denied or timed out' }
      }

      // allow_once / allow_always — proceed.
      // allowlist 누적은 cloud 측에서 workspace.policy.allowlist에 기록(T10).
      // 결재자가 카드에서 고친 칸이 있으면 그 값으로 실행한다(0.34.0). turn-manager 가 이 인자를 대화 이력의 도구 호출에 적으므로
      // 모델도 고친 값으로 보낸 것을 안다
      return { behavior: 'allow', updatedInput: applyCacheRedirectCorrection(toolName, mergeEditedInput(input, result.updatedInput)) }
    }

    /**
     * request_secret 도구 실행 (Phase B) — llm-wrapper runTool이 ctx.onRequestSecret으로 위임.
     * env에 이미 있으면 즉시 "사용 가능", 없으면 secret_request로 사용자에게 요청(in-flight pause).
     * 사용자가 값을 제공하면 *모듈-level secretStore(workspaceSecrets)*에 저장 → getToolEnv가 후속 Bash
     * 등의 자식 프로세스 env로만 주입(본체 process.env 불변). 값(평문)은 LLM에 절대 반환하지 않는다 —
     * 결과는 핸들 텍스트만. SSE에도 평문 미포함(tool_result 출력은 SEC-T4 maskSecretValues로 추가 차단).
     */
    const onRequestSecret = async (input) => {
      const keyName = typeof input?.key_name === 'string' ? input.key_name.trim() : ''
      const reason = typeof input?.reason === 'string' ? input.reason.trim() : ''
      // 에이전트가 제안하는 목적지. 이게 없으면 vault에 allowed_hosts 없이 저장돼 **재시작 후
      // 모든 요청이 fail-closed로 막히는** 키가 태어난다(그 세션에는 실값이 메모리에 있어 정상
      // 동작하므로 증상이 시간차를 두고 나타난다). 사용자가 카드에서 수정할 수 있다.
      const allowedHosts = normalizeAllowedHosts(input?.allowed_hosts)
      if (!isValidSecretKey(keyName)) {
        return {
          content: `request_secret: key_name '${keyName}'이(가) 유효하지 않아요. 대문자로 시작하는 영대문자/숫자/밑줄만 허용해요 (예: STRIPE_API_KEY).`,
          is_error: true,
        }
      }
      // 예약어(시스템 실행흐름·내부 인프라 시크릿)는 거부 — 격리의 2차 가드(자식 Bash 무결성·토큰 노출 방지).
      if (isReservedKey(keyName)) {
        return {
          content: `'${keyName}'은(는) 시스템 예약 환경변수라 등록할 수 없어요. 다른 이름을 쓰거나, 정말 필요하면 관리자에게 직접 설정을 요청하세요.`,
          is_error: true,
        }
      }

      // 이미 사용 가능하면 즉시 반환(턴 넘어 재요청 방지): (a) 이 프로세스에서 받은 적 있거나(workspaceSecrets),
      // (b) 재시작 시 vault→.integrations.env로 주입돼 Bash가 BASH_ENV로 이미 보유 중이거나. 값은 노출하지 않음.
      if (workspaceSecrets.has(keyName) || (await isKeyInIntegrationsEnv(keyName))) {
        emitSseEvent(sessionId, 'secret_used', { key_name: keyName })
        return { content: `'${keyName}'은(는) 이미 사용 가능해요. Bash 등에서 $${keyName}로 참조하세요. (값은 보안상 비공개)` }
      }

      // 없으면 사용자에게 요청 — in-flight pause. SSE secret_request에는 평문이 포함되지 않는다.
      const record = approvalManager.create(
        { toolName: 'request_secret', commandSummary: keyName, reason: reason || `'${keyName}' 환경변수가 필요해요`, sessionId },
        approvalTimeoutMs,
      )
      approvalRouting.set(record.id, sessionId)

      emitSseEvent(sessionId, 'secret_request', {
        key_name: keyName,
        reason: reason || `'${keyName}' 환경변수가 필요해요`,
        session_id: sessionId,
        approval_id: record.id,
        allowed_hosts: allowedHosts,
      })

      const result = await approvalManager.waitForDecision(record, approvalTimeoutMs)
      approvalRouting.delete(record.id)

      if (!result) {
        return {
          content: `'${keyName}' 입력 대기 시간이 초과됐어요. 사용자에게 다시 요청하거나, 설정의 환경변수 메뉴에서 직접 등록하도록 안내하세요.`,
          is_error: true,
        }
      }
      if (result.secretAction === 'skip' || result.kind === 'deny') {
        return {
          content: `사용자가 '${keyName}' 입력을 건너뛰었어요. 이 키 없이 가능한 다른 방법을 시도하거나, 대안을 사용자에게 물어보세요.`,
        }
      }
      const value = typeof result.value === 'string' ? result.value : ''
      if (!value) {
        return { content: `'${keyName}' 값이 비어 있어 등록하지 못했어요.`, is_error: true }
      }
      // 세션 store에 주입 → getToolEnv를 통해 도구 자식 프로세스 env로만 흐른다(본체 process.env 불변).
      // cloud는 별도로 vault(AES-256-GCM) + .integrations.env에 영속화(다음 sandbox 재시작 시 BASH_ENV로 자식 주입).
      workspaceSecrets.set(keyName, value)
      emitSseEvent(sessionId, 'secret_resolved', { key_name: keyName })
      return {
        content: `'${keyName}'이(가) 등록돼서 이제 사용 가능해요. Bash 등에서 $${keyName}로 참조하세요. (값은 보안상 비공개라 다시 표시되지 않아요)`,
      }
    }

    /**
     * remember 도구 실행 (ADR 19) — llm-wrapper runTool이 ctx.onRemember로 위임.
     * 저장은 cloud가 수행한다(정규 writer updateMemory('instructions:core')). runner는 remember_request
     * SSE를 발신하고 in-flight pause로 cloud 결과를 기다린다(request_secret과 동형). 저장된 규칙은
     * 이후 모든 작업 시스템 프롬프트에 always-lane으로 주입된다.
     */
    const onRemember = async (input) => {
      const content = typeof input?.content === 'string' ? input.content.trim() : ''
      if (!isValidRememberContent(content)) {
        return {
          content: `remember: 저장할 내용이 비어있거나 너무 길어요 (1~${REMEMBER_CONTENT_MAX}자). 규칙을 한 줄로 요약해 다시 시도하세요.`,
          is_error: true,
        }
      }

      const record = approvalManager.create(
        { toolName: 'remember', commandSummary: content.slice(0, 80), reason: '영구 기억 저장', sessionId },
        approvalTimeoutMs,
      )
      approvalRouting.set(record.id, sessionId)

      emitSseEvent(sessionId, 'remember_request', {
        content,
        session_id: sessionId,
        approval_id: record.id,
      })

      const result = await approvalManager.waitForDecision(record, approvalTimeoutMs)
      approvalRouting.delete(record.id)

      if (!result) {
        return {
          content: '기억 저장 응답 대기 시간이 초과됐어요. 사용자에게 설정 메뉴에서 직접 등록하도록 안내하거나 잠시 후 다시 시도하세요.',
          is_error: true,
        }
      }
      // 정책 거부 — 재시도해도 결과가 같으므로 "다시 시도"를 안내하지 않는다(턴 낭비 차단).
      if (result.rememberAction === 'blocked' && result.blockedReason === 'unsafe_content') {
        return { content: UNSAFE_MEMORY_CONTENT_GUIDANCE, is_error: true }
      }
      if (result.rememberAction === 'blocked') {
        // cloud 가 사유에 맞는 안내를 보냈으면 그것을 쓴다(숙달 꺼짐 · 기본 규칙 고정 · 승인함에 올림, 11/05).
        // 옛 cloud 는 보내지 않으므로 종전 문구가 남는다
        return { content: blockedRememberGuidance(result), is_error: true }
      }
      if (result.kind === 'deny' || isRememberFailure(result.rememberAction)) {
        return { content: '기억 저장에 실패했어요. 잠시 후 다시 시도하세요.', is_error: true }
      }
      if (result.rememberAction === 'duplicate') {
        return { content: `이미 기억하고 있는 내용이에요: "${content}"` }
      }
      return { content: `기억했어요 — 앞으로 작업에 항상 반영할게요: "${content}"` }
    }

    /**
     * 기억 편집(forget·revise) 공통 왕복 (ADR 31). onRemember와 동형이지만 SSE 이벤트와 resolve
     * 엔드포인트가 다르다(`memory_request` → POST /v1/memory/:id).
     *
     * 결재를 걸지 않는다 — ApprovalManager는 **in-flight 대기 채널로만** 쓴다(cloud가 처리 결과를
     * 실어 되돌리는 통로). 사용자에게 승인 UI가 뜨지 않는다. 권한 판정은 cloud가 출처·보호 비트로
     * 하고, 러너는 그 결과를 LLM에 전달만 한다.
     *
     * @param {'forget'|'revise'} op
     * @param {Record<string, unknown>} payload SSE data에 실을 연산별 인자
     * @param {string} summary 로그·대기 레코드용 요약
     * @param {(action: string, detail: Record<string, unknown>) => { content: string, is_error?: boolean }} render 결과 문구 생성(detail: cloud 가 실은 목록 · 후보 · 지운 줄, 0.30.0)
     */
    const runMemoryEdit = async (op, payload, summary, render) => {
      const record = approvalManager.create(
        { toolName: op, commandSummary: summary.slice(0, 80), reason: '영구 기억 편집', sessionId },
        approvalTimeoutMs,
      )
      approvalRouting.set(record.id, sessionId)

      emitSseEvent(sessionId, 'memory_request', {
        op,
        ...payload,
        session_id: sessionId,
        approval_id: record.id,
      })

      const result = await approvalManager.waitForDecision(record, approvalTimeoutMs)
      approvalRouting.delete(record.id)

      if (!result) {
        return {
          content: `${op} 응답 대기 시간이 초과됐어요. 규칙 정리는 잠시 후 다시 시도하거나 사용자에게 설정 메뉴에서 직접 처리하도록 안내하세요.`,
          is_error: true,
        }
      }
      // detail(0.30.0): cloud 가 실은 지금 규칙 목록 · 후보 · 지운 줄. 옛 cloud 면 빈 객체
      return render(String(result.memoryAction ?? 'failed'), result.memoryDetail ?? {})
    }

    /**
     * forget 도구 — 규칙 1건 삭제. 본문(content)이나 앞선 응답의 목록 번호(number + list_version)로 짚는다(0.30.0).
     * 못 찾으면 cloud 가 지금 규칙 목록을 실어 보내고, 그 목록을 응답에 붙여 직원이 「없다」고 단정하지 않게 한다
     * (daiops 10/20 세션 839ae5be: 바꿔 말한 문장으로 한 번 부르고 실패 → 「등록돼 있지 않다」).
     */
    const onForget = async (input) => {
      const target = readRuleTarget(input)
      if (!target) {
        return {
          content: `forget: 지울 규칙을 본문(content, 1~${MEMORY_RULE_MAX}자)이나 목록 번호(number + list_version)로 넘기세요.`,
          is_error: true,
        }
      }
      const label = 'content' in target ? target.content : `${target.number}번`
      return runMemoryEdit('forget', target, label, (action, detail) => {
        if (action === 'removed') return { content: `규칙을 지웠어요: "${detail.removed ?? label}"` }
        if (action === 'queued') {
          return {
            content: `기본 규칙이 「승인 뒤 수정」이라 바로 지우지 않고 매니저 승인함에 올렸어요: "${detail.removed ?? label}". 승인되면 지워진다고 사용자에게 알리세요.`,
          }
        }
        if (action === 'protected') {
          return {
            content: `지금은 이 규칙을 지울 수 없어요: "${label}". 그대로 두고, 필요하면 사용자에게 업무 방식 화면의 기본 규칙에서 직접 처리하도록 안내하세요.`,
          }
        }
        if (action === 'stale') {
          return { content: `그 사이 규칙 목록이 바뀌었어요. 새 목록에서 다시 고르세요.\n${formatRuleList(detail)}`, is_error: true }
        }
        if (action === 'not_found') {
          return { content: `"${label}"와 같은 규칙을 찾지 못했어요.\n${formatRuleList(detail)}`, is_error: true }
        }
        return { content: '규칙 삭제에 실패했어요. 잠시 후 다시 시도하세요.', is_error: true }
      })
    }

    /** revise 도구 — 규칙 1건의 본문 교체(원자적). 짚는 방법은 forget 과 같다(0.30.0). 날짜·출처 태그는 cloud가 보존한다. */
    const onRevise = async (input) => {
      const target = readRuleTarget(input)
      const newContent = typeof input?.new_content === 'string' ? input.new_content.trim() : ''
      if (!target || !isValidRuleText(newContent)) {
        return {
          content: `revise: 고칠 규칙(content 또는 number + list_version)과 새 내용(new_content, 1~${MEMORY_RULE_MAX}자)이 모두 필요해요.`,
          is_error: true,
        }
      }
      const label = 'content' in target ? target.content : `${target.number}번`
      return runMemoryEdit('revise', { ...target, new_content: newContent }, label, (action, detail) => {
        if (action === 'revised') return { content: `규칙을 고쳤어요: "${detail.before ?? label}" → "${newContent}"` }
        if (action === 'queued') {
          return {
            content: `기본 규칙이 「승인 뒤 수정」이라 바로 고치지 않고 매니저 승인함에 올렸어요: "${detail.before ?? label}" → "${newContent}". 승인되면 바뀐다고 사용자에게 알리세요.`,
          }
        }
        if (action === 'protected') {
          return { content: `지금은 이 규칙을 고칠 수 없어요: "${label}". 그대로 두세요.` }
        }
        if (action === 'duplicate') {
          return {
            content: `새 내용이 이미 있는 다른 규칙과 겹쳐서 바꾸지 않았어요: "${newContent}". 중복을 없애려면 한쪽을 forget하세요.`,
          }
        }
        if (action === 'stale') {
          return { content: `그 사이 규칙 목록이 바뀌었어요. 새 목록에서 다시 고르세요.\n${formatRuleList(detail)}`, is_error: true }
        }
        if (action === 'not_found') {
          return { content: `"${label}"와 같은 규칙을 찾지 못했어요.\n${formatRuleList(detail)}`, is_error: true }
        }
        if (action === 'blocked') return { content: UNSAFE_MEMORY_CONTENT_GUIDANCE, is_error: true }
        return { content: '규칙 수정에 실패했어요. 잠시 후 다시 시도하세요.', is_error: true }
      })
    }

    // SDK maxTurns는 절대 상한(brake)만 담당. 실제 통제는 자체 turnCount + plan_request 결재.
    // 결재 거부 시 abortController.abort()로 중단. SDK가 먼저 끝나면 자체 카운터의
    // 결재 기회를 잃으므로 충분히 크게.
    // Claude Agent SDK가 cache_control 마커를 노출하지 않으므로, 호출자(cloud)가 보낸 system_prompt
    // 기반 최종 string의 sha256 prefix를 로깅. 호출자 로그와 같은 hash면 SDK가 보는 prefix가
    // 안정적이라는 사후 증거 (캐시 hit 추적). 워크스페이스 규약(세션 프로토콜 등)은 호출자가 소유 —
    // runner는 받은 system_prompt를 그대로 사용한다.
    const baseSystemPrompt = params.system_prompt ?? ''
    // 후속 턴(history 비어있지 않음)에만 연속-턴 안내를 덧붙여 "Session Start" 재인사 회귀를 막는다.
    const isContinuationTurn = Array.isArray(params.history) && params.history.length > 0
    const effectiveSystemPrompt = isContinuationTurn
      ? `${baseSystemPrompt}\n\n${CONTINUATION_NOTICE}`
      : baseSystemPrompt
    const systemHash = createHash('sha256').update(effectiveSystemPrompt).digest('hex').slice(0, 8)
    console.log('[agent-runner] systemPrompt 합성', JSON.stringify({
      systemHash,
      systemLength: effectiveSystemPrompt.length,
      hasUpstreamSystem: !!params.system_prompt,
      isContinuationTurn,
      sdkSessionId: params.session_id ?? null,
    }))

    // SDK maxTurns는 절대 상한(brake)만 담당. 실제 통제는 자체 turnCount + plan_request 결재.
    // 결재 거부 시 abortController.abort()로 중단. SDK가 먼저 끝나면 자체 카운터의
    // 결재 기회를 잃으므로 충분히 크게.
    const queryOptions = {
      model: params.model ?? DEFAULT_FALLBACK_MODEL,
      systemPrompt: effectiveSystemPrompt,
      cwd: params.context_dir ?? DEFAULT_CWD,
      allowedTools,
      permissionMode: 'acceptEdits',
      maxTurns: SDK_HARD_MAX_TURNS,
      abortController,
      canUseTool,
      // request_secret(Phase B) 도구 노출 — LLM이 필요한 환경변수를 사용자에게 요청할 수 있게.
      // llm-wrapper가 options.tools를 LLM 요청 tools[]에 머지하고, runTool은 onRequestSecret/onRemember/
      // onForget/onRevise로 라우팅. forget·revise는 cloud가 memory_ops로 선언할 때만 노출(하위호환).
      tools: [
        REQUEST_SECRET_TOOL,
        REMEMBER_TOOL,
        ...(memoryOps.forget ? [FORGET_TOOL] : []),
        ...(memoryOps.revise ? [REVISE_TOOL] : []),
      ],
      // 구조화 출력(AGENT-API-2): 존재 시 llm-wrapper가 submit_structured_response 도구를 추가하고
      // turn-manager가 tool_choice로 강제 + 검증 통과 시 조기 종료한다.
      responseSchema: params.response_schema,
      // E-1 — llm-wrapper가 opts.thinking을 turn-manager로 forward하고, buildThinkingOptions가
      // output_config.effort로 변환한다. undefined면 기본 'medium'(현행 동작).
      thinking: params.thinking,
      // A-1 — turn-manager `applyToolExposure`가 이 목록에 없는 MCP 도구에 defer_loading을 붙인다.
      // undefined면 전량 로드(현행 동작).
      toolExposure: params.tool_exposure,
      // 개인정보 가명화 범위(content-guard). cloud가 워크스페이스 설정을 policy 봉투에 실어 보낸다.
      // 미지정(구버전 cloud)이면 러너 기본값 4종 — 그래서 배포 순서에 의존하지 않는다.
      piiTypes: params.policy?.piiTypes,
    }

    // 자체 turn 카운터: assistant 메시지 수신마다 +1. budget 도달 시 silent 자동 연장
    // (MAX_AUTO_EXTENSIONS까지), 초과 시 자연 종료. 사용자 결재(plan_request) 발신 X.
    let turnCount = 0
    let turnBudget = params.max_turns
    let extensionsUsed = 0

    /** 턴 한도로 자연 종료 결정 시 outer for-await을 break하기 위한 플래그. */
    let forceTerminate = false

    // MCP 서버가 있으면 SDK에 전달 (네이티브 HTTP transport)
    if (mcpServers.length > 0) {
      queryOptions.mcpServers = mcpServers
    }

    // 하이브리드 구조: SDK 호출은 llm-wrapper로 격리. 마이그레이션 트리거 시 wrapper만 교체.
    // emitLLMEvent는 호환 layer — 현재는 noop, 마이그레이션 시점에 LLMEvent 처리 활성화.
    // 히스토리를 XML(<conversation_history>/<turn>)로 납작하게 만들지 않고 role 분리 messages 배열로
    // 넘긴다 — 모델이 내부 태그를 흉내내 답변에 뱉는 프라이밍 제거(내부 태그 누출 근본 수정).
    // 시드 정규화(role 교대·첫 user 보정)는 turn-manager.normalizeConversationMessages가 담당.
    const sdkMessages = [
      ...(Array.isArray(params.history) ? params.history : []),
      { role: 'user', content: params.message },
    ]

    // turn-manager 가 text 블록의 text_delta 도착 시점마다 호출. 토큰 단위 라이브 표시용.
    // partial 이 한 번이라도 흐른 turn 은 block 단위 'text' emit 을 skip(중복 방지).
    let partialEmittedThisTurn = false

    // P1-A: rate_limit/overloaded/5xx/timeout 일시 실패는 jittered backoff로 재시도.
    // 단, retry 영역은 *첫 message yield 전*에만 — 한 번이라도 emit한 뒤 throw하면
    // SSE seq 정합 오염 위험이 있으므로 raw surface (retry-utils.asyncIteratorWithFirstYieldRetry).
    const retryingSdkStream = asyncIteratorWithFirstYieldRetry(
      () => runAnthropicSdkStream(
        { messages: sdkMessages, options: queryOptions },
        {
          signal: abortController.signal,
          // LLM 호출 ↔ turn 귀속 좌표(llm_usage_logs.message_id). cloud proxy 경로에서만
          // x-daiops-message-id 헤더로 나간다. 미지정(비대화형·구 호출자)이면 헤더 없음.
          messageId: params.message_id,
          onPartialText: (delta) => {
            partialEmittedThisTurn = true
            emitSseEvent(sessionId, 'text_delta', { delta })
          },
          onRequestSecret,
          onRemember,
          // cloud가 memory_ops로 선언하지 않았으면 도구 자체가 노출되지 않으므로 호출되지 않는다.
          onForget,
          onRevise,
          // Phase B 격리 — 세션 secret을 도구 자식 프로세스 env로만 전달(본체 process.env 미오염).
          getToolEnv: () => Object.fromEntries(workspaceSecrets),
          // 감싼 도구 셸에서 읽기 전용으로 덮을 보호 경로(`tool-sandbox.js`). cloud 가 보낸 목록이 우선, 없으면 내장 목록
          getProtectedPaths: () => (Array.isArray(params.policy?.protectedPaths) ? params.policy.protectedPaths : PROTECTED_HARNESS_PATHS),
          // 셸의 네트워크를 뗄지(`net-isolation.js`)
          networkIsolation: params.network_isolation,
          // P3-a — 도구(Bash) 실행 중 stdout/stderr tail 라이브 전송. 휘발성(buffer 미누적).
          onToolProgress: (p) => emitEphemeralSse(sessionId, 'tool_progress', p),
          // 크레덴셜 주입 프록시가 "허용 호스트 아님"으로 막은 사건. 자식 프로세스의 403 본문에만
          // 있던 것을 llm-wrapper가 건져 올린다 — cloud가 diagnostic으로 바꿔 화면에 고칠 위치까지
          // 안내한다. 값은 흐르지 않는다(키 이름·호스트만).
          onSecretBlocked: ({ secrets, host }) => {
            emitSseEvent(sessionId, 'secret_blocked', { secrets, host })
          },
          // A3 — 컨텍스트 관리(대용량 tool_result 오프로드 / 오래된 결과 프루닝) 발동 시 사용자 고지.
          //   기존엔 무성(silent)이라 "자료 일부가 왜 요약됐지"를 알 수 없었다. cloud가 diagnostic으로 노출.
          onOffload: ({ offloaded, freedChars }) => {
            emitSseEvent(sessionId, 'context_managed', { kind: 'offload', offloaded, freed_chars: freedChars })
          },
          onPrune: ({ pruned }) => {
            emitSseEvent(sessionId, 'context_managed', { kind: 'prune', pruned })
          },
          // 외부 MCP 승인 지문 대조(0.32.0). 클라우드가 받아 승인 원장에 남긴다(처음 고정 · 바뀌어 막음). 화면 이벤트가 아니다
          onMcpToolCheck: (servers) => {
            emitSseEvent(sessionId, 'mcp_tools_check', { servers })
          },
        },
      ),
      {
        signal: abortController.signal,
        onRetry: ({ attempt, delayMs, reason, status }) => {
          // cloud UI/로그에 가시화 — 활성 res가 있으면 SSE로, 없어도 buffer에는 누적.
          emitSseEvent(sessionId, 'retry', {
            attempt,
            delay_ms: delayMs,
            reason,
            ...(typeof status === 'number' ? { status } : {}),
          })
        },
      },
    )

    for await (const message of retryingSdkStream) {
      if (abortController.signal.aborted) break

      // 자체 turn 카운터: assistant 메시지 1건 = 1 turn. budget 도달 시 silent 자동 연장,
      // MAX_AUTO_EXTENSIONS 초과 시 자연 종료 (error_max_turns 경로와 동일 UX). 사용자 결재 없음.
      if (message.type === 'assistant') {
        turnCount++
        const budgetDecision = decideTurnBudget({
          turnCount,
          turnBudget,
          extensionsUsed,
          maxTurnsHard: params.max_turns_hard,
          maxAutoExtensions: MAX_AUTO_EXTENSIONS,
        })
        if (budgetDecision === 'extend') {
          extensionsUsed++
          turnBudget += AUTO_EXTEND_INCREMENT
          // 관찰성용 이벤트 — cloud-side 핸들러 없어도 무해(EventBuffer에만 누적).
          emitSseEvent(sessionId, 'auto_extended', {
            turn_count: turnCount,
            new_budget: turnBudget,
            extensions_used: extensionsUsed,
            max_extensions: MAX_AUTO_EXTENSIONS,
          })
        } else if (budgetDecision === 'stop') {
          // 호출자 명시 하드캡(max_turns)과 자동연장 소진(turn_budget_exhausted)을 코드로 구분.
          emitSseEvent(sessionId, 'error', {
            code: params.max_turns_hard ? 'max_turns' : 'turn_budget_exhausted',
            category: params.max_turns_hard ? 'max_turns' : 'turn_budget_exhausted',
            message: params.max_turns_hard
              ? `요청한 ${params.max_turns}턴 상한에 도달해 종료했어요`
              : '작업이 예상보다 길어져 여기서 일단 멈췄어요. 더 작은 단위로 나눠 다시 요청해주세요',
            recoverable: false,
          })
          abortController.abort()
          forceTerminate = true
          break
        }
      }

      // assistant 메시지: 텍스트와 도구 사용
      // 정책 평가는 canUseTool(T1)에서 사전 처리됨 — 여기까지 도달한 도구는 모두 allow된 것.
      if (message.type === 'assistant' && message.message?.content) {
        // typed 구조화 신호(AGENT-API-5): 최종 구조화 결과는 원시 JSON을 text로 흘리지 않고 전용
        // structured_output 이벤트로 발신한다(Option B — text=서술, structured=검증된 payload).
        // finalContent(=done.content)에는 계속 누적해 sync 트리거의 JSON 파싱 하위호환을 유지한다.
        const structuredPayload =
          'structuredResult' in message ? message.structuredResult : undefined
        // partial 이 흘렀으면 cumulative 'text' 는 중복이므로 skip. snapshot 으로 찍어
        // 같은 turn 의 모든 text 블록을 일관되게 처리한 뒤, 다음 turn 을 위해 flag 를 reset.
        const skipBlockTextEmit = partialEmittedThisTurn
        for (const block of message.message.content) {
          if ('text' in block && block.text) {
            if (structuredPayload !== undefined) {
              // 구조화 최종 결과가 정답이다. open phase에서 누적된 서술 텍스트를 덮어써 done.content를
              // 순수 JSON으로 유지한다 — sync 트리거의 JSON.parse(finalContent) 하위호환(AGENT-API-5).
              finalContent = block.text
            } else {
              finalContent += block.text
              if (!skipBlockTextEmit) {
                // partial 미수신 케이스(예: 비 streaming 경로)의 fallback.
                emitSseEvent(sessionId, 'text', { content: block.text })
              }
            }
          } else if ('name' in block) {
            const toolName = String(block.name ?? '')
            const toolInput = block.input ?? {}

            // 반복 루프 판단은 RepeatFailureGuard(canUseTool 사전 차단 + tool_result 기록)로 일원화.
            // 성공/실패 무관하게 동일 호출을 세던 옛 가드(REPEATED_TOOL_THRESHOLD)는 제거 — 성공하는
            // 폴링·읽기 도구를 루프로 오판해 하드 중단하던 문제(ADR38 Phase 3). 성공만 반복하는
            // 무해한 경우는 진전으로 보고 통과시키되, 전체 폭주는 turn budget(max_turns)이 백스톱.

            // 지식 경로 접근 감지 — /workspace/knowledge/ 하위를 읽는 도구면 플래그.
            // 클라우드 측 stream-handler가 이 플래그를 보고 recordDocumentAccess로 기록.
            const knowledgeAccess = detectKnowledgeAccess(toolName, toolInput)

            const myToolIndex = toolIndex++
            const toolUseId = typeof block.id === 'string' ? block.id : ''
            if (toolUseId) {
              toolIndexById.set(toolUseId, myToolIndex)
              toolCallById.set(toolUseId, { toolName, toolInput })
            }

            emitSseEvent(sessionId, 'tool_use', {
              name: toolName,
              input: toolInput,
              // 도구 입력 요약을 채워 보낸다 — cloud가 이 값을 thinkingLog/parts.input에 기록한다.
              // 비워 보내면(과거) 모델의 다음 턴 history에 "무슨 명령을 썼는지"가 통째로 누락돼,
              // 같은 첫 단계를 반복 재도출하는 루프가 생긴다(연속성 갭). 차단/거부 경로(902·921·958)는
              // 이미 summary를 싣고 있었고, 정상 경로만 비어 있던 것을 일치시킨다.
              input_summary: summarizeToolInput(toolName, toolInput),
              tool_index: myToolIndex,
              // tool_use 블록 id 동봉 — cloud가 결과를 순번이 아닌 이 id로 매칭한다.
              // 결재 승인 후 resume로 새 빈 logBuffer가 생기면 세션 누적 tool_index와
              // 새 버퍼의 순번이 어긋나 결과가 유실되던 갭(P0-a)을 막는다.
              ...(toolUseId ? { tool_use_id: toolUseId } : {}),
              ...(knowledgeAccess ? { knowledge_access: knowledgeAccess } : {}),
            })
            startToolProgress(myToolIndex)
          }
        }
        // typed 구조화 신호 발신 — 검증 통과한 최종 payload를 전용 이벤트로 1회. cloud sdk-event-mapper가
        // 이를 받아 공개 SSE structured 이벤트로 매핑한다(AGENT-API-5 T4).
        if (structuredPayload !== undefined) {
          emitSseEvent(sessionId, 'structured_output', { result: structuredPayload })
        }
        if (forceTerminate) break
        // 다음 turn 의 partial 추적을 위해 reset. (text_delta 가 또 흐르면 다시 true.)
        partialEmittedThisTurn = false
      }

      // user 메시지(다음 turn 입력)에는 SDK가 합성한 tool_result 블록이 들어 있음.
      // cloud onToolResult를 호출해 entry.duration_ms를 채울 수 있도록 SSE로 발행.
      // 매칭은 tool_use_id → toolIndex 맵을 통해 정확히 복원.
      if (message.type === 'user' && message.message?.content) {
        const blocks = Array.isArray(message.message.content) ? message.message.content : []
        for (const block of blocks) {
          if (!block || block.type !== 'tool_result') continue
          const tuid = typeof block.tool_use_id === 'string' ? block.tool_use_id : ''
          // RepeatFailureGuard에 결과 기록 — is_error면 실패. canUseTool 사전 차단의 deny도
          // SDK가 is_error 결과로 합성하므로 동일하게 실패로 집계된다(반복 deny 차단 일관성).
          const call = tuid ? toolCallById.get(tuid) : undefined
          if (call) repeatGuard.record(call.toolName, call.toolInput, block.is_error !== true)
          const matchedIndex = tuid ? toolIndexById.get(tuid) : undefined
          if (typeof matchedIndex !== 'number') continue
          // SDK는 content를 string 또는 [{type:'text', text}, ...] 형태로 줌. 텍스트만 추출.
          let output = ''
          if (typeof block.content === 'string') {
            output = block.content
          } else if (Array.isArray(block.content)) {
            output = block.content
              .map((c) => (c && typeof c.text === 'string' ? c.text : ''))
              .filter(Boolean)
              .join('\n')
          }
          // SEC-T4: emit/영속화 직전 secret 마스킹. echo $KEY / env 등으로 Bash stdout에
          // 흘러나온 평문을 2겹으로 가린다 — (1) 값 기반: 활성 secret 정확 일치,
          // (2) 토큰 모양: env가 덤프하는 ANTHROPIC_API_KEY(sk-ant) 등. emitSseEvent가
          // EventBuffer에도 누적하므로 SSE·디스크 영속(resume 로그) 양쪽이 한 번에 덮인다.
          // 자리표시자 라벨링은 llm-wrapper runTool에서 이미 적용된다(모델이 원문을 못 갖게 하려면
          // 거기가 원천). 여기서 한 번 더 도는 이유는 그 경로를 지나지 않는 MCP 결과 때문.
          const safeOutput = maskPlaceholders(maskTokensInText(maskSecretValues(output, workspaceSecrets.values())))
          emitSseEvent(sessionId, 'tool_result', {
            output: safeOutput,
            is_error: block.is_error === true,
            tool_index: matchedIndex,
            // tool_use 블록 id 동봉 — cloud setToolResult가 id로 정확 매칭(순번 폴백).
            ...(tuid ? { tool_use_id: tuid } : {}),
          })
          stopToolProgress(matchedIndex)
        }
      }

      // assistant/result 메시지의 usage 필드에서 토큰 누적 + SSE 발행
      // prompt caching 은 turn-manager 가 직접 건다(SDK 미사용 — llm-wrapper 헤더 참조).
      // TTL 은 **섞여 있다**: system 블록 1h · 메시지 꼬리 5m(`applyPromptCacheControl`).
      // cache_* 필드를 끝까지 전파해 클라우드가 hit ratio 를 측정할 수 있게 한다.
      //
      // 쓰기 토큰은 TTL 별 단가가 다르므로(5m 1.25배 · 1h 2.0배) 합계만으로는 원가를 낼 수 없다.
      // `cache_creation` 내역을 그대로 실어 보내 cloud 가 각각 곱하게 한다(0.25.0~).
      // 구버전 cloud 는 모르는 필드를 무시하므로 배포 순서에 의존하지 않는다.
      const usage = message.message?.usage
      if (usage) {
        const inputTokens = usage.input_tokens ?? 0
        const outputTokens = usage.output_tokens ?? 0
        const cacheReadTokens = usage.cache_read_input_tokens ?? 0
        const cacheCreationTokens = usage.cache_creation_input_tokens ?? 0
        if (inputTokens > 0 || outputTokens > 0 || cacheReadTokens > 0 || cacheCreationTokens > 0) {
          totalInputTokens += inputTokens
          totalOutputTokens += outputTokens
          emitSseEvent(sessionId, 'usage', {
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            cache_read_input_tokens: cacheReadTokens,
            cache_creation_input_tokens: cacheCreationTokens,
            ...(usage.cache_creation ? { cache_creation: usage.cache_creation } : {}),
          })
        }
      }

      // result 메시지: 완료
      if (message.type === 'result') {
        if (message.subtype === 'error_max_turns') {
          emitSseEvent(sessionId, 'error', {
            code: 'max_turns',
            category: 'max_turns',
            message: `도구 루프가 ${params.max_turns}턴 상한에 도달해 종료했어요. 더 작은 단위로 나눠 다시 요청해주세요`,
            recoverable: false,
          })
        } else if (message.subtype === 'error_stream_interrupted') {
          // 모델 스트림이 message_stop 없이 끊겼거나 pause_turn 이어 붙이기가 상한에 닿았다(감사 A-204).
          // 받은 데까지를 완료로 두면 중간에 끊긴 답이 정상 답처럼 저장된다. 재실행은 하지 않는다
          // (도구를 이미 돌렸을 수 있다) — 서버 오류 계열로 알린다.
          emitSseEvent(sessionId, 'error', {
            code: 'stream_interrupted',
            category: 'server_error',
            message: '답변을 만드는 중에 연결이 끊겼어요. 다시 요청해주세요',
            recoverable: false,
          })
        } else if (message.subtype === 'success' && message.stop_reason === 'refusal') {
          // 모델이 요청을 거절했다(감사 A-203, 제품 결정: 완료 + 거절 표시, 자동 복구 안 탐).
          // 안내 문구는 앱이 워크스페이스 언어의 사전에서 고른다(회귀 R2 4-d). 러너는 사실만 싣는다.
          stopReasonForDone = 'refusal'
        } else if (message.subtype === 'error_context_overflow') {
          // 컨텍스트 한도 초과 — 응답이 잘렸다. success로 두면 절단을 완료로 오인하므로 error로 surface.
          // (REF-T1 압축의 트리거. 압축 도입 전까지는 새 세션 권장으로 안내.)
          emitSseEvent(sessionId, 'error', {
            code: 'context_overflow',
            category: 'context_overflow',
            message: '대화가 너무 길어져 컨텍스트 한도에 도달했어요. 새 세션에서 다시 시작하면 이어갈 수 있어요',
            recoverable: false,
          })
        }
      }
    }

    // 완료 이벤트 (토큰 폴백 포함)
    emitSseEvent(sessionId, 'done', {
      content: finalContent,
      session_id: sessionId,
      total_input_tokens: totalInputTokens,
      total_output_tokens: totalOutputTokens,
      ...(stopReasonForDone ? { stop_reason: stopReasonForDone } : {}),
    })
    // Phase 3a-ii backstop: 정상 종료 결과를 finally의 ingest POST가 쓸 수 있게 outer로 복제.
    terminalIngestContent = finalContent
    terminalIngestStatus = 'completed'
  } catch (err) {
    // T1: 원문 스택·body는 errors.log(영속)에만. cloud로는 "분류 코드 + 시크릿 마스킹한 한 줄 요약"만 보낸다.
    // (레퍼런스 3사 공통 원칙: 원문 금지, 분류 코드는 필수.) message는 기존 호환을 위해 고정 유지.
    const cls = classifyLlmError(err)
    const detail = sanitizeErrorDetail(err)
    logError('[agent-runner] SDK execution error', `category=${cls.reason}`, err instanceof Error ? err.stack || err.message : err)
    emitSseEvent(sessionId, 'error', {
      code: 'sdk_error',
      category: cls.reason,
      status: cls.status,
      message: 'Agent execution failed.',
      detail,
      recoverable: false,
    })
    emitSseEvent(sessionId, 'done', { content: '', session_id: sessionId })
    // Phase 3a-ii backstop: 에러도 terminal(status='error')로 마감 신호. content는 partial 유실(finalContent는
    // try 스코프)이나 backstop의 값은 status 전이라 무해 — cloud 생존 시 onComplete의 풍부한 에러가 우선.
    terminalIngestStatus = 'error'
    terminalIngestErrorCode = cls.reason
  } finally {
    // 진행 중이던 도구 timer 모두 정리 (정상 종료/abort 무관).
    stopAllToolProgress()
    // 응답 벽시계 타이머 정리 (정상 종료 시 발화 방지).
    if (responseDeadlineTimer) clearTimeout(responseDeadlineTimer)
    // 현재 res가 활성 세션에 등록된 것과 일치하면 정리.
    // T5 resume이 res를 swap했을 수 있으므로 swap된 res는 resume 핸들러가 직접 닫는다.
    const session = activeSessions.get(sessionId)
    // heartbeat은 SDK 종료와 동시에 멈춤 — 모든 분기 공통.
    session?.heartbeatStop?.()
    if (session?.res === res) {
      activeSessions.delete(sessionId)
      if (!res.writableEnded) res.end()
    } else if (session) {
      // resume이 res를 가져갔음 — SDK 종료만 등록.
      // resume 핸들러의 polling 루프가 buffer.done을 감지하고 res.end()를 처리.
      activeSessions.delete(sessionId)
    } else {
      // 누군가 이미 정리. res 닫기만.
      if (!res.writableEnded) res.end()
    }

    // Phase 3a-ii backstop — turn 종료 결과를 cloud ingest로 POST(fail-soft, message_id 있을 때만).
    // 정상 경로에선 cloud onComplete가 먼저 마감 → ingest는 no-op(already_finalized). cloud 릴레이가
    // 죽은 경로에서만 러너가 실제 결과로 DB를 마감(QA#71). seq=최종 done 이벤트 seq. 예외는 비치명.
    if (params.message_id) {
      try {
        await postTerminalIngest({
          messageId: params.message_id,
          seq: getBufferState(sessionId)?.lastSeq ?? 0,
          status: terminalIngestStatus,
          content: terminalIngestContent,
          errorCode: terminalIngestErrorCode,
        })
      } catch {
        /* ingest 실패는 비치명 — Track1 reaper가 2차 backstop */
      }
    }
  }
}

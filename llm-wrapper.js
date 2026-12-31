/**
 * Agent Runner LLM Wrapper — Anthropic LLM stream을 LLMProvider.stream() 호환 layer로 격리.
 *
 * 책임:
 *  1. SDK 의존 제거 — `@anthropic-ai/claude-agent-sdk` 미사용. raw HTTP는 turn-manager로 격리.
 *  2. `sdkInput.options.canUseTool` + multi-turn loop은 turn-manager가 외부에서 운영.
 *  3. SDK_BUILTIN_TOOLS(Read/Edit/Glob/Grep/Bash/Write)는 자체 `tools/index.js`로 실행.
 *  4. yield 형식(`message.type === 'assistant'|'user'|'result'`)은 SDK 호환 — handler.js 무변경.
 *  5. ctx.emitLLMEvent(LLMEvent) hook도 유지 — sdkMessageToLLMEvents가 새 yield를 그대로 처리.
 *
 * 호출 인터페이스(handler.js 기준)는 *완전 동일*:
 *   for await (const message of runAnthropicSdkStream({ prompt, options }, { signal, emitLLMEvent }))
 *
 * options 호환 매핑 (handler.js → turn-manager):
 *   model, systemPrompt, allowedTools, abortController, canUseTool, mcpServers → 그대로
 *   cwd → ctx 경유로 tools/runBuiltinTool에 전달 (도구가 파일 IO 시 사용)
 *   maxTurns, permissionMode → turn-manager 자체 카운터 + canUseTool로 대체 (SDK 의미 보존)
 *   tools → allowedTools 기반 자동 wiring + options.tools에 사용자 정의 추가
 */

import { runAnthropicTurnManager } from './turn-manager.js'
import { BUILTIN_TOOLS, BUILTIN_TOOL_NAMES, runBuiltinTool, isBuiltinTool } from './tools/index.js'
import { isMcpToolName } from './mcp-client.js'
import { buildStructuredTool, STRUCTURED_TOOL_NAME } from './tools/submit-structured.js'
import { validateAgainstSchema } from './tools/validate-schema.js'
import { guardToolResult } from './content-guard.js'
import { createPseudonymRegistry } from './pii-pseudonymize.js'
import { maskPlaceholders, detectSecretBlockNotice } from './proxy/injection-core.js'

/**
 * @typedef {Object} TextDeltaEvent
 * @property {'text_delta'} type
 * @property {string} delta
 *
 * @typedef {Object} ToolUseStartEvent
 * @property {'tool_use_start'} type
 * @property {{ id: string, name: string }} tool
 *
 * @typedef {Object} ToolUseDeltaEvent
 * @property {'tool_use_delta'} type
 * @property {string} id
 * @property {string} input_delta
 *
 * @typedef {Object} ToolUseEndEvent
 * @property {'tool_use_end'} type
 * @property {string} id
 *
 * @typedef {Object} UsageEvent
 * @property {'usage'} type
 * @property {number} input_tokens
 * @property {number} output_tokens
 * @property {number=} cache_read_tokens
 *
 * @typedef {Object} TurnEndEvent
 * @property {'turn_end'} type
 * @property {'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence'} stop_reason
 *
 * @typedef {Object} ErrorEvent
 * @property {'error'} type
 * @property {{ code: string, message: string, retryable: boolean }} error
 *
 * @typedef {TextDeltaEvent | ToolUseStartEvent | ToolUseDeltaEvent | ToolUseEndEvent
 *          | UsageEvent | TurnEndEvent | ErrorEvent} LLMEvent
 *
 * @typedef {Object} SDKMessage
 * @property {'assistant' | 'user' | 'result'} type
 * @property {{ content?: any[], usage?: object }} [message]
 * @property {string} [subtype]
 */

/**
 * SDK 호환 메시지 1건을 LLMEvent[]로 변환.
 * turn-manager가 yield하는 메시지 shape도 SDK와 1:1 정합이라 본 함수는 변경 없이 동작.
 *
 *  - assistant text → text_delta (빈 텍스트는 skip)
 *  - tool_use → tool_use_start + tool_use_delta(input 통째 JSON) + tool_use_end
 *  - usage → 토큰 사용량 (cache_read 보존)
 *  - result → turn_end (subtype error_max_turns → max_tokens, 그 외 end_turn)
 *
 * @param {SDKMessage} message
 * @returns {LLMEvent[]}
 */
export function sdkMessageToLLMEvents(message) {
  /** @type {LLMEvent[]} */
  const events = []

  if (message?.type === 'assistant' && message.message?.content) {
    for (const block of message.message.content) {
      if (block && 'text' in block && typeof block.text === 'string' && block.text.length > 0) {
        events.push({ type: 'text_delta', delta: block.text })
      } else if (block && 'name' in block) {
        const id = typeof block.id === 'string' ? block.id : ''
        const name = String(block.name ?? '')
        events.push({ type: 'tool_use_start', tool: { id, name } })
        if (block.input !== undefined) {
          let inputDelta = ''
          try {
            inputDelta = JSON.stringify(block.input)
          } catch {
            inputDelta = ''
          }
          events.push({ type: 'tool_use_delta', id, input_delta: inputDelta })
        }
        events.push({ type: 'tool_use_end', id })
      }
    }
  }

  const usage = message?.message?.usage
  if (usage) {
    const input_tokens = usage.input_tokens ?? 0
    const output_tokens = usage.output_tokens ?? 0
    const cache_read_tokens = usage.cache_read_input_tokens
    if (input_tokens > 0 || output_tokens > 0 || (cache_read_tokens ?? 0) > 0) {
      const evt = { type: 'usage', input_tokens, output_tokens }
      if (cache_read_tokens !== undefined) evt.cache_read_tokens = cache_read_tokens
      events.push(evt)
    }
  }

  if (message?.type === 'result') {
    /** @type {'end_turn' | 'max_tokens'} */
    let stop_reason = 'end_turn'
    if (message.subtype === 'error_max_turns') stop_reason = 'max_tokens'
    events.push({ type: 'turn_end', stop_reason })
  }

  return events
}

/**
 * SDK_BUILTIN_TOOLS 이름 노출 — handler.js와 정합 유지용. handler.js의 SDK_BUILTIN_TOOLS와 동일.
 */
export const SDK_BUILTIN_TOOLS = BUILTIN_TOOL_NAMES

/**
 * Anthropic LLM stream + multi-turn loop + 자체 tool 실행 layer.
 *
 * 동작 (3.4 이후):
 *  - turn-manager로 위임 — raw HTTP fetch + SSE + canUseTool + multi-turn loop.
 *  - 빌트인 도구는 자체 runBuiltinTool로 실행, MCP 도구는 turn-manager 내부의 mcp-client registry로.
 *  - 매 yield된 SDK 호환 메시지마다 ctx.emitLLMEvent(LLMEvent)로 변환 emit.
 *  - ctx.signal.aborted 또는 sdkInput.options.abortController.signal.aborted 시 즉시 종료.
 *
 * @param {{ prompt?: string, messages?: Array<{role:string, content: string | Array<unknown>}>, options: Object & { model?: string, systemPrompt?: string, allowedTools?: string[], tools?: Array<{name:string,description?:string,input_schema?:object}>, cwd?: string, maxTurns?: number, canUseTool?: Function, mcpServers?: Array<any>, abortController?: AbortController, thinking?: any, cacheControl?: any, toolExposure?: {alwaysLoadTools: string[]} } }} sdkInput
 *   messages 지정 시 role 분리 대화 시드로 사용(내부 태그 프라이밍 제거). 미지정 시 prompt 단일 user 폴백.
 * @param {{
 *   signal?: AbortSignal,
 *   emitLLMEvent?: (event: LLMEvent) => void,
 *   fetchFn?: typeof globalThis.fetch,
 *   onPartialText?: (delta: string, index: number) => void,
 *   onToolProgress?: (p: { toolUseId?: string, elapsed_s: number, tail: string }) => void,
 *   messageId?: string,
 * }} [ctx]
 * @yields {SDKMessage}
 */
export async function* runAnthropicSdkStream(sdkInput, ctx = {}) {
  const opts = sdkInput.options ?? {}

  // abortController.signal과 ctx.signal 결합 — 양쪽 모두 abort 가능.
  const externalSignal = ctx.signal
  const acSignal = opts.abortController?.signal
  let combinedSignal = externalSignal ?? acSignal
  if (externalSignal && acSignal && externalSignal !== acSignal) {
    const ac = new AbortController()
    const link = () => ac.abort()
    if (externalSignal.aborted || acSignal.aborted) ac.abort()
    else {
      externalSignal.addEventListener('abort', link, { once: true })
      acSignal.addEventListener('abort', link, { once: true })
    }
    combinedSignal = ac.signal
  }

  // 도구 wiring:
  //  - allowedTools 안에 빌트인 이름이 있으면 BUILTIN_TOOLS에서 해당 항목만 노출.
  //  - 사용자 정의 options.tools(있다면)는 추가로 머지.
  //  - mcpServers는 turn-manager 내부에서 자동 wiring (mcp-client registry).
  const allowedSet = new Set(Array.isArray(opts.allowedTools) ? opts.allowedTools : BUILTIN_TOOL_NAMES)
  const builtinSubset = BUILTIN_TOOLS.filter((t) => allowedSet.has(t.name))
  const userTools = Array.isArray(opts.tools) ? opts.tools : []
  let tools = mergeUnique(builtinSubset, userTools)

  // 구조화 출력(AGENT-API-2): responseSchema가 있으면 submit_structured_response 가상 도구를 추가하고
  // turn-manager가 tool_choice로 강제한다. 검증은 아래 runTool 분기에서 수행.
  const responseSchema = opts.responseSchema && typeof opts.responseSchema === 'object' ? opts.responseSchema : null
  if (responseSchema) {
    tools = mergeUnique(tools, [buildStructuredTool(responseSchema)])
  }

  // web server tool (5.4): allowedTools에 WebSearch/WebFetch가 있으면 Anthropic server tool로 등록.
  // agent-runner는 anthropic 단일이라 'server' 고정 (ANTHROPIC_CAPS.webTools와 정합). WebSearch/WebFetch는
  // BUILTIN_TOOLS에 없어 로컬 tool def로는 추가되지 않고 server tool로만 흐른다 (runTool 라우팅 없음).
  const webTools = {
    search: allowedSet.has('WebSearch') ? 'server' : 'none',
    fetch: allowedSet.has('WebFetch') ? 'server' : 'none',
  }

  // runTool: 빌트인은 자체 실행, MCP는 turn-manager가 routing(자기 registry에서 처리).
  const runToolInner = async (name, input, runCtx) => {
    // 구조화 출력(AGENT-API-2): submit_structured_response는 스키마 검증 후 결과를 JSON 문자열로 반환.
    // 통과 시 turn-manager가 이 tool_result를 최종 응답으로 삼아 조기 종료하고, 실패 시 is_error로
    // 돌려주면 멀티턴 루프가 자기수정 재시도한다(forced tool_choice 유지).
    if (name === STRUCTURED_TOOL_NAME) {
      if (!responseSchema) {
        return { content: 'submit_structured_response: response_schema가 설정되지 않았습니다.', is_error: true }
      }
      const { ok, errors } = validateAgainstSchema(responseSchema, input)
      if (!ok) {
        return {
          content: `스키마 검증 실패 — 아래 항목을 고쳐 다시 제출하세요:\n${errors.join('\n')}`,
          is_error: true,
        }
      }
      let json = ''
      try {
        json = JSON.stringify(input)
      } catch {
        return { content: 'submit_structured_response: 결과를 JSON으로 직렬화할 수 없습니다.', is_error: true }
      }
      return { content: json }
    }
    // request_secret(Phase B): handler가 주입한 onRequestSecret 콜백으로 위임 — 결재 대기 + env 주입.
    // 값(평문)은 LLM에 노출되지 않고, 결과는 "$KEY 사용 가능" 핸들 텍스트만 반환된다.
    if (name === 'request_secret') {
      if (typeof ctx.onRequestSecret === 'function') return ctx.onRequestSecret(input)
      return { content: 'request_secret: 이 환경에서는 secret 요청이 지원되지 않습니다.', is_error: true }
    }
    // remember(ADR 19): handler가 주입한 onRemember 콜백으로 위임 — cloud updateMemory 저장 + 결과 대기.
    if (name === 'remember') {
      if (typeof ctx.onRemember === 'function') return ctx.onRemember(input)
      return { content: 'remember: 이 환경에서는 기억 저장이 지원되지 않습니다.', is_error: true }
    }
    // forget·revise(ADR 31): 기억 편집. 도구 노출 자체가 cloud의 memory_ops 선언으로 게이트되므로
    // 콜백 부재는 정상 경로에서 도달하지 않는다(방어적 fallback만 남긴다).
    if (name === 'forget') {
      if (typeof ctx.onForget === 'function') return ctx.onForget(input)
      return { content: 'forget: 이 환경에서는 기억 삭제가 지원되지 않습니다.', is_error: true }
    }
    if (name === 'revise') {
      if (typeof ctx.onRevise === 'function') return ctx.onRevise(input)
      return { content: 'revise: 이 환경에서는 기억 수정이 지원되지 않습니다.', is_error: true }
    }
    if (isBuiltinTool(name)) {
      // Phase B 격리: 세션 secret을 자식 프로세스 env로만 주입(본체 process.env 미오염).
      // ctx.getToolEnv()가 {KEY:value} 맵을 반환하면 buildToolEnv(extra)로 Bash 등 자식에 머지된다.
      return runBuiltinTool(name, input, {
        cwd: opts.cwd,
        signal: runCtx?.signal ?? combinedSignal,
        env: typeof ctx.getToolEnv === 'function' ? ctx.getToolEnv() : undefined,
        protectedPaths: typeof ctx.getProtectedPaths === 'function' ? ctx.getProtectedPaths() : undefined,
        networkIsolation: ctx.networkIsolation,
        // P3-a — 실행 중 tail 라이브 표시. 현재 실행 중인 tool_use_id를 붙여 handler가 SSE로 전달.
        onProgress: typeof ctx.onToolProgress === 'function'
          ? (p) => ctx.onToolProgress({ ...p, toolUseId: runCtx?.toolUseId })
          : undefined,
      })
    }
    // MCP 프리픽스도 아니고 빌트인도 아니면 turn-manager가 에러 처리.
    if (isMcpToolName(name)) {
      // 이 분기는 turn-manager가 자체 routing하므로 도달하지 않지만 안전 fallback.
      return { content: `Unrouted MCP tool: ${name}`, is_error: true }
    }
    return { content: `Unknown tool: ${name}`, is_error: true }
  }

  /**
   * 도구 결과에서 크레덴셜 자리표시자를 `<placeholder:KEY>` 라벨로 바꾼다.
   *
   * 여기서 감싸는 이유: 이 반환값이 **모델에게 가는 tool_result 그 자체**다. handler의 SSE emit
   * 단계에서만 가리면 화면은 깨끗해도 모델은 원문을 손에 쥔 채라, "키 알려줘"에 그대로 옮겨 적는다.
   * 원천에서 라벨로 바꾸면 모델이 애초에 원문을 갖지 못한다.
   *
   * 적용 범위: 빌트인 도구(bash/read/grep 등 — placeholder가 실제로 새는 경로). MCP 결과는
   * turn-manager가 자체 routing하므로 여기를 지나지 않는다(handler의 emit 단계에서 한 번 더 가린다).
   *
   * 트레이드오프: 에이전트가 파일에서 읽은 placeholder를 그대로 되쓰면 라벨이 기록된다.
   * 상시 프롬프트가 "값을 파일에 저장하지 말고 `$KEY`로 참조만 하라"고 지시해 이를 막는다.
   */
  /**
   * 가명 대장 — 이 스트림(=잡) 안에서만 산다.
   *
   * 🔒 원본 번호 → 토큰 매핑을 들고 있으므로 로그·응답 어디에도 내보내지 않는다.
   * 잡이 끝나면 클로저와 함께 사라진다.
   */
  const pseudonymRegistry = createPseudonymRegistry()

  const runTool = async (name, input, runCtx) => {
    const raw = await runToolInner(name, input, runCtx)
    /**
     * 미신뢰 콘텐츠 가드 — 외부 문서에서 온 결과만 가명화 + 봉투 처리 (content-guard.js).
     *
     * placeholder 마스킹보다 **먼저** 건다. 순서를 뒤집으면 봉투 태그가 마스킹 대상 문자열에
     * 섞여 경계가 흐려진다. 대상이 아니면 원본 객체를 그대로 돌려주므로 기존 경로는 무영향이다.
     */
    const result = guardToolResult({
      name,
      input,
      result: raw,
      registry: pseudonymRegistry,
      types: opts.piiTypes,
      onCounts: (counts) => ctx.onPiiPseudonymized?.(counts),
    })
    if (result && typeof result.content === 'string') {
      // 프록시 차단(허용 호스트 미지정)은 자식 프로세스의 403 응답 본문으로만 존재한다. 여기서
      // 건져 올려 구조화 신호로 올리면 사용자가 "어떤 키가 어느 호스트에서 막혔는지"와 고칠 위치를
      // 곧바로 보게 된다 — 없으면 에이전트가 요약한 "인증 실패"만 남는다.
      const blocked = detectSecretBlockNotice(result.content)
      if (blocked && typeof ctx.onSecretBlocked === 'function') {
        try {
          ctx.onSecretBlocked(blocked)
        } catch {
          // 관측 신호가 도구 실행을 깨서는 안 된다.
        }
      }
      return { ...result, content: maskPlaceholders(result.content) }
    }
    return result
  }

  const turnManagerInput = {
    prompt: sdkInput.prompt,
    messages: sdkInput.messages,
    options: {
      model: opts.model ?? 'claude-sonnet-5-6',
      systemPrompt: opts.systemPrompt,
      tools,
      allowedTools: opts.allowedTools,
      maxTurns: opts.maxTurns,
      maxTokens: opts.maxTokens,
      thinking: opts.thinking,
      cacheControl: opts.cacheControl,
      mcpServers: opts.mcpServers,
      // A-1 — turn-manager가 이 목록에 없는 MCP 도구에 defer_loading을 붙인다. undefined면 전량 로드.
      toolExposure: opts.toolExposure,
      webTools,
      // 구조화 출력: 존재 시 turn-manager가 submit_structured_response로 강제 + 검증 통과 시 조기 종료.
      structuredToolName: responseSchema ? STRUCTURED_TOOL_NAME : undefined,
      // 재시도 캡을 소진했을 때 그 제출물을 살려도 되는가 — 위반이 경계(길이·개수·범위)뿐이면 살린다.
      // 스키마는 여기(llm-wrapper)에만 있으므로 판정을 함수로 넘긴다.
      structuredAcceptOnCap: responseSchema
        ? (submitted) => validateAgainstSchema(responseSchema, submitted).boundsOnly
        : undefined,
      // 최종턴 전환 모드(AGENT-API-5): 미지정 시 turn-manager 기본값 'final_turn'(도구 선사용 후 구조화).
      // 'immediate'는 turn 0부터 강제(단발 변환 하위호환).
      structuredMode: opts.structuredMode,
    },
  }

  const turnManagerCtx = {
    signal: combinedSignal,
    canUseTool: opts.canUseTool,
    runTool,
    fetchFn: ctx.fetchFn,
    onPartialText: ctx.onPartialText,
    // LLM 호출 ↔ turn 귀속 좌표. cloud proxy 경로에서만 x-daiops-message-id 헤더가 된다
    // (resolveUpstream 참조). 미제공이면 헤더가 붙지 않고 cloud는 NULL로 기록한다.
    messageId: ctx.messageId,
    // 컨텍스트 관리 관찰성(우선순위1·4) — 제공 시 프루닝/오프로드 발생을 상위로 전달. 미제공이면 noop.
    onPrune: ctx.onPrune,
    onOffload: ctx.onOffload,
  }

  for await (const message of runAnthropicTurnManager(turnManagerInput, turnManagerCtx)) {
    if (combinedSignal?.aborted) break
    if (ctx.emitLLMEvent) {
      try {
        for (const event of sdkMessageToLLMEvents(message)) ctx.emitLLMEvent(event)
      } catch {
        // LLMEvent emit 실패는 메시지 yield에 영향 없음.
      }
    }
    yield message
  }
}

/**
 * @param {Array<{name:string}>} a
 * @param {Array<{name:string}>} b
 */
function mergeUnique(a, b) {
  const seen = new Set(a.map((t) => t.name))
  return [...a, ...b.filter((t) => !seen.has(t.name))]
}

// 모델 올리기 1단계(다음 세대 5.6) 준비: 지금 모델의 요청은 그대로, 새 id 는 400 없이 나가는지.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAnthropicRequest,
  buildThinkingOptions,
  dropThinkingAfterHistoryEdit,
  runAnthropicTurnManager,
  runsHistoryEditCheck,
  getAnthropicMaxOutput,
  rejectsForcedToolChoice,
  supportsAdaptiveThinking,
  supportsXhighEffort,
} from './turn-manager.js'
import { buildStructuredTool, STRUCTURED_TOOL_NAME } from './tools/submit-structured.js'

const CURRENT = ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-5']
const NEXT = ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5']
const forcedReq = (model) => ({
  model,
  messages: [{ role: 'user', content: 'hi' }],
  tools: [buildStructuredTool({ type: 'object' })],
  toolChoice: { type: 'tool', name: STRUCTURED_TOOL_NAME },
})

describe('모델 올리기 준비 (5.6 세대)', () => {
  it('지금 모델 셋의 thinking 설정은 종전과 같다', () => {
    assert.equal(buildThinkingOptions('claude-haiku-4-5-20251001', undefined), null)
    assert.deepEqual(buildThinkingOptions('claude-sonnet-4-6', undefined), {
      thinking: { type: 'adaptive', display: 'summarized' },
      output_config: { effort: 'medium' },
    })
    // Opus 5 는 effort 를 보내지 않는다(API 기본 high)
    assert.deepEqual(buildThinkingOptions('claude-opus-5', undefined), {
      thinking: { type: 'adaptive', display: 'summarized' },
    })
  })

  it('지금 모델 셋의 강제 tool_choice 와 thinking 끄기는 종전과 같다', () => {
    for (const model of CURRENT) {
      const body = buildAnthropicRequest(forcedReq(model))
      assert.deepEqual(body.tool_choice, { type: 'tool', name: STRUCTURED_TOOL_NAME }, model)
      assert.equal('thinking' in body, false, model)
      assert.equal(rejectsForcedToolChoice(model), false, model)
    }
  })

  it('haiku-5 를 더해도 haiku 4.5 는 5세대로 잡히지 않는다', () => {
    assert.equal(supportsAdaptiveThinking('claude-haiku-4-5-20251001'), false)
    assert.equal(supportsXhighEffort('claude-haiku-4-5-20251001'), false)
    assert.equal(supportsAdaptiveThinking('claude-haiku-5-5'), true)
    assert.equal(supportsXhighEffort('claude-haiku-5-5'), true)
  })

  it('Haiku 5.5 는 temperature 를 떨군다', () => {
    const body = buildAnthropicRequest({ model: 'claude-haiku-5-5', messages: [{ role: 'user', content: 'hi' }], temperature: 0 })
    assert.equal('temperature' in body, false)
  })

  it('🔴 Opus 5.5/5.6 은 effort 를 안 주면 high 를 명시한다(기본 medium 으로 깊이가 내려가지 않게)', () => {
    for (const model of ['claude-opus-5-6', 'claude-opus-5-5']) {
      assert.deepEqual(buildThinkingOptions(model, undefined).output_config, { effort: 'high' }, model)
      // 지정하면 지정한 값
      assert.deepEqual(buildThinkingOptions(model, { effort: 'low' }).output_config, { effort: 'low' }, model)
    }
    // Sonnet 5.6 은 API 기본(medium)을 쓴다 = 지금 Sonnet 4.6 에 채워 보내는 값과 같다
    assert.equal('output_config' in buildThinkingOptions('claude-sonnet-5-6', undefined), false)
  })

  it('🔴 강제 tool_choice 를 거절하는 모델은 auto 로 보내고 thinking 을 켠 채 둔다', () => {
    for (const model of ['claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5']) {
      const body = buildAnthropicRequest(forcedReq(model))
      assert.deepEqual(body.tool_choice, { type: 'auto' }, model)
      assert.equal(body.thinking?.type, 'adaptive', model)
    }
    // Haiku 5.5 는 강제를 받는다(문서의 거절 목록에 없다)
    assert.deepEqual(buildAnthropicRequest(forcedReq('claude-haiku-5-5')).tool_choice, { type: 'tool', name: STRUCTURED_TOOL_NAME })
  })

  it('새 id 의 출력 한도가 표에서 온다', () => {
    for (const model of NEXT) assert.equal(getAnthropicMaxOutput(model), 128_000, model)
    assert.equal(getAnthropicMaxOutput('claude-opus-5'), 128_000)
  })
})

// ── 지난 대화 검사(preserved thinking) 대비: 도구 결과 줄이기 뒤 thinking 블록 떼기 ──────────────

function sse(events) {
  return events.map((e) => `event: ${e.event}\ndata: ${JSON.stringify(e.data)}\n\n`).join('')
}
const BIG = 10_000_000
const toolTurn = (id) => sse([
  { event: 'message_start', data: { message: { usage: { input_tokens: BIG, output_tokens: 0 } } } },
  { event: 'content_block_start', data: { index: 0, content_block: { type: 'thinking', thinking: '' } } },
  { event: 'content_block_delta', data: { index: 0, delta: { type: 'thinking_delta', thinking: 'think ' + id } } },
  { event: 'content_block_delta', data: { index: 0, delta: { type: 'signature_delta', signature: 'sig-' + id } } },
  { event: 'content_block_stop', data: { index: 0 } },
  { event: 'content_block_start', data: { index: 1, content_block: { type: 'tool_use', id, name: 'Read', input: {} } } },
  { event: 'content_block_delta', data: { index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a.ts"}' } } },
  { event: 'content_block_stop', data: { index: 1 } },
  { event: 'message_delta', data: { delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } } },
  { event: 'message_stop', data: {} },
])
const finalTurn = sse([
  { event: 'message_start', data: { message: { usage: { input_tokens: 50, output_tokens: 0 } } } },
  { event: 'content_block_start', data: { index: 0, content_block: { type: 'text', text: '' } } },
  { event: 'content_block_delta', data: { index: 0, delta: { type: 'text_delta', text: 'Done' } } },
  { event: 'content_block_stop', data: { index: 0 } },
  { event: 'message_delta', data: { delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3 } } },
  { event: 'message_stop', data: {} },
])
function seqFetch(list) {
  const calls = []
  let i = 0
  const fn = async (_url, init) => {
    calls.push(JSON.parse(init.body))
    const body = list[Math.min(i++, list.length - 1)]
    return new Response(new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(body)); c.close() } }), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  fn.calls = calls
  return fn
}
async function runLong(model) {
  const fetchFn = seqFetch([toolTurn('t1'), toolTurn('t2'), toolTurn('t3'), toolTurn('t4'), finalTurn])
  const pruned = []
  for await (const _ of runAnthropicTurnManager(
    { prompt: 'go', options: { model } },
    { fetchFn, apiKey: 'k', canUseTool: async () => ({ behavior: 'allow' }), runTool: async () => ({ content: 'x'.repeat(20_000) }), onPrune: (p) => pruned.push(p) },
  )) { /* 소비 */ }
  return { calls: fetchFn.calls, pruned }
}
const thinkingCount = (body) =>
  body.messages.filter((m) => m.role === 'assistant' && Array.isArray(m.content)).flatMap((m) => m.content).filter((b) => b.type === 'thinking').length

describe('지난 대화 검사 대비 (preserved thinking)', () => {
  it('검사하는 모델만 고른다', () => {
    for (const m of ['claude-haiku-5-5', 'claude-sonnet-5-6', 'claude-opus-5-6', 'claude-opus-5-5']) assert.equal(runsHistoryEditCheck(m), true, m)
    for (const m of ['claude-haiku-4-5-20251001', 'claude-sonnet-4-6', 'claude-opus-5', 'claude-sonnet-5']) assert.equal(runsHistoryEditCheck(m), false, m)
  })

  it('지금 모델은 블록을 그대로 둔다', () => {
    const msgs = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'a', signature: 's' }, { type: 'text', text: 'b' }] }]
    assert.equal(dropThinkingAfterHistoryEdit(msgs, 'claude-sonnet-4-6'), false)
    assert.equal(msgs[0].content.length, 2)
    assert.equal(dropThinkingAfterHistoryEdit(msgs, 'claude-sonnet-5-6'), true)
    assert.deepEqual(msgs[0].content, [{ type: 'text', text: 'b' }])
  })

  it('🔴 긴 대화에서 도구 결과 줄이기가 돌면, 새 모델은 그 뒤 요청에 thinking 블록이 없다', async () => {
    const { calls, pruned } = await runLong('claude-sonnet-5-6')
    assert.ok(pruned.length > 0, '줄이기가 돌아야 한다')
    const last = calls[calls.length - 1]
    // 줄이기 뒤 마지막 요청: 앞서 쌓인 블록은 모두 떼었다(줄이기는 매 턴 돌아 새 블록도 뗀다)
    assert.equal(thinkingCount(last), 0)
  })

  it('🔴 지금 모델(Sonnet 4.6)은 줄이기가 돌아도 thinking 블록을 종전대로 보낸다', async () => {
    const { calls, pruned } = await runLong('claude-sonnet-4-6')
    assert.ok(pruned.length > 0)
    assert.ok(thinkingCount(calls[calls.length - 1]) > 0)
  })
})

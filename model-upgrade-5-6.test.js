// 모델 올리기 1단계(다음 세대 5.6) 준비: 지금 모델의 요청은 그대로, 새 id 는 400 없이 나가는지.
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'

import {
  buildAnthropicRequest,
  buildThinkingOptions,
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

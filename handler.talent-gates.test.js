import { describe, it, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { evaluatePolicy, talentGateMiss, TALENT_GATE_LIMITS } from './handler.js'

// 인재 결과물 전 확인(0.45.0). 하이퍼프레임 영상 인재가 화면을 안 보고 렌더하던 것(12-16~20 활용도 시험)에서 출발했고,
// 규칙은 인재마다 daiops.yaml 이 적는다. 여기서는 엔진이 인재 이름을 모른 채 맞게 막고 푸는지만 본다.
const gate = {
  id: 'look-before-render',
  talent: 'hyperframes-video-producer',
  before: '^hyperframes\\s+render\\b',
  root: 'arg-dir',
  requires: [{ dir: '.hyperframes/artifacts/snapshots' }],
  message: 'Run hyperframes snapshot and open the PNGs.',
}

let root
let project
let snapped
before(() => {
  root = mkdtempSync(path.join(tmpdir(), 'talent-gate-'))
  project = path.join(root, 'film')
  mkdirSync(project)
  snapped = path.join(root, 'snapped')
  mkdirSync(path.join(snapped, '.hyperframes/artifacts/snapshots/a'), { recursive: true })
  writeFileSync(path.join(snapped, '.hyperframes/artifacts/snapshots/a/beat-1.png'), 'png')
  mkdirSync(path.join(root, 'empty/.hyperframes/artifacts/snapshots'), { recursive: true })
})
after(() => rmSync(root, { recursive: true, force: true }))

const policy = (gates, extra = {}) => ({ security: 'full', ask: 'off', askFallback: 'full', allowlist: [], sandboxRoot: root, toolOverrides: { deny: [], ask: [], askSoft: [] }, talentGates: gates, ...extra })
const decide = (command, gates = [gate], extra) => evaluatePolicy(policy(gates, extra), 'Bash', { command }, false)

describe('조건이 빠졌으면 막고 이유를 돌려준다', () => {
  for (const command of [
    'cd film && hyperframes render -q draft',
    'hyperframes render ./film -o out.mp4',
    'cd empty && hyperframes render',
    'npm run build; cd film && hyperframes render --quality draft',
    'cd film && FOO=1 hyperframes render',
  ]) {
    it(command, () => {
      const d = decide(command)
      assert.equal(d.kind, 'deny')
      assert.equal(d.reason, 'talent-gate')
      assert.match(d.guidance, /look-before-render/)
      assert.match(d.guidance, /hyperframes-video-producer/)
      assert.match(d.guidance, /\.hyperframes\/artifacts\/snapshots/)
      assert.match(d.guidance, /Run hyperframes snapshot/)
    })
  }
  it('전권이 아니어도 같은 거절', () => {
    assert.equal(decide('cd film && hyperframes render', [gate], { security: 'allowlist', ask: 'on-miss', askFallback: 'deny' }).reason, 'talent-gate')
  })
})

describe('조건이 채워졌거나 걸리지 않는 명령은 통과', () => {
  for (const command of [
    'cd snapped && hyperframes render -q draft',
    'hyperframes render ./snapped -o out.mp4',
    'cd film && hyperframes snapshot --at 1,5',
    'cd film && hyperframes check --json',
    'echo "hyperframes render" > note.txt',
    'cat render.log',
  ]) {
    it(command, () => assert.notEqual(decide(command).reason, 'talent-gate'))
  }
  it('게이트 칸이 없으면 종전과 같다', () => {
    assert.notEqual(evaluatePolicy({ security: 'full', sandboxRoot: root, toolOverrides: { deny: [], ask: [], askSoft: [] } }, 'Bash', { command: 'cd film && hyperframes render' }, false).reason, 'talent-gate')
  })
  it('Bash 가 아닌 도구는 보지 않는다', () => {
    assert.notEqual(evaluatePolicy(policy([gate]), 'Write', { file_path: path.join(project, 'index.html'), content: 'x' }, false).reason, 'talent-gate')
  })
  it('잘못된 정규식, 빈 requires, 너무 긴 정규식은 건너뛴다', () => {
    const bad = [
      { ...gate, before: '([' },
      { ...gate, requires: [] },
      { ...gate, before: 'h'.repeat(TALENT_GATE_LIMITS.pattern + 1) },
    ]
    assert.equal(talentGateMiss(bad, 'cd film && hyperframes render', { cwd: root }), null)
  })
  it('변수가 든 경로는 풀 수 없어 막지 않는다', () => {
    assert.equal(talentGateMiss([{ ...gate, root: undefined, requires: [{ dir: '$OUT/snaps' }] }], 'hyperframes render', { cwd: root }), null)
  })
})

describe('file 조건', () => {
  const specGate = { id: 'spec-first', before: '^hyperframes\\s+render\\b', requires: [{ file: 'SPEC.md' }] }
  it('빈 파일은 없는 것으로 본다', () => {
    writeFileSync(path.join(project, 'SPEC.md'), '')
    assert.deepEqual(talentGateMiss([specGate], 'cd film && hyperframes render', { cwd: root })?.missing, ['SPEC.md'])
  })
  it('내용이 있으면 통과', () => {
    writeFileSync(path.join(project, 'SPEC.md'), '# spec')
    assert.equal(talentGateMiss([specGate], 'cd film && hyperframes render', { cwd: root }), null)
  })
})

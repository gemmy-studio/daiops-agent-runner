/**
 * Bash tool — 쉘 명령 실행. agent-runner sandbox 안에서만 사용 가정.
 *
 *  - workdir 검증 (존재하지 않으면 즉시 에러).
 *  - timeout + abort signal 결합 → SIGTERM 후 잠시 후 SIGKILL.
 *  - stdout/stderr 각 64KB 상한 + truncate 안내.
 *  - exit code 비-0 → is_error.
 *
 * 정책 가드는 cloud canUseTool에서 처리 (rm -rf 같은 위험 명령). 본 도구는 실행만.
 */

import { spawn } from 'node:child_process'
import { existsSync, openSync, closeSync, writeFileSync, mkdirSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { resolvePath, resolveCwd, buildToolEnv } from './_common.js'
import { ensureJobKeepalive, resolveJobsDir, resolveJobsMetaDir } from '../job-keepalive.js'
import { admitTool, buildSpawnArgs, MIN_FREE_BYTES } from '../tool-cpu-lane.js'
import { attachToToolCgroup } from '../tool-cgroup.js'
import { wrapToolSpawn, toolSandboxRefusal } from '../tool-sandbox.js'
import { planNetwork, ISOLATED_JOB_NOTE } from '../net-isolation.js'
import { logWarn } from '../logger.js'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_TIMEOUT_MS = 5 * 60 * 1000
const MAX_OUTPUT_BYTES = 64 * 1024
const SIGKILL_GRACE_MS = 2000
// P3-a — 실행 중 stdout/stderr tail 라이브 표시 주기(2초)·줄 수(12). odysseus _run_subprocess_streaming 차용.
const PROGRESS_INTERVAL_MS = 2000
const PROGRESS_TAIL_LINES = 12

/** 문자열의 마지막 n줄만 반환 (라이브 tail용). */
function lastLines(s, n) {
  const lines = s.split('\n')
  return lines.length <= n ? s : lines.slice(-n).join('\n')
}

// 잡 레지스트리 경로는 job-keepalive.js 가 정본이다(순환 import 를 끊으려고 옮김). BashOutput/KillShell 이 이 이름으로 쓴다
export { resolveJobsDir }

export const BASH_TOOL = Object.freeze({
  name: 'Bash',
  description: 'Execute a shell command via /bin/bash -c. Default timeout 30s, max 300s. stdout/stderr captured up to 64KB each.',
  input_schema: {
    type: 'object',
    properties: {
      command: { type: 'string' },
      timeout: { type: 'number', description: 'Timeout in milliseconds (max 300000)' },
      run_in_background: { type: 'boolean', description: 'Run detached and return a job_id immediately (no timeout). Use BashOutput to read output and KillShell to stop.' },
      description: { type: 'string', description: '5-10 word summary (optional)' },
    },
    required: ['command'],
  },
})

/**
 * @param {{command: string, timeout?: number, description?: string}} input
 * @param {{ cwd?: string, signal?: AbortSignal, env?: Record<string,string>, networkIsolation?: string, onProgress?: (p: {elapsed_s: number, tail: string}) => void }} [ctx]
 * @returns {Promise<{content: string, is_error?: boolean}>}
 */
export async function runBash(input, ctx = {}) {
  if (!input || typeof input.command !== 'string' || !input.command) {
    return { content: 'Bash: command is required', is_error: true }
  }
  if (ctx.signal?.aborted) return { content: 'Bash: aborted before start', is_error: true }
  // 감싸기가 고장이면 감싸지 않고 돌리지 않는다(tool-sandbox.js blocking)
  const refusal = toolSandboxRefusal()
  if (refusal) return { content: refusal, is_error: true }

  const cwd = resolvePath(resolveCwd(ctx), '/')
  if (!existsSync(cwd)) {
    return { content: `Bash: cwd '${cwd}' does not exist`, is_error: true }
  }

  // 백그라운드: detached spawn 후 즉시 job_id 반환 (timeout/await 미적용).
  if (input.run_in_background === true) {
    const network = await planNetwork(ctx.networkIsolation)
    if (network.refusal) return { content: network.refusal, is_error: true }
    if (ctx.signal?.aborted) return { content: 'Bash: aborted', is_error: true }
    return runBackground(input, ctx, cwd, network)
  }

  const timeoutMs = Math.min(
    MAX_TIMEOUT_MS,
    typeof input.timeout === 'number' && input.timeout > 0 ? input.timeout : DEFAULT_TIMEOUT_MS,
  )

  // nice 저우선은 아래 buildSpawnArgs가 **모든** 명령에 적용한다(이름 분기 없음).
  // admission은 명령 이름이 아니라 **실제 메모리 여유**를 보고 pacing한다 — 부족하면 상한 있는 대기,
  // 회복되지 않아도 결국 통과(fail-open). 하드 상한은 커널(tool-cgroup)이 집행한다.
  const admit = await admitTool({ signal: ctx.signal })
  if (!admit.admitted) return { content: 'Bash: aborted', is_error: true }
  if (admit.waitedMs > 0) {
    logWarn('[tool-resources] 메모리 여유 대기', {
      waitedMs: admit.waitedMs,
      forced: admit.forced,
      freeMb: admit.freeBytes === null ? null : Math.round(admit.freeBytes / (1024 * 1024)),
      minFreeMb: Math.round(MIN_FREE_BYTES / (1024 * 1024)),
      command: input.command.slice(0, 60),
    })
  }

  // 메모리를 기다린 뒤에 정한다. 기다리는 사이에 떼기 시작했으면 이 명령도 떼어서 띄운다
  const network = await planNetwork(ctx.networkIsolation)
  if (network.refusal) return { content: network.refusal, is_error: true }
  if (ctx.signal?.aborted) return { content: 'Bash: aborted', is_error: true }

  return await new Promise((resolve) => {
    const { file, args } = wrapToolSpawn(buildSpawnArgs(['-c', input.command]), { protectedPaths: ctx.protectedPaths, network })
    const child = spawn(file, args, {
      cwd,
      env: buildToolEnv(ctx.env),
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    // 커널 집행 계층 편입(활성 시에만). 실패해도 nice·pacing이 그대로 동작한다.
    attachToToolCgroup(child.pid)

    let stdoutBuf = ''
    let stderrBuf = ''
    let stdoutTrunc = false
    let stderrTrunc = false
    let settled = false
    let sigkillTimer = null

    // P3-a — 실행 중 tail 라이브 전송. 첫 푸시는 2초 후(짧은 명령은 미발신). best-effort.
    const startedAt = Date.now()
    const progressTimer = typeof ctx.onProgress === 'function'
      ? setInterval(() => {
          const combined = stderrBuf ? `${stdoutBuf}\n${stderrBuf}` : stdoutBuf
          const tail = lastLines(combined, PROGRESS_TAIL_LINES).trim()
          if (!tail) return
          try {
            ctx.onProgress({ elapsed_s: Math.round((Date.now() - startedAt) / 1000), tail })
          } catch { /* UI 진행 표시 실패는 실행에 비치명 */ }
        }, PROGRESS_INTERVAL_MS)
      : null
    if (progressTimer) progressTimer.unref?.()

    const killProcess = () => {
      try { child.kill('SIGTERM') } catch { /* dead */ }
      sigkillTimer = setTimeout(() => {
        try { child.kill('SIGKILL') } catch { /* dead */ }
      }, SIGKILL_GRACE_MS)
    }

    const settle = (result) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (sigkillTimer) clearTimeout(sigkillTimer)
      if (progressTimer) clearInterval(progressTimer)
      try { child.kill('SIGTERM') } catch { /* dead */ }
      if (ctx.signal?.removeEventListener) ctx.signal.removeEventListener('abort', onAbort)
      resolve(result)
    }

    const onAbort = () => {
      killProcess()
      settle({
        content: `Bash: aborted by signal\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}`.trim(),
        is_error: true,
      })
    }
    if (ctx.signal) {
      if (ctx.signal.aborted) { settle({ content: 'Bash: aborted', is_error: true }); return }
      ctx.signal.addEventListener('abort', onAbort, { once: true })
    }

    const timer = setTimeout(() => {
      killProcess()
      settle({
        content: `Bash: timeout after ${timeoutMs}ms\n--- stdout ---\n${stdoutBuf}\n--- stderr ---\n${stderrBuf}`.trim(),
        is_error: true,
      })
    }, timeoutMs)

    child.stdout.on('data', (chunk) => {
      if (stdoutBuf.length >= MAX_OUTPUT_BYTES) { stdoutTrunc = true; return }
      stdoutBuf += chunk.toString('utf8')
      if (stdoutBuf.length > MAX_OUTPUT_BYTES) {
        stdoutBuf = stdoutBuf.slice(0, MAX_OUTPUT_BYTES)
        stdoutTrunc = true
      }
    })
    child.stderr.on('data', (chunk) => {
      if (stderrBuf.length >= MAX_OUTPUT_BYTES) { stderrTrunc = true; return }
      stderrBuf += chunk.toString('utf8')
      if (stderrBuf.length > MAX_OUTPUT_BYTES) {
        stderrBuf = stderrBuf.slice(0, MAX_OUTPUT_BYTES)
        stderrTrunc = true
      }
    })

    child.on('error', (err) => {
      settle({ content: `Bash: spawn failed: ${err.message}`, is_error: true })
    })

    child.on('close', (code, signal) => {
      const truncNote = (stdoutTrunc || stderrTrunc)
        ? `\n[…output truncated at ${MAX_OUTPUT_BYTES} bytes per stream]`
        : ''
      const status = signal ? `signal=${signal}` : `exit=${code}`
      const stderrSection = stderrBuf ? `\n--- stderr ---\n${stderrBuf}` : ''
      const body = `${stdoutBuf}${stderrSection}${truncNote}\n[${status}]`.trim()
      settle({ content: body, ...(code !== 0 ? { is_error: true } : {}) })
    })
  })
}

/**
 * 백그라운드(detached) 실행 — 즉시 job_id 반환. stdout/stderr는 JOBS_DIR/<id>.log로,
 * 메타는 <id>.meta.json으로 기록. 작업은 agent-runner(persistent sandbox 프로세스)와
 * 독립적으로 계속 돈다. BashOutput(job_id)로 폴링, KillShell(job_id)로 종료.
 *
 * @param {{command: string}} input
 * @param {{ env?: Record<string,string> }} ctx
 * @param {string} cwd
 * @param {{ isolate: boolean }} network
 * @returns {{content: string, is_error?: boolean}}
 */
function runBackground(input, ctx, cwd, network) {
  const jobsDir = resolveJobsDir()
  // 메타는 감싼 셸이 못 쓰는 폴더에 둔다(job-keepalive.js resolveJobsMetaDir)
  const metaDir = resolveJobsMetaDir()
  try {
    mkdirSync(jobsDir, { recursive: true })
    mkdirSync(metaDir, { recursive: true })
  } catch (err) {
    return { content: `Bash: failed to create jobs dir '${jobsDir}': ${err.message}`, is_error: true }
  }

  const jobId = randomUUID()
  const logPath = path.join(jobsDir, `${jobId}.log`)
  const metaPath = path.join(metaDir, `${jobId}.meta.json`)
  const exitPath = path.join(jobsDir, `${jobId}.exit`)

  let logFd
  try {
    logFd = openSync(logPath, 'a')
  } catch (err) {
    return { content: `Bash: failed to open job log: ${err.message}`, is_error: true }
  }

  // detached + unref된 잡은 부모가 waitpid로 exit code를 회수할 수 없다. 명령 종료 직후
  // 종료 코드를 sentinel 파일(<id>.exit)에 기록하게 래핑 → BashOutput이 이를 읽어 exitCode 판정.
  // 사용자 명령은 서브셸 ( )로 감싼다 — 명령 안의 exit가 wrapper 셸까지 종료시켜 sentinel 기록을
  // 건너뛰는 것을 막는다. exitPath는 UUID 기반이라 안전하나 공백 대비 single-quote.
  const wrapped = `( ${input.command} )\n__daiops_rc=$?; echo "$__daiops_rc" > '${exitPath}'; exit $__daiops_rc`

  // 백그라운드 잡은 fire-and-forget이라 세마포어 슬롯을 보유/반납할 수 없다 → nice 저우선만 적용해
  // 장기 백그라운드 파싱이 인터랙티브 turn의 CPU를 굶기지 않게 한다.
  // Wave 1부터는 이름 분기 없이 모든 백그라운드 잡이 저우선이다 — 종전에는 분류를 벗어난 장기 잡이
  // nice 0으로 무제한 누적될 수 있었고, 백그라운드는 세마포어도 없어 방어가 0이었다.
  const { file, args } = wrapToolSpawn(buildSpawnArgs(['-c', wrapped]), { protectedPaths: ctx.protectedPaths, background: true, network })

  let child
  try {
    child = spawn(file, args, {
      cwd,
      env: buildToolEnv(ctx.env),
      detached: true,
      stdio: ['ignore', logFd, logFd],
    })
  } catch (err) {
    try { closeSync(logFd) } catch { /* already closed */ }
    return { content: `Bash: spawn failed: ${err.message}`, is_error: true }
  }
  // 부모는 자체 fd를 닫는다 — 자식이 dup된 fd를 보유.
  try { closeSync(logFd) } catch { /* already closed */ }
  // 백그라운드 잡은 fire-and-forget이라 러너가 사후 개입할 수 없다 → 커널 집행 편입이 특히 중요하다
  // (unref 전에 붙인다. 이후에는 이 pid를 다시 만질 기회가 없다).
  attachToToolCgroup(child.pid)
  child.unref()

  const meta = {
    job_id: jobId,
    pid: child.pid,
    cmd: input.command,
    cwd,
    startedAt: new Date().toISOString(),
    status: 'running',
  }
  try {
    writeFileSync(metaPath, JSON.stringify(meta, null, 2))
  } catch { /* 메타 기록 실패는 비치명 — pid 반환은 유효 */ }

  // 활성 잡 동안 sandbox auto-stop 연기. proxy 미구성 시 no-op.
  try { ensureJobKeepalive() } catch { /* keepalive 시작 실패는 잡 실행에 비치명 */ }

  return {
    content: JSON.stringify({ job_id: jobId, pid: child.pid, status: 'running', log: logPath, ...(network.isolate ? { note: ISOLATED_JOB_NOTE } : {}) }),
  }
}

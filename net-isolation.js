/**
 * AI 팀원 셸의 네트워크 분리(0.49.0). 바깥 통신을 막는 AI 팀원의 셸은 네트워크 없이 띄우고, 주입 프록시로 이어지는 소켓 파일 하나만
 * 준다. 프록시 환경 변수를 지우거나 소켓을 직접 여는 프로그램도 허용 목록 밖으로 나갈 수 없다(CONTRACT.md 2-5).
 *
 * 여기서는 "이 명령을 떼어서 띄우나"와 "언제 열린 셸을 끝내나"를 정한다. 실제로 떼는 일은 `tool-sandbox.js`, 셸 안의 중계는
 * `proxy/shell-relay.js`, 허용 목록은 `proxy/egress-policy.js`, 끝내는 일은 `open-network-shells.js` 가 한다.
 */
import { mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { logWarn } from './logger.js'

/** 프록시 소켓을 두는 폴더. 감싼 셸에는 읽기 전용으로 붙어 소켓을 바꿔치기할 수 없다 */
export const EGRESS_SOCKET_DIR = '/run/daiops-egress'
export const SHELL_RELAY = path.join(path.dirname(fileURLToPath(import.meta.url)), 'proxy', 'shell-relay.js')
/** 허용 목록을 받지 못했을 때 다시 받아 보는 간격 */
const REFRESH_INTERVAL_MS = 15_000
/** 다시 받는 동안 명령을 붙잡아 두는 최대 시간. 넘으면 떼어서 띄우고 프록시가 모두 막는다 */
const REFRESH_WAIT_MS = 5_000

const state = {
  /** 부팅 점검을 통과했나. 통과하지 못하면 떼지 않는다 */
  available: false,
  reason: 'not checked',
  isolated: 0,
  /** 떼지 못해 명령을 거절하는 중인가. 앱의 상태 진단이 읽는다 */
  refused: false,
}
/** @type {{ port: number, socketPath: string, isEnforcing: () => boolean } | null} */
let route = null
/** @type {(() => Promise<unknown>) | null} */
let refreshPolicy = null
let refreshing = null
let refreshedAt = 0
/** 가장 최근에 시작한 턴이 요구한 단계. 그 전에 시작해 아직 도는 턴의 명령에도 건다 */
let turnLevel = null
/** @type {() => Promise<number>} */
let stopOpenShells = async () => 0
/** 떼기 시작했나. 시작할 때 열린 셸을 끝내는 일의 약속이고, 명령은 그것이 끝난 뒤에 뜬다 */
let closing = null

/** 부팅 점검 결과를 적는다(`tool-sandbox.js`) */
export function setNetIsolationAvailable(available, reason = null) {
  state.available = available
  state.reason = reason
}

/** 프록시가 뜨면 셸이 나갈 길을 알린다(`server.js`) */
export function setEgressRoute(next) {
  route = next
}

/** 허용 목록을 다시 받는 함수를 알린다(`server.js`) */
export function setEgressRefresh(fn) {
  refreshPolicy = fn
}

/** 열린 셸을 끝내는 함수를 알린다(`server.js`) */
export function setOpenShellStopper(fn) {
  stopOpenShells = fn
}

const levelOf = (level) => (level === 'required' || level === 'preferred' ? level : null)

/** 새 턴이 시작됐다(`handler.js`). 앱이 그 턴에 보낸 단계를 받는다 */
export function beginTurnIsolation(level) {
  turnLevel = levelOf(level)
  return settle()
}

/** 허용 목록을 새로 받았다(`server.js`). 차단이 풀렸으면 앞선 턴의 단계도 지난 것이다 */
export function onEgressPolicyChange(isEnforcing) {
  if (!isEnforcing) turnLevel = null
  return settle()
}

/**
 * 떼기 시작하는 순간, 그 전에 띄워 네트워크가 열린 셸을 모두 끝낸다. 그 셸은 뒤에 조회한 데이터를 파일로 넘겨받아 밖으로 보낼 수 있다.
 * 한 번 끝내면 다음부터는 모두 떼어서 뜨므로 다시 볼 필요가 없다
 */
function settle() {
  const isWanted = turnLevel !== null || !!route?.isEnforcing()
  state.refused = turnLevel === 'required' && !state.available
  if (!isWanted) closing = null
  else if (!closing && (state.available || turnLevel === 'required')) {
    closing = stopOpenShells().then(
      (count) => { if (count > 0) logWarn('[net-isolation] 네트워크가 열린 셸 종료', { count }) },
      (err) => {
        closing = null // 다음 턴에 다시 해 본다
        logWarn('[net-isolation] 네트워크가 열린 셸을 끝내지 못함', { error: err instanceof Error ? err.message : String(err) })
      },
    )
  }
  return closing ?? Promise.resolve()
}

/** 소켓 파일을 둘 자리를 만들고 지난번에 남은 것을 지운다 */
export function prepareSocketPath(dir = EGRESS_SOCKET_DIR) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const socketPath = path.join(dir, 'proxy.sock')
  rmSync(socketPath, { force: true })
  return socketPath
}

async function refreshOnce(now) {
  if (!refreshing) {
    if (!refreshPolicy || now - refreshedAt < REFRESH_INTERVAL_MS) return
    refreshedAt = now
    refreshing = refreshPolicy().catch(() => {}).finally(() => { refreshing = null })
  }
  let timer
  const giveUp = new Promise((resolve) => { timer = setTimeout(resolve, REFRESH_WAIT_MS) })
  await Promise.race([refreshing, giveUp])
  clearTimeout(timer)
}

/**
 * 이 명령의 네트워크.
 *  - `required`: 회사 DB 를 연결한 AI 팀원. 떼지 못하면 명령을 돌리지 않는다
 *  - `preferred`: 네트워크가 이미 바깥에서 막혀 있는 곳(온프레미스). 떼지 못하면 프록시 환경 변수만으로 돌린다
 *  - 앱이 보내지 않아도 뒤에 시작한 턴이 요구했거나 프록시가 차단 중이면 따른다
 * @param {unknown} level
 * @returns {Promise<{ isolate: boolean, route?: { port: number, socketPath: string } | null, refusal?: string }>}
 */
export async function planNetwork(level, now = Date.now()) {
  const asked = levelOf(level) ?? turnLevel
  if (asked === 'required' && !state.available) return { isolate: false, refusal: REFUSAL }
  if (!state.available || (!asked && !route?.isEnforcing())) return { isolate: false }
  await closing
  // 목록을 아직 받지 못했으면 한 번 더 받아 본다. 그래도 없으면 떼어서 띄우고 프록시가 모두 막는다
  if (!route?.isEnforcing()) await refreshOnce(now)
  state.isolated++
  return { isolate: true, route: route ? { port: route.port, socketPath: route.socketPath } : null }
}

const REFUSAL = 'Bash is unavailable: this workspace is connected to a company database, so shell commands must run without direct '
  + 'network access, and this workspace cannot do that yet. Do not try to work around this. Tell the user that terminal commands are '
  + 'unavailable until the workspace is rebuilt, and continue with tools that do not need the shell where possible.'

/** 백그라운드로 띄운 명령에 덧붙이는 안내. 셸마다 루프백이 따로라 다른 명령에서 이 서버에 닿지 않는다 */
export const ISOLATED_JOB_NOTE = 'This command has its own private localhost. A server started here can only be reached from inside this same '
  + 'command, not from later Bash calls. To use a local server, start it and call it in one Bash command. Processes left behind after the '
  + 'main command exits lose network access, so keep the main command running while they work.'

/** `/health.toolSandbox.network` */
export function netIsolationState() {
  return { ...state }
}

export function _resetNetIsolationForTest() {
  Object.assign(state, { available: false, reason: 'not checked', isolated: 0, refused: false })
  route = null
  refreshPolicy = null
  refreshing = null
  refreshedAt = 0
  turnLevel = null
  closing = null
  stopOpenShells = async () => 0
}

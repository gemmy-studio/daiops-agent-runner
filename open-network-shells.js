/**
 * 네트워크가 열린 채 떠 있는 셸을 끝낸다. 떼기 시작할 때 한 번 부른다(`net-isolation.js`).
 *
 * 잡 기록이 아니라 지금 떠 있는 프로세스를 본다. 본 명령이 끝나고 남은 자식, 새 세션으로 옮긴 자식, 이전 러너가 띄운 것, 돌고 있는
 * 앞쪽 명령까지 모두 해당한다. 감싼 셸은 pid 이름공간이 러너와 달라 러너, 꾸러미 설치, 앱이 띄운 프로그램과 구별된다.
 */
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs'
import path from 'node:path'

const GRACE_MS = 2_000
const POLL_MS = 100
/** 끝내는 사이에 새로 갈라져 나온 것까지 보는 횟수 */
const KILL_ROUNDS = 5

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * @param {{ procRoot?: string, kill?: (pid: number, signal: string) => void, graceMs?: number }} [deps]
 * @returns {Promise<number>} 끝낸 프로세스 수
 */
export async function stopOpenNetworkShells({ procRoot = '/proc', kill = process.kill.bind(process), graceMs = GRACE_MS } = {}) {
  const signalAll = (pids, signal) => {
    for (const pid of pids) try { kill(pid, signal) } catch { /* 이미 끝났다 */ }
  }
  const found = openNetworkShells(procRoot)
  signalAll(found, 'SIGTERM')
  for (let waited = 0; waited < graceMs && openNetworkShells(procRoot).length > 0; waited += POLL_MS) await sleep(POLL_MS)
  let left = openNetworkShells(procRoot)
  for (let round = 0; round < KILL_ROUNDS && left.length > 0; round++) {
    signalAll(left, 'SIGKILL')
    await sleep(POLL_MS)
    left = openNetworkShells(procRoot)
  }
  if (left.length > 0) throw new Error(`${left.length}개가 끝나지 않음`)
  return found.length
}

/** 감싼 셸의 프로세스 가운데 네트워크가 러너와 같은 것. 읽지 못한 것도 열린 것으로 본다. /proc 가 없으면(macOS) 없다 */
export function openNetworkShells(procRoot = '/proc') {
  if (!existsSync(procRoot)) return []
  const own = { net: namespace(procRoot, 'self', 'net'), pid: namespace(procRoot, 'self', 'pid'), depth: pidDepth(procRoot, 'self') }
  return readdirSync(procRoot)
    .filter((name) => /^\d+$/.test(name) && isWrapped(procRoot, name, own))
    .filter((pid) => {
      const net = namespace(procRoot, pid, 'net')
      return net === own.net || (net === null && isAlive(procRoot, pid))
    })
    .map(Number)
}

function isWrapped(procRoot, pid, own) {
  const depth = pidDepth(procRoot, pid)
  if (depth !== null && own.depth !== null) return depth > own.depth
  // NSpid 줄이 없는 커널(gVisor)
  const ns = namespace(procRoot, pid, 'pid')
  return ns !== null && own.pid !== null && ns !== own.pid
}

/** pid 이름공간이 몇 겹인가. 누구나 읽을 수 있는 칸이라 프로세스가 감출 수 없다 */
function pidDepth(procRoot, pid) {
  try {
    const line = readFileSync(path.join(procRoot, pid, 'status'), 'utf8').match(/^NSpid:\s*(.+)$/m)
    return line ? line[1].trim().split(/\s+/).length : null
  } catch {
    return null
  }
}

function namespace(procRoot, pid, kind) {
  try { return readlinkSync(path.join(procRoot, pid, 'ns', kind)) } catch { return null }
}

/** 끝났지만 아직 거두지 않은 프로세스(좀비)와 이미 사라진 것은 뺀다 */
function isAlive(procRoot, pid) {
  try {
    const stat = readFileSync(path.join(procRoot, pid, 'stat'), 'utf8')
    return !/^[ZX]/.test(stat.slice(stat.lastIndexOf(')') + 2))
  } catch {
    return false
  }
}

/**
 * 네트워크를 뗀 셸 안에서 도는 중계. 셸의 127.0.0.1:<포트> 로 온 접속을 소켓 파일(주입 프록시)로 잇고, 명령을 대신 띄운 뒤 그 종료
 * 코드로 끝난다. 셸에서 밖으로 나가는 길은 이 소켓 하나뿐이다. 감싼 셸과 같은 권한으로 돌아 여기서 지킬 비밀은 없다.
 *
 *   node shell-relay.js <포트> <소켓 파일> <프로그램> [인자...]
 *   node shell-relay.js --check      네트워크가 떨어졌는지 본 것을 한 줄에 하나씩 찍는다(tool-sandbox.js 의 부팅 점검)
 */
import net from 'node:net'
import os from 'node:os'
import { readlinkSync } from 'node:fs'
import { spawn } from 'node:child_process'

function check() {
  let ns = 'unknown'
  try { ns = readlinkSync('/proc/self/ns/net') } catch { /* 아래에서 unknown 으로 남는다 */ }
  console.log(`netns=${ns}`)
  console.log(`interfaces=${Object.keys(os.networkInterfaces()).sort().join(',') || 'none'}`)
  const server = net.createServer((socket) => socket.end('ok'))
  const done = (value) => { console.log(`loopback=${value}`); process.exit(0) }
  server.on('error', () => done('down'))
  server.listen(0, '127.0.0.1', () => {
    net.connect(server.address().port, '127.0.0.1').on('data', () => done('up')).on('error', () => done('down'))
  })
}

function relay([port, socketPath, file, ...args]) {
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ path: socketPath, allowHalfOpen: true })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  const run = () => {
    // Node 의 fetch 는 이 값이 있어야 HTTP_PROXY 를 읽는다(22.21, 24.5 부터). 중계가 받으면 명령마다 Node 경고가 찍혀 여기서 준다
    const child = spawn(file, args, { stdio: 'inherit', env: { ...process.env, NODE_USE_ENV_PROXY: '1' } })
    child.on('error', (err) => { console.error(`${file}: ${err.message}`); process.exit(127) })
    child.on('exit', (code, signal) => process.exit(signal ? 128 + (os.constants.signals[signal] ?? 0) : code))
  }
  // 끝내라는 신호는 명령도 함께 받는다(같은 프로세스 그룹). 중계가 먼저 끝나면 명령이 정리할 틈 없이 죽으므로 기다린다
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, () => {})
  server.on('error', (err) => { console.error(`network relay: ${err.message}`); process.exit(126) })
  server.listen(Number(port), '127.0.0.1', run)
}

const argv = process.argv.slice(2)
if (argv[0] === '--check') check()
else relay(argv)

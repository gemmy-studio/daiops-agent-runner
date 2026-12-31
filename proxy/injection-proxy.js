/**
 * 크레덴셜 주입 프록시 — 서버 본체 (Phase 1).
 *
 * **자식 셸 프로세스의 아웃바운드**(Bash 도구가 띄우는 curl·python·git 등)를 HTTP_PROXY/HTTPS_PROXY로
 * 이 프록시에 통과시킨다. 프록시는 요청 헤더/URL/바디에서 placeholder를 찾아, **그 placeholder의
 * allowed_hosts에 목적지가 포함될 때만** 진짜 값으로 치환한 뒤 업스트림으로 전달한다. 허용되지 않으면
 * placeholder를 그대로 보내 업스트림이 인증 실패 → 진짜 값은 임의 목적지로 새지 않는다.
 *
 * ⚠️ **"모든 아웃바운드"가 아니다.** 종전 이 주석은 MCP까지 여기를 지난다고 적었는데 **사실이 아니고**,
 * 그 오기가 ADR 51 §6-e의 처방을 틀어지게 했다(2026-08-16 정정). 프록시 env는 `buildToolEnv`가
 * **자식 env 객체에만** 넣고 러너 본체 `process.env`에는 넣지 않는다(`tools/_common.js`). 그리고
 * Node의 전역 `fetch`는 애초에 HTTP_PROXY를 읽지 않는다. 따라서 러너 프로세스 자신이 보내는 요청
 * — **LLM API 호출과 외부 MCP 호출** — 은 여기를 지나지 않는다.
 *
 * 그래서 MCP의 목적지 관측과 DNS TOCTOU 판정은 `mcp-client.js`가 직접 한다(0.28.0). 배선을 여기로
 * 끌어오지 않은 이유(Node 22 · 의존성 0 · 이 프록시에 사설 IP 검사가 없음)는 ADR 51 §6-e 참조.
 *
 * - plain http:// : absolute-form 요청을 그대로 파싱해 치환·전달.
 * - https:// : CONNECT를 MITM한다(cert-manager가 호스트별 인증서 발급, 샌드박스는 CA를 신뢰).
 * - WebSocket(ws:// · wss://) : 'upgrade' 이벤트로 받아 같은 규칙으로 치환 · 차단한 뒤, 101 이면 양쪽 소켓을 잇는다(0.37.0).
 *
 * 응답 본문은 치환하지 않는다(진짜 값을 응답에 넣지 않으므로). 의존성 0(node 내장만).
 */

import http from 'node:http'
import https from 'node:https'
import {
  substituteInUrl,
  substituteInBody,
  substituteHeaders,
  detectBlockedSecrets,
  PLACEHOLDER_PREFIX,
  SECRET_HOST_NOT_ALLOWED,
} from './injection-core.js'
import { buildEgressPolicy, egressBlockPayload, isolatedBlockPayload } from './egress-policy.js'

/** hop-by-hop 헤더 — 프록시가 업스트림/클라이언트로 전달하지 않는다(RFC 7230 §6.1 + proxy-*). */
const HOP_BY_HOP = Object.freeze([
  'connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate',
  'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade',
])

/** host:port에서 host만(소문자). */
function hostOnly(hostHeader) {
  if (!hostHeader) return ''
  let h = String(hostHeader)
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']')).toLowerCase()
  const c = h.indexOf(':')
  return (c >= 0 ? h.slice(0, c) : h).toLowerCase()
}

/** 응답 상태 줄 + 헤더(rawHeaders 꼴 [name, value, …])를 날 소켓에 쓸 문자열로. */
function rawHead(statusCode, statusMessage, rawHeaders) {
  let out = `HTTP/1.1 ${statusCode} ${statusMessage || http.STATUS_CODES[statusCode] || ''}\r\n`
  for (let i = 0; i < rawHeaders.length; i += 2) out += `${rawHeaders[i]}: ${rawHeaders[i + 1]}\r\n`
  return out + '\r\n'
}

/** 업그레이드 소켓에 JSON 오류 응답을 쓰고 닫는다(일반 요청의 `_sendJsonError` 와 같은 본문). */
function writeRawJson(socket, status, body) {
  if (!socket.writable) return socket.destroy()
  socket.end(rawHead(status, '', [
    'content-type', 'application/json; charset=utf-8',
    'content-length', String(Buffer.byteLength(body)),
    'connection', 'close',
  ]) + body)
}

const DEFAULT_PORT = { https: 443, http: 80 }
/** TLS 로 시작하는 접속의 첫 바이트 */
const TLS_HANDSHAKE = 0x16
/** CONNECT 뒤 아무것도 보내지 않는 접속을 끊는 시간. https 서버의 기본값과 같다 */
const FIRST_BYTE_TIMEOUT_MS = 120_000

export class InjectionProxy {
  /**
   * @param {{
   *   injectionMap: Map<string, {key:string, realValue:string, allowedHosts:string[]}>,
   *   certManager: import('./cert-manager.js').CertManager,
   *   upstreamCa?: string | string[],   // 업스트림 검증용 추가 CA (테스트/사설 CA)
   *   logger?: { info: Function, warn: Function, error: Function },
   *   observer?: {
   *     record: (host: string, opts?: { blocked?: boolean }) => void,
   *     recordSecretUse?: (key: string, host: string) => void,
   *   },
   * }} opts
   */
  constructor({ injectionMap, certManager, upstreamCa, logger, observer, egressPolicy }) {
    this.injectionMap = injectionMap ?? new Map()
    /** 바깥 통신 허용 목록(ADR 42 2단계, `egress-policy.js`). 없으면 관측만 한다 */
    this.egressPolicy = egressPolicy ?? buildEgressPolicy(null)
    this.certManager = certManager
    this.upstreamCa = upstreamCa
    this.log = logger ?? { info() {}, warn() {}, error() {} }
    /**
     * egress 관측기(A-3 1단계) — 목적지 호스트만 집계해 cloud에 주기 보고한다. 차단하지 않는다.
     * 도메인 allowlist(2단계)의 프리셋을 추측이 아니라 실측에서 도출하기 위한 데이터 수집.
     * 미주입이면 관측 없이 동작(하위호환).
     */
    this.observer = observer ?? null
    /** 떠 있는 서버(평문 문과 그 뒤의 TLS 종단) */
    this.servers = []
  }

  /** 허용 목록 밖을 막는 중인가 */
  isEnforcing() {
    return this.egressPolicy.mode === 'enforce'
  }

  /** 허용 목록 교체(재기동 없이 다음 요청부터 반영). cloud materialize 응답의 `egress` 를 넘긴다 */
  updateEgressPolicy(input) {
    this.egressPolicy = buildEgressPolicy(input)
  }

  /** 시크릿 변경 시 맵 교체(재기동 없이 다음 요청부터 반영). */
  updateMap(injectionMap) {
    this.injectionMap = injectionMap ?? new Map()
  }

  /** @param {number} port @param {string} [host] */
  async start(port, host = '127.0.0.1') {
    const server = await this._listen(false, port, host)
    return server.address()
  }

  /** 네트워크를 뗀 셸(`net-isolation.js`)이 쓰는 문. 허용 목록을 받기 전에는 모두 막는다 */
  async startIsolated(socketPath) {
    await this._listen(true, socketPath)
  }

  async _listen(isolated, ...where) {
    await this.certManager.init()

    // CONNECT 로 온 소켓을 받는 두 서버. TLS 면 mitm 이 풀어서, 평문 http 면 plain 이 그대로 처리한다
    const mitm = https.createServer(
      {
        SNICallback: (servername, cb) => {
          this.certManager.getSecureContext(servername)
            .then((ctx) => cb(null, ctx))
            .catch((err) => cb(err))
        },
      },
      (creq, cres) => this._handleDecrypted(creq, cres, 'https', isolated),
    )
    const plain = http.createServer((creq, cres) => this._handleDecrypted(creq, cres, 'http', isolated))
    for (const [scheme, tunnel] of [['https', mitm], ['http', plain]]) {
      tunnel.on('clientError', (_e, sock) => sock.destroy())
      tunnel.on('upgrade', (creq, socket, head) => this._handleDecryptedUpgrade(creq, socket, head, scheme, isolated))
    }

    const server = http.createServer((req, res) => this._handleAbsolute(req, res, isolated))
    server.on('connect', (_req, socket, head) => this._handleConnect(socket, head, mitm, plain))
    server.on('upgrade', (req, socket, head) => this._handleAbsoluteUpgrade(req, socket, head, isolated))
    server.on('clientError', (_e, sock) => sock.destroy())

    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(...where, resolve)
    })
    this.servers.push(server, mitm)
    return server
  }

  async stop() {
    for (const server of this.servers.splice(0)) await new Promise((r) => server.close(r))
  }

  /**
   * 기계 코드 + 구조화 필드 + 사람 문장 — 403 차단 응답과 같은 형식을 400/502 실패에도 적용한다
   * (64-error-messages.md B4). 예외 원문(`err.message`)은 담지 않는다.
   */
  _sendJsonError(res, status, payload) {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
    })
    res.end(body)
  }

  /** plain http:// (absolute-form) 요청 처리. */
  _handleAbsolute(req, res, isolated) {
    let target
    try {
      target = new URL(req.url)
    } catch {
      this._sendJsonError(res, 400, {
        error: 'bad_request_target',
        message: '요청 대상 URL을 해석하지 못했습니다. 프록시로 보낸 요청의 URL 형식을 확인해 주세요',
      })
      return
    }
    if (target.protocol !== 'http:') {
      this._sendJsonError(res, 400, {
        error: 'unsupported_scheme',
        scheme: target.protocol,
        host: target.hostname,
        message: `이 프록시는 http 스킴만 처리합니다(받은 스킴: ${target.protocol}). https는 CONNECT로 보내 주세요`,
      })
      return
    }
    this._collectBody(req, (bodyBuf) => {
      this._forward({
        scheme: 'http',
        host: target.hostname,
        port: target.port || 80,
        path: target.pathname + target.search,
        method: req.method,
        headers: req.headers,
        bodyBuf,
        res,
        isolated,
      })
    })
  }

  /**
   * CONNECT 에 200 을 답하고 첫 바이트를 보고 넘긴다. Node 22 의 fetch 는 http:// 도 CONNECT 로 보낸다.
   * 어느 쪽이든 목적지는 터널 주소가 아니라 요청의 Host 이고, 차단 검사도 그것으로 한다.
   */
  _handleConnect(socket, head, mitm, plain) {
    const drop = () => socket.destroy()
    socket.on('error', drop)
    socket.on('end', drop)
    socket.setTimeout(FIRST_BYTE_TIMEOUT_MS, drop)
    const pass = () => {
      const first = socket.read(1)
      if (first === null) return
      socket.off('readable', pass)
      socket.off('end', drop)
      socket.setTimeout(0, drop)
      socket.unshift(first)
      const server = first[0] === TLS_HANDSHAKE ? mitm : plain
      server.emit('connection', socket)
    }
    if (head.length > 0) socket.unshift(head)
    socket.on('readable', pass)
    socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
  }

  /** CONNECT 터널로 온 요청 처리(MITM으로 복호화한 https, 또는 평문 http). */
  _handleDecrypted(creq, cres, scheme, isolated) {
    const hostHeader = creq.headers.host || ''
    const host = hostOnly(hostHeader)
    const port = (hostHeader.match(/:(\d+)$/)?.[1]) || DEFAULT_PORT[scheme]
    this._collectBody(creq, (bodyBuf) => {
      this._forward({
        scheme,
        host,
        port,
        path: creq.url,
        method: creq.method,
        headers: creq.headers,
        bodyBuf,
        res: cres,
        isolated,
      })
    })
  }

  /**
   * WebSocket 업그레이드(wss:// = CONNECT 뒤 복호화된 요청). 종전에는 'upgrade' 리스너가 없고 `_forward` 가
   * `upgrade` · `connection` 을 hop-by-hop 으로 지워 일반 GET 으로 보냈다. 그래서 허용 호스트가 맞아도
   * 업스트림이 그 경로를 일반 요청으로 받아 404 를 냈다(11/04 Lyria RealTime 실측). 치환 · 차단 규칙은 일반 요청과 같다.
   */
  _handleDecryptedUpgrade(creq, socket, head, scheme, isolated) {
    const hostHeader = creq.headers.host || ''
    this._forwardUpgrade({
      scheme,
      host: hostOnly(hostHeader),
      port: (hostHeader.match(/:(\d+)$/)?.[1]) || DEFAULT_PORT[scheme],
      path: creq.url,
      method: creq.method,
      headers: creq.headers,
      socket,
      head,
      isolated,
    })
  }

  /** WebSocket 업그레이드(ws:// absolute-form). */
  _handleAbsoluteUpgrade(req, socket, head, isolated) {
    let target
    try {
      target = new URL(req.url)
    } catch {
      writeRawJson(socket, 400, JSON.stringify({
        error: 'bad_request_target',
        message: '요청 대상 URL을 해석하지 못했습니다. 프록시로 보낸 요청의 URL 형식을 확인해 주세요',
      }))
      return
    }
    this._forwardUpgrade({
      scheme: 'http',
      host: target.hostname,
      port: target.port || 80,
      path: target.pathname + target.search,
      method: req.method,
      headers: req.headers,
      socket,
      head,
      isolated,
    })
  }

  /**
   * 치환 후 업스트림에 업그레이드를 요청하고, 101 이면 두 소켓을 양방향으로 잇는다.
   * 업스트림이 업그레이드를 거절하면(404 · 401 등) 그 응답을 그대로 돌려주고 닫는다.
   * 101 뒤의 프레임은 치환하지 않는다(응답 본문과 같은 이유: 진짜 값은 요청 줄 · 헤더로만 나간다).
   */
  _forwardUpgrade({ scheme, host, port, path, method, headers, socket, head, isolated }) {
    socket.on('error', () => socket.destroy())
    const prepared = this._prepareOutbound({ host, path, headers, bodyBuf: null, isolated })
    const { dest } = prepared
    if (prepared.blocked) {
      writeRawJson(socket, 403, prepared.blocked)
      return
    }
    const { subHeaders, subPath } = prepared
    // hop-by-hop 이지만 업그레이드에는 필요한 두 헤더를 되살린다. sec-websocket-* 은 처음부터 지우지 않는다.
    subHeaders.connection = 'Upgrade'
    subHeaders.upgrade = headers.upgrade

    const mod = scheme === 'https' ? https : http
    const opts = { host: dest, port: Number(port), path: subPath, method, headers: subHeaders }
    if (scheme === 'https' && this.upstreamCa) opts.ca = this.upstreamCa

    const upstream = mod.request(opts)
    upstream.on('upgrade', (ures, usocket, uhead) => {
      usocket.on('error', () => socket.destroy())
      socket.on('close', () => usocket.destroy())
      usocket.on('close', () => socket.destroy())
      socket.write(rawHead(ures.statusCode, ures.statusMessage, ures.rawHeaders))
      if (uhead?.length) socket.write(uhead)
      if (head?.length) usocket.write(head)
      usocket.pipe(socket)
      socket.pipe(usocket)
    })
    upstream.on('response', (ures) => {
      // 업그레이드 거절 — 상태 · 헤더 · 본문을 돌려주고 닫는다. 길이는 연결 종료로 알린다.
      const raw = []
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        const name = ures.rawHeaders[i].toLowerCase()
        if (HOP_BY_HOP.includes(name) || name === 'content-length') continue
        raw.push(ures.rawHeaders[i], ures.rawHeaders[i + 1])
      }
      raw.push('Connection', 'close')
      socket.write(rawHead(ures.statusCode || 502, ures.statusMessage, raw))
      ures.pipe(socket)
    })
    upstream.on('error', (err) => {
      this.log.warn('[injection-proxy] upstream 오류(upgrade)', { host: dest, error: err.message })
      writeRawJson(socket, 502, JSON.stringify({
        error: 'upstream_unreachable',
        host: dest,
        cause: err.code || 'unknown',
        message: `${dest}에 연결하지 못했습니다. 호스트 이름과 네트워크 상태를 확인한 뒤 다시 시도해 주세요. 반복되면 이 호스트가 도달 가능한지부터 확인해 주세요`,
      }))
    })
    upstream.end()
  }

  _collectBody(req, done) {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => done(Buffer.concat(chunks)))
    req.on('error', () => done(Buffer.concat(chunks)))
  }

  /**
   * 차단 검사 + 헤더 · URL · 바디 치환. 일반 요청(`_forward`)과 WebSocket 업그레이드(`_forwardUpgrade`)가
   * 같은 규칙을 쓰도록 한 곳에 둔다. 차단이면 `{ blocked: payload }` 를 돌려주고 업스트림에 아무것도 보내지 않는다.
   */
  _prepareOutbound({ host, path, headers, bodyBuf, isolated }) {
    const dest = hostOnly(host)

    // 헤더 치환 (원본 복사 — hop-by-hop 헤더 제거)
    const cleaned = { ...headers }
    for (const h of HOP_BY_HOP) delete cleaned[h]

    // 차단 검사 — placeholder가 있으나 목적지가 미허용이면 업스트림에 흘리지 않고 명확한 403 반환.
    // (그대로 forward하면 진짜 시크릿을 쓰려던 요청이 401로 나타나 원인 파악이 어렵고 placeholder가 샌다.)
    const bodyHasPlaceholder = !!(bodyBuf && bodyBuf.length && bodyBuf.includes(PLACEHOLDER_PREFIX))
    const scanTexts = [
      ...Object.values(cleaned).map((v) => String(v ?? '')),
      path,
      bodyHasPlaceholder ? bodyBuf.toString('utf-8') : '',
    ]
    const blocked = detectBlockedSecrets(scanTexts, dest, this.injectionMap)

    // 허용 목록(ADR 42 2단계). 켠 AI 팀원만 막는다. 시크릿 차단이 먼저다(더 구체적인 사유)
    const egressBlocked = blocked.length > 0 ? null : (isolated ? isolatedBlockPayload : egressBlockPayload)(this.egressPolicy, dest)

    // A-3 1단계 — 목적지 호스트 관측. 경로·쿼리·헤더는 넘기지 않는다(토큰·PII 혼입 방지).
    this.observer?.record(dest, { blocked: blocked.length > 0 || egressBlocked !== null })

    if (egressBlocked) {
      this.log.warn('[injection-proxy] 바깥 통신 차단(허용 목록 밖)', { host: dest })
      return { dest, blocked: egressBlocked }
    }

    if (blocked.length > 0) {
      const keys = blocked.map((b) => b.key)
      this.log.warn('[injection-proxy] 시크릿 차단(호스트 미허용)', { host: dest, keys })
      return {
        dest,
        blocked: JSON.stringify({
          error: SECRET_HOST_NOT_ALLOWED,
          secret: keys[0],
          secrets: keys,
          host: dest,
          message: `이 시크릿(${keys.join(', ')})은 ${dest}에 대해 허용되지 않았습니다. 워크스페이스 오너가 설정 → 시크릿의 허용 호스트에 ${dest}을(를) 추가해 주세요`,
        }),
      }
    }

    // 치환된 키를 모아 관측기로 넘긴다. 종전에는 세 호출 모두 `substituted`를 버려서
    // "어떤 시크릿이 실제로 쓰였는지"가 어디에도 남지 않았다(설정 화면은 영구 "아직 사용 안 함").
    // 값이 아니라 **키 이름과 목적지**만 흐른다.
    const usedKeys = new Set()

    const { headers: subHeaders, substituted: headerKeys } = substituteHeaders(cleaned, dest, this.injectionMap)
    for (const k of headerKeys) usedKeys.add(k)

    // URL 치환 — 헤더와 **다른 함수**를 쓴다. 값이 URL에 들어갈 때는 percent-encoding이 필요하고,
    // 그것을 빠뜨리면 `+`가 공백으로 읽혀 키가 조용히 깨진다(2026-08-20 실사고).
    const subPathResult = substituteInUrl(path, dest, this.injectionMap)
    const subPath = subPathResult.text
    for (const k of subPathResult.substituted) usedKeys.add(k)

    // 바디 치환 (placeholder가 있을 때만 — 일반/바이너리 바디는 건드리지 않음).
    // content-type을 함께 넘긴다 — JSON이면 문자열 이스케이프, form이면 percent-encoding이라야
    // 값에 든 따옴표·`&`가 바디 구조를 깨뜨리지 않는다.
    let outBody = bodyBuf
    if (bodyBuf && bodyBuf.length && bodyBuf.includes(PLACEHOLDER_PREFIX)) {
      const r = substituteInBody(
        bodyBuf.toString('utf-8'),
        cleaned['content-type'] ?? '',
        dest,
        this.injectionMap,
      )
      if (!r.skipped) {
        outBody = Buffer.from(r.text, 'utf-8')
        for (const k of r.substituted) usedKeys.add(k)
      }
    }

    // `?.()` — 관측기를 주입하지 않는 테스트·로컬 dev에서도 프록시는 그대로 동작해야 한다.
    for (const key of usedKeys) this.observer?.recordSecretUse?.(key, dest)
    if (outBody && outBody.length) {
      subHeaders['content-length'] = String(outBody.length)
    } else {
      delete subHeaders['content-length']
    }
    subHeaders.host = host
    return { dest, subHeaders, subPath, outBody }
  }

  /** 치환 후 업스트림으로 전달하고 응답을 그대로 파이프. */
  _forward({ scheme, host, port, path, method, headers, bodyBuf, res, isolated }) {
    const prepared = this._prepareOutbound({ host, path, headers, bodyBuf, isolated })
    const { dest } = prepared
    if (prepared.blocked) {
      res.writeHead(403, {
        'content-type': 'application/json; charset=utf-8',
        'content-length': Buffer.byteLength(prepared.blocked),
      })
      res.end(prepared.blocked)
      return
    }
    const { subHeaders, subPath, outBody } = prepared

    const mod = scheme === 'https' ? https : http
    const opts = {
      host: dest,
      port: Number(port),
      path: subPath,
      method,
      headers: subHeaders,
    }
    if (scheme === 'https' && this.upstreamCa) opts.ca = this.upstreamCa

    const upstream = mod.request(opts, (ures) => {
      // hop-by-hop 응답 헤더 제거 — 특히 connection/keep-alive를 클라이언트로 전달하면
      // 소켓이 안 닫혀 idle 타임아웃까지 대기(요청당 지연). 프레이밍은 Node가 재적용.
      const resHeaders = { ...ures.headers }
      for (const h of HOP_BY_HOP) delete resHeaders[h]
      res.writeHead(ures.statusCode || 502, resHeaders)
      ures.pipe(res)
    })
    upstream.on('error', (err) => {
      this.log.warn('[injection-proxy] upstream 오류', { host: dest, error: err.message })
      // 예외 원문(err.message)은 응답에 담지 않는다(64-error-messages.md 조항 7) — err.code(예:
      // ENOTFOUND·ECONNREFUSED·ETIMEDOUT)는 Node가 고정으로 쓰는 기계 코드라 담아도 내부 구현
      // 노출이 아니다.
      if (!res.headersSent) {
        this._sendJsonError(res, 502, {
          error: 'upstream_unreachable',
          host: dest,
          cause: err.code || 'unknown',
          message: `${dest}에 연결하지 못했습니다. 호스트 이름과 네트워크 상태를 확인한 뒤 다시 시도해 주세요. 반복되면 이 호스트가 도달 가능한지부터 확인해 주세요`,
        })
        return
      }
      // 응답이 이미 시작된 뒤 끊기면 본문 구조를 보장할 수 없으므로 JSON을 덧붙이지 않고 소켓만 닫는다.
      res.end()
    })
    if (outBody && outBody.length) upstream.write(outBody)
    upstream.end()
  }
}

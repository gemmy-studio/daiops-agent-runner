/**
 * 크레덴셜 주입 프록시 — 러너 부팅 배선 (Phase 1).
 *
 * 부팅/시크릿 변경 시: cloud materialize에서 진짜 값+allowed_hosts를 받아 →
 * placeholder 맵을 만들고 → 프록시를 띄우고 → `.integrations.env`에는 **placeholder만** 쓴다.
 * 진짜 값은 프록시 프로세스 메모리(injectionMap)에만 존재하고 샌드박스 파일/셸 env엔 없다.
 *
 * server.js가 부팅/refresh 시 호출한다(상시 활성). 순수 로직은 단위 테스트,
 * 실제 부팅 통합은 라이브 샌드박스 검증.
 */

import { writeFile, chmod } from 'node:fs/promises'
import { buildInjectionMap } from './injection-core.js'
import { InjectionProxy } from './injection-proxy.js'
import { CertManager } from './cert-manager.js'

const MATERIALIZE_PATH = '/api/internal/secrets/materialize'
/** 답이 없는 앱을 끝없이 기다리면 그 뒤의 갱신이 모두 밀린다 */
const MATERIALIZE_TIMEOUT_MS = 60_000

/** POSIX single-quote 이스케이프 (harness-bundler shellSingleQuote 동형). */
export function shellSingleQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`
}

/**
 * placeholder 맵으로 `.integrations.env` 내용을 렌더 (export KEY='placeholder').
 * 진짜 값이 아니라 placeholder이므로 파일이 읽혀도 안전.
 * @param {Map<string,string>} placeholderByKey
 * @returns {string}
 */
export function renderIntegrationsEnv(placeholderByKey) {
  const lines = ['# DAIOps env (auto-generated — placeholders only, real values via injection proxy)']
  for (const [key, placeholder] of placeholderByKey) {
    lines.push(`export ${key}=${shellSingleQuote(placeholder)}`)
  }
  return lines.join('\n') + '\n'
}

/**
 * cloud materialize에서 복호화된 시크릿을 가져온다.
 * @param {{ proxyOrigin: string, workspaceId: string, token: string, fetchFn?: typeof fetch }} opts
 * @returns {Promise<Array<{key:string, value:string, allowedHosts:string[]}>>}
 */
export async function fetchMaterializedSecrets(opts) {
  return (await fetchMaterialized(opts)).secrets
}

/**
 * materialize 응답 전체: 시크릿과 바깥 통신 허용 목록(`egress`, ADR 42 2단계).
 * 옛 cloud 는 `egress` 를 주지 않는다. 그때는 `null` 이고 프록시는 관측만 한다.
 * `grant` 는 비밀 값을 받을 때만 쓰는 키다. 옛 cloud 는 주지 않고 보지도 않는다.
 * @param {{ proxyOrigin: string, workspaceId: string, token: string, grant?: string, fetchFn?: typeof fetch }} opts
 * @returns {Promise<{ secrets: Array<{key:string, value:string, allowedHosts:string[]}>, egress: { mode?: string, allowHosts?: string[] } | null }>}
 */
export async function fetchMaterialized({ proxyOrigin, workspaceId, token, grant, fetchFn }) {
  const doFetch = fetchFn ?? globalThis.fetch
  const url = proxyOrigin.replace(/\/+$/, '') + MATERIALIZE_PATH
  const res = await doFetch(url, {
    method: 'GET',
    signal: AbortSignal.timeout(MATERIALIZE_TIMEOUT_MS),
    headers: {
      authorization: `Bearer ${token}`,
      'x-workspace-id': workspaceId,
      ...(grant ? { 'x-daiops-secrets-grant': grant } : {}),
    },
  })
  if (!res.ok) {
    throw new Error(`materialize failed: HTTP ${res.status}`)
  }
  const json = await res.json()
  const secrets = json?.data?.secrets
  const egress = json?.data?.egress
  return {
    secrets: Array.isArray(secrets) ? secrets : [],
    egress: egress && typeof egress === 'object' ? egress : null,
  }
}

/**
 * 시크릿으로 주입 프록시를 기동한다.
 * @param {{
 *   secrets: Array<{key:string, value:string, allowedHosts:string[]}>,
 *   proxyPort?: number, host?: string,
 *   certManager?: import('./cert-manager.js').CertManager,
 *   logger?: object,
 *   observer?: {
 *     record: (host: string, opts?: { blocked?: boolean }) => void,
 *     recordSecretUse?: (key: string, host: string) => void,
 *   },
 *   isolatedSocket?: string,   // 네트워크를 뗀 셸이 쓸 소켓 파일(net-isolation.js)
 * }} opts
 * @returns {Promise<{ proxy: InjectionProxy, injectionMap: Map, placeholderByKey: Map, proxyUrl: string, caCertPath: string }>}
 */
export async function startInjectionBroker({ secrets, proxyPort = 0, host = '127.0.0.1', certManager, logger, observer, egress, isolatedSocket }) {
  const cm = certManager ?? new CertManager()
  await cm.init()

  // materialize 결과 → placeholder 맵 (value → realValue로 정규화)
  const normalized = (secrets ?? []).map((s) => ({
    key: s.key,
    realValue: s.value,
    allowedHosts: Array.isArray(s.allowedHosts) ? s.allowedHosts : [],
  }))
  const { placeholderByKey, injectionMap } = buildInjectionMap(normalized)

  // observer는 egress 관측기(A-3 1단계). 미전달이면 관측 없이 동작(테스트·로컬 dev).
  const proxy = new InjectionProxy({ injectionMap, certManager: cm, logger, observer })
  proxy.updateEgressPolicy(egress ?? null)
  const addr = await proxy.start(proxyPort, host)
  // 소켓을 열지 못해도 프록시는 그대로 쓴다. 부른 쪽이 `isolatedError` 를 보고 셸을 떼지 않는다
  const isolatedError = isolatedSocket ? await proxy.startIsolated(isolatedSocket).then(() => null, (err) => err) : null
  const proxyUrl = `http://${host}:${addr.port}`

  return { proxy, injectionMap, placeholderByKey, proxyUrl, proxyPort: addr.port, isolatedError, caCertPath: cm.caCertPath }
}

/**
 * placeholder .integrations.env 파일을 쓴다(0600).
 * @param {string} filePath
 * @param {Map<string,string>} placeholderByKey
 */
export async function writePlaceholderEnvFile(filePath, placeholderByKey) {
  await writeFile(filePath, renderIntegrationsEnv(placeholderByKey), 'utf-8')
  await chmod(filePath, 0o600)
}

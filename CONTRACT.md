# agent-runner ↔ daiops 메인 앱 contract

> agent-runner는 daiops 메인 앱 소스를 import하지 않는 **별도 npm 패키지(의존성 0)**다.
> 그래서 두 코드베이스 사이에 *수동으로 동기해야 하는* 상수와 API 형식이 존재한다.
> 이 파일이 그 contract의 단일 소스다. agent-runner를 별도 repo로 분리한 뒤에도 동일하게 유지된다.

## 1. 수동 동기 상수 (drift 시 정의 안 됨 → 런타임 오류로 검출되지 않음)

### 1-1. 샌드박스 작업 디렉토리

| agent-runner | daiops 메인 앱 | 값 |
|---|---|---|
| `handler.js` `DEFAULT_CWD` | `src/lib/constants.ts` `SANDBOX_PATHS.BASE` | `/workspace` |

agent-runner의 `cwd: params.context_dir ?? DEFAULT_CWD`로 들어가며, sandbox 안 모든 도구가 이 경로 기준으로 동작한다. 메인 앱이 `SANDBOX_PATHS.BASE`를 바꾸면 agent-runner도 같이 갱신해야 한다.

### 1-2. LLM fallback 모델

| agent-runner | daiops 메인 앱 | 값 |
|---|---|---|
| `handler.js` `DEFAULT_FALLBACK_MODEL` | `src/lib/llm/models.ts` `MODEL_REGISTRY.sonnet.id` | `claude-sonnet-4-6` |

cloud가 `params.model`을 안 보낸 경우의 fallback. 모델 세대 교체 시 두 곳을 같이 바꿔야 한다.

## 2. HTTP API contract

agent-runner가 노출하는 endpoint. 메인 앱은 이 형식에만 의존한다.
(`/health`, `/v1/chat`, `/v1/approval/{id}`, `/v1/secret/{id}`, `/v1/remember/{id}`, `/v1/memory/{id}`, `/v1/cancel/{sessionId}`.
secret/remember/memory는 approval과 동일한 in-flight resolve 패턴이라 상세 생략.)

**기억 도구 3종 (ADR 31)** — 저장·판정은 전부 cloud가 하고 러너는 SSE로 요청하고 결과를 기다린다.

| 도구 | SSE 이벤트 | resolve | action 어휘 |
|---|---|---|---|
`remember` (추가) | `remember_request` | `POST /v1/remember/{id}` | `saved`·`duplicate`·`failed` |
`forget` (삭제) | `memory_request` (`op:'forget'`) | `POST /v1/memory/{id}` | `removed`·`queued`·`protected`·`not_found`·`stale`·`failed` |
`revise` (수정) | `memory_request` (`op:'revise'`) | `POST /v1/memory/{id}` | `revised`·`queued`·`protected`·`duplicate`·`not_found`·`stale`·`failed`·`blocked` |

`forget`·`revise`는 **`/v1/chat`이 `memory_ops: ['forget','revise']`를 선언할 때만** LLM에 노출된다. 미선언이면 `remember`만 노출 — 구버전 cloud에서 도구를 노출하면 요청이 결재 타임아웃까지 매달리기 때문. action 어휘의 단일 소스는 cloud `harness/remember-instruction.ts`의 `MemoryEditAction`이다.

**짚기와 재료(0.30.0)**: `memory_request` 는 `content`(규칙 본문) 대신 `number`(1부터) + `list_version` 으로 대상을 짚을 수 있다.
`POST /v1/memory/{id}` 본문에 선택 칸 `detail` 이 붙는다: `rules`(지금 규칙 목록, 최대 100) · `listVersion` · `closest`(가장 비슷한 번호) ·
`stale` · `queued` · `removed` · `before` · `after`. 러너는 `not_found` · `stale` 응답에 목록을 붙여 직원이 번호로 다시 짚게 한다.
`queued` 는 기본 규칙이 「승인 뒤 수정」이라 매니저 승인함에 올렸다는 뜻이고, `stale` 은 그 사이 목록이 바뀌었다는 뜻이다.
하위호환: 옛 러너(0.29 이하)는 `detail` 을 무시하고 `queued` · `stale` 을 400 으로 거절한다. cloud 는 그때 `failed` · `not_found` 로 한 번 더 보낸다.

### 2-0. 서로 확인하기 (0.48.0)

클라우드는 8430 포트에 토큰을 보내지 않는다. 샌드박스 안의 다른 프로그램이 그 포트를 잡고 있을 수 있어서다.

1. 클라우드가 `GET /health` 에 `x-daiops-runner-nonce: <32자 16진수>` 를 싣는다. 러너는 답에 `channel: { proof, challenge }` 를 더한다.
   - `proof` = HMAC-SHA256(토큰, `daiops-runner-proof-v1` + 줄바꿈 + nonce + 줄바꿈 + challenge), 16진수
   - `challenge` 는 요청 하나에 쓸 값이다. 1분 안에 한 번만 쓸 수 있고(본문은 2분 안에 다 와야 한다), 러너가 다시 뜨면 못 쓴다
2. 클라우드는 `proof` 가 맞을 때만 요청을 보낸다. `authorization` 대신 `x-daiops-runner-auth: v1.<challenge>.<보내는 본문의 SHA-256>.<mac>` 을 싣는다.
   - `mac` = HMAC-SHA256(토큰, `daiops-runner-request-v1`, challenge, 메서드, 경로, 본문 SHA-256, retry-of 를 줄바꿈으로 이은 것), 16진수
   - 401 을 받으면 새 challenge 로 한 번 더 보낸다. 이때 `x-daiops-runner-retry-of: <앞의 challenge>` 를 싣는다. 처음 보낼 때는 mac 의 이 자리가 빈 글자다.
     앞의 요청을 이미 실행한 러너는 다시 실행하지 않고 425 를 준다. 실행하지 않았으면 앞의 요청은 늦게 와도 받지 않는다.
     그 사이 다시 뜬 러너는 채팅의 `session_id` 로 시작한 대화가 있으면 425 를 준다. 클라우드는 425 를 받으면 그 대화를 이어받는다
   - 경로는 러너가 받는 경로다(`/v1/chat`). 앞단 프록시가 붙인 앞부분은 넣지 않는다
3. 본문과 답은 AES-256-GCM 암호문이다. 열쇠는 HMAC-SHA256(토큰, `daiops-runner-<request 또는 response>-key-v1` + 줄바꿈 + challenge) 32바이트다.
   - 요청 본문: IV 12바이트 + 암호문 + 태그 16바이트. 빈 본문은 그대로 둔다. 풀리지 않으면 401
   - 답: 핸들러가 한 번 쓸 때마다 한 줄, base64(암호문 + 태그) + 줄바꿈. IV 는 앞 8바이트가 0 이고 뒤 4바이트가 줄 번호(0부터, big endian)다.
     AAD 는 상태 코드를 적은 글자(`200`)다. `x-daiops-runner-sealed: 1` 을 싣는다
   - 답의 끝: `.` + base64(태그) + 줄바꿈. 내용은 비우고 AAD 는 `200|end` 처럼 적는다. 내용이 없는 답에도 보낸다. 클라우드는 이 줄 없이 닫힌
     답을 도중에 끊긴 것으로 본다
   - 401(인증 실패)은 감싸지 않는다. 클라우드는 감싸지 않은 답에서 401 과 5xx 만 상태 코드로 읽고, 나머지는 러너의 답으로 보지 않는다
   - 아래 절의 요청과 응답 형식은 모두 풀고 난 뒤의 것이다
   - 경로, 시각, 길이는 감추지 않는다. `/health` 답의 나머지 칸(`version` 등)은 증명에 들어 있지 않으니 보안 판단에 쓰지 않는다
   - 러너는 다른 주소로 넘기는 답(3xx)을 보내지 않는다. 클라우드도 따라가지 않는다

| 만나는 짝 | 동작 |
|---|---|
| 새 클라우드, 새 러너 | 위와 같다 |
| 옛 클라우드, 새 러너 | `Authorization: Bearer` 를 지금처럼 받고, 답도 감싸지 않는다. 클라우드를 되돌려도 대화가 끊기지 않는다 |
| 새 클라우드, 옛 러너(0.47 이하) | `channel` 이 없다. 클라우드가 DB 의 러너 판을 보고 Bearer 로 보낸다 |

계산은 러너 `channel-auth.js`, `channel-seal.js`, 클라우드 `src/lib/security/runner-token-protection/` 의 `runner-channel.ts`, `runner-seal.ts` 에 있다. 공용 시험 자료
`test-fixtures/runner-channel-vectors.json` 을 두 저장소에 같게 둔다. **한쪽을 고치면 다른 쪽도 같은 판에서 고친다.**
아래 절의 "Bearer auth" 는 이 서명도 함께 뜻한다.

### 2-1. `GET /health` (인증 불필요)

응답:
```json
{
  "status": "ok",
  "version": "0.2.0",
  "schemaVersion": 2,
  "llmProxyOrigin": "https://app.example.com",
  "runtime": {
    "osCpus": 8,
    "envVcpu": 2,
    "cgroupVersion": "v2",
    "cpuMax": "200000 100000",
    "cpuMaxVcpu": 2,
    "cpuWeight": "100",
    "memoryMax": "6442450944",
    "memoryCurrent": "812345678",
    "cgroupWritable": false,
    "totalMemMb": 6144
  },
  "admission": {
    "admitted": 128,
    "waited": 3,
    "forced": 0,
    "unavailable": 0,
    "vcpu": 2,
    "memoryLimitBytes": 6442450944,
    "minFreeBytes": 644245094
  },
  "toolCgroup": {
    "enabled": false,
    "reason": "서브그룹 생성 실패: EACCES",
    "cpuWeight": null,
    "memoryHigh": null,
    "memoryMax": null,
    "attached": 0,
    "attachFailed": 0,
    "vcpu": 2,
    "group": "/sys/fs/cgroup/daiops-tools"
  },
  "toolSandbox": {
    "mode": "auto",
    "enabled": true,
    "mountProc": false,
    "blocking": false,
    "bwrap": "/opt/agent-runner/tools/bwrap/bwrap-x64",
    "selfCheck": { "runner": "blocked", "runnerState": "blocked", "protected": "blocked", "jobsMeta": "blocked", "usrBin": "blocked", "rootDir": "blocked", "tmp": "written", "umount": "blocked", "parentMove": "blocked", "runnerPid": "hidden", "runnerMem": "blocked", "runnerEnv": "blocked", "procSys": "ro" },
    "reason": null,
    "wrapped": 12,
    "network": { "available": true, "reason": null, "isolated": 3, "refused": false }
  },
  "timestamp": 1717000000000
}
```

- `version`: `package.json#version`. semver. agent-runner 자체 버전.
- `schemaVersion`: 본 contract(특히 §2) HTTP API의 버전. **integer, 본 contract가 깨지는 변경 시에만 증가**. agent-runner version과 별개.
- `llmProxyOrigin`: 기동 시 박힌 `LLM_PROXY_URL`의 origin. drift 감지용(§2-1 상단 참조). 미설정 시 `null`.
- `runtime`: **자원 실측 스냅샷**(부팅 1회, `runtime-probe.js`). 관측 전용이며 **필드가 늘어도 schemaVersion은 오르지 않는다** — 메인 앱은 미지의 필드를 무시해야 한다. 측정 실패 시 개별 필드는 `null`, 모듈 전체 실패 시 `runtime` 자체가 `null`.
  - `osCpus`: `os.cpus().length`. ⚠️ 컨테이너에서 **호스트 코어 수를 반환할 수 있다** — 메인 앱은 이 값을 워크스페이스 티어의 `cpu`와 비교해 불일치를 경고한다(레인 크기 파생의 정합성 검증).
  - `envVcpu`: 주입된 `AGENT_RUNNER_VCPU`(메인 앱이 티어에서 배선). 없으면 `null`.
  - `cgroupVersion`: `'v2'` / `'v1'` / `null`(미마운트).
  - `cpuMax` / `cpuMaxVcpu`: cgroup v2 `cpu.max` 원문과 그것에서 환산한 vCPU. quota가 `max`(무제한)면 `cpuMaxVcpu`는 `null`.
  - `cpuWeight` / `memoryMax` / `memoryCurrent`: cgroup v2 인터페이스 파일 원문(문자열 — 64비트 값이 `Number` 정밀도를 넘을 수 있어 파싱하지 않는다).
  - `cgroupWritable`: 서브그룹 `mkdir` + `cpu.weight` 쓰기를 **실제로 시도**해 판정(시험 후 즉시 정리). `access(W_OK)`로는 런타임 정책 차단을 알 수 없어 실측한다. 커널 집행형 자원 제한(cpu.max/memory.max) 도입 가능 여부의 판정 기준.
  - `totalMemMb`: `os.totalmem()`. `osCpus`와 같은 오보고 위험이 있어 `memoryMax`와 교차 확인용.
- `admission`: **도구 실행 admission 누적 카운터**(`tool-cpu-lane.js`). `runtime`과 달리 매 요청 최신값이다. 도구 실행 개수를 명령 이름으로 제한하던 방식을 폐지하고, spawn 직전 실제 메모리 여유로 pacing하는 구조로 바뀌었다(측정 실패 시 no-op = fail-open).
  - `admitted`: 통과한 총 횟수. `waited`: 여유 부족으로 대기한 횟수. `forced`: 대기 상한을 넘겨 여유 없이 통과시킨 횟수(**이 값이 오르면 커널 집행 계층 점검 신호**). `unavailable`: 측정 불가로 no-op 통과한 횟수.
  - `vcpu`: 실제 파생된 vCPU(`AGENT_RUNNER_VCPU` → cgroup `cpu.max` → `os.cpus()` 순).
  - `memoryLimitBytes` / `minFreeBytes`: 판정에 쓰인 상한과 확보 임계값. 상한을 못 읽으면 `null`.
- `toolCgroup`: **커널 집행 계층 상태**(`tool-cgroup.js`). 도구 자식 프로세스를 별도 cgroup v2 서브그룹에 넣어 `cpu.weight`·`memory.high`·`memory.max`를 커널이 집행하게 한다. 쓰기 위임이 없는 환경에서는 비활성되고 nice + admission이 방어를 담당한다(기능 저하 없음, 보장만 약해짐).
- `toolSandbox`: **도구 명령 감싸기 상태**(`tool-sandbox.js`, 2026-11-25 보안 2차-가 2-2, 2-3). Bash 자식 프로세스를 bubblewrap 으로 감싸 러너 프로그램(`/opt/agent-runner`), 러너 상태(`/workspace/.agent-runner`, 잡 폴더 제외), 보호 경로(`policy.protectedPaths`)를 읽기 전용으로 덮고 권한을 내린다. 부팅 때 감싼 셸로 스스로 점검해 통과해야 켜진다(`selfCheck`). 통과하지 못하거나 bubblewrap 이 없으면 감싸지 않고 `reason` 에 사유를 싣는다. `mountProc: false` 는 새 /proc 를 못 붙여 바깥 /proc 를 쓰는 모드(0.41.2, Daytona). `blocking: true` 는 bubblewrap 이 있는데 점검이 실패한 고장 상태로, 이때 Bash 는 실행하지 않고 거절한다(0.41.3, 대표 결정 11-26). `bwrap` 은 쓰는 실행 파일이다: 러너 묶음의 `tools/bwrap/` 이 먼저이고 점검에 실패하면 이미지의 것(0.44.0). bubblewrap 이 없는 옛 샌드박스와 `AGENT_RUNNER_TOOL_SANDBOX=off` 는 막지 않는다.
  - `network`(0.49.0): 명령의 네트워크 분리(2-5). `available` 은 부팅 점검을 통과했는지, `reason` 은 통과하지 못한 까닭, `isolated` 는 떼어서 띄운 명령 수, `refused` 는 떼지 못해 명령을 거절하는 중인지다. 앱은 `refused` 를 상태 경고로 보인다. 0.49.0 전에는 이 칸이 없다
  - `enabled`: 활성 여부. `reason`: **비활성 사유(비활성이면 항상 문자열)** — 조용한 실패를 막기 위해 반드시 실린다. 활성이면 `null`.
  - `cpuWeight`: 도구 그룹의 `cpu.weight`(기본 20 — 루트 기본 100 대비 약 1/5 몫). 이 값 쓰기가 실패하면 부분 적용 상태로 두지 않고 전체를 비활성한다.
  - `memoryHigh` / `memoryMax`: 상한의 60% / 80%. `high`는 **소프트**(초과 시 회수 압력으로 감속, 죽이지 않음), `max`는 **하드**(초과 시 이 그룹 내에서 OOM kill → 희생자가 도구 자식으로 한정되고 러너 본체는 보호된다). 컨테이너 상한을 모르면 둘 다 `null`이고 CPU 가중치만 적용된다.
  - `attached` / `attachFailed`: 편입 성공·실패 누적. 짧은 명령이 편입 전에 종료(ESRCH)하는 것은 정상이므로 `attachFailed`가 오르는 것 자체는 이상이 아니다.
- `timestamp`: `Date.now()`. 디버깅용.

### 2-2. `POST /v1/chat` (Bearer auth)

Request body 필드(`handleChat` 이 읽는 `rawParams.*` 전부. 줄 번호 대신 이름으로 적는다. daiops `scripts/check-runner-contract.mjs` 가 이 목록과 코드를 대조한다):
- `message`: string (필수, 사용자 발화)
- `model`: string (옵션, 미전달 시 `DEFAULT_FALLBACK_MODEL`)
- `system_prompt`: string (옵션)
- `history`: 지난 대화 배열 (옵션)
- `context_dir`: string (옵션, 도구 작업 디렉토리)
- `tools`: 노출할 도구 목록 (옵션)
- `mcp_servers`: 외부 MCP 서버 spec 배열 (옵션)
- `policy`: PreToolUse 평가 정책 (옵션, 미전달 시 러너 기본 정책)
- `memory_ops`: cloud 가 처리할 수 있는 메모리 연산 선언 `['forget','revise']` (옵션, 미지정이면 `remember` 만)
- `tool_exposure`: 도구 노출 방식 (옵션, `parseToolExposureParam`)
- `response_schema`: JSON Schema (옵션, 있으면 구조화 출력 강제)
- `timeout_seconds`: number (옵션, 기본 750)
- `response_deadline_seconds`: number (옵션, 명시할 때만 응답 벽시계 예산)
- `max_turns`: number (옵션, 주면 하드 상한)
- `approval_timeout_seconds`: number (옵션, 결재 대기)
- `has_approval_channel`: boolean (옵션, `false` 일 때만 결재 길 없음)
- `force_plan_mode`: boolean (옵션)
- `session_id`, `message_id`: string (옵션, 버퍼와 인제스트 식별)
- `thinking`: `{ effort: 'low'|'medium'|'high'|'xhigh'|'max' }` (옵션 — 미전달 시 `medium`).
  adaptive thinking 깊이. **cloud가 켜고 끄는 손잡이**라 러너는 문자열만 통과시키고 유효성 판정은
  `buildThinkingOptions`의 `ADAPTIVE_EFFORT_MAP` 한 곳에서만 한다(미지의 값 → `medium`). 목록을
  양쪽에 두면 cloud가 새 칸을 쓸 때마다 러너 재배포가 필요해진다. `xhigh`는 4.7+ 세대만 수용하고
  그 외에서는 `max`로 다운그레이드된다.
- `network_isolation`: `'required' | 'preferred'` (옵션, 0.49.0). 이 턴의 Bash 명령을 네트워크 없이 띄운다(2-5). 모르는 값은 보내지 않은 것으로 본다
- `resume_session_id`, `from_seq`: resume 모드

Response: SSE stream. event 종류는 `event-buffer.js` / cloud `sdk-event-mapper.ts` 참조.

#### 외부 MCP 도구 지문 (0.32.0, 외부 MCP 신뢰 경계)

`mcp_servers[]` 의 상시 등록 서버에는 `toolPins` 가 실린다(요청 봉투 서버 · 내장 서버에는 없다).

- `toolPins.fingerprints`(도구 이름 → sha256 hex)가 있으면 `tools/list` 결과와 대조한다. 도구가 늘거나 정의가 바뀐 서버는 그 턴에
  도구를 하나도 싣지 않는다. 빠지기만 하면 그대로 싣는다
- `toolPins` 가 `{}` 면 지문 없이 승인된 옛 서버다. 이번 목록의 지문을 보고해 클라우드가 고정한다
- 결과는 SSE `mcp_tools_check` 한 건으로 보낸다(대조가 맞은 서버는 싣지 않는다):
  ```json
  { "servers": [ { "server": "partner", "result": "changed" | "baseline",
                   "fingerprints": { "<tool>": "<sha256>" },
                   "added": ["..."], "changed": ["..."], "removed": ["..."] } ] }
  ```
  `added` · `changed` · `removed` 는 `changed` 일 때만. 클라우드가 승인 원장(`harness_change_log`)에 남기고 화면에는 내보내지 않는다
- **지문 계산은 양쪽이 같아야 한다.** 러너 `mcp-tool-text.js` · 클라우드 `src/lib/security/mcp-tool-text.ts`. 정화(숨은 문자 제거 ·
  설명 2048자 · 스키마 16KB · 이름 `[A-Za-z0-9_-]{1,64}`) 뒤 `{ name, description(없으면 ''), inputSchema, annotations(불리언 힌트 넷, 없으면 {}) }`
  를 키 정렬 JSON 으로 적어 sha256. 공용 시험 자료 `test-fixtures/mcp-tool-fingerprint-vectors.json` 은 클라우드
  `src/lib/security/__tests__/fixtures/` 의 같은 파일을 복사한 것이다. **한쪽을 고치면 다른 쪽도 같은 판에서 고치고 자료를 다시 복사한다**

#### 인재 결과물 전 확인 (0.45.0)

- `policy.talentGates`: 배열일 때만 본다. 원소는 `{ id, talent?, before, root?, requires, message? }`. 클라우드가 채용한 인재의
  `daiops.yaml` `gates` 를 모아 싣는다. 칸이 없으면 종전과 같다
- Bash 명령을 단순 명령으로 쪼개 `cd` 를 따라가고, 앞붙이(env, sudo, 변수 대입)를 뗀 「명령 이름 + 인자」가 `before`(정규식,
  200자 이하)에 맞으면 `requires`(4개까지, `{ file }` 은 비어 있지 않은 파일, `{ dir }` 은 비어 있지 않은 폴더)를 그 조각의
  작업 폴더 기준으로 본다. `root: 'arg-dir'` 이면 인자 중 처음으로 실제 폴더인 것이 기준이다. 게이트는 8개까지 읽는다
- 빠졌으면 `deny`, `reason: 'talent-gate'`. 전권(`security: 'full'`)이어도 본다. 결재로 올리지 않는다. 모델에게 가는 문장은
  `decision.guidance`(게이트 id, 인재, 빠진 경로, `message` 600자)다
- 못 푸는 경로(변수, 명령 치환)와 잘못된 정규식은 막지 않는다. 목적은 잊은 단계를 막는 것이고 우회 방지가 아니다

#### OS 꾸러미 설치, 제거 (0.42.0, 0.43.0)

- `policy.approvedSystemPackages`: string[] 이 **배열로 올 때만** `InstallSystemPackage` · `RemoveSystemPackage` 가 보인다. 그 직원이
  이 길로 깐 꾸러미 이름 목록이다. 러너는 첫 대화에서 빠진 것을 결재 없이 다시 깐다(재구성 뒤 되살리기)
- 설치, 제거 모두 **매번** `plan_request`(0.43.0, 대표 11-27). 결재 길이 없으면 거절. 제거는 이름이 모두 목록 안일 때만 결재로
  올리고 아니면 `remove-not-installed-by-request` 로 거절. 누가 결재할 수 있는지는 클라우드가 정한다
- 성공한 도구 결과의 끝 줄에 표지가 붙는다. 클라우드는 이 줄로 목록을 고친다:
  - `[system-packages] installed=a,b`: 이번에 **새로** 깐 이름만(이미 깔려 있던 이름은 빠진다)
  - `[system-packages] removed=a,b`: 목록에서 뺄 이름(깔려 있지 않았던 이름 포함)
  - 실패(`is_error`)에는 붙지 않는다
- 제거는 기본 이미지 꾸러미 목록 `/usr/share/daiops/base-packages.txt`(이미지 굽기 **맨 끝**에 `dpkg-query` 의 깔린 꾸러미 전부)에
  든 이름을 지우지 않는다. 파일이 없으면 아무것도 지우지 않는다
- `POST /v1/system-packages/preview` body `{ packages }`: 결재 카드용 미리 보기 `{ ok, installs: [{name, version}], downloadBytes }` 또는
  `{ ok: false, error }`. 바꾸지 않고 승인도 아니다

### 2-3. `POST /v1/approval/{id}` (Bearer auth)

Request:
```json
{ "decision": "allow_once" | "allow_always" | "deny",
  "allowlist_entry": "string?",
  "feedback": "string?",
  "resolved_by": "string?",
  "updated_input": "object?" }
```

Response: `{ ok: true, approval_id }` (200) | `{ error, approval_id }` (409 — 이미 resolved).

**결재 카드에서 고쳐 승인(0.34.0).** `plan_request` SSE 는 원래 인자를 `tool_input` 으로 함께 싣는다(직렬화 120KB 를 넘거나
객체가 아니면 싣지 않는다). 허용 결정에 `updated_input` 이 오면 러너는 그 안의 **문자열 칸만** 원래 인자에 얹어 실행한다.
어떤 칸을 고칠 수 있는지와 값 검사는 클라우드가 한다(`src/lib/integrations/approvals/editable-input.ts`). `deny` 에 실린 값은 쓰지 않는다.
옛 러너는 `tool_input` 을 싣지 않으므로 클라우드는 그때 고치기 칸을 보이지 않는다.

### 2-4. `POST /v1/cancel/{sessionId}` (Bearer auth)

진행 중 세션을 즉시 취소한다. body 없음. 처리 순서: pending approval을 deny로 강제 해소 →
`abortController.abort()` → 'aborted' SSE(EventBuffer 누적, resume replay 가능) → SDK 루프가
다음 스텝의 abort break로 종료 후 자연스럽게 'done' emit.

Response: `{ ok: true, session_id }` (200) | `{ error, session_id }` (404 — 세션이 이미 종료돼
activeSessions에 없음 = "취소할 것 없음", cloud는 성공으로 관대 처리) | `{ error }` (400 — sessionId 누락).
멱등: 이미 종료된 세션 재취소는 404.

### 2-5. 명령의 네트워크 분리 (0.49.0)

바깥 통신을 막는 AI 팀원의 Bash 명령을 네트워크 없이 띄운다. 나가는 길은 주입 프록시로 이어지는 소켓 파일 하나이고, 허용 목록은 전과 같이 프록시가 지킨다.

| `network_isolation` | 뗄 수 있음 | 뗄 수 없음 |
|---|---|---|
| `required` | 떼어서 띄운다 | 명령을 실행하지 않고 이유를 돌려준다. `/health.toolSandbox.network.refused` 가 `true` 가 된다 |
| `preferred` | 떼어서 띄운다 | 전과 같이 띄운다 |
| 없음, 모르는 값 | 프록시가 차단 중(`egress.mode: 'enforce'`)이면 떼어서 띄운다 | 전과 같이 띄운다 |

- 뗄 수 있는지는 부팅 때 떼어 낸 셸로 스스로 점검해 정한다. 명령 감싸기(`toolSandbox.enabled`)가 꺼져 있으면 뗄 수 없다
- 허용 목록을 아직 받지 못했으면 명령을 띄우기 전에 한 번 더 받는다(최대 5초). 그래도 받지 못하면 떼어서 띄우고 프록시가 모두 막는다
- 명령 안의 `HTTP_PROXY`, `HTTPS_PROXY` 는 전과 같은 주소다. 명령 안에서 중계(`proxy/shell-relay.js`)가 그 포트를 듣고 소켓 파일로 잇는다
- 명령마다 `127.0.0.1` 이 따로다. 한 명령이 띄운 서버는 그 명령 안에서만 닿는다. 백그라운드로 띄우면 결과에 그 안내가 붙는다
- 떼어 낸 명령의 요청은 허용 목록에 있어도 러너 쪽 `127.0.0.1`, `localhost` 로 보내지 않는다(403)
- 떼기 시작할 때(이 값을 보낸 턴이 시작되거나 차단하는 목록을 받을 때) 네트워크가 있는 채로 떠 있던 명령을 모두 끝낸다. 먼저 시작해
  아직 도는 턴의 명령도 끝나고, 그 턴이 다음에 띄우는 명령부터 떼어서 뜬다. 감싼 명령만 끝내고 러너와 앱이 띄운 프로그램은 그대로 둔다
- 백그라운드로 띄운 떼어 낸 명령은 본 명령이 끝나면 남은 프로세스의 나가는 길도 닫힌다
- 떼어 낸 명령은 중계 하나가 더 떠서 명령마다 메모리를 약 50MB 더 쓴다

## 3. 환경변수 contract

agent-runner 시작 시 메인 앱(deployer)이 주입해야 하는 env:

| 변수 | 필수 | 용도 |
|---|---|---|
| `AGENT_RUNNER_TOKEN` | yes | 클라우드와 서로 확인할 때 쓰는 토큰(2-0) |
| `AGENT_RUNNER_SECRETS_GRANT` | no | 비밀 값을 받을 때만 쓰는 키(3-2). 읽은 뒤 환경에서 지운다 |
| `AGENT_RUNNER_PORT` | yes | listen port (기본 8430) |
| `LLM_PROXY_URL` | yes | cloud LLM proxy |
| `WORKSPACE_ID` | yes | x-workspace-id 헤더 |
| `BASH_ENV` | no | Bash 도구 자동 source (사용자 secrets) |
| `AGENT_RUNNER_VCPU` | no | 티어의 vCPU 수. 도구 동시 실행 판단(`/health` `admission.envVcpu`) |
| `AGENT_RUNNER_LOG_DIR` | no | errors.log 위치 (기본 `/workspace/.agent-runner/logs`) |
| `AGENT_RUNNER_TOOL_SANDBOX` | no | `off` 면 도구 명령 감싸기를 끈다(기본 `auto`: 부팅 점검을 통과하면 켬) |
| `AGENT_RUNNER_HOST` | no | bind host (기본: IPv4 와 IPv6 모두) |
| `AGENT_RUNNER_MCP_MAX_RESULT_CHARS` | no | **개별 MCP 도구 결과 상한**(기본 100,000자 ≈ 25K토큰). 넘으면 원문을 오프로드 파일로 빼고 프리뷰 + 페이지네이션 안내만 남긴다. per-turn 예산(`AGENT_RUNNER_TURN_RESULT_BUDGET_CHARS`)은 *합계* 기준이라 단일 호출을 못 잡는다. |
| `AGENT_RUNNER_MCP_MAX_RESPONSE_BYTES` | no | **MCP 응답 본문 바이트 상한**(기본 16MB). 넘으면 스트림을 끊고 거절한다 — 자르면 JSON이 깨지므로 거절이 정직하다. 컨텍스트 보호가 아니라 **OOM 방어**다(러너는 워크스페이스 공유 프로세스). |
| `AGENT_RUNNER_OFFLOAD_RETENTION_MS` | no | 오프로드 파일 보관 기간(기본 7일). 지난 파일은 다음 오프로드 때(시간당 1회) 정리한다. |

### 3-1. cloud LLM proxy로 나가는 헤더

`LLM_PROXY_URL`이 설정된 경우 turn-manager(`resolveUpstream`)가 매 LLM 호출에 붙이는 헤더:

| 헤더 | 출처 | 용도 |
|---|---|---|
| `authorization: Bearer …` | `AGENT_RUNNER_TOKEN` (env) | per-workspace 인증 |
| `x-workspace-id` | `WORKSPACE_ID` (env) | 워크스페이스 식별 |
| `x-daiops-message-id` | `/v1/chat` 요청 본문의 `message_id` | **turn 귀속 좌표** (0.20.0+) |

`x-daiops-message-id`는 cloud가 LLM 호출 1건을 어느 turn의 것인지 기록하는 데 쓴다
(`llm_usage_logs.message_id`). env가 아니라 요청별로 흐르는 이유는 같은 sandbox가 여러 turn을
동시에 돌리기 때문이다 — 프로세스 전역 값으로는 구분할 수 없다. `message_id` 미지정 요청
(비대화형 경로)에서는 헤더 자체가 붙지 않고, cloud는 해당 행을 NULL로 남긴다.
direct Anthropic 경로(로컬·테스트)에는 붙지 않는다.

### 3-2. 비밀 값 받기 (0.48.0)

러너는 부팅할 때와 `POST /v1/secrets/refresh` 를 받을 때 `GET <클라우드>/api/internal/secrets/materialize` 를 부른다.

| 헤더 | 출처 |
|---|---|
| `authorization: Bearer <토큰>` | `AGENT_RUNNER_TOKEN` |
| `x-workspace-id` | `WORKSPACE_ID` |
| `x-daiops-secrets-grant` | `AGENT_RUNNER_SECRETS_GRANT`. 없으면 싣지 않는다 |

- 클라우드는 0.48.0 이상인 러너에게 이 키를 요구한다. 토큰만으로는 비밀 값을 받지 못한다.
- 키는 러너를 띄우는 명령의 환경 변수로만 온다. 8430 포트로 보내지 않는다.
- 허용 호스트가 없는 비밀은 값 대신 자리만 온다. 러너는 허용 호스트가 없으면 어디에도 넣지 않으므로 동작은 같다.

## 4. schemaVersion 증가 규칙

`schemaVersion`은 §2 HTTP API contract의 호환성 버전이다. 아래에 해당하면 +1:

- endpoint 추가/제거
- request/response 필드 제거 또는 의미 변경
- SSE event 종류 추가/제거 (cloud sdk-event-mapper 측 변경 동반)
- 인증 방식 변경

호환 변경(필드 추가 등)은 schemaVersion 유지. 0.48.0 의 서명은 Bearer 를 그대로 받으므로 올리지 않았다. 메인 앱은 deploy 직후 `/health` 호출로 `schemaVersion` 일치를 검증하고, mismatch 시 명시 에러로 분기한다.

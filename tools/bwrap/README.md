# 실은 bubblewrap

`tool-sandbox.js` 가 AI 팀원의 터미널 명령을 감쌀 때 먼저 쓰는 정적 실행 파일이다. 이유는 그 파일 머리의 「remount 를 거절하는 환경」 절.

| 칸 | 값 |
|---|---|
| 판 | bubblewrap 0.13.1, 고치지 않은 상류 소스 |
| 소스 | https://github.com/containers/bubblewrap , 커밋 `362936aea0d5c6e70f7af75d2d44b5a914cb4ba2`(태그 v0.13.1) |
| 빌드 | 러너 저장소(https://github.com/gemmy-studio/daiops-agent-runner)의 `scripts/build-bwrap.Dockerfile`(명령은 그 파일 머리) |
| 라이선스 | bubblewrap: LGPL-2.0-or-later, 일부 파일 LGPL-2.1-or-later(`COPYING`). 정적으로 함께 든 것: glibc(LGPL-2.1-or-later), libcap(BSD-3-Clause 또는 GPL-2.0) |
| 해시 | `SHA256SUMS` |

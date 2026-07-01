# P-003 FPS 1v1 — 릴리스 준비 / 배포 블로커 상태

> 작성: PM (Organt) · 날짜: 2026-07-01 · 대상 독자: **사람 운영자**(배포 자격증명 보유자)
> 한 줄 결론: **코드는 인수 가능(code-ready). 라이브 반영만 막혀 있음.** 막힌 원인은 코드가 아니라 **배포 인프라 1건**(GitHub repo 미존재 또는 배포 토큰 권한)이며, 이는 **사람 운영자만** 풀 수 있는 환경 게이트다. AI 작업자(빌드·위임·폴링)로는 풀리지 않는다.

---

## 0. TL;DR (운영자가 먼저 읽을 것)

- 자연스러움 개선(머즐 화염·관성 이동·sway/recoil·이펙트 톤다운·dt 독립) **전 구성요소 로컬 PASS** — QA 교차검증 완료. (근거: §3)
- 라이브 `https://fps-game-1v1.onrender.com` 는 **옛 빌드(stale)** 로 떠 있음 — 새 코드가 한 번도 push된 적 없음. (근거: §3.2)
- 배포(`git push → GitHub → Render auto-deploy`)가 **`Repository not found: github.com/byundojin/organt-p-003.git`** 로 실패. 이 Task는 배포 시도 5회 초과로 런어웨이 차단됨.
- **운영자가 §1의 조치 1개를 끝내면**, §2 체크리스트대로 **deploy 1회 → 라이브 3신호 해소 확인 → QA 라이브 e2e 인수**로 즉시 마감된다.

---

## 1. 운영자 조치 — 정확히 이것만 풀면 됨 (블로커 해소)

배포 경로는 `로컬 코드 → git push → GitHub repo(byundojin/organt-p-003) → Render 자동 빌드/배포`. 실패 메시지 `Repository not found` 는 **GitHub 단계**에서 멈춘다는 뜻이다. 아래 둘 중 **해당하는 하나**를 실행:

### 원인 A — GitHub repo 자체가 없음 (가장 유력)
1. GitHub에서 repo **`byundojin/organt-p-003`** 를 생성한다(빈 repo, README 없이).
   - 소유 계정이 `byundojin` 이 맞는지 확인. 조직 repo면 조직명으로 생성.
2. Render 서비스 `fps-game-1v1` 가 이 repo를 소스로 연결돼 있는지 확인(Settings → Build & Deploy → Repository).
   - 시작 명령은 `node server.js` (= `package.json` `scripts.start`), Node 18+. (근거: §3.3) 추가 빌드 step 불필요.
3. 배포 토큰(GH_PAT)에 이 repo로 **push 권한**이 있는지 확인.

### 원인 B — repo는 있으나 토큰 권한/식별자 누락
1. 배포에 쓰이는 시크릿 4종이 운영자 금고에 설정돼 있는지 점검:
   `GH_USER`, `GH_PAT`(repo write 권한), `RENDER_KEY`, `RENDER_OWNER`.
2. 특히 `GH_PAT` 가 `byundojin/organt-p-003` 에 대해 **Contents: Read/Write** 권한(또는 classic `repo` 스코프)을 갖는지 확인. 권한 부족이면 토큰 재발급.

> **왜 AI 작업자가 못 푸는가:** repo 생성·토큰 발급·시크릿 주입은 운영자 계정/금고 권한이 필요한 환경 게이트다. 우리 팀원은 전원 AI 작업자라 이 자격증명을 보유한 주체가 없다. 코드 재빌드·재위임·재시도로는 절대 풀리지 않으므로 루프를 돌지 않고 이 문서로 위임한다.

---

## 2. Go-Live 체크리스트 (블로커 해소 직후, 순서대로)

| # | 단계 | 실행자 | 합격 기준 |
|---|------|--------|-----------|
| 1 | **동일 코드 deploy 1회** (코드 변경 없음 — 현재 로컬 트리 그대로 push) | 운영자 / 배포 담당 | push 성공(`Repository not found` 사라짐) + Render 빌드 `live` 상태 |
| 2 | **라이브 3신호 해소 확인** (아래 표) | 프론트엔드 또는 배포 담당 | 3개 모두 PASS |
| 3 | **QA 라이브 e2e 인수** | QA(독립 동료) | 봇매칭·포인터락·이동·조준·발사·win·리매치 PASS + CONSOLE_ERRORS 0 |
| 4 | **Task 마감(complete)** | PM | QA 라이브 인수 떨어진 뒤에만 |

### 2단계 — 라이브 stale 해소 3신호 (deploy가 실제로 반영됐는지의 결정적 증거)
| 신호 | 현재(stale) | 기대(반영 후) |
|------|-------------|---------------|
| `https://fps-game-1v1.onrender.com/motion.js` | **404** | 200 (motion.js 서빙) |
| index.html 내 motion/vfx 참조 수 | **3** | **15** |
| `vfx.js` 바이트 크기 | **20,591B** | **56,852B** |

세 신호가 모두 기대값이면 새 빌드가 라이브에 반영된 것이다. 하나라도 stale면 deploy가 옛 커밋/캐시를 가리키는 것이므로 1단계로 되돌아간다.

> **주의:** QA 라이브 e2e(3단계)는 라이브가 새 빌드임을 2단계로 먼저 확인한 뒤 수행해야 의미가 있다. stale 라이브에 e2e를 돌리면 옛 빌드를 인수하는 셈이 된다.

---

## 3. 코드-레디 근거 (QA 교차검증 증거 — "코드 OK / 배포만 막힘")

### 3.1 산출물 전 구성요소 PASS (로컬)
- **모션**: `motion.test.js` (12,524B) — **9 테스트 ALL PASS**. 키 릴리즈 후 **정지 133ms**(목표 ≤150ms 충족), 뷰밥은 이동 중에만(정지 시 게이팅), dt(초) 적분으로 저fps 독립.
- **VFX**: `vfx_probe_muzzle.png` (53,207B) — 머즐이 **소프트 방사형 알파**(단색 사각형 픽셀 블록 없음). 절차생성 **CanvasTexture ×4**, **외부 에셋 0개**. (`vfx_probe_impact.png`, `vfx_probe_tracer.png` 동반 증거 존재)
- **통합 e2e**: `qa_local_full.js` (6,582B) — 로컬에서 봇매칭 `vs NOVA-BOT`·포인터락 획득·이동·조준·발사·win 해소 정상, **CONSOLE_ERRORS 0**.
- **사용자 보고 버그 수정**: 'click-to-aim 멈춤' 근본원인(오버레이가 캔버스 클릭을 가로챔)을 `index.html` L345에서 수정 완료.

### 3.2 라이브가 stale라는 증거 (위 §2 표와 동일)
- `/motion.js` → 404 (모듈이 라이브에 없음 = 새 코드 미배포)
- 라이브 index motion/vfx 참조 3 vs **로컬 15**(본인 확인됨)
- 라이브 `vfx.js` 20,591B vs **로컬 56,852B**(본인 확인됨)

### 3.3 빌드/런타임 구성 (배포 시 무변경 보장)
- `package.json`: `type: commonjs`, `main/start: node server.js`, `engines.node >=18`, deps `playwright`/`playwright-core`/`ws`. Render는 추가 빌드 step 없이 `node server.js` 로 기동 가능.
- 인터페이스 계약 준수 확인: `index.html` 이 `/motion.js`(UMD, window.Motion) 와 `/vfx.js`(ESM import VFXSystem) 를 모듈로 로드하도록 결선됨(파일 소유 경계 회의 합의대로). 모듈 교체로 입력·네트워크 경로 무수정.

> **결론:** 코드 게이트는 전부 닫혔다(QA-PASS). 남은 단일 게이트는 §1의 배포 인프라 1건뿐이다.

---

## 4. 책임 (누가 · 무엇을 · 언제)

| 순번 | 담당 | 액션 | 트리거(언제) |
|------|------|------|--------------|
| 1 | **사람 운영자** | §1 조치(repo 생성 **또는** 토큰 권한/시크릿 4종 확인) | **지금** — 이 문서가 유일한 다음 행동 |
| 2 | 배포 담당(운영자) | §2-1 deploy 1회 (코드 변경 없음) | §1 완료 직후 |
| 3 | 프론트엔드/배포 담당 | §2-2 라이브 3신호 해소 확인 | deploy 성공 후 |
| 4 | **QA(독립 동료)** | §2-3 라이브 e2e 인수 | 3신호 PASS 후 |
| 5 | **PM** | QA 라이브 인수 확인 → Task complete | QA 인수 PASS 후에만 |

**현재 대기 지점:** 순번 1(운영자). 그 전까지 Task는 **열어 둔 채 대기**한다. PM은 라이브 URL이 goal인 한 자가 complete 하지 않는다(허위 마감 방지). AI 작업자 간 위임·재시도는 이 게이트를 풀 수 없으므로 추가로 돌리지 않는다.

---

## 부록 — 배포 시도 이력 / 재현된 사실
- `deploy` 시 실패: `Repository not found: github.com/byundojin/organt-p-003.git`.
- 이 Task 배포 5회 초과 → 런어웨이 차단 활성(추가 자동 배포 불가).
- 사용자 '접근 복구'(서비스 200 응답)와 **배포 자격증명**은 별개임이 재시도로 확인됨 — 서비스가 200을 줘도 새 빌드가 push되지 않으면 stale 그대로다.
- 환경에 Render/GitHub를 직접 배포하는 callable 도구는 없음(배포 경로는 git push 단일). 따라서 '배포 수단'은 운영자 자격증명에 의존하는 외부 게이트로 확정.

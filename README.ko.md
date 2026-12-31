# PM2 Monitor 한국어 안내

[버전 5 가이드](V5.md) · [문서 사이트](https://jiwon.io/pm2-monitor/)

설치 후 `pm2-monitor mcp`로 조회 전용 MCP 서버를 시작할 수 있습니다.
`/workspace`에서 월간 목표와 잔여 오류 예산을 확인하고 장애 발생 전후 수치를 재생하세요.
관리자 토큰으로는 리소스 임계치를 수정하거나 이전 버전으로 복원할 수 있습니다.
가동률과 예산은 실제 관측한 점검 횟수를 기준으로 계산합니다.
추가 DB 점검 드라이버는 설정 디렉터리에 설치하며 서버 간 전송은 기본으로 꺼져 있습니다.

Node.js 24를 권장합니다. [GitHub 릴리스](https://github.com/jwjp/pm2-monitor/releases/latest)에서
설치 파일과 SHA256SUMS를 내려받아 검증하세요. npm 레지스트리의 동명 패키지는 다른 프로젝트입니다.

```powershell
npm install --global ./pm2-monitor-5.0.0.tgz
mkdir my-monitor
cd my-monitor
pm2-monitor demo
```

브라우저에서 http://127.0.0.1:3031/console 을 열면 모의 데이터로 분석 화면을
사용할 수 있습니다. 한국어와 영어, 밝은 테마와 어두운 테마를 지원합니다.
프로세스 행을 선택하면 시간대별 사용량이 표시됩니다. CSV 파일로 저장할 수도 있습니다.

## 운영 시작

데모를 종료한 뒤 아래 명령으로 설정을 준비합니다.

```sh
pm2-monitor init
pm2-monitor doctor
pm2-monitor validate
pm2-monitor --once --dry-run
```

설치한 CLI는 현재 디렉터리에 .env와 데이터를 저장합니다. 소스에서 실행한다면
`node pm2-monitor.js` 뒤에 같은 옵션을 붙이세요. 실제 PM2가 실행 중인 계정과
환경에서 사용하세요. 기본 점검 주기는 평일 8시부터 19시 59분까지 매분입니다.

```dotenv
DRY_RUN=true
CRON_SCHEDULE=* * * * *
CRON_TIMEZONE=Asia/Seoul
REQUIRED_APPS=api,worker
HTTP_CHECKS='{"api":"http://127.0.0.1:8080/health"}'
REPORTS=daily,weekly
STATUS_STALE_AFTER_MS=180000
PLATFORM='{"host":true,"cpu":95,"memory":90,"language":"ko","sqlite":"ops.sqlite"}'
```

예시의 앱 이름과 URL을 운영 환경에 맞게 변경하세요. 실제 알림을 받으려면
WEBHOOK_URL 또는 지원 채널을 설정하고 DRY_RUN=false로 바꿉니다.
`pm2-monitor test-notification`은 이때 실제 메시지를 전송합니다.
`pm2-monitor`를 실행하면 모니터링이 시작됩니다.

- `/healthz`는 서버 생존 여부, `/readyz`는 점검과 전송 준비 상태를 보여 줍니다.
- `/console`에서는 호스트 정보, 장애 전후 수치, 담당자, 배포 비교, 서버별 집계를 확인할 수 있습니다.
- `pm2-monitor deploy api v1`로 현재 버전을 기록하고 다음 배포 때 새 버전을 기록합니다.
- SQLite 전환 시 기존 JSON은 `pm2-monitor migrate`로 옮길 수 있습니다.
- 공개 상태 페이지는 PLATFORM.public에 지정한 앱만 공개합니다. 프록시에서는
  `/public`과 `/public.json`만 허용하세요. 상세 화면에는 내부 정보가 있습니다.
- 자동 복구는 기본으로 꺼져 있습니다. 활성화하면 실제 PM2 프로세스가 재시작됩니다.
  단일 인스턴스의 HTTP 점검, 재시도 간격과 시간당 한도를 먼저 검토하세요.
- 배포용 Docker 이미지는 기본적으로 데모를 실행합니다. 호스트의 PM2와 자동 연결되지 않습니다.
  Windows 운영 환경에서는 네이티브 설치를 권장합니다.

[상세 운영 및 Docker 설정](PLATFORM.md) · [전체 환경변수](README.md) · [API 명세](openapi.json)

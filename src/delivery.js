import nodemailer from 'nodemailer';

export function redact(text) {
  return String(text)
    .replace(/(bearer\s+)[^\s,;"']+/gi, '$1[redacted]')
    .replace(/((?:password|passwd|api[_-]?key|secret|token|authorization|cookie)["']?\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '$1[redacted]')
    .replace(/(\w+:\/\/)[^\s/@]+:[^\s/@]+@/g, '$1[redacted]@')
    .replace(/[\w.+-]+@[\w.-]+\.[a-z]{2,}/gi, '[email]')
    .replace(/\b01[016789][- ]?\d{3,4}[- ]?\d{4}\b/g, '[phone]')
    .replace(/https:\/\/hooks\.slack\.com\/services\/\S+/g, '[webhook]');
}

const korean = {
  'Monthly SLA Report':'월간 SLA 보고서',
  'Process Status Alert': '프로세스 상태 이상', 'Process Still Down': '프로세스 중단 지속',
  'Process Back Online': '프로세스 정상 복구', 'Process Status Cleared': '상태 경보 해제',
  'Process Restart Detected': '재시작 감지', 'Restart Failed': '재시작 실패',
  'Restart Successful': '재시작 성공', 'App Recovered': '앱 복구', 'App Removed': '앱 삭제 감지',
  'Monitoring Failed': 'PM2 조회 실패', 'Monitoring Recovered': 'PM2 조회 복구',
  'Monitoring Still Failing': 'PM2 조회 장애 지속', 'High CPU Usage': 'CPU 사용량 높음',
  'High Memory Usage': '메모리 사용량 높음', 'CPU Usage Back to Normal': 'CPU 사용량 정상',
  'Memory Usage Back to Normal': '메모리 사용량 정상', 'HTTP Check Failed': 'HTTP 점검 실패',
  'HTTP Check Recovered': 'HTTP 응답 복구', 'Required App Missing': '필수 앱 누락',
  'Required App Present': '필수 앱 확인', 'Disk Space Alert': '디스크 용량 경고',
  'Disk Space Recovered': '디스크 용량 정상', 'Daily Operations Report': '일간 운영 보고서',
  'Weekly Operations Report': '주간 운영 보고서', 'Off-Hours Summary': '업무 외 시간 요약',
  'Memory Keeps Growing': '메모리 증가 지속', 'Memory Growth Stopped': '메모리 증가 중단',
  'CPU Anomaly': 'CPU 이상 감지', 'Memory Anomaly': '메모리 이상 감지',
  'CPU Anomaly Cleared': 'CPU 이상 해제', 'Memory Anomaly Cleared': '메모리 이상 해제',
  'Infrastructure Alert': '인프라 경보', 'Infrastructure Recovered': '인프라 복구',
  'Escalation': '미해결 장애', 'Escalation Resolved': '장애 해소', 'Notification Test': '알림 테스트',
  'Automatic Recovery Paused': '자동 복구 일시 정지', 'Automatic Recovery Failed': '자동 복구 실패',
  'Deployment Regression': '배포 후 성능 저하',
};

export function localize(alert, language) {
  if (language !== 'ko') return alert;
  const title = korean[alert.title] ?? alert.title;
  const status = { good: '정상', danger: '위험', warning: '주의' }[alert.level];
  return { ...alert, title, message: '[' + status + '] ' + alert.app + ' · ' + title + '\n' + alert.message };
}

function expand(template, alert) {
  if (Array.isArray(template)) return template.map(item => expand(item, alert));
  if (template && typeof template === 'object') {
    return Object.fromEntries(Object.entries(template).map(([k,v]) => [k, expand(v, alert)]));
  }
  return typeof template === 'string' ? template.replace(/{{(app|level|severity|message|title|at)}}/g, (_, key) => alert[key]) : template;
}

export async function deliver(c, alert, post, options) {
  const title = '[' + alert.app + '] ' + alert.title;
  const text = title + '\n' + alert.message;
  if (c.type === 'smtp') {
    const url = new URL(c.url);
    const transport = nodemailer.createTransport({
      host: url.hostname, port: Number(url.port) || (url.protocol === 'smtps:' ? 465 : 587),
      secure: url.protocol === 'smtps:', requireTLS: true,
      auth: url.username ? { user: decodeURIComponent(url.username), pass: decodeURIComponent(url.password) } : undefined,
      connectionTimeout: options.timeout, greetingTimeout: options.timeout, socketTimeout: options.timeout,
      disableFileAccess: true, disableUrlAccess: true,
    });
    return transport.sendMail({ from: c.from, to: c.to, subject: title.replace(/[\r\n]/g,' '), text });
  }
  if (c.type === 'telegram') {
    return post('https://api.telegram.org/bot' + c.token + '/sendMessage',
      { chat_id: c.chat, text: text.slice(0, 4000) }, options);
  }
  if (c.type === 'gotify') {
    return post(c.url, { title, message: alert.message, priority: alert.level === 'danger' ? 8 : 5 },
      { ...options, headers: c.token ? { 'X-Gotify-Key': c.token } : {} });
  }
  const payload = c.type === 'ntfy' ? text : c.type === 'teams' ? { text } : expand(c.template, alert);
  return post(c.url, payload, { ...options, headers: c.token ? { Authorization: 'Bearer ' + c.token } : {} });
}

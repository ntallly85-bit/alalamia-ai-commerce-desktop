import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  vus: 2,
  duration: '10s',
  thresholds: {
    http_req_failed: ['rate<0.01'],
    http_req_duration: ['p(95)<500'],
  },
};

export default function () {
  const response = http.get(`${__ENV.BASE_URL || 'http://127.0.0.1:4711'}/health`);
  check(response, {
    'health returns 200': (r) => r.status === 200,
    'health response is JSON': (r) => String(r.headers['Content-Type'] || '').includes('application/json'),
  });
  sleep(0.2);
}

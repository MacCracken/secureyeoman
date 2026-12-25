/**
 * k6 Load Test — Auth Flow
 *
 * Tests login/refresh/logout cycle and rate limit enforcement.
 * Run: k6 run tests/load/auth-flow.js
 *
 * The server allows 5 logins per window from one address by default, and sy-core
 * counts refreshes with them, so the cycle runs only once a minute. For real load,
 * raise the server's login limit and set LOGINS_PER_MINUTE to match.
 */

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate } from 'k6/metrics';
import { BASE_URL, authHeaders } from './helpers.js';

const errorRate = new Rate('errors');
const ADMIN_PASSWORD = __ENV.ADMIN_PASSWORD || 'test-admin-password-32chars!!';
const LOGINS_PER_MINUTE = Number(__ENV.LOGINS_PER_MINUTE || 1);

export const options = {
  scenarios: {
    auth_cycle: {
      executor: 'constant-arrival-rate',
      rate: LOGINS_PER_MINUTE,
      timeUnit: '1m',
      // Two logins by default: with one per test before this in `run.sh all`, that is five.
      // Ends before the rate limit test starts, which would lock out a third.
      duration: '90s',
      preAllocatedVUs: 10,
    },
    // Uses up the login limit of this address, so it has to come last
    rate_limit_test: {
      executor: 'per-vu-iterations',
      exec: 'rateLimitTest',
      vus: 1,
      iterations: 1,
      startTime: '2m',
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<200', 'p(99)<500'],
    errors: ['rate<0.01'],
    'checks{scenario:auth_cycle}': ['rate>0.99'],
    'checks{scenario:rate_limit_test}': ['rate==1'],
  },
};

export default function () {
  // Login
  const loginRes = http.post(`${BASE_URL}/api/v1/auth/login`, JSON.stringify({
    password: ADMIN_PASSWORD,
  }), {
    headers: { 'Content-Type': 'application/json' },
  });

  const loginOk = check(loginRes, { 'login 200': (r) => r.status === 200 });
  errorRate.add(!loginOk);

  if (!loginOk) {
    sleep(1);
    return;
  }

  const { accessToken, refreshToken } = JSON.parse(loginRes.body);

  // Use token for a request
  const metricsRes = http.get(`${BASE_URL}/api/v1/metrics`, {
    headers: authHeaders(accessToken),
  });
  check(metricsRes, { 'metrics with token': (r) => r.status === 200 });

  // Refresh
  const refreshRes = http.post(`${BASE_URL}/api/v1/auth/refresh`, JSON.stringify({
    refreshToken,
  }), {
    headers: { 'Content-Type': 'application/json' },
  });
  check(refreshRes, { 'refresh 200': (r) => r.status === 200 });

  if (refreshRes.status === 200) {
    const newToken = JSON.parse(refreshRes.body).accessToken;

    // Logout
    const logoutRes = http.post(`${BASE_URL}/api/v1/auth/logout`, null, {
      headers: authHeaders(newToken),
    });
    check(logoutRes, { 'logout 200': (r) => r.status === 200 });
  }

  sleep(0.2);
}

// Rate limit verification scenario
export function rateLimitTest() {
  const results = [];
  // Fire 20 login attempts rapidly (should hit rate limit)
  for (let i = 0; i < 20; i++) {
    const res = http.post(`${BASE_URL}/api/v1/auth/login`, JSON.stringify({
      password: 'wrong-password',
    }), {
      headers: { 'Content-Type': 'application/json' },
    });
    results.push(res.status);
  }

  // At least some should be rate limited (429)
  const rateLimited = results.filter((s) => s === 429);
  check(null, {
    'rate limiting works': () => rateLimited.length > 0,
  });
}

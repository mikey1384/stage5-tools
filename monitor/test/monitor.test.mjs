import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";

import { BASELINE_CONFIG } from "../config/baseline.config.js";
import { defaultGetCertificate, defaultSendEmail, runMonitor, probeEchoTransport } from "../src/monitor-core.js";

const fixedNow = new Date("2026-02-28T00:00:00.000Z");

function createMemoryStateStore(seedValue = null) {
  const store = new Map();
  if (seedValue) {
    store.set("monitor:state:v1", structuredClone(seedValue));
  }

  return {
    async getJson(key) {
      if (!store.has(key)) {
        return null;
      }
      return structuredClone(store.get(key));
    },
    async putJson(key, value) {
      store.set(key, structuredClone(value));
    },
  };
}

function buildClients({
  includeBlockedIp = false,
  failWebhook = false,
  failEmail = false,
  stateStore = createMemoryStateStore(),
} = {}) {
  const sent = [];

  const httpFixtures = {
    "GET https://stage5.tools": { status: 200, body: "ok" },
    "GET https://www.stage5.tools": { status: 200, body: "ok" },
    "GET https://api.echo.stage5.tools/healthz": { status: 200, body: "ok" },
    "POST https://api.echo.stage5.tools/echo/auth/login": {
      status: 400,
      body: JSON.stringify({ error: "Email and password are required" }),
      headers: {
        "content-type": "application/json",
      },
    },
  };

  const dnsAnswers = {
    "api.echo.stage5.tools": {
      cloudflare: ["twinkle-api-deploy-nlb-2b1103126a93cd55.elb.ap-northeast-1.amazonaws.com"],
      google: ["twinkle-api-deploy-nlb-2b1103126a93cd55.elb.ap-northeast-1.amazonaws.com"],
    },
    "www.stage5.tools": {
      cloudflare: includeBlockedIp ? ["172.239.57.117"] : ["104.21.14.7", "172.67.142.44"],
      google: includeBlockedIp ? ["172.239.57.117"] : ["104.21.14.7", "172.67.142.44"],
    },
  };

  const certs = {
    "stage5.tools": {
      commonName: "stage5.tools",
      issuer: "C=US, O=Google Trust Services, CN=WE1",
      notAfter: "2026-04-27T09:40:59.000Z",
    },
    "www.stage5.tools": {
      commonName: "www.stage5.tools",
      issuer: "C=US, O=Google Trust Services, CN=WE1",
      notAfter: "2026-04-27T09:40:59.000Z",
    },
    "api.echo.stage5.tools": {
      commonName: "api.echo.stage5.tools",
      issuer: "C=US, O=Let's Encrypt, CN=R11",
      notAfter: "2026-06-15T00:00:00.000Z",
    },
  };

  return {
    clients: {
      stateStore,
      async fetch(input, init) {
        const url = typeof input === "string" ? input : input?.url;
        const method = String(init?.method || "GET").toUpperCase();
        const fixture = httpFixtures[`${method} ${url}`];
        if (!fixture) {
          throw new Error(`Missing HTTP fixture for ${method} ${url}`);
        }

        return new Response(fixture.body || "", {
          status: fixture.status,
          headers: fixture.headers || {},
        });
      },
      async resolveDns({ host, resolverName }) {
        const values = dnsAnswers[host]?.[resolverName];
        if (!values) {
          throw new Error(`Missing DNS fixture for ${host}/${resolverName}`);
        }
        return values;
      },
      async getCertificate({ host }) {
        const cert = certs[host];
        if (!cert) {
          throw new Error(`Missing cert fixture for ${host}`);
        }
        return cert;
      },
      async getCloudflareIpv4Cidrs() {
        return [
          "173.245.48.0/20",
          "103.21.244.0/22",
          "103.22.200.0/22",
          "103.31.4.0/22",
          "141.101.64.0/18",
          "108.162.192.0/18",
          "190.93.240.0/20",
          "188.114.96.0/20",
          "197.234.240.0/22",
          "198.41.128.0/17",
          "162.158.0.0/15",
          "104.16.0.0/13",
          "104.24.0.0/14",
          "172.64.0.0/13",
          "131.0.72.0/22",
        ];
      },
      async sendWebhook({ payload }) {
        if (failWebhook) {
          sent.push({
            channel: "webhook",
            status: payload.status,
            reason: payload.alertPolicy?.reason,
            sent: false,
          });
          throw new Error("webhook unavailable");
        }
        sent.push({ channel: "webhook", status: payload.status, reason: payload.alertPolicy?.reason });
        return { mocked: true };
      },
      async sendEmail({ payload }) {
        if (failEmail) {
          sent.push({
            channel: "email",
            status: payload.status,
            reason: payload.alertPolicy?.reason,
            sent: false,
          });
          throw new Error("email unavailable");
        }
        sent.push({ channel: "email", status: payload.status, reason: payload.alertPolicy?.reason });
        return { mocked: true };
      },
    },
    sent,
    stateStore,
  };
}

function buildEnv() {
  return {
    MONITOR_NAME: "stage5-tools-dns-tls-monitor",
    ALERT_WEBHOOK_URL: "https://hooks.example.invalid/stage5-monitor",
    SENDGRID_API_KEY: "demo-key",
    ALERT_EMAIL_FROM: "monitor@stage5.tools",
    ALERT_EMAIL_TO: "ops@stage5.tools",
    ALERT_REMINDER_INTERVAL_MS: "3600000",
  };
}

function createDeferred() {
  let resolve;
  const promise = new Promise((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

test("monitor pass path", async () => {
  const { clients, sent } = buildClients();

  const report = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients,
    now: fixedNow,
  });

  assert.equal(report.status, "pass");
  assert.equal(report.failedChecks, 0);
  assert.equal(report.failures.length, 0);
  assert.equal(report.alertPolicy.reason, "pass-suppressed");
  assert.equal(report.alertPolicy.shouldNotify, false);
  assert.equal(sent.length, 0);
});

test("Echo DNS follows the NLB CNAME without accepting stale or wrong DNS records", async (t) => {
  const host = "api.echo.stage5.tools";
  const nlb = "twinkle-api-deploy-nlb-2b1103126a93cd55.elb.ap-northeast-1.amazonaws.com";
  const cases = [
    { name: "normalizes case and trailing dot", answers: [{ type: 5, data: `${nlb.toUpperCase()}.` }], pass: true },
    { name: "accepts a name without a trailing dot", answers: [{ type: 5, data: nlb }], pass: true },
    { name: "rejects a different CNAME", answers: [{ type: 5, data: "wrong-target.example.invalid." }], pass: false },
    { name: "rejects the old direct IP", answers: [{ type: 1, data: "18.182.90.49" }], pass: false },
    { name: "ignores non-CNAME records containing the expected name", answers: [{ type: 16, data: nlb }], pass: false },
  ];

  for (const fixture of cases) {
    await t.test(fixture.name, async () => {
      const report = await runMonitor({
        baseline: {
          ...BASELINE_CONFIG,
          httpsChecks: [],
          tlsChecks: [],
          dnsChecks: BASELINE_CONFIG.dnsChecks.filter((check) => check.host === host),
        },
        clients: {
          async fetch(input) {
            const url = new URL(input);
            assert.equal(url.searchParams.get("name"), host);
            assert.equal(url.searchParams.get("type"), "CNAME");
            return Response.json({ Status: 0, Answer: fixture.answers });
          },
        },
        emitAlerts: false,
        persistState: false,
      });
      assert.equal(report.totalChecks, 1);
      assert.equal(report.checks[0].pass, fixture.pass);
      assert.equal(report.failedChecks, fixture.pass ? 0 : 1);
    });
  }
});

test("monitor caps simultaneous outbound checks below the Worker connection limit", async () => {
  const gate = createDeferred();
  const budgetFilled = createDeferred();
  let activeChecks = 0;
  let maxActiveChecks = 0;
  let startedChecks = 0;
  const baseline = {
    httpsChecks: Array.from({ length: 4 }, (_, index) => ({
      name: `HTTP ${index}`,
      url: `https://example.test/healthz/${index}`,
    })),
    tlsChecks: Array.from({ length: 3 }, (_, index) => ({
      host: `tls-${index}.example.test`,
      minDaysRemaining: 1,
    })),
    dnsChecks: Array.from({ length: 2 }, (_, index) => ({
      host: `dns-${index}.example.test`,
      type: "A",
      mustInclude: ["192.0.2.1"],
    })),
    dnsResolvers: ["test"],
  };

  async function trackCheck(value) {
    activeChecks += 1;
    startedChecks += 1;
    maxActiveChecks = Math.max(maxActiveChecks, activeChecks);
    if (startedChecks === 5) {
      budgetFilled.resolve();
    }
    await gate.promise;
    activeChecks -= 1;
    return value;
  }

  const monitorPromise = runMonitor({
    baseline,
    clients: {
      stateStore: createMemoryStateStore(),
      async fetch() {
        return trackCheck(new Response("ok", { status: 200 }));
      },
      async getCertificate({ host }) {
        return trackCheck({
          commonName: host,
          issuer: "Example CA",
          notAfter: "2027-02-28T00:00:00.000Z",
          source: "live-tls-socket",
        });
      },
      async resolveDns() {
        return trackCheck(["192.0.2.1"]);
      },
    },
    emitAlerts: false,
    now: fixedNow,
  });

  await budgetFilled.promise;
  await Promise.resolve();
  assert.equal(startedChecks, 5);
  assert.equal(activeChecks, 5);

  gate.resolve();
  const report = await monitorPromise;

  assert.equal(startedChecks, 9);
  assert.equal(maxActiveChecks, 5);
  assert.equal(report.status, "pass");
});

test("HTTP failure alerts identify the check and elapsed timeout", async () => {
  let alertPayload;
  const report = await runMonitor({
    env: {
      MONITOR_NAME: "stage5-tools-dns-tls-monitor",
      SENDGRID_API_KEY: "demo-key",
      ALERT_EMAIL_FROM: "monitor@stage5.tools",
      ALERT_EMAIL_TO: "ops@stage5.tools",
    },
    baseline: {
      httpsChecks: [{ name: "Echo health", method: "GET", url: "https://api.echo.test/healthz" }],
      tlsChecks: [],
      dnsChecks: [],
    },
    clients: {
      stateStore: createMemoryStateStore(),
      async fetch() {
        throw new Error("timeout");
      },
      async sendEmail({ payload }) {
        alertPayload = payload;
        return { mocked: true };
      },
    },
    now: fixedNow,
  });

  assert.equal(report.status, "alert");
  assert.equal(alertPayload.failures[0].name, "Echo health");
  assert.equal(alertPayload.failures[0].method, "GET");
  assert.ok(Number.isFinite(alertPayload.failures[0].latencyMs));
  assert.match(
    alertPayload.text,
    /https:Echo health: GET https:\/\/api\.echo\.test\/healthz \(\d+ ms\) -> timeout/
  );
});

test("SendGrid email disables click tracking for readable alert endpoints", async () => {
  let requestBody;

  const result = await defaultSendEmail({
    env: {
      SENDGRID_API_KEY: "demo-key",
      ALERT_EMAIL_FROM: "monitor@stage5.tools",
      ALERT_EMAIL_TO: "ops@stage5.tools",
    },
    payload: {
      monitor: "stage5-tools-dns-tls-monitor",
      status: "alert",
      alertPolicy: { reason: "incident-opened" },
      text: "https://api.echo.stage5.tools/healthz",
    },
    fetchImpl: async (_url, init) => {
      requestBody = JSON.parse(init.body);
      return new Response("", { status: 202 });
    },
    timeoutMs: 1000,
  });

  assert.equal(result.provider, "sendgrid");
  assert.deepEqual(requestBody.tracking_settings, {
    click_tracking: {
      enable: false,
      enable_text: false,
    },
  });
});

test("monitor forced alert path", async () => {
  const { clients, sent } = buildClients();

  const report = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients,
    forceAlert: true,
    now: fixedNow,
  });

  assert.equal(report.status, "alert");
  assert.equal(report.failedChecks, 1);
  assert.equal(report.failures[0].category, "forced");
  assert.equal(report.alertPolicy.reason, "forced-alert");
  assert.equal(report.alertPolicy.shouldNotify, true);
  assert.equal(sent.length, 2);
  assert.deepEqual(
    sent.map((item) => item.channel).sort(),
    ["email", "webhook"]
  );
});

test("monitor detects blocked parked IP", async () => {
  const { clients } = buildClients({ includeBlockedIp: true });

  const report = await runMonitor({
    env: { MONITOR_NAME: "stage5-tools-dns-tls-monitor" },
    baseline: BASELINE_CONFIG,
    clients,
    now: fixedNow,
  });

  assert.equal(report.status, "alert");
  assert.ok(
    report.failures.some(
      (failure) =>
        failure.category === "dns" &&
        failure.reasons.some((reason) => reason.includes("Blocked parked IP answer"))
    )
  );
});

test("monitor dedupes ongoing failures, sends reminders, then recovery alert", async () => {
  const sharedState = createMemoryStateStore();
  const failContext = buildClients({ includeBlockedIp: true, stateStore: sharedState });

  const firstFail = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: fixedNow,
  });

  assert.equal(firstFail.status, "alert");
  assert.equal(firstFail.alertPolicy.reason, "incident-opened");
  assert.equal(firstFail.notifications.length, 2);

  const secondFail = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: new Date(fixedNow.getTime() + 60_000),
  });

  assert.equal(secondFail.status, "alert");
  assert.equal(secondFail.alertPolicy.reason, "incident-ongoing-suppressed");
  assert.equal(secondFail.alertPolicy.shouldNotify, false);
  assert.equal(secondFail.notifications.length, 0);

  const reminderFail = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: new Date(fixedNow.getTime() + 7_200_000),
  });

  assert.equal(reminderFail.status, "alert");
  assert.equal(reminderFail.alertPolicy.reason, "incident-reminder");
  assert.equal(reminderFail.notifications.length, 2);

  const recoveryContext = buildClients({ includeBlockedIp: false, stateStore: sharedState });
  const recovered = await runMonitor({
    env: buildEnv(),
    baseline: BASELINE_CONFIG,
    clients: recoveryContext.clients,
    now: new Date(fixedNow.getTime() + 7_260_000),
  });

  assert.equal(recovered.status, "pass");
  assert.equal(recovered.alertPolicy.reason, "incident-recovered");
  assert.equal(recovered.notifications.length, 2);
});

test("monitor can debounce incident opening with consecutive failure threshold", async () => {
  const sharedState = createMemoryStateStore();
  const failContext = buildClients({ includeBlockedIp: true, stateStore: sharedState });
  const recoveryContext = buildClients({ includeBlockedIp: false, stateStore: sharedState });
  const env = {
    ...buildEnv(),
    ALERT_OPEN_AFTER_CONSECUTIVE_FAILURES: "2",
  };

  const firstFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: fixedNow,
  });

  assert.equal(firstFail.status, "alert");
  assert.equal(firstFail.alertPolicy.reason, "incident-opening-pending");
  assert.equal(firstFail.alertPolicy.shouldNotify, false);
  assert.equal(firstFail.notifications.length, 0);

  const secondFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: new Date(fixedNow.getTime() + 60_000),
  });

  assert.equal(secondFail.status, "alert");
  assert.equal(secondFail.alertPolicy.reason, "incident-opened");
  assert.equal(secondFail.alertPolicy.shouldNotify, true);
  assert.equal(secondFail.notifications.length, 2);

  const recovered = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveryContext.clients,
    now: new Date(fixedNow.getTime() + 120_000),
  });

  assert.equal(recovered.status, "pass");
  assert.equal(recovered.alertPolicy.reason, "incident-recovered");
  assert.equal(recovered.alertPolicy.shouldNotify, true);
  assert.equal(recovered.notifications.length, 2);
});

test("monitor suppresses recovery alerts for unopened transient incidents", async () => {
  const sharedState = createMemoryStateStore();
  const failContext = buildClients({ includeBlockedIp: true, stateStore: sharedState });
  const recoveryContext = buildClients({ includeBlockedIp: false, stateStore: sharedState });
  const env = {
    ...buildEnv(),
    ALERT_OPEN_AFTER_CONSECUTIVE_FAILURES: "2",
  };

  const transientFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: fixedNow,
  });

  assert.equal(transientFail.status, "alert");
  assert.equal(transientFail.alertPolicy.reason, "incident-opening-pending");
  assert.equal(transientFail.alertPolicy.shouldNotify, false);
  assert.equal(transientFail.notifications.length, 0);

  const recovered = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveryContext.clients,
    now: new Date(fixedNow.getTime() + 60_000),
  });

  assert.equal(recovered.status, "pass");
  assert.equal(recovered.alertPolicy.reason, "incident-recovered-suppressed-unopened");
  assert.equal(recovered.alertPolicy.shouldNotify, false);
  assert.equal(recovered.notifications.length, 0);
});

test("monitor retries incident-opened notification until delivery succeeds", async () => {
  const sharedState = createMemoryStateStore();
  const failingDeliveryContext = buildClients({
    includeBlockedIp: true,
    failWebhook: true,
    failEmail: true,
    stateStore: sharedState,
  });
  const recoveredDeliveryContext = buildClients({
    includeBlockedIp: true,
    stateStore: sharedState,
  });
  const env = buildEnv();

  const firstFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failingDeliveryContext.clients,
    now: fixedNow,
  });

  assert.equal(firstFail.status, "alert");
  assert.equal(firstFail.alertPolicy.reason, "incident-opened");
  assert.equal(firstFail.notifications.length, 2);
  assert.equal(firstFail.notifications.every((entry) => entry.sent === false), true);
  assert.equal(firstFail.alertPolicy.notificationDelivery.sent, false);
  assert.equal(firstFail.alertPolicy.nextState.incidentOpened, false);
  assert.equal(firstFail.alertPolicy.nextState.lastAlertAt, null);

  const secondFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failingDeliveryContext.clients,
    now: new Date(fixedNow.getTime() + 60_000),
  });

  assert.equal(secondFail.status, "alert");
  assert.equal(secondFail.alertPolicy.reason, "incident-opened");
  assert.equal(secondFail.alertPolicy.shouldNotify, true);
  assert.equal(secondFail.notifications.length, 2);
  assert.equal(secondFail.notifications.every((entry) => entry.sent === false), true);

  const thirdFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveredDeliveryContext.clients,
    now: new Date(fixedNow.getTime() + 120_000),
  });

  assert.equal(thirdFail.status, "alert");
  assert.equal(thirdFail.alertPolicy.reason, "incident-opened");
  assert.equal(thirdFail.alertPolicy.notificationDelivery.sent, true);
  assert.equal(thirdFail.alertPolicy.nextState.incidentOpened, true);
  assert.ok(typeof thirdFail.alertPolicy.nextState.lastAlertAt === "string");

  const fourthFail = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveredDeliveryContext.clients,
    now: new Date(fixedNow.getTime() + 180_000),
  });

  assert.equal(fourthFail.status, "alert");
  assert.equal(fourthFail.alertPolicy.reason, "incident-ongoing-suppressed");
  assert.equal(fourthFail.alertPolicy.shouldNotify, false);
  assert.equal(fourthFail.notifications.length, 0);
});

test("monitor keeps incident open until recovery notification is delivered", async () => {
  const sharedState = createMemoryStateStore();
  const failContext = buildClients({ includeBlockedIp: true, stateStore: sharedState });
  const recoveryDeliveryFailContext = buildClients({
    includeBlockedIp: false,
    failWebhook: true,
    failEmail: true,
    stateStore: sharedState,
  });
  const recoveryDeliverySuccessContext = buildClients({
    includeBlockedIp: false,
    stateStore: sharedState,
  });
  const env = buildEnv();

  const opened = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: failContext.clients,
    now: fixedNow,
  });

  assert.equal(opened.status, "alert");
  assert.equal(opened.alertPolicy.reason, "incident-opened");
  assert.equal(opened.alertPolicy.nextState.incidentOpened, true);

  const recoveryFailed = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveryDeliveryFailContext.clients,
    now: new Date(fixedNow.getTime() + 60_000),
  });

  assert.equal(recoveryFailed.status, "pass");
  assert.equal(recoveryFailed.alertPolicy.reason, "incident-recovered");
  assert.equal(recoveryFailed.alertPolicy.notificationDelivery.sent, false);
  assert.equal(recoveryFailed.alertPolicy.nextState.incidentOpened, true);
  assert.equal(recoveryFailed.notifications.length, 2);
  assert.equal(recoveryFailed.notifications.every((entry) => entry.sent === false), true);

  const recoveryRetried = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveryDeliverySuccessContext.clients,
    now: new Date(fixedNow.getTime() + 120_000),
  });

  assert.equal(recoveryRetried.status, "pass");
  assert.equal(recoveryRetried.alertPolicy.reason, "incident-recovered");
  assert.equal(recoveryRetried.alertPolicy.notificationDelivery.sent, true);
  assert.equal(recoveryRetried.alertPolicy.nextState.incidentOpened, false);
  assert.ok(typeof recoveryRetried.alertPolicy.nextState.lastIncidentRecoveredAt === "string");

  const steadyPass = await runMonitor({
    env,
    baseline: BASELINE_CONFIG,
    clients: recoveryDeliverySuccessContext.clients,
    now: new Date(fixedNow.getTime() + 180_000),
  });

  assert.equal(steadyPass.status, "pass");
  assert.equal(steadyPass.alertPolicy.reason, "pass-suppressed");
  assert.equal(steadyPass.alertPolicy.shouldNotify, false);
  assert.equal(steadyPass.notifications.length, 0);
});

test("defaultGetCertificate uses cached cert before retrying non-live sources", async () => {
  const stateStore = createMemoryStateStore();
  const host = "stage5.tools";
  const firstRunNow = new Date("2026-02-28T10:00:00.000Z");
  const secondRunNow = new Date(firstRunNow.getTime() + 5 * 60 * 1000);
  let fallbackFetchCalls = 0;
  const crtshBody = JSON.stringify([
    {
      name_value: host,
      common_name: host,
      issuer_name: "C=US, O=Google Trust Services LLC, CN=WE1",
      not_before: "2026-01-01T00:00:00.000Z",
      not_after: "2026-04-27T09:40:59.000Z",
    },
  ]);

  const first = await defaultGetCertificate({
    host,
    fetchImpl: async () =>
      new Response(crtshBody, {
        status: 200,
      }),
    timeoutMs: 2000,
    nowDate: firstRunNow,
    env: {
      TLS_CERT_SOURCE: "crtsh",
      TLS_CERT_CACHE_MAX_AGE_MS: String(60 * 60 * 1000),
    },
    stateStore,
  });

  assert.equal(first.source, "crtsh");
  assert.equal(first.commonName, host);

  const second = await defaultGetCertificate({
    host,
    fetchImpl: async () => {
      fallbackFetchCalls += 1;
      throw new Error("timeout");
    },
    timeoutMs: 2000,
    nowDate: secondRunNow,
    env: {
      TLS_CERT_SOURCE: "crtsh",
      TLS_CERT_CACHE_MAX_AGE_MS: String(60 * 60 * 1000),
    },
    stateStore,
  });

  assert.equal(second.source, "cached");
  assert.equal(second.commonName, host);
  assert.equal(second.cachedFromSource, "crtsh");
  assert.equal(second.fallbackReason, null);
  assert.ok(second.cacheAgeMs >= 0);
  assert.equal(fallbackFetchCalls, 0);
});

test("defaultGetCertificate ignores stale cached cert entries", async () => {
  const stateStore = createMemoryStateStore();
  const host = "stage5.tools";
  const now = new Date("2026-02-28T10:00:00.000Z");

  await stateStore.putJson("tls:cert:v1:stage5.tools", {
    fetchedAt: new Date(now.getTime() - 8 * 60 * 60 * 1000).toISOString(),
    certificate: {
      commonName: host,
      issuer: "C=US, O=Google Trust Services LLC, CN=WE1",
      source: "crtsh",
      notAfter: "2026-04-27T09:40:59.000Z",
    },
  });

  await assert.rejects(
    () =>
      defaultGetCertificate({
        host,
        fetchImpl: async () => {
          throw new Error("timeout");
        },
        timeoutMs: 2000,
        nowDate: now,
        env: {
          TLS_CERT_SOURCE: "crtsh",
          TLS_CERT_CACHE_MAX_AGE_MS: String(60 * 60 * 1000),
          TLS_CERT_STALE_CACHE_MAX_AGE_MS: String(60 * 60 * 1000),
        },
        stateStore,
      }),
    /Unable to resolve certificate/
  );
});

test("defaultGetCertificate uses stale cached cert after fresh sources fail", async () => {
  const stateStore = createMemoryStateStore();
  const host = "stage5.tools";
  const now = new Date("2026-02-28T10:00:00.000Z");

  await stateStore.putJson("tls:cert:v1:stage5.tools", {
    fetchedAt: new Date(now.getTime() - 8 * 60 * 60 * 1000).toISOString(),
    certificate: {
      commonName: host,
      issuer: "C=US, O=Google Trust Services LLC, CN=WE1",
      source: "crtsh",
      notAfter: "2026-04-27T09:40:59.000Z",
    },
  });

  const cert = await defaultGetCertificate({
    host,
    fetchImpl: async () => {
      throw new Error("crt.sh timeout");
    },
    timeoutMs: 2000,
    nowDate: now,
    env: {
      TLS_CERT_SOURCE: "crtsh",
      TLS_CERT_CACHE_MAX_AGE_MS: String(60 * 60 * 1000),
      TLS_CERT_STALE_CACHE_MAX_AGE_MS: String(14 * 60 * 60 * 1000),
    },
    stateStore,
  });

  assert.equal(cert.source, "cached");
  assert.equal(cert.stale, true);
  assert.equal(cert.cachedFromSource, "crtsh");
  assert.match(cert.fallbackReason, /crt\.sh timeout/);
});

test("monitor lets individual TLS checks override certificate source order", async () => {
  let observedCertSource = null;
  const baseline = {
    ...BASELINE_CONFIG,
    httpsChecks: [],
    dnsChecks: [],
    tlsChecks: [
      {
        host: "stage5.tools",
        certSource: "crtsh",
        minDaysRemaining: 21,
      },
    ],
  };

  const report = await runMonitor({
    env: { ...buildEnv(), TLS_CERT_SOURCE: "live_socket,crtsh" },
    baseline,
    clients: {
      stateStore: createMemoryStateStore(),
      async getCertificate({ env }) {
        observedCertSource = env.TLS_CERT_SOURCE;
        return {
          commonName: "stage5.tools",
          issuer: "C=US, O=Google Trust Services LLC, CN=WE1",
          notAfter: "2026-04-27T09:40:59.000Z",
          source: "crtsh",
        };
      },
    },
    now: fixedNow,
  });

  assert.equal(report.status, "pass");
  assert.equal(observedCertSource, "crtsh");
});

test("defaultGetCertificate enforces single-label wildcard matching for crt.sh fallback", async () => {
  const crtshBody = JSON.stringify([
    {
      name_value: "*.stage5.tools",
      common_name: "*.stage5.tools",
      issuer_name: "C=US, O=Google Trust Services LLC, CN=WE1",
      not_before: "2026-01-01T00:00:00.000Z",
      not_after: "2026-04-27T09:40:59.000Z",
    },
  ]);

  await assert.rejects(
    () =>
      defaultGetCertificate({
        host: "api.echo.stage5.tools",
        fetchImpl: async () => new Response(crtshBody, { status: 200 }),
        timeoutMs: 2000,
        nowDate: fixedNow,
        env: {
          TLS_CERT_SOURCE: "crtsh",
        },
      }),
    /Unable to resolve certificate/
  );

  const singleLabelMatch = await defaultGetCertificate({
    host: "api.stage5.tools",
    fetchImpl: async () => new Response(crtshBody, { status: 200 }),
    timeoutMs: 2000,
    nowDate: fixedNow,
    env: {
      TLS_CERT_SOURCE: "crtsh",
    },
  });

  assert.equal(singleLabelMatch.source, "crtsh");
  assert.equal(singleLabelMatch.commonName, "*.stage5.tools");
});

test("defaultGetCertificate ignores not-yet-valid crt.sh certificates", async () => {
  const body = JSON.stringify([
    {
      name_value: "stage5.tools",
      common_name: "stage5.tools",
      issuer_name: "C=US, O=Google Trust Services LLC, CN=WE1",
      not_before: "2026-03-02T00:00:00.000Z",
      not_after: "2026-09-01T00:00:00.000Z",
    },
    {
      name_value: "stage5.tools",
      common_name: "stage5.tools",
      issuer_name: "C=US, O=Google Trust Services LLC, CN=WE1",
      not_before: "2026-01-01T00:00:00.000Z",
      not_after: "2026-03-15T00:00:00.000Z",
    },
  ]);

  const cert = await defaultGetCertificate({
    host: "stage5.tools",
    fetchImpl: async () => new Response(body, { status: 200 }),
    timeoutMs: 2000,
    nowDate: fixedNow,
    env: {
      TLS_CERT_SOURCE: "crtsh",
    },
  });

  assert.equal(cert.source, "crtsh");
  assert.equal(cert.notAfter, "2026-03-15T00:00:00.000Z");
});


test("HTTP body validation shares the check deadline and cancels stalled bodies", async () => {
  let cancelled = false;
  let signal;
  const report = await runMonitor({
    baseline: { httpsChecks: [{ url: "https://example.test/body", expectBodyIncludes: ["ready"] }] },
    env: { CHECK_TIMEOUT_MS: "20" }, emitAlerts: false, persistState: false,
    clients: { fetch: async (_url, init) => {
      signal = init.signal;
      return new Response(new ReadableStream({ cancel() { cancelled = true; } }));
    } },
  });
  const check = report.checks[0];
  assert.equal(check.pass, false);
  assert.equal(check.phase, "response_body");
  assert.equal(check.statusCode, 200);
  assert.match(check.reasons[0], /timeout/);
  assert.ok(check.headersMs !== null);
  assert.ok(signal.aborted);
  assert.ok(cancelled);
});

test("header-only HTTP checks cancel unused bodies without reading them", async () => {
  let cancelled = false;
  const report = await runMonitor({
    baseline: { httpsChecks: [{ url: "https://example.test/headers" }] },
    emitAlerts: false, persistState: false,
    clients: { fetch: async () => new Response(new ReadableStream({ cancel() { cancelled = true; } })) },
  });
  assert.equal(report.status, "pass");
  assert.equal(report.checks[0].phase, "complete");
  assert.ok(cancelled);
});

test("HTTP body verification rejects oversized responses and releases the stream", async () => {
  let cancelled = false;
  const report = await runMonitor({
    baseline: { httpsChecks: [{ url: "https://example.test/body", expectBodyIncludes: ["ready"] }] },
    emitAlerts: false, persistState: false,
    clients: { fetch: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(new Uint8Array(65537)); },
      cancel() { cancelled = true; },
    })) },
  });
  assert.equal(report.status, "alert");
  assert.match(report.checks[0].reasons[0], /64 KiB/);
  assert.ok(cancelled);
});

test("successful Echo replay classifies the check as transport-degraded without alerting", async () => {
  let sent = 0;
  let diagnostics = 0;
  const store = createMemoryStateStore();
  const report = await runMonitor({
    baseline: { httpsChecks: [{ name: "echo-healthz", url: "https://api.echo.stage5.tools/healthz" }] },
    env: buildEnv(),
    now: fixedNow,
    clients: {
      stateStore: store,
      fetch: async () => { throw new Error("timeout"); },
      probeEchoTransport: async ({ timeoutMs }) => { diagnostics++; assert.equal(timeoutMs, 8000); return { pass: true, statusCode: 200 }; },
      sendEmail: async () => { sent++; }, sendWebhook: async () => {},
    },
  });
  assert.equal(report.status, "pass");
  assert.equal(report.failedChecks, 0);
  assert.equal(report.failures.length, 0);
  assert.equal(report.degradedChecks.length, 1);
  assert.equal(report.degradedChecks[0].status, "transport-degraded");
  assert.equal(report.checks[0].status, "transport-degraded");
  assert.equal(report.checks[0].phase, "response_headers");
  assert.equal(report.checks[0].headersMs, null);
  assert.equal(report.transportDiagnostics[0].pass, true);
  assert.equal(report.alertPolicy.shouldNotify, false);
  assert.equal(report.alertPolicy.nextState.consecutiveFailures, 0);
  assert.equal(report.alertPolicy.nextState.consecutiveTransportDegraded, 1);
  assert.equal(diagnostics, 1);
  assert.equal(sent, 0);
  const persisted = await store.getJson("monitor:state:v1");
  assert.equal(persisted.echoFailureEvidence.checks[0].phase, "response_headers");
  assert.equal(persisted.echoFailureEvidence.transportDiagnostics[0].pass, true);
});

test("failed Echo replay keeps the check failed and alerts", async () => {
  let sent = 0;
  const report = await runMonitor({
    baseline: { httpsChecks: [{ name: "echo-healthz", url: "https://api.echo.stage5.tools/healthz" }] },
    env: buildEnv(), persistState: false,
    clients: {
      fetch: async () => { throw new Error("timeout"); },
      probeEchoTransport: async () => ({ pass: false, phase: "tls_handshake", error: "timeout" }),
      sendEmail: async () => { sent++; }, sendWebhook: async () => {},
    },
  });
  assert.equal(report.status, "alert");
  assert.equal(report.failedChecks, 1);
  assert.equal(report.failures.length, 1);
  assert.equal(report.degradedChecks.length, 0);
  assert.equal(report.transportDiagnostics[0].pass, false);
  assert.equal(sent, 1);
});

test("transport diagnostic failure cannot prevent the original incident alert", async () => {
  let sent = 0;
  const report = await runMonitor({
    baseline: { httpsChecks: [{ name: "echo-healthz", url: "https://api.echo.stage5.tools/healthz" }] },
    env: buildEnv(), persistState: false,
    clients: {
      fetch: async () => { throw new Error("timeout"); },
      probeEchoTransport: async () => { throw new Error("diagnostic unavailable"); },
      sendEmail: async () => { sent++; }, sendWebhook: async () => {},
    },
  });
  assert.equal(report.status, "alert");
  assert.equal(report.transportDiagnostics[0].error, "diagnostic unavailable");
  assert.equal(sent, 1);
});

function diagnosticSocket() {
  const socket = new EventEmitter();
  socket.destroyed = false;
  socket.destroy = () => { socket.destroyed = true; socket.emit("close"); };
  return socket;
}

test("transport probe records TCP/TLS/header stages, validates TLS and closes its socket", async () => {
  const socket = diagnosticSocket();
  socket.write = (request) => {
    assert.match(request, /^GET \/healthz HTTP\/1\.1/);
    assert.match(request, /Connection: close/);
    queueMicrotask(() => socket.emit("data", Buffer.from("HTTP/1.1 200 OK\r\nContent-Length: 11\r\n\r\n{\"ok\":true}")));
  };
  const result = await probeEchoTransport({ connect(options) {
    assert.equal(options.host, "api.echo.stage5.tools");
    assert.equal(options.servername, options.host);
    assert.equal(options.rejectUnauthorized, true);
    queueMicrotask(() => { socket.emit("connect"); socket.emit("secureConnect"); });
    return socket;
  } });
  assert.equal(result.pass, true);
  assert.equal(result.phase, "complete");
  assert.equal(result.statusCode, 200);
  for (const key of ["tcpConnectMs", "tlsConnectMs", "headersMs"]) assert.ok(Number.isFinite(result[key]));
  assert.ok(socket.destroyed);
});

test("stalled TLS handshake has a bounded diagnostic deadline and closes its socket", async () => {
  const socket = diagnosticSocket();
  const result = await probeEchoTransport({ timeoutMs: 20, connect() {
    queueMicrotask(() => socket.emit("connect")); return socket;
  } });
  assert.equal(result.pass, false);
  assert.equal(result.phase, "tls_handshake");
  assert.equal(result.error, "timeout");
  assert.equal(result.tlsConnectMs, null);
  assert.ok(socket.destroyed);
});


test("transport write failure settles as diagnostic evidence rather than an uncaught error", async () => {
  const socket = diagnosticSocket();
  socket.write = () => { throw new Error("write failed"); };
  const result = await probeEchoTransport({ connect() {
    queueMicrotask(() => { socket.emit("connect"); socket.emit("secureConnect"); });
    return socket;
  } });
  assert.equal(result.pass, false);
  assert.equal(result.error, "write failed");
  assert.ok(socket.destroyed);
});


test("latest Echo failure evidence survives recovery and expires after seven days", async () => {
  const store = createMemoryStateStore();
  const baseline = { httpsChecks: [{ name: "echo-healthz", url: "https://api.echo.stage5.tools/healthz" }] };
  const clients = { stateStore: store, fetch: async () => { throw new Error("timeout"); },
    probeEchoTransport: async () => ({ pass: true, statusCode: 200, headersMs: 120 }) };
  await runMonitor({ baseline, clients, emitAlerts: false, now: fixedNow });
  const evidence = (await store.getJson("monitor:state:v1")).echoFailureEvidence;
  assert.equal(evidence.checks[0].phase, "response_headers");
  assert.equal(evidence.transportDiagnostics[0].pass, true);
  clients.fetch = async () => new Response("ok");
  await runMonitor({ baseline, clients, emitAlerts: false, now: new Date(fixedNow.getTime() + 60000) });
  assert.deepEqual((await store.getJson("monitor:state:v1")).echoFailureEvidence, evidence);
  await runMonitor({ baseline, clients, emitAlerts: false, now: new Date(fixedNow.getTime() + 7 * 86400000) });
  assert.equal((await store.getJson("monitor:state:v1")).echoFailureEvidence, null);
});

test("Echo checks carry a per-run probe tag and a failure is replayed as the same request", async () => {
  const seen = [];
  const replays = [];
  const report = await runMonitor({
    baseline: { httpsChecks: [
      { name: "stage5-root", url: "https://stage5.tools" },
      { name: "echo-auth-login-empty-post", url: "https://api.echo.stage5.tools/echo/auth/login",
        method: "POST", headers: { "content-type": "application/json" }, body: "{}",
        expectedStatusMin: 400, expectedStatusMax: 400 },
    ] },
    env: buildEnv(), persistState: false, emitAlerts: false, now: fixedNow,
    clients: {
      fetch: async (url, init) => {
        seen.push({ url, probe: init.headers["x-stage5-monitor-probe"] || null });
        if (url.includes("api.echo")) throw new Error("timeout");
        return new Response("ok");
      },
      probeEchoTransport: async (options) => { replays.push(options); return { pass: true, statusCode: 400 }; },
    },
  });
  const runId = fixedNow.toISOString().replace(/[^0-9]/g, "").slice(0, 14);
  assert.deepEqual(seen.map((item) => item.probe).sort(), [`${runId}:echo-auth-login-empty-post`, null]);
  const failed = report.checks.find((check) => check.name === "echo-auth-login-empty-post");
  assert.equal(failed.probeId, `${runId}:echo-auth-login-empty-post`);
  assert.equal(replays.length, 1);
  assert.equal(replays[0].url, "https://api.echo.stage5.tools/echo/auth/login");
  assert.equal(replays[0].method, "POST");
  assert.equal(replays[0].body, "{}");
  assert.equal(replays[0].expectedStatusMin, 400);
  assert.equal(replays[0].probeId, `${runId}:echo-auth-login-empty-post:replay`);
  assert.equal(report.status, "pass");
  assert.equal(report.failedChecks, 0);
  assert.equal(report.degradedChecks.length, 1);
  assert.equal(report.degradedChecks[0].status, "transport-degraded");
});

test("transport replay sends the exact POST with its tag and passes on the expected status", async () => {
  const socket = diagnosticSocket();
  let written = "";
  socket.write = (request) => {
    written = request;
    queueMicrotask(() => socket.emit("data", Buffer.from("HTTP/1.1 400 Bad Request\r\nContent-Length: 2\r\n\r\n{}")));
  };
  const result = await probeEchoTransport({
    url: "https://api.echo.stage5.tools/echo/auth/login", method: "POST",
    headers: { "content-type": "application/json" }, body: "{}",
    expectedStatusMin: 400, expectedStatusMax: 400, probeId: "run:login:replay",
    connect() {
      queueMicrotask(() => { socket.emit("connect"); socket.emit("secureConnect"); });
      return socket;
    },
  });
  assert.match(written, /^POST \/echo\/auth\/login HTTP\/1\.1\r\n/);
  assert.match(written, /\r\nx-stage5-monitor-probe: run:login:replay\r\n/);
  assert.match(written, /\r\nContent-Length: 2\r\n/);
  assert.ok(written.endsWith("\r\n\r\n{}"));
  assert.equal(result.pass, true);
  assert.equal(result.statusCode, 400);
  assert.equal(result.probeId, "run:login:replay");
});

const echoCertificateEndpoint = "https://api.echo.stage5.tools/healthz/tls";
const echoConnectionCertificate = {
  host: "api.echo.stage5.tools", commonName: "api.echo.stage5.tools",
  issuer: "C=US\nO=Let's Encrypt\nCN=YE1", notAfter: "2026-06-15T00:00:00.000Z",
  fingerprint256: Array(32).fill("A1").join(":"), observedAt: fixedNow.toISOString(),
};

test("connection-backed certificate supersedes CT cache and never falls back to it on failure", async () => {
  const stateStore = createMemoryStateStore();
  await stateStore.putJson("tls:cert:v1:api.echo.stage5.tools", {
    fetchedAt: fixedNow.toISOString(), certificate: {
      ...echoConnectionCertificate, source: "crtsh", notAfter: "2026-03-02T00:00:00.000Z",
    },
  });
  const options = { host: "api.echo.stage5.tools", certificateEndpoint: echoCertificateEndpoint,
    nowDate: fixedNow, timeoutMs: 100, stateStore };
  const certificate = await defaultGetCertificate({ ...options, fetchImpl: async (url, init) => {
    assert.equal(url, echoCertificateEndpoint);
    assert.equal(init.redirect, "manual");
    return Response.json(echoConnectionCertificate);
  } });
  assert.equal(certificate.source, "live-https-endpoint");
  assert.equal(certificate.notAfter, echoConnectionCertificate.notAfter);
  await assert.rejects(defaultGetCertificate({ ...options, fetchImpl: async () => {
    throw new Error("origin unavailable");
  } }), /origin unavailable/);
});

test("certificate endpoint rejects redirects without following a different TLS peer", async () => {
  for (const status of [301, 302, 307, 308]) {
    let requests = 0;
    await assert.rejects(defaultGetCertificate({
      host: "api.echo.stage5.tools", certificateEndpoint: echoCertificateEndpoint,
      nowDate: fixedNow, timeoutMs: 100,
      fetchImpl: async (url, init) => {
        requests += 1;
        assert.equal(url, echoCertificateEndpoint);
        assert.equal(init.redirect, "manual");
        return Response.json(echoConnectionCertificate, {
          status, headers: { location: "https://other.example/healthz/tls" },
        });
      },
    }), new RegExp(`Certificate endpoint HTTP ${status}`));
    assert.equal(requests, 1);
  }
});

test("connection-backed expiry and issuer changes still open alerts", async () => {
  const check = { ...BASELINE_CONFIG.tlsChecks.find((item) => item.host === "api.echo.stage5.tools"),
    certificateProbeEndpoint: undefined, certificateEndpoint: echoCertificateEndpoint };
  for (const [change, expected] of [
    [{ notAfter: "2026-03-05T00:00:00.000Z" }, /Certificate expires in 5 days/],
    [{ issuer: "Unrecognized issuer" }, /Certificate issuer changed/],
    [{ commonName: "wrong.example" }, /Certificate CN changed/],
  ]) {
    const report = await runMonitor({ baseline: { tlsChecks: [check] }, now: fixedNow,
      emitAlerts: false, persistState: false, clients: {
        fetch: async () => Response.json({ ...echoConnectionCertificate, ...change }),
      },
    });
    assert.equal(report.status, "alert");
    assert.match(report.checks[0].reasons.join(" "), expected);
    assert.equal(report.checks[0].source, "live-https-endpoint");
  }
});

test("connection metadata must be fresh, complete and from the checked HTTPS host", async () => {
  const options = { host: "api.echo.stage5.tools", certificateEndpoint: echoCertificateEndpoint,
    nowDate: fixedNow, timeoutMs: 100 };
  for (const change of [
    { host: "wrong.example" }, { observedAt: "2026-02-27T00:00:00Z" },
    { observedAt: "2026-03-01T00:00:00Z" }, { notAfter: "invalid" },
    { fingerprint256: "" }, { commonName: "" },
  ]) {
    await assert.rejects(defaultGetCertificate({ ...options,
      fetchImpl: async () => Response.json({ ...echoConnectionCertificate, ...change }),
    }), /invalid or stale/);
  }
  for (const certificateEndpoint of ["http://api.echo.stage5.tools/healthz/tls", "https://other.example/healthz/tls"]) {
    await assert.rejects(defaultGetCertificate({ ...options, certificateEndpoint,
      fetchImpl: () => assert.fail("unsafe endpoint must not be fetched"),
    }), /checked host over HTTPS/);
  }
});

test("certificate endpoint bounds stalled and oversized bodies and closes failed responses", async () => {
  const options = { host: "api.echo.stage5.tools", certificateEndpoint: echoCertificateEndpoint,
    nowDate: fixedNow, timeoutMs: 25 };
  for (const kind of ["stalled", "oversized", "http-error"]) {
    let cancelled = false;
    let signal;
    const body = new ReadableStream({
      start(controller) {
        if (kind === "oversized") controller.enqueue(new Uint8Array(16385));
      },
      cancel() { cancelled = true; },
    });
    await assert.rejects(defaultGetCertificate({ ...options, fetchImpl: async (_url, init) => {
      signal = init.signal;
      return new Response(body, { status: kind === "http-error" ? 503 : 200 });
    } }), kind === "stalled" ? /timeout/ : kind === "oversized" ? /16 KiB/ : /HTTP 503/);
    assert.equal(cancelled, true);
    assert.equal(signal.aborted, true);
  }
});


const websiteProbeEndpoint = "https://api.echo.stage5.tools/healthz/tls/probe";
const websiteObservation = (host, days = 80, change = {}) => ({
  ...echoConnectionCertificate, host, commonName: host,
  notAfter: new Date(fixedNow.getTime() + days * 86400000).toISOString(), ...change,
});

test("all three TLS checks observe fresh handshakes instead of old CT cache; probe failures stay failures", async () => {
  for (const host of ["stage5.tools", "www.stage5.tools", "api.echo.stage5.tools"]) {
    const check = BASELINE_CONFIG.tlsChecks.find((item) => item.host === host);
    const stateStore = createMemoryStateStore();
    await stateStore.putJson(`tls:cert:v1:${host}`, {
      fetchedAt: fixedNow.toISOString(), certificate: { ...websiteObservation(host, 20), source: "crtsh" },
    });
    let requests = 0;
    const clients = { fetch: async (url, init) => {
      requests++;
      assert.equal(url, `${websiteProbeEndpoint}?host=${host}`);
      assert.equal(init.redirect, "manual");
      return Response.json(websiteObservation(host));
    } };
    const report = await runMonitor({ baseline: { tlsChecks: [check] }, now: fixedNow,
      stateStore, emitAlerts: false, persistState: false, clients });
    assert.equal(report.status, "pass");
    assert.equal(report.checks[0].source, "live-https-probe");
    assert.equal(report.checks[0].daysRemaining, 80);
    assert.deepEqual(report.checks[0].warnings, []);
    assert.equal(requests, 1);
    const failed = await runMonitor({ baseline: { tlsChecks: [check] }, now: fixedNow,
      stateStore, emitAlerts: false, persistState: false,
      clients: { fetch: async () => { throw new Error("observer unavailable"); } } });
    assert.equal(failed.status, "alert");
    assert.match(failed.checks[0].reasons.join(" "), /observer unavailable/);
    assert.equal(failed.checks[0].source, undefined);
  }
});

test("all three probes preserve 21-day expiry and live identity alerts", async () => {
  for (const host of ["stage5.tools", "www.stage5.tools", "api.echo.stage5.tools"]) {
    const check = BASELINE_CONFIG.tlsChecks.find((item) => item.host === host);
    for (const [days, change, expected] of [
      [20, {}, /Certificate expires in 20 days/],
      [80, { commonName: "wrong.example" }, /Certificate CN changed/],
      [80, { issuer: "Unrecognized issuer" }, /Certificate issuer changed/],
    ]) {
      const report = await runMonitor({ baseline: { tlsChecks: [check] }, now: fixedNow,
        emitAlerts: false, persistState: false, clients: {
          fetch: async () => Response.json(websiteObservation(host, days, change)),
        } });
      assert.equal(report.status, "alert");
      assert.equal(report.checks[0].source, "live-https-probe");
      assert.match(report.checks[0].reasons.join(" "), expected);
    }
  }
});

test("website observer authority is restricted without weakening own-connection endpoints", async () => {
  const options = { host: "www.stage5.tools", certificateProbeEndpoint: websiteProbeEndpoint,
    nowDate: fixedNow, timeoutMs: 100 };
  for (const certificateProbeEndpoint of [
    "http://api.echo.stage5.tools/healthz/tls/probe",
    "https://other.example/healthz/tls/probe",
    `${websiteProbeEndpoint}?host=other.example`,
    `${websiteProbeEndpoint}#ignore`,
  ]) {
    await assert.rejects(defaultGetCertificate({ ...options, certificateProbeEndpoint,
      fetchImpl: () => assert.fail("Untrusted observer must not be fetched"),
    }), /Unsupported certificate probe/);
  }
  await assert.rejects(defaultGetCertificate({ ...options, host: "other.example",
    fetchImpl: () => assert.fail("Unsupported target must not be fetched"),
  }), /Unsupported certificate probe/);
  await assert.rejects(defaultGetCertificate({ ...options, certificateEndpoint: echoCertificateEndpoint,
    fetchImpl: () => assert.fail("Ambiguous authority must not be fetched"),
  }), /Choose one authoritative/);
  for (const change of [{ host: "stage5.tools" }, { observedAt: new Date(fixedNow.getTime() - 120001).toISOString() }]) {
    await assert.rejects(defaultGetCertificate({ ...options,
      fetchImpl: async () => Response.json(websiteObservation(options.host, 80, change)),
    }), /invalid or stale/);
  }
  await assert.rejects(defaultGetCertificate({ ...options, fetchImpl: async () =>
    new Response(null, { status: 302, headers: { location: "https://www.stage5.tools/" } }),
  }), /HTTP 302/);
});

test("website observer times out rather than falling back to a cached certificate", async () => {
  let aborted = false;
  const stateStore = createMemoryStateStore();
  await stateStore.putJson("tls:cert:v1:www.stage5.tools", {
    fetchedAt: fixedNow.toISOString(), certificate: { ...websiteObservation("www.stage5.tools"), source: "crtsh" },
  });
  await assert.rejects(defaultGetCertificate({ host: "www.stage5.tools",
    certificateProbeEndpoint: websiteProbeEndpoint, nowDate: fixedNow, timeoutMs: 25, stateStore,
    fetchImpl: (_url, init) => new Promise((_, reject) => {
      init.signal.addEventListener("abort", () => { aborted = true; reject(init.signal.reason); });
    }),
  }), /timeout/);
  assert.equal(aborted, true);
});

test("transport replay reads Content-Length and chunked bodies and enforces expectBodyIncludes", async () => {
  const payload = JSON.stringify(websiteObservation("www.stage5.tools", 80));
  const clSocket = diagnosticSocket();
  clSocket.write = (request) => {
    assert.match(request, /^GET \/healthz\/tls\/probe\?host=www\.stage5\.tools HTTP\/1\.1\r\n/);
    assert.match(request, /\r\nAccept-Encoding: identity\r\n/);
    queueMicrotask(() => {
      clSocket.emit(
        "data",
        Buffer.from(`HTTP/1.1 200 OK\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n\r\n${payload}`)
      );
    });
  };
  const clResult = await probeEchoTransport({
    url: `${websiteProbeEndpoint}?host=www.stage5.tools`,
    readBody: true,
    maxBodyBytes: 16384,
    connect() {
      queueMicrotask(() => { clSocket.emit("connect"); clSocket.emit("secureConnect"); });
      return clSocket;
    },
  });
  assert.equal(clResult.pass, true);
  assert.equal(clResult.phase, "complete");
  assert.equal(clResult.body, payload);
  assert.ok(clSocket.destroyed);

  const chunkedSocket = diagnosticSocket();
  const part1 = payload.slice(0, 20);
  const part2 = payload.slice(20);
  chunkedSocket.write = () => {
    queueMicrotask(() => {
      chunkedSocket.emit("data", Buffer.from("HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n"));
      chunkedSocket.emit(
        "data",
        Buffer.from(
          `${Buffer.byteLength(part1).toString(16)}\r\n${part1}\r\n` +
          `${Buffer.byteLength(part2).toString(16)}\r\n${part2}\r\n0\r\n\r\n`
        )
      );
    });
  };
  const chunkedResult = await probeEchoTransport({
    url: `${websiteProbeEndpoint}?host=www.stage5.tools`,
    readBody: true,
    maxBodyBytes: 16384,
    connect() {
      queueMicrotask(() => { chunkedSocket.emit("connect"); chunkedSocket.emit("secureConnect"); });
      return chunkedSocket;
    },
  });
  assert.equal(chunkedResult.pass, true);
  assert.equal(chunkedResult.body, payload);

  const mismatchSocket = diagnosticSocket();
  const wrongBody = JSON.stringify({ error: "Unexpected error" });
  mismatchSocket.write = () => {
    queueMicrotask(() => {
      mismatchSocket.emit(
        "data",
        Buffer.from(`HTTP/1.1 400 Bad Request\r\nContent-Length: ${Buffer.byteLength(wrongBody)}\r\n\r\n${wrongBody}`)
      );
    });
  };
  const mismatchResult = await probeEchoTransport({
    url: "https://api.echo.stage5.tools/echo/auth/login",
    method: "POST",
    body: "{}",
    expectedStatusMin: 400,
    expectedStatusMax: 400,
    expectBodyIncludes: ["Email and password are required"],
    connect() {
      queueMicrotask(() => { mismatchSocket.emit("connect"); mismatchSocket.emit("secureConnect"); });
      return mismatchSocket;
    },
  });
  assert.equal(mismatchResult.pass, false);
  assert.match(mismatchResult.error, /Email and password are required/);
  assert.equal("body" in mismatchResult, false);
});

test("TLS probe timeout passes when fresh-socket replay returns a healthy certificate observation", async () => {
  const check = BASELINE_CONFIG.tlsChecks.find((item) => item.host === "www.stage5.tools");
  const stateStore = createMemoryStateStore();
  let replayCall = null;
  let sent = 0;

  const report = await runMonitor({
    baseline: { httpsChecks: [], tlsChecks: [check], dnsChecks: [] },
    env: buildEnv(),
    now: fixedNow,
    clients: {
      stateStore,
      fetch: async () => { throw new Error("Certificate endpoint timeout"); },
      probeEchoTransport: async (options) => {
        replayCall = options;
        return {
          pass: true,
          statusCode: 200,
          latencyMs: 380,
          body: JSON.stringify(websiteObservation("www.stage5.tools", 80)),
        };
      },
      sendEmail: async () => { sent++; },
      sendWebhook: async () => { sent++; },
    },
  });

  assert.equal(replayCall.url, `${websiteProbeEndpoint}?host=www.stage5.tools`);
  assert.equal(replayCall.method, "GET");
  assert.equal(replayCall.timeoutMs, 8000);
  assert.equal(replayCall.readBody, true);
  assert.equal(report.status, "pass");
  assert.equal(report.failedChecks, 0);
  assert.equal(report.failures.length, 0);
  assert.equal(report.degradedChecks.length, 0);
  assert.equal(report.checks[0].pass, true);
  assert.equal(report.checks[0].source, "live-https-probe");
  assert.equal(report.checks[0].daysRemaining, 80);
  assert.equal("body" in report.transportDiagnostics[0], false);
  assert.equal(sent, 0);
  const cached = await stateStore.getJson("tls:cert:v1:www.stage5.tools");
  assert.equal(cached.certificate.source, "live-https-probe");
});

test("TLS probe timeout + failed replay marks transport-degraded only with fresh healthy cache", async () => {
  const check = BASELINE_CONFIG.tlsChecks.find((item) => item.host === "www.stage5.tools");
  const env = {
    ...buildEnv(),
    TLS_CERT_CACHE_MAX_AGE_MS: String(6 * 60 * 60 * 1000),
    TLS_CERT_STALE_CACHE_MAX_AGE_MS: String(14 * 24 * 60 * 60 * 1000),
  };

  // Fresh cache outside 21-day warning window -> transport-degraded, no alert.
  const freshStore = createMemoryStateStore();
  await freshStore.putJson("tls:cert:v1:www.stage5.tools", {
    fetchedAt: new Date(fixedNow.getTime() - 2 * 60 * 60 * 1000).toISOString(),
    certificate: { ...websiteObservation("www.stage5.tools", 80), source: "crtsh" },
  });
  let sent = 0;
  const degraded = await runMonitor({
    baseline: { httpsChecks: [], tlsChecks: [check], dnsChecks: [] },
    env,
    now: fixedNow,
    clients: {
      stateStore: freshStore,
      fetch: async () => { throw new Error("Certificate endpoint timeout"); },
      probeEchoTransport: async () => ({ pass: false, phase: "tls_handshake", error: "timeout" }),
      sendEmail: async () => { sent++; },
      sendWebhook: async () => { sent++; },
    },
  });
  assert.equal(degraded.status, "pass");
  assert.equal(degraded.failedChecks, 0);
  assert.equal(degraded.failures.length, 0);
  assert.equal(degraded.degradedChecks.length, 1);
  assert.equal(degraded.degradedChecks[0].status, "transport-degraded");
  assert.equal(degraded.degradedChecks[0].source, "cached");
  assert.equal(degraded.degradedChecks[0].daysRemaining, 80);
  assert.equal(degraded.alertPolicy.nextState.consecutiveFailures, 0);
  assert.equal(degraded.alertPolicy.nextState.consecutiveTransportDegraded, 1);
  assert.equal(sent, 0);

  // Cache older than TLS_CERT_STALE_CACHE_MAX_AGE_MS -> fails and alerts.
  const staleStore = createMemoryStateStore();
  await staleStore.putJson("tls:cert:v1:www.stage5.tools", {
    fetchedAt: new Date(fixedNow.getTime() - 15 * 24 * 60 * 60 * 1000).toISOString(),
    certificate: { ...websiteObservation("www.stage5.tools", 80), source: "crtsh" },
  });
  const staleAlert = await runMonitor({
    baseline: { httpsChecks: [], tlsChecks: [check], dnsChecks: [] },
    env,
    now: fixedNow,
    clients: {
      stateStore: staleStore,
      fetch: async () => { throw new Error("Certificate endpoint timeout"); },
      probeEchoTransport: async () => ({ pass: false, error: "timeout" }),
      sendEmail: async () => { sent++; },
      sendWebhook: async () => {},
    },
  });
  assert.equal(staleAlert.status, "alert");
  assert.equal(staleAlert.failedChecks, 1);
  assert.equal(staleAlert.degradedChecks.length, 0);
  assert.equal(sent, 1);

  // Fresh cache expiring inside the 21-day warning window -> fails and alerts.
  const expiringStore = createMemoryStateStore();
  await expiringStore.putJson("tls:cert:v1:www.stage5.tools", {
    fetchedAt: new Date(fixedNow.getTime() - 60 * 60 * 1000).toISOString(),
    certificate: { ...websiteObservation("www.stage5.tools", 10), source: "live-https-probe" },
  });
  const expiringAlert = await runMonitor({
    baseline: { httpsChecks: [], tlsChecks: [check], dnsChecks: [] },
    env,
    now: fixedNow,
    clients: {
      stateStore: expiringStore,
      fetch: async () => { throw new Error("Certificate endpoint timeout"); },
      probeEchoTransport: async () => ({ pass: false, error: "timeout" }),
      sendEmail: async () => { sent++; },
      sendWebhook: async () => {},
    },
  });
  assert.equal(expiringAlert.status, "alert");
  assert.equal(expiringAlert.failedChecks, 1);
  assert.equal(expiringAlert.degradedChecks.length, 0);
  assert.match(expiringAlert.failures[0].reasons.join(" "), /expires in 10 days/);
  assert.equal(sent, 2);
});

test("TLS probe timeout replay still alerts on real certificate problems even when cache is fresh", async () => {
  const check = BASELINE_CONFIG.tlsChecks.find((item) => item.host === "www.stage5.tools");
  const cases = [
    ["expiring soon", websiteObservation("www.stage5.tools", 10), /Certificate expires in 10 days/],
    ["wrong CN", websiteObservation("www.stage5.tools", 80, { commonName: "wrong.example" }), /Certificate CN changed/],
    ["unrecognized issuer", websiteObservation("www.stage5.tools", 80, { issuer: "Unrecognized issuer" }), /Certificate issuer changed/],
    ["wrong host metadata", websiteObservation("www.stage5.tools", 80, { host: "wrong.example" }), /invalid or stale/],
  ];

  for (const [, observation, expectedReason] of cases) {
    const stateStore = createMemoryStateStore();
    await stateStore.putJson("tls:cert:v1:www.stage5.tools", {
      fetchedAt: fixedNow.toISOString(),
      certificate: { ...websiteObservation("www.stage5.tools", 80), source: "live-https-probe" },
    });
    let sent = 0;
    const report = await runMonitor({
      baseline: { httpsChecks: [], tlsChecks: [check], dnsChecks: [] },
      env: buildEnv(),
      now: fixedNow,
      clients: {
        stateStore,
        fetch: async () => { throw new Error("Certificate endpoint timeout"); },
        probeEchoTransport: async () => ({
          pass: true,
          statusCode: 200,
          body: JSON.stringify(observation),
        }),
        sendEmail: async () => { sent++; },
        sendWebhook: async () => {},
      },
    });
    assert.equal(report.status, "alert");
    assert.equal(report.failedChecks, 1);
    assert.equal(report.degradedChecks.length, 0);
    assert.match(report.failures[0].reasons.join(" "), expectedReason);
    assert.equal(sent, 1);
  }
});

test("15 consecutive transport-degraded runs open a monitor-path incident with one KV write per run", async () => {
  const baseStore = createMemoryStateStore();
  let kvPutCount = 0;
  const stateStore = {
    getJson: (key) => baseStore.getJson(key),
    async putJson(key, value) {
      kvPutCount += 1;
      return baseStore.putJson(key, value);
    },
  };
  const env = {
    ...buildEnv(),
    ALERT_OPEN_AFTER_CONSECUTIVE_FAILURES: "2",
  };
  const baseline = {
    httpsChecks: [{ name: "echo-healthz", url: "https://api.echo.stage5.tools/healthz" }],
    tlsChecks: [],
    dnsChecks: [],
  };
  const sentEmails = [];
  const degradedClients = {
    stateStore,
    fetch: async () => { throw new Error("timeout"); },
    probeEchoTransport: async () => ({ pass: true, statusCode: 200, headersMs: 420 }),
    sendEmail: async ({ env: mailEnv, payload, timeoutMs }) =>
      defaultSendEmail({
        env: mailEnv,
        payload,
        timeoutMs,
        fetchImpl: async (_url, init) => {
          const body = JSON.parse(init.body);
          sentEmails.push({
            subject: body.personalizations[0].subject,
            text: body.content[0].value,
          });
          return new Response("", { status: 202 });
        },
      }),
    sendWebhook: async () => ({ mocked: true }),
  };

  for (let run = 1; run <= 14; run += 1) {
    const putsBefore = kvPutCount;
    const report = await runMonitor({
      env,
      baseline,
      clients: degradedClients,
      now: new Date(fixedNow.getTime() + (run - 1) * 60_000),
    });
    assert.equal(report.status, "pass");
    assert.equal(report.failedChecks, 0);
    assert.equal(report.degradedChecks.length, 1);
    assert.equal(report.alertPolicy.shouldNotify, false);
    assert.equal(report.alertPolicy.nextState.consecutiveFailures, 0);
    assert.equal(report.alertPolicy.nextState.consecutiveTransportDegraded, run);
    assert.equal(kvPutCount - putsBefore, 1);
  }
  assert.equal(sentEmails.length, 0);

  // Run 15: persistence guard opens the incident immediately.
  const putsBefore15 = kvPutCount;
  const run15 = await runMonitor({
    env,
    baseline,
    clients: degradedClients,
    now: new Date(fixedNow.getTime() + 14 * 60_000),
  });
  assert.equal(run15.status, "alert");
  assert.equal(run15.failedChecks, 0);
  assert.equal(run15.degradedChecks.length, 1);
  assert.equal(run15.alertPolicy.shouldNotify, true);
  assert.equal(run15.alertPolicy.reason, "transport-degraded-incident-opened");
  assert.equal(run15.alertPolicy.nextState.incidentOpened, true);
  assert.equal(run15.alertPolicy.nextState.consecutiveFailures, 0);
  assert.equal(run15.alertPolicy.nextState.consecutiveTransportDegraded, 15);
  assert.equal(kvPutCount - putsBefore15, 1);
  assert.equal(sentEmails.length, 1);
  assert.match(
    sentEmails[0].subject,
    /monitor cannot reach api\.echo quickly from Cloudflare; fresh connections work/
  );
  assert.match(
    sentEmails[0].text,
    /monitor cannot reach api\.echo quickly from Cloudflare; fresh connections work/
  );

  // Run 16: ongoing degraded incident stays suppressed (deduped).
  const run16 = await runMonitor({
    env,
    baseline,
    clients: degradedClients,
    now: new Date(fixedNow.getTime() + 15 * 60_000),
  });
  assert.equal(run16.status, "alert");
  assert.equal(run16.alertPolicy.reason, "incident-ongoing-suppressed");
  assert.equal(run16.alertPolicy.shouldNotify, false);
  assert.equal(sentEmails.length, 1);

  // Run 17: healthy check recovers and resets the counter.
  const run17 = await runMonitor({
    env,
    baseline,
    clients: {
      ...degradedClients,
      fetch: async () => new Response("ok", { status: 200 }),
    },
    now: new Date(fixedNow.getTime() + 16 * 60_000),
  });
  assert.equal(run17.status, "pass");
  assert.equal(run17.alertPolicy.reason, "incident-recovered");
  assert.equal(run17.alertPolicy.shouldNotify, true);
  assert.equal(run17.alertPolicy.nextState.incidentOpened, false);
  assert.equal(run17.alertPolicy.nextState.consecutiveTransportDegraded, 0);
  assert.equal(sentEmails.length, 2);
});

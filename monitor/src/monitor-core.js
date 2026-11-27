import { BASELINE_CONFIG } from "../config/baseline.config.js";

const DNS_RESOLVERS = {
  cloudflare: {
    url: (host, type) =>
      `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(host)}&type=${encodeURIComponent(type)}`,
    headers: {
      accept: "application/dns-json",
    },
  },
  google: {
    url: (host, type) =>
      `https://dns.google/resolve?name=${encodeURIComponent(host)}&type=${encodeURIComponent(type)}`,
    headers: {},
  },
};

const MONITOR_STATE_KEY = "monitor:state:v1";
const CLOUDFLARE_IPV4_CACHE_KEY = "cloudflare:ips:v4";
const TLS_CERT_CACHE_KEY_PREFIX = "tls:cert:v1:";
const TLS_CERT_CACHE_DEFAULT_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const TLS_CERT_CACHE_ENTRY_TTL_SECONDS = 14 * 24 * 60 * 60;
const TLS_CERT_STALE_CACHE_DEFAULT_MAX_AGE_MS = TLS_CERT_CACHE_ENTRY_TTL_SECONDS * 1000;
const MAX_CONCURRENT_CHECKS = 5;
const REPLAY_TIMEOUT_DEFAULT_MS = 8000;
const RUN_REPLAY_DEADLINE_DEFAULT_MS = 40000;
const MIN_REPLAY_TIMEOUT_MS = 1000;
const TRANSPORT_DEGRADED_STATUS = "transport-degraded";
const TRANSPORT_DEGRADED_OPEN_AFTER_DEFAULT = 15;
const TRANSPORT_DEGRADED_SUBJECT_DETAIL =
  "monitor cannot reach api.echo quickly from Cloudflare; fresh connections work";
const TRUSTED_TLS_PROBE_ENDPOINT = "https://api.echo.stage5.tools/healthz/tls/probe";
const TRUSTED_TLS_PROBE_HOSTS = ["stage5.tools", "www.stage5.tools", "api.echo.stage5.tools"];

export async function runMonitor({
  env = {},
  baseline = BASELINE_CONFIG,
  clients = {},
  forceAlert = false,
  emitAlerts = true,
  persistState = true,
  now = new Date(),
} = {}) {
  const runStartedMs = Date.now();
  const nowDate = now instanceof Date ? now : new Date(now);
  const startedAt = nowDate.toISOString();

  const fetchImpl = clients.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required.");
  }

  const timeoutMs = Number(env.CHECK_TIMEOUT_MS || 15000);
  const dnsTimeoutMs = Number(env.DNS_TIMEOUT_MS || timeoutMs);
  const certTimeoutMs = Number(env.CERT_TIMEOUT_MS || timeoutMs);
  const replayTimeoutMaxMs = parsePositiveInt(env.REPLAY_TIMEOUT_MS, REPLAY_TIMEOUT_DEFAULT_MS);
  const runReplayDeadlineMs =
    runStartedMs +
    parseNonNegativeInt(env.RUN_REPLAY_DEADLINE_MS, RUN_REPLAY_DEADLINE_DEFAULT_MS);
  const minReplayTimeoutMs = Math.min(MIN_REPLAY_TIMEOUT_MS, replayTimeoutMaxMs);
  const reminderIntervalMs = Number(env.ALERT_REMINDER_INTERVAL_MS || 3600000);
  const openAfterConsecutiveFailures = parsePositiveInt(env.ALERT_OPEN_AFTER_CONSECUTIVE_FAILURES, 1);
  const openAfterConsecutiveTransportDegraded = parsePositiveInt(
    env.ALERT_OPEN_AFTER_CONSECUTIVE_TRANSPORT_DEGRADED,
    TRANSPORT_DEGRADED_OPEN_AFTER_DEFAULT
  );
  const sendPassAlerts = env.SEND_PASS_ALERTS === "1";

  const stateStore = clients.stateStore ?? createKvStateStore(env.MONITOR_STATE_KV);
  const previousState = await readMonitorState({ stateStore });

  const getCloudflareIpv4Cidrs =
    clients.getCloudflareIpv4Cidrs ??
    ((opts) =>
      defaultGetCloudflareIpv4Cidrs({
        ...opts,
        fetchImpl,
        stateStore,
        persistCache: persistState,
      }));

  const cloudflareIpv4Context = await resolveCloudflareIpv4Context({
    baseline,
    getCloudflareIpv4Cidrs,
    timeoutMs: dnsTimeoutMs,
    nowDate,
  });

  const resolveDns =
    clients.resolveDns ??
    ((opts) =>
      defaultResolveDns({
        ...opts,
        fetchImpl,
      }));

  const useDefaultGetCertificate = !clients.getCertificate;
  const getCertificate =
    clients.getCertificate ??
    ((opts) =>
      defaultGetCertificate({
        ...opts,
        fetchImpl,
        stateStore,
        persistCache: false,
      }));

  const sendWebhook =
    clients.sendWebhook ??
    ((opts) =>
      defaultSendWebhook({
        ...opts,
        fetchImpl,
      }));

  const sendEmail =
    clients.sendEmail ??
    ((opts) =>
      defaultSendEmail({
        ...opts,
        fetchImpl,
      }));

  // Cloudflare Workers permit six simultaneous outbound connections per
  // invocation. Each check owns at most one outbound operation at a time, so a
  // five-check budget leaves one slot of headroom while allowing unrelated
  // check families to make progress together during a partial outage.
  // Echo requests carry a per-run tag the API logs on arrival, so a timed-out
  // check can be matched against what the server actually received.
  const probeRunId = startedAt.replace(/[^0-9]/g, "").slice(0, 14);
  const probeIdFor = (check) =>
    isEchoTarget(check.url) ? `${probeRunId}:${check.name}` : null;
  const checkTasks = [
    ...(baseline.httpsChecks ?? []).map(
      (check) => () =>
        runHttpsCheck({ check, fetchImpl, timeoutMs, probeId: probeIdFor(check) })
    ),
    ...(baseline.tlsChecks ?? []).map(
      (check) => () =>
        runTlsCheck({
          check,
          getCertificate,
          timeoutMs: certTimeoutMs,
          nowDate,
          env,
          stateStore,
          persistCache: persistState && useDefaultGetCertificate,
        })
    ),
    ...(baseline.dnsChecks ?? []).map(
      (check) => () =>
        runDnsCheck({
          check,
          baseline,
          resolveDns,
          timeoutMs: dnsTimeoutMs,
          cloudflareIpv4Context,
          requireLiveCloudflareFeed: env.REQUIRE_CLOUDFLARE_FEED === "1",
        })
    ),
  ];
  const checks = await runWithConcurrency(checkTasks, MAX_CONCURRENT_CHECKS);
  const probeEchoTransportImpl = clients.probeEchoTransport || probeEchoTransport;

  // Replay each failed Echo HTTPS request and each timed-out TLS probe GET on
  // a brand-new TLS socket. A Worker-to-AWS handshake stall whose fresh-socket
  // replay passes is classified as transport-degraded (or verified live for TLS
  // probes) rather than a user-facing outage.
  const failedEchoEntries = checks
    .map((check, index) => ({ check, index }))
    .filter(({ check }) => check.category === "https" && !check.pass && isEchoTarget(check.target));

  const timedOutTlsProbeEntries = checks
    .map((check, index) => ({
      check,
      index,
      config:
        check.category === "tls"
          ? (baseline.tlsChecks ?? []).find((item) => item.host === check.target) || null
          : null,
    }))
    .filter(
      ({ check, config }) =>
        check.category === "tls" &&
        !check.pass &&
        isTimeoutReasons(check.reasons) &&
        Boolean(config?.certificateProbeEndpoint) &&
        isTrustedTlsProbe(config.host, config.certificateProbeEndpoint)
    );

  const computeReplayTimeoutMs = () => {
    const remainingMs = runReplayDeadlineMs - Date.now();
    if (remainingMs < minReplayTimeoutMs) {
      return null;
    }
    return Math.min(replayTimeoutMaxMs, remainingMs);
  };

  const replayTasks = [
    ...failedEchoEntries.map(({ check: failure, index }) => async () => {
      const checkConfig = (baseline.httpsChecks ?? []).find((item) => item.name === failure.name) || {};
      const expectedStatusMin = Number(checkConfig.expectedStatusMin ?? 200);
      const expectedStatusMax = Number(checkConfig.expectedStatusMax ?? 399);
      const replayTimeoutMs = computeReplayTimeoutMs();
      if (replayTimeoutMs === null) {
        return {
          target: failure.target,
          method: failure.method,
          ...(failure.probeId ? { probeId: `${failure.probeId}:replay` } : {}),
          transport: "tls_socket",
          pass: false,
          skipped: true,
          error: "replay skipped: run timeout budget exhausted",
        };
      }
      let diagnostic;
      try {
        diagnostic = await probeEchoTransportImpl({
          timeoutMs: replayTimeoutMs,
          url: failure.target,
          method: failure.method,
          headers: checkConfig.headers,
          body: typeof checkConfig.body === "string" ? checkConfig.body : undefined,
          expectedStatusMin,
          expectedStatusMax,
          ...(Array.isArray(checkConfig.expectBodyIncludes) && checkConfig.expectBodyIncludes.length > 0
            ? { expectBodyIncludes: checkConfig.expectBodyIncludes }
            : {}),
          probeId: failure.probeId ? `${failure.probeId}:replay` : null,
        });
      } catch (error) {
        // Auxiliary evidence must never prevent the original incident alert.
        diagnostic = {
          target: failure.target,
          transport: "tls_socket",
          pass: false,
          error: normalizeError(error),
        };
      }

      const hasBadPrimaryStatus =
        Number.isFinite(failure.statusCode) &&
        (failure.statusCode < expectedStatusMin || failure.statusCode > expectedStatusMax);
      const isRedirectReplayStatus =
        Number.isFinite(diagnostic?.statusCode) &&
        diagnostic.statusCode >= 300 &&
        diagnostic.statusCode <= 399;

      if (
        diagnostic?.pass === true &&
        !isRedirectReplayStatus &&
        !hasBadPrimaryStatus &&
        isTimeoutReasons(failure.reasons)
      ) {
        checks[index] = {
          ...failure,
          status: TRANSPORT_DEGRADED_STATUS,
        };
      }

      return stripDiagnosticBody(diagnostic);
    }),
    ...timedOutTlsProbeEntries.map(({ check: failure, index, config: checkConfig }) => async () => {
      const probeUrl = buildTrustedTlsProbeUrl(checkConfig.host, checkConfig.certificateProbeEndpoint);
      const replayTimeoutMs = computeReplayTimeoutMs();
      if (replayTimeoutMs === null) {
        return {
          target: probeUrl,
          method: "GET",
          probeId: `${probeRunId}:tls-${checkConfig.host}:replay`,
          transport: "tls_socket",
          pass: false,
          skipped: true,
          error: "replay skipped: run timeout budget exhausted",
        };
      }
      const replayStarted = Date.now();
      let diagnostic;
      try {
        diagnostic = await probeEchoTransportImpl({
          timeoutMs: replayTimeoutMs,
          url: probeUrl,
          method: "GET",
          headers: { accept: "application/json", "cache-control": "no-cache" },
          expectedStatusMin: 200,
          expectedStatusMax: 200,
          readBody: true,
          maxBodyBytes: 16384,
          probeId: `${probeRunId}:tls-${checkConfig.host}:replay`,
        });
      } catch (error) {
        diagnostic = {
          target: probeUrl,
          transport: "tls_socket",
          pass: false,
          error: normalizeError(error),
        };
      }

      if (diagnostic?.pass === true) {
        try {
          const cert = parseHttpsCertificatePayload({
            text: typeof diagnostic.body === "string" ? diagnostic.body : "",
            host: checkConfig.host,
            nowDate,
            source: "live-https-probe",
          });
          const replayLatencyMs = Number.isFinite(diagnostic.latencyMs)
            ? diagnostic.latencyMs
            : Date.now() - replayStarted;
          const evaluated = evaluateTlsCertificate({
            check: checkConfig,
            cert,
            nowDate,
            env,
            latencyMs: (failure.latencyMs || 0) + replayLatencyMs,
          });
          if (evaluated.pass) {
            if (persistState) {
              await writeCachedCertificate({
                stateStore,
                host: checkConfig.host,
                certificate: cert,
                nowDate,
              });
            }
            evaluated.warnings = [
              ...(evaluated.warnings || []),
              "Initial certificate probe timed out; verified on fresh TLS socket replay.",
            ];
          }
          checks[index] = evaluated;
        } catch (parseError) {
          // Probe responded 200 on the fresh socket but returned invalid/wrong-host
          // metadata; treat this as a real certificate/observer failure.
          checks[index] = {
            ...failure,
            pass: false,
            reasons: [...failure.reasons, normalizeError(parseError)],
          };
        }
      } else if (isTimeoutDiagnostic(diagnostic)) {
        const cachedCertificate = await readTlsFreshLiveCacheForFallback({
          stateStore,
          host: checkConfig.host,
          nowDate,
          env,
        });
        if (cachedCertificate) {
          const minDaysRemaining = Number(
            checkConfig.minDaysRemaining ?? baseline.minCertDaysRemaining ?? 21
          );
          const daysRemaining = daysUntil(cachedCertificate.notAfter, nowDate);
          const cachedReasons = [];
          if (daysRemaining < minDaysRemaining) {
            cachedReasons.push(
              `Cached certificate expires in ${daysRemaining} days (< ${minDaysRemaining}).`
            );
          }
          if (
            Array.isArray(checkConfig.expectedCommonNames) &&
            checkConfig.expectedCommonNames.length > 0 &&
            !checkConfig.expectedCommonNames.includes(cachedCertificate.commonName)
          ) {
            cachedReasons.push(
              `Cached certificate CN changed: got '${cachedCertificate.commonName}', expected one of [${checkConfig.expectedCommonNames.join(
                ", "
              )}].`
            );
          }
          if (
            Array.isArray(checkConfig.expectedIssuerContainsAny) &&
            checkConfig.expectedIssuerContainsAny.length > 0 &&
            !checkConfig.expectedIssuerContainsAny.some((token) =>
              cachedCertificate.issuer.includes(token)
            )
          ) {
            cachedReasons.push(
              `Cached certificate issuer changed: got '${cachedCertificate.issuer}', expected to include one of [${checkConfig.expectedIssuerContainsAny.join(
                ", "
              )}].`
            );
          }

          if (cachedReasons.length === 0) {
            const ageMinutes =
              Number.isFinite(cachedCertificate.cacheAgeMs) && cachedCertificate.cacheAgeMs >= 0
                ? Math.round(cachedCertificate.cacheAgeMs / 60000)
                : null;
            const ageText =
              ageMinutes === null
                ? "unknown age"
                : `${ageMinutes} minute${ageMinutes === 1 ? "" : "s"} old`;
            checks[index] = {
              ...failure,
              pass: false,
              status: TRANSPORT_DEGRADED_STATUS,
              source: "cached",
              commonName: cachedCertificate.commonName,
              issuer: cachedCertificate.issuer,
              notAfter: cachedCertificate.notAfter,
              daysRemaining,
              warnings: [
                ...(failure.warnings || []),
                `Certificate probe timed out on primary fetch and fresh TLS socket replay timed out; using cached certificate snapshot (${ageText}) from '${
                  cachedCertificate.cachedFromSource || "unknown"
                }' source (${daysRemaining} days remaining).`,
              ],
            };
          } else {
            checks[index] = {
              ...failure,
              pass: false,
              source: "cached",
              commonName: cachedCertificate.commonName,
              issuer: cachedCertificate.issuer,
              notAfter: cachedCertificate.notAfter,
              daysRemaining,
              reasons: [...failure.reasons, ...cachedReasons],
            };
          }
        }
      }

      return stripDiagnosticBody(diagnostic);
    }),
  ];

  const transportDiagnostics = await runWithConcurrency(replayTasks, MAX_CONCURRENT_CHECKS);
  const degradedChecks = checks.filter((item) => item.status === TRANSPORT_DEGRADED_STATUS);
  const failures = checks.filter((item) => !item.pass && item.status !== TRANSPORT_DEGRADED_STATUS);

  if (forceAlert) {
    failures.push({
      category: "forced",
      target: "manual",
      pass: false,
      reasons: ["FORCE_ALERT is enabled."],
    });
  }

  const alertPolicy = decideAlertPolicy({
    hasRealFailures: failures.length > 0,
    hasTransportDegraded: degradedChecks.length > 0,
    previousState,
    nowDate,
    reminderIntervalMs,
    openAfterConsecutiveFailures,
    openAfterConsecutiveTransportDegraded,
    forceAlert,
    sendPassAlerts,
    hasStateStore: Boolean(stateStore),
  });
  const status = alertPolicy.status;

  const report = {
    monitor: env.MONITOR_NAME || "stage5-tools-monitor",
    status,
    generatedAt: startedAt,
    totalChecks: checks.length,
    failedChecks: failures.length,
    checks,
    failures,
    degradedChecks,
    transportDiagnostics,
    notifications: [],
    alertPolicy,
    state: {
      previousStatus: previousState?.status || "unknown",
      currentStatus: status,
      persisted: false,
    },
    cloudflareIpv4Source: {
      source: cloudflareIpv4Context.source,
      cidrCount: cloudflareIpv4Context.cidrs.length,
      warning: cloudflareIpv4Context.warning,
    },
  };

  if (emitAlerts && alertPolicy.shouldNotify) {
    const payload = buildAlertPayload(report);
    const notifications = await dispatchAlerts({ env, payload, sendWebhook, sendEmail, timeoutMs });
    report.notifications = notifications;
  }

  report.alertPolicy = finalizeAlertPolicyAfterNotification({
    alertPolicy: report.alertPolicy,
    emitAlerts,
    notifications: report.notifications,
    nowIso: startedAt,
  });

  // Keep the latest failure accessible to the next management run even after
  // recovery, using the existing bounded state write rather than another feed.
  const previousEchoEvidence = previousState?.echoFailureEvidence;
  const previousEchoAt = Date.parse(previousEchoEvidence?.capturedAt || "");
  const timedOutTlsTargets = new Set(timedOutTlsProbeEntries.map(({ check }) => check.target));
  const hasEchoReplayEvidence = failedEchoEntries.length > 0 || timedOutTlsProbeEntries.length > 0;
  report.alertPolicy.nextState.echoFailureEvidence = hasEchoReplayEvidence
    ? {
        capturedAt: startedAt,
        checks: checks.filter(
          (check) =>
            check.target?.startsWith("https://api.echo.stage5.tools/") ||
            (check.category === "tls" && timedOutTlsTargets.has(check.target))
        ),
        transportDiagnostics,
      }
    : Number.isFinite(previousEchoAt) && nowDate.getTime() - previousEchoAt < 7 * 86400000
      ? previousEchoEvidence
      : null;

  if (persistState && stateStore) {
    try {
      await stateStore.putJson(MONITOR_STATE_KEY, report.alertPolicy.nextState);
      report.state.persisted = true;
    } catch (error) {
      report.state.persisted = false;
      report.state.persistError = normalizeError(error);
    }
  }

  return report;
}

const ECHO_HOST = "api.echo.stage5.tools";
const PROBE_HEADER = "x-stage5-monitor-probe";

function isEchoTarget(url) {
  try {
    return new URL(url).hostname === ECHO_HOST;
  } catch {
    return false;
  }
}

async function runHttpsCheck({ check, fetchImpl, timeoutMs, probeId = null }) {
  const started = Date.now();
  const startedAt = new Date(started).toISOString();
  const method = String(check.method || "GET").toUpperCase();
  const controller = new AbortController();
  let response;
  let reader;
  let phase = "response_headers";
  let headersMs = null;
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("timeout");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  const releaseBody = () => {
    // Cleanup must not itself extend a timed-out check.
    const pending = reader ? reader.cancel() : response?.body?.cancel();
    pending?.catch(() => {});
  };
  try {
    const result = await Promise.race([
      deadline,
      (async () => {
        const requestInit = {
          method,
          redirect: "follow",
          headers: { ...(check.headers || {}), ...(probeId ? { [PROBE_HEADER]: probeId } : {}) },
          signal: controller.signal,
        };
        if (typeof check.body === "string") requestInit.body = check.body;
        response = await fetchImpl(check.url, requestInit);
        if (controller.signal.aborted) {
          releaseBody();
          throw controller.signal.reason;
        }
        headersMs = Date.now() - started;
        const min = Number(check.expectedStatusMin ?? 200);
        const max = Number(check.expectedStatusMax ?? 399);
        const reasons = [];
        if (response.status < min || response.status > max) {
          reasons.push(`HTTP status ${response.status} outside expected range ${min}-${max}.`);
        }
        if (Array.isArray(check.expectBodyIncludes) && check.expectBodyIncludes.length > 0) {
          phase = "response_body";
          let bodyText = "";
          let bytes = 0;
          const decoder = new TextDecoder();
          reader = response.body?.getReader();
          while (reader) {
            const chunk = await reader.read();
            if (controller.signal.aborted) throw controller.signal.reason;
            if (chunk.done) break;
            bytes += chunk.value.byteLength;
            if (bytes > 65536) throw new Error("HTTP check body exceeds 64 KiB limit");
            bodyText += decoder.decode(chunk.value, { stream: true });
          }
          bodyText += decoder.decode();
          const missing = check.expectBodyIncludes.filter((token) => !bodyText.includes(token));
          if (missing.length) reasons.push(`HTTP body missing expected token(s): ${missing.join(", ")}.`);
        }
        phase = "complete";
        return { pass: reasons.length === 0, reasons, statusCode: response.status };
      })(),
    ]);
    return {
      category: "https", target: check.url, name: check.name, method,
      ...(probeId ? { probeId } : {}),
      startedAt, phase, headersMs, latencyMs: Date.now() - started, ...result,
    };
  } catch (error) {
    return {
      category: "https", target: check.url, name: check.name, method,
      ...(probeId ? { probeId } : {}),
      startedAt, phase, headersMs, statusCode: response?.status,
      pass: false, latencyMs: Date.now() - started, reasons: [normalizeError(error)],
    };
  } finally {
    clearTimeout(timer);
    releaseBody();
    controller.abort();
  }
}

// Fresh-socket transport replay to api.echo.stage5.tools with full TLS
// certificate validation. Used to distinguish Worker-to-AWS handshake stalls
// from real server failures on Echo HTTPS checks and TLS probe GETs.
export async function probeEchoTransport({
  timeoutMs = 8000, connect,
  url = `https://${ECHO_HOST}/healthz`, method = "GET", headers = {}, body,
  expectedStatusMin = 200, expectedStatusMax = 200, probeId = null,
  readBody = false, maxBodyBytes = 65536, expectBodyIncludes = null,
} = {}) {
  const started = Date.now();
  const target = new URL(url);
  if (target.hostname !== ECHO_HOST) throw new Error(`Transport probe is limited to ${ECHO_HOST}.`);
  const shouldReadBody = Boolean(
    readBody || (Array.isArray(expectBodyIncludes) && expectBodyIncludes.length > 0)
  );
  const requestHeaders = {
    Host: ECHO_HOST, Connection: "close", "User-Agent": "stage5-monitor-diagnostic",
    ...(shouldReadBody ? { "Accept-Encoding": "identity" } : {}),
    ...headers,
    ...(probeId ? { [PROBE_HEADER]: probeId } : {}),
    ...(typeof body === "string" ? { "Content-Length": String(new TextEncoder().encode(body).byteLength) } : {}),
  };
  const request = `${String(method).toUpperCase()} ${target.pathname}${target.search} HTTP/1.1\r\n` +
    Object.entries(requestHeaders).map(([name, value]) => `${name}: ${value}\r\n`).join("") +
    "\r\n" + (typeof body === "string" ? body : "");
  const evidence = {
    target: url, method: String(method).toUpperCase(),
    ...(probeId ? { probeId } : {}),
    transport: "tls_socket", startedAt: new Date(started).toISOString(),
    phase: "tcp_connect", tcpConnectMs: null, tlsConnectMs: null,
    headersMs: null, statusCode: null,
  };
  let socket;
  let timer;
  let settled = false;
  const finish = (resolve, error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    try { socket?.destroy(); } catch { /* Evidence must still settle. */ }
    resolve({ ...evidence, latencyMs: Date.now() - started,
      pass: !error && evidence.statusCode >= expectedStatusMin && evidence.statusCode <= expectedStatusMax,
      ...(error ? { error: normalizeError(error) } : {}) });
  };
  return new Promise((resolve) => {
    timer = setTimeout(() => finish(resolve, new Error("timeout")), timeoutMs);
    (async () => {
      const open = connect || (await import("node:tls")).connect;
      if (settled) return;
      socket = open({ host: ECHO_HOST, port: 443,
        servername: ECHO_HOST, rejectUnauthorized: true });
      const headerChunks = [];
      let headerBytes = 0;
      let headersParsed = false;
      let isChunked = false;
      let contentLength = null;
      const bodyChunks = [];
      let bodyBytes = 0;
      const completeWithBody = (bodyBuffer) => {
        const bodyText = new TextDecoder().decode(bodyBuffer);
        if (readBody) {
          evidence.body = bodyText;
        }
        if (Array.isArray(expectBodyIncludes) && expectBodyIncludes.length > 0) {
          const missing = expectBodyIncludes.filter((token) => !bodyText.includes(token));
          if (missing.length > 0) {
            evidence.phase = "response_body";
            return finish(
              resolve,
              new Error(`HTTP body missing expected token(s): ${missing.join(", ")}.`)
            );
          }
        }
        evidence.phase = "complete";
        finish(resolve);
      };
      const processBodyData = () => {
        if (isChunked) {
          if (bodyBytes > maxBodyBytes * 2 + 4096) {
            return finish(resolve, new Error(`HTTP diagnostic body exceeds ${maxBodyBytes} byte limit`));
          }
          try {
            const decoded = decodeChunkedBody(Buffer.concat(bodyChunks, bodyBytes), maxBodyBytes);
            if (decoded.done) {
              return completeWithBody(decoded.body);
            }
          } catch (error) {
            return finish(resolve, error);
          }
          return;
        }
        if (contentLength !== null) {
          if (bodyBytes >= contentLength) {
            const fullBody = Buffer.concat(bodyChunks, bodyBytes).subarray(0, contentLength);
            return completeWithBody(fullBody);
          }
          return;
        }
        if (bodyBytes > maxBodyBytes) {
          return finish(resolve, new Error(`HTTP diagnostic body exceeds ${maxBodyBytes} byte limit`));
        }
      };
      socket.once("connect", () => {
        if (settled) return;
        evidence.tcpConnectMs = Date.now() - started;
        evidence.phase = "tls_handshake";
      });
      socket.once("secureConnect", () => {
        if (settled) return;
        evidence.tlsConnectMs = Date.now() - started;
        evidence.phase = "response_headers";
        try {
          socket.write(request);
        } catch (error) {
          finish(resolve, error);
        }
      });
      socket.on("data", (chunk) => {
        if (settled) return;
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        if (!headersParsed) {
          headerChunks.push(buf);
          headerBytes += buf.length;
          const combined = Buffer.concat(headerChunks, headerBytes);
          const headerEnd = combined.indexOf("\r\n\r\n", 0, "latin1");
          if (headerEnd === -1) {
            if (headerBytes > 16384) {
              return finish(resolve, new Error("HTTP diagnostic headers too large"));
            }
            return;
          }
          if (headerEnd > 16384) {
            return finish(resolve, new Error("HTTP diagnostic headers too large"));
          }
          const parsed = parseHttpResponseHeaders(combined.subarray(0, headerEnd).toString("latin1"));
          if (!parsed) return finish(resolve, new Error("Invalid HTTP diagnostic response"));
          headersParsed = true;
          evidence.statusCode = parsed.statusCode;
          evidence.headersMs = Date.now() - started;
          if (
            !shouldReadBody ||
            evidence.statusCode < expectedStatusMin ||
            evidence.statusCode > expectedStatusMax
          ) {
            evidence.phase = "complete";
            return finish(resolve);
          }
          evidence.phase = "response_body";
          isChunked = String(parsed.headers["transfer-encoding"] || "")
            .toLowerCase()
            .split(",")
            .some((token) => token.trim() === "chunked");
          const rawContentLength = parsed.headers["content-length"];
          if (!isChunked && rawContentLength !== undefined) {
            const trimmedLength = rawContentLength.trim();
            if (!/^\d+$/.test(trimmedLength)) {
              return finish(resolve, new Error("Invalid HTTP Content-Length header"));
            }
            contentLength = Number(trimmedLength);
            if (!Number.isSafeInteger(contentLength) || contentLength > maxBodyBytes) {
              return finish(
                resolve,
                new Error(`HTTP diagnostic body exceeds ${maxBodyBytes} byte limit`)
              );
            }
          }
          const rest = combined.subarray(headerEnd + 4);
          if (rest.length > 0) {
            bodyChunks.push(rest);
            bodyBytes += rest.length;
          }
          processBodyData();
          return;
        }
        bodyChunks.push(buf);
        bodyBytes += buf.length;
        processBodyData();
      });
      socket.once("error", (error) => finish(resolve, error));
      socket.once("end", () => {
        if (settled) return;
        if (!headersParsed) {
          return finish(resolve, new Error("Connection ended before response headers"));
        }
        if (shouldReadBody && !isChunked && contentLength === null) {
          return completeWithBody(Buffer.concat(bodyChunks, bodyBytes));
        }
        return finish(resolve, new Error("Connection ended before response body completed"));
      });
      socket.once("close", () => {
        if (settled) return;
        if (!headersParsed) {
          return finish(resolve, new Error("Connection closed before response headers"));
        }
        return finish(resolve, new Error("Connection closed before response body completed"));
      });
    })().catch((error) => finish(resolve, error));
  });
}

function parseHttpResponseHeaders(headerText) {
  const lines = headerText.split("\r\n");
  const statusLine = lines[0] || "";
  const match = /^HTTP\/1\.[01] (\d{3})(?: |$)/.exec(statusLine);
  if (!match) {
    return null;
  }
  const headers = {};
  for (let i = 1; i < lines.length; i += 1) {
    const colonIndex = lines[i].indexOf(":");
    if (colonIndex <= 0) continue;
    const key = lines[i].slice(0, colonIndex).trim().toLowerCase();
    const value = lines[i].slice(colonIndex + 1).trim();
    headers[key] = headers[key] ? `${headers[key]}, ${value}` : value;
  }
  return { statusCode: Number(match[1]), headers };
}

function decodeChunkedBody(buffer, maxBodyBytes) {
  const chunks = [];
  let offset = 0;
  let totalBytes = 0;
  while (true) {
    const lineEnd = buffer.indexOf("\r\n", offset, "latin1");
    if (lineEnd === -1) {
      return { done: false };
    }
    const sizeLine = buffer.subarray(offset, lineEnd).toString("latin1").split(";")[0].trim();
    if (!/^[0-9a-fA-F]+$/.test(sizeLine)) {
      throw new Error("Invalid HTTP chunk size");
    }
    const chunkSize = Number.parseInt(sizeLine, 16);
    if (!Number.isSafeInteger(chunkSize) || chunkSize < 0) {
      throw new Error("Invalid HTTP chunk size");
    }
    offset = lineEnd + 2;
    if (chunkSize === 0) {
      if (buffer.length < offset + 2) {
        return { done: false };
      }
      if (buffer[offset] === 0x0d && buffer[offset + 1] === 0x0a) {
        return { done: true, body: Buffer.concat(chunks, totalBytes) };
      }
      const trailerEnd = buffer.indexOf("\r\n\r\n", offset, "latin1");
      if (trailerEnd === -1) {
        return { done: false };
      }
      return { done: true, body: Buffer.concat(chunks, totalBytes) };
    }
    totalBytes += chunkSize;
    if (totalBytes > maxBodyBytes) {
      throw new Error(`HTTP diagnostic body exceeds ${maxBodyBytes} byte limit`);
    }
    if (buffer.length < offset + chunkSize + 2) {
      return { done: false };
    }
    if (buffer[offset + chunkSize] !== 0x0d || buffer[offset + chunkSize + 1] !== 0x0a) {
      throw new Error("Invalid HTTP chunk terminator");
    }
    chunks.push(buffer.subarray(offset, offset + chunkSize));
    offset += chunkSize + 2;
  }
}

function stripDiagnosticBody(diagnostic) {
  if (!diagnostic || typeof diagnostic !== "object" || !("body" in diagnostic)) {
    return diagnostic;
  }
  const { body: _ignoredBody, ...rest } = diagnostic;
  return rest;
}

function isTimeoutText(value) {
  return /timeout|timed out/i.test(String(value || ""));
}

function isTimeoutReasons(reasons) {
  return Array.isArray(reasons) && reasons.length > 0 && reasons.every((reason) => isTimeoutText(reason));
}

function isTimeoutDiagnostic(diagnostic) {
  if (!diagnostic || diagnostic.pass === true || diagnostic.skipped === true) {
    return false;
  }
  if (diagnostic.statusCode !== null && diagnostic.statusCode !== undefined) {
    return false;
  }
  return isTimeoutText(diagnostic.error);
}

function isTrustedTlsProbe(host, certificateProbeEndpoint) {
  if (!TRUSTED_TLS_PROBE_HOSTS.includes(host)) {
    return false;
  }
  try {
    return new URL(certificateProbeEndpoint).href === TRUSTED_TLS_PROBE_ENDPOINT;
  } catch {
    return false;
  }
}

function buildTrustedTlsProbeUrl(host, certificateProbeEndpoint) {
  if (!isTrustedTlsProbe(host, certificateProbeEndpoint)) {
    throw new Error("Unsupported certificate probe endpoint or host.");
  }
  const url = new URL(certificateProbeEndpoint);
  url.searchParams.set("host", host);
  return url.href;
}

async function runWithConcurrency(tasks, concurrency) {
  if (tasks.length === 0) {
    return [];
  }

  const results = new Array(tasks.length);
  let nextIndex = 0;
  const workerCount = Math.min(concurrency, tasks.length);

  async function runWorker() {
    while (nextIndex < tasks.length) {
      const currentIndex = nextIndex;
      nextIndex += 1;
      results[currentIndex] = await tasks[currentIndex]();
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return results;
}

async function runTlsCheck({
  check,
  getCertificate,
  timeoutMs,
  nowDate,
  env,
  stateStore = null,
  persistCache = false,
}) {
  const started = Date.now();

  try {
    const certEnv = check.certSource ? { ...env, TLS_CERT_SOURCE: check.certSource } : env;
    const cert = await getCertificate({
      host: check.host,
      timeoutMs,
      nowDate,
      env: certEnv,
      certificateEndpoint: check.certificateEndpoint,
      certificateProbeEndpoint: check.certificateProbeEndpoint,
    });

    const evaluated = evaluateTlsCertificate({
      check,
      cert,
      nowDate,
      env,
      latencyMs: Date.now() - started,
    });

    if (evaluated.pass && persistCache && cert?.source !== "cached") {
      await writeCachedCertificate({
        stateStore,
        host: check.host,
        certificate: cert,
        nowDate,
      });
    }

    return evaluated;
  } catch (error) {
    return {
      category: "tls",
      target: check.host,
      pass: false,
      latencyMs: Date.now() - started,
      reasons: [normalizeError(error)],
    };
  }
}

function evaluateTlsCertificate({ check, cert, nowDate, env, latencyMs }) {
  const reasons = [];
  const warnings = [];
  const minDaysRemaining = Number(check.minDaysRemaining ?? 21);
  const daysRemaining = daysUntil(cert.notAfter, nowDate);

  if (cert.source === "cached") {
    const ageMinutes =
      Number.isFinite(cert.cacheAgeMs) && cert.cacheAgeMs >= 0
        ? Math.round(cert.cacheAgeMs / 60000)
        : null;
    const ageText =
      ageMinutes === null ? "unknown age" : `${ageMinutes} minute${ageMinutes === 1 ? "" : "s"} old`;
    warnings.push(
      `Using ${cert.stale ? "stale " : ""}cached certificate snapshot (${ageText}) from '${
        cert.cachedFromSource || "unknown"
      }' source because fresh certificate retrieval was unavailable or deferred this run.`
    );
  }

  if (daysRemaining < minDaysRemaining) {
    reasons.push(`Certificate expires in ${daysRemaining} days (< ${minDaysRemaining}).`);
  }

  const canCheckIdentityDrift =
    cert.source === "live-tls-socket" || cert.source === "live-https-endpoint" ||
    cert.source === "live-https-probe" ||
    env.ALLOW_NONLIVE_TLS_IDENTITY_CHECK === "1";
  if (!canCheckIdentityDrift) {
    warnings.push(
      `Skipped CN/issuer drift check because cert source is '${cert.source || "unknown"}' (not live socket).`
    );
    if (cert.fallbackReason) {
      warnings.push(`Live TLS source unavailable: ${cert.fallbackReason}`);
    }
  } else {
    if (
      Array.isArray(check.expectedCommonNames) &&
      check.expectedCommonNames.length > 0 &&
      !check.expectedCommonNames.includes(cert.commonName)
    ) {
      reasons.push(
        `Certificate CN changed: got '${cert.commonName}', expected one of [${check.expectedCommonNames.join(
          ", "
        )}].`
      );
    }

    if (
      Array.isArray(check.expectedIssuerContainsAny) &&
      check.expectedIssuerContainsAny.length > 0 &&
      !check.expectedIssuerContainsAny.some((token) => cert.issuer.includes(token))
    ) {
      reasons.push(
        `Certificate issuer changed: got '${cert.issuer}', expected to include one of [${check.expectedIssuerContainsAny.join(
          ", "
        )}].`
      );
    }
  }

  return {
    category: "tls",
    target: check.host,
    pass: reasons.length === 0,
    source: cert.source || "unknown",
    commonName: cert.commonName,
    issuer: cert.issuer,
    notAfter: cert.notAfter,
    daysRemaining,
    latencyMs,
    warnings,
    reasons,
  };
}

async function runDnsCheck({
  check,
  baseline,
  resolveDns,
  timeoutMs,
  cloudflareIpv4Context,
  requireLiveCloudflareFeed,
}) {
  const started = Date.now();
  const resolvers = baseline.dnsResolvers ?? ["cloudflare", "google"];
  const answersByResolver = {};
  const reasons = [];
  const warnings = [];
  const normalizeAnswer = (answer) =>
    String(check.type).toUpperCase() === "CNAME"
      ? String(answer).trim().toLowerCase().replace(/\.$/, "")
      : answer;

  for (const resolverName of resolvers) {
    try {
      const answers = await resolveDns({
        host: check.host,
        type: check.type || "A",
        resolverName,
        timeoutMs,
      });
      answersByResolver[resolverName] = unique(answers.map(normalizeAnswer));
    } catch (error) {
      answersByResolver[resolverName] = [];
      reasons.push(`${resolverName} resolver failed: ${normalizeError(error)}`);
    }
  }

  const mergedAnswers = unique(Object.values(answersByResolver).flat());

  if (mergedAnswers.length === 0) {
    reasons.push("No DNS answers received.");
  }

  if (Array.isArray(check.mustInclude) && check.mustInclude.length > 0) {
    const missing = check.mustInclude.filter((answer) => !mergedAnswers.includes(normalizeAnswer(answer)));
    if (missing.length > 0) {
      reasons.push(`Missing required DNS answer(s): ${missing.join(", ")}.`);
    }
  }

  const blocked = Array.isArray(baseline.blockedAnswers) ? baseline.blockedAnswers : [];
  const blockedHits = mergedAnswers.filter((ip) => blocked.includes(ip));
  if (blockedHits.length > 0) {
    reasons.push(`Blocked parked IP answer detected: ${blockedHits.join(", ")}.`);
  }

  const cidrRequirement = resolveCidrRequirement({
    check,
    cloudflareIpv4Context,
    requireLiveCloudflareFeed,
  });

  if (cidrRequirement.warning) {
    warnings.push(cidrRequirement.warning);
  }

  if (cidrRequirement.enforce && cidrRequirement.cidrs.length === 0) {
    reasons.push("DNS CIDR validation is configured but no allowed CIDRs were available.");
  }

  if (cidrRequirement.enforce && cidrRequirement.cidrs.length > 0) {
    const outside = mergedAnswers.filter((ip) => !isAnyCidrMatch(ip, cidrRequirement.cidrs));
    if (outside.length > 0) {
      reasons.push(`DNS answer(s) outside allowed CIDRs (${cidrRequirement.source}): ${outside.join(", ")}.`);
    }
  }

  return {
    category: "dns",
    target: check.host,
    pass: reasons.length === 0,
    recordType: check.type || "A",
    answersByResolver,
    mergedAnswers,
    cidrSource: cidrRequirement.source,
    allowedCidrCount: cidrRequirement.cidrs.length,
    latencyMs: Date.now() - started,
    warnings,
    reasons,
  };
}

function resolveCidrRequirement({ check, cloudflareIpv4Context, requireLiveCloudflareFeed }) {
  if (check.requireAllAnswersInCloudflareIpv4Feed) {
    if (cloudflareIpv4Context.cidrs.length > 0) {
      return {
        enforce: true,
        source: cloudflareIpv4Context.source,
        cidrs: cloudflareIpv4Context.cidrs,
        warning: cloudflareIpv4Context.warning || null,
      };
    }

    if (Array.isArray(check.fallbackCidrs) && check.fallbackCidrs.length > 0) {
      if (requireLiveCloudflareFeed) {
        return {
          enforce: true,
          source: "cloudflare-feed-required",
          cidrs: [],
          warning: "Cloudflare IP feed unavailable and REQUIRE_CLOUDFLARE_FEED=1; failing closed.",
        };
      }

      return {
        enforce: true,
        source: "fallback-static-cidrs",
        cidrs: check.fallbackCidrs,
        warning: "Cloudflare IP feed unavailable, using fallback static CIDRs.",
      };
    }

    return {
      enforce: true,
      source: "missing-cidr-source",
      cidrs: [],
      warning: "Cloudflare IP feed unavailable and no fallback CIDRs configured.",
    };
  }

  if (Array.isArray(check.requireAllAnswersInCidrs) && check.requireAllAnswersInCidrs.length > 0) {
    return {
      enforce: true,
      source: "static-cidrs",
      cidrs: check.requireAllAnswersInCidrs,
      warning: null,
    };
  }

  return {
    enforce: false,
    source: "none",
    cidrs: [],
    warning: null,
  };
}

function decideAlertPolicy({
  hasRealFailures,
  hasTransportDegraded,
  previousState,
  nowDate,
  reminderIntervalMs,
  openAfterConsecutiveFailures,
  openAfterConsecutiveTransportDegraded = TRANSPORT_DEGRADED_OPEN_AFTER_DEFAULT,
  forceAlert,
  sendPassAlerts,
  hasStateStore,
}) {
  const nowIso = nowDate.toISOString();
  const previousStatus = previousState?.status || "unknown";
  const previousConsecutiveTransportDegraded = Number(
    previousState?.consecutiveTransportDegraded || 0
  );
  const previousIncidentOpened = Boolean(
    previousState?.incidentOpened ??
      (previousStatus === "alert" && String(previousState?.lastIncidentOpenedAt || "").trim())
  );
  const previousIncidentKind =
    previousState?.incidentKind || (previousIncidentOpened ? "failure" : null);
  const previousUnhealthy =
    previousStatus === "alert" || previousIncidentOpened || previousConsecutiveTransportDegraded > 0;
  const previousConsecutiveFailures = previousUnhealthy
    ? Number(previousState?.consecutiveFailures || 0)
    : 0;
  const isCleanPass = !hasRealFailures && !hasTransportDegraded;
  const currentConsecutiveFailures = isCleanPass
    ? 0
    : hasRealFailures
      ? previousConsecutiveFailures + 1
      : previousConsecutiveFailures;
  const currentConsecutiveTransportDegraded = isCleanPass
    ? 0
    : hasTransportDegraded
      ? previousConsecutiveTransportDegraded + 1
      : previousConsecutiveTransportDegraded;
  const transportDegradedPersistent =
    !hasRealFailures &&
    hasTransportDegraded &&
    currentConsecutiveTransportDegraded >= openAfterConsecutiveTransportDegraded;
  const keepOpenIncidentOnDegraded = previousIncidentOpened && hasTransportDegraded;
  const status =
    hasRealFailures || transportDegradedPersistent || keepOpenIncidentOnDegraded
      ? "alert"
      : "pass";
  const incidentKind = hasRealFailures
    ? "failure"
    : previousIncidentOpened
      ? previousIncidentKind
      : transportDegradedPersistent
        ? TRANSPORT_DEGRADED_STATUS
        : null;
  const lastAlertAtMs = parseDate(previousState?.lastAlertAt);
  let shouldNotify = false;
  let reason = "pass-suppressed";

  if (status === "alert") {
    if (forceAlert) {
      shouldNotify = true;
      reason = "forced-alert";
    } else if (!hasStateStore) {
      shouldNotify = true;
      reason = transportDegradedPersistent
        ? "transport-degraded-incident-opened"
        : "alert-no-kv-dedupe-disabled";
    } else if (!previousIncidentOpened && transportDegradedPersistent) {
      shouldNotify = true;
      reason = "transport-degraded-incident-opened";
    } else if (!previousIncidentOpened && currentConsecutiveFailures >= openAfterConsecutiveFailures) {
      shouldNotify = true;
      reason = "incident-opened";
    } else if (!previousIncidentOpened) {
      shouldNotify = false;
      reason = "incident-opening-pending";
    } else if (
      previousIncidentKind === TRANSPORT_DEGRADED_STATUS &&
      hasRealFailures &&
      currentConsecutiveFailures >= openAfterConsecutiveFailures
    ) {
      shouldNotify = true;
      reason = "incident-escalated";
    } else if (lastAlertAtMs && nowDate.getTime() - lastAlertAtMs >= reminderIntervalMs) {
      shouldNotify = true;
      reason = "incident-reminder";
    } else {
      shouldNotify = false;
      reason = "incident-ongoing-suppressed";
    }
  } else if (!hasStateStore) {
    shouldNotify = sendPassAlerts;
    reason = sendPassAlerts ? "pass-heartbeat-no-kv" : "pass-no-kv";
  } else if (previousIncidentOpened && isCleanPass) {
    shouldNotify = true;
    reason = "incident-recovered";
  } else if (previousStatus === "alert" && isCleanPass) {
    shouldNotify = false;
    reason = "incident-recovered-suppressed-unopened";
  } else if (sendPassAlerts) {
    shouldNotify = true;
    reason = "pass-heartbeat";
  } else {
    shouldNotify = false;
    reason = "pass-suppressed";
  }

  const nextState = {
    status,
    updatedAt: nowIso,
    lastAlertAt: previousState?.lastAlertAt || null,
    lastIncidentOpenedAt: previousState?.lastIncidentOpenedAt || null,
    lastIncidentRecoveredAt: previousState?.lastIncidentRecoveredAt || null,
    lastReminderAt: previousState?.lastReminderAt || null,
    consecutiveFailures: currentConsecutiveFailures,
    consecutiveTransportDegraded: currentConsecutiveTransportDegraded,
    incidentOpened: previousIncidentOpened,
    incidentKind: previousIncidentOpened ? previousIncidentKind : null,
    lastPolicyReason: reason,
  };

  return {
    status,
    shouldNotify,
    reason,
    incidentKind,
    transportDegradedPersistent,
    consecutiveTransportDegraded: currentConsecutiveTransportDegraded,
    openAfterConsecutiveTransportDegraded,
    previousStatus,
    previousIncidentOpened,
    reminderIntervalMs,
    openAfterConsecutiveFailures,
    nextState,
  };
}

function finalizeAlertPolicyAfterNotification({ alertPolicy, emitAlerts, notifications, nowIso }) {
  const delivery = summarizeNotificationDelivery(notifications);
  const shouldAttempt = Boolean(alertPolicy.shouldNotify && emitAlerts);
  const deliverySucceeded = shouldAttempt && delivery.sent;
  const nextState = { ...alertPolicy.nextState };

  if (deliverySucceeded) {
    applySuccessfulNotificationStateUpdate({
      nextState,
      alertPolicy,
      nowIso,
    });
  }

  return {
    ...alertPolicy,
    nextState,
    notificationDelivery: {
      attempted: shouldAttempt && delivery.attempted,
      attemptedCount: shouldAttempt ? delivery.attemptedCount : 0,
      sent: deliverySucceeded,
      sentCount: shouldAttempt ? delivery.sentCount : 0,
      failed: shouldAttempt && !delivery.sent,
      skipped: alertPolicy.shouldNotify && !emitAlerts,
    },
  };
}

function summarizeNotificationDelivery(notifications) {
  const list = Array.isArray(notifications) ? notifications : [];
  const attemptedCount = list.length;
  const sentCount = list.filter((item) => item?.sent === true).length;

  return {
    attempted: attemptedCount > 0,
    attemptedCount,
    sent: sentCount > 0,
    sentCount,
  };
}

function applySuccessfulNotificationStateUpdate({ nextState, alertPolicy, nowIso }) {
  nextState.lastAlertAt = nowIso;

  if (alertPolicy.reason === "incident-reminder") {
    nextState.lastReminderAt = nowIso;
  }

  if (
    (alertPolicy.reason === "incident-opened" ||
      alertPolicy.reason === "transport-degraded-incident-opened" ||
      alertPolicy.reason === "forced-alert" ||
      alertPolicy.reason === "alert-no-kv-dedupe-disabled") &&
    nextState.status === "alert" &&
    !alertPolicy.previousIncidentOpened
  ) {
    nextState.incidentOpened = true;
    nextState.incidentKind = alertPolicy.incidentKind || "failure";
    nextState.lastIncidentOpenedAt = nowIso;
  }

  if (
    alertPolicy.reason === "incident-escalated" &&
    nextState.status === "alert" &&
    alertPolicy.previousIncidentOpened
  ) {
    nextState.incidentKind = "failure";
  }

  if (alertPolicy.reason === "incident-recovered" && alertPolicy.previousIncidentOpened) {
    nextState.incidentOpened = false;
    nextState.incidentKind = null;
    nextState.lastIncidentRecoveredAt = nowIso;
  }
}

async function dispatchAlerts({ env, payload, sendWebhook, sendEmail, timeoutMs }) {
  const notifications = [];
  const jobs = [];

  if (env.ALERT_WEBHOOK_URL) {
    jobs.push(
      sendWebhook({ env, payload, timeoutMs })
        .then((result) => {
          notifications.push({ channel: "webhook", sent: true, result });
        })
        .catch((error) => {
          notifications.push({ channel: "webhook", sent: false, error: normalizeError(error) });
        })
    );
  }

  if (canSendEmail(env)) {
    jobs.push(
      sendEmail({ env, payload, timeoutMs })
        .then((result) => {
          notifications.push({ channel: "email", sent: true, result });
        })
        .catch((error) => {
          notifications.push({ channel: "email", sent: false, error: normalizeError(error) });
        })
    );
  }

  await Promise.all(jobs);
  return notifications;
}

function buildAlertPayload(report) {
  const payload = {
    monitor: report.monitor,
    status: report.status,
    alertPolicy: report.alertPolicy,
    generatedAt: report.generatedAt,
    failedChecks: report.failedChecks,
    totalChecks: report.totalChecks,
    failures: report.failures.map(summarizeAlertCheck),
    degradedChecks: (report.degradedChecks ?? []).map(summarizeAlertCheck),
    text: buildPlainAlertText(report),
  };
  payload.subject = buildAlertSubject(payload);
  return payload;
}

function summarizeAlertCheck(check) {
  return {
    category: check.category,
    target: check.target,
    name: check.name,
    method: check.method,
    status: check.status,
    statusCode: check.statusCode,
    latencyMs: check.latencyMs,
    reasons: check.reasons,
  };
}

function buildAlertSubject(payload) {
  const statusReason = payload.alertPolicy?.reason || payload.status;
  const subjectPrefix = payload.status === "alert" ? "ALERT" : "PASS";
  if (
    payload.status === "alert" &&
    payload.alertPolicy?.incidentKind === TRANSPORT_DEGRADED_STATUS
  ) {
    return `[${payload.monitor}] ${subjectPrefix} (${statusReason}): ${TRANSPORT_DEGRADED_SUBJECT_DETAIL}`;
  }
  return `[${payload.monitor}] ${subjectPrefix} (${statusReason})`;
}

function buildPlainAlertText(report) {
  const policyReason = report.alertPolicy?.reason ? ` policy=${report.alertPolicy.reason}` : "";
  const degradedChecks = Array.isArray(report.degradedChecks) ? report.degradedChecks : [];

  if (report.status === "pass") {
    if (degradedChecks.length > 0) {
      const passedChecks = Math.max(0, report.totalChecks - degradedChecks.length);
      return `[${report.monitor}] PASS (degraded) - ${passedChecks}/${report.totalChecks} checks succeeded, ${degradedChecks.length} ${TRANSPORT_DEGRADED_STATUS} at ${report.generatedAt}.${policyReason}`;
    }
    return `[${report.monitor}] PASS - ${report.totalChecks} checks succeeded at ${report.generatedAt}.${policyReason}`;
  }

  const formatLine = (item) => {
    const joined = Array.isArray(item.reasons) ? item.reasons.join(" | ") : "Unknown failure";
    const name = item.name ? `${item.name}: ` : "";
    const method = item.method ? `${item.method} ` : "";
    const latency = Number.isFinite(item.latencyMs) ? ` (${item.latencyMs} ms)` : "";
    const statusTag =
      item.status === TRANSPORT_DEGRADED_STATUS ? ` [${TRANSPORT_DEGRADED_STATUS}]` : "";
    return `- ${item.category}:${name}${method}${item.target}${latency}${statusTag} -> ${joined}`;
  };

  if (report.failures.length === 0 && degradedChecks.length > 0) {
    const degradedLines = degradedChecks.map(formatLine).join("\n");
    if (
      report.alertPolicy?.transportDegradedPersistent ||
      report.alertPolicy?.incidentKind === TRANSPORT_DEGRADED_STATUS
    ) {
      const consecutive = report.alertPolicy?.consecutiveTransportDegraded ?? 0;
      return `[${report.monitor}] ALERT - ${TRANSPORT_DEGRADED_SUBJECT_DETAIL} (${consecutive} consecutive runs, ${degradedChecks.length}/${report.totalChecks} checks ${TRANSPORT_DEGRADED_STATUS}) at ${report.generatedAt}.${policyReason}\n${degradedLines}`;
    }
    return `[${report.monitor}] ALERT - 0/${report.totalChecks} checks failed, ${degradedChecks.length}/${report.totalChecks} checks ${TRANSPORT_DEGRADED_STATUS} at ${report.generatedAt}.${policyReason}\n${degradedLines}`;
  }

  const failureLines = report.failures.map(formatLine).join("\n");
  if (degradedChecks.length > 0) {
    const degradedLines = degradedChecks.map(formatLine).join("\n");
    return `[${report.monitor}] ALERT - ${report.failedChecks}/${report.totalChecks} checks failed, ${degradedChecks.length} ${TRANSPORT_DEGRADED_STATUS} at ${report.generatedAt}.${policyReason}\n${failureLines}\n${degradedLines}`;
  }

  return `[${report.monitor}] ALERT - ${report.failedChecks}/${report.totalChecks} checks failed at ${report.generatedAt}.${policyReason}\n${failureLines}`;
}

async function resolveCloudflareIpv4Context({ baseline, getCloudflareIpv4Cidrs, timeoutMs, nowDate }) {
  const requiresFeed = (baseline.dnsChecks ?? []).some((check) => check.requireAllAnswersInCloudflareIpv4Feed);

  if (!requiresFeed) {
    return {
      source: "not-required",
      cidrs: [],
      warning: null,
    };
  }

  try {
    const cidrs = await getCloudflareIpv4Cidrs({
      feedUrl: baseline.cloudflareIpv4FeedUrl || "https://www.cloudflare.com/ips-v4",
      cacheTtlSeconds: Number(baseline.cloudflareIpsCacheTtlSeconds || 86400),
      timeoutMs,
      nowDate,
    });

    if (!Array.isArray(cidrs) || cidrs.length === 0) {
      return {
        source: "cloudflare-feed-empty",
        cidrs: [],
        warning: "Cloudflare IP feed returned zero CIDRs.",
      };
    }

    return {
      source: "cloudflare-feed",
      cidrs,
      warning: null,
    };
  } catch (error) {
    return {
      source: "cloudflare-feed-error",
      cidrs: [],
      warning: normalizeError(error),
    };
  }
}

export async function defaultGetCloudflareIpv4Cidrs({
  feedUrl,
  cacheTtlSeconds,
  timeoutMs,
  nowDate,
  fetchImpl,
  stateStore,
  persistCache = true,
}) {
  if (stateStore) {
    const cached = await stateStore.getJson(CLOUDFLARE_IPV4_CACHE_KEY);
    if (cached && Array.isArray(cached.cidrs) && cached.cidrs.length > 0 && cached.fetchedAt) {
      const ageMs = nowDate.getTime() - Date.parse(cached.fetchedAt);
      if (ageMs >= 0 && ageMs <= cacheTtlSeconds * 1000) {
        return cached.cidrs;
      }
    }
  }

  const response = await fetchWithTimeout(
    fetchImpl,
    feedUrl,
    {
      method: "GET",
      headers: {
        accept: "text/plain",
      },
    },
    timeoutMs
  );

  if (!response.ok) {
    throw new Error(`Cloudflare IP feed HTTP ${response.status}.`);
  }

  const body = await response.text();
  const cidrs = body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .filter((line) => isValidIpv4Cidr(line));

  if (cidrs.length === 0) {
    throw new Error("Cloudflare IP feed did not return valid IPv4 CIDRs.");
  }

  if (stateStore && persistCache) {
    await stateStore.putJson(
      CLOUDFLARE_IPV4_CACHE_KEY,
      {
        fetchedAt: nowDate.toISOString(),
        cidrs,
      },
      {
        expirationTtl: Math.max(cacheTtlSeconds * 2, cacheTtlSeconds + 3600),
      }
    );
  }

  return cidrs;
}

export async function defaultResolveDns({ host, type, resolverName, fetchImpl, timeoutMs }) {
  const resolver = DNS_RESOLVERS[resolverName];
  if (!resolver) {
    throw new Error(`Unknown resolver '${resolverName}'.`);
  }

  const response = await fetchWithTimeout(
    fetchImpl,
    resolver.url(host, type),
    {
      method: "GET",
      headers: resolver.headers,
    },
    timeoutMs
  );

  if (!response.ok) {
    throw new Error(`Resolver HTTP ${response.status}.`);
  }

  const body = await response.json();
  if (typeof body.Status === "number" && body.Status !== 0) {
    throw new Error(`Resolver status code ${body.Status}.`);
  }

  const answers = Array.isArray(body.Answer) ? body.Answer : [];
  return answers
    .filter((answer) => {
      if (String(type).toUpperCase() === "A") {
        return Number(answer.type) === 1;
      }
      if (String(type).toUpperCase() === "CNAME") {
        return Number(answer.type) === 5;
      }
      return true;
    })
    .map((answer) => String(answer.data || "").trim())
    .filter(Boolean);
}

export async function defaultGetCertificate({
  host,
  fetchImpl,
  timeoutMs,
  nowDate,
  env = {},
  stateStore,
  certificateEndpoint,
  certificateProbeEndpoint,
  persistCache = true,
}) {
  if (certificateEndpoint && certificateProbeEndpoint) {
    throw new Error("Choose one authoritative certificate endpoint.");
  }
  // A configured connection-backed endpoint is authoritative. A CT snapshot
  // must never replace it on failure and fabricate a current expiry verdict.
  if (certificateEndpoint || certificateProbeEndpoint) {
    const certificate = await getCertificateViaHttpsEndpoint({
      host, certificateEndpoint, certificateProbeEndpoint, fetchImpl, timeoutMs, nowDate,
    });
    if (persistCache) {
      await writeCachedCertificate({ stateStore, host, certificate, nowDate });
    }
    return certificate;
  }
  const sourceOrder = parseCertificateSourceOrder(env.TLS_CERT_SOURCE || "live_socket,crtsh");
  const errors = [];
  const certCacheMaxAgeMs = parseNonNegativeInt(
    env.TLS_CERT_CACHE_MAX_AGE_MS,
    TLS_CERT_CACHE_DEFAULT_MAX_AGE_MS
  );
  const certStaleCacheMaxAgeMs =
    certCacheMaxAgeMs < 1
      ? 0
      : parseNonNegativeInt(
          env.TLS_CERT_STALE_CACHE_MAX_AGE_MS,
          TLS_CERT_STALE_CACHE_DEFAULT_MAX_AGE_MS
        );
  let cachedCertificatePromise = null;
  let staleCachedCertificatePromise = null;
  const getCachedCertificate = () => {
    cachedCertificatePromise ??= readCachedCertificate({
      stateStore,
      host,
      nowDate,
      maxAgeMs: certCacheMaxAgeMs,
      staleAfterMs: certCacheMaxAgeMs,
    });
    return cachedCertificatePromise;
  };
  const getStaleCachedCertificate = () => {
    staleCachedCertificatePromise ??= readCachedCertificate({
      stateStore,
      host,
      nowDate,
      maxAgeMs: Math.max(certCacheMaxAgeMs, certStaleCacheMaxAgeMs),
      staleAfterMs: certCacheMaxAgeMs,
    });
    return staleCachedCertificatePromise;
  };

  for (const source of sourceOrder) {
    if (source !== "live_socket") {
      const cachedCertificate = await getCachedCertificate();
      if (cachedCertificate) {
        return cachedCertificateFallback({ cachedCertificate, errors });
      }
    }

    try {
      let certificate;

      if (source === "live_socket") {
        certificate = await getCertificateViaLiveTlsSocket({ host, timeoutMs });
      } else if (source === "crtsh") {
        certificate = await getCertificateViaCrtSh({ host, fetchImpl, timeoutMs, nowDate });
        certificate = {
          ...certificate,
          fallbackReason: errors.length > 0 ? errors.join(" | ") : null,
        };
      }

      if (certificate) {
        if (persistCache) {
          await writeCachedCertificate({ stateStore, host, certificate, nowDate });
        }
        return certificate;
      }
    } catch (error) {
      errors.push(`${source}: ${normalizeError(error)}`);
    }
  }

  const cachedCertificate = await getCachedCertificate();
  if (cachedCertificate) {
    return cachedCertificateFallback({ cachedCertificate, errors });
  }

  const staleCachedCertificate = await getStaleCachedCertificate();
  if (staleCachedCertificate) {
    return cachedCertificateFallback({ cachedCertificate: staleCachedCertificate, errors });
  }

  throw new Error(`Unable to resolve certificate for '${host}'. Attempts: ${errors.join(" | ")}`);
}

function cachedCertificateFallback({ cachedCertificate, errors }) {
  return {
    ...cachedCertificate,
    source: "cached",
    fallbackReason: errors.length > 0 ? errors.join(" | ") : null,
  };
}

async function getCertificateViaHttpsEndpoint({
  host, certificateEndpoint, certificateProbeEndpoint, fetchImpl, timeoutMs, nowDate,
}) {
  let requestUrl;
  if (certificateProbeEndpoint) {
    // Trust only our fixed-host TLS observer. Do not loosen the same-host
    // contract of endpoints that report their own incoming connection.
    requestUrl = buildTrustedTlsProbeUrl(host, certificateProbeEndpoint);
  } else {
    const url = new URL(certificateEndpoint);
    if (url.protocol !== "https:" || url.hostname !== host || url.port ||
        url.username || url.password || url.hash) {
      throw new Error("Certificate endpoint must use the checked host over HTTPS.");
    }
    requestUrl = url.href;
  }
  const controller = new AbortController();
  let response;
  let reader;
  let timer;
  const releaseBody = () => {
    const pending = reader ? reader.cancel() : response?.body?.cancel();
    pending?.catch(() => {});
  };
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Certificate endpoint timeout");
      controller.abort(error);
      reject(error);
    }, timeoutMs);
  });
  try {
    return await Promise.race([deadline, (async () => {
      response = await fetchImpl(requestUrl, {
        // Workers supports manual/follow; reject every redirect below.
        method: "GET", redirect: "manual", signal: controller.signal,
        headers: { accept: "application/json", "cache-control": "no-cache" },
      });
      if (controller.signal.aborted) {
        releaseBody();
        throw controller.signal.reason;
      }
      if (response.status !== 200 || response.redirected) {
        throw new Error(`Certificate endpoint HTTP ${response.status}.`);
      }
      const decoder = new TextDecoder();
      let text = "";
      let bytes = 0;
      reader = response.body?.getReader();
      while (reader) {
        const chunk = await reader.read();
        if (controller.signal.aborted) throw controller.signal.reason;
        if (chunk.done) break;
        bytes += chunk.value.byteLength;
        if (bytes > 16384) throw new Error("Certificate endpoint body exceeds 16 KiB limit");
        text += decoder.decode(chunk.value, { stream: true });
      }
      return parseHttpsCertificatePayload({
        text: text + decoder.decode(),
        host,
        nowDate,
        source: certificateProbeEndpoint ? "live-https-probe" : "live-https-endpoint",
      });
    })()]);
  } finally {
    clearTimeout(timer);
    releaseBody();
    controller.abort();
  }
}

function parseHttpsCertificatePayload({ text, host, nowDate, source }) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error("Certificate endpoint returned invalid or stale connection metadata.");
  }
  const observedAt = Date.parse(payload?.observedAt);
  if (
    !payload ||
    typeof payload !== "object" ||
    payload.host !== host ||
    !Number.isFinite(observedAt) ||
    Math.abs(nowDate.getTime() - observedAt) > 120000 ||
    typeof payload.commonName !== "string" ||
    !payload.commonName.trim() ||
    typeof payload.issuer !== "string" ||
    !payload.issuer.trim() ||
    typeof payload.notAfter !== "string" ||
    !Number.isFinite(Date.parse(payload.notAfter)) ||
    typeof payload.fingerprint256 !== "string" ||
    !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/i.test(payload.fingerprint256)
  ) {
    throw new Error("Certificate endpoint returned invalid or stale connection metadata.");
  }
  return {
    source,
    commonName: payload.commonName,
    issuer: payload.issuer,
    notAfter: new Date(payload.notAfter).toISOString(),
    fingerprint256: payload.fingerprint256,
    observedAt: payload.observedAt,
  };
}

async function readTlsFreshLiveCacheForFallback({ stateStore, host, nowDate, env = {} }) {
  const certCacheMaxAgeMs = parseNonNegativeInt(
    env.TLS_CERT_CACHE_MAX_AGE_MS,
    TLS_CERT_CACHE_DEFAULT_MAX_AGE_MS
  );
  if (certCacheMaxAgeMs < 1) {
    return null;
  }
  const cached = await readCachedCertificate({
    stateStore,
    host,
    nowDate,
    maxAgeMs: certCacheMaxAgeMs,
    staleAfterMs: certCacheMaxAgeMs,
  });
  if (!cached || cached.cachedFromSource !== "live-https-probe") {
    return null;
  }
  return cached;
}

async function getCertificateViaCrtSh({ host, fetchImpl, timeoutMs, nowDate }) {
  const response = await fetchWithTimeout(
    fetchImpl,
    `https://crt.sh/?q=${encodeURIComponent(host)}&exclude=expired&output=json`,
    {
      method: "GET",
      headers: {
        accept: "application/json",
      },
    },
    timeoutMs
  );

  if (!response.ok) {
    throw new Error(`crt.sh HTTP ${response.status}.`);
  }

  const text = (await response.text()).trim();
  if (!text) {
    throw new Error("crt.sh returned an empty response.");
  }

  const entries = parseCrtShJson(text);
  const certificate = selectBestCertificate(entries, host, nowDate);

  if (!certificate) {
    throw new Error("No matching certificate found in crt.sh response.");
  }

  return {
    ...certificate,
    source: "crtsh",
  };
}

async function getCertificateViaLiveTlsSocket({ host, timeoutMs }) {
  let tlsModule;
  try {
    tlsModule = await import("node:tls");
  } catch (error) {
    throw new Error(`node:tls unavailable: ${normalizeError(error)}`);
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (error) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    };
    const succeed = (value) => {
      if (!settled) {
        settled = true;
        resolve(value);
      }
    };

    let socket;
    try {
      socket = tlsModule.connect({
        host,
        port: 443,
        servername: host,
      });
    } catch (error) {
      fail(new Error(`Failed to create TLS socket: ${normalizeError(error)}`));
      return;
    }

    const timer = setTimeout(() => {
      try {
        socket.destroy();
      } catch {
        // noop
      }
      fail(new Error("TLS socket timeout"));
    }, timeoutMs);

    socket.once("secureConnect", () => {
      try {
        const cert = socket.getPeerCertificate(true);
        if (!cert || typeof cert !== "object") {
          throw new Error("Peer certificate is missing.");
        }

        const commonName = String(cert?.subject?.CN || cert?.subject?.commonName || "").trim();
        const issuer = formatDistinguishedName(cert?.issuer);
        const validToRaw = String(cert?.valid_to || "").trim();
        const validToMs = parseDate(validToRaw);
        if (!commonName) {
          throw new Error("Peer certificate CN is missing.");
        }
        if (!issuer) {
          throw new Error("Peer certificate issuer is missing.");
        }
        if (!validToMs) {
          throw new Error(`Unable to parse peer certificate expiry '${validToRaw}'.`);
        }

        succeed({
          source: "live-tls-socket",
          commonName,
          issuer,
          notAfter: new Date(validToMs).toISOString(),
        });
      } catch (error) {
        fail(error);
      } finally {
        clearTimeout(timer);
        socket.end();
      }
    });

    socket.once("error", (error) => {
      clearTimeout(timer);
      fail(new Error(`TLS socket error: ${normalizeError(error)}`));
    });
  });
}

export async function defaultSendWebhook({ env, payload, fetchImpl, timeoutMs }) {
  const headers = {
    "content-type": "application/json",
  };

  if (env.ALERT_WEBHOOK_BEARER_TOKEN) {
    headers.authorization = `Bearer ${env.ALERT_WEBHOOK_BEARER_TOKEN}`;
  }

  const response = await fetchWithTimeout(
    fetchImpl,
    env.ALERT_WEBHOOK_URL,
    {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    },
    timeoutMs
  );

  if (!response.ok) {
    throw new Error(`Webhook HTTP ${response.status}.`);
  }

  return {
    statusCode: response.status,
  };
}

export async function defaultSendEmail({ env, payload, fetchImpl, timeoutMs }) {
  const to = String(env.ALERT_EMAIL_TO || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  if (to.length === 0) {
    throw new Error("ALERT_EMAIL_TO has no valid recipients.");
  }

  const from = resolveEmailFrom(env);
  if (!from) {
    throw new Error("No sender configured. Set ALERT_EMAIL_FROM or ECHO_EMAIL_SENDER or EMAIL_SENDER.");
  }

  const subject = payload.subject || buildAlertSubject(payload);

  if (env.SENDGRID_API_KEY) {
    const response = await fetchWithTimeout(
      fetchImpl,
      env.SENDGRID_API_URL || "https://api.sendgrid.com/v3/mail/send",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${env.SENDGRID_API_KEY}`,
        },
        body: JSON.stringify({
          personalizations: [
            {
              to: to.map((email) => ({ email })),
              subject,
            },
          ],
          from: {
            email: from,
          },
          content: [
            {
              type: "text/plain",
              value: payload.text,
            },
          ],
          tracking_settings: {
            click_tracking: {
              enable: false,
              enable_text: false,
            },
          },
        }),
      },
      timeoutMs
    );

    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`SendGrid HTTP ${response.status}: ${detail}`);
    }

    return {
      provider: "sendgrid",
      statusCode: response.status,
    };
  }

  throw new Error("SendGrid is not configured. Set SENDGRID_API_KEY.");
}

function canSendEmail(env) {
  const hasRecipient = Boolean(String(env.ALERT_EMAIL_TO || "").trim());
  const hasSender = Boolean(resolveEmailFrom(env));
  const hasProvider = Boolean(env.SENDGRID_API_KEY);
  return hasRecipient && hasSender && hasProvider;
}

function resolveEmailFrom(env) {
  const preferred = String(env.ALERT_EMAIL_FROM || "").trim();
  if (preferred) {
    return preferred;
  }
  const echoSender = String(env.ECHO_EMAIL_SENDER || "").trim();
  if (echoSender) {
    return echoSender;
  }
  const generic = String(env.EMAIL_SENDER || "").trim();
  if (generic) {
    return generic;
  }
  return "";
}

function createKvStateStore(kvBinding) {
  if (!kvBinding || typeof kvBinding.get !== "function" || typeof kvBinding.put !== "function") {
    return null;
  }

  return {
    async getJson(key) {
      return kvBinding.get(key, { type: "json" });
    },
    async putJson(key, value, options = {}) {
      await kvBinding.put(key, JSON.stringify(value), options);
    },
  };
}

async function readMonitorState({ stateStore }) {
  if (!stateStore) {
    return null;
  }

  try {
    const state = await stateStore.getJson(MONITOR_STATE_KEY);
    return state && typeof state === "object" ? state : null;
  } catch {
    return null;
  }
}

function parseCertificateSourceOrder(rawValue) {
  const tokens = String(rawValue || "")
    .split(",")
    .map((item) => item.trim().toLowerCase())
    .filter(Boolean);

  const normalized = tokens
    .map((token) => {
      if (
        token === "live" ||
        token === "socket" ||
        token === "live_socket" ||
        token === "live-tls-socket"
      ) {
        return "live_socket";
      }
      if (token === "crt.sh" || token === "ct" || token === "crtsh") {
        return "crtsh";
      }
      return null;
    })
    .filter(Boolean);

  return normalized.length > 0 ? unique(normalized) : ["live_socket", "crtsh"];
}

function buildTlsCertificateCacheKey(host) {
  return `${TLS_CERT_CACHE_KEY_PREFIX}${String(host || "").trim().toLowerCase()}`;
}

function normalizeCertificateForCache(certificate) {
  if (!certificate || typeof certificate !== "object") {
    return null;
  }

  const commonName = String(certificate.commonName || "").trim();
  const issuer = String(certificate.issuer || "").trim();
  const source = String(certificate.source || "").trim() || "unknown";
  const notAfterMs = parseDate(certificate.notAfter);

  if (!commonName || !issuer || !notAfterMs) {
    return null;
  }

  return {
    commonName,
    issuer,
    source,
    notAfter: new Date(notAfterMs).toISOString(),
  };
}

async function writeCachedCertificate({ stateStore, host, certificate, nowDate }) {
  if (!stateStore) {
    return;
  }

  const cachePayload = normalizeCertificateForCache(certificate);
  if (!cachePayload) {
    return;
  }

  try {
    await stateStore.putJson(
      buildTlsCertificateCacheKey(host),
      {
        fetchedAt: nowDate.toISOString(),
        certificate: cachePayload,
      },
      {
        expirationTtl: TLS_CERT_CACHE_ENTRY_TTL_SECONDS,
      }
    );
  } catch {
    // Cache writes are best-effort and should never fail a monitor run.
  }
}

async function readCachedCertificate({ stateStore, host, nowDate, maxAgeMs, staleAfterMs }) {
  if (!stateStore || maxAgeMs < 1) {
    return null;
  }

  try {
    const cached = await stateStore.getJson(buildTlsCertificateCacheKey(host));
    if (!cached || typeof cached !== "object") {
      return null;
    }

    const fetchedAtMs = parseDate(cached.fetchedAt);
    const ageMs = fetchedAtMs === null ? null : nowDate.getTime() - fetchedAtMs;
    if (ageMs === null || ageMs < 0 || ageMs > maxAgeMs) {
      return null;
    }

    const certificate = normalizeCertificateForCache(cached.certificate);
    if (!certificate) {
      return null;
    }

    return {
      commonName: certificate.commonName,
      issuer: certificate.issuer,
      notAfter: certificate.notAfter,
      cacheAgeMs: ageMs,
      cachedFromSource: certificate.source,
      stale: ageMs > staleAfterMs,
    };
  } catch {
    return null;
  }
}

function formatDistinguishedName(value) {
  if (!value || typeof value !== "object") {
    return "";
  }

  const keysInOrder = ["C", "ST", "L", "O", "OU", "CN"];
  const parts = [];

  for (const key of keysInOrder) {
    const raw = value[key];
    if (raw) {
      parts.push(`${key}=${String(raw).trim()}`);
    }
  }

  for (const [key, raw] of Object.entries(value)) {
    if (keysInOrder.includes(key)) {
      continue;
    }
    if (raw) {
      parts.push(`${key}=${String(raw).trim()}`);
    }
  }

  return parts.join(", ");
}

function parseCrtShJson(rawText) {
  const trimmed = rawText.trim();

  try {
    const parsed = JSON.parse(trimmed);
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    const normalized = `[${trimmed.replace(/}\s*{/g, "},{")}]`;
    const parsed = JSON.parse(normalized);
    return Array.isArray(parsed) ? parsed : [parsed];
  }
}

function selectBestCertificate(entries, host, nowDate) {
  const nowMs = nowDate.getTime();
  const mapped = entries
    .map((entry) => {
      const names = parseNames(entry.name_value);
      if (entry.common_name) {
        names.push(String(entry.common_name).trim());
      }

      const notAfterMs = parseDate(entry.not_after);
      const notBeforeMs = parseDate(entry.not_before);

      return {
        names,
        commonName: String(entry.common_name || "").trim(),
        issuer: String(entry.issuer_name || "").trim(),
        notAfterMs,
        notBeforeMs,
      };
    })
    .filter((entry) => entry.names.some((name) => dnsNameMatches(name, host)));

  if (mapped.length === 0) {
    return null;
  }

  const currentlyValid = mapped
    .filter((entry) => {
      if (!entry.notAfterMs || entry.notAfterMs <= nowMs) {
        return false;
      }
      if (entry.notBeforeMs !== null && entry.notBeforeMs > nowMs) {
        return false;
      }
      return true;
    })
    .sort((a, b) => {
      const startDiff = (b.notBeforeMs || 0) - (a.notBeforeMs || 0);
      if (startDiff !== 0) {
        return startDiff;
      }
      return (b.notAfterMs || 0) - (a.notAfterMs || 0);
    });

  const selected = currentlyValid[0];

  if (!selected || !selected.notAfterMs) {
    return null;
  }

  return {
    commonName: selected.commonName,
    issuer: selected.issuer,
    notAfter: new Date(selected.notAfterMs).toISOString(),
  };
}

function parseNames(nameValue) {
  if (!nameValue) {
    return [];
  }

  return String(nameValue)
    .split(/\s+/)
    .flatMap((chunk) => chunk.split("\n"))
    .map((item) => item.trim())
    .filter(Boolean);
}

function dnsNameMatches(pattern, host) {
  const value = String(pattern || "").toLowerCase();
  const normalizedHost = String(host || "").toLowerCase();

  if (value === normalizedHost) {
    return true;
  }

  if (value.startsWith("*.")) {
    const suffix = value.slice(2);
    if (!suffix) {
      return false;
    }

    const suffixWithDot = `.${suffix}`;
    if (!normalizedHost.endsWith(suffixWithDot)) {
      return false;
    }

    const wildcardLabel = normalizedHost.slice(0, -suffixWithDot.length);
    return wildcardLabel.length > 0 && !wildcardLabel.includes(".");
  }

  return false;
}

function parseDate(input) {
  if (!input) {
    return null;
  }

  const raw = String(input).trim();
  const directMs = Date.parse(raw);
  if (!Number.isNaN(directMs)) {
    return directMs;
  }
  const withZone = /z$|[+-]\d\d:?\d\d$/i.test(raw) ? raw : `${raw}Z`;
  const ms = Date.parse(withZone);
  return Number.isNaN(ms) ? null : ms;
}

function parsePositiveInt(input, fallback) {
  const parsed = Number(input);
  if (!Number.isFinite(parsed) || parsed < 1) {
    return fallback;
  }
  return Math.floor(parsed);
}

function parseNonNegativeInt(input, fallback) {
  if (input === undefined || input === null || String(input).trim() === "") {
    return fallback;
  }
  const parsed = Number(input);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return fallback;
  }
  return Math.floor(parsed);
}

function daysUntil(isoDate, fromDate) {
  const endMs = Date.parse(isoDate);
  const diffMs = endMs - fromDate.getTime();
  return Math.floor(diffMs / 86400000);
}

function normalizeError(error) {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function unique(values) {
  return [...new Set(values)];
}

function isAnyCidrMatch(ip, cidrList) {
  return cidrList.some((cidr) => isIpInCidr(ip, cidr));
}

function isIpInCidr(ip, cidr) {
  if (!isIpv4(ip)) {
    return false;
  }

  const [range, prefixRaw] = String(cidr).split("/");
  if (!isIpv4(range)) {
    return false;
  }

  const prefix = Number(prefixRaw);
  if (!Number.isInteger(prefix) || prefix < 0 || prefix > 32) {
    return false;
  }

  const ipInt = ipv4ToInt(ip);
  const rangeInt = ipv4ToInt(range);
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;

  return (ipInt & mask) === (rangeInt & mask);
}

function isValidIpv4Cidr(cidr) {
  const [ip, prefixRaw] = String(cidr).split("/");
  if (!isIpv4(ip)) {
    return false;
  }

  const prefix = Number(prefixRaw);
  return Number.isInteger(prefix) && prefix >= 0 && prefix <= 32;
}

function isIpv4(value) {
  const parts = String(value).split(".");
  if (parts.length !== 4) {
    return false;
  }

  return parts.every((part) => {
    if (!/^\d+$/.test(part)) {
      return false;
    }
    const num = Number(part);
    return num >= 0 && num <= 255;
  });
}

function ipv4ToInt(ip) {
  return ip
    .split(".")
    .map((part) => Number(part))
    .reduce((acc, octet) => ((acc << 8) | octet) >>> 0, 0);
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("timeout")), timeoutMs);

  try {
    return await fetchImpl(url, {
      ...init,
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

export { buildPlainAlertText, isIpInCidr };

// Minimal client for the private hosted browser executor protocol.
// Never logs or includes the bearer token in error messages.
import { redactSecrets } from "./evidence.js";

export class HostedExecutorError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "HostedExecutorError";
    this.status = status;
    this.code = code;
  }
}

export class HostedExecutorClient {
  constructor({ baseUrl, token, timeoutMs = 20_000 }) {
    this.baseUrl = String(baseUrl || "").replace(/\/+$/, "");
    this.token = String(token || "");
    this.timeoutMs = timeoutMs;
  }

  async request(method, pathname, body, { timeoutMs = this.timeoutMs, acceptStatuses = [] } = {}) {
    const headers = { Accept: "application/json" };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    if (body !== undefined) headers["Content-Type"] = "application/json";
    let response;
    try {
      response = await fetch(`${this.baseUrl}${pathname}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const detail = redactSecrets(error?.message || String(error), [this.token], 400);
      throw new HostedExecutorError(
        `执行器不可达 (${method} ${pathname}): ${detail}`,
        0,
        "NETWORK_ERROR",
      );
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    }
    if (!response.ok && !acceptStatuses.includes(response.status)) {
      const code = data && typeof data === "object" ? data.code || "HTTP_ERROR" : "HTTP_ERROR";
      const message = data && typeof data === "object"
        ? data.message || data.reason || `HTTP ${response.status}`
        : `HTTP ${response.status}`;
      throw new HostedExecutorError(
        redactSecrets(message, [this.token], 400),
        response.status,
        code,
      );
    }
    return { status: response.status, data };
  }

  async readiness() {
    return this.request("GET", "/internal/browser/v1/ready", undefined, {
      acceptStatuses: [503],
    });
  }

  prepare(payload) {
    return this.request("POST", "/internal/browser/v1/sessions/prepare", payload).then((r) => r.data);
  }

  execute(sessionId, payload) {
    return this.request("POST", `/internal/browser/v1/sessions/${sessionId}/actions`, payload).then((r) => r.data);
  }

  renew(sessionId, payload) {
    return this.request("POST", `/internal/browser/v1/sessions/${sessionId}/renew`, payload).then((r) => r.data);
  }

  stop(sessionId, payload) {
    return this.request("POST", `/internal/browser/v1/sessions/${sessionId}/stop`, payload).then((r) => r.data);
  }
}

// Minimal client for the Test Lens v1 API (ticket 01 contracts).
import { readFileSync } from "node:fs";

const DEFAULT_TIMEOUT_MS = 20_000;

function resolveToken(options) {
  const env = options.env ?? (typeof process !== "undefined" ? process.env : {});
  if (options.token) return String(options.token);
  if (env.TEST_LENS_CLI_TOKEN) return String(env.TEST_LENS_CLI_TOKEN);
  if (env.TEST_LENS_CLI_TOKEN_FILE) {
    try {
      const value = readFileSync(env.TEST_LENS_CLI_TOKEN_FILE, "utf8").trim();
      return value || null;
    } catch {
      throw new PlatformError("无法读取受限 CLI 令牌文件", 0, "TOKEN_FILE_UNREADABLE");
    }
  }
  return null;
}

export class PlatformError extends Error {
  constructor(message, status, code) {
    super(message);
    this.name = "PlatformError";
    this.status = status;
    this.code = code;
  }
}

export class PlatformClient {
  constructor(baseUrl = "http://localhost:8010", options = {}) {
    this.baseUrl = String(baseUrl).replace(/\/+$/, "");
    this.token = resolveToken(options);
  }

  async signIn({ username, password }) {
    const { data } = await this.request("POST", "/api/v1/session", {
      body: { username, password, client: "cli" },
      headers: { "X-CSRF-Token": "" },
      expect: [200],
    });
    this.token = data.token;
    return data.user;
  }

  async request(method, pathname, { body, rawBody, headers = {}, expect = null, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    const init = {
      method,
      headers: { Accept: "application/json", ...headers },
      signal: AbortSignal.timeout(timeoutMs),
    };
    const hasAuth = Object.keys(init.headers).some((key) => key.toLowerCase() === "authorization");
    if (this.token && !hasAuth) {
      init.headers.Authorization = `Bearer ${this.token}`;
    }
    if (body !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = JSON.stringify(body);
    } else if (rawBody !== undefined) {
      init.headers["Content-Type"] = "application/json";
      init.body = rawBody;
    }
    let response;
    try {
      response = await fetch(`${this.baseUrl}${pathname}`, init);
    } catch (error) {
      throw new PlatformError(`平台接口不可达 (${method} ${pathname}): ${error.message}`, 0, "NETWORK_ERROR");
    }
    const text = await response.text();
    let data = null;
    if (text) {
      try {
        data = JSON.parse(text);
      } catch {
        data = text;
      }
    }
    const accepted = expect ? expect.includes(response.status) : response.ok;
    if (!accepted) {
      const code = data && typeof data === "object" ? data.code : "HTTP_ERROR";
      const message = data && typeof data === "object" ? data.message : String(data || "").slice(0, 200);
      throw new PlatformError(
        `平台请求失败 (${method} ${pathname}) ${response.status} ${code}: ${message}`,
        response.status,
        code,
      );
    }
    return { status: response.status, data, text };
  }

  health() {
    return this.request("GET", "/api/health", { expect: [200, 503] });
  }

  listSystems() {
    return this.request("GET", "/api/v1/systems?limit=100").then((r) => r.data);
  }

  getSystem(systemId) {
    return this.request("GET", `/api/v1/systems/${systemId}`, { expect: [200, 404] });
  }

  createSystem({ id, name, description = "" }) {
    return this.request("POST", "/api/v1/systems", {
      body: { id, name, description },
      expect: [201, 409],
    });
  }

  async listPages(pathname) {
    const { data } = await this.request("GET", `${pathname}?limit=100`);
    while (data.items.length < data.total) {
      const page = await this.request("GET", `${pathname}?limit=100&offset=${data.items.length}`);
      if (!page.data.items.length) throw new Error(`平台分页结果不完整: ${pathname}`);
      data.items.push(...page.data.items);
    }
    return data;
  }

  listBuilds(systemId) {
    return this.listPages(`/api/v1/systems/${systemId}/builds`);
  }

  createBuild(systemId, { build, commit = null }) {
    const body = { build };
    if (commit !== null && commit !== undefined) body.commit = commit;
    return this.request("POST", `/api/v1/systems/${systemId}/builds`, {
      body,
      expect: [201, 409],
    });
  }

  getSuite(suiteId) {
    return this.request("GET", `/api/v1/suites/${suiteId}`, { expect: [200, 404] });
  }

  getSuiteVersion(suiteId, version) {
    return this.request("GET", `/api/v1/suites/${suiteId}/versions/${version}`, { expect: [200, 404] });
  }

  saveSuiteVersion(suiteId, spec, expectedVersion = 0) {
    return this.request("POST", `/api/v1/suites/${suiteId}/versions`, {
      body: { expected_version: expectedVersion, spec },
      expect: [201],
    });
  }

  getExploration(explorationId) {
    return this.request("GET", `/api/v1/explorations/${explorationId}`).then((r) => r.data);
  }

  importRun(payload, idempotencyKey) {
    return this.importRunRaw(JSON.stringify(payload), idempotencyKey);
  }

  importRunRaw(rawBody, idempotencyKey) {
    return this.request("POST", "/api/v1/runs/import", {
      rawBody,
      headers: { "Idempotency-Key": idempotencyKey },
      expect: [202],
    }).then((r) => r.data);
  }

  getRun(runId) {
    return this.request("GET", `/api/v1/runs/${runId}`).then((r) => r.data);
  }

  listTrials(runId) {
    return this.listPages(`/api/v1/runs/${runId}/trials`);
  }

  getTrial(trialId) {
    return this.request("GET", `/api/v1/trials/${trialId}`).then((r) => r.data);
  }

  getSummary(runId) {
    return this.request("GET", `/api/v1/runs/${runId}/summary`).then((r) => r.data);
  }

  getGateDecision(runId) {
    return this.request("GET", `/api/v1/runs/${runId}/gate-decision`).then((r) => r.data);
  }

  async getReport(runId, kind) {
    const res = await this.request("GET", `/api/v1/runs/${runId}/reports/${kind}`);
    return res.text;
  }
}

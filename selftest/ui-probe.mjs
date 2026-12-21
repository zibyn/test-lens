// Browser observations for independent UI review of self-test runs.
// Reuses the isolated session policy, action authorization and screenshot masking.
import { writeFile } from "node:fs/promises";
import path from "node:path";

import { captureScreenshot, createIsolatedSession, executeAction, stopSession } from "../runner/lib/browser.js";
import { defaultPolicy } from "../runner/lib/policy.js";

const PARTIAL_NOTICE = "不能代替全量回归";
const REMINDER_TEXT = "仍需全量回归";
const DETAIL_WARNING_TEXT = "局部复测通过后仍需全量回归";
const PASS_COUNT_PATTERN = /\d+\s*\/\s*\d+\s*(通过|失败)/;

function extractPassCount(text) {
  const normalized = normalizeText(text);
  const match = normalized.match(/\d+\s*\/\s*\d+\s*(?:通过|失败)/);
  if (!match) return normalized;
  return match[0].replace(/\s*\/\s*/, "/").replace(/\s+/g, " ");
}

function normalizeText(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim();
}

function rectIntersects(rect, viewport) {
  if (!rect || !viewport) return false;
  if (!(rect.width > 0 && rect.height > 0)) return false;
  return (
    rect.x + rect.width > 0 &&
    rect.y + rect.height > 0 &&
    rect.x < viewport.width &&
    rect.y < viewport.height
  );
}

function clipRegion(rect, viewport) {
  if (!rect || !viewport) return null;
  const left = Math.max(0, rect.x);
  const top = Math.max(0, rect.y);
  const right = Math.min(viewport.width, rect.x + rect.width);
  const bottom = Math.min(viewport.height, rect.y + rect.height);
  const width = right - left;
  const height = bottom - top;
  if (!(width > 0 && height > 0)) return null;
  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.round(width),
    height: Math.round(height),
  };
}

function fullViewportRegion(viewport) {
  if (!viewport) return null;
  return { x: 0, y: 0, width: viewport.width, height: viewport.height };
}

function absentObservation(viewport, screenshotFile) {
  return {
    present: false,
    text: "",
    value: null,
    visibility: "not_shown",
    occlusion: "unknown",
    occluded_by: null,
    geometry: null,
    scroll: { x: 0, y: 0 },
    viewport,
    screenshot: screenshotFile
      ? { file: screenshotFile, region: fullViewportRegion(viewport) }
      : null,
    error: null,
  };
}

function unavailableObservation(viewport, message) {
  return {
    present: false,
    text: "",
    value: null,
    visibility: "unavailable",
    occlusion: "unknown",
    occluded_by: null,
    geometry: null,
    scroll: { x: 0, y: 0 },
    viewport,
    screenshot: null,
    error: message,
  };
}

async function readTargetState(target) {
  return target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const style = window.getComputedStyle(el);
    const rendered =
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      Number(style.opacity || "1") > 0 &&
      rect.width > 0 &&
      rect.height > 0;
    let value = null;
    const rawHref = el.getAttribute?.("href");
    if (rawHref) {
      try {
        const parsed = new URL(rawHref, location.href);
        value = parsed.pathname + parsed.search;
      } catch {
        value = rawHref;
      }
    }
    return {
      rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      rendered,
      scrollX: window.scrollX,
      scrollY: window.scrollY,
      text: (el.innerText ?? el.textContent ?? "").trim(),
      value,
    };
  });
}

async function readOcclusion(target) {
  return target.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    const left = Math.max(0, rect.left);
    const right = Math.min(window.innerWidth, rect.right);
    const top = Math.max(0, rect.top);
    const bottom = Math.min(window.innerHeight, rect.bottom);
    if (right <= left || bottom <= top) {
      return { occlusion: "unknown", occluded_by: null };
    }
    const points = [
      [(left + right) / 2, (top + bottom) / 2],
      [left + Math.min(4, (right - left) / 2), top + Math.min(4, (bottom - top) / 2)],
      [right - Math.min(4, (right - left) / 2), bottom - Math.min(4, (bottom - top) / 2)],
    ];
    for (const [x, y] of points) {
      const hit = document.elementFromPoint(x, y);
      if (!hit) continue;
      if (hit === el || el.contains(hit) || hit.contains(el)) continue;
      const classes = String(hit.className || "")
        .split(/\s+/)
        .filter(Boolean)
        .slice(0, 2)
        .join(".");
      return {
        occlusion: "occluded",
        occluded_by: `${hit.tagName.toLowerCase()}${classes ? `.${classes}` : ""}`,
      };
    }
    return { occlusion: "visible", occluded_by: null };
  });
}

async function applyFault(target, fault) {
  if (fault === "occlude") {
    await target.evaluate((el) => {
      const rect = el.getBoundingClientRect();
      const overlay = document.createElement("div");
      overlay.dataset.testlensFault = "occlude";
      Object.assign(overlay.style, {
        position: "fixed",
        left: `${Math.max(0, rect.left)}px`,
        top: `${Math.max(0, rect.top)}px`,
        width: `${Math.max(1, rect.width)}px`,
        height: `${Math.max(1, rect.height)}px`,
        background: "rgb(255, 255, 255)",
        zIndex: "2147483647",
        pointerEvents: "auto",
      });
      document.body.appendChild(overlay);
    });
  } else if (fault === "remove") {
    await target.evaluate((el) => el.remove());
  }
}

async function observeLocator(page, locator, options) {
  const {
    id,
    viewport,
    faults = null,
    screenshotFile = null,
    captureScreenshotFile = null,
    pageName,
    minCount = 1,
    valueOverride = undefined,
  } = options;
  const fault = faults?.[id] ?? null;
  if (fault === "unavailable") {
    await page.close().catch(() => {});
    return unavailableObservation(viewport, "页面不可用，无法采集");
  }
  if (fault === "remove") {
    const initialCount = await locator.count().catch(() => 0);
    if (initialCount >= minCount) {
      const first = locator.first();
      await applyFault(first, "remove").catch(() => {});
    }
  }
  let count = await locator.count().catch(() => 0);
  if (count < minCount) {
    return absentObservation(viewport, screenshotFile);
  }
  if (fault === "occlude") {
    await applyFault(locator.first(), "occlude");
  }
  const target = locator.first();
  let state = await readTargetState(target);
  let visibility = "not_visible";
  let scrolled = false;
  let scroll = { x: state.scrollX, y: state.scrollY };
  if (!state.rendered) {
    visibility = "not_visible";
  } else if (state.scrollX === 0 && state.scrollY === 0 && rectIntersects(state.rect, viewport)) {
    visibility = "first_visible";
  } else if (rectIntersects(state.rect, viewport)) {
    visibility = "after_scroll_visible";
  } else {
    await target.evaluate((el) => el.scrollIntoView({ block: "center", inline: "nearest" }));
    await page
      .evaluate(
        () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
      )
      .catch(() => {});
    state = await readTargetState(target);
    scrolled = true;
    scroll = { x: state.scrollX, y: state.scrollY };
    visibility =
      state.rendered && rectIntersects(state.rect, viewport)
        ? "after_scroll_visible"
        : "not_visible";
  }
  const occlusion = await readOcclusion(target).catch(() => ({
    occlusion: "unknown",
    occluded_by: null,
  }));
  const region =
    visibility === "first_visible" || visibility === "after_scroll_visible"
      ? clipRegion(state.rect, viewport)
      : null;
  let screenshot = null;
  if (visibility === "first_visible" && screenshotFile && region) {
    screenshot = { file: screenshotFile, region };
  } else if (visibility === "after_scroll_visible" && region) {
    if (captureScreenshotFile) {
      const file = `${pageName}-${id}.png`;
      await captureScreenshotFile(file);
      screenshot = { file, region };
    } else if (screenshotFile) {
      screenshot = { file: screenshotFile, region };
    }
  } else if (visibility === "not_visible" && screenshotFile) {
    screenshot = { file: screenshotFile, region: fullViewportRegion(viewport) };
  }
  let text = state.text;
  if (minCount > 1) {
    const texts = await locator.allInnerTexts().catch(() => []);
    if (texts.length > 0) text = texts.map(normalizeText).join(" / ");
  }
  if (options.textExtractor) text = options.textExtractor(text);
  return {
    present: true,
    text,
    value: valueOverride !== undefined ? valueOverride : state.value,
    visibility,
    occlusion: occlusion.occlusion,
    occluded_by: occlusion.occluded_by,
    geometry: state.rendered ? state.rect : null,
    scroll,
    scrolled,
    viewport,
    screenshot,
    error: null,
  };
}

async function observeTargets(page, specs, options) {
  const targets = {};
  let pageClosed = false;
  for (const spec of specs) {
    if (pageClosed) {
      targets[spec.id] = unavailableObservation(options.viewport, "页面不可用，无法采集");
      continue;
    }
    try {
      const locator = spec.locator(page);
      targets[spec.id] = await observeLocator(page, locator, {
        ...options,
        id: spec.id,
        minCount: spec.minCount ?? 1,
        valueOverride: spec.valueOverride,
        textExtractor: spec.textExtractor,
      });
      if (targets[spec.id].visibility === "unavailable") pageClosed = true;
    } catch (error) {
      targets[spec.id] = unavailableObservation(
        options.viewport,
        error?.message || String(error),
      );
      if (page.isClosed()) pageClosed = true;
    }
  }
  return targets;
}

export async function waitForListRow(page, runId) {
  const link = page.locator(`a[href="/runs/${runId}"]`);
  await link.first().waitFor({ state: "visible", timeout: 10_000 });
  const row = page.locator("tbody tr").filter({ has: link });
  await row.getByText(PASS_COUNT_PATTERN).first().waitFor({ timeout: 8_000 });
  return row;
}

export async function collectListTargets(page, options = {}) {
  const runId = options.runId;
  const viewport = options.viewport ?? page.viewportSize();
  const row = await waitForListRow(page, runId);
  const specs = [
    {
      id: "list_run_id",
      locator: () => row.locator(`a[href="/runs/${runId}"]`).first(),
    },
    {
      id: "list_scope",
      locator: () => row.locator("td").nth(2),
    },
    {
      id: "list_pass_count",
      locator: () => row.getByText(PASS_COUNT_PATTERN).first(),
      textExtractor: extractPassCount,
    },
    {
      id: "list_reminder",
      locator: () => row.getByText(REMINDER_TEXT, { exact: true }).first(),
    },
  ];
  return observeTargets(page, specs, { ...options, viewport, pageName: "list" });
}

export async function waitForDetailSummary(page, runId) {
  await page
    .getByText("本次封存结论（单次报告）", { exact: true })
    .first()
    .waitFor({ state: "visible", timeout: 12_000 });
  const link = page.locator(
    `a[download][href="/api/v1/runs/${runId}/reports/test"], a[download][href="/api/v1/runs/${runId}/reports/analysis"]`,
  );
  await link.first().waitFor({ state: "attached", timeout: 12_000 });
}

export async function collectDetailTargets(page, options = {}) {
  const runId = options.runId;
  const viewport = options.viewport ?? page.viewportSize();
  await waitForDetailSummary(page, runId);
  const pathname = new URL(page.url()).pathname;
  const specs = [
    {
      id: "detail_run_id",
      locator: () => page.getByText(runId, { exact: true }).first(),
      valueOverride: pathname,
    },
    {
      id: "detail_conclusion",
      locator: () =>
        page
          .getByText("本次封存结论（单次报告）", { exact: true })
          .locator("..")
          .locator('[data-slot="badge"]')
          .first(),
    },
    {
      id: "detail_scope",
      locator: () => page.getByText(/^范围 /).first(),
    },
    {
      id: "detail_progress",
      locator: () => page.getByText(/^进度 \d+ \/ \d+$/).first(),
    },
    {
      id: "detail_warning",
      locator: () => page.getByText(DETAIL_WARNING_TEXT, { exact: true }).first(),
    },
    {
      id: "detail_report_links",
      locator: () =>
        page.locator(
          `a[download][href="/api/v1/runs/${runId}/reports/test"], a[download][href="/api/v1/runs/${runId}/reports/analysis"]`,
        ),
      minCount: 2,
    },
  ];
  return observeTargets(page, specs, { ...options, viewport, pageName: "detail" });
}

export function analyzeReportText(kind, text, { runId, scope } = {}) {
  const source = typeof text === "string" ? text : "";
  const expectedScope = scope === "all" ? "all" : "selected";
  const scopeMarker = expectedScope === "all" ? "all（全量）" : "selected（选定行）";
  const file = kind === "test" ? "test.md" : "analysis.md";
  if (typeof text !== "string") {
    return {
      file,
      run_id_present: false,
      scope_label: null,
      partial_notice: false,
      error: "报告文本不可用",
    };
  }
  return {
    file,
    run_id_present: Boolean(runId) && source.includes(runId),
    scope_label: source.includes(scopeMarker) ? expectedScope : null,
    partial_notice: source.includes(PARTIAL_NOTICE),
    error: null,
  };
}

export function observeReports(reportTexts, { runId, scope } = {}) {
  return {
    test: analyzeReportText("test", reportTexts?.test, { runId, scope }),
    analysis: analyzeReportText("analysis", reportTexts?.analysis, { runId, scope }),
  };
}

export async function probeRunUi({
  browser,
  origin,
  runId,
  localRunId = null,
  scope = null,
  faults = null,
  captureDir = null,
  reportTexts = null,
  browserVersion = null,
}) {
  const policy = defaultPolicy({ allowedOrigins: [origin] });
  const session = await createIsolatedSession(browser, policy);
  const { page } = session;
  const usage = { steps: 0 };
  const viewport = page.viewportSize();
  const observations = {
    version: 1,
    kind: "selftest-ui-observations",
    run_id: runId,
    local_run_id: localRunId,
    scope,
    viewport,
    browser_version: browserVersion ?? `chromium ${browser.version()}`,
    captured_ms: Date.now(),
    targets: {},
    reports: observeReports(reportTexts, { runId, scope }),
    errors: [],
    error: null,
  };
  async function act(action) {
    const outcome = await executeAction(session, policy, usage, action);
    if (!outcome.ok) throw new Error(outcome.detail || outcome.code || "动作失败");
  }
  const captureScreenshotFile = async (name) => {
    if (!captureDir) return;
    const buffer = await captureScreenshot(page);
    await writeFile(path.join(captureDir, name), buffer);
  };
  try {
    await act({ type: "navigate", url: origin + "/runs?view=history" });
    await waitForListRow(page, runId);
    const listScreenshot = "run-list.png";
    if (captureDir) await captureScreenshotFile(listScreenshot);
    Object.assign(
      observations.targets,
      await collectListTargets(page, {
        runId,
        viewport,
        faults,
        screenshotFile: captureDir ? listScreenshot : null,
        captureScreenshotFile,
      }),
    );
    if (!page.isClosed()) {
      await act({ type: "navigate", url: origin + `/runs/${runId}` });
      const detailScreenshot = "run-detail.png";
      if (captureDir) {
        await waitForDetailSummary(page, runId);
        await captureScreenshotFile(detailScreenshot);
      }
      Object.assign(
        observations.targets,
        await collectDetailTargets(page, {
          runId,
          viewport,
          faults,
          screenshotFile: captureDir ? detailScreenshot : null,
          captureScreenshotFile,
        }),
      );
    } else {
      observations.errors.push("页面已关闭，详情无法采集");
    }
  } catch (error) {
    observations.errors.push(error?.message || String(error));
    observations.error = error?.message || String(error);
  } finally {
    await stopSession(session).catch(() => {});
  }
  const detailIds = [
    "detail_run_id",
    "detail_conclusion",
    "detail_scope",
    "detail_progress",
    "detail_warning",
    "detail_report_links",
  ];
  for (const id of detailIds) {
    if (!observations.targets[id]) {
      observations.targets[id] = unavailableObservation(
        viewport,
        observations.error || "页面观察缺失",
      );
    }
  }
  return observations;
}

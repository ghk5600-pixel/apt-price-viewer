import { createSupplyProfileStore } from "../../_shared/supply-store.js";
import { adminError, readJson, requireSupplyAdmin, SupplyAdminError } from "../../_shared/supply-admin.js";
import { json } from "../../_shared/molit.js";
import { onRequestGet as calculateSupplyProfile } from "../supply-profile.js";

const MAX_RETRIES_PER_RUN = 10;
const REVIEW_STATUSES = new Set(["open", "manual-active"]);

export async function onRequestPost({ request, env }) {
  let stage = "request";
  try {
    requireSupplyAdmin(request, env);
    const body = await readJson(request);
    const action = body?.action;
    if (!["list", "retry", "notify"].includes(action)) {
      throw new SupplyAdminError("지원하지 않는 유지보수 작업입니다.");
    }
    stage = action;
    if (!env.SUPPLY_DB) return maintenanceFailure(stage, "SUPPLY_DB_NOT_CONFIGURED");
    const store = await createSupplyProfileStore(env);
    if (action === "list") {
      const complexKeys = await store.listMaintenanceRetryKeys(MAX_RETRIES_PER_RUN);
      return json({ ok: true, complexKeys });
    }
    if (action === "retry") {
      return await retryComplex(request.url, env, store, body.complexKey);
    }
    const { retryCount } = body;
    if (!Number.isInteger(retryCount) || retryCount < 0 || retryCount > MAX_RETRIES_PER_RUN) {
      throw new SupplyAdminError("유효한 자동 재시도 건수가 필요합니다.");
    }
    const digest = await store.getMaintenanceReviewSummary();
    digest.generatedAt = new Date().toISOString();
    digest.retryCount = retryCount;
    stage = "teams";
    const response = await sendTeamsDigest(env, digest);
    if (response && !response.ok) return maintenanceFailure(stage, "TEAMS_HTTP_ERROR", response.status);
    return json({ ok: true, sent: Boolean(response), digest });
  } catch (error) {
    if (error instanceof SupplyAdminError) return adminError(error);
    const fallback = stage === "teams" ? "TEAMS_REQUEST_ERROR" : "MAINTENANCE_ERROR";
    const code = failureCode(error?.message, fallback);
    console.error("Supply maintenance failed", { stage, code });
    return maintenanceFailure(stage, code);
  }
}

async function retryComplex(baseUrl, env, store, complexKey) {
  if (typeof complexKey !== "string" || !complexKey.trim()) {
    throw new SupplyAdminError("complexKey가 필요합니다.");
  }
  const item = await store.getMaintenanceReviewCase(complexKey);
  if (!item || !REVIEW_STATUSES.has(item.status)) return json({ ok: true, attempted: false });
  const request = buildRetryRequest(baseUrl, item);
  if (!request) return json({ ok: true, attempted: false });
  await store.noteAutoRetry(complexKey);
  const response = await calculateSupplyProfile({ request, env });
  const payload = await response.json();
  if (!response.ok && !(response.status === 502 && payload.status === "failed")) {
    const code = failureCode(payload.error, "CALCULATION_ERROR");
    return maintenanceFailure("retry", code, response.status);
  }
  const result = { ok: true, attempted: true, status: response.status };
  if (item.status === "manual-active" && payload.status === "ready" && payload.profile) {
    const comparison = compareProfiles(item.manualProfile?.profile, payload.profile);
    if (comparison.matches) await store.promoteAutomaticProfile(complexKey, payload.profile);
    else await store.noteAutomaticDifference(complexKey, comparison);
    result.promotion = comparison.matches ? "auto-promoted" : "manual-kept";
  }
  return json(result);
}

function maintenanceFailure(stage, code, upstreamStatus) {
  return json({ ok: false, stage, code, upstreamStatus }, { status: 500 });
}

function failureCode(message, fallback) {
  return /too many (?:api requests|subrequests)/i.test(message || "") ? "SUBREQUEST_LIMIT" : fallback;
}

function buildRetryRequest(baseUrl, item) {
  const record = item.record || {};
  const source = record.requestedSource || record.source || {};
  const metadata = record.metadata || item.request?.metadata || {};
  if (!source.sigunguCd || !source.bjdongCd || !source.bun || !source.ji) return null;
  const url = new URL("/api/supply-profile", baseUrl);
  const values = { ...source, ...metadata, complexKey: item.complexKey, retry: "1", maintenance: "1" };
  Object.entries(values).forEach(([key, value]) => { if (value !== undefined && value !== null && value !== "") url.searchParams.set(key, String(value)); });
  return new Request(url, { headers: { "x-supply-maintenance": "1" } });
}

function compareProfiles(manual, automatic) {
  const manualGroups = manual?.groups || [];
  const automaticGroups = automatic?.groups || [];
  if (!manualGroups.length || manualGroups.length !== automaticGroups.length) {
    return { matches: false, reason: "group-count-mismatch", manualCount: manualGroups.length, automaticCount: automaticGroups.length };
  }
  const differences = manualGroups.map((manualGroup) => {
    const closest = automaticGroups.reduce((best, candidate) =>
      !best || Math.abs(candidate.targetExclusiveArea - manualGroup.targetExclusiveArea) < Math.abs(best.targetExclusiveArea - manualGroup.targetExclusiveArea) ? candidate : best, null);
    return { exclusiveArea: manualGroup.targetExclusiveArea, supplyDifference: Math.abs((closest?.representativeSupplyArea || 0) - manualGroup.representativeSupplyArea) };
  });
  return { matches: differences.every((item) => item.supplyDifference <= 0.5), reason: "supply-area-difference", differences };
}

async function sendTeamsDigest(env, digest) {
  const webhook = String(env?.TEAMS_WEBHOOK_URL || "");
  if (!webhook) return null;
  const reviewUrl = "https://apt-price-viewer.pages.dev/admin.html";
  const body = {
    type: "message",
    attachments: [{
      contentType: "application/vnd.microsoft.card.adaptive",
      contentUrl: null,
      content: {
        "$schema": "http://adaptivecards.io/schemas/adaptive-card.json",
        type: "AdaptiveCard", version: "1.4",
        body: [
          { type: "TextBlock", weight: "Bolder", size: "Medium", text: "공급면적 검토 요약" },
          { type: "TextBlock", wrap: true, text: `검토 필요 ${digest.openCount}건 · 수동값 적용 ${digest.manualCount}건 · 이번 자동 재시도 ${digest.retryCount}건` },
          ...(digest.sample.length ? [{ type: "TextBlock", wrap: true, spacing: "Medium", text: digest.sample.join("\n") }] : []),
        ],
        actions: [{ type: "Action.OpenUrl", title: "검토 목록 열기", url: reviewUrl }],
      },
    }],
  };
  return fetch(webhook, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

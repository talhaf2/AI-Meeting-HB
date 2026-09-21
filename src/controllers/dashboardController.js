const axios = require('axios');
const path = require('path');
const { HUB_URL, headers } = require('../../config/constants');
const logger = require('../utils/logger');

let _withRetry = null;
async function withRetry(fn, retries, delayMs) {
  if (!_withRetry) {
    // `src/utils/retry.js` is ESM; load it lazily from this CJS module.
    ({ withRetry: _withRetry } = await import('../utils/retry.js'));
  }
  return _withRetry(fn, retries, delayMs);
}

const HUBSPOT_PORTAL_ID = process.env.HUBSPOT_PORTAL_ID || '45924609';

function hsDealUrl(dealId) {
  return `https://app.hubspot.com/contacts/${HUBSPOT_PORTAL_ID}/record/0-3/${dealId}`;
}

const PROPERTIES = ['dealname', 'dealstage', 'createdate', 'appointment_set_'];

// Safety caps for HubSpot search pagination (same spirit as dispositioningController).
const PAGE_SIZE = 100;
const MAX_PAGES = 50;

/**
 * Paginated HubSpot deal search filtered by a dealname substring.
 * Mirrors the ad-hoc queries used to build the funnel numbers manually.
 */
async function searchDealsByNameToken(nameToken) {
  const results = [];
  let after;

  for (let page = 0; page < MAX_PAGES; page++) {
    const body = {
      filterGroups: [
        {
          filters: [
            { propertyName: 'dealname', operator: 'CONTAINS_TOKEN', value: nameToken }
          ]
        }
      ],
      properties: PROPERTIES,
      limit: PAGE_SIZE,
      sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
      ...(after ? { after } : {})
    };

    const { data } = await withRetry(() =>
      axios.post(`${HUB_URL}/deals/search`, body, { headers })
    );

    results.push(...(data?.results || []));

    after = data?.paging?.next?.after;
    if (!after) break;
  }

  return results;
}

/**
 * Fetch a batch of deals with full property-value history for `dealname`.
 * Uses POST /crm/v3/objects/deals/batch/read (max 100 ids per call).
 */
async function batchReadDealsWithNameHistory(ids) {
  const { data } = await withRetry(() =>
    axios.post(
      `${HUB_URL}/deals/batch/read`,
      {
        properties: PROPERTIES,
        propertiesWithHistory: ['dealname'],
        inputs: ids.map(id => ({ id }))
      },
      { headers }
    )
  );
  return data?.results || [];
}

/**
 * Read every id in `ids` (batches of 100) with a small worker pool, so a
 * 10k+ candidate scan doesn't take forever but also doesn't hammer HubSpot.
 */
async function batchReadAllWithNameHistory(ids, concurrency = 4) {
  const BATCH = 50; // HubSpot caps batch/read at 50 inputs when propertiesWithHistory is used
  const chunks = [];
  for (let i = 0; i < ids.length; i += BATCH) chunks.push(ids.slice(i, i + BATCH));

  const out = [];
  let next = 0;
  async function worker() {
    while (next < chunks.length) {
      const myIdx = next++;
      const records = await batchReadDealsWithNameHistory(chunks[myIdx]);
      out.push(...records);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, chunks.length) }, worker));
  return out;
}

/**
 * The earliest ever value of `dealname` reveals a deal's true origin even if
 * it was renamed later — our own code sets this name once at creation and
 * never patches it afterwards, so only a human rename (in the HubSpot UI)
 * would ever change it.
 */
function classifyByNameHistory(dealRecord) {
  const history = dealRecord?.propertiesWithHistory?.dealname || [];
  if (!history.length) return null;
  const earliest = [...history].sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp))[0];
  const val = (earliest?.value || '').toLowerCase();
  if (val.includes('ai agent deal')) return 'bookedOnCall';
  if (val.includes('ai voice agent')) return 'notBookedOnCall';
  return null;
}

/**
 * Earliest createdate among currently-name-matching deals, used as the start
 * of the window we scan for the "verify via history" pass.
 */
async function findEarliestKnownDate() {
  async function earliestFor(token) {
    const body = {
      filterGroups: [{ filters: [{ propertyName: 'dealname', operator: 'CONTAINS_TOKEN', value: token }] }],
      properties: ['createdate'],
      sorts: [{ propertyName: 'createdate', direction: 'ASCENDING' }],
      limit: 1
    };
    const { data } = await withRetry(() => axios.post(`${HUB_URL}/deals/search`, body, { headers }));
    return data?.results?.[0]?.properties?.createdate || null;
  }
  const [a, b] = await Promise.all([earliestFor('AI agent deal'), earliestFor('AI Voice Agent')]);
  const dates = [a, b].filter(Boolean).sort();
  return dates[0] || null;
}

/**
 * Candidate deal ids to check for renames: every deal created since the
 * earliest known AI-agent deal, regardless of pipeline (pipeline is not a
 * safe filter — deals move between pipelines over time just like they can be
 * renamed). HubSpot search pagination caps out around 10k results per query,
 * so we scan month-by-month to stay safely under that per request.
 */
async function fetchCandidateIdsSince(sinceIso) {
  const start = new Date(sinceIso);
  const monthCursorStart = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1));
  const now = new Date();

  const ranges = [];
  let cursor = monthCursorStart;
  while (cursor <= now) {
    const next = new Date(Date.UTC(cursor.getUTCFullYear(), cursor.getUTCMonth() + 1, 1));
    ranges.push({ gte: cursor.toISOString(), lt: next.toISOString() });
    cursor = next;
  }

  const allIds = [];
  for (const range of ranges) {
    let after;
    for (let page = 0; page < MAX_PAGES; page++) {
      const body = {
        filterGroups: [
          {
            filters: [
              { propertyName: 'createdate', operator: 'GTE', value: range.gte },
              { propertyName: 'createdate', operator: 'LT', value: range.lt }
            ]
          }
        ],
        properties: ['createdate'],
        limit: PAGE_SIZE,
        ...(after ? { after } : {})
      };
      const { data } = await withRetry(() => axios.post(`${HUB_URL}/deals/search`, body, { headers }));
      for (const r of data?.results || []) allIds.push(r.id);
      after = data?.paging?.next?.after;
      if (!after) break;
    }
  }
  return allIds;
}

function monthKeyUTC(isoOrMs) {
  if (!isoOrMs) return 'unknown';
  const d = new Date(isoOrMs);
  if (Number.isNaN(d.getTime())) return 'unknown';
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function pct(numerator, denominator) {
  if (!denominator) return 0;
  return Number(((numerator / denominator) * 100).toFixed(1));
}

// -----------------------------
// Deal stage label lookup
// -----------------------------
// HubSpot deals only carry the raw stage ID (e.g. "199684757"). Resolve
// those to human-readable labels via the pipelines API, cached for an hour
// since pipeline/stage config rarely changes.
const STAGE_LABEL_CACHE_TTL_MS = 60 * 60 * 1000;
let stageLabelCache = { at: 0, map: null, inflight: null };

async function getStageLabelMap() {
  const now = Date.now();
  if (stageLabelCache.map && now - stageLabelCache.at < STAGE_LABEL_CACHE_TTL_MS) {
    return stageLabelCache.map;
  }
  if (stageLabelCache.inflight) {
    return stageLabelCache.inflight;
  }

  stageLabelCache.inflight = (async () => {
    try {
      const { data } = await withRetry(() =>
        axios.get('https://api.hubapi.com/crm/v3/pipelines/deals', { headers })
      );
      const map = new Map();
      for (const pipeline of data?.results || []) {
        for (const stage of pipeline.stages || []) {
          map.set(stage.id, stage.label);
        }
      }
      stageLabelCache = { at: Date.now(), map, inflight: null };
      return map;
    } catch (error) {
      logger.error('Failed to fetch HubSpot deal pipeline stages', error?.response?.data || error?.message || error);
      stageLabelCache.inflight = null;
      // Fall back to an empty map (raw stage IDs will be shown) rather than failing the whole dashboard.
      return stageLabelCache.map || new Map();
    }
  })();

  return stageLabelCache.inflight;
}

function toDealRow(deal, stageLabelMap) {
  const props = deal.properties || {};
  const stageId = props.dealstage || null;
  return {
    id: deal.id,
    name: props.dealname || '(no name)',
    url: hsDealUrl(deal.id),
    stageId,
    stageLabel: (stageId && stageLabelMap.get(stageId)) || stageId || 'Unknown',
    createdAt: props.createdate || null,
    appointmentSet: props.appointment_set_ || null
  };
}

// -----------------------------
// In-memory funnel cache (short TTL)
// -----------------------------
// This is a live-query dashboard, but repeated page loads/refresh clicks
// shouldn't hammer HubSpot. A short cache keeps it practically "live" while
// protecting against accidental request storms.
const CACHE_TTL_MS = 90 * 1000;
let cache = { key: null, at: 0, data: null };

async function computeFunnelData(monthsBack) {
  const [bookedOnCallDeals, notBookedOnCallDeals, stageLabelMap] = await Promise.all([
    searchDealsByNameToken('AI agent deal'),
    searchDealsByNameToken('AI Voice Agent'),
    getStageLabelMap()
  ]);

  return buildFunnelPayload(bookedOnCallDeals, notBookedOnCallDeals, stageLabelMap, monthsBack);
}

/**
 * Slow, accurate variant of computeFunnelData: instead of trusting the
 * *current* dealname, it scans every deal created in our pipeline since the
 * earliest known AI-agent deal and checks each one's dealname history, so
 * deals that were later renamed (by a rep, manually) are still counted under
 * their true origin. Expensive (100s of API calls) — meant to be run
 * occasionally and cached for hours, not on every page load.
 */
async function computeVerifiedFunnelData(monthsBack) {
  const [sinceIso, stageLabelMap] = await Promise.all([findEarliestKnownDate(), getStageLabelMap()]);
  if (!sinceIso) {
    throw new Error('Could not determine a start date for the history scan (no matching deals found).');
  }

  const candidateIds = await fetchCandidateIdsSince(sinceIso);
  const records = await batchReadAllWithNameHistory(candidateIds);

  const bookedOnCallDeals = [];
  const notBookedOnCallDeals = [];
  for (const rec of records) {
    const origin = classifyByNameHistory(rec);
    if (origin === 'bookedOnCall') bookedOnCallDeals.push(rec);
    else if (origin === 'notBookedOnCall') notBookedOnCallDeals.push(rec);
  }

  const payload = buildFunnelPayload(bookedOnCallDeals, notBookedOnCallDeals, stageLabelMap, monthsBack);
  return {
    ...payload,
    scan: {
      sinceDate: sinceIso,
      candidatesScanned: candidateIds.length
    }
  };
}

function buildFunnelPayload(bookedOnCallDeals, notBookedOnCallDeals, stageLabelMap, monthsBack) {
  const laterBookedDeals = notBookedOnCallDeals.filter(d => Boolean(d.properties?.appointment_set_));
  const neverBookedDeals = notBookedOnCallDeals.filter(d => !d.properties?.appointment_set_);

  const totalCalls = bookedOnCallDeals.length + notBookedOnCallDeals.length;
  const totals = {
    totalCalls,
    bookedOnCall: bookedOnCallDeals.length,
    notBookedOnCall: notBookedOnCallDeals.length,
    laterBooked: laterBookedDeals.length,
    neverBooked: neverBookedDeals.length,
    overallBooked: bookedOnCallDeals.length + laterBookedDeals.length
  };

  const rates = {
    bookedOnCallPct: pct(totals.bookedOnCall, totals.totalCalls),
    laterBookedPct: pct(totals.laterBooked, totals.totalCalls),
    neverBookedPct: pct(totals.neverBooked, totals.totalCalls),
    overallBookedPct: pct(totals.overallBooked, totals.totalCalls)
  };

  // Monthly breakdown, most recent `monthsBack` months (based on deal createdate).
  const byMonth = new Map(); // month -> { totalCalls, bookedOnCall, laterBooked, neverBooked }

  const bump = (month, key) => {
    if (!byMonth.has(month)) {
      byMonth.set(month, { month, totalCalls: 0, bookedOnCall: 0, laterBooked: 0, neverBooked: 0 });
    }
    const bucket = byMonth.get(month);
    bucket.totalCalls += 1;
    bucket[key] += 1;
  };

  for (const d of bookedOnCallDeals) {
    bump(monthKeyUTC(d.properties?.createdate), 'bookedOnCall');
  }
  for (const d of laterBookedDeals) {
    bump(monthKeyUTC(d.properties?.createdate), 'laterBooked');
  }
  for (const d of neverBookedDeals) {
    bump(monthKeyUTC(d.properties?.createdate), 'neverBooked');
  }

  const monthly = [...byMonth.values()]
    .filter(m => m.month !== 'unknown')
    .sort((a, b) => (a.month < b.month ? 1 : -1)) // descending, most recent first
    .slice(0, monthsBack)
    .map(m => ({
      ...m,
      bookedOnCallPct: pct(m.bookedOnCall, m.totalCalls),
      laterBookedPct: pct(m.laterBooked, m.totalCalls),
      neverBookedPct: pct(m.neverBooked, m.totalCalls)
    }));

  // Actual deal rows per bucket, newest first, for the tables under the summary.
  const deals = {
    bookedOnCall: bookedOnCallDeals.map(d => toDealRow(d, stageLabelMap)),
    laterBooked: laterBookedDeals.map(d => toDealRow(d, stageLabelMap)),
    neverBooked: neverBookedDeals.map(d => toDealRow(d, stageLabelMap))
  };

  // Per-bucket "how many deals are currently sitting in each stage" breakdown,
  // so e.g. "never booked" can be split out by current stage at a glance.
  const stageBreakdown = {
    bookedOnCall: buildStageBreakdown(deals.bookedOnCall),
    laterBooked: buildStageBreakdown(deals.laterBooked),
    neverBooked: buildStageBreakdown(deals.neverBooked)
  };

  return {
    generatedAt: new Date().toISOString(),
    totals,
    rates,
    monthly,
    deals,
    stageBreakdown
  };
}

function buildStageBreakdown(rows) {
  const counts = new Map(); // stageLabel -> count
  for (const row of rows) {
    const label = row.stageLabel || 'Unknown';
    counts.set(label, (counts.get(label) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([stageLabel, count]) => ({ stageLabel, count }))
    .sort((a, b) => b.count - a.count);
}

/**
 * GET /api/dashboard/funnel
 *
 * Query params:
 * - months (default 6): how many recent months to include in the `monthly` array.
 *   Totals/rates always cover all time regardless of this param.
 * - refresh=1: bypass the short in-memory cache and force a live re-query.
 */
exports.getFunnelData = async (req, res) => {
  try {
    const monthsBack = Math.max(1, Math.min(24, Number(req.query.months ?? 6) || 6));
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    const cacheKey = `months:${monthsBack}`;
    const now = Date.now();

    if (!forceRefresh && cache.key === cacheKey && now - cache.at < CACHE_TTL_MS) {
      return res.json({ ...cache.data, cached: true });
    }

    const data = await computeFunnelData(monthsBack);
    cache = { key: cacheKey, at: now, data };

    return res.json({ ...data, cached: false });
  } catch (error) {
    logger.error('Failed to compute dashboard funnel data', error?.response?.data || error?.message || error);
    return res.status(error.response?.status || 500).json({
      error: error.response?.data || error.message
    });
  }
};

// -----------------------------
// Verified (history-based) funnel — separate, much longer-lived cache since
// this scan is expensive (100s of HubSpot calls).
// -----------------------------
const VERIFIED_CACHE_TTL_MS = 4 * 60 * 60 * 1000; // 4 hours
let verifiedCache = { key: null, at: 0, data: null, inflight: null };

/**
 * GET /api/dashboard/funnel/verify
 *
 * Slow, accurate variant of /funnel: scans dealname *history* (not just the
 * current value) so deals renamed away from "AI agent deal" / "AI Voice
 * Agent" are still counted under their true origin. Cached for hours since
 * it costs hundreds of HubSpot API calls per run.
 *
 * Query params:
 * - months (default 6): same as /funnel.
 * - refresh=1: bypass the long cache and force a fresh scan.
 */
exports.getVerifiedFunnelData = async (req, res) => {
  try {
    const monthsBack = Math.max(1, Math.min(24, Number(req.query.months ?? 6) || 6));
    const forceRefresh = req.query.refresh === '1' || req.query.refresh === 'true';

    const cacheKey = `months:${monthsBack}`;
    const now = Date.now();

    if (!forceRefresh && verifiedCache.key === cacheKey && verifiedCache.data && now - verifiedCache.at < VERIFIED_CACHE_TTL_MS) {
      return res.json({ ...verifiedCache.data, cached: true });
    }

    if (verifiedCache.inflight) {
      const data = await verifiedCache.inflight;
      return res.json({ ...data, cached: true });
    }

    verifiedCache.inflight = computeVerifiedFunnelData(monthsBack);
    let data;
    try {
      data = await verifiedCache.inflight;
    } finally {
      verifiedCache.inflight = null;
    }

    verifiedCache = { key: cacheKey, at: now, data, inflight: null };

    return res.json({ ...data, cached: false });
  } catch (error) {
    logger.error('Failed to compute verified dashboard funnel data', error?.response?.data || error?.message || error);
    return res.status(error.response?.status || 500).json({
      error: error.response?.data || error.message
    });
  }
};

/**
 * GET /api/dashboard
 *
 * Serves the static dashboard page, which fetches /api/dashboard/funnel for data.
 */
exports.renderPage = (req, res) => {
  res.sendFile(path.join(__dirname, '..', '..', 'public', 'dashboard.html'));
};

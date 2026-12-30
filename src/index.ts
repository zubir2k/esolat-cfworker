/**
 * esolat-mcp — Cloudflare Worker Edition
 * MCP Streamable HTTP server for Malaysian prayer times, mosque finder, Islamic events
 * Compatible with M365 Copilot, Claude.ai, and any MCP Streamable HTTP client
 *
 * Powered by:
 * - esolat (npm): Malaysian prayer times & Islamic calendar milestones
 * - jejakmasjid (npm): Malaysian masjid & surau geolocation database
 *
 * Repo: https://github.com/zubir2k/esolat-cfworker
 * Author: Muhammad Zubir Jamalullail
 */

import { getCurrentTimeUtc, getIslamicEvents, getPrayerTimes, isMalaysia } from "esolat";
import { fetchNearby } from "jejakmasjid";

export interface Env {
  MCP_WEBHOOK_TOKEN: string;
}

// ─── MCP Protocol Types ────────────────────────────────────────────────────────

interface MCPRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface MCPResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

// ─── Tool Definitions (MCP schema) ─────────────────────────────────────────────

const MAX_RANGE_DAYS = 62;

const SERVER_INSTRUCTIONS =
  "Official Malaysian prayer times (JAKIM / e-Solat) and worldwide prayer times (Aladhan), " +
  "nearest masjids and suraus (JejakMasjid), and Islamic calendar events. " +
  "Reply in the user's language (Bahasa Melayu or English). " +
  "Malaysian prayer names: Subuh (Fajr), Zohor (Dhuhr), Asar (Asr), Maghrib, Isyak (Isha). " +
  "Imsak, Syuruk (sunrise), Isyraq, and Dhuha are daily markers/sunnah periods, not obligatory prayers. " +
  "Waktu berbuka puasa is Maghrib; fasting begins at Subuh, while Imsak is a precautionary mark before Subuh. " +
  "The Islamic (Hijri) day begins at Maghrib — use `hijri_now` from `get_next_prayer` for the current Islamic date at this instant. " +
  "Never estimate or hallucinate prayer times; if a tool reports times are unavailable, say so clearly.";

const DERIVED_TIMES_NOTE = {
  dhuha: "Syuruk + 28 min (convention, not directly published by JAKIM)",
};

const OBLIGATORY_PRAYERS: ReadonlyArray<readonly [keyof Pick<FormattedDay, "fajr" | "dhuhr" | "asr" | "maghrib" | "isha">, string]> = [
  ["fajr", "Subuh"],
  ["dhuhr", "Zohor"],
  ["asr", "Asar"],
  ["maghrib", "Maghrib"],
  ["isha", "Isyak"],
];

interface FormattedDay {
  date: string;
  day_name: string;
  hijri_raw: string;
  hijri_full: string;
  imsak?: string;
  fajr: string;
  syuruk: string;
  dhuha: string;
  dhuhr: string;
  asr: string;
  maghrib: string;
  isha: string;
}

const TOOLS = [
  {
    name: "get_next_prayer",
    title: "Next Prayer & Today's Schedule (Waktu Solat Seterusnya)",
    description:
      "Returns today's prayer schedule, the current prayer window, the next obligatory prayer " +
      "with exact time remaining (minutes and human-readable duration), the JAKIM zone code, " +
      "and both today's Hijri date and `hijri_now` (which rolls over at Maghrib). " +
      "Prefer this over get_monthly_prayer_times for 'what's next?', countdowns, or today's times.",
    inputSchema: {
      type: "object",
      properties: {
        location_name: {
          type: "string",
          description: "Place name e.g. 'Kuala Lumpur', 'Kajang', 'Johor Bahru'",
        },
        latitude: { type: "number", description: "GPS latitude" },
        longitude: { type: "number", description: "GPS longitude" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: true },
  },
  {
    name: "get_monthly_prayer_times",
    title: "Prayer Times Schedule (Jadual Waktu Solat)",
    description:
      "Fetches monthly, single-date, or custom date-range prayer times (up to 62 days): Imsak, Fajr, Syuruk, Dhuha, Dhuhr, Asr, Maghrib, Isha. " +
      "Accepts a place name OR latitude/longitude. Returns JAKIM zone code, Gregorian + Hijri dates, and derived_times notes. " +
      "Pass `date` (YYYY-MM-DD) for a single day, or `start_date` and `end_date` (YYYY-MM-DD, inclusive, max 62 days) for spans crossing month boundaries. " +
      "For 'what's next?' or today's countdown, prefer get_next_prayer.",
    inputSchema: {
      type: "object",
      properties: {
        location_name: {
          type: "string",
          description: "Place name e.g. 'Kuala Lumpur', 'Kajang', 'Johor Bahru'",
        },
        latitude: { type: "number", description: "GPS latitude" },
        longitude: { type: "number", description: "GPS longitude" },
        month: { type: "integer", description: "Month number 1-12 (default: current month)", minimum: 1, maximum: 12 },
        year: { type: "integer", description: "4-digit year (default: current year)" },
        date: { type: "string", description: "Optional single date filter (YYYY-MM-DD)" },
        start_date: { type: "string", description: "Optional range start date (YYYY-MM-DD, inclusive, requires end_date)" },
        end_date: { type: "string", description: "Optional range end date (YYYY-MM-DD, inclusive, max 62 days)" },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "find_nearest_mosques",
    title: "Find Nearest Mosques & Suraus (Cari Masjid & Surau)",
    description:
      "Finds up to 15 nearest mosques/masjids/suraus within a given radius. " +
      "Powered by JejakMasjid (with JAKIM e-solat fallback for Malaysia). " +
      "Returns name, type, distance, cardinal direction, coordinates, Google Maps link, and Waze deep link.",
    inputSchema: {
      type: "object",
      properties: {
        location_name: { type: "string", description: "Place name to search from" },
        latitude: { type: "number", description: "GPS latitude" },
        longitude: { type: "number", description: "GPS longitude" },
        distance_km: {
          type: "integer",
          description: "Search radius in km (default: 5)",
          minimum: 1, maximum: 50,
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
  {
    name: "get_current_time",
    title: "Current Server Time (UTC)",
    description:
      "Returns the current server UTC time. " +
      "Call this first when the user asks about current prayer status, time remaining to next prayer, " +
      "or any query requiring comparison of current time against prayer times. " +
      "For the Hijri date, use get_next_prayer, get_monthly_prayer_times, or get_yearly_islamic_events instead.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
  {
    name: "get_yearly_islamic_events",
    title: "Yearly Islamic Calendar Events (Hari Kebesaran Islam)",
    description:
      "Returns major Islamic calendar events and public holidays for a given year. " +
      "Malaysia routing uses official JAKIM e-Solat data. Falls back to Aladhan API globally.",
    inputSchema: {
      type: "object",
      properties: {
        location_name: { type: "string", description: "Place name for Malaysia/global routing" },
        latitude: { type: "number", description: "GPS latitude" },
        longitude: { type: "number", description: "GPS longitude" },
        target_year: {
          type: "integer",
          description: "4-digit year (default: current year)",
        },
      },
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  },
];

// ─── Location Resolver ─────────────────────────────────────────────────────────

async function resolveLocation(
  locationName?: string,
  latitude?: number,
  longitude?: number
): Promise<[number, number]> {
  if (latitude !== undefined && longitude !== undefined) {
    return [latitude, longitude];
  }
  if (locationName) {
    const url = `https://nominatim.openstreetmap.org/search?q=${encodeURIComponent(locationName)}&format=json&limit=1`;
    const res = await fetch(url, {
      headers: { "User-Agent": "esolat-mcp-cf/2.1 (Cloudflare Worker)" },
    });
    const data = (await res.json()) as Array<{ lat: string; lon: string }>;
    if (!data.length) throw new Error(`Location '${locationName}' could not be resolved.`);
    return [parseFloat(data[0].lat), parseFloat(data[0].lon)];
  }
  throw new Error("Provide either location_name or latitude/longitude coordinates.");
}

// ─── Tool Implementations ──────────────────────────────────────────────────────

function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371.0;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)) * 100) / 100;
}

function formatDurationHuman(minutes: number): string {
  const clamped = Math.max(0, minutes);
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  if (h && m) return `${h}h ${m}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function fetchMonthFormatted(
  lat: number,
  lon: number,
  year: number,
  month: number
): Promise<{ currentTimeUtc: string; zone?: string; prayers: FormattedDay[] }> {
  const result = await getPrayerTimes({
    latitude: lat,
    longitude: lon,
    month,
    year,
  });
  return {
    currentTimeUtc: result.currentTimeUtc,
    zone: result.zone,
    prayers: result.prayers.map((p) => ({
      date: p.date,
      day_name: p.dayName,
      hijri_raw: p.hijriRaw,
      hijri_full: p.hijriFull,
      ...(p.imsak ? { imsak: p.imsak } : {}),
      fajr: p.fajr,
      syuruk: p.syuruk,
      dhuha: p.dhuha,
      dhuhr: p.dhuhr,
      asr: p.asr,
      maghrib: p.maghrib,
      isha: p.isha,
    })),
  };
}

async function toolGetNextPrayer(args: Record<string, unknown>): Promise<unknown> {
  const [lat, lon] = await resolveLocation(
    args.location_name as string | undefined,
    args.latitude as number | undefined,
    args.longitude as number | undefined
  );

  const now = new Date();
  const nowMs = now.getTime();
  const nowIso = now.toISOString().slice(0, 19) + "Z";
  const year = now.getUTCFullYear();
  const month = now.getUTCMonth() + 1;

  const cur = await fetchMonthFormatted(lat, lon, year, month);
  let days = [...cur.prayers];
  if (!days.length) {
    throw new Error("No prayer times available for this location.");
  }

  if (nowMs < Date.parse(days[0].fajr)) {
    const prevY = month === 1 ? year - 1 : year;
    const prevM = month === 1 ? 12 : month - 1;
    const prev = await fetchMonthFormatted(lat, lon, prevY, prevM);
    days = [...prev.prayers.slice(-2), ...days];
  }
  if (nowMs >= Date.parse(days[days.length - 1].maghrib)) {
    const nextY = month === 12 ? year + 1 : year;
    const nextM = month === 12 ? 1 : month + 1;
    const next = await fetchMonthFormatted(lat, lon, nextY, nextM);
    days = [...days, ...next.prayers.slice(0, 2)];
  }

  type TimelineItem = {
    day: FormattedDay;
    key: (typeof OBLIGATORY_PRAYERS)[number][0];
    malay: string;
    ts: number;
  };
  const timeline: TimelineItem[] = [];
  for (const day of days) {
    for (const [key, malay] of OBLIGATORY_PRAYERS) {
      if (day[key]) {
        timeline.push({ day, key, malay, ts: Date.parse(day[key]) });
      }
    }
  }

  const nextItem = timeline.find((i) => i.ts > nowMs);
  const prevItem = [...timeline].reverse().find((i) => i.ts <= nowMs);
  if (!nextItem) {
    throw new Error("Unable to determine the next prayer time.");
  }

  let todayIdx = 0;
  let bestDiff = Math.abs(Date.parse(days[0].dhuhr) - nowMs);
  for (let i = 1; i < days.length; i++) {
    const diff = Math.abs(Date.parse(days[i].dhuhr) - nowMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      todayIdx = i;
    }
  }
  const todayDay = days[todayIdx];

  // Islamic day begins at Maghrib: use tomorrow's authoritative Hijri date after sunset
  const afterMaghrib = Boolean(todayDay.maghrib && nowMs >= Date.parse(todayDay.maghrib));
  const hijriSource = afterMaghrib && todayIdx + 1 < days.length ? days[todayIdx + 1] : todayDay;
  const hijriNow = {
    hijri_raw: hijriSource.hijri_raw,
    hijri_full: hijriSource.hijri_full,
    rolled_over_at_maghrib: afterMaghrib && hijriSource !== todayDay,
  };

  let currentPrayer: Record<string, string> | null = null;
  if (prevItem) {
    const { day: pDay, key: pKey, malay: pMalay } = prevItem;
    if (pKey === "fajr" && pDay.syuruk && nowMs >= Date.parse(pDay.syuruk)) {
      if (pDay.dhuha && nowMs >= Date.parse(pDay.dhuha)) {
        currentPrayer = {
          name: "dhuha",
          malay_name: "Dhuha",
          type: "sunnah",
          started_at_utc: pDay.dhuha,
          ends_at_utc: pDay.dhuhr,
        };
      } else {
        currentPrayer = {
          name: "post_syuruk",
          malay_name: "Selepas Syuruk",
          type: "non_prayer",
          started_at_utc: pDay.syuruk,
          ends_at_utc: pDay.dhuha || pDay.dhuhr,
        };
      }
    } else {
      const endsAt = pKey === "fajr" && pDay.syuruk ? pDay.syuruk : nextItem.day[nextItem.key];
      currentPrayer = {
        name: pKey,
        malay_name: pMalay,
        type: "obligatory",
        started_at_utc: pDay[pKey],
        ends_at_utc: endsAt,
      };
    }
  }

  const remainingMins = Math.max(1, Math.floor((nextItem.ts - nowMs) / 60000));
  return {
    current_time_utc: nowIso,
    zone: cur.zone,
    hijri_now: hijriNow,
    current_prayer: currentPrayer,
    next_prayer: {
      name: nextItem.key,
      malay_name: nextItem.malay,
      time_utc: nextItem.day[nextItem.key],
      time_remaining_minutes: remainingMins,
      time_remaining_human: formatDurationHuman(remainingMins),
    },
    today: todayDay,
    derived_times: DERIVED_TIMES_NOTE,
  };
}

async function toolGetPrayerTimes(args: Record<string, unknown>): Promise<unknown> {
  const [lat, lon] = await resolveLocation(
    args.location_name as string | undefined,
    args.latitude as number | undefined,
    args.longitude as number | undefined
  );

  const startDate = args.start_date as string | undefined;
  const endDate = args.end_date as string | undefined;

  if (startDate || endDate) {
    if (!startDate || !endDate) {
      throw new Error("Provide both start_date and end_date (YYYY-MM-DD) for a date range.");
    }
    const ms = /^(\d{4})-(\d{2})-(\d{2})$/.exec(startDate);
    const me = /^(\d{4})-(\d{2})-(\d{2})$/.exec(endDate);
    if (!ms || !me) throw new Error("Invalid start_date or end_date. Expected YYYY-MM-DD.");
    const startUtc = Date.UTC(parseInt(ms[1], 10), parseInt(ms[2], 10) - 1, parseInt(ms[3], 10));
    const endUtc = Date.UTC(parseInt(me[1], 10), parseInt(me[2], 10) - 1, parseInt(me[3], 10));
    if (endUtc < startUtc) throw new Error("end_date must be on or after start_date.");
    const spanDays = Math.floor((endUtc - startUtc) / 86400000) + 1;
    if (spanDays > MAX_RANGE_DAYS) {
      throw new Error(`Date range cannot exceed ${MAX_RANGE_DAYS} days.`);
    }

    const months: Array<[number, number]> = [];
    let y = parseInt(ms[1], 10);
    let m = parseInt(ms[2], 10);
    const endY = parseInt(me[1], 10);
    const endM = parseInt(me[2], 10);
    while (y < endY || (y === endY && m <= endM)) {
      months.push([y, m]);
      if (m === 12) { y += 1; m = 1; } else { m += 1; }
    }

    const fetched = await Promise.all(months.map(([yr, mo]) => fetchMonthFormatted(lat, lon, yr, mo)));
    const prayers = fetched
      .flatMap((r) => r.prayers)
      .filter((p) => p.date >= startDate && p.date <= endDate);

    return {
      current_time_utc: fetched[0]?.currentTimeUtc ?? getCurrentTimeUtc().slice(0, 19) + "Z",
      zone: fetched[0]?.zone,
      start_date: startDate,
      end_date: endDate,
      count: prayers.length,
      prayers,
      derived_times: DERIVED_TIMES_NOTE,
    };
  }

  const now = new Date();
  const dateFilter = args.date as string | undefined;
  let month = (args.month as number) ?? now.getUTCMonth() + 1;
  let year = (args.year as number) ?? now.getUTCFullYear();

  if (dateFilter) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateFilter);
    if (!m) throw new Error(`Invalid date '${dateFilter}'. Expected YYYY-MM-DD.`);
    year = parseInt(m[1], 10);
    month = parseInt(m[2], 10);
  }

  const result = await fetchMonthFormatted(lat, lon, year, month);
  const prayers = dateFilter
    ? result.prayers.filter((p) => p.date === dateFilter)
    : result.prayers;

  return {
    current_time_utc: result.currentTimeUtc,
    zone: result.zone,
    prayers,
    derived_times: DERIVED_TIMES_NOTE,
  };
}

async function toolFindMosques(args: Record<string, unknown>): Promise<unknown> {
  const [lat, lon] = await resolveLocation(
    args.location_name as string | undefined,
    args.latitude as number | undefined,
    args.longitude as number | undefined
  );
  const distKm = (args.distance_km as number) ?? 5;
  const mosqueList: Array<Record<string, unknown>> = [];

  // 1. Primary: JejakMasjid (mode: "map" for wide coverage)
  try {
    const places = await fetchNearby({
      latitude: lat,
      longitude: lon,
      radiusKm: distKm,
      mode: "map",
    });

    for (const p of places) {
      const dist = p.distanceKm != null ? Math.round(p.distanceKm * 100) / 100 : undefined;
      mosqueList.push({
        name: p.name.trim(),
        type: p.type,
        distance_km: dist,
        coordinates: { latitude: p.latitude, longitude: p.longitude },
        google_maps_link: p.googleMapsLink,
        waze_link: p.wazeLink,
        ...(p.direction ? { direction: p.direction } : {}),
        ...(p.url ? { url: p.url } : {}),
        ...(p.kursusHaji != null ? { kursus_haji: p.kursusHaji } : {}),
      });
    }
  } catch (err) {
    console.warn("JejakMasjid query failed or outside region:", err);
  }

  // 2. Fallback for Malaysia: JAKIM e-solat SISMIM API
  if (mosqueList.length === 0 && isMalaysia(lat, lon)) {
    try {
      const url = `https://www.e-solat.gov.my/index.php?r=esolatApi/nearestMosque&lat=${lat}&long=${lon}&dist=${distKm}`;
      const res = await fetch(url);
      if (res.ok) {
        const data = (await res.json()) as { locationData?: Array<Record<string, unknown>> };
        for (const item of data.locationData ?? []) {
          const mLat = parseFloat(item.latitud as string);
          const mLon = parseFloat(item.longitud as string);
          mosqueList.push({
            name: (item.nama_masjid as string).trim(),
            type: "masjid",
            distance_km: haversineKm(lat, lon, mLat, mLon),
            coordinates: { latitude: mLat, longitude: mLon },
            google_maps_link: `https://maps.google.com/?q=${mLat},${mLon}`,
            waze_link: `https://waze.com/ul?ll=${mLat},${mLon}&navigate=yes&z=10`,
          });
        }
      }
    } catch (err) {
      console.warn("JAKIM fallback error fetching mosques:", err);
    }
  }

  mosqueList.sort((a, b) => ((a.distance_km as number) ?? 0) - ((b.distance_km as number) ?? 0));
  return mosqueList.slice(0, 15);
}

async function toolGetIslamicEvents(args: Record<string, unknown>): Promise<unknown> {
  let localRoute = true;
  try {
    const [lat, lon] = await resolveLocation(
      args.location_name as string | undefined,
      args.latitude as number | undefined,
      args.longitude as number | undefined
    );
    localRoute = isMalaysia(lat, lon);
  } catch {
    localRoute = true;
  }

  const targetYear = (args.target_year as number) ?? new Date().getUTCFullYear();
  const events = await getIslamicEvents({
    year: targetYear,
    isMalaysia: localRoute,
  });

  return events.map((e) => ({
    event_name: e.eventName,
    gregorian_date: e.gregorianDate,
    hijri_date: e.hijriDate,
  }));
}

// ─── MCP Request Router ────────────────────────────────────────────────────────

async function handleMCP(req: MCPRequest): Promise<MCPResponse> {
  const id = req.id ?? null;

  try {
    switch (req.method) {
      case "initialize":
        return {
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "esolat-mcp", version: "2.3.0" },
            instructions: SERVER_INSTRUCTIONS,
          },
        };

      case "notifications/initialized":
        return { jsonrpc: "2.0", id, result: {} };

      case "tools/list":
        return { jsonrpc: "2.0", id, result: { tools: TOOLS } };

      case "tools/call": {
        const { name, arguments: args = {} } = (req.params ?? {}) as {
          name: string;
          arguments?: Record<string, unknown>;
        };

        let result: unknown;
        switch (name) {
          case "get_current_time":
            result = {
              current_time_utc: getCurrentTimeUtc().slice(0, 19) + "Z",
              source: "server",
            };
            break;
          case "get_next_prayer":
            result = await toolGetNextPrayer(args);
            break;
          case "get_monthly_prayer_times":
            result = await toolGetPrayerTimes(args);
            break;
          case "find_nearest_mosques":
            result = await toolFindMosques(args);
            break;
          case "get_yearly_islamic_events":
            result = await toolGetIslamicEvents(args);
            break;
          default:
            return {
              jsonrpc: "2.0",
              id,
              error: { code: -32601, message: `Unknown tool: ${name}` },
            };
        }

        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      }

      case "ping":
        return { jsonrpc: "2.0", id, result: {} };

      default:
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32601, message: `Method not found: ${req.method}` },
        };
    }
  } catch (err) {
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32000,
        message: err instanceof Error ? err.message : "Internal server error",
      },
    };
  }
}

// ─── Health Dashboard ──────────────────────────────────────────────────────────

async function checkUpstream(url: string, method = "GET"): Promise<string> {
  try {
    const opts: RequestInit =
      method === "POST"
        ? { method: "POST", body: new URLSearchParams({ data: "[out:json][timeout:2];out;" }) }
        : { method: "GET" };
    const res = await fetch(url, {
      ...opts,
      headers: { "User-Agent": "esolat-mcp-cf/2.1 (https://github.com/zubir2k/esolat-cfworker)" },
      signal: AbortSignal.timeout(4000),
    });
    return [200, 400, 404].includes(res.status) ? "CONNECTED" : "DEGRADED";
  } catch {
    return "UNREACHABLE";
  }
}

async function healthDashboard(): Promise<Response> {
  const now = new Date();
  const month = now.getUTCMonth() + 1;
  const year = now.getUTCFullYear();

  const [jakim, waktu, jejak, osm] = await Promise.all([
    checkUpstream("https://www.e-solat.gov.my/index.php?r=esolatApi/islamicevent&type=all"),
    checkUpstream(`https://api.waktusolat.app/v2/solat/gps/3.02/101.79?year=${year}&month=${month}`),
    checkUpstream("https://apiv2.jejakmasjid.my/api/ha/v1/masjids/nearby?lat=3.02&lon=101.79&radius_km=5"),
    checkUpstream("https://nominatim.openstreetmap.org/search?q=Kajang&format=json&limit=1"),
  ]);

  return Response.json({
    server: "esolat-mcp",
    edition: "Cloudflare Worker",
    status: "ONLINE",
    version: "2.3.0",
    timestamp: now.toISOString(),
    upstream_apis: {
      jejak_masjid: jejak,
      jakim_e_solat: jakim,
      waktu_solat_app: waktu,
      openstreetmap_nominatim: osm,
    },
  });
}

// ─── Main Fetch Handler ────────────────────────────────────────────────────────

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (!env.MCP_WEBHOOK_TOKEN) {
      return new Response(
        "Server misconfigured: MCP_WEBHOOK_TOKEN secret is not set.\n" +
          "Run: wrangler secret put MCP_WEBHOOK_TOKEN",
        { status: 500 }
      );
    }
    const token = env.MCP_WEBHOOK_TOKEN;
    const expectedPrefix = `/mcp/${token}`;

    // Root landing page
    if (path === "/" || path === "") {
      return new Response(
        `esolat-mcp (Cloudflare Worker) is running!\n\n` +
          `Recommended (Authorization: Bearer <TOKEN>):\n` +
          `  Health dashboard:  ${url.origin}/health\n` +
          `  MCP endpoint:      ${url.origin}/mcp\n\n` +
          `Legacy path auth:\n` +
          `  Health dashboard:  ${url.origin}/mcp/<TOKEN>/health\n` +
          `  MCP endpoint:      ${url.origin}/mcp/<TOKEN>/mcp\n\n` +
          `Replace <TOKEN> with your MCP_WEBHOOK_TOKEN secret.`,
        { headers: { "Content-Type": "text/plain" } }
      );
    }

    // OPTIONS pre-flight (for M365 Copilot / browser CORS) before auth check
    if (request.method === "OPTIONS") {
      return new Response(null, {
        status: 204,
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type, Authorization, Mcp-Session-Id",
        },
      });
    }

    // Authenticate via Authorization: Bearer <TOKEN> (preferred) OR legacy URL path /mcp/<TOKEN>/...
    const authHeader = request.headers.get("Authorization") ?? "";
    const bearerToken = authHeader.toLowerCase().startsWith("bearer ")
      ? authHeader.slice(7).trim()
      : "";
    const hasBearerAuth = Boolean(bearerToken) && timingSafeEqual(bearerToken, token);

    let subPath: string | null = null;
    if (hasBearerAuth && (path === "/mcp" || path === "/mcp/" || path === "/health" || path === "/health/")) {
      subPath = path;
    } else if (path === expectedPrefix || path.startsWith(expectedPrefix + "/")) {
      subPath = path.slice(expectedPrefix.length) || "/";
    }

    if (subPath === null) {
      return Response.json(
        { error: "Unauthorized: provide a valid Authorization: Bearer token or webhook token path." },
        { status: 401 }
      );
    }

    // ── Health dashboard (/health) ─────────────────────────────────────────────
    if (subPath === "/health" || subPath === "/health/") {
      return await healthDashboard();
    }

    // ── MCP Streamable HTTP endpoint (/mcp) ───────────────────────────────────
    if (subPath === "/mcp" || subPath === "/mcp/" || subPath === "/") {

      // GET — some clients probe the endpoint
      if (request.method === "GET") {
        return Response.json({
          jsonrpc: "2.0",
          result: { server: "esolat-mcp", transport: "streamable-http" },
        });
      }

      if (request.method !== "POST") {
        return new Response("Method Not Allowed", { status: 405 });
      }

      let body: MCPRequest | MCPRequest[];
      try {
        body = await request.json();
      } catch {
        return Response.json(
          { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
          { status: 400 }
        );
      }

      const corsHeaders = {
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "application/json; charset=utf-8",
      };

      // Batch support
      if (Array.isArray(body)) {
        const responses = await Promise.all(body.map(handleMCP));
        return new Response(JSON.stringify(responses), { headers: corsHeaders });
      }

      // Skip response for notifications (no id)
      if (body.method?.startsWith("notifications/")) {
        await handleMCP(body);
        return new Response(null, { status: 202, headers: corsHeaders });
      }

      const response = await handleMCP(body);
      return new Response(JSON.stringify(response), { headers: corsHeaders });
    }

    return Response.json({ error: "Not found" }, { status: 404 });
  },
};

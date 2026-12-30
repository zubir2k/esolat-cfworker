![CloudflareWorker](https://github.com/user-attachments/assets/89a2e7d4-7aaa-4de9-aa6b-ea97b18dc5bd)

[![GitHub Repo stars](https://img.shields.io/github/stars/zubir2k/esolat-cfworker?style=social)](https://github.com/zubir2k/esolat-cfworker/stargazers)
[![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-orange)](https://workers.cloudflare.com/)
[![MCP](https://img.shields.io/badge/MCP-Compatible-blue)](https://modelcontextprotocol.io/)
[![M365 Copilot](https://img.shields.io/badge/M365-Copilot%20Ready-0078D4)](https://adoption.microsoft.com/en-us/copilot/)
[![Buy](https://img.shields.io/badge/Belanja-Coffee-yellow.svg)](https://zubirco.de/buymecoffee)

Port of [esolat-mcp](https://github.com/zubir2k/esolat-mcp) to **Cloudflare Workers** as a fully stateless **MCP Streamable HTTP** server. \
No Docker. No Python. No server to manage. Runs on Cloudflare's global edge — free tier eligible.

## Features

- ✅ Full MCP `2025-03-26` Streamable HTTP protocol (JSON-RPC 2.0) with server `instructions`, bilingual tool titles, and `annotations`
- ✅ Compatible with **M365 Copilot**, Claude.ai, and any MCP HTTP client
- ✅ Token auth via **`Authorization: Bearer <TOKEN>`** header (recommended) or legacy URL path
- ✅ Health dashboard endpoint
- ✅ All 5 tools at full parity with `esolat-mcp`:
  - `get_next_prayer` — today's schedule, current waktu, exact countdown to next obligatory prayer, and `hijri_now` (rolls over at Maghrib)
  - `get_monthly_prayer_times` — JAKIM/e-Solat (Malaysia) or Aladhan (global), with single-date (`date`) or custom date-range (`start_date`/`end_date`, up to 62 days), `imsak`, `zone`, and `derived_times` notes
  - `find_nearest_mosques` — JejakMasjid API with JAKIM e-Solat fallback & Haversine km distances
  - `get_yearly_islamic_events` — JAKIM or Aladhan
  - `get_current_time` — current server UTC clock
- ✅ CORS headers for browser-based clients
- ✅ Batch JSON-RPC support

---

## Endpoints

| Path | Auth | Description |
|------|------|-------------|
| `/` | Public | Landing page with endpoint info |
| `/mcp` | `Authorization: Bearer <TOKEN>` *(recommended)* | **MCP endpoint** — point your client here |
| `/health` | `Authorization: Bearer <TOKEN>` *(recommended)* | Health dashboard (upstream API status) |
| `/mcp/<TOKEN>/mcp` | URL path *(legacy)* | Backward-compatible MCP endpoint |
| `/mcp/<TOKEN>/health` | URL path *(legacy)* | Backward-compatible health dashboard |

---

## Quick Deploy

### 1. Prerequisites

```bash
npm install -g wrangler
wrangler login
```

### 2. Clone & Install

```bash
git clone <this-repo>
cd esolat-cfworker
npm install
```

### 3. Set Your Secret Token

```bash
wrangler secret put MCP_WEBHOOK_TOKEN
# Enter a strong random token when prompted
# e.g.: openssl rand -hex 32
```

### 4. Deploy

```bash
npm run deploy
```

Your Worker will be live at:
```
https://esolat-mcp.<your-subdomain>.workers.dev
```

---

## Local Development

```bash
npm run dev
# Worker runs at http://localhost:8787
```

Test with curl:
```bash
# Initialize
curl -X POST http://localhost:8787/mcp/<TOKEN>/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"test","version":"1.0"}}}'

# List tools
curl -X POST http://localhost:8787/mcp/<TOKEN>/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# Get prayer times
curl -X POST http://localhost:8787/mcp/<TOKEN>/mcp \
  -H "Content-Type: application/json" \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"get_monthly_prayer_times","arguments":{"location_name":"Kajang"}}}'
```

---

## Architecture

```
Claude.ai / M365 Copilot
        │
        │  HTTPS POST (JSON-RPC 2.0)
        ▼
Cloudflare Workers Edge
  ┌─────────────────────────────┐
  │  Token auth (path-based)    │
  │  MCP protocol handler       │
  │  Tool dispatcher            │
  └─────────────────────────────┘
        │
        ├──► api.waktusolat.app  (Malaysia prayer times)
        ├──► e-solat.gov.my      (JAKIM mosque + events)
        ├──► api.aladhan.com     (Global fallback)
        └──► nominatim.osm.org   (Geocoding)
```
---

## Connecting to M365 Copilot

In **Microsoft 365 Copilot Studio** or **Copilot extensibility settings**:

1. Add a new **MCP connector**
2. Set the URL to:
   ```
   https://esolat-mcp.<your-subdomain>.workers.dev/mcp/<YOUR_TOKEN>/mcp
   ```
3. Transport: **Streamable HTTP**
4. No additional auth headers needed (token is in the path)

## Credits

- [e-solat](https://www.e-solat.gov.my/) JAKIM - For the official prayer times
- [WaktuSolat.app](https://waktusolat.app/) - Prayer Time by GPS
- [Model Context Protocol](https://modelcontextprotocol.io/) - For the MCP framework

## License

This project is licensed under the MIT License.

## Disclaimer & Data Source

### Important Notice & Reliability Disclaimer
This integration pulls data directly from the official **e-Solat JAKIM (Department of Islamic Development Malaysia)** portal. However, please note:

- **No Liability:** This integration is a community-driven project provided "as is" without any guarantees. The maintainer is **not solely or legally responsible** for any discrepancies, inaccuracies, delays, or omissions in prayer times or calendar dates.
- **Verify Important Times:** Users are strictly advised to regularly check and verify times against the official **[JAKIM eSolat Portal](https://www.e-solat.gov.my/)** or official local announcements, especially for critical obligations (e.g., fasting, community prayers).
- **Network & Upstream Dependencies:** Synchronization depends on upstream API availability and local network connectivity. Discrepancies caused by unexpected server updates from JAKIM or local server downtime are outside the control of this software.

*By using this tool, you acknowledge and agree that the developer holds no liability for missed schedules or data inaccuracies.*

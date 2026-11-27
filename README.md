# find-my-route

> **Live App:** **[https://find-my-route-173481798756.us-central1.run.app](https://find-my-route-173481798756.us-central1.run.app)**

Training for a hilly half marathon, rolling 10-miler, or fast flat 5K when you don't live near the race course is hard—matching mileage alone isn't enough if race day hits you with climbs and descents you never trained on.

**`find-my-route`** solves this by taking any target running event (from a GPX/TCX/CSV file, an event webpage URL, or even a screenshot of an elevation chart) and your starting location, then automatically generating and ranking nearby road and trail running routes whose **distance**, **total climbing/descending**, and **elevation profile shape** closely match race day.

---

## Screenshots

### Generated Nearby Routes, Interactive Map & Elevation Comparison
Matching the **Vermont 10 Miler** elevation profile around **Stowe, VT** — showing ranked route candidates with similarity breakdowns (`Dist`, `Gain`, `Loss`, `Shape`), active and alternative routes on OpenStreetMap, and the overlaid Target vs. Candidate elevation profile:

![Generated routes on interactive Leaflet map with elevation profile comparison](docs/screenshots/route-map-results.png)

### Importing a Target Event from an Elevation Chart Screenshot
Uploading or pasting an elevation profile screenshot into the **Elevation Image** tab — Gemini on Vertex AI infers units, samples 1-mile intervals, and imputes between-mile elevation changes into a ready-to-match target profile:

![Elevation chart image import and Gemini imputed target elevation profile preview](docs/screenshots/elevation-image-import.png)

---

## Features

- **Flexible Target Event Input** (`POST /api/import-event`):
  - Upload or paste **GPX**, **TCX**, or **CSV/TSV** route/elevation files.
  - Import directly from an **event webpage URL** (or pasted HTML) with SSRF protection.
  - Upload or clipboard-paste an **elevation profile chart image** (`PNG`, `JPEG`, `WebP`, `GIF`), analyzed server-side via **Gemini on Vertex AI** to infer units, sample 1-mile intervals, and impute between-mile elevation changes.
- **Starting Location Input** (`GET /api/geocode`):
  - Browser geolocation (`Use My Location`) or manual entry (city, address, or `lat, lon` coordinates) via Photon and Nominatim.
- **Nearby Route Generation & Comparison** (`POST /api/generate-routes`):
  - Generates nearby pedestrian loops and out-and-backs on real road/trail networks using open routing and elevation APIs.
  - Displays ranked routes on an interactive **Leaflet** map with a dual-series **Recharts** elevation profile overlay, chart-to-map hover sync, `km`/`mi` unit toggle, and **GPX 1.1** export.

---

## Data Sources

All map, routing, geocoding, and elevation lookups rely on open public APIs (no API keys required), while elevation chart image extraction uses Google Cloud Vertex AI server-side:

| Category | Data Source / Endpoint | How It Is Used |
| :--- | :--- | :--- |
| **Geocoding** | **Direct Coordinate Parser** (local) | Immediately parses manual `lat, lon` queries without an external network call (`src/lib/geo/geocoder.ts`). |
| **Geocoding** | **Photon (Komoot)** (`photon.komoot.io/api/`) | Primary text geocoder for turning city names, addresses, or landmarks into starting coordinates (cached for 10 min). |
| **Geocoding** | **OpenStreetMap Nominatim** (`nominatim.openstreetmap.org/search`) | Fallback geocoder when Photon returns no results or fails, throttled to ≤ 1 request/sec with a custom User-Agent. |
| **Routing** | **Valhalla** (`valhalla1.openstreetmap.de/route`) | Primary pedestrian road/trail router (`pedestrian` costing with `use_hills` bias to match target hilliness). |
| **Routing** | **BRouter & Mirror** (`brouter.de/brouter`, `brouter.m11n.de/brouter-engine/brouter`) | First routing fallback using `hiking-mountain` / `hiking-beta` profiles; returns 3D GeoJSON with inline elevation coordinates. |
| **Routing** | **FOSSGIS OSRM Foot** (`routing.openstreetmap.de/routed-foot`) | Secondary pedestrian routing fallback (throttled to 300 ms intervals); geometry is then enriched via the DEM chain below. |
| **Elevation / DEM** | **AWS Mapzen Terrarium Tiles** (`s3.amazonaws.com/elevation-tiles-prod/terrarium`) | Primary DEM source for radial terrain probing and standalone elevation enrichment; decodes zoom-13 RGB PNG elevation tiles locally (cached 30 min) with no API rate-limit ceiling. |
| **Elevation / DEM** | **Valhalla Height** (`valhalla1.openstreetmap.de/height`) | Primary elevation enricher for Valhalla-routed paths, and fallback in the general DEM chain. |
| **Elevation / DEM** | **Open-Meteo Elevation** (`api.open-meteo.com/v1/elevation`) | Fallback DEM API queried in ≤ 100-coordinate batches with automatic cooldown on `429` daily limits. |
| **Elevation / DEM** | **OpenTopoData (Mapzen)** (`api.opentopodata.org/v1/mapzen`) | Final fallback DEM API queried in ≤ 100-coordinate batches, throttled to ≤ 1 request/sec. |
| **Map Tiles** | **OpenStreetMap Standard Tiles** (`tile.openstreetmap.org/{z}/{x}/{y}.png`) | Renders the interactive Leaflet basemap behind candidate route polylines and start/hover markers (`src/components/RouteMap.tsx`). |
| **Event Import** | **User Files & Event Webpages** (GPX, TCX, CSV, HTML/URL) | Parses uploaded/pasted files or SSRF-checked event webpages (extracting RunningAHEAD map iframes, linked GPX/TCX/KML files, or JSON-LD/OpenGraph/prose metadata). |
| **Image Imputation** | **Vertex AI — Gemini** (`gemini-2.5-flash`) | Called server-side via Google Application Default Credentials (`src/lib/parsers/imageImporter.ts`) to inspect uploaded/pasted elevation chart images, infer units, sample 1-mile intervals, and impute between-mile elevation changes. |

> **Resilience & Caching**: Routing and DEM providers in [`src/lib/geo/routing.ts`](src/lib/geo/routing.ts) use per-provider failure cooldowns with half-open recovery probes, a 30-minute spatial elevation grid cache (~44 m grid cells), a 30-minute Terrarium tile cache, and a 15-minute radial terrain probe cache to stay fast and resilient under public API rate limits.

---

## How the Route-Finding Algorithm Works

Implemented in [`src/lib/geo/routeGenerator.ts`](src/lib/geo/routeGenerator.ts), [`src/lib/geo/routing.ts`](src/lib/geo/routing.ts), and [`src/lib/matching/profile.ts`](src/lib/matching/profile.ts):

### 1. Terrain Probing & Compass Bearing Selection
Before routing any roads, `probeSurroundingTerrain()` casts **12 radial rays** (every 30° around the starting point) at 3 distances (`12%`, `25%`, and `40%` of the target distance — 37 points total) and queries DEM elevations:
- **Flat targets** (`relief < 25 m` and `|net| < 15 m`): prefers directions with minimal elevation range/relief and penalizes below-sea-level water points (`< -10 m`).
- **Hilly targets**: prefers directions whose elevation range approaches `0.8 × expectedRelief` (penalizing overly flat directions 3× more heavily than slightly hillier ones).
- Bearings are ordered with **≥ 45° angular separation** first so generated candidates explore distinct directions around the start.

### 2. Waypoint Templates & Hilliness Bias
`buildCandidateSpecs()` and `buildWaypointsForSpec()` construct 5–8 candidate templates along the top-ranked bearings:
- **Triangle loop**: `start → wp1 (−30°) → wp2 (+30°) → start`
- **Diamond loop**: `start → wp1 (−35°) → wp2 (0°, 1.414× leg) → wp3 (+35°) → start`
- **Out-and-back**: `start → turnaround → start`

Initial leg lengths divide the target distance by an estimated road-winding factor (`INITIAL_TORTUOSITY = 1.28`). A hilliness preference `useHills = clamp((targetGain / targetKm) / 30, 0.1, 1.0)` is passed to the routing engine so hillier target races favor hillier roads and trails.

### 3. Multi-Wave Live Routing & Adaptive Distance Scaling
Each candidate template is routed on real pedestrian/foot networks (Valhalla `pedestrian` → BRouter → FOSSGIS OSRM Foot fallback) and enriched with elevation data (Valhalla `/height`, AWS Mapzen Terrarium DEM tiles, Open-Meteo, or OpenTopoData) within a 26-second request budget:
- **Wave 1**: Routes primary specs concurrently (concurrency limit 2, staggered by 150 ms).
- **Wave 2 (Adaptive Rescaling)**: For any candidate landing outside **±15%** of the target distance, scales its waypoint radius by `targetDistance / actualDistance` (clamped `[0.45, 2.2]`, cumulative scale `[0.35, 3.0]`) and re-routes closest-first (up to 2 retries per spec).
- **Wave 3 (Backups)**: Executes additional backup specs only if fewer than `maxResults` deduplicated in-tolerance routes have been found.

### 4. Profile Normalization & DEM Noise Filtering
`buildCandidateProfileData()` computes cumulative Haversine distances along the routed coordinates, applies a **`2.5 m` deadband** when summing elevation gain and loss (suppressing DEM jitter), and resamples both target and candidate curves onto **100 uniformly spaced normalized distance points** (`0%` to `100%`).

### 5. Filtering, Ranking & Deduplication
- Routes within **±15%** of the target distance are ranked by `overallScore` descending. (If no candidate hits ±15%, the closest best-effort routes are returned with a warning.)
- Near-duplicate routes are removed whenever two routes are within **5%** of the same length **and** **≥ 80%** of 20 evenly sampled points lie within **50 m** of an already-kept higher-scoring route.

---

## How the Percentage Match (`overallScore`) Is Scored

Implemented in [`src/lib/matching/similarity.ts`](src/lib/matching/similarity.ts) (`scoreRouteSimilarity`). The overall match percentage (`0–100%`) is a weighted composite of four `0–100` sub-scores:

```text
overallScore = 0.30 * distanceScore
             + 0.20 * elevationGainScore
             + 0.15 * elevationLossScore
             + 0.35 * shapeScore
```

| Component | Weight | Formula | Purpose |
| :--- | :---: | :--- | :--- |
| **Distance** (`distanceScore`) | **30%** | `100 * (1 - |candDist - targetDist| / (0.15 * targetDist))` | `100%` at exact distance, dropping linearly to `0%` at the `±15%` boundary (clamped `[0, 100]`). |
| **Elevation Gain** (`elevationGainScore`) | **20%** | `100 * (1 - |candGain - targetGain| / max(targetGain, candGain, 20m))` | Compares total climbing. The `20 m` floor prevents small noise differences on flat courses from dominating the score. |
| **Elevation Loss** (`elevationLossScore`) | **15%** | `100 * (1 - |candLoss - targetLoss| / max(targetLoss, candLoss, 20m))` | Compares total descending using the same `20 m` floor. |
| **Profile Shape** (`shapeScore`) | **35%** | `0.60 * rmseScore + 0.40 * corrScore` | Compares the **mean-centered** 100-point elevation curves so absolute altitude above sea level does not penalize a match. |

### Inside Profile Shape (`shapeScore`)
Both the target and candidate 100-point elevation profiles have their mean elevation subtracted (`dt[i] = target[i] - meanTarget`, `dc[i] = cand[i] - meanCand`) so that training at sea level for an inland or mountain race with the same hills still scores highly:

- **Amplitude / Height Match — `rmseScore` (60% of shape)**:
  - `rmse = sqrt(mean((dc[i] - dt[i])^2))`
  - `rmseScale = max(20m, 0.25 * max(targetRange, candRange))`
  - `rmseScore = 100 * exp(-rmse / rmseScale)`
  - Rewards climbs and descents of similar magnitude occurring at the same relative points along the course.
- **Directional Timing Match — `corrScore` (40% of shape)**:
  - Computes the Pearson correlation `r` (`[-1, 1]`) between `dt` and `dc`, mapped to `[0, 100]` via `((r + 1) / 2) * 100`.
  - Edge cases: two flat routes (both `< 2 m` elevation range) score `r = 1.0` (`100%`); one flat route vs. one hilly route scores `r = 0.0` (`50%`).

---

## Local Development

```bash
npm install
npm run dev
```

Open [http://localhost:3000](http://localhost:3000).

### Vertex AI Configuration (for Elevation Profile Image Upload/Paste)
Elevation image imputation calls Gemini on Vertex AI server-side using Google Application Default Credentials (`google-auth-library`):

- `GOOGLE_CLOUD_PROJECT` or `VERTEX_AI_PROJECT` — GCP project ID (e.g., `mullan-gmail-com`)
- `VERTEX_AI_LOCATION` — Vertex AI region (default: `us-central1`)
- `GEMINI_MODEL` — Gemini model name (default: `gemini-2.5-flash`)
- `GOOGLE_APPLICATION_CREDENTIALS` — optional path to service account JSON locally (Cloud Run uses its attached runtime service account automatically; ensure `aiplatform.googleapis.com` is enabled and the service account has `roles/aiplatform.user`).

### Verification & Tests

```bash
npm run typecheck
npm run lint
npm run build
npm run test:unit
npm run test:integration
npx playwright test --config=e2e/playwright.config.ts
```

Optional live Vertex AI check against the sample Vermont 10 Miler elevation chart:

```bash
RUN_LIVE_VERTEX_CHECK=1 npx vitest run tests/unit/parsers/imageImporter.test.ts
```

---

## Deployment (Docker, Cloud Build & Cloud Run)

Build the container image with Google Cloud Build using [`cloudbuild.yaml`](cloudbuild.yaml) and [`Dockerfile`](Dockerfile):

```bash
gcloud builds submit --config=cloudbuild.yaml --project=mullan-gmail-com .
```

Deploy to Google Cloud Run:

```bash
gcloud run deploy find-my-route \
  --project=mullan-gmail-com \
  --region=us-central1 \
  --image=us-central1-docker.pkg.dev/mullan-gmail-com/cloud-run-source-deploy/find-my-route:latest \
  --allow-unauthenticated \
  --set-env-vars="GOOGLE_CLOUD_PROJECT=mullan-gmail-com,VERTEX_AI_PROJECT=mullan-gmail-com,VERTEX_AI_LOCATION=us-central1"
```

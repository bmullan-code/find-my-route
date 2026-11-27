import { describe, expect, it } from "vitest";
import { GET as geocodeGet, POST as geocodePost } from "@/app/api/geocode/route";
import { POST as generateRoutesPost } from "@/app/api/generate-routes/route";

describe("/api/geocode & /api/generate-routes route handlers", () => {
  it("GET /api/geocode resolves direct coordinates and rejects invalid input", async () => {
    const okReq = new Request(
      "http://localhost:3000/api/geocode?q=42.3551,-71.0656"
    );
    const okRes = await geocodeGet(okReq);
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.results).toHaveLength(1);
    expect(okJson.results[0]).toMatchObject({
      lat: 42.3551,
      lon: -71.0656,
      provider: "coordinates",
    });

    const missingReq = new Request("http://localhost:3000/api/geocode");
    const missingRes = await geocodeGet(missingReq);
    expect(missingRes.status).toBe(400);
    const missingJson = await missingRes.json();
    expect(missingJson.error.code).toBe("INVALID_INPUT");

    const badCoordReq = new Request(
      "http://localhost:3000/api/geocode?q=95.0,-71.0"
    );
    const badCoordRes = await geocodeGet(badCoordReq);
    expect(badCoordRes.status).toBe(400);
    const badCoordJson = await badCoordRes.json();
    expect(badCoordJson.error.code).toBe("INVALID_COORDINATES");
  });

  it("POST /api/geocode validates JSON body and resolves direct coordinates", async () => {
    const invalidJsonReq = new Request("http://localhost:3000/api/geocode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{bad json",
    });
    const invalidJsonRes = await geocodePost(invalidJsonReq);
    expect(invalidJsonRes.status).toBe(400);
    expect((await invalidJsonRes.json()).error.code).toBe("INVALID_JSON");

    const arrReq = new Request("http://localhost:3000/api/geocode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([]),
    });
    const arrRes = await geocodePost(arrReq);
    expect(arrRes.status).toBe(400);
    expect((await arrRes.json()).error.code).toBe("INVALID_JSON");

    const okReq = new Request("http://localhost:3000/api/geocode", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ q: "43.6242, -72.5185" }),
    });
    const okRes = await geocodePost(okReq);
    expect(okRes.status).toBe(200);
    const okJson = await okRes.json();
    expect(okJson.results[0].provider).toBe("coordinates");
  });

  it("POST /api/generate-routes validates request schema with structured 400 errors", async () => {
    const badJsonReq = new Request("http://localhost:3000/api/generate-routes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "not-json",
    });
    const badJsonRes = await generateRoutesPost(badJsonReq);
    expect(badJsonRes.status).toBe(400);
    expect((await badJsonRes.json()).error.code).toBe("INVALID_JSON");

    const badStartReq = new Request("http://localhost:3000/api/generate-routes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        start: { lat: 120, lon: -71 },
        targetEvent: {
          distanceMeters: 5000,
          elevationGainMeters: 50,
          elevationLossMeters: 50,
          profile: [
            { distMeters: 0, normDist: 0, eleMeters: 10 },
            { distMeters: 5000, normDist: 1, eleMeters: 20 },
          ],
        },
      }),
    });
    const badStartRes = await generateRoutesPost(badStartReq);
    expect(badStartRes.status).toBe(400);
    expect((await badStartRes.json()).error.code).toBe("INVALID_COORDINATES");

    const badEventReq = new Request("http://localhost:3000/api/generate-routes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        start: { lat: 42.3551, lon: -71.0656 },
        targetEvent: {
          distanceMeters: -500,
          elevationGainMeters: 50,
          elevationLossMeters: 50,
          profile: [{ distMeters: 0, normDist: 0, eleMeters: 10 }],
        },
      }),
    });
    const badEventRes = await generateRoutesPost(badEventReq);
    expect(badEventRes.status).toBe(400);
    expect((await badEventRes.json()).error.code).toBe("INVALID_INPUT");

    const badPrefsReq = new Request("http://localhost:3000/api/generate-routes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        start: { lat: 42.3551, lon: -71.0656 },
        targetEvent: {
          distanceMeters: 5000,
          elevationGainMeters: 50,
          elevationLossMeters: 50,
          profile: [
            { distMeters: 0, normDist: 0, eleMeters: 10 },
            { distMeters: 5000, normDist: 1, eleMeters: 20 },
          ],
        },
        preferences: { routeType: "invalid-type" },
      }),
    });
    const badPrefsRes = await generateRoutesPost(badPrefsReq);
    expect(badPrefsRes.status).toBe(400);
    expect((await badPrefsRes.json()).error.code).toBe("INVALID_INPUT");

    // distanceMeters bounds (0, -500, 50, 500000) -> 400 INVALID_INPUT
    for (const invalidDist of [0, -500, 50, 500_000]) {
      const badDistReq = new Request("http://localhost:3000/api/generate-routes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          start: { lat: 42.3551, lon: -71.0656 },
          targetEvent: {
            distanceMeters: invalidDist,
            elevationGainMeters: 50,
            elevationLossMeters: 50,
            profile: [
              { distMeters: 0, normDist: 0, eleMeters: 10 },
              { distMeters: 5000, normDist: 1, eleMeters: 20 },
            ],
          },
        }),
      });
      const badDistRes = await generateRoutesPost(badDistReq);
      expect(badDistRes.status).toBe(400);
      expect((await badDistRes.json()).error.code).toBe("INVALID_INPUT");
    }

    // non-string start.displayName -> 400 INVALID_INPUT
    const badDisplayNameReq = new Request("http://localhost:3000/api/generate-routes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        start: { lat: 42.3551, lon: -71.0656, displayName: 123 },
        targetEvent: {
          distanceMeters: 5000,
          elevationGainMeters: 50,
          elevationLossMeters: 50,
          profile: [
            { distMeters: 0, normDist: 0, eleMeters: 10 },
            { distMeters: 5000, normDist: 1, eleMeters: 20 },
          ],
        },
      }),
    });
    const badDisplayNameRes = await generateRoutesPost(badDisplayNameReq);
    expect(badDisplayNameRes.status).toBe(400);
    expect((await badDisplayNameRes.json()).error.code).toBe("INVALID_INPUT");

    // profile items missing both distMeters and normDist -> 400 INVALID_INPUT
    const missingProfileAxisReq = new Request(
      "http://localhost:3000/api/generate-routes",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          start: { lat: 42.3551, lon: -71.0656 },
          targetEvent: {
            distanceMeters: 5000,
            elevationGainMeters: 50,
            elevationLossMeters: 50,
            profile: [{ eleMeters: 10 }, { eleMeters: 20 }],
          },
        }),
      }
    );
    const missingProfileAxisRes = await generateRoutesPost(missingProfileAxisReq);
    expect(missingProfileAxisRes.status).toBe(400);
    expect((await missingProfileAxisRes.json()).error.code).toBe("INVALID_INPUT");
  });
});

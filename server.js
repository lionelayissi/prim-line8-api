import http from "node:http";

const port = process.env.PORT || 3000;
const lineRef = "STIF:Line::C01378:";
const apiKey = process.env.PRIM_API_KEY;

let passageData = null;
let passageTime = 0;
let trafficData = null;
let trafficTime = 0;

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  });
  response.end(JSON.stringify(data, null, 2));
}

function getText(value) {
  if (Array.isArray(value)) {
    return value.map(getText).filter(Boolean).join(" / ");
  }
  if (value && typeof value === "object") {
    return value.value || "";
  }
  return value || "";
}

function cleanName(name) {
  return name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

async function getPassageData() {
  if (passageData && Date.now() - passageTime < 60_000) {
    return passageData;
  }

  const url = new URL("https://prim.iledefrance-mobilites.fr/marketplace/requete-ligne");
  url.searchParams.set("LineRef", lineRef);

  const response = await fetch(url, {
    headers: { Accept: "application/json", apikey: apiKey },
  });

  if (!response.ok) {
    throw new Error(`PRIM passages : code ${response.status}`);
  }

  passageData = await response.json();
  passageTime = Date.now();
  return passageData;
}

async function getTrafficData() {
  if (trafficData && Date.now() - trafficTime < 60_000) {
    return trafficData;
  }

  const trafficUrl = "https://prim.iledefrance-mobilites.fr/marketplace/v2/navitia/line_reports/lines/line%3AIDFM%3AC01378/line_reports?count=100";
  const response = await fetch(trafficUrl, {
    headers: { Accept: "application/json", apikey: apiKey },
  });

  if (!response.ok) {
    throw new Error(`PRIM info trafic : code ${response.status}`);
  }

  trafficData = await response.json();
  trafficTime = Date.now();
  return trafficData;
}

function getDepartures(data, stationWanted) {
  const deliveries = data.Siri?.ServiceDelivery?.EstimatedTimetableDelivery || [];
  const departures = [];

  for (const delivery of deliveries) {
    const frames = delivery.EstimatedJourneyVersionFrame || [];

    for (const frame of frames) {
      const journeys = frame.EstimatedVehicleJourney || [];

      for (const journey of journeys) {
        const calls = journey.EstimatedCalls?.EstimatedCall || [];
        const destination = getText(journey.DestinationName);

        for (const call of calls) {
          const station = getText(call.StopPointName);
          if (cleanName(station) !== cleanName(stationWanted)) continue;

          const time = call.ExpectedDepartureTime || call.ExpectedArrivalTime;
          const minutes = Math.ceil((Date.parse(time) - Date.now()) / 60_000);
          if (!Number.isFinite(minutes) || minutes < 0) continue;

          departures.push({
            station,
            destination,
            stopPointRef: getText(call.StopPointRef),
            time,
            minutes,
            status: call.DepartureStatus || "",
          });
        }
      }
    }
  }

  departures.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return departures.slice(0, 12);
}

function getTrafficMessages(data) {
  const disruptions = data.disruptions || [];

  return disruptions.map((item) => {
    const messages = (item.messages || [])
      .map((message) => (message.text || "").replace(/<\/?p>/g, "").trim())
      .filter(Boolean);

    return {
      id: item.id || "",
      cause: getText(item.cause),
      severity: getText(item.severity?.name),
      start: item.application_periods?.[0]?.begin || "",
      end: item.application_periods?.[0]?.end || "",
      messages: [...new Set(messages)],
    };
  });
}

const server = http.createServer(async (request, response) => {
  if (request.method === "OPTIONS") {
    response.writeHead(204, {
      "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
    });
    response.end();
    return;
  }

  const url = new URL(request.url, `http://${request.headers.host}`);

  if (url.pathname === "/api/health") {
    sendJson(response, 200, { ok: true, line: "8" });
    return;
  }

  if (request.method !== "GET") {
    sendJson(response, 404, { error: "Route introuvable." });
    return;
  }

  if (url.pathname !== "/api/departures" && url.pathname !== "/api/traffic") {
    sendJson(response, 404, { error: "Route introuvable." });
    return;
  }

  if (!apiKey) {
    sendJson(response, 503, { error: "Ajoute ton jeton dans le fichier .env." });
    return;
  }

  try {
    if (url.pathname === "/api/traffic") {
      const data = await getTrafficData();
      sendJson(response, 200, {
        line: "8",
        incidents: getTrafficMessages(data),
        incidentCount: data.disruptions?.length ?? 0,
      });
      return;
    }

    const station = url.searchParams.get("station");
    if (!station) {
      sendJson(response, 400, { error: "Ajoute le nom de la station dans ?station=." });
      return;
    }

    const data = await getPassageData();
    sendJson(response, 200, {
      line: "8",
      station,
      departures: getDepartures(data, station),
    });
  } catch (error) {
    sendJson(response, 502, { error: error.message });
  }
});

server.listen(port, () => {
  console.log(`Serveur lancé sur http://localhost:${port}`);
});


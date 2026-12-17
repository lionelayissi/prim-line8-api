import http from "node:http";

const port = process.env.PORT || 3000;
const lineRef = "STIF:Line::C01378:";
const navitiaLine = "line:IDFM:C01378";
const apiKey = process.env.PRIM_API_KEY;
const baseUrl = "https://prim.iledefrance-mobilites.fr/marketplace";

let passageCache;
let passageCacheTime = 0;

function sendJson(response, status, data) {
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": process.env.ALLOWED_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, OPTIONS",
  });
  response.end(JSON.stringify(data, null, 2));
}

function text(value) {
  if (Array.isArray(value)) return value.map(text).filter(Boolean).join(" / ");
  if (value && typeof value === "object") return value.value || value.name || "";
  return value || "";
}

function clean(value) {
  return String(value || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .toLowerCase();
}

async function prim(path, params = {}, useNavitia = false) {
  const prefix = useNavitia ? `${baseUrl}/v2/navitia` : baseUrl;
  const url = new URL(`${prefix}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }

  const response = await fetch(url, {
    headers: { Accept: "application/json", apikey: apiKey },
  });
  if (!response.ok) throw new Error(`PRIM ${path} : code ${response.status}`);
  return response.json();
}

async function getPassages() {
  if (passageCache && Date.now() - passageCacheTime < 30_000) return passageCache;
  passageCache = await prim("requete-ligne", { LineRef: lineRef });
  passageCacheTime = Date.now();
  return passageCache;
}

function departuresFor(data, wanted) {
  const result = [];
  const deliveries = data.Siri?.ServiceDelivery?.EstimatedTimetableDelivery || [];

  for (const delivery of deliveries) {
    for (const frame of delivery.EstimatedJourneyVersionFrame || []) {
      for (const journey of frame.EstimatedVehicleJourney || []) {
        const destination = text(journey.DestinationName);
        for (const call of journey.EstimatedCalls?.EstimatedCall || []) {
          const station = text(call.StopPointName);
          if (clean(station) !== clean(wanted)) continue;

          // Une arrivée au terminus n'est pas un départ depuis cette station.
          const time = call.ExpectedDepartureTime;
          if (!time || clean(destination) === clean(station)) continue;

          const minutes = Math.ceil((Date.parse(time) - Date.now()) / 60_000);
          if (!Number.isFinite(minutes) || minutes < 0) continue;

          result.push({
            station,
            destination,
            stopPointRef: text(call.StopPointRef),
            time,
            minutes,
            status: call.DepartureStatus || "",
          });
        }
      }
    }
  }

  result.sort((a, b) => Date.parse(a.time) - Date.parse(b.time));
  return result.slice(0, 12);
}

function unwrap(place) {
  return place.stop_area || place.stop_point || place;
}

async function findStation(name) {
  const data = await prim("places", { q: name, count: "20" }, true);
  const places = data.places || [];
  const matches = places
    .map(unwrap)
    .filter((item) => item?.id && clean(item.name) === clean(name));
  const station = matches.find((item) => String(item.id).startsWith("stop_area:"));
  if (!station) throw new Error(`Station « ${name} » introuvable dans les données PRIM.`);
  return station;
}

function formatLines(data) {
  return (data.lines || []).map((line) => ({
    name: line.name || "",
    code: line.code || "",
    mode: text(line.commercial_mode?.name || line.physical_modes?.[0]?.name),
    id: line.id || "",
  }));
}

function formatAccessPoints(data) {
  return (data.access_points || []).map((point) => ({
    name: point.name || "",
    code: point.access_point_code || "",
    id: point.id || "",
    coordinates: point.coord || null,
    isEntrance: point.is_entrance ?? null,
    isExit: point.is_exit ?? null,
  }));
}

function formatStopPoints(data) {
  return (data.stop_points || []).map((point) => ({
    name: point.name || "",
    label: point.label || "",
    id: point.id || "",
    coordinates: point.coord || null,
    equipments: point.equipments || [],
  }));
}

function formatEquipmentReports(data) {
  const reports = data.equipment_reports || [];
  return reports.flatMap((report) => (report.stop_area_equipments || []).map((item) => ({
    station: item.stop_area?.name || "",
    equipments: (item.equipment_details || []).map((equipment) => ({
      name: equipment.name || "",
      type: equipment.embedded_type || "",
      status: equipment.current_availability?.status || "",
      cause: text(equipment.current_availability?.cause?.label),
      effect: text(equipment.current_availability?.effect?.label),
      periods: equipment.current_availability?.periods || [],
    })),
  })));
}

function formatIncidents(data) {
  return (data.disruptions || []).map((item) => ({
    id: item.id || "",
    cause: text(item.cause),
    severity: text(item.severity?.name),
    start: item.application_periods?.[0]?.begin || "",
    end: item.application_periods?.[0]?.end || "",
    messages: [...new Set((item.messages || []).map((message) =>
      (message.text || "").replace(/<\/?p>/g, "").trim()
    ).filter(Boolean))],
  }));
}

async function stationInfo(name) {
  const station = await findStation(name);
  const stationUri = `stop_areas%2F${encodeURIComponent(station.id)}`;

  const requests = await Promise.allSettled([
    getPassages(),
    prim(`${stationUri}`, { depth: "2" }, true),
    prim(`${stationUri}/stop_points`, { count: "100" }, true),
    prim(`${stationUri}/lines`, { count: "100" }, true),
    prim(`${stationUri}/access_points`, { count: "100" }, true),
    prim(`line_reports/${stationUri}/line_reports`, { count: "100" }, true),
    prim(`${stationUri}/equipment_reports`, { count: "100" }, true),
  ]);
  const [passages, details, points, lines, accessPoints, traffic, equipment] = requests.map((result) =>
    result.status === "fulfilled" ? result.value : null
  );

  if (!passages) throw requests[0].reason;

  const allLines = formatLines(lines || {});
  const connections = allLines.filter((line) => line.code !== "8");
  const serviceStatus = {
    passages: passages ? "disponible" : "indisponible",
    station: details ? "disponible" : "indisponible",
    pointsArret: points ? "disponible" : "indisponible",
    correspondances: lines ? "disponible" : "indisponible",
    sorties: accessPoints ? "disponible" : "indisponible",
    incidents: traffic ? "disponible" : "indisponible",
    equipements: equipment ? "disponible" : "indisponible",
  };
  const dataErrors = requests
    .map((result, index) => ({ result, index }))
    .filter(({ result }) => result.status === "rejected")
    .map(({ result, index }) => ({
      source: ["passages", "station", "pointsArret", "correspondances", "sorties", "incidents", "equipements"][index],
      message: result.reason?.message || "La source n'a pas répondu.",
    }));

  return {
    line: "8",
    station: {
      name: station.name,
      label: station.label || details?.stop_areas?.[0]?.label || "",
      id: station.id,
      coordinates: station.coord || details?.stop_areas?.[0]?.coord || null,
      codes: station.codes || details?.stop_areas?.[0]?.codes || [],
    },
    lignesDesservantLaStation: allLines,
    correspondances: connections,
    pointsArret: formatStopPoints(points || {}),
    sorties: formatAccessPoints(accessPoints || {}),
    equipementsEtAccessibilite: formatEquipmentReports(equipment || {}),
    departures: departuresFor(passages, station.name),
    incidents: formatIncidents(traffic || {}),
    disponibiliteDesDonnees: serviceStatus,
    erreursDeSources: dataErrors,
    note: "La réponse rassemble les informations publiées par PRIM/Navitia. Une liste vide signifie que la source n'a pas fourni ces données pour cette station.",
  };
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
  if (request.method !== "GET") {
    sendJson(response, 404, { error: "Route introuvable." });
    return;
  }
  if (url.pathname === "/api/health") {
    sendJson(response, 200, { ok: true, line: "8" });
    return;
  }
  if (url.pathname !== "/api/station") {
    sendJson(response, 404, { error: "Utilise /api/station?station=Balard." });
    return;
  }
  if (!apiKey) {
    sendJson(response, 503, { error: "Ajoute PRIM_API_KEY dans les variables d'environnement." });
    return;
  }

  const station = url.searchParams.get("station");
  if (!station) {
    sendJson(response, 400, { error: "Ajoute le nom de la station dans ?station=." });
    return;
  }

  try {
    sendJson(response, 200, await stationInfo(station));
  } catch (error) {
    sendJson(response, 502, { error: error.message });
  }
});

server.listen(port, () => {
  console.log(`Serveur lancé sur le port ${port}`);
});

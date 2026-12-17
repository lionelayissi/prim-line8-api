import http from "node:http";

const port = process.env.PORT || 3000;
const lineRef = "STIF:Line::C01378:";
const navitiaLine = "line:IDFM:C01378";
const apiKey = process.env.PRIM_API_KEY;
const baseUrl = "https://prim.iledefrance-mobilites.fr/marketplace";

let passageCache;
let passageCacheTime = 0;
const stationCache = new Map();
let navitiaQueue = Promise.resolve();
let lastNavitiaRequest = 0;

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

function stationKey(value) {
  return clean(value).replace(/[’'‐‑‒–—-]/g, " ").replace(/\s+/g, " ").trim();
}

const officialLine8Transfers = [
  ["Balard", [["T2", "Tramway", "liaison à pied", "Suzanne Lenglen"], ["T3a", "Tramway"]]],
  ["La Motte-Picquet-Grenelle", [["6", "Métro"], ["10", "Métro"]]],
  ["Invalides", [["13", "Métro"], ["C", "RER"]]],
  ["Concorde", [["1", "Métro"], ["12", "Métro"]]],
  ["Madeleine", [["12", "Métro"], ["14", "Métro"]]],
  ["Opéra", [["3", "Métro"], ["7", "Métro"], ["A", "RER", "liaison à pied", "Auber"]]],
  ["Richelieu-Drouot", [["9", "Métro"]]],
  ["Grands Boulevards", [["9", "Métro"]]],
  ["Bonne Nouvelle", [["9", "Métro"]]],
  ["Strasbourg-Saint-Denis", [["4", "Métro"], ["9", "Métro"]]],
  ["République", [["3", "Métro"], ["5", "Métro"], ["9", "Métro"], ["11", "Métro"]]],
  ["Bastille", [["1", "Métro"], ["5", "Métro"]]],
  ["Reuilly-Diderot", [["1", "Métro"]]],
  ["Daumesnil", [["6", "Métro"]]],
  ["Porte Dorée", [["T3a", "Tramway"]]],
  ["Porte de Charenton", [["T3a", "Tramway"]]],
  ["Créteil-Université", [["Tvm", "Bus"]]],
].map(([station, lines]) => [stationKey(station), lines]);

function addOfficialTransfers(stationName, lines) {
  const result = [...lines];
  const entries = officialLine8Transfers.find(([name]) => name === stationKey(stationName))?.[1] || [];

  for (const [code, mode, liaison, transferStation] of entries) {
    const key = `${mode}:${clean(code)}`;
    const existing = result.find((line) => `${line.mode}:${clean(line.code || line.name)}` === key);
    if (existing) {
      if (liaison) existing.liaison = liaison;
      if (transferStation) existing.stationCorrespondance = transferStation;
      continue;
    }

    result.push({
      name: code,
      code,
      mode,
      id: mode === "RER" && code === "A" ? "line:IDFM:C01742" : "",
      ...(liaison ? { liaison } : {}),
      ...(transferStation ? { stationCorrespondance: transferStation } : {}),
      source: "correspondance officielle de la ligne 8",
    });
  }
  return result;
}

async function prim(path, params = {}, useNavitia = false) {
  const prefix = useNavitia ? `${baseUrl}/v2/navitia` : baseUrl;
  const url = new URL(`${prefix}/${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== "") url.searchParams.set(key, value);
  }

  const options = { headers: { Accept: "application/json", apikey: apiKey } };
  let response;

  if (useNavitia) {
    let release;
    const previous = navitiaQueue;
    navitiaQueue = new Promise((resolve) => { release = resolve; });
    await previous;

    const wait = Math.max(0, 250 - (Date.now() - lastNavitiaRequest));
    if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
    lastNavitiaRequest = Date.now();

    try {
      response = await fetch(url, options);
    } finally {
      release();
    }
  } else {
    response = await fetch(url, options);
  }

  if (!response.ok) {
    const retryAfter = response.headers.get("retry-after");
    const extra = retryAfter ? ` (réessaie après ${retryAfter} s)` : "";
    throw new Error(`PRIM ${path} : code ${response.status}${extra}`);
  }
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
    accessWays: (point.access_points || []).map((way) => ({
      name: way.name || "",
      code: way.access_point_code || "",
      id: way.id || "",
      isEntrance: way.is_entrance ?? null,
      isExit: way.is_exit ?? null,
      signpostedAs: way.signposted_as || "",
      reverseSignpostedAs: way.reversed_signposted_as || "",
      pathwayMode: way.pathway_mode ?? null,
      stairs: way.stair_count ?? null,
      lengthCm: way.length ?? null,
      walkingTimeSeconds: way.traversal_time ?? null,
    })),
  }));
}

function formatStationExits(points, accessPoints) {
  const ways = formatStopPoints(points).flatMap((point) => point.accessWays)
    .filter((way) => way.isExit === true);
  if (ways.length) {
    const uniqueWays = new Map();

    for (const way of ways) {
      const key = way.id || `${way.name}-${way.signpostedAs}`;
      const current = uniqueWays.get(key);
      const currentTime = current?.walkingTimeSeconds ?? Infinity;
      const newTime = way.walkingTimeSeconds ?? Infinity;

      if (!current || newTime < currentTime) uniqueWays.set(key, way);
    }

    return [...uniqueWays.values()];
  }

  return formatAccessPoints(accessPoints).map((point) => ({
    ...point,
    classification: "accès répertorié; entrée ou sortie non précisée par la source",
  }));
}

function disruptionLinks(objects) {
  return objects.flatMap((object) => {
    const details = object[object.embedded_type] || {};
    return [...(object.links || []), ...(details.links || [])]
      .filter((link) => link.type === "disruption" || link.rel === "disruptions")
      .map((link) => link.id);
  });
}

function parisNowKey() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Paris",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date());
  const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${values.year}${values.month}${values.day}T${values.hour}${values.minute}${values.second}`;
}

function isNotExpired(item) {
  const end = item.application_periods?.[0]?.end || "";
  return !end || end >= parisNowKey();
}

function matchesStation(object, station, stopPointIds) {
  const details = object[object.embedded_type] || {};
  return object.id === station.id
    || details.id === station.id
    || details.stop_area?.id === station.id
    || stopPointIds.has(object.id)
    || stopPointIds.has(details.id);
}

function formatIncidents(data, station, points) {
  const reports = (data.line_reports || []).filter((report) => report.line?.id === navitiaLine);
  const globalIds = new Set(reports.flatMap((report) => disruptionLinks([report.line || {}])));
  const stopPointIds = new Set((points.stop_points || []).map((point) => point.id));
  const impactedObjects = reports.flatMap((report) => report.pt_objects || []);
  const stationObjects = impactedObjects.filter((object) => matchesStation(object, station, stopPointIds));
  const stationIds = new Set(disruptionLinks(stationObjects));
  const relevantIds = new Set([...globalIds, ...stationIds]);

  return (data.disruptions || [])
    .filter((item) => relevantIds.has(item.id) && isNotExpired(item))
    .map((item) => ({
      id: item.id || "",
      cause: text(item.cause),
      severity: text(item.severity?.name),
      start: item.application_periods?.[0]?.begin || "",
      end: item.application_periods?.[0]?.end || "",
      messages: [...new Set((item.messages || []).map((message) =>
        (message.text || "").replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]*>/g, "").trim()
      ).filter(Boolean))],
      objetsImpactes: [...new Map(impactedObjects
        .filter((object) => disruptionLinks([object]).includes(item.id))
        .filter((object) => globalIds.has(item.id) || matchesStation(object, station, stopPointIds))
        .map((object) => {
          const details = object[object.embedded_type] || {};
          return [object.id, {
            name: details.name || object.name || "",
            id: object.id || "",
            type: object.embedded_type || "",
          }];
        })).values()],
    }));
}

async function stationInfo(name) {
  const cacheKey = clean(name);
  const cached = stationCache.get(cacheKey);
  if (cached && Date.now() < cached.expiresAt) return cached.data;

  const station = await findStation(name);
  const stationUri = `stop_areas%2F${encodeURIComponent(station.id)}`;

  const requests = await Promise.allSettled([
    getPassages(),
    prim(`${stationUri}`, { depth: "2" }, true),
    prim(`${stationUri}/stop_points`, { count: "100", depth: "2" }, true),
    prim(`${stationUri}/lines`, { count: "100" }, true),
    prim(`${stationUri}/access_points`, { count: "100" }, true),
    prim(`line_reports/lines/${encodeURIComponent(navitiaLine)}/line_reports`, { count: "100" }, true),
  ]);
  const [passages, details, points, lines, accessPoints, traffic] = requests.map((result) =>
    result.status === "fulfilled" ? result.value : null
  );

  if (!passages) throw requests[0].reason;

  const allLines = addOfficialTransfers(station.name, formatLines(lines || {}));
  const connections = allLines.filter((line) => line.code !== "8");
  const serviceStatus = {
    passages: passages ? "disponible" : "indisponible",
    station: details ? "disponible" : "indisponible",
    pointsArret: points ? "disponible" : "indisponible",
    correspondances: lines ? "disponible" : "indisponible",
    sorties: accessPoints ? "disponible" : "indisponible",
    incidents: traffic ? "disponible" : "indisponible",
    equipements: points ? "disponibles sur les points d’arrêt (état temps réel non fourni)" : "indisponibles",
  };
  const dataErrors = requests
    .map((result, index) => ({ result, index }))
    .filter(({ result }) => result.status === "rejected")
    .map(({ result, index }) => ({
      source: ["passages", "station", "pointsArret", "correspondances", "sorties", "incidents"][index],
      message: result.reason?.message || "La source n'a pas répondu.",
    }));

  const result = {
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
    accesStation: formatAccessPoints(accessPoints || {}),
    sorties: formatStationExits(points || {}, accessPoints || {}),
    equipementsEtAccessibilite: formatStopPoints(points || {}).map((point) => ({
      pointArret: point.name,
      id: point.id,
      equipements: point.equipments,
    })),
    departures: departuresFor(passages, station.name),
    incidents: formatIncidents(traffic || {}, station, points || {}),
    disponibiliteDesDonnees: serviceStatus,
    erreursDeSources: dataErrors,
  };

  if (!dataErrors.some((item) => item.message.includes("code 429"))) {
    stationCache.set(cacheKey, { data: result, expiresAt: Date.now() + 60_000 });
  }
  return result;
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

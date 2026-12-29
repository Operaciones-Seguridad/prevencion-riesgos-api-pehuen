"use strict";
// Análisis de fotos con IA del Asistente TME: arma la solicitud a Claude con las
// fotos, los factores y los datos medidos, y acota lo que devuelve la IA
// (solo factores marcados, ángulos plausibles). La API de Anthropic se simula.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const A = require("./ayudantes");
const { construirEmpresas, insertar, hoyChile } = require("../scripts/datos-prueba");

const hash = (c) => { const s = crypto.randomBytes(16).toString("hex"); return `scrypt:${s}:${crypto.scryptSync(c, s, 64).toString("hex")}`; };
const RESPUESTA = JSON.stringify({
  observaciones: "Se observa levantamiento de sacos desde el piso.",
  factores: [
    { factor: "mmcLev", observacion: "Foto 1: toma el saco a ras de suelo.", posiblesCriticas: ["manos bajo 20 cm del suelo al inicio del levantamiento"] },
    { factor: "vibMano", observacion: "no marcado: debe filtrarse", posiblesCriticas: [] },
  ],
  angulos: [
    { segmento: "troncoFlex", grados: 70, foto: 1, confianza: "media", nota: "vista lateral" },
    { segmento: "cuelloFlex", grados: 400, foto: 1, confianza: "alta", nota: "imposible: debe filtrarse" },
  ],
  medidas: [
    { factor: "mmcLev", jerarquia: "C", texto: "Elevar el pallet de origen a la altura de la cadera.", justificacion: "Foto 1: carga a ras de suelo." },
    { factor: "vibMano", jerarquia: "D", texto: "Medida de factor no marcado.", justificacion: "debe filtrarse" },
  ],
});
let pool, base, log, tok;
const foto = { tipo: "image/jpeg", data: Buffer.alloc(2000, 9).toString("base64") };
async function arrancar(modo) {
  log = path.join(os.tmpdir(), `anthropic-${crypto.randomUUID()}.log`); fs.writeFileSync(log, "");
  const srv = await A.arrancarServidor({ ANTHROPIC_API_KEY: "sk-ant-prueba", NODE_OPTIONS: `--require ${path.join(__dirname, "simular-anthropic.js")}`, SIMULAR_ANTHROPIC_LOG: log, SIMULAR_ANTHROPIC_MODO: modo, SIMULAR_ANTHROPIC_RESPUESTA: RESPUESTA });
  base = srv.base;
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: A.correo("admin"), clave: A.CLAVE }) });
  tok = (await r.json()).token;
  return srv;
}
const pedir = (cuerpo) => fetch(base + "/api/ia/tme-analizar", { method: "POST", headers: { authorization: "Bearer " + tok, "content-type": "application/json" }, body: JSON.stringify(cuerpo) });
const llamadas = () => fs.readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

test.before(async () => {
  pool = await A.prepararBase();
  const srv = await A.arrancarServidor(); // crea las tablas
  await insertar(pool, construirEmpresas(hoyChile(), hash(A.CLAVE)));
  await srv.detener();
});
test.after(async () => { await pool.end(); });

test("analiza la tarea con fotos y devuelve solo lo que corresponde a los factores marcados", async () => {
  const srv = await arrancar("ok");
  try {
    const r = await pedir({ imagenes: [foto], puesto: "Bodeguero", tarea: "Descarga de sacos", factores: ["mmcLev", "postura"], datos: { mmcLev: { peso: 25 } }, medidasActuales: ["Capacitar en MMC"] });
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.deepEqual(b.factores.map((f) => f.factor), ["mmcLev"]);
    assert.deepEqual(b.angulos.map((a) => [a.segmento, a.grados]), [["troncoFlex", 70]]);
    assert.deepEqual(b.medidas.map((m) => m.jerarquia), ["C"]);
    const [ll] = llamadas();
    assert.equal(ll.cuerpo.model, "claude-opus-5-6");
    assert.equal(ll.cuerpo.output_config.format.type, "json_schema");
    assert.equal(ll.cuerpo.fallbacks, "default");
    assert.equal(ll.headers["anthropic-beta"], "server-side-fallback-2026-07-01");
    assert.equal(ll.cuerpo.messages[0].content[0].type, "image");
    const texto = ll.cuerpo.messages[0].content.at(-1).text;
    assert.match(texto, /peso=25/); assert.match(texto, /Capacitar en MMC/); assert.match(texto, /No identifiques ni describas a las personas/);
  } finally { await srv.detener(); }
});

test("valida la entrada antes de llamar a la IA", async () => {
  const srv = await arrancar("ok");
  try {
    assert.equal((await pedir({ imagenes: [], factores: ["postura"] })).status, 400);
    assert.equal((await pedir({ imagenes: [foto], factores: [] })).status, 400);
    assert.equal((await pedir({ imagenes: Array(7).fill(foto), factores: ["postura"] })).status, 400);
    assert.equal((await pedir({ imagenes: [{ tipo: "image/gif", data: foto.data }], factores: ["postura"] })).status, 400);
    assert.equal(llamadas().length, 0, "no se llamó a la IA");
  } finally { await srv.detener(); }
});

test("reintenta una vez si la salida no calza con el esquema, y avisa si la IA rechaza", async () => {
  let srv = await arrancar("esquema-una-vez");
  try {
    const r = await pedir({ imagenes: [foto], factores: ["mmcLev"] });
    assert.equal(r.status, 200); assert.equal(llamadas().length, 2);
  } finally { await srv.detener(); }
  srv = await arrancar("rechazo");
  try {
    const r = await pedir({ imagenes: [foto], factores: ["mmcLev"] });
    assert.equal(r.status, 502); assert.match((await r.json()).error, /no pudo analizar/);
  } finally { await srv.detener(); }
});

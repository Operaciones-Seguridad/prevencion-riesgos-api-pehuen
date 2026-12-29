"use strict";
// Programa de Trabajo Preventivo (DS 44): la app guarda su configuración y
// sus versiones en los stores ptpConfig y ptpVersiones de la API genérica.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("crypto");
const A = require("./ayudantes");
const { construirEmpresas, insertar, hoyChile } = require("../scripts/datos-prueba");

const hash = (c) => { const s = crypto.randomBytes(16).toString("hex"); return `scrypt:${s}:${crypto.scryptSync(c, s, 64).toString("hex")}`; };
let pool, srv, base;
test.before(async () => {
  pool = await A.prepararBase();
  srv = await A.arrancarServidor(); base = srv.base;
  await insertar(pool, construirEmpresas(hoyChile(), hash(A.CLAVE)));
});
test.after(async () => { await srv.detener(); await pool.end(); });

async function tokenApp(correo) {
  const r = await fetch(base + "/api/auth/login", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: correo, clave: A.CLAVE }) });
  return (await r.json()).token;
}

test("la app guarda y lee la configuración y las versiones del programa, aisladas por empresa", async () => {
  const tok = await tokenApp(A.correo("admin")), tokSur = await tokenApp(A.correo("admin", "sur"));
  const h = (t) => ({ authorization: "Bearer " + t, "content-type": "application/json" });
  let r = await fetch(base + "/api/ptpConfig", { method: "POST", headers: h(tok), body: JSON.stringify({ id: "ptp-config", representanteLegal: "Representante Ficticio", ciudad: "Victoria", textos: { alcance: "Texto propio" } }) });
  assert.equal(r.status, 200);
  r = await fetch(base + "/api/ptpVersiones", { method: "POST", headers: h(tok), body: JSON.stringify({ id: "v1", anio: 2027, version: "1", fechaAprobacion: "2027-01-10", aprobadoPor: "Representante Ficticio", fechaDifusion: "2027-01-15", fechaEnvioComite: "" }) });
  assert.equal(r.status, 200);
  const cfg = await (await fetch(base + "/api/ptpConfig", { headers: h(tok) })).json();
  assert.equal(cfg[0].textos.alcance, "Texto propio");
  const vers = await (await fetch(base + "/api/ptpVersiones", { headers: h(tok) })).json();
  assert.deepEqual(vers.map((v) => [v.anio, v.version, v.fechaDifusion]), [[2027, "1", "2027-01-15"]]);
  assert.deepEqual(await (await fetch(base + "/api/ptpVersiones", { headers: h(tokSur) })).json(), [], "la otra empresa no ve estas versiones");
});

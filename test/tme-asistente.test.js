"use strict";
// Asistente del Protocolo TME (V3): la app guarda cada identificación por
// puesto de trabajo (tareas, datos medidos, fotos y medidas) en el store
// tmeEvaluaciones de la API genérica.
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

test("la app guarda y lee las identificaciones TME, con fotos, aisladas por empresa", async () => {
  const tok = await tokenApp(A.correo("admin")), tokSur = await tokenApp(A.correo("admin", "sur"));
  const h = (t) => ({ authorization: "Bearer " + t, "content-type": "application/json" });
  const foto = "data:image/jpeg;base64," + Buffer.alloc(300 * 1024, 7).toString("base64");
  const rec = {
    id: "tme1", fecha: "2027-03-10", puesto: "Bodeguero", areaId: "", jornadaHoras: 9,
    tareas: [{ id: "t1", nombre: "Carga de sacos", fotos: [{ nombre: "f.jpg", url: foto }], ini: { mmcLev: "SI", postura: "NO" },
      f: { mmcLev: { d: { peso: 25, grupo: "h18_45", frecuencia: 2 }, r: {} } } }],
    medidas: [{ id: "m1", texto: "Ayuda mecánica", jerarquia: "C", responsable: "Jefe de bodega", plazo: "2027-06-08" }],
  };
  let r = await fetch(base + "/api/tmeEvaluaciones", { method: "POST", headers: h(tok), body: JSON.stringify(rec) });
  assert.equal(r.status, 200);
  const lista = await (await fetch(base + "/api/tmeEvaluaciones", { headers: h(tok) })).json();
  assert.equal(lista.length, 1);
  assert.equal(lista[0].tareas[0].f.mmcLev.d.peso, 25);
  assert.equal(lista[0].tareas[0].fotos[0].url.length, foto.length, "la foto llega completa");
  assert.deepEqual(await (await fetch(base + "/api/tmeEvaluaciones", { headers: h(tokSur) })).json(), [], "la otra empresa no ve estas identificaciones");
});

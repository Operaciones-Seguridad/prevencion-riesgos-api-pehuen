"use strict";
// Se carga con NODE_OPTIONS=--require en el servidor de pruebas: reemplaza las
// llamadas a api.anthropic.com por respuestas simuladas (nunca sale a internet)
// y guarda cada solicitud en SIMULAR_ANTHROPIC_LOG para revisarla en la prueba.
const fs = require("fs");
const fetchReal = globalThis.fetch;
let llamadas = 0;
globalThis.fetch = async (url, opts) => {
  if (!String(url).startsWith("https://api.anthropic.com/")) return fetchReal(url, opts);
  llamadas++;
  const cuerpo = JSON.parse(opts.body);
  fs.appendFileSync(process.env.SIMULAR_ANTHROPIC_LOG, JSON.stringify({ headers: opts.headers, cuerpo }) + "\n");
  const modo = process.env.SIMULAR_ANTHROPIC_MODO || "ok";
  const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { "content-type": "application/json" } });
  if (modo === "rechazo") return json({ model: cuerpo.model, stop_reason: "refusal", content: [] });
  if (modo === "esquema-una-vez" && llamadas === 1) return json({ model: cuerpo.model, stop_reason: "schema_enforcement_failed", content: [] });
  return json({ model: cuerpo.model, stop_reason: "end_turn", content: [{ type: "thinking", thinking: "" }, { type: "text", text: process.env.SIMULAR_ANTHROPIC_RESPUESTA }] });
};

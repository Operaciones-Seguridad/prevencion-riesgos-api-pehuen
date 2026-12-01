"use strict";
// Vigilancia de salud: integrantes del Comité de Aplicación (CDA) de cada
// protocolo. Replica cdaIntVigente / cdaIntClave / cdaIntegrantesVigentes de
// la app (store "vsCdaIntegrantes": un registro por persona y protocolo).

const { hoyIso, soloFecha, matrizNorm } = require("../util");

const CDA_REPRESENTA = { empleador: "Empleador", trabajadores: "Trabajadores", cphs: "Comité Paritario", sindicato: "Sindicato", prevencion: "Experto en prevención", oal: "Mutualidad / OAL", otro: "Otro" };
const CDA_FUNCION = { integrante: "Integrante", presidente: "Presidente", secretario: "Secretario" };
// Mismo orden y etiquetas que VS_ORDEN / VS_ETIQUETA de la app.
const VS_ORDEN = ["prexor", "planesi", "tmert", "plaguicidas", "psicosocial", "uv", "hipobaria"];
const VS_ETIQUETA = { prexor: "PREXOR (ruido)", planesi: "PLANESI (sílice)" };

function etiquetaProtocolo(p) { return VS_ETIQUETA[p.id] || p.nombre; }
function protocolosOrdenados(protos) {
  return (protos || []).slice().sort((a, b) => {
    const ia = VS_ORDEN.indexOf(a.id), ib = VS_ORDEN.indexOf(b.id);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || String(a.nombre || "").localeCompare(String(b.nombre || ""));
  });
}
// Acepta el id, el nombre o la etiqueta (sin importar tildes ni mayúsculas).
function buscarProtocolo(protos, texto) {
  const n = matrizNorm(texto);
  return (protos || []).find((p) => p.id === texto || matrizNorm(p.id) === n || matrizNorm(p.nombre) === n || matrizNorm(etiquetaProtocolo(p)) === n) || null;
}
function integranteVigente(x, hoy = hoyIso()) { const h = soloFecha(x.hasta); return !h || h >= hoy; }
function clavePersona(x) { return x.trabajadorId ? "t:" + x.trabajadorId : "n:" + matrizNorm(x.nombre); }
function integrantesVigentes(lista, protocoloId, hoy = hoyIso()) {
  const orden = { presidente: 0, secretario: 1 };
  return (lista || []).filter((x) => x.protocoloId === protocoloId && integranteVigente(x, hoy))
    .sort((a, b) => (orden[a.funcion] ?? 2) - (orden[b.funcion] ?? 2) || String(a.nombre || "").localeCompare(String(b.nombre || "")));
}

module.exports = { CDA_REPRESENTA, CDA_FUNCION, etiquetaProtocolo, protocolosOrdenados, buscarProtocolo, integranteVigente, clavePersona, integrantesVigentes };

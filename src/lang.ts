// English/Spanish detection and the Spanish strings. Deliberately small: two languages, rule-based, no model.
import { norm, spokenName } from "./agent.ts";
import { spokenList, spokenHours, spokenOrderNo } from "./speech.ts";

export type Lang = "en" | "es";

const ES = /\b(quiero|quisiera|queria|gustaria|dame|ponme|pone|una|un|unos|dos|tres|cuatro|cinco|grande|grandes|pequen[oa]s?|chic[oa]s?|con|sin|favor|gracias|hola|buenas|todo|nada|mas|si|correcto|pedido|recoger|horario|persona|gerente|mejor|realidad|tienen|abren|cierran|hablar|esta|bien|asi|eso|para|por|que|cuanto|menu)\b/g;
const EN = /\b(the|and|please|with|small|large|yes|yeah|place|order|want|like|can|have|get|actually|thats|that|hours|what|my|you|for|is|it|no|hi|hello|thanks|thank)\b/g;
// Words that only mean something in one language; the rest above are weighed against each other.
const ES_ONLY = /\b(quiero|quisiera|queria|gustaria|dame|ponme|favor|gracias|hola|buenas|grande|grandes|pequen[oa]s?|pedido|recoger|horario|tienen|abren|cierran|hablar|dos|tres|con|sin|todo|nada|si|correcto|eso|asi)\b/;

/** "es" or "en" when the utterance gives evidence, else null (keep the call's current language). */
export function detectLang(text: string): Lang | null {
  const n = norm(text).trim();
  const es = (n.match(ES) ?? []).length, en = (n.match(EN) ?? []).length;
  if (!es && !en) return null;
  if (es > en && (ES_ONLY.test(n) || es >= 2)) return "es";
  if (en >= es) return en ? "en" : null;
  return null;
}

export const isEs = (l?: Lang) => l === "es";

/** Spanish text for a size/option name from the menu ("16 inch" -> "16 pulgadas"). */
export const esName = (name: string) => name.replace(/\binch\b/i, "pulgadas").replace(/^Size$/i, "tamaño").replace(/^Extra toppings$/i, "ingredientes extra");

export function sayEs(r: any): string {
  switch (r?.status) {
    case "added": return `Perfecto, ${r.added}.`;
    case "needs_choice": return `¿Y de qué ${esName(String(r.group)).toLowerCase()} la ${spokenName(r.item)}, ${r.choices.map((c: any) => esSize(c.name)).join(" o ")}?`;
    case "sold_out": return `Ay, lo siento, hoy ya no nos queda ${spokenName(r.name)}.`;
    case "not_on_menu": return "Lo siento, eso no lo tenemos.";
    case "invalid_choice": return "Mmm, ese no viene así.";
    case "removed": return `Listo, le quité ${r.removed}.`;
    case "not_in_cart": return "Eso no lo tengo en su pedido.";
    case "read_back":
    case "confirm_first": return r.say ?? `Entonces sería ${spokenList(r.items, "es")}, ${r.total}. ¿Está bien?`;
    case "not_stated": return "Perdón, ¿qué le pongo?";
    case "invalid_args": return "Perdón, ¿me lo repite?";
    case "submitted": return r.say ?? `¡Listo! Pedido número ${r.orderId}, ${r.total}.`;
    case "already_submitted": return `Su pedido ya está, el número ${spokenOrderNo(r.orderId, "es")}. No lo metí dos veces.`;
    case "empty_cart": return "¿Qué le preparo?";
    case "needs_choice_first": return "Nada más me falta una opción del último.";
    case "transferring": return "Claro, un momento, le comunico con alguien.";
    default: return r?.hours ? `Abrimos ${spokenHours(r.hours, "es")}.` : "De acuerdo.";
  }
}
const esSize = (n: string) => (/^12 inch$/i.test(n) ? "pequeña" : /^16 inch$/i.test(n) ? "grande" : esName(n).toLowerCase());
export const ES_NEXT = " ¿Algo más?";

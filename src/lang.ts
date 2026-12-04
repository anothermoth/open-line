// English/Spanish detection and the Spanish strings. Deliberately small: two languages, rule-based, no model.
import { norm } from "./agent.ts";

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
    case "added": return `Anotado: ${r.added}.`;
    case "needs_choice": return `¿Qué ${esName(String(r.group))} para ${r.item}: ${r.choices.map((c: any) => esName(c.name)).join(" o ")}?`;
    case "sold_out": return `Lo siento, hoy no tenemos ${r.name}.`;
    case "not_on_menu": return "Lo siento, eso no está en nuestro menú.";
    case "invalid_choice": return "Esa opción no está disponible para ese platillo.";
    case "removed": return `Listo, quité ${r.removed}.`;
    case "not_in_cart": return "Eso no está en su pedido.";
    case "read_back":
    case "confirm_first": return `Su pedido es ${r.items.join(", y ")}, ${r.total} para recoger. ¿Es correcto?`;
    case "not_stated": return "Perdón, ¿qué le gustaría?";
    case "invalid_args": return "Perdón, ¿puede repetirlo?";
    case "submitted": return `Listo. Pedido número ${r.orderId}, ${r.total}, para recoger. Le envié un mensaje con un enlace para pagar por adelantado, o puede pagar al recoger.`;
    case "already_submitted": return `El pedido número ${r.orderId} ya está registrado. No lo hice dos veces.`;
    case "empty_cart": return "¿Qué le gustaría pedir?";
    case "needs_choice_first": return "Todavía necesito una opción para el último platillo.";
    case "transferring": return "Claro, le comunico con alguien del restaurante ahora mismo.";
    default: return r?.hours ? `Nuestro horario es ${r.hours.join("; ")}.` : "De acuerdo.";
  }
}
export const ES_NEXT = " ¿Algo más, o hago el pedido?";

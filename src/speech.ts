// Written for the ear: how a friendly counter person says prices, order numbers, sizes, lists and hours.
// Used by every spoken reply (rules planner, tool results the LLM / Gemini read out). Two languages: en, es.
export type Lang = "en" | "es";

const EN_ONES = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve", "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen"];
const EN_TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const ES_ONES = ["cero", "uno", "dos", "tres", "cuatro", "cinco", "seis", "siete", "ocho", "nueve", "diez", "once", "doce", "trece", "catorce", "quince", "dieciséis", "diecisiete", "dieciocho", "diecinueve",
  "veinte", "veintiuno", "veintidós", "veintitrés", "veinticuatro", "veinticinco", "veintiséis", "veintisiete", "veintiocho", "veintinueve"];
const ES_TENS = ["", "", "", "treinta", "cuarenta", "cincuenta", "sesenta", "setenta", "ochenta", "noventa"];
const ES_HUNDREDS = ["", "ciento", "doscientos", "trescientos", "cuatrocientos", "quinientos", "seiscientos", "setecientos", "ochocientos", "novecientos"];

/** Integer 0..9999 in words. Spanish "uno" becomes "un" before a noun (apocope=true). */
export function numberWords(n: number, lang: Lang = "en", apocope = false): string {
  n = Math.floor(Math.abs(n));
  if (lang === "es") {
    const es = (x: number): string => {
      if (x < 30) return ES_ONES[x];
      if (x < 100) return ES_TENS[Math.floor(x / 10)] + (x % 10 ? " y " + ES_ONES[x % 10] : "");
      if (x === 100) return "cien";
      if (x < 1000) return ES_HUNDREDS[Math.floor(x / 100)] + (x % 100 ? " " + es(x % 100) : "");
      const k = Math.floor(x / 1000);
      return (k === 1 ? "mil" : es(k) + " mil") + (x % 1000 ? " " + es(x % 1000) : "");
    };
    const w = es(n);
    return apocope ? w.replace(/\buno$/, "un").replace(/veintiuno$/, "veintiún") : w;
  }
  const en = (x: number): string => {
    if (x < 20) return EN_ONES[x];
    if (x < 100) return EN_TENS[Math.floor(x / 10)] + (x % 10 ? "-" + EN_ONES[x % 10] : "");
    if (x < 1000) return EN_ONES[Math.floor(x / 100)] + " hundred" + (x % 100 ? " " + en(x % 100) : "");
    return en(Math.floor(x / 1000)) + " thousand" + (x % 1000 ? " " + en(x % 1000) : "");
  };
  return en(n);
}

/** $31.50 -> "thirty-one fifty"; $23.00 -> "twenty-three dollars"; $8.05 -> "eight oh-five". Spanish: "treinta y un dólares con cincuenta". */
export function spokenMoney(cents: number, lang: Lang = "en"): string {
  const d = Math.floor(cents / 100), c = Math.round(cents % 100);
  if (lang === "es") {
    const dol = d === 1 ? "un dólar" : `${numberWords(d, "es", true)} dólares`;
    return c ? `${d ? dol + " con " : ""}${numberWords(c, "es")}${d ? "" : " centavos"}` : dol;
  }
  if (!d) return `${numberWords(c)} cents`;
  if (!c) return d === 1 ? "one dollar" : `${numberWords(d)} dollars`;
  return `${numberWords(d)} ${c < 10 ? "oh-" + numberWords(c) : numberWords(c)}`;
}

/** "1001" -> "ten oh-one" (how people say ticket numbers); Spanish keeps the number: "mil uno". */
export function spokenOrderNo(id: string | number, lang: Lang = "en"): string {
  const n = Number(id);
  if (!Number.isFinite(n)) return String(id);
  if (lang === "es") return numberWords(n, "es");
  if (n >= 1000 && n < 10000) {
    const hi = Math.floor(n / 100), lo = n % 100;
    return `${numberWords(hi)} ${lo === 0 ? "hundred" : lo < 10 ? "oh-" + numberWords(lo) : numberWords(lo)}`;
  }
  return numberWords(n);
}

/** "a, b and c" / "a, b y c" (no Oxford comma read as a pause). */
export function spokenList(xs: string[], lang: Lang = "en"): string {
  const and = lang === "es" ? " y " : " and ";
  return xs.length <= 1 ? (xs[0] ?? "") : xs.slice(0, -1).join(", ") + and + xs.at(-1);
}

const EN_DAYS: Record<string, string> = { mo: "Monday", tu: "Tuesday", we: "Wednesday", th: "Thursday", fr: "Friday", sa: "Saturday", su: "Sunday" };
const ES_DAYS: Record<string, string> = { mo: "lunes", tu: "martes", we: "miércoles", th: "jueves", fr: "viernes", sa: "sábado", su: "domingo" };
const ORDER = ["mo", "tu", "we", "th", "fr", "sa", "su"];
const clock = (hhmm: string, lang: Lang) => {
  const [h, m] = hhmm.split(":").map(Number);
  const h12 = h % 12 || 12;
  if (lang === "es") return `${numberWords(h12, "es", true)}${m ? " y " + numberWords(m, "es") : ""}`;
  return `${numberWords(h12)}${m ? " " + (m < 10 ? "oh-" + numberWords(m) : numberWords(m)) : ""}`;
};
/** "Tu We Th 11:00-21:00" -> "Tuesday through Thursday, eleven to nine". Unparseable lines are returned as is. */
export function spokenHours(lines: string[], lang: Lang = "en"): string {
  const out = lines.map((line) => {
    const m = line.match(/^((?:[A-Za-z]{2}\s*)+)\s+(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})$/);
    if (!m) return line;
    const days = m[1].trim().toLowerCase().split(/\s+/).filter((d) => ORDER.includes(d));
    const names = days.map((d) => (lang === "es" ? ES_DAYS : EN_DAYS)[d]);
    const consecutive = days.length > 2 && days.every((d, i) => !i || ORDER.indexOf(d) === ORDER.indexOf(days[i - 1]) + 1);
    const dayText = consecutive ? `${names[0]} ${lang === "es" ? "a" : "through"} ${names.at(-1)}` : spokenList(names, lang);
    return lang === "es" ? `${dayText}, de ${clock(m[2], lang)} a ${clock(m[3], lang)}` : `${dayText}, ${clock(m[2], lang)} to ${clock(m[3], lang)}`;
  });
  return out.join(lang === "es" ? "; " : "; ");
}

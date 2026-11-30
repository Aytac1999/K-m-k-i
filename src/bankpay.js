// "İdxal-ixrac etdiyim malların bank üzərindən ödənişlərinin hesabatı" (portalda hesabat növü 5)
// Portal bir sorğuda ən çox 1 il verir: aralıq təqvim illərinə bölünür, nəticələr tək fayla birləşdirilir.
import { S, serial } from "./xlsx.js";

export const BP_API = "https://c2b-fbusiness.customs.gov.az/api/v1/dictionaries/report";
export const BP_ORDER = "5";

// [iso, iso] -> təqvim illərinə görə hissələr
export function yearChunks(fromIso, toIso) {
  const out = [];
  for (let y = +fromIso.slice(0, 4); y <= +toIso.slice(0, 4); y++) {
    const a = `${y}-01-01` < fromIso ? fromIso : `${y}-01-01`;
    const b = `${y}-12-31` > toIso ? toIso : `${y}-12-31`;
    if (a <= b) out.push([a, b]);
  }
  return out;
}
// Hissəni ikiyə bölür (portal aralığı qəbul etməsə)
export function halve(a, b) {
  const A = Date.parse(a + "T00:00:00Z"), B = Date.parse(b + "T00:00:00Z");
  if (B - A < 2 * 86400000) return null;
  const m = new Date(Math.floor((A + B) / 2 / 86400000) * 86400000);
  const m2 = new Date(m.getTime() + 86400000);
  return [[a, m.toISOString().slice(0, 10)], [m2.toISOString().slice(0, 10), b]];
}

// Səhifənin içində (MAIN world) işləyir: portalın öz girişi (token) ilə sorğu göndərir, faylı base64 qaytarır.
// Token səhifədən çıxmır.
export function pageFetchReport(api, order, exportType, dateFrom, dateTo) {
  return (async () => {
    try {
      let st = {};
      try { st = JSON.parse(localStorage.getItem("__store__") || "{}"); } catch (_) {}
      const tk = st.localToken;
      if (!tk) return { error: "nologin" };
      const url = `${api}?order=${encodeURIComponent(order)}&exportType=${encodeURIComponent(exportType)}`;
      const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + tk, lang: "az", requestSource: "ECustoms" },
        body: JSON.stringify({ dateFrom, dateTo }),
      });
      const type = r.headers.get("content-type") || "";
      const blob = await r.blob();
      if (!r.ok) return { status: r.status, error: (await blob.text()).slice(0, 300) };
      const b64 = await new Promise((ok, no) => { const fr = new FileReader(); fr.onload = () => ok(String(fr.result).split(",")[1] || ""); fr.onerror = () => no(fr.error); fr.readAsDataURL(blob); });
      return { status: r.status, type, b64 };
    } catch (e) { return { error: String(e && e.message || e) }; }
  })();
}

// XML cavabı (utf-16 və ya utf-8) -> qeydlər
export function parseBankXml(bytes) {
  let txt;
  if (bytes[0] === 0xff && bytes[1] === 0xfe) txt = new TextDecoder("utf-16le").decode(bytes);
  else if (bytes[0] === 0xfe && bytes[1] === 0xff) txt = new TextDecoder("utf-16be").decode(bytes);
  else if (bytes.length > 1 && bytes[1] === 0 && bytes[0] !== 0) txt = new TextDecoder("utf-16le").decode(bytes);
  else txt = new TextDecoder("utf-8").decode(bytes);
  txt = txt.replace(/^﻿/, "").replace(/^<\?xml[^>]*\?>/, "").trim();
  if (!txt) return [];
  const doc = new DOMParser().parseFromString(txt, "application/xml");
  if (doc.querySelector("parsererror")) throw new Error("XML oxunmadı");
  const F = ["REG_NUMBER", "SM", "INSERT_DATE", "CONTRACT_NO", "CONTRACT_DATE", "PAY_DATE", "ACCOUNT_NO", "VOEN_BANK", "FROM_BANK", "FROM_COUNTRY"];
  return [...doc.getElementsByTagName("BankPayReport")].map((el) => {
    const o = {};
    for (const f of F) { const x = el.getElementsByTagName(f)[0]; o[f] = x ? x.textContent.trim() : ""; }
    return o;
  });
}

// "26.12.2025 00:00" -> "26.12.2025";  "10/14/2025 10:46:06" (ay/gün/il) -> "14.10.2025"
export function dmyOf(s) {
  s = String(s || "").trim();
  let m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})/.exec(s);
  if (m) return `${m[1].padStart(2, "0")}.${m[2].padStart(2, "0")}.${m[3]}`;
  m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})/.exec(s);
  if (m) return `${m[2].padStart(2, "0")}.${m[1].padStart(2, "0")}.${m[3]}`;
  return "";
}
const key = (d) => d.split(".").reverse().join("");

// Bütün illərin qeydləri -> təkrarlar silinmiş, tarixə görə sıralanmış Excel vərəqi
export function bankSheets(records) {
  const seen = new Set(), list = [];
  for (const r of records) {
    const k = JSON.stringify(r);
    if (seen.has(k)) continue;
    seen.add(k); list.push(r);
  }
  list.sort((x, y) => (key(dmyOf(x.PAY_DATE)) + key(dmyOf(x.INSERT_DATE))).localeCompare(key(dmyOf(y.PAY_DATE)) + key(dmyOf(y.INSERT_DATE))));
  const H = ["GB sorğu nömrəsi", "Hesaba daxilolma tarixi", "Müqavilə tarixi", "Müqavilə №", "Məbləğ", "Valyuta", "Qarşı tərəf", "Ölkə", "Bankın VÖEN-i", "Hesab nömrəsi", "Portalda qeydə alınma tarixi", "Qeyd"];
  const dcell = (s) => { const d = dmyOf(s); return d ? { v: serial(d), s: S.date } : { v: String(s || ""), s: S.text }; };
  const rows = [H.map((h) => ({ v: h, s: S.head }))];
  for (const r of list) {
    const m = /^\s*([\d.,\s-]+?)\s*([A-Za-z]{3})?\s*$/.exec(r.SM || "");
    const amt = m ? parseFloat(m[1].replace(/\s/g, "").replace(",", ".")) : NaN;
    rows.push([
      { v: r.REG_NUMBER, s: S.text },
      dcell(r.PAY_DATE),
      dcell(r.CONTRACT_DATE),
      { v: r.CONTRACT_NO, s: S.text },
      isNaN(amt) ? { v: r.SM, s: S.text } : { v: amt, s: S.money },
      { v: m && m[2] ? m[2].toUpperCase() : "", s: S.text },
      { v: r.FROM_BANK.replace(/\s+/g, " "), s: S.text },
      { v: r.FROM_COUNTRY, s: S.text },
      { v: r.VOEN_BANK, s: S.text },
      { v: r.ACCOUNT_NO, s: S.text },
      dcell(r.INSERT_DATE),
      { v: r.REG_NUMBER ? "" : "GB-siz qeyd", s: S.text },
    ]);
  }
  return {
    count: list.length,
    sheets: [{ name: "Bank ödənişləri", rows, widths: [17, 13, 13, 13, 14, 8, 46, 12, 13, 31, 14, 13], freeze: [0, 1], filter: true, headerHeight: 30 }],
  };
}

// Səhifənin içində: daxil olmuş şirkətin adı (portalın xif-docs/company sorğusu)
export function pageFetchCompany(api) {
  return (async () => {
    try {
      const st = JSON.parse(localStorage.getItem("__store__") || "{}");
      if (!st.localToken) return "";
      const r = await fetch(api.replace(/dictionaries\/report$/, "xif-docs/company"), { headers: { Authorization: "Bearer " + st.localToken, lang: "az", requestSource: "ECustoms" } });
      const j = await r.json();
      return (j && j.data && j.data.companyName) || "";
    } catch (_) { return ""; }
  })();
}
// '"GLASS HOME" MƏHDUD MƏSULİYYƏTLİ CƏMİYYƏTİ' -> 'GLASS HOME MMC'
export function shortCompany(s) {
  let n = String(s || "").replace(/["“”«»']/g, " ").replace(/\s+/g, " ").trim();
  const forms = [[/MƏHDUD MƏSULİYYƏTLİ CƏMİYYƏTİ/i, "MMC"], [/AÇIQ SƏHMDAR CƏMİYYƏTİ/i, "ASC"], [/QAPALI SƏHMDAR CƏMİYYƏTİ/i, "QSC"], [/SƏHMDAR CƏMİYYƏTİ/i, "SC"]];
  for (const [re, ab] of forms) if (re.test(n)) { n = (n.replace(re, " ").replace(/\s+/g, " ").trim() + " " + ab).trim(); break; }
  return n.replace(/[\\/:*?<>|]/g, " ").replace(/\s+/g, " ").trim();
}

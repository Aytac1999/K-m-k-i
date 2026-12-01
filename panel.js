import * as pdfjs from "./lib/pdf.min.mjs";
import { pdfPages } from "./src/layout.js";
import { parseDeclaration, applyPrevValues } from "./src/parse.js";
import { buildSheets } from "./src/report.js";
import { buildXlsx } from "./src/xlsx.js";
import { readAdoc, mergePdfs, isoDate, cleanName } from "./src/adoc.js";
import { getFile, putFile, delFile } from "./src/idb.js";
import { BP_API, BP_ORDER, yearChunks, halve, pageFetchReport, pageFetchCompany, shortCompany, parseBankXml, bankSheets } from "./src/bankpay.js";

pdfjs.GlobalWorkerOptions.workerSrc = chrome.runtime.getURL("lib/pdf.worker.min.mjs");

const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IDS = ["from", "to", "k_tam", "k_qisa", "o_adoc", "o_merged", "o_excel", "o_invoys", "o_cmr", "o_diger", "o_musayiet", "o_sub", "ixrac", "folder", "bp_from", "bp_to", "bp_xlsx", "bp_pdf"];
const DATE_IDS = ["from", "to", "bp_from", "bp_to"];
let stopFlag = false;

// ---------- ayarlar ----------
async function loadSettings() {
  const { cfg } = await chrome.storage.local.get("cfg");
  if (!cfg) return;
  for (const id of IDS) if (id in cfg) { const e = $(id); if (e.type === "checkbox") e.checked = cfg[id]; else e.value = DATE_IDS.includes(id) ? isoToDmy(cfg[id]) : cfg[id]; }
}
// Tarix xanaları gün.ay.il (gg.aa.iiii) formatındadır; daxildə ISO (iiii-aa-gg) saxlanır
const isoToDmy = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ""); return m ? `${m[3]}.${m[2]}.${m[1]}` : (v || ""); };
const dmyToIso = (v) => {
  const m = /^(\d{1,2})[.\/-](\d{1,2})[.\/-](\d{4})$/.exec((v || "").trim());
  if (!m) return "";
  const d = +m[1], mo = +m[2], y = +m[3], dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d ? `${m[3]}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}` : "";
};
const readCfg = () => Object.fromEntries(IDS.map((id) => [id, $(id).type === "checkbox" ? $(id).checked : DATE_IDS.includes(id) ? dmyToIso($(id).value) : $(id).value]));
DATE_IDS.forEach((id) => $(id).addEventListener("input", (ev) => {
  if (ev.inputType && ev.inputType.startsWith("delete")) return;
  const d = $(id).value.replace(/\D/g, "").slice(0, 8);
  $(id).value = d.length > 4 ? `${d.slice(0, 2)}.${d.slice(2, 4)}.${d.slice(4)}` : d.length > 2 ? `${d.slice(0, 2)}.${d.slice(2)}` : d;
}));
IDS.forEach((id) => $(id).addEventListener("change", () => chrome.storage.local.set({ cfg: readCfg() })));
loadSettings();

// ---------- saxlama qovluğu (istifadəçinin seçdiyi qovluq) ----------
let dirHandle = null;
function showFolder() {
  const el = $("folderName");
  if (dirHandle) { el.textContent = "Seçilmiş qovluq: " + dirHandle.name; el.className = "ok"; }
  else { el.textContent = "Seçilmiş qovluq: yoxdur"; el.className = "mute"; }
}
async function loadHandle() { try { dirHandle = (await getFile("dirHandle")) || null; } catch (_) { dirHandle = null; } showFolder(); }
$("pick").onclick = async () => {
  try {
    const h = await window.showDirectoryPicker({ id: "gomruk", mode: "readwrite" });
    dirHandle = h; await putFile("dirHandle", h); showFolder();
  } catch (e) { if (e.name !== "AbortError") log("Qovluq seçilmədi: " + e.message); }
};
$("folder").addEventListener("input", showFolder);
async function ensureFolderAccess() {
  if (!dirHandle) return true;
  let p = await dirHandle.queryPermission({ mode: "readwrite" });
  if (p !== "granted") p = await dirHandle.requestPermission({ mode: "readwrite" });
  return p === "granted";
}
async function existsIn(dir, name) { try { await dir.getFileHandle(name); return true; } catch (e) { if (e.name === "NotFoundError") return false; throw e; } }
loadHandle();

// ---------- log ----------
const log = (m) => { $("log").textContent += m + "\n"; $("log").scrollTop = 1e9; };
const status = (m) => { $("status").textContent = m; };
const dmy = (iso) => iso.split("-").reverse().join(".");
// Portal 1 ildən uzun aralığı qəbul etmir: aralığı ≤360 günlük hissələrə bölürük
function chunks(fromIso, toIso) {
  const out = [], DAY = 86400000;
  let a = new Date(fromIso + "T00:00:00Z").getTime();
  const end = new Date(toIso + "T00:00:00Z").getTime();
  while (a <= end) {
    const b = Math.min(a + 364 * DAY, end);
    out.push([new Date(a).toISOString().slice(0, 10), new Date(b).toISOString().slice(0, 10)]);
    a = b + DAY;
  }
  return out;
}

// ---------- səhifə ilə əlaqə ----------
async function portalTab() {
  // Əvvəlcə panelin açıldığı pəncərədəki portal tabı, sonra digər pəncərələr
  const tabs = await chrome.tabs.query({ url: "*://*.customs.gov.az/*" });
  let win = null;
  try { win = await chrome.windows.getCurrent(); } catch (_) {}
  const rank = (t) => (win && t.windowId === win.id ? 0 : 2) + (t.active ? 0 : 1);
  return [...tabs].sort((x, y) => rank(x) - rank(y))[0];
}
const sleepMs = (ms) => new Promise((ok) => setTimeout(ok, ms));
// İnternet kəsilibsə bərpa olunana qədər gözləyir (iş dayanmır)
async function waitOnline() {
  if (navigator.onLine !== false) return;
  log("İnternet kəsilib — bərpa gözlənilir…"); status("İnternet kəsilib, gözlənilir…");
  while (navigator.onLine === false) { if (stopFlag) throw new Error("dayandırıldı"); await sleepMs(2000); }
  log("İnternet bərpa olundu, davam edilir."); await sleepMs(2500);
}
// Addımı xətada 3 dəfəyə qədər təkrar edir: internet gözlənilir, portal siyahısı yenidən açılır (donmuş/çökmüş səhifə də düzəlir)
async function withRetry(label, fn) {
  for (let t = 1; ; t++) {
    try { await waitOnline(); return await fn(); }
    catch (e) {
      if (stopFlag || /dayandırıldı/.test(e.message) || t >= 3) throw e;
      log(`${label}: xəta (${e.message}) — təkrar cəhd ${t + 1}/3`);
      await waitOnline(); await sleepMs(3000);
      try { await gotoList(); } catch (_) { await sleepMs(5000); }
    }
  }
}
async function drive(cmd, args = {}) {
  await waitOnline();
  const tab = await portalTab();
  if (!tab) throw new Error("Gömrük saytı açıq deyil (e.customs.gov.az).");
  const send = () => new Promise((res) => chrome.tabs.sendMessage(tab.id, { target: "driver", cmd, args }, (x) => res(x ?? { error: chrome.runtime.lastError?.message || "cavab yoxdur" })));
  let r = await send();
  if (r && r.error && /Receiving end|Could not establish|cavab yoxdur/i.test(r.error)) {
    // Skript səhifəyə qoşulmayıb (səhifə uzantıdan əvvəl açılıb): özümüz yeridirik
    try {
      await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["driver.js"] });
      await new Promise((ok) => setTimeout(ok, 500));
      r = await send();
    } catch (e) { r = { error: "Skript yeridilmədi: " + e.message }; }
    if (r && r.error && /Receiving end|Could not establish|cavab yoxdur/i.test(r.error))
      r = { error: `Portalın siyahı səhifəsi (Gömrük bəyannaməsi) tapılmadı (tab ${tab.id}, pəncərə ${tab.windowId}). Həmin tabda siyahı açıq olmalıdır; səhifəni F5 ilə yeniləyin və yenidən cəhd edin.` };
  }
  if (r && r.error) throw new Error(r.error);
  return r;
}

// Səhifə dəyişəndən sonra (yeni səhifədə skript yenidən başlayır) hazır olanı gözləyir
async function waitPage(test, ms = 30000) {
  const tab = await portalTab();
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    if (stopFlag) throw new Error("dayandırıldı");
    if (tab) {
      const r = await new Promise((res) => chrome.tabs.sendMessage(tab.id, { target: "driver", cmd: "ping", args: {} }, (x) => res(chrome.runtime.lastError ? null : x)));
      if (r && !r.error && test(r)) return r;
    }
    await new Promise((ok) => setTimeout(ok, 500));
  }
  throw new Error("səhifə gözlənilən vəziyyətə gəlmədi");
}

// Portalın siyahı səhifəsini özümüz açırıq (istifadəçi səhifəni açıb tarix seçməli olmasın)
const PORTAL_URL = "https://e.customs.gov.az/for-xif/egb-trader";
async function gotoList() {
  let tab = await portalTab();
  if (tab) await chrome.tabs.update(tab.id, { url: PORTAL_URL, active: true });
  else tab = await chrome.tabs.create({ url: PORTAL_URL, active: true });
  await new Promise((ok) => setTimeout(ok, 1500));
  try { await waitPage((x) => !x.hasStep1 && x.sel > 0, 45000); }
  catch (e) { throw new Error("Portalın siyahı səhifəsi açılmadı. Portala daxil olduğunuzu (ASAN imza) və səhifənin yükləndiyini yoxlayın."); }
}

// ---------- yükləmənin tutulması ----------
const waiters = new Map();
chrome.runtime.onMessage.addListener((m) => {
  if ((m.type === "captured" || m.type === "capture-failed") && waiters.has(m.id)) { waiters.get(m.id)(m); waiters.delete(m.id); }
});
let seq = 0;
async function capture(doClick, fallbackName) {
  const id = `f${Date.now()}_${++seq}`;
  const p = new Promise((res) => { waiters.set(id, res); setTimeout(() => { if (waiters.has(id)) { waiters.delete(id); res({ type: "capture-failed", error: "vaxt bitdi" }); } }, 45000); });
  await chrome.runtime.sendMessage({ type: "expect", job: { id, fallbackName } });
  await doClick();
  const r = await p;
  if (r.type !== "captured") { await chrome.runtime.sendMessage({ type: "clearExpect" }); throw new Error("fayl alınmadı: " + (r.error || "") + (r.url ? " [" + r.url + "]" : "")); }
  const rec = await getFile(id);
  await delFile(id);
  return { bytes: new Uint8Array(rec.buf), type: rec.type, name: rec.name, disp: rec.disp };
}

// Əvvəl səhifənin öz POST sorğusu ilə birbaşa çəkir; alınmasa brauzer yükləməsini tutmağa keçir.
const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
async function getFile2(fetchCmd, fetchArgs, clickCmd, clickArgs, fallbackName) {
  try {
    await chrome.runtime.sendMessage({ type: "busy", ms: 30000 });
    const r = await drive(fetchCmd, fetchArgs);
    return { bytes: unb64(r.b64), type: r.type, name: "", disp: r.disp };
  } catch (e) {
    log(`(birbaşa çəkmə alınmadı: ${e.message}; brauzer yükləməsi yoxlanılır)`);
    return capture(() => drive(clickCmd, clickArgs), fallbackName);
  }
}

// ---------- fayl saxlamaq ----------
async function save(bytes, name, mime = "application/octet-stream", sub = "") {
  name = cleanName(name);
  sub = sub ? cleanName(sub) : "";
  if (dirHandle) {
    try {
      const dh = sub ? await dirHandle.getDirectoryHandle(sub, { create: true }) : dirHandle;
      let n = name, i = 1;
      while (await existsIn(dh, n)) n = name.replace(/(\.[^./]+)?$/, (m, ext) => ` (${++i})${ext || ""}`);
      const w = await (await dh.getFileHandle(n, { create: true })).createWritable();
      await w.write(bytes); await w.close();
      return;
    } catch (e) {
      // seçilmiş qovluq silinib/köçürülüb/əlçatmazdırsa: brauzer yükləməsinə keçirik
      log(`Seçilmiş qovluğa yazmaq olmadı (${e.message}). Fayllar Yükləmələr/${cleanName($("folder").value || "Gomruk")} qovluğuna yüklənir. Qovluğu yenidən seçin.`);
      dirHandle = null; showFolder();
    }
  }
  const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
  const folder = cleanName($("folder").value || "Gomruk");
  await chrome.downloads.download({ url, filename: `${folder}/${sub ? sub + "/" : ""}${name}`, conflictAction: "uniquify", saveAs: false });
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}
function sniffExt(bytes, hint = "") {
  const h = [...bytes.slice(0, 4)].map((b) => String.fromCharCode(b)).join("");
  if (h.startsWith("%PDF")) return ".pdf";
  if (h.startsWith("Rar!")) return ".rar";
  if (h.startsWith("PK")) return /adoc/i.test(hint) ? ".adoc" : ".zip";
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(hint);
  return m ? "." + m[1].toLowerCase() : ".bin";
}

// ---------- əsas axın ----------
async function run() {
  if (!licensed) return alert("İcazə yoxdur: aktivləşdirmə kodu lazımdır.");
  if (!(await ensureFolderAccess())) return alert("Seçilmiş qovluğa yazmaq icazəsi verilmədi.");
  const cfg = readCfg();
  if (!cfg.from || !cfg.to) return alert("Tarixləri gün.ay.il formatında yazın (məs. 01.01.2025).");
  if (!cfg.k_tam && !cfg.k_qisa) return alert("Ən azı bir bəyannamə növü seçin.");
  const needAdoc = cfg.o_adoc || cfg.o_merged || cfg.o_excel;
  const extras = [cfg.o_invoys && "invoys", cfg.o_cmr && "cmr", cfg.o_diger && "diger", cfg.o_musayiet && "musayiet"].filter(Boolean);
  if (!needAdoc && !extras.length) return alert("Nə yüklənəcəyini seçin.");
  stopFlag = false; $("start").disabled = true; $("stop").disabled = false; $("log").textContent = "";
  if (cfg.from > cfg.to) return alert("Başlanğıc tarixi sonuncudan böyükdür.");
  // Yarımçıq qalan işi davam etdirmək: eyni parametrlərlə əvvəlki iş bitməyibsə, artıq yüklənənlər keçilir
  const sig = JSON.stringify([cfg.from, cfg.to, cfg.ixrac || "", cfg.k_tam, cfg.k_qisa, cfg.o_adoc, cfg.o_merged, cfg.o_excel, extras]);
  const { runmark } = await chrome.storage.local.get("runmark");
  const resume = !!(runmark && runmark.sig === sig && Date.now() - runmark.ts < 3 * 864e5);
  if (!resume) await chrome.storage.local.set({ runmark: { sig, ts: Date.now() } });
  const filtOf = {}; // gb -> həmin GB-nin tapıldığı filtr
  const pageOf = {}; // gb -> siyahıda olduğu səhifə nömrəsi
  // Canlı siyahıda ardıcıl Page$N postback-ləri ilə n-ci səhifəyə keçir (səhifənin öz dünyasında)
  async function toPage(n) {
    for (let p = 2; p <= n; p++) {
      const sig0 = (await drive("pageInfo")).sig;
      const pt = await drive("pageTarget", { n: p });
      let posted = false;
      try {
        const tab = await portalTab();
        const res = await chrome.scripting.executeScript({
          target: { tabId: tab.id, allFrames: true }, world: "MAIN",
          func: (t, a, n) => {
            try {
              if (!document.getElementById("__VIEWSTATE")) return "";
              // 1) səhifənin öz keçidinə səhifə dünyasında klik (href-i özü icra olunur)
              const links = [...document.querySelectorAll("a")].filter((x) => (x.textContent || "").trim() === String(n) && x.closest("table"));
              let lk = links.find((x) => /Page\$|__doPostBack/.test((x.getAttribute("href") || "") + (x.getAttribute("onclick") || ""))) || links[0];
              // 10-dan sonrakı səhifələrdə nömrə görünmür: növbəti qrupa "..." keçidi aparır (sonuncu "..." irəli keçiddir)
              if (!lk) { const dots = [...document.querySelectorAll("a")].filter((x) => /^\.{2,3}$|^…$/.test((x.textContent || "").trim()) && x.closest("table")); lk = dots[dots.length - 1]; }
              if (lk) { const h = (lk.getAttribute("href") || "").slice(0, 120); setTimeout(() => lk.click(), 50); return "klik:" + h; }
              // 2) birbaşa postback
              if (typeof __doPostBack === "function") { setTimeout(() => __doPostBack(t, a), 50); return "postback"; }
            } catch (e) { return "xəta:" + e.message; }
            return "";
          },
          args: [pt.t, pt.a, p],
        });
        const hit = res.map((x) => x.result).find((x) => x);
        posted = !!hit;
        if (hit) log(`Səhifə ${p}-ə keçid: ${hit}`);
      } catch (e) { log("MAIN keçid xətası: " + e.message); }
      if (!posted) await drive("gotoPage", { n: p });
      try { await waitPage((x) => x.list > 0 && x.sig && x.sig !== sig0, 25000); }
      catch (e) { throw new Error(`${p}-ci səhifəyə keçid alınmadı (keçid məlumatı: ${pt.raw || "yoxdur"}; ${pt.t} / ${pt.a}; usuluyyət: ${posted ? "səhifə dünyasında" : "klik"})`); }
    }
  }
  async function ensureRow(gb, force = false) {
    if (!force && (await drive("hasRow", { gb })).has) return;
    await gotoList(); // təzə siyahı: əvvəlki səhifələmə/axtarış vəziyyəti qalmasın
    await drive("applyFilters", filtOf[gb]);
    if ((await drive("hasRow", { gb })).has) return;
    await toPage(pageOf[gb] || 1);
    if (!(await drive("hasRow", { gb })).has) throw new Error(`GB siyahıda tapılmadı (səhifə ${pageOf[gb] || 1}): ${gb}`);
  }
  const results = [], release = {}, statusOf = {};
  try {
    status("Portal açılır…");
    await gotoList();
    status("Siyahı axtarılır…");
    const parts0 = chunks(cfg.from, cfg.to);
    if (parts0.length > 1) log(`Aralıq 1 ildən uzundur: ${parts0.length} hissəyə bölünür.`);
    const ixNames = String(cfg.ixrac || "").split(/[,;\n]/).map((s) => s.trim()).filter(Boolean);
    const seen = new Map();
    let ixLoose = false; // qısaldılmış adla axtarış edilibsə, nəticə sonradan dəqiqləşdirilir
    const ixKey = (s) => String(s || "").toUpperCase().replace(/İ/g, "I").replace(/[^\p{L}\p{N}]+/gu, "");
    const ixVariants = (s) => {
      const clean = String(s).replace(/[^\p{L}\p{N}]+/gu, " ").replace(/\s+/g, " ").trim();
      const legal = /^(MMC|ASC|QSC|LLC|OOO|OAO|ZAO|AO|LTD|GMBH|JSC|OJSC|INC|SIA|TIC|STI|SAN|VE|AS|A S)$/i;
      const w = clean.split(" ").filter((x) => x.length > 1 && !legal.test(x));
      const out = [String(s).trim(), clean, w.slice(0, 2).join(" "), w[0] || ""];
      return out.filter((x, i, a) => x && a.indexOf(x) === i);
    };
    const k2 = (d) => { const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(d || ""); return m ? m[3] + m[2] + m[1] : ""; };
    // Səhifələmə natamam qalıbsa: aralıq yarıya bölünür və hər yarı ayrıca oxunur (kiçik aralıq = az səhifə)
    async function splitFetch(a, b, name, depth) {
      const A = new Date(a + "T00:00:00Z").getTime(), B = new Date(b + "T00:00:00Z").getTime();
      if (B - A < 86400000 || depth > 6) { log(`${dmy(a)}–${dmy(b)}: daha bölünmür, çatmayanlar qala bilər`); return; }
      const mid = new Date(Math.floor((A + B) / 2 / 86400000) * 86400000).toISOString().slice(0, 10);
      const mid2 = new Date(new Date(mid + "T00:00:00Z").getTime() + 86400000).toISOString().slice(0, 10);
      for (const [x, y] of [[a, mid], [mid2, b]]) {
        if (stopFlag) return;
        if (x > y) continue;
        await gotoList();
        const f = { from: dmy(x), to: dmy(y), rep: "sahibkar", name };
        const ar = await drive("applyFilters", f);
        if (!ar || ar.error || ar.empty) { if (ar && ar.error) log(`${f.from}–${f.to}: ${ar.error}`); continue; }
        const la = await drive("listAll");
        for (const pg of la.pages) for (const r of pg.rows) { const o = seen.get(r.gb); if (!o || k2(r.op) > k2(o.op)) { seen.set(r.gb, r); filtOf[r.gb] = f; pageOf[r.gb] = pg.n; } }
        log(`${f.from}–${f.to} (bölünmüş): portal ${la.total ?? "?"}, yığıldı ${la.got}${la.err ? ", " + la.err : ""}`);
        if (la.total != null && la.got < la.total) await splitFetch(x, y, name, depth + 1);
      }
    }
    let ci = 0;
    for (const [a, b] of parts0) {
      if (stopFlag) break;
      ci++;
     for (const nm of (ixNames.length ? ixNames : [""])) {
      if (stopFlag) break;
      const variants = nm ? ixVariants(nm) : [""];
      for (let vi = 0; vi < variants.length; vi++) {
        if (stopFlag) break;
        if (ci > 1 || nm !== (ixNames[0] || "") || vi > 0) await gotoList();
        const f = { from: dmy(a), to: dmy(b), rep: "sahibkar", name: variants[vi] };
        const ar = await drive("applyFilters", f);
        if (ar && ar.error) { log(`${f.from}–${f.to}: ${ar.error}`); break; }
        if (ar && ar.empty) {
          if (vi < variants.length - 1) { log(`${f.from}–${f.to}: «${variants[vi]}» ilə tapılmadı, qısaldılmış ad sınanır`); continue; }
          log(`${f.from}–${f.to}: bu aralıqda GB yoxdur${ar.msg ? " (" + ar.msg + ")" : ""}`); break;
        }
        if (vi > 0) ixLoose = true;
        const k = (d) => { const m = /(\d{2})\.(\d{2})\.(\d{4})/.exec(d || ""); return m ? m[3] + m[2] + m[1] : ""; };
        const take = (list, pn) => { for (const r of list) { const o = seen.get(r.gb); if (!o || k(r.op) > k(o.op)) { seen.set(r.gb, r); filtOf[r.gb] = f; pageOf[r.gb] = pn; } } };
        const la = await drive("listAll");
        for (const pg of la.pages) { take(pg.rows, pg.n); log(`${f.from}–${f.to}: səhifə ${pg.n}: ${pg.rows.length} sətir`); }
        if (la.err) log(`Səhifələmə dayandı: ${la.err}`);
        if (la.total != null && la.got < la.total) log(`DİQQƏT: portal ${la.total} sətir göstərir, yığıldı ${la.got} (${la.total - la.got} çatmır) — bəzi GB-lər düşməyə bilər`);
        else if (la.total != null) log(`Yoxlama: portal ${la.total}, yığıldı ${la.got} ✓`);
        if (la.total != null && la.got < la.total && !stopFlag) await splitFetch(a, b, variants[vi], 0); // çatmayanlar: aralıq yarıya bölünüb təkrar oxunur
        log(`${f.from}–${f.to}${variants[vi] ? " [" + variants[vi] + "]" : ""}: cəmi ${seen.size}`);
        break;
      }
     }
    }
    const allList = [...seen.values()];
    log(`Siyahı (${allList.length}): ` + allList.map((r) => `${r.gb} [${r.tip}] ${r.op || "?"}`).join(" | "));
    let rows = allList.filter((r) => (r.tip === "tam" ? cfg.k_tam : cfg.k_qisa));
    if (rows.length !== allList.length) log(`Növə görə atılanlar (${cfg.k_tam ? "" : "tam "}${cfg.k_qisa ? "" : "qısa"} seçilməyib): ` + allList.filter((r) => !rows.includes(r)).map((r) => r.gb).join(", "));
    const nr = rows.filter((r) => r.status && !/Mal buraxıl/i.test(r.status));
    if (nr.length) log(`Qeyd: buraxılmamış GB-lər də götürüldü (${nr.length}): ` + nr.map((r) => `${r.gb} (${r.status.replace(/\s+/g, " ")})`).join(" | "));
    log(`Tapıldı: ${rows.length} bəyannamə.`);
    if (resume) log("Əvvəlki yarımçıq iş davam etdirilir: artıq yüklənənlər keçiləcək.");
    if (!rows.length) throw new Error("Seçilmiş aralıqda bəyannamə tapılmadı.");
    rows.forEach((r) => { release[r.gb] = r.op; statusOf[r.gb] = r.status || ""; });
    const total = rows.length * ((needAdoc ? 1 : 0) + (extras.length ? 1 : 0));
    let done = 0; $("bar").hidden = false; $("bar").max = total; $("bar").value = 0;

    // fayl adı: şirkət (idxalatçı) + GB nömrəsi + portaldakı əməliyyat tarixi
    const comp = {};
    const subOf = (r) => (cfg.o_sub ? baseName(r) : "");
    const nrm = (s) => String(s || "").toUpperCase().replace(/İ/g, "I").replace(/\s+/g, " ").trim();
    const ixList = ixLoose ? ixNames.map(ixKey).filter(Boolean) : []; // qısaldılmış adla tapılıbsa PDF-dəki adla dəqiqləşdirilir (durğu işarələri nəzərə alınmır)
    const ixOk = (r) => { if (!ixList.length) return true; const c = ixKey(comp[r.gb]); return !!c && ixList.some((q) => c.includes(q) || q.includes(c)); };
    const ixSkip = new Set();
    if (ixNames.length) log(`İxracatçı filtri (portalda): ${ixNames.join(" | ")}${ixLoose ? " — qısaldılmış adla axtarıldı, nəticə PDF-dəki adla dəqiqləşdirilir" : ""}`);
    const baseName = (r) => [String(comp[r.gb] || "").replace(/[\\/:*?"<>|]/g, " ").replace(/\s+/g, " ").trim(), r.gb, r.op || "tarixsiz"].filter(Boolean).join(" ");
    // 1) .adoc faylları (siyahıdan)
    if (needAdoc) for (const r of rows) {
      if (stopFlag) break;
      status(`.adoc: ${r.gb} (${++done}/${total})`); $("bar").value = done;
      const iso = isoDate(r.created);
      try {
        if (resume) {
          const c = await getFile("cp:" + r.gb);
          if (c && c.sig === sig) {
            comp[r.gb] = c.gonderen || ""; if (c.skip) ixSkip.add(r.gb);
            if (cfg.o_excel && c.parsed) results.push(c.parsed);
            log(`${r.gb}: əvvəl yüklənib — keçildi`); continue;
          }
        }
        const got = await withRetry(r.gb, async () => {
          await ensureRow(r.gb);
          const f = await getFile2("fetchSignIcon", { gb: r.gb }, "clickSignIcon", { gb: r.gb }, `${iso}_${r.gb}`);
          const parts = await readAdoc(JSZip, f.bytes);
          const files = [];
          for (const p of parts) files.push({ n: p.n, pages: await pdfPages(pdfjs, p.bytes) });
          let parsed = null;
          try { parsed = parseDeclaration(files, r.gb); comp[r.gb] = parsed.H.gonderen || ""; } catch (e) { if (cfg.o_excel) throw e; }
          return { f, parts, parsed };
        });
        const { f, parts, parsed } = got;
        if (!ixOk(r)) { ixSkip.add(r.gb); log(`${r.gb}: ixracatçı uyğun deyil (${comp[r.gb] || "oxunmadı"}) — keçildi`); await putFile("cp:" + r.gb, { sig, gonderen: comp[r.gb] || "", skip: true }); continue; }
        const base = baseName(r);
        if (cfg.o_adoc) await save(f.bytes, `${base}.adoc`, undefined, subOf(r));
        if (cfg.o_merged) { const m = await mergePdfs(PDFLib, parts.map((p) => p.bytes)); await save(m.bytes, `${base}.pdf`, "application/pdf", subOf(r)); log(`${r.gb}: ${parts.length} PDF → ${m.pages} səhifə`); }
        if (cfg.o_excel && parsed) results.push(parsed);
        await putFile("cp:" + r.gb, { sig, gonderen: comp[r.gb] || "", parsed });
      } catch (e) { log(`XƏTA ${r.gb}: ${e.message}`); }
    }

    // 2) Excel
    if (cfg.o_excel && results.length && !stopFlag) {
      applyPrevValues(results);
      const xl = await buildXlsx(JSZip, buildSheets(results, release, statusOf));
      await save(xl, `GB_terkib_${dmy(cfg.from)}_${dmy(cfg.to)}.xlsx`, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      log(`Excel: ${results.length} bəyannamə.`);
    }

    // 3) Müşayiət sənədləri (hər GB açılır; hər dəfə siyahı sıfırlanır)
    if (extras.length) for (const r of rows) {
      if (stopFlag) break;
      status(`Müşayiət: ${r.gb} (${++done}/${total})`); $("bar").value = done;
      if (ixSkip.has(r.gb)) continue;
      if (resume && (await getFile("cpx:" + r.gb)) === sig) { log(`${r.gb}: sənədlər əvvəl yüklənib — keçildi`); continue; }
      const dn = new Set(); // bu GB üçün artıq yüklənən sənədlər (təkrar cəhddə yenidən yüklənmir)
      let gbFail = false, skipped = false;
      try {
       await withRetry(r.gb, async () => {
        gbFail = false;
        await ensureRow(r.gb, true);
        if (comp[r.gb] === undefined) {
          try {
            const a = await getFile2("fetchSignIcon", { gb: r.gb }, "clickSignIcon", { gb: r.gb }, `${r.gb}`);
            const fl = []; for (const p of await readAdoc(JSZip, a.bytes)) fl.push({ n: p.n, pages: await pdfPages(pdfjs, p.bytes) });
            comp[r.gb] = parseDeclaration(fl, r.gb).H.gonderen || "";
          } catch (e) { comp[r.gb] = ""; log(`${r.gb}: şirkət adı oxunmadı (${e.message})`); }
          await ensureRow(r.gb, true);
        }
        if (!ixOk(r)) { log(`${r.gb}: ixracatçı uyğun deyil (${comp[r.gb] || "oxunmadı"}) — keçildi`); await gotoList(); skipped = true; return; }
        await drive("openGb", { gb: r.gb });
        await waitPage((x) => x.hasStep1);
        const labels = { invoys: "invoys", cmr: "CMR", diger: "digər sənədlər", musayiet: "əlavə sənədlər" };
        const grab = async (ex, list, mode) => {
          if (!list.length) { log(`${r.gb}: "${labels[ex]}" düyməsi yoxdur`); return; }
          for (const bt of list) {
            if (stopFlag) break;
            if (dn.has(ex + bt.n)) continue;
            try {
              const f = await getFile2("fetchStep1", { label: ex, n: bt.n, mode }, "clickStep1", { label: ex, n: bt.n, mode }, `${r.gb} ${labels[ex]} ${bt.n}`);
              const ext = sniffExt(f.bytes, f.name || f.disp);
              await save(f.bytes, `${baseName(r)} ${labels[ex]} ${bt.n}${ext}`, undefined, subOf(r));
              log(`${r.gb}: ${labels[ex]} ${bt.n} yükləndi`); dn.add(ex + bt.n);
            } catch (e) { log(`XƏTA ${r.gb} ${labels[ex]} ${bt.n}: ${e.message}`); gbFail = true; }
          }
        };
        // a) ümumi səhifə: İnvoys / CMR / Digər sənədlər
        const gen = extras.filter((x) => x !== "musayiet");
        if (gen.length) {
          const st = await drive("openStep1");
          for (const ex of gen) await grab(ex, st.buttons.filter((b) => b.label === ex), "general");
        }
        // b) Yekun -> Addım 1: Müşayiət sənədləri (lupa)
        if (extras.includes("musayiet") && !stopFlag) {
          let ad;
          try {
            await drive("goYekun");
            await waitPage((x) => x.hasAddim1, 20000);
            const tab = await portalTab();
            const cr = await chrome.scripting.executeScript({
              target: { tabId: tab.id, allFrames: true }, world: "MAIN",
              func: () => {
                try {
                  const a = [...document.querySelectorAll("a")].find((x) => /^Addım\s*1\b/i.test((x.textContent || "").trim()));
                  if (!a) return "";
                  const h = a.getAttribute("href") || "";
                  const m = /__doPostBack\(\s*['"]([^'"]*)['"]\s*,\s*['"]([^'"]*)['"]/.exec(h);
                  if (m && typeof __doPostBack === "function") setTimeout(() => __doPostBack(m[1], m[2]), 50);
                  else setTimeout(() => a.click(), 50);
                  return "ok:" + h.slice(0, 100);
                } catch (e) { return ""; }
              },
            });
            const hit = cr.map((x) => x.result).find((x) => x);
            if (!hit) throw new Error("Addım 1 keçidi tapılmadı");
            await waitPage((x) => x.hasMus, 25000);
            ad = await drive("addimInfo");
          } catch (e) {
            let seen = "";
            try { seen = (await drive("yekunInfo")).join(" | "); } catch (_) {}
            throw new Error(`Müşayiət (Yekun/Addım 1) addımı alınmadı: ${e.message}. Səhifədə görünənlər: ${seen || "(oxunmadı)"}`);
          }
          await grab("musayiet", ad.buttons.filter((b) => b.label === "musayiet"), "addim");
        }
        await gotoList();
        if (gbFail) throw new Error("bəzi sənədlər yüklənmədi");
       });
       if (!stopFlag && !skipped) await putFile("cpx:" + r.gb, sig);
      } catch (e) { log(`XƏTA ${r.gb}: ${e.message}`); try { await gotoList(); } catch (_) {} }
    }
    status(stopFlag ? "Dayandırıldı." : "Bitdi.");
    if (!stopFlag) await chrome.storage.local.remove("runmark");
  } catch (e) { status("Xəta"); log(e.message + " — yenidən başlatsanız, qaldığı yerdən davam edəcək."); }
  $("start").disabled = false; $("stop").disabled = true;
}

$("start").onclick = run;

// ---------- Bank ödənişləri hesabatı (e.customs.gov.az → İdxal/ixrac hesabatları, növ 5) ----------
async function bankTab() {
  const tabs = await chrome.tabs.query({ url: "https://e.customs.gov.az/*" });
  let win = null;
  try { win = await chrome.windows.getCurrent(); } catch (_) {}
  const rank = (t) => (win && t.windowId === win.id ? 0 : 2) + (t.active ? 0 : 1);
  return [...tabs].sort((x, y) => rank(x) - rank(y))[0];
}
async function bpFetch(tab, exportType, a, b) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: pageFetchReport, args: [BP_API, BP_ORDER, exportType, a, b] });
  const r = res && res.result;
  if (!r) throw new Error("səhifədən cavab gəlmədi");
  if (r.error === "nologin") throw new Error("Portala giriş tapılmadı. e.customs.gov.az-a ASAN imza ilə daxil olun.");
  if (r.status === 401) throw new Error("Portal sessiyası bitib (401). Portal səhifəsini F5 ilə yeniləyin və yenidən cəhd edin.");
  if (r.error) { const e = new Error(`portal ${r.status || ""}: ${r.error}`); e.status = r.status; throw e; }
  return unb64(r.b64);
}
async function runBank() {
  if (!licensed) return alert("İcazə yoxdur: aktivləşdirmə kodu lazımdır.");
  const cfg = readCfg();
  if (!cfg.bp_from || !cfg.bp_to) return alert("Bank hesabatı üçün tarixləri gün.ay.il formatında yazın (məs. 01.01.2018).");
  if (cfg.bp_from > cfg.bp_to) return alert("Başlanğıc tarixi sonuncudan böyükdür.");
  if (!cfg.bp_xlsx && !cfg.bp_pdf) return alert("Excel və ya PDF seçin.");
  if (!(await ensureFolderAccess())) return alert("Seçilmiş qovluğa yazmaq icazəsi verilmədi.");
  const tab = await bankTab();
  if (!tab) return alert("e.customs.gov.az açıq deyil. Portala daxil olun və yenidən cəhd edin.");
  stopFlag = false; $("bpStart").disabled = true; $("start").disabled = true; $("stop").disabled = false; $("log").textContent = "";
  const records = [], pdfs = [];
  try {
    const queue = yearChunks(cfg.bp_from, cfg.bp_to);
    log(`Bank ödənişləri: ${dmy(cfg.bp_from)} – ${dmy(cfg.bp_to)}, ${queue.length} hissə.`);
    $("bar").hidden = false; $("bar").max = queue.length; $("bar").value = 0;
    let done = 0;
    while (queue.length && !stopFlag) {
      const [a, b] = queue.shift();
      status(`Hesabat: ${dmy(a)} – ${dmy(b)}`);
      let xml;
      try { xml = parseBankXml(await bpFetch(tab, "xml", a, b)); }
      catch (e) {
        // 041 «məlumat tapılmadı» boş aralıqdır (rədd deyil): keçilir
        if (e.status === 400 && /"code":"041"|məlumat tapılmadı/i.test(e.message)) { $("bar").value = ++done; log(`${dmy(a)}–${dmy(b)}: ödəniş yoxdur`); continue; }
        const h = e.status === 400 && halve(a, b);
        if (h) { log(`${dmy(a)}–${dmy(b)}: portal qəbul etmədi, ikiyə bölünür`); queue.unshift(...h); $("bar").max++; continue; }
        throw e;
      }
      $("bar").value = ++done;
      if (!xml.length) { log(`${dmy(a)}–${dmy(b)}: ödəniş yoxdur`); continue; }
      records.push(...xml);
      if (cfg.bp_pdf) pdfs.push(await bpFetch(tab, "pdf", a, b));
      log(`${dmy(a)}–${dmy(b)}: ${xml.length} qeyd`);
    }
    if (stopFlag) { status("Dayandırıldı."); return; }
    let firm = "";
    try { const [cr] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, world: "MAIN", func: pageFetchCompany, args: [BP_API] }); firm = shortCompany(cr && cr.result); } catch (_) {}
    const nm = `${firm ? firm + " " : ""}Bank ödənişləri ${dmy(cfg.bp_from)}-${dmy(cfg.bp_to)}`;
    if (!records.length) { log("Seçilmiş aralıqda ödəniş tapılmadı."); status("Bitdi."); return; }
    if (cfg.bp_xlsx) {
      const { count, sheets } = bankSheets(records);
      await save(await buildXlsx(JSZip, sheets), nm + ".xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
      log(`Excel: ${count} ödəniş (təkrarlar silindi: ${records.length - count}).`);
    }
    if (cfg.bp_pdf && pdfs.length) {
      const m = await mergePdfs(PDFLib, pdfs);
      await save(m.bytes, nm + ".pdf", "application/pdf");
      log(`PDF: ${pdfs.length} hissə → ${m.pages} səhifə.`);
    }
    status("Bitdi.");
  } catch (e) { status("Xəta"); log(e.message); }
  finally { $("bpStart").disabled = !licensed; $("start").disabled = !licensed; $("stop").disabled = true; }
}
$("bpStart").onclick = runBank;
$("stop").onclick = () => { stopFlag = true; status("Dayandırılır…"); };
$("check").onclick = async () => {
  try { const r = await drive("ping"); log(`Sayt tapıldı (${r.host}). Siyahıda ${r.list} sətir. Addım bölməsi: ${r.hasStep1 ? "bəli" : "yox"}.`); } catch (e) { log("Yoxlama: " + e.message); }
};
$("diag").onclick = async () => {
  try { const r = await drive("inspect"); await save(new TextEncoder().encode(JSON.stringify(r, null, 1)), "diaqnostika.json", "application/json"); log("diaqnostika.json yükləndi."); } catch (e) { log("Diaqnostika: " + e.message); }
};

// ---------- yeniləmə yoxlaması (GitHub) ----------
async function checkUpdate(manual, auto) {
  const box = $("upd");
  try {
    const REPO = "Aytac1999/K-m-k-i";
    const r = await fetch(`https://raw.githubusercontent.com/${REPO}/main/version.json?t=${Date.now()}`, { cache: "no-store" });
    if (!r.ok) throw new Error("HTTP " + r.status);
    const v = await r.json();
    const cur = chrome.runtime.getManifest().version;
    const num = (s) => String(s).split(".").map((x) => parseInt(x, 10) || 0);
    const newer = (a, b) => { const x = num(a), y = num(b); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); } return false; };
    if (!v.version || !newer(v.version, cur)) {
      if (manual) { box.textContent = `Ən son versiyadasınız (v${cur}).`; box.style.display = "block"; setTimeout(() => { box.style.display = "none"; }, 4000); }
      return;
    }
    box.innerHTML = "";
    box.append(`Yeni versiya var: ${v.version} (sizdə ${cur}). `);
    const b = document.createElement("button");
    b.textContent = "İndi yenilə"; b.className = "primary";
    b.onclick = () => selfUpdate(REPO, b, box);
    box.append(b);
    if (v.note) box.append(" — " + v.note);
    box.style.display = "block";
    if (auto) selfUpdate(REPO, b, box);
  } catch (e) {
    if (manual) { box.textContent = "Yoxlamaq alınmadı: " + e.message; box.style.display = "block"; }
  }
}
checkUpdate(false);
$("updBtn").addEventListener("click", () => checkUpdate(true, true));

// Extension qovluğunu GitHub-dakı son versiya ilə əvəz edir (qovluq bir dəfə seçilir) və extensionu yenidən yükləyir
async function selfUpdate(REPO, btn, box) {
  const msg = (t) => { btn.disabled = true; btn.textContent = t; };
  try {
    let h = null;
    try { h = (await getFile("extHandle")) || null; } catch (_) {}
    if (h) {
      let pm = await h.queryPermission({ mode: "readwrite" });
      if (pm !== "granted") pm = await h.requestPermission({ mode: "readwrite" });
      if (pm !== "granted") h = null;
    }
    if (!h) {
      box.append(document.createElement("br"), "Açılan pəncərədə extensionun qovluğunu seçin (içində manifest.json olan qovluq). Bu yalnız bir dəfə lazımdır.");
      h = await window.showDirectoryPicker({ mode: "readwrite", id: "gomruk-ext" });
      try { await h.getFileHandle("manifest.json"); } catch (_) { throw new Error("Seçilən qovluqda manifest.json yoxdur"); }
      await putFile("extHandle", h);
    }
    msg("Yüklənir…");
    const r = await fetch(`https://codeload.github.com/${REPO}/zip/refs/heads/main`, { cache: "no-store" });
    if (!r.ok) throw new Error("GitHub-dan yükləmə alınmadı (" + r.status + ")");
    const z = await JSZip.loadAsync(await r.arrayBuffer());
    const names = Object.keys(z.files).filter((n) => !z.files[n].dir);
    const top = names[0].split("/")[0] + "/";
    msg("Yazılır…");
    const put = (rel, data) => Promise.race([
      (async () => {
        const parts = rel.split("/"); let d = h;
        for (const s of parts.slice(0, -1)) d = await d.getDirectoryHandle(s, { create: true });
        const w = await (await d.getFileHandle(parts[parts.length - 1], { create: true })).createWritable();
        await w.write(data); await w.close();
      })(),
      new Promise((_, rj) => setTimeout(() => rj(new Error("fayl yazılmadı (30 san gözlədi): " + rel)), 30000)),
    ]);
    const list = names.filter((n) => { const rel = n.slice(top.length); return rel && rel !== "manifest.json" && !rel.startsWith(".git") && !rel.startsWith("desktop/"); });
    let k = 0;
    for (const n of list) {
      msg(`Yazılır ${++k}/${list.length}…`);
      await put(n.slice(top.length), await z.files[n].async("uint8array"));
    }
    await put("manifest.json", await z.files[top + "manifest.json"].async("uint8array")); // ən axırda
    msg("Yeniləndi, yenidən başlayır…");
    setTimeout(() => chrome.runtime.reload(), 500);
  } catch (e) {
    btn.disabled = false; btn.textContent = "İndi yenilə";
    const s = document.createElement("div"); s.textContent = "Yeniləmə alınmadı: " + e.message; s.style.color = "#b91c1c"; box.append(s);
  }
}

// ---------- icazə yoxlaması (GitHub-dakı icazeler.json; TTA Kömək­çisi ilə eyni qayda) ----------
let licensed = false;
const LIC_REPO = "Aytac1999/K-m-k-i";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const isoG = (d) => d.toISOString().slice(0, 10);
async function myId() {
  // masaüstü quraşdırmada kod kompüterə sabit bağlıdır (kod.txt, Windows MachineGuid-dən)
  try {
    const t = (await (await fetch(chrome.runtime.getURL("kod.txt"), { cache: "no-store" })).text()).trim().toUpperCase();
    if (/^[A-Z2-9]{8}$/.test(t)) { await chrome.storage.local.set({ devid: t }); return t; }
  } catch (_) {}
  let { devid } = await chrome.storage.local.get("devid");
  if (!devid || !/^[A-Z2-9]{8}$/.test(devid)) {
    const b = crypto.getRandomValues(new Uint8Array(8));
    devid = [...b].map((x) => "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"[x % 32]).join("");
    await chrome.storage.local.set({ devid });
  }
  return devid;
}
function qerar(j, kod) {
  const e = (j.istifadeciler || {})[kod];
  const bu = isoG(new Date());
  if (e && e.blok) return { ok: false, sebeb: "blok" };
  if (e) return e.bitir && bu > e.bitir ? { ok: false, sebeb: "bitib", bitir: e.bitir } : { ok: true, bitir: e.bitir || null };
  if (j.hamisina_ac) return { ok: true, bitir: null };
  return { ok: false, sebeb: "yox" };
}
(async () => {
  const ver = chrome.runtime.getManifest().version;
  const kod = await myId();
  const head = (extra) => { $("myid").innerHTML = `v${ver}<br>kod ${kod}${extra ? " · " + extra : ""}`; };
  head();
  const lock = (be, text) => {
    licensed = !be; $("start").disabled = be; $("bpStart").disabled = be;
    $("lock").style.display = be ? "block" : "none";
    $("lockMsg").textContent = be ? text : ""; $("lockId").textContent = be ? kod : "";
    const n = $("icazeMsg"); n.style.display = !be && text ? "block" : "none"; n.textContent = !be && text ? text : "";
  };
  const apply = (q) => {
    if (q.ok) {
      const qalan = q.bitir ? Math.ceil((new Date(q.bitir + "T23:59:59") - Date.now()) / 864e5) : null;
      head(q.bitir ? "bitir: " + q.bitir : "");
      lock(false, qalan != null && qalan <= 7 ? `İcazənin bitməsinə ${qalan} gün qalıb (${q.bitir}).` : "");
    } else lock(true, q.sebeb === "bitib" ? `İcazənin müddəti bitib (${q.bitir}). Yeniləmək üçün aşağıdakı kodu göndərin:`
      : q.sebeb === "blok" ? "İcazə ləğv edilib. Kodunuz:"
      : "İcazə gözlənilir. İstifadə üçün bu kodu proqramı verən şəxsə göndərin:");
  };
  const { kesh } = await chrome.storage.local.get("kesh");
  if (kesh && kesh.kod === kod && kesh.q) {
    const q = kesh.q;
    apply(!q.ok || !q.bitir || isoG(new Date()) <= q.bitir ? q : { ok: false, sebeb: "bitib", bitir: q.bitir });
  } else lock(true, "İcazə yoxlanılır …");
  for (let c = 0; c < 3; c++) {
    try {
      const r = await fetch(`https://raw.githubusercontent.com/${LIC_REPO}/main/icazeler.json?t=${Date.now()}`, { cache: "no-store" });
      if (r.status === 404) return apply({ ok: true, bitir: null }); // fayl yoxdur: məhdudiyyət yoxdur
      if (r.ok) {
        const j = await r.json();
        const q = qerar(j, kod);
        await chrome.storage.local.set({ kesh: { kod, q } });
        apply(q);
        if ((j.admin || []).includes(kod)) adminPanel(j);
        return;
      }
    } catch (_) {}
    await sleep(2500);
  }
  if (!kesh) lock(true, "İcazə yoxlanıla bilmədi (internet). Bir az sonra yenidən açın. Kodunuz:");
})();
async function adminPanel(j) {
  const { adlar = {} } = await chrome.storage.local.get("adlar");
  const bu = isoG(new Date());
  const rows = Object.entries(j.istifadeciler || {}).map(([k, e]) => {
    const st = e.blok ? "bloklanıb" : e.bitir && bu > e.bitir ? "müddət bitib" : "aktiv";
    return `<tr><td><b>${esc(k)}</b></td><td><input data-ad="${esc(k)}" value="${esc(adlar[k] || "")}" placeholder="ad (yalnız burada)" style="width:90px"></td><td>${esc(e.bitir || "limitsiz")}</td><td>${st}</td></tr>`;
  }).join("");
  $("adm").innerHTML = `<p>Hamıya açıq: <b>${j.hamisina_ac ? "bəli" : "xeyr"}</b>. Yeni kod əlavə etmək üçün kodu Claude-a yazın.</p><table class="cedvel" style="width:100%"><tr><th>Kod</th><th>Ad</th><th>Bitmə</th><th>Vəziyyət</th></tr>${rows || '<tr><td colspan="4">Hələ kod yoxdur.</td></tr>'}</table>`;
  $("adm").querySelectorAll("[data-ad]").forEach((i) => i.addEventListener("change", async () => { adlar[i.dataset.ad] = i.value; await chrome.storage.local.set({ adlar }); }));
  $("admBtn").style.display = "inline-block";
  $("admBtn").onclick = () => { $("adm").style.display = $("adm").style.display === "none" ? "block" : "none"; };
}

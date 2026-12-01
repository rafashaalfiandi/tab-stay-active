// Tab Stay Active — background service worker
//
// Copyright (c) 2026 Rafasha Alfiandi (RafashaCode)
// Website : https://rafashacode.id
// GitHub  : https://github.com/rafashaalfiandi/
// Lisensi : MIT — lihat file LICENSE
//
// Lapisan utama: CDP native (chrome.debugger). Cadangan: spoof.js.
// Di atasnya: probe dari dalam halaman, watchdog, auto-repair, dan
// rekonsiliasi state saat id tab berubah.

const CDP_VERSION = "1.3";
const STATE_KEY = "tabStayActiveState";
const ALARM_NAME = "tabStayActiveKeepAlive";
const ALARM_PERIOD_MIN = 0.5; // 30 detik
const SPOOF_FILE = "spoof.js";
const PROBE_GAP_MS = 600;

let state = {};
const repairing = new Set();
// permintaan perbaikan tambahan yang datang saat tab sedang diperbaiki
const pendingDeep = new Map();
const repairTimers = new Map();

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timeout saat " + label)), ms)
    ),
  ]);
}

function errMsg(e) {
  return (e && e.message) || String(e);
}

// ---------- state ----------------------------------------------------------

// Service worker bisa di-suspend kapan saja, jadi state harus bisa dipulihkan
// dari storage. Entri yang sudah dihapus di memori tidak boleh dibangkitkan
// lagi oleh storage yang basi.
//
// `removed` = id yang sengaja dihapus di sesi service worker ini.
const removedIds = new Set();

async function loadState() {
  const stored = await chrome.storage.local.get(STATE_KEY);
  const incoming = stored[STATE_KEY] || {};
  const merged = { ...incoming };
  // Entri di memori selalu lebih baru daripada storage.
  for (const key of Object.keys(state)) merged[key] = state[key];
  // Entri yang sengaja dihapus: buang juga dari storage lama.
  for (const id of removedIds) delete merged[id];
  state = merged;
}

async function saveState() {
  await chrome.storage.local.set({ [STATE_KEY]: state });
}

function updateBadge(tabId) {
  const entry = state[tabId];
  if (!entry) {
    chrome.action.setBadgeText({ tabId, text: "" }).catch(() => {});
    return;
  }
  if (entry.ok) {
    chrome.action.setBadgeText({ tabId, text: "ON" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#1f9d55" }).catch(() => {});
  } else {
    chrome.action.setBadgeText({ tabId, text: "!" }).catch(() => {});
    chrome.action.setBadgeBackgroundColor({ tabId, color: "#c0392b" }).catch(() => {});
  }
}

// ---------- content script per-origin (document_start) ---------------------

function originPattern(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== "http:" && u.protocol !== "https:" && u.protocol !== "file:") {
      return null;
    }
    if (u.protocol === "file:") return "file:///*";
    return u.origin + "/*";
  } catch (e) {
    return null;
  }
}

function patternId(pattern) {
  let h = 0;
  for (let i = 0; i < pattern.length; i++) {
    h = (h * 31 + pattern.charCodeAt(i)) >>> 0;
  }
  return "tsa_" + h.toString(36);
}

async function registerSpoofPattern(url) {
  const pattern = originPattern(url);
  if (!pattern) return null;
  const id = patternId(pattern);
  const spec = {
    id,
    matches: [pattern],
    js: [SPOOF_FILE],
    runAt: "document_start",
    world: "MAIN",
    allFrames: true,
    persistAcrossSessions: true,
  };
  try {
    const existing = await chrome.scripting.getRegisteredContentScripts({ ids: [id] });
    if (existing && existing.length) {
      await chrome.scripting.updateContentScripts([spec]);
    } else {
      await chrome.scripting.registerContentScripts([spec]);
    }
    return { id, pattern };
  } catch (e) {
    return null;
  }
}

async function unregisterSpoofPattern(id) {
  if (!id) return;
  // Jangan unregister kalau tab lain masih memakai origin yang sama.
  for (const key of Object.keys(state)) {
    if ((state[key].patterns || []).includes(id)) return;
  }
  try {
    await chrome.scripting.unregisterContentScripts({ ids: [id] });
  } catch (e) {
    /* sudah tidak terdaftar */
  }
}

// ---------- spoof (lapisan cadangan otomatis) -----------------------------

// Menandai tab yang spoof-nya pernah terpasang (info saja).
const spoofedTabs = new Set();

async function applySpoofNow(tabId) {
  await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    world: "MAIN",
    files: [SPOOF_FILE],
  });
  spoofedTabs.add(tabId);
  if (state[tabId]) state[tabId].spoofed = true;
  return true;
}

// Rollback spoof. Kalau halaman tidak pernah disuntik, func-nya
// mengembalikan "n/a" dan tidak meninggalkan jejak.
async function restoreSpoof(tabId) {
  spoofedTabs.delete(tabId);
  if (state[tabId]) state[tabId].spoofed = false;
  await chrome.scripting
    .executeScript({
      target: { tabId, allFrames: true },
      world: "MAIN",
      func: () => {
        try {
          return window.__tsaRestore ? window.__tsaRestore() : "n/a";
        } catch (e) {
          return "error";
        }
      },
    })
    .catch(() => {});
}

// ---------- CDP ------------------------------------------------------------

async function isDebuggable(tabId) {
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.url) return false;
    return /^(https?|file):/i.test(tab.url);
  } catch (e) {
    return false;
  }
}

async function sendCdp(tabId, method, params) {
  return withTimeout(
    chrome.debugger.sendCommand({ tabId }, method, params || {}),
    6000,
    method
  );
}

async function applyCdp(tabId) {
  const targets = await chrome.debugger.getTargets();
  const attached = targets.some((t) => t.tabId === tabId && t.attached);
  if (!attached) {
    try {
      await withTimeout(
        chrome.debugger.attach({ tabId }, CDP_VERSION),
        8000,
        "debugger.attach"
      );
    } catch (e) {
      // Tool lain memegang slot debugger -> pakai lapisan spoof saja.
      throw new Error("debugger tidak tersedia: " + errMsg(e));
    }
  }
  try {
    await sendCdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  } catch (e) {
    // Attachment lama sudah mati -> pasang ulang.
    await chrome.debugger.detach({ tabId }).catch(() => {});
    await new Promise((r) => setTimeout(r, 400));
    await withTimeout(
      chrome.debugger.attach({ tabId }, CDP_VERSION),
      8000,
      "debugger.attach (ulang)"
    );
    await sendCdp(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  }
  // Best-effort: beberapa tipe target tidak mendukungnya.
  try {
    await sendCdp(tabId, "Page.setWebLifecycleState", { state: "active" });
  } catch (e) {
    /* tidak didukung untuk target ini */
  }
}

// ---------- probe / verifikasi ---------------------------------------------

// Mengukur apa yang halaman itu sendiri lihat.
//
// Penungguannya di service worker, bukan di dalam halaman (timer halaman bisa
// di-throttle Chrome). Di halaman cukup dipasang penghitung rAF sementara
// yang menghapus dirinya sendiri begitu selesai diukur.
//
// Nama property-nya diacak tiap probe supaya tidak meninggalkan sidik jari
// yang bisa dideteksi halaman.
async function probeStart(tabId) {
  const key = "__tsaP" + Math.random().toString(36).slice(2, 10);
  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        args: [key],
        func: (key) => {
          try {
            const prev = window[key];
            if (prev && prev.rafId) {
              try {
                cancelAnimationFrame(prev.rafId);
              } catch (e) {}
            }
            const p = { n: 0, rafId: 0, beats0: null };
            const loop = () => {
              p.n++;
              try {
                p.rafId = requestAnimationFrame(loop);
              } catch (e) {}
            };
            try {
              p.rafId = requestAnimationFrame(loop);
            } catch (e) {}
            const tsa = window.__tsa || null;
            p.beats0 = tsa && tsa.beats ? tsa.beats() : null;
            Object.defineProperty(window, key, {
              configurable: true,
              enumerable: false,
              writable: true,
              value: p,
            });
            return {
              vis: document.visibilityState,
              hid: document.hidden,
              foc: (() => {
                try {
                  return document.hasFocus();
                } catch (e) {
                  return null;
                }
              })(),
            };
          } catch (e) {
            return null;
          }
        },
      }),
      5000,
      "probe-start"
    );
    if (!res || !res[0] || !res[0].result) return null;
    return { ...res[0].result, key };
  } catch (e) {
    return null;
  }
}

async function probeStop(tabId, key) {
  try {
    const res = await withTimeout(
      chrome.scripting.executeScript({
        target: { tabId },
        world: "MAIN",
        args: [key],
        func: (key) => {
          try {
            const p = window[key];
            // Bersihkan jejak: hentikan penghitung & hapus propertynya.
            if (p && p.rafId) {
              try {
                cancelAnimationFrame(p.rafId);
              } catch (e) {}
            }
            try {
              delete window[key];
            } catch (e) {}
            if (!p) return null;
            const tsa = window.__tsa || null;
            const beats1 = tsa && tsa.beats ? tsa.beats() : null;
            return {
              n: p.n,
              beats0: p.beats0,
              beats1,
              rafCalls: tsa && tsa.rafCalls ? tsa.rafCalls() : null,
              patched: tsa ? tsa.patched : null,
              tl: (() => {
                try {
                  return document.timeline.currentTime;
                } catch (e) {
                  return null;
                }
              })(),
            };
          } catch (e) {
            return null;
          }
        },
      }),
      5000,
      "probe-stop"
    );
    return res && res[0] && res[0].result ? res[0].result : null;
  } catch (e) {
    return null;
  }
}

// Mengukur "detak" halaman: apakah benar-benar merender (rAF jalan) dan
// apakah jam virtual berdetak.
async function measureAlive(tabId) {
  const p1 = await probeStart(tabId);
  if (!p1) return { probe: null, alive: false, hz: 0, fps: null };

  // Tunggu di service worker (tidak di-throttle).
  await new Promise((r) => setTimeout(r, PROBE_GAP_MS));

  const p2 = await probeStop(tabId, p1.key);
  if (!p2) return { probe: p1, alive: false, hz: 0, fps: null };

  const fps = Math.round(p2.n / (PROBE_GAP_MS / 1000));
  const hz =
    p2.beats0 !== null && p2.beats1 !== null
      ? Math.round((p2.beats1 - p2.beats0) / (PROBE_GAP_MS / 1000))
      : null;

  const probe = {
    vis: p1.vis,
    hid: p1.hid,
    foc: p1.foc,
    tl: p2.tl,
    fps,
    hz,
    rafCalls: p2.rafCalls,
    patched: p2.patched,
  };

  // Syarat aktif: visible + focus, dan merender atau jamnya berdetak.
  const visible = p1.vis === "visible" && p1.hid === false;
  const focused = p1.foc === true;
  const rendering = fps >= 5;
  const ticking = hz === null ? true : hz >= 5;
  const alive = visible && focused && rendering && ticking;
  return { probe, hz, fps, alive };
}

// ---------- repair ---------------------------------------------------------

// deep = true  -> pasang ulang lapisan + verifikasi penuh.
// deep = false -> pasang ulang lapisan saja, tanpa probe (dipakai saat user
//                 pindah tab: harus cepat supaya tidak terasa lag).
async function ensureTab(tabId, deep = true) {
  if (!state[tabId]) return;
  if (repairing.has(tabId)) {
    // Sedang diperbaiki -> catat permintaannya supaya tidak hilang.
    pendingDeep.set(tabId, (pendingDeep.get(tabId) || false) || deep);
    return;
  }
  repairing.add(tabId);
  try {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) {
      // Tab tidak bisa diakses (di-discard / renderer mati). Jangan hapus
      // state di sini; reconcile() yang memutuskan.
      const entry = state[tabId];
      if (entry && !entry.orphanAt) {
        entry.orphanAt = Date.now();
        await saveState();
      }
      scheduleRepair(tabId, 3000);
      return;
    }
    if (tab.discarded) {
      // Tab di-discard belum punya renderer -> jangan sentuh debugger.
      scheduleRepair(tabId, 5000);
      return;
    }

    const entry = state[tabId];

    // 1) Cegah tab di-discard (Memory Saver).
    await chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});

    // 2) Lapisan utama: focus emulation CDP. Kalau tidak bisa dipakai,
    //    otomatis beralih ke spoof.
    //    `cdpBlockedUntil` dipakai setelah user menekan "Cancel" pada banner
    //    debug Chrome: selama itu jangan attach ulang, pakai spoof saja.
    const cdpBlocked = (entry.cdpBlockedUntil || 0) > Date.now();
    let cdpOk = false;
    if (!cdpBlocked && (await isDebuggable(tabId))) {
      try {
        await applyCdp(tabId);
        cdpOk = true;
        entry.method = "cdp";
        entry.error = null;
      } catch (e) {
        entry.error = errMsg(e);
      }
    }
    if (!cdpOk) {
      entry.method = "spoof";
      // CDP yang diblokir user bukan error -> jangan tampilkan "Gagal".
      if (cdpBlocked) entry.error = null;
    }

    // 3) Lapisan cadangan: spoof. Content script document_start per-origin
    //    -> aktif sebelum script halaman jalan, jadi tidak ada celah navigasi.
    const needSpoof = !cdpOk;

    if (needSpoof) {
      const reg = await registerSpoofPattern(tab.url || entry.url);
      if (reg && !(entry.patterns || []).includes(reg.id)) {
        entry.patterns = [...(entry.patterns || []), reg.id];
      }
      try {
        await applySpoofNow(tabId);
        entry.error = null;
      } catch (e) {
        if (!entry.error) entry.error = errMsg(e);
      }
    } else {
      // CDP normal -> spoof dimatikan lagi supaya halaman tetap bersih.
      await restoreSpoof(tabId);
      const oldPatterns = entry.patterns || [];
      entry.patterns = []; // lepas dulu, biar unregister tidak melihat dirinya sendiri
      for (const id of oldPatterns) {
        await unregisterSpoofPattern(id);
      }
    }

    // 4) Verifikasi: apa yang dilihat halaman + apakah jamnya berdetak?
    let measured = deep
      ? await measureAlive(tabId)
      : {
          probe: entry.verified || null,
          alive: !!entry.ok,
          hz: (entry.verified && entry.verified.hz) || 0,
          fps: (entry.verified && entry.verified.fps) || null,
        };

    // Halaman yang tidak bisa di-probe (chrome://, PDF internal, situs yang
    // blokir injeksi) -> jangan tandai gagal, cukup catat tidak terverifikasi.
    const probeable = !!measured.probe;

    // Eskalasi: kalau halaman belum "hidup", tambah lapisan (spoof, lalu
    // pasang ulang CDP) maksimal 2x percobaan.
    for (let attempt = 0; deep && attempt < 2 && probeable && !measured.alive; attempt++) {
      // Pengaman: spoof dipasang walau CDP terlihat normal.
      if (!entry.spoofed) {
        try {
          await applySpoofNow(tabId);
        } catch (e) {}
      }
      if (!cdpOk && !cdpBlocked && (await isDebuggable(tabId))) {
        try {
          await applyCdp(tabId);
          cdpOk = true;
          entry.method = "cdp";
        } catch (e) {}
      }
      measured = await measureAlive(tabId);
    }

    // Kalau hidup bersama spoof, method-nya jadi "cdp+spoof".
    if (measured.alive && entry.spoofed && cdpOk) {
      entry.method = "cdp+spoof";
    } else if (!measured.alive && entry.spoofed && !cdpOk) {
      entry.method = "spoof";
    }

    entry.verified = measured.probe
      ? { ...measured.probe, hz: measured.hz, fps: measured.fps }
      : null;
    if (deep) {
      entry.ok = probeable ? measured.alive : true;
      entry.unverifiable = !probeable;
    } else {
      // Jalur cepat: jangan diubah kalau tidak ada info baru.
      entry.unverifiable = !probeable;
    }
    entry.url = tab.url || entry.url;
    entry.title = tab.title || entry.title;
    entry.windowId = tab.windowId;
    entry.index = tab.index;
    entry.orphanAt = null;
    entry.ts = entry.ts || Date.now();
    await saveState();
    updateBadge(tabId);
  } finally {
    repairing.delete(tabId);
    // Permintaan perbaikan yang datang saat ini berlangsung -> jalankan juga.
    if (pendingDeep.has(tabId)) {
      const wantDeep = pendingDeep.get(tabId);
      pendingDeep.delete(tabId);
      scheduleRepair(tabId, 50, wantDeep);
    }
  }
}

function scheduleRepair(tabId, delay = 1200, deep = true) {
  if (!state[tabId]) return;
  if (repairTimers.has(tabId)) clearTimeout(repairTimers.get(tabId));
  const t = setTimeout(async () => {
    repairTimers.delete(tabId);
    await ensureTab(tabId, deep);
  }, delay);
  repairTimers.set(tabId, t);
}

// ---------- ON / OFF (hanya dari aksi pengguna) ----------------------------

async function enableTab(tabId) {
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab) return;
  removedIds.delete(tabId);
  state[tabId] = {
    url: tab.url || "",
    title: tab.title || "",
    windowId: tab.windowId,
    index: tab.index,
    ok: false,
    method: "none",
    error: null,
    ts: Date.now(),
    verified: null,
    patterns: [],
    spoofed: false,
    orphanAt: null,
  };
  await saveState();
  updateBadge(tabId);
  await ensureTab(tabId);
}

async function disableTab(tabId) {
  const entry = state[tabId];
  const patterns = (entry && entry.patterns) || [];
  delete state[tabId];
  removedIds.add(tabId);
  pendingDeep.delete(tabId);
  await saveState();

  if (repairTimers.has(tabId)) {
    clearTimeout(repairTimers.get(tabId));
    repairTimers.delete(tabId);
  }

  // Roll back spoof supaya halaman kembali normal.
  await restoreSpoof(tabId);

  // Hapus content script document_start milik tab ini (kalau tidak dipakai
  // tab lain yang satu origin).
  for (const id of patterns) {
    await unregisterSpoofPattern(id);
  }

  // Lepas debugger kalau masih terpasang.
  const targets = await chrome.debugger.getTargets().catch(() => []);
  if (targets.some((t) => t.tabId === tabId && t.attached)) {
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }
  updateBadge(tabId);
}

async function repairAll() {
  const ids = Object.keys(state).map(Number);
  // Paralel per tab: banyak tab aktif tidak boleh bikin watchdog lambat.
  await Promise.all(ids.map((id) => ensureTab(id, true)));
}

// ---------- reconcile ------------------------------------------------------

// Tab id bisa berubah (tab di-discard lalu di-restore, atau browser restart).
// Tab yang di-discard punya `url` kosong di tabs.query, jadi pencocokan
// bertahap: URL -> tab ter-discard di posisi yang sama -> yaup, entri
// ditandai "yatim" dan baru dihapus setelah masa tenggang.
const ORPHAN_GRACE_MS = 90000;

async function reconcile() {
  let tabs = [];
  try {
    tabs = await chrome.tabs.query({});
  } catch (e) {
    return;
  }
  const alive = new Set(tabs.map((t) => t.id));
  let changed = false;
  const now = Date.now();

  for (const idStr of Object.keys(state)) {
    const id = Number(idStr);
    if (alive.has(id)) {
      if (state[idStr].orphanAt) {
        state[idStr].orphanAt = null;
        changed = true;
      }
      continue;
    }
    const entry = state[idStr];

    // 1) Cocokkan berdasarkan URL.
    const candidates = tabs.filter((t) => entry.url && t.url && t.url === entry.url);
    let match =
      candidates.find((t) => state[t.id] === undefined) ||
      candidates.find((t) => t.discarded) ||
      candidates[0];

    // 2) Tab ter-discard: url-nya kosong, tapi posisinya di tab strip sama.
    if (!match && entry.windowId !== undefined) {
      match = tabs.find(
        (t) =>
          t.discarded &&
          t.windowId === entry.windowId &&
          (entry.index === undefined || t.index === entry.index)
      );
    }

    if (match) {
      // Tab yang sama, cuma id-nya berubah -> pindahkan state ke id baru.
      delete state[idStr];
      removedIds.delete(match.id);
      state[match.id] = { ...entry, orphanAt: null, ts: entry.ts || now };
      changed = true;
      scheduleRepair(match.id, 500);
      updateBadge(match.id);
      continue;
    }

    // 3) Tidak ketemu: beri masa tenggang sebelum dianggap benar-benar ditutup.
    if (!entry.orphanAt) {
      entry.orphanAt = now;
      changed = true;
    } else if (now - entry.orphanAt > ORPHAN_GRACE_MS) {
      delete state[idStr];
      removedIds.add(id);
      changed = true;
    }
  }
  if (changed) await saveState();
}

// ---------- watchdog -------------------------------------------------------

async function setupAlarm() {
  await chrome.alarms.clear(ALARM_NAME);
  chrome.alarms.create(ALARM_NAME, {
    periodInMinutes: ALARM_PERIOD_MIN,
    delayInMinutes: 0.1,
  });
}

// ---------- events ---------------------------------------------------------

chrome.runtime.onInstalled.addListener(async () => {
  await loadState();
  await setupAlarm();
  await reconcile();
  await repairAll();
});

chrome.runtime.onStartup.addListener(async () => {
  await loadState();
  await setupAlarm();
  await reconcile();
  await repairAll();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== ALARM_NAME) return;
  await loadState();
  await reconcile();
  await repairAll();
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg) return;
      await loadState();

      if (msg.type === "GET_STATE") {
        sendResponse({ state });
        return true;
      }
      if (msg.type === "TOGGLE") {
        if (state[msg.tabId]) {
          await disableTab(msg.tabId);
          sendResponse({ on: false });
        } else {
          await enableTab(msg.tabId);
          sendResponse({ on: true, entry: state[msg.tabId] });
        }
        return true;
      }
      if (msg.type === "DISABLE_ALL") {
        const ids = Object.keys(state).map(Number);
        for (const id of ids) await disableTab(id);
        sendResponse({ on: false });
        return true;
      }
      if (msg.type === "REPAIR_NOW") {
        // Buka blokir CDP supaya "Perbaiki" selalu mencoba jalur native lagi.
        for (const key of Object.keys(state)) {
          if (state[key].cdpBlockedUntil) state[key].cdpBlockedUntil = 0;
        }
        await reconcile();
        await repairAll();
        sendResponse({ ok: true });
        return true;
      }
    } catch (err) {
      sendResponse({ error: errMsg(err) });
    }
  })();
  return true;
});

// Debugger terputus: jangan mematikan state, tapi perbaiki lagi.
chrome.debugger.onDetach.addListener(async (source, reason) => {
  if (source.tabId === undefined) return;
  const id = source.tabId;
  if (!state[id]) return;

  if (reason === "canceled_by_user") {
    // User menekan "Cancel" pada banner debug Chrome. Attach ulang akan
    // memunculkan banner terus-menerus, jadi pindah ke spoof dan berhenti
    // mencoba CDP untuk tab ini selama 10 menit.
    const entry = state[id];
    entry.cdpBlockedUntil = Date.now() + 10 * 60 * 1000;
    entry.method = "spoof";
    await saveState();
    // Pasang spoof sekarang juga supaya status tetap hidup.
    try {
      const tab = await chrome.tabs.get(id);
      const reg = await registerSpoofPattern(tab.url || entry.url);
      if (reg && !(entry.patterns || []).includes(reg.id)) {
        entry.patterns = [...(entry.patterns || []), reg.id];
      }
      await applySpoofNow(id);
    } catch (e) {}
    scheduleRepair(id, 500);
    return;
  }

  // Detach lain (target closed, renderer restart, dll) -> pasang ulang.
  scheduleRepair(id, 1500);
});

// Navigasi / reload / tab di-restore dari discard.
chrome.tabs.onUpdated.addListener(async (tabId, changeInfo) => {
  if (!state[tabId]) {
    await reconcile();
    return;
  }
  if (changeInfo.status === "loading" || changeInfo.status === "complete") {
    scheduleRepair(tabId, 250);
  }
});

// User pindah tab -> pertegas ulang tab yang di-ON supaya emulasi fokus
// langsung aktif lagi (bukan nunggu watchdog).
chrome.tabs.onActivated.addListener(async () => {
  await loadState();
  const ids = Object.keys(state).map(Number);
  await Promise.all(ids.map((id) => ensureTab(id, false)));
});

// Tab ditutup ATAU di-discard. Jangan hapus state di sini: kalau di-discard,
// tab akan di-restore dengan id baru. reconcile() yang memutuskan.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (!state[tabId]) return;
  await reconcile();
});

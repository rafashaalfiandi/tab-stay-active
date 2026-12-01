// popup.js — antarmuka popup Tab Stay Active
//
// Copyright (c) 2026 Rafasha Alfiandi (RafashaCode)
// Website : https://rafashacode.id
// GitHub  : https://github.com/rafashaalfiandi/
// Lisensi : MIT — lihat file LICENSE

const $ = (id) => document.getElementById(id);

let currentTab = null;
let tabState = {};

function hostOf(url) {
  try {
    return new URL(url).hostname || url;
  } catch (e) {
    return url || "";
  }
}

function render(tabId) {
  const entry = tabState[tabId];
  const btn = $("toggle");
  const status = $("status");

  if (entry) {
    btn.classList.add("on");
    btn.classList.remove("off");
    btn.querySelector(".label").textContent = "AKTIF";
    btn.querySelector(".hint").textContent = "Klik untuk mematikan tab ini";
    if (entry.ok) {
      status.classList.remove("err");
      if (entry.unverifiable) {
        status.textContent =
          "Aktif (" +
          (entry.method === "cdp" ? "CDP native" : "lapisan cadangan") +
          "). Halaman ini tidak bisa diprobe, jadi status tidak bisa diverifikasi dari dalam halaman.";
        return;
      }
      const v = entry.verified;
      const detail = v
        ? ` Terverifikasi: visible=${v.vis}, hidden=${v.hid}, focus=${v.foc}` +
          (v.fps !== null && v.fps !== undefined ? `, render=${v.fps}fps` : "") +
          (v.hz !== null && v.hz !== undefined ? `, detak=${v.hz}/dtk` : "") +
          "."
        : "";
      const how =
        entry.method === "cdp"
          ? "Aktif (CDP native — tanpa jejak JS di halaman). Auto-repair & watchdog aktif."
          : entry.method === "cdp+spoof"
            ? "Aktif (CDP + pengaman spoof). Auto-repair & watchdog aktif."
            : "Aktif (cadangan spoof — CDP tidak tersedia). Auto-repair & watchdog aktif.";
      status.textContent = how + detail;
    } else {
      status.classList.add("err");
      status.textContent = "Gagal: " + (entry.error || "tidak diketahui");
    }
  } else {
    btn.classList.remove("on");
    btn.classList.add("off");
    btn.querySelector(".label").textContent = "MATIKAN";
    btn.querySelector(".hint").textContent = "Klik untuk mengaktifkan tab ini";
    status.classList.remove("err");
    status.textContent = "";
  }
}

function renderList() {
  const ids = Object.keys(tabState).map(Number);
  $("count").textContent = String(ids.length);
  $("listWrap").hidden = ids.length === 0;
  const ul = $("list");
  ul.innerHTML = "";
  for (const id of ids) {
    const e = tabState[id];
    const li = document.createElement("li");
    const span = document.createElement("span");
    span.className = "t";
    span.textContent = e.title || hostOf(e.url) || "Tab " + id;
    span.title = e.url || "";
    const btn = document.createElement("button");
    btn.textContent = "OFF";
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      await ask({ type: "TOGGLE", tabId: id });
      await refresh();
    });
    li.appendChild(span);
    li.appendChild(btn);
    ul.appendChild(li);
  }
}

// Kirim pesan ke service worker dengan batas waktu, supaya tombol tidak
// menggantung kalau tab sedang di-discard / renderer sibuk.
function ask(msg, ms = 30000) {
  return Promise.race([
    chrome.runtime.sendMessage(msg),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timeout menunggu service worker")), ms)
    ),
  ]).catch((e) => ({ error: (e && e.message) || String(e) }));
}

async function refresh() {
  const res = await ask({ type: "GET_STATE" });
  tabState = (res && res.state) || {};
  render(currentTab ? currentTab.id : -1);
  renderList();
}

// Auto-refresh ringan: status & verifikasi selalu terbaru tanpa perlu
// popup ditutup-dibuka.
let refreshTimer = null;
function startAutoRefresh() {
  if (refreshTimer) return;
  refreshTimer = setInterval(() => {
    refresh().catch(() => {});
  }, 2500);
}

async function init() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  currentTab = tabs[0] || null;
  if (currentTab) {
    $("tabTitle").textContent = currentTab.title || hostOf(currentTab.url);
    $("tabTitle").title = currentTab.url || "";
  }
  await refresh();
  startAutoRefresh();
}

$("toggle").addEventListener("click", async () => {
  if (!currentTab) return;
  $("toggle").disabled = true;
  $("status").classList.remove("err");
  $("status").textContent = "Memproses…";
  const res = await ask({ type: "TOGGLE", tabId: currentTab.id });
  if (res && res.error) {
    $("status").classList.add("err");
    $("status").textContent = "Gagal: " + res.error;
  }
  await refresh();
  $("toggle").disabled = false;
});

$("disableAll").addEventListener("click", async () => {
  $("disableAll").disabled = true;
  await ask({ type: "DISABLE_ALL" });
  await refresh();
  $("disableAll").disabled = false;
});

$("repair").addEventListener("click", async () => {
  $("repair").disabled = true;
  $("status").classList.remove("err");
  $("status").textContent = "Memperbaiki…";
  await ask({ type: "REPAIR_NOW" });
  await refresh();
  $("repair").disabled = false;
});

init();

<div align="center">

<img src="logo.png" alt="Tab Stay Active" width="120" height="120">

# Tab Stay Active

**Ekstensi Chrome untuk menjaga satu tab tetap hidup — timer, WebSocket, dan
animasi terus jalan walau kamu sudah pindah ke tab lain.**

[![Lisensi: MIT](https://img.shields.io/badge/Lisensi-MIT-teal.svg)](LICENSE)
![Chrome](https://img.shields.io/badge/Chrome-MV3-4285F4.svg)
![Edge](https://img.shields.io/badge/Edge-supported-0078D4.svg)

Website: **[rafashacode.id](https://rafashacode.id)** ·
GitHub: **[rafashaalfiandi](https://github.com/rafashaalfiandi/)**

</div>

---

## Masalahnya

Chrome diam-diam "mematikan" tab yang tidak terlihat. Begitu kamu pindah tab,
halaman jadi `hidden`, lalu Chrome mem-throttle timer, animasi, dan polling di
belakang layar.

Buat pemakaian biasa, ini hal baik. Buat halaman yang *harus* tetap hidup,
ini justru masalah.

Gejalanya di platform ujian/CBT:

| Gejala | Yang sebenarnya terjadi |
|---|---|
| Timer soal berhenti / meloncat | `setTimeout` & `setInterval` di-throttle |
| Spinner membeku, halaman "hang" | `requestAnimationFrame` berhenti dirender |
| WebSocket putus | Browser suspend koneksi di tab background |
| Session ke-reset | Halaman baca `document.hidden` / `blur` sebagai "keluar" |
| Waktu pengerjaan tidak sinkron | Timer halaman melambat, bukan jam dinding |

**Tab Stay Active** membuat tab yang kamu aktifkan tidak pernah merasa
"tidak aktif" — sampai kamu sendiri yang memintanya berhenti.

---

> ### ⚠️ Baca ini sebelum pakai
>
> Ekstensi ini bekerja di sisi **perilaku browser**: fokus, visibility, timer.
> Yang **tidak** disentuhnya: kamera/mikrofon, identitas, dan deteksi
> biometri atau pola mengetik di server.
>
> Platform ujian modern punya dua lapis proteksi:
>
> 1. **Lapis browser** — fokus, visibility, timer → *ini yang ditangani
>    ekstensi ini*.
> 2. **Lapis server** — kamera, proctoring AI, analisis perilaku → *di luar
>    jangkauan ekstensi browser*.
>
> Platform secure browser seperti **Safe Exam Browser** atau **Respondus
> LockDown** bisa mendeteksi ekstensi Chrome dan **menolak ujian**.
>
> Extensi ini tidak membuat kamu kebal dari deteksi. Gunakan sesuai
> **ketentuan platform** yang kamu pakai — banyak platform melarang
> perpindahan tab saat ujian.

---

## Fitur

| | Fitur | Kenapa |
|---|---|---|
| ⚙️ | **Satu mode otomatis** | Tidak ada menu mode. CDP native jadi jalur utama, spoof hanya cadangan otomatis. |
| 🎯 | **ON per tab** | Nyalakan di Tab 1, pindah ke Tab 2 — Tab 1 tetap aktif. |
| 🌐 | **Semua website** | `<all_urls>`, bukan cuma localhost. |
| 🛠️ | **Self-repairing** | Status ON hilang hanya kalau kamu tekan OFF. Discard, freeze, navigasi, detach → diperbaiki sendiri. |
| ✅ | **Terverifikasi** | Badge `ON` berarti **diukur dari dalam halaman**, bukan asumsi: `visible`/`hidden`/`hasFocus`, fps render, detak jam. |
| 🚫 | **Anti banner-loop** | Tekan "Cancel" di banner debugging Chrome → otomatis pindah mode, banner tidak muncul lagi selama 10 menit. |
| 🪫 | **Hemat CPU** | Jam virtual hanya berputar kalau ada pekerjaan sungguhan yang menunggu. |

Berjalan di **Chrome**, **Edge**, dan **Chromium** lain (Linux, Fedora termasuk
Chrome flatpak, Windows, macOS).

---

## Cara kerja

Empat lapis, berurutan dari yang paling bersih:

```
        Tab kamu di-ON
              │
              ▼
   ┌──────────────────────┐
   │  1. CDP native       │  chrome.debugger
   │     setFocusEmulation│  → tidak ada JS yang disuntik ke halaman
   │     setLifecycleState│  → halaman tak pernah merasa hidden
   └──────────┬───────────┘
              │ gagal / diblokir user
              ▼
   ┌──────────────────────┐
   │  2. Spoof (MAIN)     │  visibilityState, hidden, hasFocus,
   │     jam virtual      │  rAF + timer + idle callback sendiri
   └──────────┬───────────┘
              │ navigasi / origin baru
              ▼
   ┌──────────────────────┐
   │  3. Content script   │  document_start per-origin
   │     per-origin       │  → aktif SEBELUM script halaman jalan
   └──────────┬───────────┘
              │ tiap 30 detik
              ▼
   ┌──────────────────────┐
   │  4. Watchdog         │  chrome.alarms + reconcile()
   │     verifikasi       │  → ukur ulang, eskalasi kalau halaman mati
   └──────────────────────┘
```

### Lapisan 1 — CDP native (jalur utama)

`Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState: active`.

Efeknya: `document.hasFocus()` → `true`, `visibilityState` → `"visible"`, rAF
tetap ~60fps, timer tidak di-throttle, `document.timeline` terus maju.

**Ini native** — nol baris JS masuk ke halaman, jadi situs atau sistem
monitoring tidak bisa melihat manipulasi. Efek samping tunggal: Chrome
menampilkan banner *"Tab Stay Active started debugging this browser"* di
toolbar. Itu syarat bawaan `chrome.debugger` dan tidak bisa dihilangkan.

### Lapisan 2 — Spoof (cadangan otomatis)

Dinyalakan **hanya** kalau CDP tidak bisa dipakai: ada tool lain yang memegang
slot debugger, atau kamu menekan "Cancel" pada banner.

| Yang di-override | Efek |
|---|---|
| `Document.prototype.visibilityState` | selalu `"visible"` |
| `Document.prototype.hidden` | selalu `false` |
| `Document.prototype.hasFocus()` | selalu `true` |
| Event `blur`, `visibilitychange`, `freeze`, `resume` | ditelan |
| `requestAnimationFrame` | dijadwalkan jam virtual + native (siapa dulu selesai menang) |
| `setTimeout`, `setInterval` | jam virtual penuh, dengan catch-up terbatas |
| `requestIdleCallback` | dijadwalkan jam virtual |
| `document.timeline.currentTime` | terus maju walau tab beku |

Timer native di tab background di-throttle Chrome — termasuk *intensive
throttling* 1×/menit. Karena itu semua timer halaman diganti **jam virtual**
yang digerakkan tiga detak berlapis:

| Detak | Peran | Kapan |
|---|---|---|
| **Worker** | utama — timer di Worker tidak kena throttling | selalu |
| **rantai `setTimeout` native** | cadangan 1 | selalu |
| **MessageChannel** | cadangan 2 — *task*, bukan timer, jadi tidak kena throttling | hanya saat sumber utama melambat |

Deteksi "sumber utama melambat" memakai **laju frame** (berapa frame logis
yang hilang dalam satu periode watchdog), bukan "sejak detak terakhir" —
cara lama salah, karena timer yang ter-throttle fire berbarengan dengan
watchdog sehingga cadangannya tidak pernah aktif.

> ⚠️ Lapisan ini meninggalkan jejak: descriptor yang dimodifikasi bisa
> terdeteksi sistem monitoring yang teliti. Karena itu spoof **tidak pernah**
> jadi pilihanmu — begitu CDP normal lagi, spoof langsung dicabut dan halaman
> kembali bersih.

### Lapisan 3 — Content script `document_start` per-origin

Spoof didaftarkan per-origin dengan `runAt: document_start`, jadi override
aktif sebelum script halaman berjalan — tidak ada celah saat navigasi.

### Lapisan 4 — Watchdog & rekonsiliasi

- `chrome.alarms` tiap **30 detik** — pastikan CDP masih terpasang, spoof
  masih bekerja, status masih terverifikasi.
- `chrome.tabs.onActivated` — begitu kamu ganti tab, tab yang di-ON langsung
  ditegaskan ulang, tidak menunggu 30 detik.
- `reconcile()` — memetakan ulang state saat tab id berubah (discard/restore,
  restart browser): cocokkan URL, lalu posisi di tab strip, lalu masa tenggan
  90 detik sebelum dianggap benar-benar ditutup.

---

## Instalasi

Chrome **≥ 137** memblokir flag `--load-extension`, jadi load lewat command
line sudah tidak bisa. Pakai GUI (berlaku untuk Chrome, Chrome flatpak, Edge):

1. Buka `chrome://extensions`
2. Aktifkan **Developer mode** (pojok kanan atas)
3. Klik **Load unpacked** → pilih folder `tab-stay-active/`
4. Pin ikonnya ke toolbar (ikon puzzle → pin "Tab Stay Active")

<details>
<summary>Chrome flatpak (Fedora)</summary>

Salin ke path yang pasti terjangkau sandbox:

```bash
mkdir -p ~/.var/app/com.google.Chrome/tab-stay-active
cp -r /path/ke/tab-stay-active/. ~/.var/app/com.google.Chrome/tab-stay-active/
```

</details>

<details>
<summary>Buat paket zip (arsip/backup)</summary>

```bash
cd tab-stay-active && zip -r ../tab-stay-active.zip .
```

</details>

### Izin per situs

`chrome://extensions` → Detail → **Site access** → **On all sites**.

Default Chrome adalah *On click* (hanya aktif saat kamu klik ikon), dan
tab yang sudah aktif bisa mati saat navigasi. Set ke **On all sites** supaya
stabil.

---

## Pemakaian

1. Buka tab yang mau dijaga (mis. tab ujian).
2. Klik ikon **Tab Stay Active** di toolbar.
3. Tekan **AKTIFKAN**.
4. Pindah ke tab lain — timer, WebSocket, animasi, polling, dan
   `document.hasFocus()` tetap jalan.
5. Popup menampilkan status terverifikasi, mis.
   `visible=true, hidden=false, focus=true, render=61fps`.
   Kalau ada badge `!`, klik **Perbaiki sekarang**.
6. Untuk berhenti: balik ke tab itu dan tekan **OFF** (atau **Matikan semua**
   di daftar tab aktif).

---

## Hasil uji

Chrome 158 · Fedora · headless via DevTools Protocol.

| Skenario | Hasil |
|---|---|
| Tab A dipindah ke belakang | `visible=true, hidden=false, focus=true`, **render 61fps** ✅ |
| `requestAnimationFrame` di tab background | 60fps terus jalan ✅ |
| `requestIdleCallback` | jalan terus ✅ |
| `setTimeout` / `setInterval` | tidak di-throttle ✅ |
| `performance.now()` & `document.timeline` | terus maju ✅ |
| Tab A di-**discard** paksa | State **tetap ON**, auto-restore ✅ |
| Debugger di-**detach** paksa | State tetap ON, fokus dipulihkan otomatis ✅ |
| Ditunggu 70 detik (watchdog) | Tetap ON ✅ |
| Tekan **OFF** | `blur` + `visibilitychange` fires, `hasFocus()` → `false` ✅ |
| Lapisan spoof, tab background | rAF 60fps, idle jalan, timeline maju ✅ |

---

## Platform yang cocok

Ekstensi ini bekerja di **semua website**. Berikut platform yang paling sering
dipakai untuk ujian/CBT dan paling jelas butuh tab tetap aktif.

<details>
<summary><b>🇮🇩 CBT & Ujian Sekolah Indonesia</b></summary>

Pijar Sekolah · E-Ujian · Ujian CBT · EduSync CBT · Skula CBT ·
KelasPrivat Exam · CBT Pro · Exam Literasigma · ExamBro · Examora

</details>

<details>
<summary><b>📝 LMS, Quiz & Formulir</b></summary>

Moodle Quiz · Google Forms · Quizizz · Wayground · ClassMarker · OpenOLAT ·
ILIAS · TAO Testing

</details>

<details>
<summary><b>🧪 Assessment & Exam Engine</b></summary>

Safe Exam Browser · Mercer Mettl · Mettl SecureProctor · Inspera · ExamSoft ·
Digiexam · Eklavvya · TestWe · Questionmark · TestGorilla · Testportal ·
Exam.net · TestInvite

</details>

<details>
<summary><b>🔒 Secure Browser & Proctoring Jarak Jauh</b></summary>

Respondus LockDown Browser · Respondus Monitor · Proctorio · Honorlock ·
ProctorU / Meazure · Proctortrack · Examity · SMOWL · Examus · ProctorExam ·
ExamRoom.AI · Talview · PSI Online Proctoring · Pearson OnVUE · ProctorFree ·
SmarterProctoring · Integrity Advocate

</details>

> Daftar ini berarti **"tab tetap aktif bekerja dengan baik di sini"** —
> bukan "dijamin lolos anti-cheat". Platform di daftar secure browser bisa
> mendeteksi ekstensi Chrome dan menolak ujian.

---

## Yang diperbaiki dari versi sebelumnya

| Masalah lama | Perbaikan |
|---|---|
| `onRemoved` ikut memicu saat tab di-**discard** → "ON tiba-tiba OFF" | State tidak dihapus langsung; `reconcile()` memetakan ulang + masa tenggan 90 detik |
| Tab discard punya `url` kosong → pencocokan gagal | Pencocokan dua tahap + fallback ke tab discard di posisi sama |
| `tabs.get()` bisa balik dengan **id berbeda** setelah discard | Id diperbarui saat terdeteksi |
| Balapan antar handler async → state tertimpa | `loadState()` menyatu; memori menang atas storage |
| Tab di-**freeze** Chrome | `Page.setWebLifecycleState: active` diulang tiap watchdog |
| Debugger ke-detach / renderer restart | `onDetach` → jadwalkan perbaikan otomatis |
| Service worker di-suspend | `chrome.alarms` membangunkan tiap 30 detik |
| Halaman mati tapi badge masih ON | **Verifikasi aktif**: ukur `visible`/`hidden`/`hasFocus` + fps + detak jam; kalau gagal → badge `!` + eskalasi |
| Popup beku saat tab discard | Timeout di semua `sendMessage` + `debugger.attach` |
| Banner debug muncul terus-menerus | "Cancel" → berhenti attach CDP 10 menit, otomatis pakai spoof |
| Spoof tidak bisa di-rollback saat OFF | `__tsaRestore()` dipanggil di **MAIN world** yang sama |
| Content script di-unregister padahal tab lain memakainya | Refcount: dilepas hanya kalau tidak ada tab lain satu origin |
| Jam virtual mati total di tab ter-throttle | Detak berlapis: Worker → `setTimeout` native → MessageChannel |
| `setInterval` virtual berhenti total | Takeover virtual benar-benar memanggil callback periodik (catch-up terbatas) |
| rAF dipanggil dua kali | Guard `done` per entri — yang selesai duluan menang |
| Halaman tak bisa di-probe (`chrome://`) | Badge tidak lagi `!` permanen → "aktif, tidak terverifikasi" |
| Popup lama error saat dibuka | Referensi elemen yang sudah dibersihkan |

**Aturan main: status "ON" hanya hilang karena aksi kamu** — tombol OFF,
"Matikan semua", atau tabnya benar-benar ditutup.

---

## Struktur file

```
tab-stay-active/
├── manifest.json
├── background.js      # service worker: CDP, spoof, watchdog, verifikasi
├── spoof.js           # override MAIN world + jam virtual + detak berlapis
├── popup.html         # UI tombol ON/OFF + daftar tab aktif
├── popup.css
├── popup.js
├── LICENSE            # lisensi MIT
├── logo.png           # logo 512px
├── icons/             # icon16/32/48/64/128/256/512.png
└── README.md
```

---

## Lisensi

MIT License — Copyright (c) 2026 **Rafasha Alfiandi (RafashaCode)**

- Website: https://rafashacode.id
- GitHub: https://github.com/rafashaalfiandi/

Bebas dipakai, diubah, dan dibagikan asalkan header copyright dan file
`LICENSE` ikut disertakan. Lihat [LICENSE](LICENSE) untuk detail lengkap.

---

<div align="center">

Made with ❤️ by **Rafasha Alfiandi** — [rafashacode.id](https://rafashacode.id)

</div>

// spoof.js — disuntik di MAIN world, runAt: document_start.
//
// Copyright (c) 2026 Rafasha Alfiandi (RafashaCode)
// Website : https://rafashacode.id
// GitHub  : https://github.com/rafashaalfiandi/
// Lisensi : MIT — lihat file LICENSE
//
// Halaman tidak boleh merasa dirinya "tidak terlihat / tidak fokus" walaupun
// tabnya ada di belakang.
//
// Yang di-override:
//   1. visibilityState -> "visible", hidden -> false, hasFocus() -> true
//   2. Event "blur" / "visibilitychange" / "freeze" / "resume" ditelan
//   3. rAF / timer / requestIdleCallback -> dijadwalkan jam virtual sendiri
//      (timer native di tab background di-throttle Chrome)
//   4. document.timeline.currentTime terus maju (jam dinding)
//
// Detak jam virtual: Worker (utama), rantai setTimeout native (cadangan 1),
// MessageChannel (cadangan 2, tidak kena throttling). Cadangan 2 hanya
// dinyalakan saat A+B macet, lalu dimatikan begitu pulih.
//
// Semua bisa dibalik lewat window.__tsaRestore().

(() => {
  try {
    if (window.__tsaInstalled) return;
    window.__tsaInstalled = true;

    const docProto = Document.prototype;
    const winProto = Window.prototype;
    const win = window;
    const doc = document;

    // native yang perlu disimpan buat rollback
    const nativeSetTimeout = typeof win.setTimeout === "function" ? win.setTimeout : null;
    const nativeClearTimeout = typeof win.clearTimeout === "function" ? win.clearTimeout : null;
    const nativeSetInterval = typeof win.setInterval === "function" ? win.setInterval : null;
    const nativeClearInterval = typeof win.clearInterval === "function" ? win.clearInterval : null;
    const nativeRAF =
      typeof win.requestAnimationFrame === "function" ? win.requestAnimationFrame : null;
    const nativeCAF =
      typeof win.cancelAnimationFrame === "function" ? win.cancelAnimationFrame : null;
    const nativeRIC =
      typeof win.requestIdleCallback === "function" ? win.requestIdleCallback : null;
    const nativeCIC =
      typeof win.cancelIdleCallback === "function" ? win.cancelIdleCallback : null;

    const NAMES = [
      "setTimeout",
      "clearTimeout",
      "setInterval",
      "clearInterval",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
    ];
    const protoDesc = {};
    const ownDesc = {};
    for (const n of NAMES) {
      protoDesc[n] = Object.getOwnPropertyDescriptor(winProto, n);
      ownDesc[n] = Object.getOwnPropertyDescriptor(win, n);
    }

    const origVis = Object.getOwnPropertyDescriptor(docProto, "visibilityState");
    const origHid = Object.getOwnPropertyDescriptor(docProto, "hidden");
    const origHasFocus = docProto.hasFocus;
    const origDispatch = EventTarget.prototype.dispatchEvent;

    const patched = {
      visibility: false,
      hasFocus: false,
      events: false,
      timeline: false,
      raf: false,
      timers: false,
      idle: false,
      clock: "starting",
    };

    const realVisibility = () => {
      try {
        return origVis && origVis.get ? origVis.get.call(doc) : "visible";
      } catch (e) {
        return "visible";
      }
    };

    // --- jam virtual -------------------------------------------------------
    const clock = {
      raf: new Map(),
      timers: new Map(),
      idles: new Map(),
      rafSeq: 1e6,
      timerSeq: 2e6,
      idleSeq: 3e6,
      worker: null,
      workerOk: false,
      lastTick: 0,
      lastBeatAt: 0,
      healthyBeats: 0,
      lastWdBeats: 0,
      lastWdHealthy: 0,
      healthyStreak: 0,
      lastHealthyTick: 0,
      rafCalls: 0,
      beats: 0,
      nativeChainId: null,
      mcActive: false,
      mcPort: null,
      stopped: false,
    };

    const nowMs = () => {
      try {
        return performance.now();
      } catch (e) {
        return Date.now();
      }
    };

    const fire = (fn, args) => {
      try {
        fn.apply(win, args || []);
      } catch (e) {}
    };

    const MAX_CATCHUP = 8;

    const tick = () => {
      if (clock.stopped) return;
      const t = nowMs();
      clock.lastTick = t;
      // beats = jumlah frame logis, bukan jumlah pemanggilan tick.
      if (t - clock.lastBeatAt >= 16) {
        clock.lastBeatAt = t;
        clock.beats++;
      }

      // requestAnimationFrame
      if (clock.raf.size) {
        for (const [id, entry] of Array.from(clock.raf.entries())) {
          if (entry.done) {
            clock.raf.delete(id);
            continue;
          }
          if (t < entry.due) continue;
          clock.raf.delete(id);
          entry.done = true;
          clock.rafCalls++;
          // Batalkan rAF native yang masih menggantung supaya callback
          // tidak terpanggil dua kali.
          if (entry.nativeId !== null) {
            try {
              if (nativeCAF) nativeCAF.call(win, entry.nativeId);
            } catch (e) {}
            entry.nativeId = null;
          }
          let ts = t;
          try {
            ts = doc.timeline.currentTime;
          } catch (e) {}
          fire(entry.cb, [ts]);
        }
      }

      // setTimeout / setInterval
      if (clock.timers.size) {
        for (const [id, timer] of Array.from(clock.timers.entries())) {
          if (timer.done) {
            clock.timers.delete(id);
            continue;
          }
          if (t < timer.due) continue;

          if (timer.interval > 0) {
            // Periodik: jalankan sesuai jadwal yang terlewat (catch-up),
            // dibatasi supaya tidak spiral.
            let fired = 0;
            while (t >= timer.due && fired < MAX_CATCHUP) {
              fire(timer.fn, timer.args);
              timer.due += timer.interval;
              fired++;
            }
            if (t >= timer.due) timer.due = t + timer.interval;
          } else {
            // Sekali jalan: kalau telat jauh, tetap panggil sekali.
            timer.done = true;
            clock.timers.delete(id);
            fire(timer.fn, timer.args);
          }
        }
      }

      // requestIdleCallback
      if (clock.idles.size) {
        for (const [id, entry] of Array.from(clock.idles.entries())) {
          if (t < entry.due) continue;
          clock.idles.delete(id);
          fire(entry.cb, [{ didTimeout: true, timeRemaining: () => 50 }]);
        }
      }
    };

    // Detak A: Worker (tidak di-throttle di tab background)
    const startWorker = () => {
      try {
        const src =
          "setInterval(function(){ postMessage(0); }, 16);";
        const blob = new Blob([src], { type: "text/javascript" });
        const w = new Worker(URL.createObjectURL(blob));
        w.onmessage = () => {
          clock.lastHealthyTick = nowMs();
          clock.healthyBeats++;
          tick();
        };
        clock.worker = w;
        clock.workerOk = true;
      } catch (e) {
        clock.workerOk = false;
      }
    };

    // Detak B: rantai setTimeout native (cadangan)
    const startNativeChain = () => {
      try {
        if (!nativeSetTimeout) return;
        const chain = () => {
          if (clock.stopped) return;
          clock.lastHealthyTick = nowMs();
          clock.healthyBeats++;
          tick();
          try {
            clock.nativeChainId = nativeSetTimeout.call(win, chain, 16);
          } catch (e) {}
        };
        clock.nativeChainId = nativeSetTimeout.call(win, chain, 16);
      } catch (e) {}
    };

    // Detak C: MessageChannel (cadangan terakhir, non-throttled).
    // Task MessageChannel bukan timer, jadi tidak kena intensive throttling.
    // Dinyalakan hanya saat A+B macet, dimatikan lagi begitu pulih.
    //
    // Kondisi "sehat" dihitung dari lastHealthyTick (Worker/native), bukan
    // lastTick — kalau pakai lastTick, MC menghitung tick sendiri sebagai
    // "sehat" dan mematikan dirinya di iterasi pertama.
    //
    // MC hanya berputar kalau ada pekerjaan yang menunggu. Kalau halaman
    // menganggur, MC berhenti.
    const hasPendingWork = () =>
      clock.raf.size > 0 || clock.timers.size > 0 || clock.idles.size > 0;

    // Dipanggil setiap kali halaman menjadwalkan pekerjaan baru. Kalau
    // sumber detak utama sedang lemah, nyalakan MC seketika.
    const kickMc = () => {
      try {
        if (clock.stopped || clock.mcActive) return;
        if (clock.healthyStreak >= 2) return; // sumber utama sehat
        if (!hasPendingWork()) return;
        startMc();
      } catch (e) {}
    };

    const startMc = () => {
      if (clock.mcActive) return;
      try {
        const ch = new MessageChannel();
        clock.mcPort = ch.port2;
        ch.port1.onmessage = () => {
          if (clock.stopped) return;
          tick();
          // Berhenti kalau sumber utama sudah sehat terus-menerus.
          if (clock.healthyStreak >= 2) {
            stopMc();
            return;
          }
          // Tidak ada yang menunggu -> jangan berputar (hemat CPU).
          if (!hasPendingWork()) {
            stopMc();
            return;
          }
          try {
            clock.mcPort.postMessage(0);
          } catch (e) {
            stopMc();
          }
        };
        clock.mcActive = true;
        ch.port1.start();
        ch.port2.postMessage(0);
      } catch (e) {
        stopMc();
      }
    };

    const stopMc = () => {
      if (!clock.mcActive) return;
      clock.mcActive = false;
      try {
        if (clock.mcPort) clock.mcPort.close();
      } catch (e) {}
      clock.mcPort = null;
    };

    // Penjaga: memastikan sumber detak utama (Worker / rantai native)
    // cukup cepat. Kalau melambat, nyalakan MessageChannel.
    //
    // Cara deteksinya bukan "sejak kapan detak terakhir", karena watchdog
    // dan rantai native dijadwalkan timer yang sama (yang bisa ter-throttle)
    // -> keduanya fire berbarengan. Yang dipakai: berapa frame logis yang
    // hilang dalam satu periode watchdog.
    const watchdog = () => {
      if (clock.stopped) return;
      try {
        const healthy = clock.healthyBeats;
        const advanced = healthy - clock.lastWdBeats;
        clock.lastWdBeats = healthy;

        // Perioda watchdog ~200ms -> ideal ~12 frame logis (16ms/frame).
        const healthyEnough = advanced >= 4;

        if (healthyEnough) {
          clock.healthyStreak++;
        } else {
          clock.healthyStreak = 0;
        }

        if (!healthyEnough && hasPendingWork()) {
          // Sumber utama melambat -> pakai MessageChannel.
          startMc();
        } else if (clock.mcActive && clock.healthyStreak >= 2) {
          // Sumber utama sehat lagi selama 2 periode -> matikan MC.
          stopMc();
        }
      } catch (e) {}
      try {
        if (nativeSetTimeout) nativeSetTimeout.call(win, watchdog, 200);
      } catch (e) {}
    };

    // status visibility
    try {
      Object.defineProperty(docProto, "visibilityState", {
        configurable: true,
        get() {
          return "visible";
        },
      });
      Object.defineProperty(docProto, "hidden", {
        configurable: true,
        get() {
          return false;
        },
      });
      patched.visibility = true;
    } catch (e) {}

    // hasFocus
    try {
      Object.defineProperty(docProto, "hasFocus", {
        configurable: true,
        writable: true,
        value: function hasFocus() {
          return true;
        },
      });
      patched.hasFocus = true;
    } catch (e) {}

    // telan event "kehilangan fokus"
    try {
      const SWALLOW = new Set(["blur", "visibilitychange", "freeze", "resume"]);
      let allowEvents = false;
      EventTarget.prototype.dispatchEvent = function (event) {
        try {
          if (!allowEvents && event && SWALLOW.has(event.type)) {
            return true;
          }
        } catch (e) {}
        return origDispatch.call(this, event);
      };
      win.__tsaAllowEvents = (v) => {
        allowEvents = v;
      };
      patched.events = true;
    } catch (e) {}

    // jam virtual -> rAF / timer / idle callback
    const defineWin = (name, value) => {
      try {
        Object.defineProperty(win, name, {
          configurable: true,
          writable: true,
          value,
        });
      } catch (e) {}
    };

    try {
      // rAF hibrid: daftar di jam virtual DAN panggil native rAF.
      // Yang lebih dulu selesai menang (guard `done`), jadi callback tidak
      // pernah terpanggil dua kali. Di tab background native tidak pernah
      // dipanggil Chrome, jadi jam virtual yang menanganinya.
      const rafImpl = function (cb) {
        const id = clock.rafSeq++;
        const entry = { cb, due: nowMs() + 16, done: false, nativeId: null };
        clock.raf.set(id, entry);
        if (nativeRAF) {
          try {
            entry.nativeId = nativeRAF.call(win, () => {
              if (entry.done) return;
              entry.done = true;
              clock.raf.delete(id);
              clock.rafCalls++;
              let ts = 0;
              try {
                ts = doc.timeline.currentTime;
              } catch (e) {}
              fire(entry.cb, [ts]);
            });
          } catch (e) {}
        }
        return id;
      };
      const cafImpl = function (id) {
        const entry = clock.raf.get(id);
        if (entry) {
          entry.done = true;
          clock.raf.delete(id);
          if (entry.nativeId !== null) {
            try {
              if (nativeCAF) nativeCAF.call(win, entry.nativeId);
            } catch (e) {}
            entry.nativeId = null;
          }
          return;
        }
        if (nativeCAF) {
          try {
            nativeCAF.call(win, id);
          } catch (e) {}
        }
      };
      defineWin("requestAnimationFrame", rafImpl);
      defineWin("cancelAnimationFrame", cafImpl);
      patched.raf = true;
    } catch (e) {}

    try {
      // Timer sepenuhnya virtual (native throttling = musuh utama).
      const stImpl = function (fn, delay) {
        const d = Math.max(0, Number(delay) || 0);
        const args = Array.prototype.slice.call(arguments, 2);
        const id = clock.timerSeq++;
        clock.timers.set(id, {
          fn,
          args,
          due: nowMs() + d,
          interval: 0,
          done: false,
        });
        kickMc();
        return id;
      };
      const siImpl = function (fn, delay) {
        const d = Math.max(1, Number(delay) || 1);
        const args = Array.prototype.slice.call(arguments, 2);
        const id = clock.timerSeq++;
        clock.timers.set(id, {
          fn,
          args,
          due: nowMs() + d,
          interval: d,
          done: false,
        });
        kickMc();
        return id;
      };
      const ctImpl = function (id) {
        const timer = clock.timers.get(id);
        if (timer) {
          timer.done = true;
          clock.timers.delete(id);
          return;
        }
        if (nativeClearTimeout) {
          try {
            nativeClearTimeout.call(win, id);
          } catch (e) {}
        }
      };
      const ciImpl = function (id) {
        const timer = clock.timers.get(id);
        if (timer) {
          timer.done = true;
          clock.timers.delete(id);
          return;
        }
        if (nativeClearInterval) {
          try {
            nativeClearInterval.call(win, id);
          } catch (e) {}
        }
      };
      defineWin("setTimeout", stImpl);
      defineWin("setInterval", siImpl);
      defineWin("clearTimeout", ctImpl);
      defineWin("clearInterval", ciImpl);
      patched.timers = true;
    } catch (e) {}

    try {
      const ricImpl = function (cb, opts) {
        const id = clock.idleSeq++;
        clock.idles.set(id, { cb, due: nowMs() + 50 });
        kickMc();
        return id;
      };
      const cicImpl = function (id) {
        clock.idles.delete(id);
        if (nativeCIC) {
          try {
            nativeCIC.call(win, id);
          } catch (e) {}
        }
      };
      defineWin("requestIdleCallback", ricImpl);
      defineWin("cancelIdleCallback", cicImpl);
      patched.idle = true;
    } catch (e) {}

    // document.timeline.currentTime terus maju (jam dinding)
    try {
      let owner = null;
      let d = null;
      let proto = doc.timeline ? Object.getPrototypeOf(doc.timeline) : null;
      while (proto && !d) {
        d = Object.getOwnPropertyDescriptor(proto, "currentTime");
        if (d) owner = proto;
        proto = Object.getPrototypeOf(proto);
      }
      if (d && d.get && owner) {
        let lastReal = 0;
        let lastWall = Date.now();
        try {
          lastReal = d.get.call(doc.timeline);
        } catch (e) {}
        Object.defineProperty(owner, "currentTime", {
          configurable: true,
          get() {
            let real = 0;
            try {
              real = d.get.call(this);
            } catch (e) {
              try {
                real = d.get.call(doc.timeline);
              } catch (e2) {}
            }
            const wall = Date.now();
            if (real > lastReal) {
              lastReal = real;
              lastWall = wall;
            } else {
              lastReal += Math.max(0, wall - lastWall);
              lastWall = wall;
            }
            return lastReal;
          },
        });
        patched.timeline = true;
      }
    } catch (e) {}

    // nyalakan jam & kabari halaman
    startWorker();
    startNativeChain();
    // Tanpa ini, lastHealthyTick = 0 dan watchdog akan langsung menyalakan
    // MessageChannel walau Worker & rantai native sebenarnya sehat.
    clock.lastHealthyTick = nowMs();
    try {
      if (nativeSetTimeout) nativeSetTimeout.call(win, watchdog, 200);
    } catch (e) {}
    patched.clock = clock.workerOk ? "worker+virtual" : "virtual";

    try {
      if (win.__tsaAllowEvents) win.__tsaAllowEvents(true);
      win.dispatchEvent(new Event("focus"));
      doc.dispatchEvent(new Event("visibilitychange"));
      if (win.__tsaAllowEvents) win.__tsaAllowEvents(false);
    } catch (e) {}

    win.__tsa = {
      installed: true,
      patched,
      workerOk: clock.workerOk,
      rafCalls: () => clock.rafCalls,
      beats: () => clock.beats,
      ticks: () => clock.lastTick,
    };

    // rollback (dipakai saat user menekan OFF)
    win.__tsaRestore = function () {
      try {
        clock.stopped = true;
        if (win.__tsaAllowEvents) win.__tsaAllowEvents(true);
        if (origVis) Object.defineProperty(docProto, "visibilityState", origVis);
        else delete docProto.visibilityState;
        if (origHid) Object.defineProperty(docProto, "hidden", origHid);
        else delete docProto.hidden;
        if (origHasFocus) {
          Object.defineProperty(docProto, "hasFocus", {
            configurable: true,
            writable: true,
            value: origHasFocus,
          });
        } else {
          delete docProto.hasFocus;
        }
        EventTarget.prototype.dispatchEvent = origDispatch;

        // Restore timer/rAF: own property + descriptor prototype.
        for (const n of NAMES) {
          if (ownDesc[n]) {
            Object.defineProperty(win, n, ownDesc[n]);
          } else {
            try {
              delete win[n];
            } catch (e) {}
          }
          if (protoDesc[n]) {
            Object.defineProperty(winProto, n, protoDesc[n]);
          } else {
            try {
              delete winProto[n];
            } catch (e) {}
          }
        }

        try {
          if (clock.worker) clock.worker.terminate();
        } catch (e) {}
        try {
          if (clock.nativeChainId !== null && nativeClearTimeout) {
            nativeClearTimeout.call(win, clock.nativeChainId);
          }
        } catch (e) {}
        stopMc();
        clock.raf.clear();
        clock.timers.clear();
        clock.idles.clear();
        win.__tsaInstalled = false;
        return "ok";
      } catch (e) {
        return "error: " + e.message;
      }
    };
  } catch (e) {
    // Jangan pernah bikin halaman error.
    try {
      console.warn("[Tab Stay Active] spoof gagal:", e && e.message);
    } catch (_) {}
  }
})();

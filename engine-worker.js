/* MasterEngine worker — pure JS engine, everything off the main thread. v2 layer included. */
importScripts("js-engine.js");
importScripts("engine-v2.js");
const E = self.MasterEngine;
const V2 = self.MasterEngineV2;

const post = (m, tr) => self.postMessage(m, tr || []);
const say = (msg, pct) => post({ t: "status", msg, pct: pct == null ? null : pct });

let stemMasters = null, lastSr = 0;

self.onmessage = async (e) => {
  const d = e.data;
  if (d.t === "remix") {
    if (!stemMasters) { post({ t: "error", msg: "Стемы ещё не готовы" }); return; }
    try {
      const mix = V2.remixStems(stemMasters, lastSr, d.levels || {});
      if (!mix) { post({ t: "error", msg: "Нет дорожек для микса" }); return; }
      const files = { "/session/stem_mix.wav": E.encodeWav(mix, lastSr).buffer };
      post({ t: "remix_result", files }, Object.values(files));
    } catch (err) {
      post({ t: "error", msg: String((err && err.stack) || err).split("\n").slice(-4).join(" | ") });
    }
    return;
  }
  if (d.t !== "load") return;
  try {
    stemMasters = null;
    const t0 = Date.now();
    const f32 = new Float32Array(d.buf);
    const n = d.n | 0;
    const x = E.planar32(n);
    x.L.set(f32.subarray(0, n));
    x.R.set(f32.subarray(n, 2 * n));
    f32.fill(0);
    lastSr = d.sr;
    say("Трек принят: " + n + " семплов, " + d.sr + " Hz");

    const files = {};
    files["/session/original.wav"] = E.encodeWav(x, d.sr).buffer;

    const main = await V2.processFullV2(
      x, d.sr,
      {
        profile: d.profile || "auto", intensity: d.intensity, widthScale: d.widthScale,
        params: d.params || null, stems: !!d.stems, iters: d.iters,
        onStem: async (name, st) => {
          files["/session/stem_" + name + ".wav"] = E.encodeWav(st.raw, d.sr).buffer;
          files["/session/stemm_" + name + ".wav"] = E.encodeWav(st.master, d.sr).buffer;
          if (n <= d.sr * 120) {
            if (!stemMasters) stemMasters = {};
            stemMasters[name] = st.master;
          }
        },
      },
      (msg, pct) => say(msg, pct == null ? null : pct)
    );

    const res = main.result;
    if (d.stems && main.sm) files["/session/stem_mix.wav"] = E.encodeWav(main.sm.mix, d.sr).buffer;
    files["/session/mastered.wav"] = E.encodeWav(main.y, d.sr).buffer;
    res.frames = Object.keys(files);
    res.remix = !!(stemMasters && Object.keys(stemMasters).length);

    main.y = null; main.sm = null; x.L = null; x.R = null;
    say("Готово за " + ((Date.now() - t0) / 1000).toFixed(1) + " с.", null);
    post({ t: "result", res, files }, Object.values(files));
  } catch (err) {
    post({ t: "error", msg: String((err && err.stack) || err).split("\n").slice(-4).join(" | ") });
  }
};

post({ t: "ready" });

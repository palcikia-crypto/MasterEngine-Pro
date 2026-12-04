/* MasterEngine worker — pure JS engine, everything off the main thread. v2 layer + wavelet included. */
importScripts("js-engine.js");
importScripts("engine-v2.js");
const E = self.MasterEngine;
const V2 = self.MasterEngineV2;

const post = (m, tr) => self.postMessage(m, tr || []);
const say = (msg, pct) => post({ t: "status", msg, pct: pct == null ? null : pct });
const IS_MOBILE = /Android|iPhone|iPad|iPod|Mobile/i.test((self.navigator && self.navigator.userAgent) || "");

let stemMasters = null, lastSr = 0;

self.onmessage = async (e) => {
  const d = e.data;
  if (d.t === "remix") {
    if (!stemMasters) { post({ t: "error", msg: "Стемы ещё не готовы" }); return; }
    try {
      const mix = V2.remixStems(stemMasters, lastSr, d.levels || {});
      if (!mix) { post({ t: "error", msg: "Нет дорожек для микса" }); return; }
      const wav = E.encodeWav(mix, lastSr);
      post({ t: "file", path: "/session/stem_mix.wav", buf: wav.buffer }, [wav.buffer]);
      post({ t: "remix_done" });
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
    say("Трек принят: " + n + " сэмплов, " + d.sr + " Hz");

    const put = (path, u8) => post({ t: "file", path, buf: u8.buffer }, [u8.buffer]);
    put("/session/original.wav", E.encodeWav(x, d.sr));

    const main = await V2.processAsyncV2(
      x, d.sr,
      {
        profile: d.profile || "auto", intensity: d.intensity, widthScale: d.widthScale,
        params: d.params || null, iters: d.iters,
      },
      (msg, pct) => say(msg, pct == null ? null : pct)
    );

    if (d.wavelet) {
      say("Wavelet-полировка мастера…", 92);
      try {
        await V2.waveletPolish(main.y, d.sr, {}, (msg, pct) => say(msg, pct == null ? null : 92));
      } catch (wlErr) {
        say("Wavelet-полировка пропущена: " + String((wlErr && wlErr.message) || wlErr), null);
      }
    }

    put("/session/mastered.wav", E.encodeWav(main.y, d.sr));
    main.y = null;

    const res = main.result;
    res.frames = [];
    if (d.stems) {
      const sm = await V2.masterStemsAsyncV2(
        x, d.sr,
        (msg, pct) => say(msg, pct == null ? null : pct),
        async (name, st) => {
          put("/session/stem_" + name + ".wav", E.encodeWav(st.raw, d.sr));
          put("/session/stemm_" + name + ".wav", E.encodeWav(st.master, d.sr));
          if (n <= d.sr * (IS_MOBILE ? 60 : 120)) {
            if (!stemMasters) stemMasters = {};
            stemMasters[name] = st.master;
          }
          res.stems = res.stems || {};
          res.stems[name] = { before: st.before, after: st.after, params: st.params, diag: st.diag };
          st.raw = null; st.master = null;
        },
        { profile: d.profile || "auto", intensity: d.intensity, widthScale: d.widthScale, iters: d.iters }
      );
      put("/session/stem_mix.wav", E.encodeWav(sm.mix, d.sr));
      sm.mix = null;
      res.stem_mix_lufs = sm.mixLufs;
    }
    res.remix = !!(stemMasters && Object.keys(stemMasters).length);
    x.L = null; x.R = null;
    say("Готово за " + ((Date.now() - t0) / 1000).toFixed(1) + " с.", null);
    post({ t: "result", res });
  } catch (err) {
    post({ t: "error", msg: String((err && err.stack) || err).split("\n").slice(-4).join(" | ") });
  }
};

post({ t: "ready" });

(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.MasterEngineV2 = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const E = (typeof self !== "undefined" && self.MasterEngine) || null;
  if (!E) throw new Error("MasterEngineV2: js-engine.js must be loaded first");
  const EPS = 1e-12;
  const clip = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
  const db2lin = d => Math.pow(10, d / 20);
  const PROFILES = {
    auto: { name: "auto", label: "Авто (универсально)", deglass: 0.5, glassHz: [2300, 3600], glassCutDb: 2.0, warm: 0.15, warmEven: 0.20, airDb: 1.5, airHz: 11000, punch: 0.30, width: 1.10, widthLowKeep: 0.85, gains: {}, comp: null, exciterMax: 0.18, satMax: 0.45, deEssMin: null, lufs: null },
    suno: { name: "suno", label: "Suno — живой вокал", deglass: 1.0, glassHz: [2200, 3600], glassCutDb: 3.2, warm: 0.45, warmEven: 0.30, airDb: 2.0, airHz: 10500, punch: 0.40, width: 1.18, widthLowKeep: 0.70, gains: { "2000-5000": -1.0, "150-400": 0.5 }, comp: null, exciterMax: 0.07, satMax: 0.50, deEssMin: 0.22, lufs: -13.5 },
    warm: { name: "warm", label: "Тёплый / винтаж", deglass: 0.7, glassHz: [2000, 3400], glassCutDb: 2.5, warm: 0.60, warmEven: 0.35, airDb: 0.5, airHz: 10500, punch: 0.25, width: 1.05, widthLowKeep: 0.75, gains: { "150-400": 1.0, "2000-5000": -0.5 }, comp: [{ thr_db: -19, ratio: 2.4 }, { thr_db: -19, ratio: 2.4 }, { thr_db: -20, ratio: 2.4 }], exciterMax: 0.05, satMax: 0.60, deEssMin: null, lufs: -14 },
    bright: { name: "bright", label: "Яркий / воздушный", deglass: 0.7, glassHz: [2400, 3800], glassCutDb: 2.2, warm: 0.15, warmEven: 0.15, airDb: 3.0, airHz: 9500, punch: 0.45, width: 1.22, widthLowKeep: 0.85, gains: { "5000-12000": 1.0 }, comp: null, exciterMax: 0.22, satMax: 0.40, deEssMin: null, lufs: -13.5 },
    club: { name: "club", label: "Клуб / плотный", deglass: 0.5, glassHz: [2300, 3600], glassCutDb: 1.8, warm: 0.30, warmEven: 0.25, airDb: 1.5, airHz: 10500, punch: 0.50, width: 1.10, widthLowKeep: 0.80, gains: { "20-60": 1.0, "60-150": 0.5 }, comp: [{ thr_db: -18, ratio: 2.6 }, { thr_db: -19, ratio: 2.2 }, { thr_db: -20, ratio: 2.4 }], exciterMax: 0.15, satMax: 0.55, deEssMin: null, lufs: -10.5 },
  };
  function planar64From(x) { const y = E.planar64(x.n); y.L.set(x.L); y.R.set(x.R); return y; }
  function planar64To32(x) { return { L: new Float32Array(x.L), R: new Float32Array(x.R), n: x.n }; }
  function cascade2(b, a) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    const b0 = b[0], b1 = b[1], b2 = b[2], a1 = a[1], a2 = a[2];
    return v => {
      const y = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = y;
      return y;
    };
  }
  function bandPass(sig, sr, lo, hi) {
    const [bl, al] = E.butter2(sr, clip(lo, 10, sr * 0.49), "hp");
    const [bh, ah] = E.butter2(sr, clip(hi, 10, sr * 0.49), "lp");
    const h1 = cascade2(bl, al), h2 = cascade2(bl, al);
    const l1 = cascade2(bh, ah), l2 = cascade2(bh, ah);
    const out = new Float64Array(sig.length);
    for (let i = 0; i < sig.length; i++) out[i] = l2(l1(h2(h1(sig[i]))));
    return out;
  }
  function mkEnv(sig, sr, attackMs, releaseMs) {
    const ca = attackMs <= 0 ? 1 : 1 - Math.exp(-1000 / (attackMs * sr));
    const cr = releaseMs <= 0 ? 1 : 1 - Math.exp(-1000 / (releaseMs * sr));
    const env = new Float64Array(sig.length);
    let g = Math.abs(sig[0] || 0);
    for (let i = 0; i < sig.length; i++) {
      const v = Math.abs(sig[i]);
      g += (v < g ? ca : cr) * (v - g);
      env[i] = g;
    }
    return env;
  }
  function biquadCut(x, sr, fc, cutDb, q) {
    const [b, a] = E.biquadPeaking(sr, fc, cutDb, q);
    const tL = cascade2(b, a), tR = cascade2(b, a);
    for (let i = 0; i < x.n; i++) { x.L[i] = tL(x.L[i]); x.R[i] = tR(x.R[i]); }
    return x;
  }
  function warmSat(x, sr, prof, k) {
    const w = clip(prof.warm * k, 0, 0.9);
    if (w < 0.02) return x;
    const even = clip(prof.warmEven * k, 0, 0.6);
    const drive = 1 + w * 2.0;
    const dcA = Math.exp(-2 * Math.PI * 10 / sr);
    let sL = 0, sR = 0, pL = 0, pR = 0;
    for (let i = 0; i < x.n; i++) {
      let l = x.L[i] * drive, r = x.R[i] * drive;
      l = Math.tanh(l) / Math.max(drive, EPS) * 1.05;
      r = Math.tanh(r) / Math.max(drive, EPS) * 1.05;
      l += even * 0.35 * Math.tanh(x.L[i] * drive * 2) * Math.abs(Math.tanh(x.L[i] * drive * 2));
      r += even * 0.35 * Math.tanh(x.R[i] * drive * 2) * Math.abs(Math.tanh(x.R[i] * drive * 2));
      const ol = l - pL + dcA * sL; pL = l; sL = ol;
      const or_ = r - pR + dcA * sR; pR = r; sR = or_;
      x.L[i] = ol; x.R[i] = or_;
    }
    return x;
  }
  function airShelf(x, sr, prof, k) {
    const g = prof.airDb * k;
    if (Math.abs(g) < 0.15) return x;
    const [b, a] = E.biquadShelf(sr, prof.airHz, g, 0.8, true);
    const tL = cascade2(b, a), tR = cascade2(b, a);
    for (let i = 0; i < x.n; i++) { x.L[i] = tL(x.L[i]); x.R[i] = tR(x.R[i]); }
    return x;
  }
  function punch(x, sr, prof, k, mul) {
    const amt = clip(prof.punch * k * (mul == null ? 1 : mul), 0, 1.2);
    if (amt < 0.03) return x;
    const f = mkEnv(x.L, sr, 0.8, 0.8), s = mkEnv(x.L, sr, 8, 220);
    const f2 = mkEnv(x.R, sr, 0.8, 0.8), s2 = mkEnv(x.R, sr, 8, 220);
    const MAXU = 0.10;
    for (let i = 0; i < x.n; i++) {
      const rel = f[i] / (s[i] + EPS) + f2[i] / (s2[i] + EPS);
      const tr = clip((rel - 1.35) / 1.2, 0, 1);
      const g = 1 + amt * MAXU * tr;
      x.L[i] *= g; x.R[i] *= g;
    }
    return x;
  }
  function widthSimple(x, sr, prof, k) {
    const wEff = 1 + (prof.width - 1) * clip(k, 0, 1.4);
    const lowKeep = 1 + (prof.widthLowKeep - 1) * clip(k, 0, 1.4);
    const fLow = 180, fHi = 4500;
    const sL = new Float64Array(x.n), mm = new Float64Array(x.n);
    for (let i = 0; i < x.n; i++) { mm[i] = (x.L[i] + x.R[i]) / 2; sL[i] = x.L[i] - mm[i]; }
    const loB = bandPass(sL, sr, 18, fLow);
    const midB = bandPass(sL, sr, fLow, fHi);
    const hiB = bandPass(sL, sr, fHi, sr * 0.48);
    for (let i = 0; i < x.n; i++) {
      const s = loB[i] * lowKeep + midB[i] * wEff + hiB[i] * wEff * 1.5;
      x.L[i] = mm[i] + s; x.R[i] = mm[i] - s;
    }
    return x;
  }
  function deGlassFull(xIn, sr, profile, intensity) {
    const prof = typeof profile === "string" ? (PROFILES[profile] || PROFILES.auto) : profile;
    const k = clip(intensity == null ? 1 : intensity, 0, 1.5);
    const x = planar64From(xIn);
    const lo = prof.glassHz[0], hi = prof.glassHz[1];
    const gL = bandPass(x.L, sr, lo, hi), gR = bandPass(x.R, sr, lo, hi);
    const all = new Float64Array(x.n);
    for (let i = 0; i < x.n; i++) all[i] = (x.L[i] + x.R[i]) * 0.5;
    const envG = mkEnv(gL, sr, 8, 120), envA = mkEnv(all, sr, 8, 200);
    const maxCutDb = -prof.glassCutDb * k;
    const fc = Math.sqrt(lo * hi);
    const staticCutDb = maxCutDb * 0.25;
    for (let i = 0; i < x.n; i++) {
      const share = envG[i] / (envA[i] * 1.6 + EPS);
      const over = clip((share - 0.85) / 1.15, 0, 1);
      const duckDb = maxCutDb * over;
      const gain = duckDb > -0.05 ? 1 : db2lin(duckDb);
      x.L[i] += gL[i] * (gain - 1);
      x.R[i] += gR[i] * (gain - 1);
    }
    if (Math.abs(staticCutDb) > 0.1) biquadCut(x, sr, fc, staticCutDb, 1.0);
    return { x32: planar64To32(x), glassCut: staticCutDb };
  }
  function mkBq() { return { x1: 0, x2: 0, y1: 0, y2: 0 }; }
  function bq(st, b, a, v) {
    const yv = b[0] * v + b[1] * st.x1 + b[2] * st.x2 - a[1] * st.y1 - a[2] * st.y2;
    st.x2 = st.x1; st.x1 = v; st.y2 = st.y1; st.y1 = yv;
    return yv;
  }
  function mkEnvSt() { return { g: 0, init: false }; }
  function envCoef(ms, sr) { return ms <= 0 ? 1 : 1 - Math.exp(-1000 / (ms * sr)); }
  function envStep(st, v, ca, cr) {
    const av = Math.abs(v);
    if (!st.init) { st.init = true; st.g = av; return av; }
    st.g += (av < st.g ? ca : cr) * (av - st.g);
    return st.g;
  }
  const ENH_CHUNK = 65536;
  async function enhanceStream(y, sr, prof, k, opts) {
    const stemMul = opts && opts.stemMul != null ? opts.stemMul : 1;
    const punchMul = opts && opts.punchMul != null ? opts.punchMul : 1;
    const wScale = opts && opts.widthScale != null ? clip(+opts.widthScale, 0.7, 1.5) : 1;
    const useGlue = !(opts && opts.noGlue);
    const n = y.n;
    const lo = prof.glassHz[0], hi = prof.glassHz[1];
    const [bHp, aHp] = E.butter2(sr, clip(lo, 10, sr * 0.49), "hp");
    const [bLp, aLp] = E.butter2(sr, clip(hi, 10, sr * 0.49), "lp");
    const maxCutDb = -prof.glassCutDb * k;
    const staticCutDb = maxCutDb * 0.25;
    const useStatic = Math.abs(staticCutDb) > 0.1;
    const [bSc, aSc] = useStatic ? E.biquadPeaking(sr, Math.sqrt(lo * hi), staticCutDb, 1.0) : [null, null];
    const fL = { hp1: mkBq(), hp2: mkBq(), lp1: mkBq(), lp2: mkBq(), sc: useStatic ? mkBq() : null };
    const fR = { hp1: mkBq(), hp2: mkBq(), lp1: mkBq(), lp2: mkBq(), sc: useStatic ? mkBq() : null };
    const eGL = mkEnvSt(), eA = mkEnvSt();
    const caG = envCoef(8, sr), crG = envCoef(120, sr), caA = envCoef(8, sr), crA = envCoef(200, sr);
    const w = clip(prof.warm * k * stemMul, 0, 0.9);
    const useWarm = w >= 0.02;
    const even = clip(prof.warmEven * k * stemMul, 0, 0.6);
    const drive = 1 + w * 2.0;
    const driveMax = Math.max(drive, EPS);
    const dcA = Math.exp(-2 * Math.PI * 10 / sr);
    let wsL = 0, wsR = 0, wpL = 0, wpR = 0;
    const airG = prof.airDb * k * stemMul;
    const useAir = Math.abs(airG) >= 0.15;
    const [bAir, aAir] = useAir ? E.biquadShelf(sr, prof.airHz, airG, 0.8, true) : [null, null];
    const fAL = mkBq(), fAR = mkBq();
    const amt = clip(prof.punch * k * punchMul, 0, 1.2);
    const usePunch = amt >= 0.03;
    const MAXU = 0.10;
    const pFL = mkEnvSt(), pSL = mkEnvSt(), pFR = mkEnvSt(), pSR = mkEnvSt();
    const cFA = envCoef(0.8, sr), cFR = envCoef(0.8, sr), cSA = envCoef(8, sr), cSR = envCoef(220, sr);
    const wEff = 1 + (prof.width * wScale - 1) * clip(k, 0, 1.4);
    const lowKeep = 1 + (prof.widthLowKeep - 1) * clip(k, 0, 1.4);
    const GLUE_THR = -10, gLinG = 1 - 1 / 1.3;
    const caGl = envCoef(30, sr), crGl = envCoef(400, sr);
    let glueG = 0, glueInit = false;
    const fLow = 180, fHi = 4500;
    const [bLoHp, aLoHp] = E.butter2(sr, clip(18, 10, sr * 0.49), "hp");
    const [bLoLp, aLoLp] = E.butter2(sr, clip(fLow, 10, sr * 0.49), "lp");
    const [bMdHp, aMdHp] = E.butter2(sr, clip(fLow, 10, sr * 0.49), "hp");
    const [bMdLp, aMdLp] = E.butter2(sr, clip(fHi, 10, sr * 0.49), "lp");
    const [bHiHp, aHiHp] = E.butter2(sr, clip(fHi, 10, sr * 0.49), "hp");
    const [bHiLp, aHiLp] = E.butter2(sr, clip(sr * 0.48, 10, sr * 0.49), "lp");
    const wLo = [mkBq(), mkBq(), mkBq(), mkBq()];
    const wMd = [mkBq(), mkBq(), mkBq(), mkBq()];
    const wHi = [mkBq(), mkBq(), mkBq(), mkBq()];
    for (let c0 = 0; c0 < n; c0 += ENH_CHUNK) {
      const c1 = Math.min(n, c0 + ENH_CHUNK);
      for (let i = c0; i < c1; i++) {
        let l = y.L[i], r = y.R[i];
        if (useGlue) {
          const al = l > 0 ? l : -l, ar = r > 0 ? r : -r;
          const pkm = ar > al ? ar : al;
          const o = 8.685889638 * Math.log(pkm + EPS) - GLUE_THR;
          const t = o <= 0 ? 0 : (o <= 6 ? gLinG * o * o / 12 : gLinG * (o - 3));
          const tc = t > 2 ? 2 : t;
          if (!glueInit) { glueG = tc; glueInit = true; }
          else glueG += (tc < glueG ? caGl : crGl) * (tc - glueG);
          const gg = Math.exp(-0.11512925464970229 * glueG);
          l *= gg; r *= gg;
        }
        const mid0 = (l + r) * 0.5;
        const gL = bq(fL.lp2, bLp, aLp, bq(fL.lp1, bLp, aLp, bq(fL.hp2, bHp, aHp, bq(fL.hp1, bHp, aHp, l))));
        const gR = bq(fR.lp2, bLp, aLp, bq(fR.lp1, bLp, aLp, bq(fR.hp2, bHp, aHp, bq(fR.hp1, bHp, aHp, r))));
        const eG = envStep(eGL, gL, caG, crG);
        const eAm = envStep(eA, mid0, caA, crA);
        const share = eG / (eAm * 1.6 + EPS);
        const over = clip((share - 0.85) / 1.15, 0, 1);
        const duckDb = maxCutDb * over;
        const gain = duckDb > -0.05 ? 1 : db2lin(duckDb);
        l += gL * (gain - 1);
        r += gR * (gain - 1);
        if (useStatic) { l = bq(fL.sc, bSc, aSc, l); r = bq(fR.sc, bSc, aSc, r); }
        if (useWarm) {
          let tl = l * drive, trv = r * drive;
          tl = Math.tanh(tl) / driveMax * 1.05;
          trv = Math.tanh(trv) / driveMax * 1.05;
          tl += even * 0.35 * Math.tanh(l * drive * 2) * Math.abs(Math.tanh(l * drive * 2));
          trv += even * 0.35 * Math.tanh(r * drive * 2) * Math.abs(Math.tanh(r * drive * 2));
          const ol = tl - wpL + dcA * wsL; wpL = tl; wsL = ol;
          const orv = trv - wpR + dcA * wsR; wpR = trv; wsR = orv;
          l = ol; r = orv;
        }
        if (useAir) { l = bq(fAL, bAir, aAir, l); r = bq(fAR, bAir, aAir, r); }
        if (usePunch) {
          const fqL = envStep(pFL, l, cFA, cFR), slL = envStep(pSL, l, cSA, cSR);
          const fqR = envStep(pFR, r, cFA, cFR), slR = envStep(pSR, r, cSA, cSR);
          const rel = fqL / (slL + EPS) + fqR / (slR + EPS);
          const trr = clip((rel - 1.35) / 1.2, 0, 1);
          const gg = 1 + amt * MAXU * trr;
          l *= gg; r *= gg;
        }
        const mid = (l + r) * 0.5;
        const side = l - mid;
        const loB = bq(wLo[3], bLoLp, aLoLp, bq(wLo[2], bLoLp, aLoLp, bq(wLo[1], bLoHp, aLoHp, bq(wLo[0], bLoHp, aLoHp, side))));
        const mdB = bq(wMd[3], bMdLp, aMdLp, bq(wMd[2], bMdLp, aMdLp, bq(wMd[1], bMdHp, aMdHp, bq(wMd[0], bMdHp, aMdHp, side))));
        const hiB = bq(wHi[3], bHiLp, aHiLp, bq(wHi[2], bHiLp, aHiLp, bq(wHi[1], bHiHp, aHiHp, bq(wHi[0], bHiHp, aHiHp, side))));
        const s = loB * lowKeep + mdB * wEff + hiB * wEff * 1.5;
        y.L[i] = mid + s;
        y.R[i] = mid - s;
      }
      await new Promise(r2 => setTimeout(r2, 0));
    }
    return y;
  }
  function glassExcess(feats) {
    const b = feats.balance_db;
    return (b["2000-5000"] != null && b["400-2000"] != null) ? b["2000-5000"] - b["400-2000"] : null;
  }
  function applyProfileToParams(p, prof) {
    if (prof.gains) {
      for (const kk of Object.keys(prof.gains)) {
        if (p.band_gains_db[kk] != null) p.band_gains_db[kk] = clip(p.band_gains_db[kk] + prof.gains[kk], -6, 6);
      }
    }
    if (prof.comp) {
      p.comp = p.comp.map((c, i) => {
        const o = prof.comp[i] || {};
        return {
          thr_db: o.thr_db != null ? o.thr_db : c.thr_db,
          ratio: o.ratio != null ? o.ratio : c.ratio,
          attack_ms: o.attack_ms != null ? o.attack_ms : c.attack_ms,
          release_ms: o.release_ms != null ? o.release_ms : c.release_ms,
        };
      });
    }
    if (prof.exciterMax != null && p.exciter) p.exciter.mix = Math.min(p.exciter.mix, prof.exciterMax);
    if (prof.satMax != null) p.saturation = Math.min(p.saturation, prof.satMax);
    if (prof.deEssMin != null && p.de_ess) p.de_ess.amount = Math.max(p.de_ess.amount, prof.deEssMin);
    if (prof.lufs != null) p.target_lufs = prof.lufs;
    return p;
  }
  function classifyStem(name, feats) {
    if (name === "drums") return { role: "drums", sub: "drums" };
    if (name === "bass") return { role: "bass", sub: "bass" };
    if (name === "vocals") return { role: "vocals", sub: "vocals" };
    const b = feats.balance_db || {};
    const g = kk => (b[kk] != null ? b[kk] : -99);
    const hiMid = g("2000-5000"), air = g("5000-12000"), low = g("60-150"), lowMid = g("150-400");
    if (hiMid > lowMid + 1.5 && hiMid > air + 3) return { role: "other", sub: "guitar", note: "гитароподобная (акцент 2–5 кГц)" };
    if (low > hiMid + 3.5 && lowMid > hiMid) return { role: "other", sub: "toms", note: "низкочастотные удары (томы/перкуссия)" };
    if (air > hiMid - 1 && feats.stereo_width_db > -20) return { role: "other", sub: "keys", note: "клавиши/пэды (широко, много верха)" };
    return { role: "other", sub: "keys", note: "гармоническая дорожка" };
  }
  const STEM_SHARE_TARGET = { drums: -14, bass: -10, vocals: -8, other: -12 };
  const STEM_GAIN_CAP = { drums: 4.0, bass: 6.0, vocals: 6.0, other: 6.0 };
  const SUB2ROLE = { drums: "drums", toms: "drums", bass: "bass", vocals: "vocals", guitar: "other", keys: "other" };
  function autoStemGain(fIn, mixLufs, name) {
    const cls = classifyStem(name, fIn);
    const role = SUB2ROLE[cls.sub] || cls.role;
    const rel = fIn.lufs - mixLufs;
    const target = STEM_SHARE_TARGET[role] + 2.5;
    const delta = target - rel;
    const gainDb = clip(delta, -8, STEM_GAIN_CAP[role]);
    const quiet = (rel + gainDb) < (STEM_SHARE_TARGET[role] - 1.0);
    const fixes = [];
    if (gainDb > 0.8) fixes.push("подтянул громкость: +" + gainDb.toFixed(1) + " dB (дорожка была тише нормы)");
    if (gainDb < -0.8) fixes.push("приглушил: " + gainDb.toFixed(1) + " dB (торчала из микса)");
    if (quiet) fixes.push("дорожка остаётся тише нормы и после подтяжки — очень тихая в исходнике");
    return { cls, role, rel, target, gainDb, quiet, fixes, extraGain: db2lin(gainDb) };
  }
  function pickProfileAuto(f) {
    const b = f.balance_db || {};
    const g = kk => (b[kk] != null ? b[kk] : -99);
    const vocalMid = g("2000-5000") - g("400-2000");
    const air = g("5000-12000");
    const low = g("60-150");
    const mid = g("400-2000");
    if (low > mid + 2.5 && f.stereo_width_db > -18) return "club";
    if (vocalMid > 1.2 && f.stereo_width_db > -16) return "suno";
    if (air < mid - 4.5) return "bright";
    if (f.centroid_hz != null && f.centroid_hz < 1900 && vocalMid > 0.3) return "warm";
    return "auto";
  }
  async function processAsyncV2(xIn, sr, opts, onStatus) {
    opts = opts || {}; onStatus = onStatus || (() => {});
    let prof = PROFILES[opts.profile || "auto"] || PROFILES.auto;
    const k = clip(opts.intensity == null ? 1 : opts.intensity, 0, 1.5);
    const x = xIn;
    onStatus("Анализ трека (v2)…");
    const featsIn = E.analyze(x, sr);
    const glassBefore = glassExcess(featsIn);
    const widthBefore = featsIn.stereo_width_db;
    const hasUser = !!opts.params;
    let autoProfile = null;
    if (!hasUser && prof.name === "auto") {
      const picked = pickProfileAuto(featsIn);
      if (picked !== "auto") { prof = PROFILES[picked]; autoProfile = picked; }
    }
    let p = hasUser ? E.sanitize(JSON.parse(JSON.stringify(opts.params))) : E.predict(featsIn, sr);
    if (hasUser) {
      p._user = true;
      if (prof.lufs != null) p.target_lufs = prof.lufs;
    } else {
      applyProfileToParams(p, prof);
    }
    const profKee = prof;
    const preDb = clip(-18 - featsIn.lufs, -20, 20);
    const g0 = db2lin(preDb);
    for (let i = 0; i < x.n; i++) { x.L[i] *= g0; x.R[i] *= g0; }
    const iters = opts.iters == null ? 6 : opts.iters;
    let best = null;
    for (let it = 0; it < iters; it++) {
      onStatus("Рендер и измерение: проход " + (it + 1) + "/" + iters);
      const y = E.safeRender(x, sr, p);
      const ft = E.analyze(y, sr);
      const L = E.loss(ft, p);
      if (!best || L < best.L) best = { L, y, ft, p: JSON.parse(JSON.stringify(p)) };
      if (it < iters - 1) {
        p = E.refineStep(JSON.parse(JSON.stringify(p)), ft);
        if (!hasUser) applyProfileToParams(p, profKee);
      }
      await new Promise(r => setTimeout(r, 0));
    }
    const y2 = best.y;
    best.y = null;
    let wScale = opts.widthScale == null ? 1 : clip(+opts.widthScale, 0.7, 1.5);
    let autoWidth = null;
    if (!opts.noAutoWidth) {
      if (widthBefore < -14 && wScale < 1.25) { wScale = 1.25; autoWidth = "стерео-база узкая (" + widthBefore.toFixed(1) + " dB) — расширил на " + Math.round((wScale - 1) * 100) + "%"; }
      else if (widthBefore > -6 && wScale > 0.85) { wScale = 0.85; autoWidth = "стерео слишком широкая (" + widthBefore.toFixed(1) + " dB) — сузил, центр собран"; }
    }
    onStatus("Профиль звука: " + prof.label + " (сила " + Math.round(k * 100) + "%)…");
    await enhanceStream(y2, sr, prof, k, { stemMul: 1, punchMul: 1, widthScale: wScale, noGlue: opts.noGlue });
    const ft2 = E.analyze(y2, sr);
    const tgtLufs = best.p.target_lufs != null ? best.p.target_lufs : (prof.lufs != null ? prof.lufs : -14);
    let dr = clip(tgtLufs - ft2.lufs, -6, 6);
    if (Math.abs(dr) > 0.35) {
      const g = db2lin(dr);
      for (let i = 0; i < y2.n; i++) { y2.L[i] *= g; y2.R[i] *= g; }
    }
    E.limitTo(y2, sr, best.p.ceiling_dbtp != null ? best.p.ceiling_dbtp : -1);
    const ftF = E.analyze(y2, sr);
    const used = Object.assign({}, best.p);
    delete used._user;
    const glassAfter = glassExcess(ftF);
    const notes = [];
    if (glassBefore != null && glassAfter != null) {
      if (glassAfter < glassBefore - 0.3) notes.push("«стекло» 2–5 кГц снижено на " + (glassBefore - glassAfter).toFixed(1) + " dB относительно середины");
      else notes.push("«стекло» удержано (без роста относительно середины)");
    }
    if (autoProfile) notes.push("профиль подобран автоматически по анализу: " + prof.label);
    if (autoWidth) notes.push(autoWidth + " (было " + widthBefore.toFixed(1) + " → стало " + ftF.stereo_width_db.toFixed(1) + " dB)");
    else if (prof.width > 1) notes.push("стерео-база: " + widthBefore.toFixed(1) + " → " + ftF.stereo_width_db.toFixed(1) + " dB");
    if (prof.warm > 0.3) notes.push("тёплая сатурация (2-я гармоника) включена");
    const result = {
      profile: prof.name, profile_label: prof.label, intensity: k,
      params: used,
      loss: best.L,
      before: E.publicFeats(featsIn),
      after: E.publicFeats(ftF),
      pre_gain_db: preDb,
      v2: {
        glass_before: glassBefore, glass_after: glassAfter,
        width_before: widthBefore, width_after: ftF.stereo_width_db,
        notes,
      },
    };
    return { result, y: y2 };
  }
  async function masterStemsAsyncV2(xIn, sr, onStatus, onStem, opts) {
    opts = opts || {}; onStatus = onStatus || (() => {});
    const prof = PROFILES[opts.profile || "auto"] || PROFILES.auto;
    const k = clip(opts.intensity == null ? 1 : opts.intensity, 0, 1.5) * 0.85;
    const stemIters = opts.stemIters == null ? 2 : opts.stemIters;
    onStatus("Разделение на дорожки…");
    const stems = await E.separateAsync(xIn, sr, onStatus);
    const mixLufs = E.lufsGated(xIn, sr);
    const out = {};
    const mix = E.planar32(xIn.n);
    const PUNCH_MUL = { drums: 1.25, bass: 0.7, vocals: 0.9, other: 1.0 };
    for (const name of ["drums", "bass", "vocals", "other"]) {
      onStatus("Мастеринг дорожки: " + name);
      const s = stems[name]; stems[name] = null;
      if (!s || !s.n) continue;
      const fIn = E.analyze(s, sr);
      const ag = autoStemGain(fIn, mixLufs, name);
      const preL = db2lin(clip(-20 - fIn.lufs + ag.gainDb, -20, 20));
      let sw32 = { L: new Float32Array(s.n), R: new Float32Array(s.n), n: s.n };
      for (let i = 0; i < s.n; i++) { sw32.L[i] = s.L[i] * preL; sw32.R[i] = s.R[i] * preL; }
      let pr = E.buildStemParams((ag.sub === "guitar" || ag.sub === "keys") ? "other" : name, fIn, 1.05);
      pr = E.sanitize(pr);
      let y = E.safeRender(sw32, sr, pr);
      let ft = E.analyze(y, sr);
      for (let i = 0; i < stemIters; i++) {
        pr = E.refineStep(JSON.parse(JSON.stringify(pr)), ft);
        y = E.safeRender(sw32, sr, pr);
        ft = E.analyze(y, sr);
        await new Promise(r => setTimeout(r, 0));
      }
      sw32 = null;
      await enhanceStream(y, sr, prof, k, { stemMul: 0.8, punchMul: PUNCH_MUL[name] || 1, widthScale: opts.widthScale, noGlue: opts.noGlue });
      E.limitTo(y, sr, -1);
      const yF = y;
      const ftF = E.analyze(yF, sr);
      const diag = {
        role: ag.role, sub: ag.cls.sub, note: ag.cls.note || "",
        rel_lufs: +ag.rel.toFixed(1), target_lufs: STEM_SHARE_TARGET[ag.role],
        gain_db: +ag.gainDb.toFixed(1), quiet: ag.quiet, fixes: ag.fixes,
      };
      out[name] = { raw: s, master: yF, params: pr, diag, before: E.publicFeats(fIn), after: E.publicFeats(ftF) };
      for (let i = 0; i < xIn.n; i++) { mix.L[i] += yF.L[i]; mix.R[i] += yF.R[i]; }
      if (onStem) {
        await onStem(name, out[name]);
        out[name].raw = null; out[name].master = null;
      }
    }
    const mixLn = E.lufsGated(mix, sr);
    const gn = db2lin(clip(-14 - mixLn, -12, 12));
    for (let i = 0; i < mix.n; i++) { mix.L[i] *= gn; mix.R[i] *= gn; }
    E.limitTo(mix, sr, -1);
    return { stems: out, mixLufs, mix };
  }
  async function processFullV2(xIn, sr, opts, onStatus) {
    const main = await processAsyncV2(xIn, sr, opts, onStatus);
    const res = main.result;
    if (opts && opts.stems) {
      const sm = await masterStemsAsyncV2(xIn, sr, onStatus, (opts && opts.onStem) || null, opts);
      res.stems = {};
      for (const nm of Object.keys(sm.stems)) {
        const st = sm.stems[nm];
        res.stems[nm] = { before: st.before, after: st.after, params: st.params, diag: st.diag };
      }
      main.sm = sm;
      res.stem_mix_lufs = sm.mixLufs;
    }
    main.result = res;
    return main;
  }
  const WL_EDGES = [35, 90, 180, 380, 800, 1600, 3200, 6400, 12000];
  const WL_CURVE = [-1.0, -0.5, 0, 0.5, 0, -0.5, 0, 1.0, 1.5, 0.5];
  const WL_CHUNK = 65536;
  async function waveletPolish(x, sr, opts, onStatus) {
    opts = opts || {}; onStatus = onStatus || (() => {});
    const targetLufs = opts.target_lufs != null ? opts.target_lufs : -14;
    const ceiling = opts.ceiling_dbtp != null ? opts.ceiling_dbtp : -1;
    const n = x.n, NB = WL_CURVE.length;
    const C = [];
    for (let b = 0; b < NB; b++) {
      const cs = [];
      if (b > 0) { cs.push(E.butter2(sr, WL_EDGES[b - 1], "hp")); cs.push(E.butter2(sr, WL_EDGES[b - 1], "hp")); }
      if (b < NB - 1) { cs.push(E.butter2(sr, WL_EDGES[b], "lp")); cs.push(E.butter2(sr, WL_EDGES[b], "lp")); }
      C.push(cs);
    }
    const mkStates = () => C.map(cs => cs.map(() => mkBq()));
    const stL = mkStates(), stR = mkStates();
    const csA = envCoef(40, sr), crA = envCoef(500, sr);
    const csG = envCoef(30, sr), crG = envCoef(300, sr);
    const envL = C.map(() => mkEnvSt()), envR = C.map(() => mkEnvSt());
    const gainSt = C.map(() => ({ g: 1, init: false }));
    const energy = new Float64Array(NB);
    const bandFilter = (v, b, sts) => {
      const cs = C[b], st = sts[b];
      let y = v;
      for (let i = 0; i < cs.length; i++) y = bq(st[i], cs[i][0], cs[i][1], y);
      return y;
    };
    const resetStates = sts => { for (const ch of sts) for (const s of ch) { s.x1 = 0; s.x2 = 0; s.y1 = 0; s.y2 = 0; } };
    for (let c0 = 0; c0 < n; c0 += WL_CHUNK) {
      const c1 = Math.min(n, c0 + WL_CHUNK);
      for (let b = 0; b < NB; b++) {
        for (let i = c0; i < c1; i++) {
          const yL = bandFilter(x.L[i], b, stL);
          const yR = bandFilter(x.R[i], b, stR);
          energy[b] += yL * yL + yR * yR;
        }
      }
      if ((c0 / WL_CHUNK) % 4 === 0) {
        onStatus("Wavelet-полировка: анализ спектра…", Math.round(c0 / n * 40));
        await new Promise(r => setTimeout(r, 0));
      }
    }
    const lvl = new Float64Array(NB);
    let mean = 0;
    for (let b = 0; b < NB; b++) { lvl[b] = 10 * Math.log10(energy[b] / (2 * n) + EPS); mean += lvl[b]; }
    mean /= NB;
    const staticDb = new Float64Array(NB);
    for (let b = 0; b < NB; b++) staticDb[b] = clip(WL_CURVE[b] - (lvl[b] - mean), -2.5, 2.5);
    resetStates(stL); resetStates(stR);
    for (const e of envL) { e.g = 0; e.init = false; }
    for (const e of envR) { e.g = 0; e.init = false; }
    const accL = new Float64Array(WL_CHUNK);
    const accR = new Float64Array(WL_CHUNK);
    for (let c0 = 0; c0 < n; c0 += WL_CHUNK) {
      const c1 = Math.min(n, c0 + WL_CHUNK), len = c1 - c0;
      accL.fill(0, 0, len); accR.fill(0, 0, len);
      for (let b = 0; b < NB; b++) {
        const sg = db2lin(staticDb[b]);
        for (let i = 0; i < len; i++) {
          const yL = bandFilter(x.L[c0 + i], b, stL);
          const yR = bandFilter(x.R[c0 + i], b, stR);
          const eL = envStep(envL[b], yL, csA, crA);
          const eR = envStep(envR[b], yR, csA, crA);
          const dev = 10 * Math.log10(Math.max((eL * eL + eR * eR) / 2, EPS)) - lvl[b];
          const down = clip(dev - 0.5, 0, 4) * 0.7;
          const gT = db2lin(-down) * sg;
          const gs = gainSt[b];
          if (!gs.init) { gs.g = gT; gs.init = true; }
          else gs.g += (gT < gs.g ? csG : crG) * (gT - gs.g);
          accL[i] += yL * gs.g;
          accR[i] += yR * gs.g;
        }
      }
      for (let i = 0; i < len; i++) { x.L[c0 + i] = accL[i]; x.R[c0 + i] = accR[i]; }
      if ((c0 / WL_CHUNK) % 2 === 0) {
        onStatus("Wavelet-полировка: динамическое выравнивание…", 40 + Math.round(c0 / n * 55));
        await new Promise(r => setTimeout(r, 0));
      }
    }
    const ln0 = E.lufsGated(x, sr);
    const gn = db2lin(clip(targetLufs - ln0, -12, 12));
    for (let i = 0; i < n; i++) { x.L[i] *= gn; x.R[i] *= gn; }
    E.limitTo(x, sr, ceiling);
    let ln = ln0;
    for (let k = 0; k < 3; k++) {
      ln = E.lufsGated(x, sr);
      const need = clip(targetLufs - ln, -6, 6);
      if (Math.abs(need) < 0.1) break;
      const g2 = db2lin(need);
      for (let i = 0; i < n; i++) { x.L[i] *= g2; x.R[i] *= g2; }
      E.limitTo(x, sr, ceiling);
    }
    return { static_db: Array.from(staticDb), lufs: ln };
  }
  function remixStems(masters, sr, levels) {
    const names = Object.keys(masters || {}).filter(nm => masters[nm] && masters[nm].n);
    if (!names.length) return null;
    const n = masters[names[0]].n;
    const mix = E.planar32(n);
    for (const nm of names) {
      const g = db2lin(clip(levels && levels[nm] != null ? +levels[nm] : 0, -24, 6));
      const m = masters[nm];
      for (let i = 0; i < n; i++) { mix.L[i] += m.L[i] * g; mix.R[i] += m.R[i] * g; }
    }
    const ln = E.lufsGated(mix, sr);
    const gn = db2lin(clip(-14 - ln, -12, 12));
    for (let i = 0; i < n; i++) { mix.L[i] *= gn; mix.R[i] *= gn; }
    E.limitTo(mix, sr, -1);
    return mix;
  }
  return {
    PROFILES, deGlassFull, classifyStem, autoStemGain,
    processAsyncV2, masterStemsAsyncV2, processFullV2,
    glassExcess, bandPass, mkEnv, widthSimple, punch, warmSat, airShelf,
    enhanceStream, remixStems,
    STEM_SHARE_TARGET, STEM_GAIN_CAP, waveletPolish, pickProfileAuto,
  };
});

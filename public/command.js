/* Command page: insight engine, Claude briefing and orbitable 3D views.
 * Reads the daily table the main app builds (window.HEALTH). Writes nothing except the daily briefing. */
(function () {
  'use strict';
  const T_VER = '0.170.0', CDN = 'https://cdn.jsdelivr.net/npm/three@' + T_VER;
  let THREE = null, OrbitControls = null, CSS2D = null, threeLoading = null;
  function loadThree() {
    if (THREE) readTheme();
    if (!threeLoading) threeLoading = Promise.all([
      import(CDN + '/build/three.module.js'),
      import(CDN + '/examples/jsm/controls/OrbitControls.js'),
      import(CDN + '/examples/jsm/renderers/CSS2DRenderer.js')
    ]).then(function (m) { THREE = m[0]; OrbitControls = m[1].OrbitControls; CSS2D = m[2]; readTheme(); })
      .catch(function (e) { threeLoading = null; throw e; });
    return threeLoading;
  }

  // colours come from the app's own theme (light or dark), so the 3D views match the other pages
  const COL = {}, LEVEL_COL = {}; let LIGHT = false, BLEND = 1;
  function readTheme() {
    const cs = getComputedStyle(document.documentElement), v_ = (n, d) => (cs.getPropertyValue(n) || '').trim() || d;
    LIGHT = !(window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches);
    Object.assign(COL, { cyan: v_('--teal', '#306F75'), teal: v_('--s-light', '#8EC3C0'), green: v_('--opt', '#00B984'), amber: v_('--accent2', '#D97A2B'), red: v_('--bad', '#F94264'), violet: v_('--s-rem', '#949CDD'), dim: v_('--c-grid', '#E2E2DF'), ink: v_('--ink', '#141414'), soft: v_('--ink-soft', '#6F6F6C'), bg: v_('--surface-2', '#F4F4F2'), mid: v_('--good', '#E3CD77') });
    Object.assign(LEVEL_COL, { go: COL.green, steady: COL.amber, recover: COL.red });
    BLEND = THREE ? (LIGHT ? THREE.NormalBlending : THREE.AdditiveBlending) : 1;
  }
  let H = null; // bridge to the main app

  // ======================================================================
  // Insight engine
  // ======================================================================
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const num = (v) => v != null && !isNaN(v);
  function mean(a) { return a.length ? a.reduce((s, x) => s + x, 0) / a.length : null; }
  function variance(a, m) { if (a.length < 2) return null; return a.reduce((s, x) => s + (x - m) * (x - m), 0) / (a.length - 1); }
  function median(a) { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y), i = b.length >> 1; return b.length % 2 ? b[i] : (b[i - 1] + b[i]) / 2; }
  function quantile(a, q) { if (!a.length) return null; const b = a.slice().sort((x, y) => x - y), p = (b.length - 1) * q, lo = Math.floor(p), hi = Math.ceil(p); return b[lo] + (b[hi] - b[lo]) * (p - lo); }
  function welch(a, b) {
    const ma = mean(a), mb = mean(b), va = variance(a, ma), vb = variance(b, mb);
    if (va == null || vb == null) return null; const se = Math.sqrt(va / a.length + vb / b.length);
    return { ma, mb, t: se > 0 ? (ma - mb) / se : 0, na: a.length, nb: b.length };
  }
  function fmtV(k, v) {
    const m = H.MK[k]; if (!m || v == null) return '-';
    const s = m.f === H.hm || m.f === H.clock ? m.f(v) : String(m.f(v));
    return s + (m.u && m.f !== H.hm && m.f !== H.clock ? ' ' + m.u : '');
  }
  function fmtDiff(k, d) {
    const m = H.MK[k];
    if (m.f === H.hm || k === 'total_sleep_min') return (d >= 0 ? '+' : '-') + (Math.abs(d) < 60 ? Math.round(Math.abs(d)) + ' min' : H.hm(Math.abs(d)));
    if (m.f === H.clock || k === 'bedtime') { const mn = Math.round(Math.abs(d) * 60); return (d >= 0 ? '+' : '-') + mn + ' min'; }
    const v = Math.abs(d) >= 10 ? Math.round(Math.abs(d)) : Math.abs(d) >= 1 ? Math.abs(d).toFixed(1) : Math.abs(d).toFixed(2);
    return (d >= 0 ? '+' : '-') + v + (m.u ? ' ' + m.u : '');
  }
  const lowerFirst = (s) => (/^[A-Z][A-Z0-9]/.test(s) ? s : s.charAt(0).toLowerCase() + s.slice(1));

  // Training plan (from the strength and Zone 2 plans). Day numbers: 0 Sunday ... 6 Saturday.
  const PLAN = { 5: 'bike', 6: 'lift', 0: 'lift', 1: 'lift' };
  const Z2 = [125, 145];
  const LIFT_ORDER = ['pull', 'push', 'legs'], LIFT_LABEL = { pull: 'Pull & abs', push: 'Push & calves', legs: 'Legs & abs' };

  function analyse() {
    const S = H.S, D = S.D, dates = S.dates;
    if (!dates.length) return null;
    let iT = dates.length - 1; while (iT > 0 && D[dates[iT]].sleep_score == null) iT--;
    const day = dates[iT], T = D[day], calToday = H.todayLocal();
    const idx = {}; dates.forEach((d, i) => { idx[d] = i; });
    const col = (k) => dates.map((d) => (num(D[d][k]) ? D[d][k] : null));
    const C = {}; const get = (k) => C[k] || (C[k] = col(k));

    function baseline(k, i, win) {
      win = win || 30; const a = get(k), v = [];
      for (let j = Math.max(0, i - win); j < i; j++) if (a[j] != null) v.push(a[j]);
      if (v.length < 10) return null; const mu = mean(v), sg = Math.sqrt(variance(v, mu)) || 1; return { mu, sg, n: v.length };
    }

    // ---- readiness: last night against your own 30-day normal. 50 = normal, every 15 points is one standard deviation.
    const PARTS = [['avg_hrv', .4, 1, 'HRV'], ['sleep_rhr', .3, -1, 'Resting HR'], ['total_sleep_min', .15, 1, 'Sleep time'], ['sleep_score', .15, 1, 'Sleep score']];
    let wz = 0, ws = 0; const comps = [];
    PARTS.forEach(([k, w, dir, label]) => { const v = T[k], b = baseline(k, iT); if (!num(v) || !b) return; const z = clamp((v - b.mu) / b.sg, -3, 3) * dir; wz += w * z; ws += w; comps.push({ k, label, v, mu: b.mu, sg: b.sg, dir, z, w }); });
    const readiness = ws ? clamp(Math.round(50 + 15 * wz / ws), 0, 100) : null;
    const level = readiness == null ? 'steady' : readiness >= 60 ? 'go' : readiness >= 40 ? 'steady' : 'recover';

    // ---- signals: anything well outside your normal last night
    const signals = [];
    const zOf = (k) => { const b = baseline(k, iT), v = T[k]; return b && num(v) ? { z: (v - b.mu) / b.sg, v, mu: b.mu } : null; };
    const zr = zOf('sleep_rhr'), zh = zOf('avg_hrv'), temp = T.temp_dev_c;
    if (zr && zr.z >= 1.5 && ((num(temp) && temp >= .3) || (zh && zh.z <= -1.5))) {
      signals.push({ sev: 'red', title: 'Body under strain', text: 'Resting HR ' + fmtDiff('sleep_rhr', zr.v - zr.mu) + ' on your normal' + (num(temp) && temp >= .3 ? ' and skin temperature +' + temp.toFixed(1) + ' °C' : '') + (zh && zh.z <= -1.5 ? ', HRV ' + fmtDiff('avg_hrv', zh.v - zh.mu) : '') + '. This pattern often comes with illness, alcohol or heavy fatigue. Keep today easy and watch tomorrow.' });
    }
    [['avg_hrv', 'HRV'], ['sleep_rhr', 'Resting HR'], ['total_sleep_min', 'Sleep time'], ['temp_dev_c', 'Skin temperature'], ['spo2', 'SpO2']].forEach(([k, label]) => {
      const z = zOf(k); if (!z || Math.abs(z.z) < 1.8) return; if (signals.length && (k === 'sleep_rhr' || k === 'avg_hrv' || k === 'temp_dev_c') && signals[0].title === 'Body under strain') return;
      const better = H.MK[k].better || 0, good = better ? Math.sign(z.z) === better : null;
      signals.push({ sev: good === true ? 'green' : good === false ? 'amber' : 'cyan', title: label + (z.z > 0 ? ' high' : ' low'), text: fmtV(k, z.v) + ', ' + fmtDiff(k, z.v - z.mu) + ' against your 30-day normal (' + Math.abs(z.z).toFixed(1) + ' SD).' });
    });
    const prev = dates[iT - 1] ? D[dates[iT - 1]] : {};
    if (prev.over_pint === 1) signals.push({ sev: 'amber', title: 'Drank yesterday', text: (num(prev.pints) ? prev.pints + ' pints logged. ' : 'Over a pint. ') + 'Last night’s numbers include that.' });

    // ---- personal drivers: what has moved your numbers before. Day-time inputs are paired with the next night.
    const DRIVERS = [
      { k: 'over_pint', lag: 1, kind: 'bin', on: 'a day over a pint', off: 'other days' },
      { k: 'lift', lag: 1, kind: 'bin', on: 'a lifting day', off: 'other days', need: 8 },
      { k: 'load', lag: 1, kind: 'hi', on: 'a hard training day', off: 'rest days' },
      { k: 'bedtime', lag: 0, kind: 'late', on: 'a bedtime an hour later than usual', off: 'usual bedtimes' },
      { k: 'away', lag: 0, kind: 'bin', on: 'nights away', off: 'nights at home' },
      { k: 'stress', lag: 1, kind: 'hiq', on: 'a high-stress day', off: 'calmer days' },
      { k: 'steps', lag: 1, kind: 'hiq', on: 'a high-step day', off: 'lower-step days' }
    ];
    const OUTS = ['avg_hrv', 'sleep_rhr', 'sleep_score', 'recovery_index', 'total_sleep_min', 'deep_min'];
    const drivers = [], pending = [];
    DRIVERS.forEach((dr) => {
      const x = get(dr.k), xs = x.filter((v) => v != null); if (!xs.length) return;
      let inA;
      if (dr.kind === 'bin') inA = (v) => (v >= .5 ? 1 : 0);
      else if (dr.kind === 'hi') { const nz = xs.filter((v) => v > 0), cut = quantile(nz, 2 / 3); inA = (v) => (v >= cut && v > 0 ? 1 : v === 0 ? 0 : null); }
      else if (dr.kind === 'late') { const md = median(xs); inA = (v) => (v >= md + 1 ? 1 : v <= md + .25 ? 0 : null); }
      else { const hi = quantile(xs, 2 / 3), lo = quantile(xs, 1 / 3); if (hi === lo) return; inA = (v) => (v >= hi ? 1 : v <= lo ? 0 : null); }
      const need = dr.need || 8; let nA = 0;
      x.forEach((v) => { if (v != null && inA(v) === 1) nA++; });
      if (nA < need) { pending.push({ label: dr.on, have: nA, need }); return; }
      OUTS.forEach((ok) => {
        const y = get(ok), A = [], B = [];
        for (let i = 0; i + dr.lag < dates.length; i++) { const v = x[i], o = y[i + dr.lag]; if (v == null || o == null) continue; const g = inA(v); if (g === 1) A.push(o); else if (g === 0) B.push(o); }
        if (A.length < need || B.length < 8) return; const w = welch(A, B); if (!w || Math.abs(w.t) < 2) return;
        const diff = w.ma - w.mb, pct = w.mb ? diff / Math.abs(w.mb) * 100 : 0, better = H.MK[ok].better || 0;
        drivers.push({ d: dr, k: ok, diff, pct, t: w.t, na: w.na, nb: w.nb, ma: w.ma, mb: w.mb, good: better ? Math.sign(diff) === better : null });
      });
    });
    drivers.sort((a, b) => Math.abs(b.t) - Math.abs(a.t));
    // no more than two outcomes per input, so one strong habit does not fill the list
    const perIn = {}, kept = drivers.filter((x) => (perIn[x.d.k] = (perIn[x.d.k] || 0) + 1) <= 2); drivers.length = 0; kept.forEach((x) => drivers.push(x));

    // ---- shifts: last 28 days against the 28 before
    const shifts = [];
    ['avg_hrv', 'sleep_rhr', 'sleep_score', 'recovery_index', 'total_sleep_min', 'deep_min', 'bedtime', 'steps'].forEach((k) => {
      const a = get(k), A = [], B = []; for (let j = iT - 27; j <= iT; j++) if (j >= 0 && a[j] != null) A.push(a[j]); for (let j = iT - 55; j < iT - 27; j++) if (j >= 0 && a[j] != null) B.push(a[j]);
      if (A.length < 14 || B.length < 14) return; const w = welch(A, B); if (!w || Math.abs(w.t) < 2) return; const better = H.MK[k].better || 0;
      shifts.push({ k, diff: w.ma - w.mb, ma: w.ma, mb: w.mb, t: w.t, good: better ? Math.sign(w.ma - w.mb) === better : null });
    });
    shifts.sort((a, b) => Math.abs(b.t) - Math.abs(a.t));

    // ---- training balance
    const L = D[calToday] || D[dates[dates.length - 1]] || {};
    const acwr = num(L.load_7d) && num(L.load_28d) && L.load_28d > 0 ? L.load_7d / L.load_28d : null;
    const lifts = S.lifts || [], from7 = H.addDays(calToday, -6), from14 = H.addDays(calToday, -13);
    const lifts7 = lifts.filter((l) => l.date >= from7 && l.date <= calToday);
    const lastLift = lifts.length ? lifts[lifts.length - 1] : null;
    const lastSlot = lastLift && LIFT_ORDER.indexOf(lastLift.day) >= 0 ? lastLift.day : null;
    const liftedToday = lifts.some((l) => l.date === calToday);
    const nextSlot = liftedToday ? null : lastSlot ? LIFT_ORDER[(LIFT_ORDER.indexOf(lastSlot) + 1) % 3] : 'pull';
    const runs14 = S.acts.filter((a) => /run/i.test(a.sport || '') && H.localDate(a.start_time) >= from14);
    const z2runs14 = runs14.filter((a) => num(a.avg_hr) && a.avg_hr >= Z2[0] - 3 && a.avg_hr <= Z2[1] + 3);
    const lastAct = S.acts.length ? H.localDate(S.acts[0].start_time) : null;
    const actGap = lastAct ? H.dayNum(calToday) - H.dayNum(lastAct) : null;
    const liftGap = lastLift ? H.dayNum(calToday) - H.dayNum(lastLift.date) : null;

    // ---- tonight: when do your best nights start?
    let bedTarget = null; {
      const bt = get('bedtime'), ss = get('sleep_score'), good = [];
      for (let j = Math.max(0, iT - 180); j <= iT; j++) if (bt[j] != null && ss[j] != null && ss[j] >= 80) good.push(bt[j]);
      if (good.length >= 8) bedTarget = { at: median(good), n: good.length };
    }

    // ---- today's directive
    const wd = new Date(calToday + 'T12:00:00Z').getUTCDay(), plan = PLAN[wd] || 'open';
    const drinkHrv = drivers.find((x) => x.d.k === 'over_pint' && x.k === 'avg_hrv');
    let head, steps = [];
    if (plan === 'lift') {
      if (liftedToday) { head = 'Lift logged. Easy run if you have time'; steps.push('Easy run, 20 to 30 min at ' + Z2[0] + ' to ' + Z2[1] + ' bpm. Walk breaks are fine.'); }
      else if (level === 'recover') { head = 'Recovery first: lift light or move ' + LIFT_LABEL[nextSlot].toLowerCase() + ' to tomorrow'; steps.push('If you go: warm-ups plus 2 working sets per lift at last session’s weights, nothing to failure.', 'Skip the run after. A walk instead.'); }
      else { head = 'Lift: ' + LIFT_LABEL[nextSlot] + (level === 'go' ? '. Green light' : '. Hold steady'); steps.push(level === 'go' ? 'Push the top set: aim for the top of your 4 to 6 rep range before adding weight.' : 'Stay at last session’s weights and stop each set 2 to 3 reps short of failure.', 'Then an easy run, 20 to 30 min at ' + Z2[0] + ' to ' + Z2[1] + ' bpm.'); }
      if (liftGap != null && liftGap >= 15 && !liftedToday) steps.push(liftGap + ' days since your last lift: Lift will suggest restart weights.');
    } else if (plan === 'bike') {
      if (level === 'recover') { head = 'Recovery first: easy spin instead of the Friday ride'; steps.push('20 to 30 min easy, heart rate under ' + Z2[0] + ' bpm.'); }
      else { head = 'Friday ride: about 50 min' + (level === 'go' ? ', moderate effort' : ', keep it easy'); steps.push(level === 'go' ? 'Moderate and steady for about 50 min: hard enough to work, easy enough to keep going.' : 'Mostly Zone 2 today; no hard intervals.'); }
    } else {
      if (level === 'recover') { head = 'Rest day'; steps.push('A walk and some stretching. Nothing that raises your heart rate for long.'); }
      else { head = 'Open day: optional easy run'; steps.push('20 to 40 min at ' + Z2[0] + ' to ' + Z2[1] + ' bpm, or rest. Lifting is ' + (wd === 2 || wd === 3 || wd === 4 ? 'next on Saturday' : 'tomorrow') + '.'); }
    }
    if (prev.over_pint === 1 && level !== 'recover') steps.push('You drank yesterday' + (drinkHrv ? ': your HRV usually sits ' + fmtDiff('avg_hrv', drinkHrv.diff) + ' the night after' : '') + '. Keep cardio in Zone 2.');
    if (num(T.total_sleep_min) && T.total_sleep_min < 360) steps.push('Under 6 hours of sleep: drop the last set of each lift if form slips.');
    if (acwr != null && acwr > 1.5) steps.push('Training load this week is ' + acwr.toFixed(1) + 'x your recent weekly average (recorded activities only). Avoid adding more.');
    if (bedTarget) steps.push('Tonight: your 80+ sleep scores mostly start around ' + H.clock(bedTarget.at) + '. Aim to be in bed by then.');

    return { day, calToday, iT, T, readiness, level, comps, signals, drivers: drivers.slice(0, 8), pending, shifts: shifts.slice(0, 6), acwr, lifts7, lastLift, nextSlot, liftedToday, runs14, z2runs14, lastAct, actGap, liftGap, bedTarget, head, steps, plan };
  }

  function driverText(x) {
    return 'After ' + x.d.on + ', ' + lowerFirst(H.MK[x.k].l) + ' ' + (x.d.lag ? 'the next night ' : '') + 'averages ' + fmtV(x.k, x.ma) + ' against ' + fmtV(x.k, x.mb) + ' (' + fmtDiff(x.k, x.diff) + ').';
  }

  // Compact summary for the Claude briefing: the engine's findings plus four weeks of daily numbers.
  function digest(A) {
    const S = H.S, keys = ['sleep_score', 'recovery_index', 'avg_hrv', 'sleep_rhr', 'total_sleep_min', 'deep_min', 'bedtime', 'temp_dev_c', 'steps', 'load', 'run_km', 'lift_sets', 'pints', 'over_pint', 'away', 'mood', 'stress', 'energy'];
    const days = [];
    for (let j = Math.max(0, A.iT - 27); j <= Math.min(S.dates.length - 1, A.iT + 1); j++) { const d = S.dates[j], o = { date: d }; keys.forEach((k) => { const v = S.D[d][k]; if (num(v)) o[k] = Math.round(v * 100) / 100; }); days.push(o); }
    return {
      today: A.calToday, last_night: A.day, weekday: new Date(A.calToday + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }),
      readiness: { score: A.readiness, level: A.level, parts: A.comps.map((c) => ({ measure: c.label, value: fmtV(c.k, c.v), normal_30d: fmtV(c.k, c.mu), sd_from_normal: +c.z.toFixed(2) })) },
      engine_suggestion: { headline: A.head, steps: A.steps },
      signals: A.signals.map((s) => s.title + ': ' + s.text),
      personal_patterns: A.drivers.map((x) => driverText(x) + ' n=' + x.na + ' vs ' + x.nb + ', t=' + x.t.toFixed(1)),
      not_enough_data_yet: A.pending.map((p) => p.label + ': ' + p.have + ' of ' + p.need + ' needed'),
      shifts_28d_vs_prior_28d: A.shifts.map((s) => H.MK[s.k].l + ': ' + fmtV(s.k, s.ma) + ' vs ' + fmtV(s.k, s.mb)),
      training: { load_7d_vs_weekly_28d: A.acwr != null ? +A.acwr.toFixed(2) : null, lifts_last_7_days: A.lifts7.map((l) => l.date + ' ' + l.name + ', ' + l.sets + ' sets: ' + l.lines.join('; ')), next_lift: A.nextSlot, runs_last_14_days: A.runs14.length, zone2_runs_last_14_days: A.z2runs14.length, last_synced_activity: A.lastAct, days_since_activity_sync: A.actGap },
      daily_last_4_weeks: days
    };
  }

  // ======================================================================
  // Claude briefing
  // ======================================================================
  const B = { state: 'idle', data: null, error: '', triedFor: null };
  function loadBriefing(A, force) {
    if (!A) return; const supa = H.supa;
    if (!force && B.triedFor === A.calToday) return;
    B.triedFor = A.calToday; B.state = 'loading'; paintBriefing();
    const ask = () => supa.functions.invoke('health-briefing', { body: { date: A.calToday, digest: digest(A) } }).then((res) => {
      if (res.error) {
        const ctx = res.error.context; if (ctx && typeof ctx.json === 'function') return ctx.json().then((j) => { throw new Error(j && j.error || res.error.message); }, () => { throw res.error; });
        throw res.error;
      }
      if (res.data && res.data.error) throw new Error(res.data.error);
      return res.data;
    });
    const p = force ? ask() : supa.from('health_briefings').select('*').eq('date', A.calToday).maybeSingle().then((r) => (r.data && r.data.content && (r.data.content.based_on === A.day) ? r.data : ask()));
    p.then((row) => { B.data = row; B.state = 'ok'; paintBriefing(); }).catch((e) => { B.state = 'error'; B.error = String(e && e.message || e); paintBriefing(); });
  }
  let briefingHost = null;
  function paintBriefing() {
    const el = briefingHost; if (!el || !el.isConnected) return; el.innerHTML = '';
    const head = h('div', { class: 'hud-ttl' }, [h('span', {}, ['AI briefing']), h('button', { class: 'hud-btn', type: 'button', onclick: () => loadBriefing(cur, true) }, [B.state === 'loading' ? 'Working…' : 'Regenerate'])]);
    el.appendChild(head);
    if (B.state === 'loading' && !B.data) { el.appendChild(h('div', { class: 'hud-scan' }, ['Analysing ' + (cur ? cur.day : '') + ' against your history…'])); return; }
    if (B.state === 'error') {
      const noKey = /no_key/.test(B.error), missing = /not found|404|FunctionsRelayError|Failed to send/i.test(B.error);
      el.appendChild(h('div', { class: 'hud-msg warn' }, [noKey ? 'The briefing service is installed but has no Anthropic API key yet. Add a secret named ANTHROPIC_API_KEY in Supabase (Edge Functions, Secrets), then press Regenerate.' : missing ? 'Could not reach the briefing service. ' + B.error : 'Briefing failed: ' + B.error]));
      if (!B.data) return;
    }
    const c = B.data && B.data.content; if (!c) return;
    if (c.headline) el.appendChild(h('div', { class: 'hud-head' }, [c.headline]));
    [['today', 'Today'], ['watch', 'Watch'], ['patterns', 'Patterns'], ['next', 'Next 2 weeks']].forEach(([k, t]) => {
      const list = Array.isArray(c[k]) ? c[k] : []; if (!list.length) return;
      el.appendChild(h('div', { class: 'hud-sub' }, [t])); const ul = h('ul', { class: 'hud-ul' }); list.forEach((x) => ul.appendChild(h('li', {}, [String(x)]))); el.appendChild(ul);
    });
    el.appendChild(h('div', { class: 'hud-foot' }, ['Written by ' + (B.data.model || 'Claude') + ' from the numbers on this page' + (B.data.created_at ? ', ' + new Date(B.data.created_at).toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '') + '. Patterns are associations, not proof, and this is not medical advice.']));
  }

  // ======================================================================
  // Link engine: how strongly each thing you do goes with each overnight result.
  // Day-time inputs are paired with the night after; night measures with the same night.
  // Every value is compared with its own trailing four-week average first, so slow drifts
  // (a season, a year-long HRV rise) cannot make unrelated things look linked.
  // ======================================================================
  const LAG = { load: 1, load_7d: 1, active_min: 1, active_min_7d: 1, steps: 1, run_km: 1, ride_km: 1, lift: 1, lift_sets: 1, lift_sets_7d: 1, lift_kg: 1, pints: 1, over_pint: 1, pints_7d: 1, over_pint_7d: 1, stress: 1, mood: 1, energy: 1, movement_index: 1 };
  const lagOf = (k) => LAG[k] || 0;
  const DRV = ['bedtime', 'total_sleep_min', 'steps', 'active_min', 'load', 'load_7d', 'run_km', 'lift_sets', 'lift_sets_7d', 'over_pint', 'pints', 'over_pint_7d', 'stress', 'mood', 'energy', 'away', 'post_trip', 'temp_dev_c'];
  const OUTL = ['avg_hrv', 'sleep_rhr', 'recovery_index', 'sleep_score', 'deep_min', 'total_sleep_min'];
  const OUT_SHORT = { avg_hrv: 'HRV', sleep_rhr: 'Resting HR', recovery_index: 'Recovery', sleep_score: 'Sleep score', deep_min: 'Deep sleep', total_sleep_min: 'Sleep time' };
  const BIN = { over_pint: 1, away: 1, post_trip: 1, lift: 1 };
  const FAMILY = { over_pint: 'drink', pints: 'drink', over_pint_7d: 'drink', pints_7d: 'drink', load: 'load', load_7d: 'load', active_min: 'load', run_km: 'load', lift_sets: 'lift', lift_sets_7d: 'lift', away: 'trip', post_trip: 'trip' };
  const BINW = { over_pint: ['after drinking over a pint', 'after not drinking'], away: ['away from home', 'at home'], post_trip: ['within two weeks of a trip', 'not after a trip'], lift: ['after a lifting day', 'after a non-lifting day'] };
  const WEEK_SUBJ = { over_pint_7d: 'More drinking days in the past week', pints_7d: 'More pints in the past week', load_7d: 'More training in the past week', lift_sets_7d: 'More lifting in the past week', active_min_7d: 'More training time in the past week' };
  // pairs where one is partly calculated from the other: always linked, so not an insight
  const MECH = { total_sleep_min: ['deep_min', 'sleep_score', 'recovery_index'], temp_dev_c: ['recovery_index'], bedtime: ['sleep_score'] };
  const betterOf = (k) => (H.MK[k] && H.MK[k].better) || (k === 'deep_min' || k === 'rem_min' ? 1 : 0);
  function axisName(k) { if (!H.MK[k]) return k; const l = H.MK[k].l.replace(/ \((day|count)\)$/, '').replace(/ \(1 = yes\)$/, ''); return lagOf(k) && !/_7d$/.test(k) ? l + ', day before' : l; }
  function rankArr(a) { const idx = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]), r = new Array(a.length); let i = 0; while (i < idx.length) { let j = i; while (j + 1 < idx.length && idx[j + 1][0] === idx[i][0]) j++; const rr = (i + j) / 2 + 1; for (let q = i; q <= j; q++) r[idx[q][1]] = rr; i = j + 1; } return r; }
  function spearman(xs, ys) { const n = xs.length; if (n < 3) return null; const rx = rankArr(xs), ry = rankArr(ys), mx = (n + 1) / 2; let sxy = 0, sxx = 0, syy = 0; for (let i = 0; i < n; i++) { const a = rx[i] - mx, b = ry[i] - mx; sxy += a * b; sxx += a * a; syy += b * b; } return sxx && syy ? sxy / Math.sqrt(sxx * syy) : null; }
  let LK = null;
  function computeLinks() {
    const S = H.S, dates = S.dates, n = dates.length, key = n + '|' + (S.lifts || []).length + '|' + dates[n - 1] + '|' + S.acts.length; if (LK && LK.key === key) return LK;
    const raw = {}, dev = {};
    const col = (k) => raw[k] || (raw[k] = dates.map((d) => (num(S.D[d][k]) ? S.D[d][k] : null)));
    const detr = (k) => { if (dev[k]) return dev[k]; const a = col(k), out = new Array(n).fill(null), buf = []; for (let i = 0; i < n; i++) { if (a[i] != null && buf.length >= 7) out[i] = a[i] - mean(buf); if (a[i] != null) { buf.push(a[i]); if (buf.length > 28) buf.shift(); } } return (dev[k] = out); };
    const pairs = (d, o) => { const x = detr(d), y = detr(o), L_ = lagOf(d) - lagOf(o), xs = [], ys = []; for (let i = Math.max(0, L_); i < n; i++) { const xv = x[i - L_], yv = y[i]; if (xv != null && yv != null) { xs.push(xv); ys.push(yv); } } return [xs, ys]; };
    const drv = DRV.filter((k) => H.MK[k] && col(k).filter((v) => v != null).length >= 40 && new Set(col(k).filter((v) => v != null)).size > 1);
    const outs = OUTL.filter((k) => H.MK[k] && col(k).filter((v) => v != null).length >= 40);
    const M = {}, list = [];
    drv.forEach((d) => { M[d] = {}; outs.forEach((o) => { if (d === o || (MECH[d] && MECH[d].indexOf(o) >= 0)) return; const [xs, ys] = pairs(d, o); if (xs.length < 40) return; const rho = spearman(xs, ys); if (rho == null) return; const t = rho * Math.sqrt((xs.length - 2) / Math.max(1e-9, 1 - rho * rho)), b = betterOf(o); const e = { d, o, rho, n: xs.length, t, sig: Math.abs(t) >= 2, good: b ? Math.sign(rho) === b : null }; M[d][o] = e; list.push(e); }); });
    list.sort((a, b) => Math.abs(b.rho) - Math.abs(a.rho));
    const sameDay = (a, b) => { const [xs, ys] = pairs(a, b); return xs.length >= 30 ? Math.abs(spearman(xs, ys) || 0) : 0; };
    function topFor(o, k, not, cont) {
      const cand = list.filter((e) => e.o === o && (!not || not.indexOf(e.d) < 0)), out = [], fam = (x) => FAMILY[x] || x;
      cand.forEach((e) => { if (out.length >= k) return; if (BIN[e.d] && (cont || !e.sig)) return; if (out.some((q) => fam(q.d) === fam(e.d) || sameDay(q.d, e.d) > .6)) return; out.push(e); });
      return out;
    }
    const pref = ['avg_hrv', 'recovery_index', 'sleep_score', 'sleep_rhr', 'deep_min'].filter((o) => outs.indexOf(o) >= 0);
    const score = (o) => topFor(o, 3, null, true).reduce((s_, e) => s_ + (e.sig ? Math.abs(e.rho) : 0), 0);
    const bestOut = pref.slice().sort((a, b) => score(b) - score(a))[0] || pref[0];
    return (LK = { key, M, list, drv, outs, topFor, bestOut, col, detr });
  }
  function linkText(e) {
    const d = e.d, dl = H.MK[d].l.replace(/ \((day|count)\)$/, '').replace(/ \(1 = yes\)$/, '');
    const subj = WEEK_SUBJ[d] ? WEEK_SUBJ[d] : d === 'bedtime' ? 'A later bedtime' : d === 'total_sleep_min' ? 'More sleep' : d === 'temp_dev_c' ? 'A warmer skin temperature' : BIN[d] ? ({ over_pint: 'Drinking over a pint', away: 'Sleeping away from home', post_trip: 'The two weeks after a trip', lift: 'A lifting day' })[d] : 'More ' + lowerFirst(dl);
    const pos = e.rho > 0, ol = OUT_SHORT[e.o] || H.MK[e.o].l;
    return subj + (lagOf(d) && !WEEK_SUBJ[d] ? ' the day before' : '') + ' goes with ' + (pos ? 'higher ' : 'lower ') + (ol === 'HRV' ? 'HRV' : lowerFirst(ol)) + ' that night';
  }

  // ======================================================================
  // DOM helpers
  // ======================================================================
  function h(tag, attrs, kids) {
    const e = document.createElement(tag);
    Object.keys(attrs || {}).forEach((k) => { if (k === 'class') e.className = attrs[k]; else if (k === 'html') e.innerHTML = attrs[k]; else if (k.slice(0, 2) === 'on') e.addEventListener(k.slice(2), attrs[k]); else e.setAttribute(k, attrs[k]); });
    (kids || []).forEach((c) => { if (c != null) e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return e;
  }
  function panel(title, extra, cls) { const p = h('section', { class: 'hud-card ' + (cls || '') }); p.appendChild(h('div', { class: 'hud-ttl' }, [h('span', {}, [title]), extra || null])); return p; }
  function metricSelect(keys, val, onChange, label) {
    const s = h('select', { class: 'hud-sel', 'aria-label': label });
    keys.forEach((k) => { if (!H.MK[k]) return; const o = h('option', { value: k }, [axisName(k)]); if (k === val) o.selected = true; s.appendChild(o); });
    s.addEventListener('change', () => onChange(s.value)); return h('label', { class: 'hud-pick' }, [h('span', {}, [label]), s]);
  }

  // ======================================================================
  // 3D kit
  // ======================================================================
  const coarse = window.matchMedia && matchMedia('(pointer: coarse)').matches;
  const still = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const views = [];
  let visible = false;
  function makeView(host, opts) {
    host.innerHTML = ''; host.classList.add('hud-3d');
    const STRIP = 34, W = () => host.clientWidth || 320, Hh = () => Math.max(120, (host.clientHeight || 300) - STRIP);
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1)); renderer.setSize(W(), Hh()); host.appendChild(renderer.domElement);
    const labels = new CSS2D.CSS2DRenderer(); labels.setSize(W(), Hh()); labels.domElement.className = 'hud-labels'; host.appendChild(labels.domElement);
    const scene = new THREE.Scene(); scene.fog = new THREE.FogExp2(new THREE.Color(COL.bg), (opts.fog || .035) * .6);
    const camera = new THREE.PerspectiveCamera(opts.fov || 45, W() / Hh(), .1, 200); camera.position.set(...(opts.cam || [6, 4.5, 7]));
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = .08; controls.autoRotate = !still && opts.spin !== false; controls.autoRotateSpeed = opts.spinSpeed || .6;
    if ((host.clientWidth || 600) < 600 && opts.narrow !== 1) { const t_ = new THREE.Vector3(...(opts.target || [0, 0, 0])); camera.position.sub(t_).multiplyScalar(opts.narrow || 1.4).add(t_); }
    controls.minDistance = opts.minD || 3; controls.maxDistance = opts.maxD || 30; controls.target.set(...(opts.target || [0, 0, 0]));
    const read = h('div', { class: 'hud-read' }), strip = h('div', { class: 'hud-strip' }, [read]); host.appendChild(strip);
    const v = { host, renderer, labels, scene, camera, controls, read, tick: null, alive: true, onPick: null };
    // On phones the page must still scroll over a chart, so a chart only takes touches once tapped.
    if (coarse) {
      controls.enabled = false; renderer.domElement.style.touchAction = 'pan-y';
      const gate = h('button', { class: 'hud-gate', type: 'button' }, ['Tap to orbit']);
      const release = h('button', { class: 'hud-release', type: 'button', 'aria-label': 'Stop orbiting' }, ['Done']);
      gate.addEventListener('click', () => { views.forEach((o) => { if (o !== v && o.release) o.release(); }); controls.enabled = true; renderer.domElement.style.touchAction = 'none'; gate.style.display = 'none'; release.style.display = 'inline-block'; });
      v.release = () => { controls.enabled = false; renderer.domElement.style.touchAction = 'pan-y'; gate.style.display = ''; release.style.display = 'none'; };
      release.addEventListener('click', v.release); strip.appendChild(gate); strip.appendChild(release);
    }
    controls.addEventListener('start', () => { controls.autoRotate = false; });
    // picking
    const ray = new THREE.Raycaster(), ptr = new THREE.Vector2(); let downAt = null;
    renderer.domElement.addEventListener('pointerdown', (e) => { downAt = [e.clientX, e.clientY]; });
    const pick = (e, isMove) => {
      if (!v.onPick) return; const r = renderer.domElement.getBoundingClientRect();
      ptr.x = (e.clientX - r.left) / r.width * 2 - 1; ptr.y = -(e.clientY - r.top) / r.height * 2 + 1; ray.setFromCamera(ptr, camera);
      ray.params.Points = { threshold: opts.pickR || .12 }; v.onPick(ray, isMove);
    };
    renderer.domElement.addEventListener('pointerup', (e) => { if (downAt && Math.hypot(e.clientX - downAt[0], e.clientY - downAt[1]) < 6) pick(e, false); downAt = null; });
    if (!coarse) renderer.domElement.addEventListener('pointermove', (e) => { if (e.buttons === 0) pick(e, true); });
    v.anims = [];
    const ease = (k) => (k < .5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2);
    v.animate = (ms, fn, done) => { v.anims.push({ t0: performance.now(), ms: Math.max(1, ms), fn, done }); };
    v.fly = (pos, tgt, ms) => { controls.autoRotate = false; const p0 = camera.position.clone(), t0 = controls.target.clone(), p1 = new THREE.Vector3(...pos), t1 = new THREE.Vector3(...tgt); v.anims = v.anims.filter((a) => !a.cam); const a = { t0: performance.now(), ms: ms || 1200, cam: true, fn: (k) => { camera.position.lerpVectors(p0, p1, k); controls.target.lerpVectors(t0, t1, k); } }; v.anims.push(a); };
    v.runAnims = () => { if (!v.anims.length) return; const now = performance.now(), cur = v.anims, fin = []; v.anims = []; cur.forEach((a) => { const k = Math.min(1, (now - a.t0) / a.ms); a.fn(ease(k)); if (k >= 1) fin.push(a); else v.anims.push(a); }); fin.forEach((a) => { if (a.done) a.done(); }); };
    v.go = (name) => { const pr = name === 'top' && v.top ? v.top() : v.home; if (!pr) return; controls.autoRotate = false; camera.position.copy(pr.p); controls.target.copy(pr.t); camera.updateProjectionMatrix(); controls.update(); };
    v.resize = () => { const w = W(), hh = Hh(); renderer.setSize(w, hh); labels.setSize(w, hh); camera.aspect = w / hh; camera.updateProjectionMatrix(); };
    v.dispose = () => { v.alive = false; controls.dispose(); scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) [].concat(o.material).forEach((m) => { if (m.map) m.map.dispose(); m.dispose(); }); }); renderer.dispose(); renderer.forceContextLoss && renderer.forceContextLoss(); };
    const io = new IntersectionObserver((en) => { v.onScreen = en[0].isIntersecting; }, { threshold: 0 }); io.observe(host); v.io = io;
    // follow the frame's size, so a graph laid out before the page settles still fills it
    let lw = 0, lh = 0; const ro = window.ResizeObserver ? new ResizeObserver(() => { const w = host.clientWidth, hh = host.clientHeight; if (v.alive && w && (w !== lw || hh !== lh)) { lw = w; lh = hh; v.resize(); } }) : null; if (ro) ro.observe(host);
    const io0 = io.disconnect.bind(io); io.disconnect = () => { io0(); if (ro) ro.disconnect(); };
    views.push(v); return v;
  }
  function label(text, cls, pos) { const d = document.createElement('div'); d.className = 'hud-l ' + (cls || ''); d.textContent = text; const o = new CSS2D.CSS2DObject(d); if (pos) o.position.set(...pos); return o; }
  function lineGeo(pts) { return new THREE.BufferGeometry().setFromPoints(pts.map((p) => new THREE.Vector3(...p))); }
  function addLine(scene, pts, color, opacity) { const l = new THREE.Line(lineGeo(pts), new THREE.LineBasicMaterial({ color, transparent: true, opacity: opacity == null ? .5 : opacity })); scene.add(l); return l; }
  let dotTex = null;
  function dotTexture() {
    if (dotTex) return dotTex; const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(.35, 'rgba(255,255,255,.85)'); gr.addColorStop(.6, 'rgba(255,255,255,.25)'); gr.addColorStop(1, 'rgba(255,255,255,0)'); g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    dotTex = new THREE.CanvasTexture(c); return dotTex;
  }
  // a colour scale where "better" is green and "worse" red; neutral measures go violet to cyan
  function scaleColor(t, better) {
    t = clamp(t, 0, 1); const c = new THREE.Color();
    if (better === -1) t = 1 - t;
    if (better) { const a = new THREE.Color(COL.red), m = new THREE.Color(COL.mid), b = new THREE.Color(COL.green); return t < .5 ? c.copy(a).lerp(m, t * 2) : c.copy(m).lerp(b, (t - .5) * 2); }
    return c.copy(new THREE.Color(COL.violet)).lerp(new THREE.Color(COL.cyan), t);
  }
  function floorGrid(scene, size, y) { const g = new THREE.GridHelper(size, size * 2, new THREE.Color(COL.dim), new THREE.Color(COL.dim)); g.position.y = y; g.material.transparent = true; g.material.opacity = .55; scene.add(g); return g; }
  function loop() {
    requestAnimationFrame(loop); if (!visible || document.hidden) return; const t = performance.now() / 1000;
    views.forEach((v) => { if (!v.alive || v.onScreen === false) return; v.runAnims(); v.controls.update(); if (v.tick) v.tick(t); v.renderer.render(v.scene, v.camera); v.labels.render(v.scene, v.camera); v._dc = (v._dc || 0) + 1; if (v._dc % 6 === 0) declutter(v); });
  }
  const PRI = (el) => { const c = el.className; return /core-num|card|ringlab/.test(c) ? 6 : /hot/.test(c) ? 5 : /core-sub/.test(c) ? 4 : /axis/.test(c) ? 3 : /row|small/.test(c) ? 2 : 1; };
  function declutter(v) {
    const box = v.labels.domElement, hb = box.getBoundingClientRect(), els = Array.prototype.slice.call(box.children), items = [];
    els.forEach((el) => { el.style.visibility = ''; if (el.dataset.nudged) { el.style.translate = ''; delete el.dataset.nudged; } if (el.style.display === 'none' || !el.textContent) return; const inner = el.firstElementChild && el.classList.contains('row') ? el.firstElementChild : el, r = inner.getBoundingClientRect(); if (!r.width) return; items.push({ el, r, p: PRI(el) }); });
    items.sort((a, b) => b.p - a.p); const kept = [];
    items.forEach((it) => { let r = it.r;
      // axis names and highlighted values are pushed back inside the frame rather than hidden
      if (it.p >= 3 && it.p < 6 && r.width < hb.width - 8 && r.height < hb.height - 8) { const dx = r.left < hb.left + 3 ? hb.left + 3 - r.left : r.right > hb.right - 3 ? hb.right - 3 - r.right : 0, dy = r.top < hb.top + 3 ? hb.top + 3 - r.top : r.bottom > hb.bottom - 3 ? hb.bottom - 3 - r.bottom : 0;
        if (dx || dy) { it.el.style.translate = dx + 'px ' + dy + 'px'; it.el.dataset.nudged = '1'; r = { left: r.left + dx, right: r.right + dx, top: r.top + dy, bottom: r.bottom + dy }; } }
      const out = r.left < hb.left + 2 || r.right > hb.right - 2 || r.top < hb.top + 2 || r.bottom > hb.bottom - 2, hit = kept.some((k) => r.left < k.right + 3 && r.right > k.left - 3 && r.top < k.bottom + 1 && r.bottom > k.top - 1);
      if ((out && it.p < 6) || hit) it.el.style.visibility = 'hidden'; else kept.push(r); });
  }
  let looping = false;
  function clearViews() { views.splice(0).forEach((v) => { v.io.disconnect(); v.dispose(); }); }

  // ---- tick values that read naturally in each measure's own units
  function tickVals(k, lo, hi, n) {
    n = n || 5; const span = hi - lo; if (!(span > 0)) return [lo];
    const m = H.MK[k] || {}, isClock = m.f === H.clock || k === 'bedtime', isDur = m.f === H.hm || /_min$/.test(k);
    let step;
    if (isClock) step = [.25, .5, 1, 2, 3].find((x) => span / x <= n) || 4;
    else if (isDur) step = [10, 15, 30, 60, 120, 180].find((x) => span / x <= n) || 240;
    else { const raw = span / n, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag; step = (f < 1.5 ? 1 : f < 3 ? 2 : f < 7 ? 5 : 10) * mag; }
    const out = []; for (let x = Math.ceil(lo / step - 1e-9) * step; x <= hi + 1e-9; x += step) out.push(+x.toFixed(6));
    return out;
  }
  const tickText = (k, x) => fmtV(k, x).replace(/ (ms|bpm|pts|kg|sets|steps|min|%)$/, '');
  // ---- a 3D axis box: grids on the three walls behind the data, number scales on the edges facing you,
  // both swapping sides as you orbit; plus hover markers that drop to each wall with the exact values
  function makeAxes(sc, box, spec) {
    const G = new THREE.Group(); sc.add(G);
    const [x0, x1] = box.x, [y0, y1] = box.y, [z0, z1] = box.z, cx = (x0 + x1) / 2, cy = (y0 + y1) / 2, cz = (z0 + z1) / 2;
    const ext = Math.max(x1 - x0, y1 - y0, z1 - z0), off = ext * .045, offT = ext * .13;
    const gridMat = new THREE.LineBasicMaterial({ color: COL.dim, transparent: true, opacity: LIGHT ? 1 : .55 });
    const frameMat = new THREE.LineBasicMaterial({ color: COL.soft, transparent: true, opacity: LIGHT ? .5 : .45 });
    const wallMat = new THREE.MeshBasicMaterial({ color: COL.dim, transparent: true, opacity: LIGHT ? .22 : .12, side: THREE.DoubleSide, depthWrite: false });
    const segs = (pts, mat) => { const g_ = new THREE.BufferGeometry().setFromPoints(pts.map((p_) => new THREE.Vector3(...p_))); const l = new THREE.LineSegments(g_, mat); G.add(l); return l; };
    const T = (ax) => (spec[ax] && spec[ax].ticks || []).map((t) => t[0]);
    const faces = {};
    const wall = (w, hgt, pos, rot) => { const m = new THREE.Mesh(new THREE.PlaneGeometry(w, hgt), wallMat); m.position.set(...pos); if (rot) m.rotation.set(...rot); m.renderOrder = -1; G.add(m); return m; };
    [x0, x1].forEach((xv) => { const p_ = []; T('y').forEach((y) => p_.push([xv, y, z0], [xv, y, z1])); T('z').forEach((z) => p_.push([xv, y0, z], [xv, y1, z])); const f = segs(p_, gridMat), fr = segs([[xv, y0, z0], [xv, y1, z0], [xv, y1, z0], [xv, y1, z1], [xv, y1, z1], [xv, y0, z1], [xv, y0, z1], [xv, y0, z0]], frameMat), wl = wall(z1 - z0, y1 - y0, [xv, cy, cz], [0, Math.PI / 2, 0]); faces['x' + xv] = [f, fr, wl]; });
    [y0, y1].forEach((yv) => { const p_ = []; T('x').forEach((x) => p_.push([x, yv, z0], [x, yv, z1])); T('z').forEach((z) => p_.push([x0, yv, z], [x1, yv, z])); const f = segs(p_, gridMat), fr = segs([[x0, yv, z0], [x1, yv, z0], [x1, yv, z0], [x1, yv, z1], [x1, yv, z1], [x0, yv, z1], [x0, yv, z1], [x0, yv, z0]], frameMat), wl = wall(x1 - x0, z1 - z0, [cx, yv, cz], [-Math.PI / 2, 0, 0]); faces['y' + yv] = [f, fr, wl]; });
    [z0, z1].forEach((zv) => { const p_ = []; T('x').forEach((x) => p_.push([x, y0, zv], [x, y1, zv])); T('y').forEach((y) => p_.push([x0, y, zv], [x1, y, zv])); const f = segs(p_, gridMat), fr = segs([[x0, y0, zv], [x1, y0, zv], [x1, y0, zv], [x1, y1, zv], [x1, y1, zv], [x0, y1, zv], [x0, y1, zv], [x0, y0, zv]], frameMat), wl = wall(x1 - x0, y1 - y0, [cx, cy, zv]); faces['z' + zv] = [f, fr, wl]; });
    // labelled edges (these are what pulse when a walkthrough points at an axis)
    const edgeLine = () => { const l = new THREE.Line(lineGeo([[0, 0, 0], [0, 0, 0]]), new THREE.LineBasicMaterial({ color: COL.cyan, transparent: true, opacity: .9 })); G.add(l); return l; };
    const edges = { x: edgeLine(), y: edgeLine(), z: edgeLine() };
    const labs = {}; ['x', 'y', 'z'].forEach((ax) => { if (!spec[ax]) return; labs[ax] = { ticks: (spec[ax].ticks || []).map(([pp, txt, colr, cls]) => { const l = label(txt, 'tick' + (cls ? ' ' + cls : '')); if (colr) l.element.style.color = colr; G.add(l); return [pp, l]; }), title: spec[ax].title ? (() => { const l = label(spec[ax].title, 'axis'); G.add(l); return l; })() : null }; });
    const cur = {}; let key = '';
    const spikeMat = new THREE.LineDashedMaterial({ color: COL.amber, dashSize: ext * .02, gapSize: ext * .015, transparent: true, opacity: .95 });
    const spikeL = new THREE.LineSegments(new THREE.BufferGeometry(), spikeMat); spikeL.visible = false; G.add(spikeL);
    const spikeLab = { x: label('', 'tick hot'), y: label('', 'tick hot'), z: label('', 'tick hot') }; Object.values(spikeLab).forEach((l) => { l.visible = false; G.add(l); });
    const foot = new THREE.Mesh(new THREE.RingGeometry(ext * .012, ext * .02, 20), new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide })); foot.visible = false; G.add(foot);
    let lastSpike = null;
    function place() {
      const sx = Math.sign(cur.fx - cx) || 1, sz = Math.sign(cur.fz - cz) || 1, sy = cur.by === y0 ? -1 : 1;
      edges.x.geometry.setFromPoints([new THREE.Vector3(x0, cur.by, cur.fz), new THREE.Vector3(x1, cur.by, cur.fz)]);
      edges.z.geometry.setFromPoints([new THREE.Vector3(cur.fx, cur.by, z0), new THREE.Vector3(cur.fx, cur.by, z1)]);
      const yx = spec.yOpp ? cur.bx : cur.fx, yz = spec.yOpp ? cur.fz : cur.bz, syx = Math.sign(yx - cx) || 1;
      edges.y.geometry.setFromPoints([new THREE.Vector3(yx, y0, yz), new THREE.Vector3(yx, y1, yz)]);
      if (labs.x) { labs.x.ticks.forEach(([pp, l]) => l.position.set(pp, cur.by + sy * off * .6, cur.fz + sz * off)); if (labs.x.title) labs.x.title.position.set(cx, cur.by + sy * off, cur.fz + sz * offT); }
      if (labs.z) { labs.z.ticks.forEach(([pp, l]) => l.position.set(cur.fx + sx * off, cur.by + sy * off * .6, pp)); if (labs.z.title) labs.z.title.position.set(cur.fx + sx * offT, cur.by + sy * off, cz); }
      if (labs.y) { labs.y.ticks.forEach(([pp, l]) => l.position.set(yx + syx * off, pp, yz)); if (labs.y.title) labs.y.title.position.set(yx + syx * off * .4, y1 + (y1 - y0) * .1, yz); }
      Object.keys(faces).forEach((k) => { const on = k === 'x' + cur.bx || k === 'y' + cur.by || k === 'z' + cur.bz; faces[k].forEach((o) => { o.visible = on; }); });
      if (lastSpike) api.spike(lastSpike.p, lastSpike.t);
      if (api.onChange) api.onChange();
    }
    const api = {
      edges, cur,
      update(cam) { const bx = cam.x > cx ? x0 : x1, bz = cam.z > cz ? z0 : z1, by = cam.y > cy ? y0 : y1, k_ = bx + '|' + by + '|' + bz; if (k_ === key) return; key = k_; Object.assign(cur, { bx, by, bz, fx: bx === x0 ? x1 : x0, fz: bz === z0 ? z1 : z0 }); place(); },
      // p: point in the scene; t: {x, y, z} value texts (any can be empty)
      spike(p, t) {
        lastSpike = p ? { p, t } : null; spikeL.visible = foot.visible = !!p; Object.values(spikeLab).forEach((l) => { l.visible = !!p; }); if (!p || cur.bx == null) return;
        const sx = Math.sign(cur.fx - cx) || 1, sz = Math.sign(cur.fz - cz) || 1, sy = cur.by === y0 ? -1 : 1;
        const P_ = (a, b_) => [new THREE.Vector3(...a), new THREE.Vector3(...b_)], v3 = [];
        v3.push(...P_(p, [p[0], cur.by, p[2]]), ...P_([p[0], cur.by, p[2]], [p[0], cur.by, cur.fz]), ...P_([p[0], cur.by, p[2]], [cur.fx, cur.by, p[2]]), ...P_(p, [cur.bx, p[1], p[2]]), ...P_(p, [p[0], p[1], cur.bz]), ...P_([p[0], p[1], cur.bz], [cur.fx, p[1], cur.bz]));
        spikeL.geometry.setFromPoints(v3); spikeL.computeLineDistances(); foot.position.set(p[0], cur.by + .002 * sy * -1, p[2]); foot.rotation.set(-Math.PI / 2, 0, 0);
        spikeLab.x.element.textContent = t.x || ''; spikeLab.x.position.set(p[0], cur.by + sy * off * .6, cur.fz + sz * off * 2.1);
        spikeLab.z.element.textContent = t.z || ''; spikeLab.z.position.set(cur.fx + sx * off * 2.6, cur.by + sy * off * .6, p[2]);
        const yx = spec.yOpp ? cur.bx : cur.fx, yz = spec.yOpp ? cur.fz : cur.bz; spikeLab.y.element.textContent = t.y || ''; spikeLab.y.position.set(yx + (Math.sign(yx - cx) || 1) * off * 2.6, p[1], yz);
      },
      dispose() { sc.remove(G); }
    };
    return api;
  }
  const axTicks = (k, lo, hi, mapFn, n) => tickVals(k, lo, hi, n).map((x) => [mapFn(x), tickText(k, x)]);

  function gradientLegend(title, lo, hi, better) {
    const g = better === 1 ? [COL.red, COL.mid, COL.green] : better === -1 ? [COL.green, COL.mid, COL.red] : [COL.violet, COL.cyan];
    return h('div', { class: 'hud-leg' }, [h('div', { class: 'gt' }, [title]), h('div', { class: 'grad', style: 'background:linear-gradient(90deg,' + g.join(',') + ')' }), h('div', { class: 'ends' }, [h('span', {}, [lo]), h('span', {}, [hi])])]);
  }
  // a labelled slider for the Try it panels
  function slider(title, min, max, step, val, fmt, onInput, note) {
    const inp = h('input', { type: 'range', min: String(min), max: String(max), step: String(step), value: String(val), 'aria-label': title });
    const out = h('span', { class: 'sv' }, [fmt(val)]);
    const row = h('label', { class: 'hud-sl' }, [h('span', { class: 'st' }, [title]), out, inp, note ? h('span', { class: 'sn' }, [note]) : null]);
    inp.addEventListener('input', () => { out.textContent = fmt(+inp.value); onInput(+inp.value); });
    row.set = (x) => { inp.value = String(x); out.textContent = fmt(+inp.value); }; row.inp = inp; return row;
  }
  function chips(items, onPick, cur) {
    const box = h('div', { class: 'hud-chips' }); const bs = items.map(([id, t]) => { const b = h('button', { class: 'hud-chip' + (id === cur ? ' on' : ''), type: 'button' }, [t]); b.addEventListener('click', () => { bs.forEach((x) => x.classList.remove('on')); b.classList.add('on'); onPick(id); }); box.appendChild(b); return b; });
    box.select = (id) => { items.forEach(([iid], i) => bs[i].classList.toggle('on', iid === id)); }; return box;
  }
  const levelOf = (r) => (r >= 60 ? 'go' : r >= 40 ? 'steady' : 'recover');
  const readWord = (r) => (r == null ? 'not available' : r >= 65 ? 'clearly better than a normal night for you' : r >= 55 ? 'a bit better than normal' : r >= 45 ? 'about normal' : r >= 35 ? 'a bit worse than normal' : 'clearly worse than normal');
  const say = (k, v) => fmtV(k, v).replace(/ ms$/, ' milliseconds').replace(/ bpm$/, ' beats per minute').replace(/(\d+)h (\d+)m/, '$1 hours $2 minutes').replace(/ pts$/, ' points').replace(/ kg$/, ' kilos');
  // ---- percentile-based axis range, so one odd day does not squash everything
  function axisRange(vals) { const lo = quantile(vals, .02), hi = quantile(vals, .98); return lo === hi ? [lo - 1, hi + 1] : [lo, hi]; }
  function rows(keys, lagMap) {
    const S = H.S, out = []; S.dates.forEach((d, i) => { const r = { d, i }; let ok = true; keys.forEach((k) => { const lag = lagMap && lagMap[k] || 0, dd = S.dates[i + lag], v = dd ? S.D[dd][k] : null; if (!num(v)) ok = false; r[k] = v; }); if (ok) out.push(r); });
    return out;
  }

  // ---- 1. Readiness core
  function viewCore(host, A) {
    // flat concentric rings (like activity rings), each starting at 12 o'clock and going clockwise, with a 0-100 scale
    const v = makeView(host, { cam: [0, -.9, 7.6], fov: 40, minD: 3, maxD: 16, spin: false, fog: .01, target: [0, 0, 0], narrow: 1 }), sc = v.scene;
    const T = A.T, defs = [['readiness', 'READINESS', A.readiness, 1.15, LEVEL_COL[A.level]], ['sleep_score', 'SLEEP', T.sleep_score, 1.6, COL.cyan], ['recovery_index', 'RECOVERY', T.recovery_index, 2.05, COL.mid], ['movement_index', 'MOVEMENT', T.movement_index, 2.5, COL.violet]];
    const W_ = .26, rings = [], tilt = new THREE.Group(); tilt.rotation.x = -.22; sc.add(tilt);
    const angOf = (f) => Math.PI / 2 - f * Math.PI * 2; // 0 at 12 o'clock, clockwise
    function setArc(R, val) {
      [R.arc, R.cap].forEach((o) => { if (o) { R.g.remove(o); o.geometry && o.geometry.dispose(); o.material.dispose(); } }); R.arc = R.cap = null;
      if (!num(val)) return; const f = clamp(val, 0, 100) / 100, th = Math.max(.001, Math.PI * 2 * f);
      R.arc = new THREE.Mesh(new THREE.RingGeometry(R.r - W_ / 2, R.r + W_ / 2, 160, 1, angOf(f), th), new THREE.MeshBasicMaterial({ color: R.color, side: THREE.DoubleSide })); R.arc.position.z = .002; R.g.add(R.arc);
      R.cap = new THREE.Mesh(new THREE.CircleGeometry(W_ / 2, 24), new THREE.MeshBasicMaterial({ color: R.color })); const a_ = angOf(f); R.cap.position.set(Math.cos(a_) * R.r, Math.sin(a_) * R.r, .003); R.g.add(R.cap);
    }
    defs.forEach(([k, name, val, r, color], i) => {
      const g = new THREE.Group(); tilt.add(g);
      g.add(new THREE.Mesh(new THREE.RingGeometry(r - W_ / 2, r + W_ / 2, 160), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: LIGHT ? .16 : .2, side: THREE.DoubleSide })));
      const R = { g, r, color, name }; setArc(R, val); rings.push(R);
      // name and value at the start of each ring, to the left of 12 o'clock, so nothing sits on the arcs
      const lab = label(name.charAt(0) + name.slice(1).toLowerCase() + '  ' + (num(val) ? Math.round(val) : '-'), 'ringlab'); lab.position.set(-.08, r, .01); lab.element.style.color = color; g.add(lab); R.lab = lab;
    });
    // scale: ticks every 10, numbered every 25, just outside the outer ring
    const R4 = 2.5 + W_ / 2 + .06, tk = [];
    for (let q = 0; q < 100; q += 5) { const a_ = angOf(q / 100), long_ = q % 25 === 0; tk.push(new THREE.Vector3(Math.cos(a_) * R4, Math.sin(a_) * R4, 0), new THREE.Vector3(Math.cos(a_) * (R4 + (long_ ? .2 : .1)), Math.sin(a_) * (R4 + (long_ ? .2 : .1)), 0)); if (long_) { const l = label(String(q === 0 ? '0 / 100' : q), 'tick'); l.position.set(Math.cos(a_) * (R4 + .45), Math.sin(a_) * (R4 + .45), 0); tilt.add(l); } }
    tilt.add(new THREE.LineSegments(new THREE.BufferGeometry().setFromPoints(tk), new THREE.LineBasicMaterial({ color: COL.soft, transparent: true, opacity: .7 })));
    const big = label(A.readiness == null ? '--' : String(A.readiness), 'core-num'); big.position.set(0, .08, .01); tilt.add(big);
    const bigSub = label('readiness', 'core-sub'); bigSub.position.set(0, -.42, .01); tilt.add(bigSub);
    const sub = { element: {} };
    let hl = -1, hlT = 0;
    v.pulse = (i) => { hl = i; hlT = performance.now() / 1000; };
    v.tick = (t) => { rings.forEach((R, i) => { const on = i === hl && t - hlT < 6, dim = hl >= 0 && t - hlT < 6 && !on; if (R.arc) { R.arc.material.transparent = true; R.arc.material.opacity = dim ? .25 : 1; } if (R.cap) { R.cap.material.transparent = true; R.cap.material.opacity = dim ? .25 : 1; } R.lab.element.style.opacity = dim ? .35 : 1; const k = on ? 1 + .04 * Math.abs(Math.sin((t - hlT) * 4)) : 1; R.g.scale.set(k, k, 1); }); };
    v.freeze = () => {};
    // ring key beside the graphic, instead of labels floating over the rings
    const key = h('div', { class: 'hud-leg' }, [h('div', { class: 'gt' }, ['Rings, inside to outside (score out of 100)'])]);
    defs.forEach(([k, name, val], i) => { const sw = h('i', { style: 'background:' + rings[i].color }), vv = h('span', { class: 'rv' }, [num(val) ? String(Math.round(val)) : '-']); key.appendChild(h('div', { style: 'margin:4px 0' }, [sw, name.charAt(0) + name.slice(1).toLowerCase(), vv])); rings[i].sw = sw; rings[i].vv = vv; });
    v.legendEl = key;
    v.setReadiness = (r) => { const lvl = levelOf(r), col = LEVEL_COL[lvl], R = rings[0]; R.color = col; setArc(R, r); R.vv.textContent = String(Math.round(r)); R.sw.style.background = col; big.element.textContent = String(Math.round(r));
      R.lab.element.textContent = 'Readiness  ' + Math.round(r); R.lab.element.style.color = col; };
    v.read.textContent = 'Night of ' + H.fmtDay(A.day);
    const r0 = A.readiness, strongest = A.comps.slice().sort((a_, b_) => Math.abs(b_.z) - Math.abs(a_.z))[0];
    v.takeaway = [['Readiness ' + (r0 == null ? '-' : r0) + ': ', readWord(r0) + '.'], strongest ? ['Biggest factor: ', strongest.label + ' at ' + fmtV(strongest.k, strongest.v) + ' against your normal of ' + fmtV(strongest.k, strongest.mu) + '.'] : null].filter(Boolean);
    v.how = ['The number in the middle is readiness: 50 means last night was a normal night for you. Above 60 is a good night, below 40 a poor one.',
      'Each ring starts at 12 o\u2019clock and runs clockwise; read it against the 0 to 100 scale round the outside. From the inside out: readiness, sleep score, recovery and movement. Each ring\u2019s name and value are written at its start.',
      'Readiness is built from four measures, each compared with your own last 30 days: HRV (40%), resting heart rate (30%), sleep time (15%) and sleep score (15%).'];

    // ---- Try it: what-if sliders recompute readiness live
    const state = {}; A.comps.forEach((c) => { state[c.k] = c.v; });
    const out = h('div', { class: 'hud-tryout' }), sl = {};
    function recompute() {
      let wz = 0, ws = 0; const bits = [];
      A.comps.forEach((c) => { const z = clamp((state[c.k] - c.mu) / c.sg, -3, 3) * c.dir; wz += c.w * z; ws += c.w; bits.push([c, z]); });
      if (!ws) return; const r = clamp(Math.round(50 + 15 * wz / ws), 0, 100); v.setReadiness(r);
      out.innerHTML = ''; out.appendChild(h('div', { class: 'big ' + levelOf(r) }, ['Readiness ' + r])); out.appendChild(h('div', {}, [readWord(r).charAt(0).toUpperCase() + readWord(r).slice(1) + '.']));
      const ul_ = h('div', { class: 'contrib' }); bits.forEach(([c, z]) => { const pts = 15 * c.w * z / ws; ul_.appendChild(h('span', { class: pts >= .5 ? 'up' : pts <= -.5 ? 'dn' : '' }, [c.label + ' ' + (pts >= 0 ? '+' : '') + Math.round(pts)])); }); out.appendChild(ul_);
      v.cur = r; return r;
    }
    const tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it: change last night']), h('p', { class: 'hint' }, ['Each slider starts at last night’s value, with your normal written underneath. Drag one to see how that measure moves readiness and the inner ring.'])]);
    A.comps.forEach((c) => { const step = c.k === 'total_sleep_min' ? 5 : 1, lo = Math.floor((c.mu - 3 * c.sg) / step) * step, hi = Math.ceil((c.mu + 3 * c.sg) / step) * step;
      sl[c.k] = slider(c.label, Math.max(0, lo), hi, step, c.v, (x) => fmtV(c.k, x), (x) => { state[c.k] = x; recompute(); }, 'normal ' + fmtV(c.k, c.mu) + (c.dir < 0 ? ', lower is better' : ', higher is better')); tryEl.appendChild(sl[c.k]); });
    tryEl.appendChild(out);
    const resetB = h('button', { class: 'hud-btn', type: 'button' }, ['Back to last night']); resetB.addEventListener('click', () => { A.comps.forEach((c) => { state[c.k] = c.v; sl[c.k].set(c.v); }); recompute(); }); tryEl.appendChild(resetB);
    v.tryEl = tryEl; if (A.comps.length) recompute();
    v.setInput = (k, x) => { state[k] = x; if (sl[k]) sl[k].set(x); return recompute(); };
    v.animInput = (k, to, ms, done) => { const from = state[k], c = A.comps.find((q) => q.k === k), step = k === 'total_sleep_min' ? 5 : 1; v.animate(ms, (e) => v.setInput(k, Math.round((from + (to - from) * e) / step) * step), done); };

    // ---- walkthrough
    const hrv = A.comps.find((c) => c.k === 'avg_hrv');
    v.focusSlider = (k) => { Object.keys(sl).forEach((q) => sl[q].classList.toggle('focus', q === k)); };
    v.tourEnd = () => { v.focusSlider(null); A.comps.forEach((c) => { state[c.k] = c.v; sl[c.k].set(c.v); }); if (A.comps.length) recompute(); v.pulse(-1); };
    const pct = (w) => Math.round(w * 100);
    const dirText = (c) => { const z = (c.v - c.mu) / c.sg; if (Math.abs(z) < .15) return 'That is about normal, so the score will barely move.'; const up = z * c.dir > 0; return (c.dir < 0 ? 'For this one, lower is better. ' : '') + (c.v > c.mu ? 'It was higher than normal' : 'It was lower than normal') + ', so the score will go ' + (up ? 'up.' : 'down.'); };
    v.tour = () => {
      const st = [], order = A.comps.slice().sort((x, y) => y.w - x.w);
      st.push({ say: 'Readiness combines four measures from last night, each compared with your own last thirty days. Let’s build today’s score one measure at a time.',
        go: () => { v.freeze(false); v.pulse(-1); v.focusSlider(null); A.comps.forEach((c) => v.setInput(c.k, c.v)); v.fly([0, -.9, 7.6], [0, 0, 0], 1200); }, min: 4000 });
      st.push({ say: 'First, imagine every measure was exactly your normal. Then readiness would be fifty, right in the middle. Watch the number reset.',
        go: () => { v.fly([0, -.5, 5.2], [0, 0, 0], 1400); }, after: (next) => { let left = order.length; order.forEach((c) => v.animInput(c.k, c.mu, 1800, () => { if (--left === 0) next(); })); }, min: 4000 });
      order.forEach((c, i) => {
        st.push({ say: () => (i ? 'Readiness is now ' + v.cur + '. ' : 'Readiness is now ' + v.cur + '. ') + (i ? 'Next, ' : 'First, ') + lowerFirst(c.label) + ', which counts for ' + pct(c.w) + ' percent. Your normal is ' + say(c.k, c.mu) + ', and last night it was ' + say(c.k, c.v) + '. ' + dirText(c) + ' Watch the slider and the score.',
          go: () => { v.focusSlider(c.k); order.forEach((q, j) => { if (j < i) v.setInput(q.k, q.v); else if (j > i) v.setInput(q.k, q.mu); }); v.setInput(c.k, c.mu); },
          after: (next) => setTimeout(() => v.animInput(c.k, c.v, 3200, next), 2500), min: 7000 });
      });
      st.push({ say: () => 'With all four set to last night, readiness is ' + v.cur + ', today’s score. ' + (levelOf(v.cur) === 'go' ? 'Sixty or more is a green light for a normal or harder session.' : levelOf(v.cur) === 'steady' ? 'Between forty and sixty means train, but hold the intensity steady.' : 'Below forty suggests a recovery day.'),
        go: () => { v.focusSlider(null); }, min: 4500 });
      st.push({ say: 'The rings show this score and three others out of one hundred. Each starts at twelve o\u2019clock and runs clockwise; a full circle would be one hundred. The scale round the outside marks every twenty five.', go: () => { v.freeze(true); v.fly([1.2, -1.2, 7], [0, 0, 0], 1600); }, min: 4000 });
      defs.forEach(([k, name, val], i) => { if (!num(val)) return; st.push({ say: ['The inner ring is readiness, ' + Math.round(val) + '.', 'Next out is your Ultrahuman sleep score, ' + Math.round(val) + '.', 'Then recovery, ' + Math.round(val) + '.', 'The outer ring is movement, ' + Math.round(val) + '.'][i], go: () => v.pulse(i), min: 2600 }); });
      if (hrv) {
        const low = Math.round(hrv.mu - 2 * hrv.sg), high = Math.round(hrv.mu + 1.5 * hrv.sg);
        st.push({ say: 'One last experiment. HRV moves readiness most. Watch what happens if it drops to ' + low + '.', go: () => { v.pulse(-1); v.freeze(false); v.fly([0, -.9, 7.6], [0, 0, 0], 1200); v.focusSlider('avg_hrv'); }, after: (next) => v.animInput('avg_hrv', low, 3200, next), min: 4500 });
        st.push({ say: () => 'Readiness falls to ' + v.cur + '. Now up to ' + high + '.', after: (next) => v.animInput('avg_hrv', high, 3200, next), min: 4000 });
        st.push({ say: () => 'Now it reaches ' + v.cur + '. That is how much one night of HRV can move the score. Back to last night.', after: (next) => v.animInput('avg_hrv', hrv.v, 1600, next) });
      }
      st.push({ say: 'Use the sliders in the Try it panel to change any of the four measures yourself.', go: () => v.focusSlider(null) });
      return st;
    };
  }

  // ---- 2. Day cloud
  const CLOUD_KEYS = ['away', 'over_pint', 'pints', 'stress', 'active_min', 'run_km', 'lift_sets', 'avg_hrv', 'sleep_rhr', 'sleep_score', 'recovery_index', 'total_sleep_min', 'deep_min', 'bedtime', 'steps', 'load', 'load_7d', 'active_min_7d', 'lift_sets_7d', 'pints_7d', 'over_pint_7d', 'temp_dev_c', 'mood', 'stress', 'energy'];
  const CL = { x: 'bedtime', y: 'steps', z: 'total_sleep_min', c: 'recovery_index', range: 365, auto: true };
  function viewCloud(host, A) {
    const v = makeView(host, { cam: [3.3, 2.3, 3.9], spinSpeed: .45, pickR: .12, minD: 2 }), sc = v.scene;
    const lagMap = {}; [CL.x, CL.y, CL.z, CL.c].forEach((k) => { lagMap[k] = -lagOf(k); });
    let data = rows([CL.x, CL.y, CL.z, CL.c], lagMap); const lastN = H.dayNum(A.day);
    if (CL.range) data = data.filter((r) => H.dayNum(r.d) > lastN - CL.range);
    if (data.length < 10) { v.read.textContent = 'Not enough days with all four measures. Pick other axes.'; return; }
    const R = {}; [CL.x, CL.y, CL.z, CL.c].forEach((k) => { R[k] = axisRange(data.map((r) => r[k])); });
    const map = (k, val) => clamp((val - R[k][0]) / (R[k][1] - R[k][0]), -0.05, 1.05) * 3 - 1.5;
    const n = data.length, pos = new Float32Array(n * 3), colr = new Float32Array(n * 3), better = H.MK[CL.c].better || 0;
    data.forEach((r, i) => { pos.set([map(CL.x, r[CL.x]), map(CL.y, r[CL.y]), map(CL.z, r[CL.z])], i * 3); const c = scaleColor((r[CL.c] - R[CL.c][0]) / (R[CL.c][1] - R[CL.c][0]), better); colr.set([c.r, c.g, c.b], i * 3); });
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(colr, 3));
    const colr0 = colr.slice();
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: LIGHT ? .16 : .13, vertexColors: true, map: dotTexture(), transparent: true, depthWrite: false, blending: BLEND })); sc.add(pts);
    // drop lines to the floor for the last 14 days, and a trail joining them
    const recent = data.filter((r) => H.dayNum(r.d) > lastN - 14), trail = [], extras = new THREE.Group(); sc.add(extras);
    recent.forEach((r) => { const p = [map(CL.x, r[CL.x]), map(CL.y, r[CL.y]), map(CL.z, r[CL.z])]; trail.push(p); });
    
    const last = data[data.length - 1], lp = [map(CL.x, last[CL.x]), map(CL.y, last[CL.y]), map(CL.z, last[CL.z])];
    const halo = new THREE.Mesh(new THREE.RingGeometry(.075, .1, 32), new THREE.MeshBasicMaterial({ color: COL.ink, side: THREE.DoubleSide, transparent: true })); halo.position.set(...lp); extras.add(halo);
    const tl = label('LATEST ' + H.fmtShort(H.dayNum(last.d)), 'small hot'); tl.position.set(lp[0], lp[1] + .28, lp[2]);
    // axes box
    const b = 1.5, tkC = (k) => axTicks(k, R[k][0], R[k][1], (x_) => map(k, x_));
    const A3 = makeAxes(sc, { x: [-b, b], y: [-b, b], z: [-b, b] }, { x: { ticks: tkC(CL.x), title: axisName(CL.x) }, y: { ticks: tkC(CL.y), title: axisName(CL.y) }, z: { ticks: tkC(CL.z), title: axisName(CL.z) } });
    const axL = [A3.edges.x, A3.edges.y, A3.edges.z]; v.axes = A3;
    const sel = new THREE.Mesh(new THREE.RingGeometry(.13, .17, 32), new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide, transparent: true, opacity: 0 })); sc.add(sel);
    const info = (r) => H.fmtDay(r.d) + '  ' + [CL.x, CL.y, CL.z, CL.c].map((k) => H.MK[k].l + ' ' + fmtV(k, r[k])).join(' · ');
    v.read.textContent = n + ' days. Small ring = latest day. ' + (coarse ? 'Tap a dot for that day.' : 'Hover a dot for that day.');
    // what separates the best days from the worst, by the colour measure
    const cv = data.map((r) => r[CL.c]), lo3 = quantile(cv, 1 / 3), hi3 = quantile(cv, 2 / 3), neutral = !better;
    const top = data.filter((r) => (better === -1 ? r[CL.c] <= lo3 : r[CL.c] >= hi3)), bot = data.filter((r) => (better === -1 ? r[CL.c] >= hi3 : r[CL.c] <= lo3));
    const cn = lowerFirst(H.MK[CL.c].l), good = neutral ? 'high-' + cn + ' days (cyan)' : 'best ' + cn + ' days (green)', bad = neutral ? 'low-' + cn + ' days (violet)' : 'worst (red)';
    const axes = [CL.x, CL.y, CL.z].filter((k, i, a) => k !== CL.c && a.indexOf(k) === i).map((k) => { const all = data.map((r) => r[k]), s_ = Math.sqrt(variance(all, mean(all))) || 1, avg = BIN[k] ? mean : median, m1 = avg(top.map((r) => r[k])), m0 = avg(bot.map((r) => r[k])); return { k, m1, m0, e: (m1 - m0) / s_ }; }).sort((a, b) => Math.abs(b.e) - Math.abs(a.e));
    v.takeaway = [];
    if (axes.length && top.length >= 5 && bot.length >= 5) {
      const a0 = axes[0];
      v.takeaway.push(Math.abs(a0.e) >= .3 ? ['Clearest difference: ', H.MK[a0.k].l + ' is typically ' + fmtV(a0.k, a0.m1) + ' on your ' + good + ', against ' + fmtV(a0.k, a0.m0) + ' on your ' + bad + '.'] : ['No clear split: ', 'none of these measures differs much between your ' + good + ' and ' + bad + '. Try other measures.']);
      axes.slice(Math.abs(a0.e) >= .3 ? 1 : 0).forEach((a) => v.takeaway.push([H.MK[a.k].l + ': ', fmtV(a.k, a.m1) + ' against ' + fmtV(a.k, a.m0) + (Math.abs(a.e) < .3 ? ' (little difference).' : '.')]));
    }
    if (CL.auto && LK && LK.M[CL.x]) { const rs = [CL.x, CL.y, CL.z].map((k) => LK.M[k] && LK.M[k][CL.c]).filter(Boolean); v.takeaway.unshift(['Picked for you: ', 'of everything tracked, these three have the strongest links with ' + cn + ' in your data (strength ' + rs.map((e) => Math.abs(e.rho).toFixed(2)).join(', ') + '). Each dot is a night, with the day before\u2019s inputs.']); }
    v.takeaway.push(['Latest day: ', H.fmtShort(H.dayNum(last.d)) + ', ' + cn + ' ' + fmtV(CL.c, last[CL.c]) + (last[CL.c] >= hi3 ? ' (top third of days).' : last[CL.c] <= lo3 ? ' (bottom third of days).' : ' (middle third).')]);
    v.legendEl = gradientLegend(H.MK[CL.c].l, fmtV(CL.c, R[CL.c][0]), fmtV(CL.c, R[CL.c][1]), better);
    v.how = ['Every dot is one day from the last ' + (CL.range ? (CL.range === 365 ? 'year' : Math.round(CL.range / 30) + ' months') : 'all your data') + '.',
      'Three positions, like a room: left to right is ' + lowerFirst(H.MK[CL.x].l) + ', floor to ceiling is ' + lowerFirst(H.MK[CL.y].l) + ', front to back is ' + lowerFirst(H.MK[CL.z].l) + '. The numbered scales along the edges give each measure\u2019s values.',
      'Colour is ' + lowerFirst(H.MK[CL.c].l) + (neutral ? ': violet low, cyan high.' : ': green good, red poor.') + ' Look for where the green and red dots gather apart: that is what your good and bad days differ on.',
      'Behind the dots are three walls with a grid and number scales. Each wall also shows the dots\u2019 shadows, so you can read any wall as an ordinary flat chart of the two measures along it.',
      'The two large rings mark a typical best day and a typical worst day (the middle of each group). The gap between them is what separates good days from bad. Hover or tap any dot and dashed lines drop to each wall with its exact values.',
      'The small ring is the latest day. Drag to turn the cloud, scroll to zoom. The walls and scales swap sides as you turn so they stay behind the dots.'];
    // ---- interactive: filter by colour group, flatten to a 2D view, pulse an axis
    const grp = data.map((r) => (top.indexOf(r) >= 0 ? 1 : bot.indexOf(r) >= 0 ? -1 : 0));
    let filt = 'split', shadowsOn = true;
    const visF = new Float32Array(n).fill(1);
    const pos0 = pos.slice(), bgC = new THREE.Color(COL.bg);
    const paint = () => { const ca = g.attributes.color, pa = g.attributes.position; for (let i = 0; i < n; i++) { const keep = filt === 'all' || (filt === 'best' && grp[i] === 1) || (filt === 'worst' && grp[i] === -1) || (filt === 'split' && grp[i] !== 0), f = keep ? 1 : (filt === 'split' ? .3 : .1);
      for (let j = 0; j < 3; j++) { ca.array[i * 3 + j] = bgC.toArray()[j] + (colr0[i * 3 + j] - bgC.toArray()[j]) * f; pa.array[i * 3 + j] = visF[i] ? pos0[i * 3 + j] : (j === 1 ? -999 : 0); } } ca.needsUpdate = true; pa.needsUpdate = true; updShadows(); };
    // shadows: every dot projected flat onto each of the three walls, so each wall reads as an ordinary 2D scatter
    const shadows = ['x', 'y', 'z'].map((ax) => { const g2 = new THREE.BufferGeometry(); g2.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3)); g2.setAttribute('color', g.attributes.color); const p2 = new THREE.Points(g2, new THREE.PointsMaterial({ size: .075, vertexColors: true, map: dotTexture(), transparent: true, opacity: LIGHT ? .6 : .5, depthWrite: false })); p2.ax = ax; sc.add(p2); return p2; });
    function updShadows() { const c_ = A3.cur; if (c_.bx == null) return; const pa = g.attributes.position.array, inset = .012;
      shadows.forEach((p2) => { p2.visible = shadowsOn; const arr = p2.geometry.attributes.position.array, ax = p2.ax, wallV = ax === 'x' ? c_.bx + Math.sign(-c_.bx) * inset : ax === 'y' ? c_.by + Math.sign(-c_.by) * inset : c_.bz + Math.sign(-c_.bz) * inset, j = ax === 'x' ? 0 : ax === 'y' ? 1 : 2;
        for (let i = 0; i < n; i++) { if (!visF[i]) { arr[i * 3] = 0; arr[i * 3 + 1] = -999; arr[i * 3 + 2] = 0; continue; } arr[i * 3] = pa[i * 3]; arr[i * 3 + 1] = pa[i * 3 + 1]; arr[i * 3 + 2] = pa[i * 3 + 2]; arr[i * 3 + j] = wallV; }
        p2.geometry.attributes.position.needsUpdate = true; p2.geometry.attributes.color.needsUpdate = true; }); }
    A3.onChange = updShadows;
    v.setShadows = (on) => { shadowsOn = on; updShadows(); if (v.schips) v.schips.select(on ? 'on' : 'off'); };
    v.setFilter = (mode) => { filt = mode; paint(); if (v.fchips) v.fchips.select(mode); if (typeof showCentres === 'function') showCentres(mode !== 'all'); };
    const NF = (host.clientWidth || 600) < 600 ? 1.4 : 1, LOOK = { iso: [[3.3 * NF, 2.3 * NF, 3.9 * NF], [0, 0, 0]], front: [[0, 0, 5.6 * NF], [0, 0, 0]], side: [[5.6 * NF, 0, 0], [0, 0, 0]], top: [[0, 5.6 * NF, .01], [0, 0, 0]] };
    v.look = (w) => { v.fly(LOOK[w][0], LOOK[w][1], 1300); if (v.lchips) v.lchips.select(w); };
    let hlAx = -1, hlT = 0; v.pulseAxis = (i) => { hlAx = i; hlT = performance.now() / 1000; };
    const xi = { [CL.x]: 0, [CL.y]: 1, [CL.z]: 2 };
    const nx = axisName(CL.x), ny = axisName(CL.y), nz = axisName(CL.z);
    v.fchips = chips([['all', 'All days'], ['best', neutral ? 'High ' + cn : 'Best third'], ['worst', neutral ? 'Low ' + cn : 'Worst third'], ['split', 'Best vs worst']], (m) => v.setFilter(m), 'split');
    v.schips = chips([['on', 'On'], ['off', 'Off']], (x_) => v.setShadows(x_ === 'on'), 'on');
    v.lchips = chips([['iso', '3D'], ['front', nx + ' × ' + ny], ['side', nz + ' × ' + ny], ['top', nx + ' × ' + nz]], (w) => v.look(w), 'iso');
    v.tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it']), h('p', { class: 'hint' }, ['Show only some days, or look straight along one axis to flatten the cloud into an ordinary 2D chart of the other two.']), h('div', { class: 'st' }, ['Show']), v.fchips, h('div', { class: 'st' }, ['Shadows on the walls']), v.schips, h('div', { class: 'st' }, ['Look along (flat view)']), v.lchips]);
    const lookFor = (k) => (k === CL.z ? 'side' : 'front');
    // ---- lesson: build the chart from one day, then a few, then the year
    const L = new THREE.Group(); L.visible = false; sc.add(L);
    const dBall = new THREE.Mesh(new THREE.SphereGeometry(.075, 24, 14), new THREE.MeshBasicMaterial({ color: COL.ink })), dGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: COL.ink, transparent: true, depthWrite: false, blending: BLEND })); dGlow.scale.set(.55, .55, 1); L.add(dBall, dGlow);
    const gLine = (c) => { const l = new THREE.Line(lineGeo([[0, 0, 0], [0, 0, 0]]), new THREE.LineDashedMaterial({ color: c, dashSize: .06, gapSize: .05, transparent: true, opacity: .9 })); L.add(l); return l; };
    const gDrop = gLine(COL.amber), gBack = gLine(COL.amber), gSide = gLine(COL.amber);
    const tX = label('', 'tick hot'), tY = label('', 'tick hot'), tZ = label('', 'tick hot'), tCard = label('', 'card'); L.add(tX, tY, tZ, tCard); tX.visible = tY.visible = tZ.visible = false;
    const setLine = (l, a_, b_) => { l.geometry.setFromPoints([new THREE.Vector3(...a_), new THREE.Vector3(...b_)]); l.computeLineDistances(); };
    const D = { x: R[CL.x][0], y: R[CL.y][0], z: R[CL.z][0], c: null, shown: { x: false, y: false, z: false } };
    function placeDemo() {
      const px = map(CL.x, D.x), py = map(CL.y, D.y), pz = map(CL.z, D.z); dBall.position.set(px, py, pz); dGlow.position.set(px, py, pz);
      gDrop.visible = gBack.visible = gSide.visible = false; A3.spike([px, py, pz], { x: D.shown.x ? fmtV(CL.x, D.x) : '', y: D.shown.y ? fmtV(CL.y, D.y) : '', z: D.shown.z ? fmtV(CL.z, D.z) : '' });
      if (false) setLine(gDrop, [px, py, pz], [px, -b, pz]); setLine(gBack, [px, -b, pz], [px, -b, -b]); setLine(gSide, [px, py, pz], [-b, py, pz]);
      gDrop.visible = D.shown.y; gBack.visible = D.shown.z; gSide.visible = D.shown.y;
      if (false) tX.position.set(px, -b - .3, -b); tX.element.textContent = D.shown.x ? fmtV(CL.x, D.x) : ''; tY.position.set(-b - .35, py, pz); tY.element.textContent = D.shown.y ? fmtV(CL.y, D.y) : ''; tZ.position.set(px, -b - .18, pz); tZ.element.textContent = D.shown.z ? fmtV(CL.z, D.z) : '';
      if (D.c != null) { const c = scaleColor((D.c - R[CL.c][0]) / (R[CL.c][1] - R[CL.c][0]), better); dBall.material.color.copy(c); dGlow.material.color.copy(c); } else { dBall.material.color.set(COL.ink); dGlow.material.color.set(COL.ink); }
      tCard.position.set(px, py + .32, pz); }
    function demoStart(r) { D.x = R[CL.x][0]; D.y = R[CL.y][0]; D.z = R[CL.z][0]; D.c = null; D.shown = { x: false, y: false, z: false }; L.visible = true; tCard.element.textContent = H.fmtShort(H.dayNum(r.d)); placeDemo(); }
    const animDemo = (key, to, ms, done) => { const from = D[key]; D.shown[key] = true; v.animate(ms, (e) => { D[key] = from + (to - from) * e; placeDemo(); }, done); };
    const idxOf = (r) => data.indexOf(r);
    const setVis = (fn) => { for (let i = 0; i < n; i++) visF[i] = fn(i) ? 1 : 0; paint(); };
    // centre of the best and worst groups
    const ring = (c) => { const m = new THREE.Mesh(new THREE.TorusGeometry(.22, .025, 8, 48), new THREE.MeshBasicMaterial({ color: c, transparent: true })); m.visible = false; sc.add(m); return m; };
    const cTop = ring(neutral ? COL.cyan : COL.green), cBot = ring(neutral ? COL.violet : COL.red), cJoin = new THREE.Line(lineGeo([[0, 0, 0], [0, 0, 0]]), new THREE.LineDashedMaterial({ color: COL.ink, dashSize: .08, gapSize: .06 })); cJoin.visible = false; sc.add(cJoin);
    const centre = (G_) => [CL.x, CL.y, CL.z].map((k) => map(k, median(G_.map((r) => r[k]))));
    const cTopL = label(neutral ? 'High days: typical' : 'Best days: typical', 'small'), cBotL = label(neutral ? 'Low days: typical' : 'Worst days: typical', 'small'); cTopL.element.style.color = neutral ? COL.cyan : COL.green; cBotL.element.style.color = neutral ? COL.violet : COL.red; cTopL.visible = cBotL.visible = false; sc.add(cTopL, cBotL);
    const showCentres = (on) => { [cTop, cBot, cJoin, cTopL, cBotL].forEach((o) => { o.visible = on; }); if (!on || top.length < 3 || bot.length < 3) return; const a_ = centre(top), b_ = centre(bot); cTop.position.set(...a_); cBot.position.set(...b_); cTopL.position.set(a_[0], a_[1] + .34, a_[2]); cBotL.position.set(b_[0], b_[1] - .34, b_[2]); cJoin.geometry.setFromPoints([new THREE.Vector3(...a_), new THREE.Vector3(...b_)]); cJoin.computeLineDistances(); v.animate(900, (e) => { cTop.scale.setScalar(e); cBot.scale.setScalar(e); }); };
    v.tourEnd = () => { L.visible = false; A3.spike(null); visF.fill(1); v.setFilter('split'); v.setShadows(true); extras.visible = true; v.pulseAxis(-1); };
    v.setFilter('split');
    const pickRecent = (G_, not) => { for (let i = data.length - 1; i >= 0; i--) if (G_.indexOf(data[i]) >= 0 && not.indexOf(data[i]) < 0) return data[i]; return null; };
    v.tour = () => {
      const st = [], ex1 = last, ex2 = pickRecent(bot, [ex1]) || data[Math.floor(n / 2)], ex3 = pickRecent(top, [ex1, ex2]) || data[Math.floor(n / 3)], a0 = axes[0];
      const colourWord = (r) => (neutral ? (r[CL.c] >= hi3 ? 'cyan, a high value' : r[CL.c] <= lo3 ? 'violet, a low value' : 'in between') : (top.indexOf(r) >= 0 ? 'green, one of your best days' : bot.indexOf(r) >= 0 ? 'red, one of your worst days' : 'amber, an ordinary day'));
      const cnS = lowerFirst(H.MK[CL.c].l), xnS = lowerFirst(nx), ynS = lowerFirst(ny), znS = lowerFirst(nz);
      st.push({ say: 'Let’s build this chart from nothing, one day at a time. The white dot in the corner is about to become a single day: ' + H.fmtDay(ex1.d) + '.', go: () => { filt = 'all'; v.setShadows(false); setVis(() => false); extras.visible = false; showCentres(false); demoStart(ex1); v.fly(LOOK.front[0], LOOK.front[1], 1400); v.pulseAxis(-1); }, min: 3000 });
      st.push({ say: 'Left to right is ' + xnS + '. That day it was ' + say(CL.x, ex1[CL.x]) + ', so the dot slides right until it sits at ' + say(CL.x, ex1[CL.x]) + ' on the bottom edge.', go: () => { demoStart(ex1); v.pulseAxis(0); }, after: (next) => animDemo('x', ex1[CL.x], 3500, next), min: 4500 });
      st.push({ say: 'Up and down is ' + ynS + '. That day it was ' + say(CL.y, ex1[CL.y]) + ', so the dot rises to that height. The dashed line drops to the floor so you can see where it stands.', go: () => { D.x = ex1[CL.x]; D.shown.x = true; placeDemo(); v.pulseAxis(1); }, after: (next) => animDemo('y', ex1[CL.y], 3500, next), min: 4500 });
      st.push({ say: 'A flat chart only has room for two measures. To add a third, we turn it, so you can see depth.', go: () => { D.x = ex1[CL.x]; D.y = ex1[CL.y]; D.shown.x = D.shown.y = true; placeDemo(); v.pulseAxis(-1); v.fly(LOOK.iso[0], LOOK.iso[1], 2600); }, min: 3200 });
      st.push({ say: 'Front to back is ' + znS + '. That night it was ' + say(CL.z, ex1[CL.z]) + ', so the dot moves back to that depth. The line on the floor shows how far back it went.', go: () => { v.pulseAxis(2); }, after: (next) => animDemo('z', ex1[CL.z], 3500, next), min: 4500 });
      st.push({ say: 'The last measure is colour. ' + H.MK[CL.c].l + ' that day was ' + say(CL.c, ex1[CL.c]) + ', so the dot turns ' + colourWord(ex1) + '.', go: () => { D.x = ex1[CL.x]; D.y = ex1[CL.y]; D.z = ex1[CL.z]; D.shown = { x: true, y: true, z: true }; placeDemo(); v.pulseAxis(-1); }, after: (next) => { const to = ex1[CL.c], from = R[CL.c][0] + (R[CL.c][1] - R[CL.c][0]) / 2; v.animate(1600, (e) => { D.c = from + (to - from) * e; placeDemo(); }, next); }, min: 3000 });
      [ex2, ex3].forEach((ex, j) => st.push({ say: (j ? 'And one more: ' : 'That is one whole day. The same four steps place every other day. Here is ') + H.fmtDay(ex.d) + ': ' + xnS + ' ' + say(CL.x, ex[CL.x]) + ', ' + ynS + ' ' + say(CL.y, ex[CL.y]) + ', ' + znS + ' ' + say(CL.z, ex[CL.z]) + '. ' + H.MK[CL.c].l + ' ' + say(CL.c, ex[CL.c]) + ', so it is ' + colourWord(ex) + '.',
        go: () => { const keep = [ex1].concat(j ? [ex2] : []).map(idxOf); setVis((i) => keep.indexOf(i) >= 0); demoStart(ex); },
        after: (next) => { animDemo('x', ex[CL.x], 1800); animDemo('y', ex[CL.y], 1800); animDemo('z', ex[CL.z], 1800, () => { const to = ex[CL.c]; v.animate(900, (e) => { D.c = R[CL.c][0] + (to - R[CL.c][0]) * e; placeDemo(); }, next); }); }, min: 5000 }));
      st.push({ say: 'Every other day is placed in exactly the same way. Here they come, oldest first, a week at a time.', go: () => { L.visible = false; const keep = [ex1, ex2, ex3].map(idxOf); setVis((i) => keep.indexOf(i) >= 0); },
        after: (next) => { const keep = [ex1, ex2, ex3].map(idxOf); v.animate(9000, (e) => { const upto = Math.floor(e * n); setVis((i) => i < upto || keep.indexOf(i) >= 0); }, next); }, min: 9500 });
      st.push({ say: 'Now there are ' + n + ' dots, one for each day. A crowd like this is hard to read in 3D, so here are two ways in.', go: () => { setVis(() => true); extras.visible = false; v.look('iso'); } });
      st.push({ say: 'First, shadows. Each dot casts a shadow onto the three walls behind it. Each wall is then an ordinary flat chart of the two measures along its edges, with the number scales printed beside it.', go: () => { v.setShadows(true); v.pulseAxis(-1); }, min: 6000 });
      st.push({ say: 'Second, colour groups. These are only your best days by ' + cnS + ', the top third. Notice roughly where they sit, and where their shadows fall on the walls.', go: () => v.setFilter('best'), min: 4500 });
      st.push({ say: neutral ? 'And these are the days with low ' + cnS + '.' : 'And these are your worst third. Compare where they sit with the green ones.', go: () => v.setFilter('worst'), min: 3500 });
      st.push({ say: 'To compare the two groups, we mark the middle of each. The ' + (neutral ? 'cyan' : 'green') + ' ring is the middle of your ' + (neutral ? 'high' : 'best') + ' days, and the ' + (neutral ? 'violet' : 'red') + ' ring the middle of your ' + (neutral ? 'low' : 'worst') + ' days.', go: () => { v.setFilter('split'); showCentres(true); v.fly(LOOK.iso[0], LOOK.iso[1], 1500); }, min: 4000 });
      if (a0 && Math.abs(a0.e) >= .3) st.push({ say: 'The gap between the two rings is what separates your good days from your bad ones. Looking from this side, the gap is mostly in ' + lowerFirst(H.MK[a0.k].l) + ': ' + say(a0.k, a0.m1) + ' in the middle of your best days, against ' + say(a0.k, a0.m0) + ' for your worst.', go: () => { v.look(lookFor(a0.k)); v.pulseAxis(xi[a0.k]); }, min: 5000 });
      else st.push({ say: 'The two rings sit close together, which means none of these three measures separates your good and bad days much. Pick other measures in the menus above to look for one that does.', go: () => v.look('front') });
      st.push({ say: 'That is the whole chart: one dot per day, placed by three measures and coloured by a fourth. The small ring is your latest day. Use the Show and Look along buttons to explore it yourself.', go: () => { showCentres(false); v.setFilter('all'); extras.visible = true; v.look('iso'); v.pulseAxis(-1); } });
      return st;
    };
    v.onPick = (ray) => { const hit = ray.intersectObject(pts)[0]; if (!hit) return; const r = data[hit.index]; sel.position.set(...[0, 1, 2].map((j) => pos[hit.index * 3 + j])); sel.material.opacity = 1; v.read.textContent = info(r); A3.spike([0, 1, 2].map((j) => pos[hit.index * 3 + j]), { x: tickText(CL.x, r[CL.x]), y: tickText(CL.y, r[CL.y]), z: tickText(CL.z, r[CL.z]) }); };
    v.tick = (t) => { A3.update(v.camera.position); halo.lookAt(v.camera.position); sel.lookAt(v.camera.position); const s = 1 + Math.sin(t * 3) * .25; halo.scale.set(s, s, s);
      axL.forEach((l, i) => { const on = i === hlAx && t - hlT < 8; l.material.color.set(on ? COL.amber : COL.cyan); l.material.opacity = on ? .55 + .45 * Math.abs(Math.sin((t - hlT) * 4)) : .7; }); };
  }

  // ---- 3. Response surface: how two inputs together line up with an outcome (kernel-smoothed, your data only)
  const SURF_IN = { load: 1, load_7d: 1, active_min: 1, steps: 1, lift_sets: 1, lift_sets_7d: 1, pints: 1, over_pint_7d: 1, pints_7d: 1, stress: 1, mood: 1, bedtime: 0, total_sleep_min: 0, temp_dev_c: 0 };
  const SURF_OUT = ['avg_hrv', 'sleep_rhr', 'recovery_index', 'sleep_score', 'deep_min', 'total_sleep_min'];
  const SF = { x: 'load', y: 'bedtime', z: 'avg_hrv', auto: true };
  function viewSurface(host, A) {
    const v = makeView(host, { cam: [5, 4.2, 5.4], spinSpeed: .35, target: [0, -.2, 0] }), sc = v.scene;
    // inputs measured on a day pair with the outcome the following night; night measures pair with the same night
    const lx = lagOf(SF.x), ly = lagOf(SF.y);
    const S = H.S, data = [];
    S.dates.forEach((d, i) => { const a = S.D[d], dn = S.dates[i + 1], b = dn ? S.D[dn] : null;
      const xv = lx ? a[SF.x] : (b ? b[SF.x] : null), yv = ly ? a[SF.y] : (b ? b[SF.y] : null), zv = b ? b[SF.z] : null;
      if (num(xv) && num(yv) && num(zv)) data.push({ d: dn, x: xv, y: yv, z: zv }); });
    if (data.length < 40 || SF.x === SF.y) { v.read.textContent = SF.x === SF.y ? 'Pick two different inputs.' : 'Only ' + data.length + ' nights have all three measures; at least 40 are needed.'; return; }
    const Rx = axisRange(data.map((r) => r.x)), Ry = axisRange(data.map((r) => r.y)), Rz = axisRange(data.map((r) => r.z));
    const sx = Math.sqrt(variance(data.map((r) => r.x), mean(data.map((r) => r.x)))) || 1, sy = Math.sqrt(variance(data.map((r) => r.y), mean(data.map((r) => r.y)))) || 1;
    const bwx = sx * .5, bwy = sy * .5, G = 30, size = 3.2, better = H.MK[SF.z].better || 0;
    const geo = new THREE.PlaneGeometry(size, size, G - 1, G - 1); geo.rotateX(-Math.PI / 2);
    const P = geo.attributes.position, colors = new Float32Array(P.count * 3), grid = [];
    const pre = [];
    for (let i = 0; i < P.count; i++) { const gx = (P.getX(i) / size + .5), gz = (P.getZ(i) / size + .5), X = Rx[0] + gx * (Rx[1] - Rx[0]), Y = Ry[0] + (1 - gz) * (Ry[1] - Ry[0]);
      let a_ = 0, b_ = 0; data.forEach((r) => { const dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy, w = Math.exp(-.5 * (dx * dx + dy * dy)); a_ += w * r.z; b_ += w; }); if (b_ >= 1) pre.push(a_ / b_); }
    if (pre.length > 4) { const lo = quantile(pre, .04), hi = quantile(pre, .96), pad = Math.max((hi - lo) * .04, 1e-6); Rz[0] = lo - pad; Rz[1] = hi + pad; }
    const zmap = (z) => (clamp((z - Rz[0]) / (Rz[1] - Rz[0]), -.35, 1.35) - .5) * 2.4;
    for (let i = 0; i < P.count; i++) {
      const gx = (P.getX(i) / size + .5), gz = (P.getZ(i) / size + .5), X = Rx[0] + gx * (Rx[1] - Rx[0]), Y = Ry[0] + (1 - gz) * (Ry[1] - Ry[0]);
      let num_ = 0, den = 0; data.forEach((r) => { const dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy, w = Math.exp(-.5 * (dx * dx + dy * dy)); num_ += w * r.z; den += w; });
      const z = den > 1e-9 ? num_ / den : (Rz[0] + Rz[1]) / 2, conf = clamp(den / 3, 0, 1), t_ = (z - Rz[0]) / (Rz[1] - Rz[0]); grid.push({ X, Y, z, n: den });
      P.setY(i, zmap(z)); const c = scaleColor(t_, better).multiplyScalar(.25 + .75 * conf); colors.set([c.r, c.g, c.b], i * 3);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3)); geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: .55, side: THREE.DoubleSide, depthWrite: false })); sc.add(mesh);
    const wire = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ vertexColors: true, wireframe: true, transparent: true, opacity: .9 })); sc.add(wire);
    // the nights themselves
    const pos = new Float32Array(data.length * 3); data.forEach((r, i) => { pos.set([(clamp((r.x - Rx[0]) / (Rx[1] - Rx[0]), -.05, 1.05) - .5) * size, zmap(r.z), (.5 - clamp((r.y - Ry[0]) / (Ry[1] - Ry[0]), -.05, 1.05)) * size], i * 3); });
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const specks = new THREE.Points(pg, new THREE.PointsMaterial({ size: .06, color: COL.ink, map: dotTexture(), transparent: true, opacity: .55, depthWrite: false })); sc.add(specks);
    const hs = size / 2;
    const nm = (k) => axisName(k);
    const yTop = zmap(Rz[1]) + .25;
    const A3 = makeAxes(sc, { x: [-hs, hs], y: [-1.6, yTop], z: [-hs, hs] }, {
      x: { ticks: axTicks(SF.x, Rx[0], Rx[1], (x_) => (clamp((x_ - Rx[0]) / (Rx[1] - Rx[0]), 0, 1) - .5) * size), title: nm(SF.x, lx) },
      z: { ticks: axTicks(SF.y, Ry[0], Ry[1], (y_) => (.5 - clamp((y_ - Ry[0]) / (Ry[1] - Ry[0]), 0, 1)) * size), title: nm(SF.y, ly) },
      y: { ticks: axTicks(SF.z, Rz[0], Rz[1], (z_) => zmap(z_), 4), title: H.MK[SF.z].l + ' that night' } });
    v.axes = A3;
    // best and worst corner of the well-supported part of the surface
    const at = (k, name, val) => (BINW[k] ? BINW[k][val >= .5 ? 0 : 1].replace('after not drinking', 'after no drinking') : 'with ' + name + ' near ' + fmtV(k, val));
    const zn = lowerFirst(H.MK[SF.z].l), xn = lowerFirst(nm(SF.x, lx)), yn = lowerFirst(nm(SF.y, ly)), zsd = Math.sqrt(variance(data.map((r) => r.z), mean(data.map((r) => r.z)))) || 1;
    v.takeaway = [];
    if (SF.auto && LK && LK.M[SF.x] && LK.M[SF.x][SF.z]) v.takeaway.push(['Picked for you: ', 'these two inputs have the strongest links with ' + zn + ' in your data (strength ' + [SF.x, SF.y].map((k) => LK.M[k] && LK.M[k][SF.z] ? Math.abs(LK.M[k][SF.z].rho).toFixed(2) : '-').join(' and ') + ').']);
    const sup = grid.filter((g) => g.n >= 3); if (sup.length) { const key = (g) => better === -1 ? -g.z : g.z, best = sup.reduce((a, b) => (key(b) > key(a) ? b : a)), worst = sup.reduce((a, b) => (key(b) < key(a) ? b : a));
      v.takeaway.push(['Best ' + zn + ': ', 'about ' + fmtV(SF.z, best.z) + ', on nights ' + at(SF.x, xn, best.X) + ' and ' + at(SF.y, yn, best.Y) + '.']);
      v.takeaway.push(['Worst: ', 'about ' + fmtV(SF.z, worst.z) + ', on nights ' + at(SF.x, xn, worst.X) + ' and ' + at(SF.y, yn, worst.Y) + '.']); }
    // each input on its own: the surface averaged over the other input, low quarter against high quarter
    const side = (pick) => { let a = 0, b = 0; grid.forEach((g) => { if (pick(g)) { a += g.n * g.z; b += g.n; } }); return b > 1 ? a / b : null; };
    [[SF.x, xn, (g) => g.X <= Rx[0] + (Rx[1] - Rx[0]) * .25, (g) => g.X >= Rx[0] + (Rx[1] - Rx[0]) * .75, Rx], [SF.y, yn, (g) => g.Y <= Ry[0] + (Ry[1] - Ry[0]) * .25, (g) => g.Y >= Ry[0] + (Ry[1] - Ry[0]) * .75, Ry]].forEach(([k, name, lo_, hi_, R_]) => {
      const a = side(lo_), b = side(hi_); if (a == null || b == null) return; const d = b - a, small = Math.abs(d) < zsd * .2;
      v.takeaway.push([name.charAt(0).toUpperCase() + name.slice(1) + ' alone: ', 'going from low (' + fmtV(k, R_[0] + (R_[1] - R_[0]) * .125) + ') to high (' + fmtV(k, R_[0] + (R_[1] - R_[0]) * .875) + ') goes with ' + zn + ' ' + fmtDiff(SF.z, d) + (small ? ', a small difference.' : '.')]); });
    v.legendEl = gradientLegend(H.MK[SF.z].l + ' (height and colour)', fmtV(SF.z, Rz[0]), fmtV(SF.z, Rz[1]), better);
    v.how = ['The floor is a map of two things: ' + xn + ' runs along one edge, ' + yn + ' along the other; the numbered scales along the edges and on the back walls give the values. Hover or tap the sheet and dashed lines drop to each wall with the exact numbers.',
      'For any spot on that map, the height of the sheet is your typical ' + zn + ' on nights with that combination. ' + (better ? 'Higher and greener is ' + (better === -1 ? 'worse' : 'better') + ' here: colour always means good (green) or poor (red).' : ''),
      'Bright parts of the sheet have many real nights behind them. Dim parts have few, so treat them as guesswork. The white specks are the actual nights.',
      'Press Top view to read it flat, like a heat map: then just look where it is greenest.'];
    const hs_ = size / 2; v.top = () => ({ p: new THREE.Vector3(0, 7.2, .01), t: new THREE.Vector3(0, 0, 0) });
    v.read.textContent = data.length + ' nights. ' + (coarse ? 'Tap' : 'Hover') + ' the sheet to read a spot.';
    // ---- interactive: a marker you move with two sliders, plus the slice through it along each input
    const est = (X, Y) => { let a_ = 0, b_ = 0; for (let i = 0; i < data.length; i++) { const r = data[i], dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy, w = Math.exp(-.5 * (dx * dx + dy * dy)); a_ += w * r.z; b_ += w; } return { z: b_ > 1e-9 ? a_ / b_ : null, n: b_ }; };
    const toScene = (X, Y, z) => [(clamp((X - Rx[0]) / (Rx[1] - Rx[0]), 0, 1) - .5) * size, zmap(z), (.5 - clamp((Y - Ry[0]) / (Ry[1] - Ry[0]), 0, 1)) * size];
    const mk = new THREE.Mesh(new THREE.SphereGeometry(.08, 20, 12), new THREE.MeshBasicMaterial({ color: COL.ink })); sc.add(mk);
    const mkGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: COL.amber, transparent: true, depthWrite: false, blending: BLEND })); mkGlow.scale.set(.6, .6, 1); sc.add(mkGlow);
    const stem = new THREE.Line(lineGeo([[0, 0, 0], [0, 1, 0]]), new THREE.LineBasicMaterial({ color: COL.amber, transparent: true, opacity: .8 })); sc.add(stem);
    const NP = 48, mkLine = (color) => { const l = new THREE.Line(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(NP * 3), 3)), new THREE.LineBasicMaterial({ color, transparent: true, opacity: .95 })); sc.add(l); return l; };
    const profX = mkLine(COL.cyan), profY = mkLine(COL.violet), mkLab = label('', 'small hot'); sc.add(mkLab);
    const S_ = { X: 0, Y: 0 }, outEl = h('div', { class: 'hud-tryout' });
    const stepOf = (R_) => { const sp = R_[1] - R_[0]; return sp > 200 ? 5 : sp > 20 ? 1 : sp > 4 ? .25 : .05; };
    v.setXY = (X, Y) => { S_.X = clamp(X, Rx[0], Rx[1]); S_.Y = clamp(Y, Ry[0], Ry[1]); const e = est(S_.X, S_.Y); if (e.z == null) return e;
      const p_ = toScene(S_.X, S_.Y, e.z); mk.position.set(...p_); mkGlow.position.set(...p_); stem.geometry.setFromPoints([new THREE.Vector3(p_[0], -1.6, p_[2]), new THREE.Vector3(...p_)]); mkLab.position.set(p_[0], p_[1] + .3, p_[2]); mkLab.element.textContent = fmtV(SF.z, e.z);
      [[profX, (t) => [Rx[0] + t * (Rx[1] - Rx[0]), S_.Y]], [profY, (t) => [S_.X, Ry[0] + t * (Ry[1] - Ry[0])]]].forEach(([ln, f]) => { const arr = ln.geometry.attributes.position.array; for (let i = 0; i < NP; i++) { const [X_, Y_] = f(i / (NP - 1)), z_ = est(X_, Y_).z; arr.set(toScene(X_, Y_, z_ == null ? Rz[0] : z_).map((q, j) => (j === 1 ? q + .02 : q)), i * 3); } ln.geometry.attributes.position.needsUpdate = true; });
      outEl.innerHTML = ''; outEl.appendChild(h('div', { class: 'big' }, [H.MK[SF.z].l + ' about ' + fmtV(SF.z, e.z)])); outEl.appendChild(h('div', {}, ['With ' + xn + ' at ' + fmtV(SF.x, S_.X) + ' and ' + yn + ' at ' + fmtV(SF.y, S_.Y) + ', based on about ' + Math.round(e.n) + ' similar nights' + (e.n < 3 ? ': too few to trust.' : '.')]));
      if (sx_) sx_.set(S_.X); if (sy_) sy_.set(S_.Y); v.curZ = e.z; if (v.axes && mk.visible) v.axes.spike(p_, { x: tickText(SF.x, S_.X), z: tickText(SF.y, S_.Y), y: tickText(SF.z, e.z) }); return e; };
    let sx_ = null, sy_ = null;
    sx_ = slider(nm(SF.x, lx), Rx[0], Rx[1], stepOf(Rx), Rx[0], (x) => fmtV(SF.x, x), (x) => v.setXY(x, S_.Y));
    sy_ = slider(nm(SF.y, ly), Ry[0], Ry[1], stepOf(Ry), Ry[0], (x) => fmtV(SF.y, x), (x) => v.setXY(S_.X, x));
    v.tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it']), h('p', { class: 'hint' }, ['Move the sliders to place the marker anywhere on the map. The cyan line shows what changing ' + xn + ' alone would do; the violet line, ' + yn + ' alone.']), sx_, sy_, outEl]);
    const med = (k) => { const a_ = data.map((r) => r[k]), m_ = median(a_); return m_ <= Math.min(...a_) ? quantile(a_, .75) : m_; }; v.setXY(med('x'), med('y'));
    v.animXY = (X1, Y1, ms, done) => { const X0 = S_.X, Y0 = S_.Y; v.animate(ms, (e) => v.setXY(X0 + (X1 - X0) * e, Y0 + (Y1 - Y0) * e), done); };
    v.tick = (t) => { A3.update(v.camera.position); const k = 1 + .25 * Math.sin(t * 3); mkGlow.scale.set(.6 * k, .6 * k, 1); };
    const best_ = sup.length ? sup.reduce((a_, b_) => ((better === -1 ? -b_.z : b_.z) > (better === -1 ? -a_.z : a_.z) ? b_ : a_)) : null, worst_ = sup.length ? sup.reduce((a_, b_) => ((better === -1 ? -b_.z : b_.z) < (better === -1 ? -a_.z : a_.z) ? b_ : a_)) : null;
    // ---- lesson: from one night on a map, to all nights, to the averaged sheet
    const finalY = new Float32Array(P.count); for (let i = 0; i < P.count; i++) finalY[i] = P.getY(i);
    const zMean = mean(data.map((r) => r.z)), flatY = zmap(zMean);
    const grow = (k) => { for (let i = 0; i < P.count; i++) P.setY(i, flatY + (finalY[i] - flatY) * k); P.needsUpdate = true; };
    const LG = new THREE.Group(); sc.add(LG);
    const markerParts = [mk, mkGlow, stem, profX, profY, mkLab];
    const showMarker = (on) => { markerParts.forEach((o) => { o.visible = on; }); if (!on) A3.spike(null); };
    const night = (r, big) => { const g_ = new THREE.Group(), ball = new THREE.Mesh(new THREE.SphereGeometry(big ? .07 : .045, 16, 10), new THREE.MeshBasicMaterial({ color: COL.ink })), st_ = new THREE.Line(lineGeo([[0, 0, 0], [0, 1, 0]]), new THREE.LineBasicMaterial({ color: COL.amber, transparent: true, opacity: .7 })); g_.add(ball, st_); LG.add(g_);
      const lab_ = big ? label('', 'card') : null; if (lab_) g_.add(lab_);
      g_.setAt = (X, Y, z, txt) => { const p_ = toScene(X, Y, z == null ? Rz[0] : z), fy = -1.6, y_ = z == null ? fy : p_[1]; ball.position.set(p_[0], y_, p_[2]); st_.geometry.setFromPoints([new THREE.Vector3(p_[0], fy, p_[2]), new THREE.Vector3(p_[0], y_, p_[2])]); st_.visible = z != null; if (lab_) { lab_.position.set(p_[0], y_ + .3, p_[2]); lab_.element.textContent = txt || ''; } };
      return g_; };
    const clearLG = () => { while (LG.children.length) { const o = LG.children.pop(); o.traverse((q) => { if (q.geometry) q.geometry.dispose(); if (q.material) q.material.dispose(); if (q.element && q.element.parentNode) q.element.parentNode.removeChild(q.element); }); } v.nightA = null; };
    // the circle of nearby nights around one spot
    const disc = new THREE.Mesh(new THREE.RingGeometry(.96, 1, 64), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: .9, side: THREE.DoubleSide })); disc.rotation.x = -Math.PI / 2; disc.visible = false; sc.add(disc);
    const discFill = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: .1, side: THREE.DoubleSide, depthWrite: false })); discFill.rotation.x = -Math.PI / 2; discFill.visible = false; sc.add(discFill);
    let nearPts = null;
    const showNear = (X, Y) => { const p_ = toScene(X, Y, Rz[0]), sxs = bwx * 1.6 / (Rx[1] - Rx[0]) * size, sys = bwy * 1.6 / (Ry[1] - Ry[0]) * size; [disc, discFill].forEach((o) => { o.visible = true; o.position.set(p_[0], -1.59, p_[2]); o.scale.set(sxs, sys, 1); });
      const near = data.filter((r) => { const dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy; return dx * dx + dy * dy <= 1.6 * 1.6; }), arr = new Float32Array(near.length * 3); near.forEach((r, i) => arr.set(toScene(r.x, r.y, r.z), i * 3));
      if (nearPts) { sc.remove(nearPts); nearPts.geometry.dispose(); } const ng = new THREE.BufferGeometry(); ng.setAttribute('position', new THREE.BufferAttribute(arr, 3)); nearPts = new THREE.Points(ng, new THREE.PointsMaterial({ size: .11, color: COL.amber, map: dotTexture(), transparent: true, depthWrite: false, blending: BLEND })); sc.add(nearPts); return near.length; };
    const hideNear = () => { disc.visible = discFill.visible = false; if (nearPts) { sc.remove(nearPts); nearPts.geometry.dispose(); nearPts = null; } };
    const setSheet = (on) => { mesh.visible = wire.visible = on; };
    v.tourEnd = () => { clearLG(); hideNear(); grow(1); setSheet(true); specks.geometry.setDrawRange(0, Infinity); specks.material.opacity = .55; showMarker(true); };
    // an ordinary night near the middle of the map, then a spread of others
    const nx_ = (r) => Math.abs((r.x - med('x')) / (sx || 1)) + Math.abs((r.y - med('y')) / (sy || 1));
    const exN = data.slice(-120).reduce((a_, b_) => (nx_(b_) < nx_(a_) ? b_ : a_), data[data.length - 1]);
    const spread = [.1, .3, .5, .7, .9].map((q) => data.slice().sort((a_, b_) => a_.x + a_.y / (sy || 1) * (sx || 1) - (b_.x + b_.y / (sy || 1) * (sx || 1)))[Math.floor(q * (data.length - 1))]);
    v.tour = () => {
      const st = [], lo = (R_) => R_[0] + (R_[1] - R_[0]) * .12, hi = (R_) => R_[0] + (R_[1] - R_[0]) * .88, mx = med('x'), my = med('y');
      st.push({ say: 'Let’s build this surface from scratch. We start looking straight down at an empty floor. The floor is a map: left to right is ' + xn + ', from ' + say(SF.x, Rx[0]) + ' to ' + say(SF.x, Rx[1]) + '. Front to back is ' + yn + ', from ' + say(SF.y, Ry[0]) + ' to ' + say(SF.y, Ry[1]) + '.',
        go: () => { clearLG(); hideNear(); setSheet(false); showMarker(false); specks.geometry.setDrawRange(0, 0); v.fly([0, 7.4, .01], [0, -1.6, 0], 1600); }, min: 5000 });
      st.push({ say: 'Here is one night: ' + H.fmtDay(exN.d) + '. ' + xn.charAt(0).toUpperCase() + xn.slice(1) + ' was ' + say(SF.x, exN.x) + ', and ' + yn + ' was ' + say(SF.y, exN.y) + '. So the dot slides to that spot on the map.',
        go: () => { clearLG(); const g_ = night(exN, true); v.nightA = g_; g_.setAt(Rx[0], Ry[1], null, H.fmtShort(H.dayNum(exN.d))); },
        after: (next) => v.animate(2400, (e) => v.nightA.setAt(Rx[0] + (exN.x - Rx[0]) * e, Ry[1], null, H.fmtShort(H.dayNum(exN.d))), () => v.animate(2400, (e) => v.nightA.setAt(exN.x, Ry[1] + (exN.y - Ry[1]) * e, null, H.fmtShort(H.dayNum(exN.d))), next)), min: 6000 });
      st.push({ say: 'Now we tilt the view to see height. Height is the result: your ' + zn + ' that night, which was ' + say(SF.z, exN.z) + '. The dot rises to that height.',
        go: () => { if (!v.nightA) { v.nightA = night(exN, true); } v.nightA.setAt(exN.x, exN.y, null, ''); v.fly(v.home.p.toArray(), v.home.t.toArray(), 2000); },
        after: (next) => setTimeout(() => v.animate(2600, (e) => v.nightA.setAt(exN.x, exN.y, Rz[0] + (exN.z - Rz[0]) * e, fmtV(SF.z, Rz[0] + (exN.z - Rz[0]) * e)), next), 1800), min: 5500 });
      st.push({ say: 'Five more nights, placed the same way: find the spot on the map, then rise to that night’s ' + zn + '.',
        after: (next) => { const gs = spread.map((r) => { const g_ = night(r, false); g_.setAt(r.x, r.y, null); return g_; }); let i = 0; const one = () => { if (i >= gs.length) return next(); const r = spread[i], g_ = gs[i++]; v.animate(800, (e) => g_.setAt(r.x, r.y, Rz[0] + (r.z - Rz[0]) * e), one); }; one(); }, min: 5500 });
      st.push({ say: 'And now all ' + data.length + ' nights. Each white speck is one of them.', go: () => { specks.geometry.setDrawRange(0, 0); },
        after: (next) => v.animate(6500, (e) => specks.geometry.setDrawRange(0, Math.floor(e * data.length)), next), min: 7000 });
      st.push({ say: () => { const nn = showNear(med('x'), med('y')); return 'That is still just a cloud of points. To turn it into a surface, pick one spot on the map, and look at the nights close to it. The amber circle holds about ' + nn + ' of them.'; },
        go: () => { clearLG(); specks.geometry.setDrawRange(0, Infinity); specks.material.opacity = .25; }, min: 5000 });
      st.push({ say: () => { const e_ = est(med('x'), med('y')); return 'Their average ' + zn + ' is ' + say(SF.z, e_.z) + ', with the closest nights counting most. That average becomes the height of the sheet at this spot.'; },
        go: () => { showNear(med('x'), med('y')); showMarker(true); profX.visible = profY.visible = false; v.setXY(med('x'), med('y')); }, min: 4500 });
      st.push({ say: 'Do that for every spot on the map, and the averages join up into a smooth sheet.',
        go: () => { hideNear(); showMarker(false); grow(0); setSheet(true); },
        after: (next) => v.animate(4000, (e) => grow(e), next), min: 4500 });
      st.push({ say: 'So the height of the sheet is your typical ' + zn + ' for each combination. ' + (better ? (better === 1 ? 'High and green is better, low and red is worse. ' : 'Low and green is better, high and red is worse. ') : '') + 'Dim parts have few real nights nearby, so treat those as guesswork.', go: () => { grow(1); setSheet(true); specks.material.opacity = .55; } });
      st.push({ say: 'Now we can use the sheet. The white marker sits on it, and you can move it to any combination. The cyan line through it shows what changing ' + xn + ' alone does, and the violet line, ' + yn + ' alone.', go: () => { clearLG(); hideNear(); grow(1); setSheet(true); showMarker(true); }, after: (next) => v.animXY(mx, my, 1200, next), min: 5000 });
      st.push({ say: 'Watch the marker as ' + yn + ' goes from low to high, with ' + xn + ' held where it is. It follows the violet line.', after: (next) => v.animXY(mx, lo(Ry), 900, () => v.animXY(mx, hi(Ry), 3600, next)), min: 4800 });
      const moved = (a_, b_) => (Math.abs(b_ - a_) < zsd * .2 ? 'barely changes: ' + say(SF.z, a_) + ' at the low end, ' + say(SF.z, b_) + ' at the high end. A flat line means that input makes little difference on its own.' : 'goes from ' + say(SF.z, a_) + ' to ' + say(SF.z, b_) + '. The steeper the line, the more that input matters.');
      st.push({ say: () => zn.charAt(0).toUpperCase() + zn.slice(1) + ' ' + moved(est(mx, lo(Ry)).z, v.curZ) + ' Now ' + xn + ' from low to high, following the cyan line.', after: (next) => v.animXY(lo(Rx), my, 1200, () => v.animXY(hi(Rx), my, 3600, next)), min: 5000 });
      st.push({ say: () => zn.charAt(0).toUpperCase() + zn.slice(1) + ' ' + moved(est(lo(Rx), my).z, v.curZ) });
      if (best_) st.push({ say: 'Your best combination: ' + xn + ' near ' + say(SF.x, best_.X) + ' with ' + yn + ' near ' + say(SF.y, best_.Y) + ', giving about ' + say(SF.z, best_.z) + '.', after: (next) => v.animXY(best_.X, best_.Y, 2000, next) });
      if (worst_) st.push({ say: 'Your worst: ' + xn + ' near ' + say(SF.x, worst_.X) + ' with ' + yn + ' near ' + say(SF.y, worst_.Y) + ', about ' + say(SF.z, worst_.z) + '.', after: (next) => v.animXY(worst_.X, worst_.Y, 2000, next) });
      st.push({ say: 'Dim parts of the sheet have few real nights behind them, so trust the bright parts most. Drag the sliders to explore, or pick different inputs in the menus.', after: (next) => v.animXY(mx, my, 1500, next) });
      return st;
    };
    v.onPick = (ray) => { const hit = ray.intersectObject(mesh)[0]; if (!hit) return; const p = hit.point, gx = p.x / size + .5, gz = p.z / size + .5, X = Rx[0] + gx * (Rx[1] - Rx[0]), Y = Ry[0] + (1 - gz) * (Ry[1] - Ry[0]);
      let n_ = 0, d_ = 0; data.forEach((r) => { const dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy, w = Math.exp(-.5 * (dx * dx + dy * dy)); n_ += w * r.z; d_ += w; });
      v.read.textContent = H.MK[SF.x].l + ' ' + fmtV(SF.x, X) + ' · ' + H.MK[SF.y].l + ' ' + fmtV(SF.y, Y) + ' → ' + H.MK[SF.z].l + ' ' + fmtV(SF.z, n_ / d_) + '  (about ' + Math.round(d_) + ' similar nights)'; A3.spike([p.x, p.y, p.z], { x: tickText(SF.x, X), z: tickText(SF.y, Y), y: tickText(SF.z, n_ / d_) }); };
  }

  // ---- 4. Timeline terrain: every measure, week by week, as height above or below your normal
  const TERRAIN = ['sleep_score', 'recovery_index', 'avg_hrv', 'sleep_rhr', 'total_sleep_min', 'deep_min', 'steps', 'load', 'lift_sets', 'pints', 'over_pint', 'mood', 'stress'];
  const TR = { weeks: 52 };
  function viewTerrain(host, A) {
    const v = makeView(host, { cam: [0, 7, 11], spinSpeed: .25, maxD: 40, fog: .025, target: [0, 0, 0], spin: false }), sc = v.scene;
    const S = H.S, lastN = H.dayNum(A.calToday), mon = lastN - ((lastN + 3) % 7), cols = []; for (let i = TR.weeks - 1; i >= 0; i--) cols.push(mon - 7 * i);
    const keys = TERRAIN.filter((k) => H.MK[k] && S.dates.some((d) => num(S.D[d][k])));
    const cw = .34, rd = .62, W = cols.length * cw, Dp = keys.length * rd, cells = [], kst = {};
    keys.forEach((k, ri) => {
      const all = S.dates.map((d) => S.D[d][k]).filter(num), mu = mean(all), sg = Math.sqrt(variance(all, mu) || 1) || 1, better = H.MK[k].better || (k === 'load' || k === 'lift_sets' ? 1 : 0);
      cols.forEach((n, ci) => { const vals = []; for (let j = 0; j < 7; j++) { const r = S.D[H.dayStr(n + j)]; if (r && num(r[k])) vals.push(r[k]); } if (vals.length < 3) return;
        const m = mean(vals), z = clamp((m - mu) / sg, -2.5, 2.5), signed = better ? z * better : z; cells.push({ k, ri, ci, n, m, z, signed, better }); });
      kst[k] = { mu, better, ri };
    });
    const geo = new THREE.BoxGeometry(cw * .82, 1, rd * .7); geo.translate(0, .5, 0);
    // opaque, and pushed back slightly so the outline wins: no coincident or re-sorted transparent faces to flicker
    const mat = new THREE.MeshBasicMaterial({ polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, cells.length)); const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    cells.forEach((c, i) => { const hgt = Math.max(.03, Math.abs(c.signed) * .8); p.set(-W / 2 + c.ci * cw + cw / 2, c.signed >= 0 ? .012 : -hgt - .012, -Dp / 2 + c.ri * rd + rd / 2); s.set(1, hgt, 1); m4.compose(p, q, s); inst.setMatrixAt(i, m4);
      const col = c.better ? (c.signed >= 0 ? new THREE.Color(COL.green) : new THREE.Color(COL.red)) : (c.z >= 0 ? new THREE.Color(COL.cyan) : new THREE.Color(COL.violet)); col.multiplyScalar(.35 + .65 * Math.min(1, Math.abs(c.z) / 2)); inst.setColorAt(i, col); c.col = col.clone(); });
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true; sc.add(inst);
    const edges = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: COL.cyan, wireframe: true, transparent: true, opacity: .1, depthWrite: false }), Math.max(1, cells.length));
    cells.forEach((c, i) => { inst.getMatrixAt(i, m4); edges.setMatrixAt(i, m4); }); sc.add(edges);
    // base plane, month ticks, trips, events
    const base = new THREE.Mesh(new THREE.PlaneGeometry(W, Dp), new THREE.MeshBasicMaterial({ color: new THREE.Color(COL.dim), transparent: true, opacity: .5, side: THREE.DoubleSide, depthWrite: false })); base.rotation.x = -Math.PI / 2; base.renderOrder = 1; sc.add(base);
    // axis box: months along the front, measures along the side, and height as distance from your usual
    const monthTicks = []; { let lastM = ''; cols.forEach((n, ci) => { const tg = new Date((n + 3) * 864e5).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }); if (tg !== lastM) { monthTicks.push([-W / 2 + ci * cw, tg]); lastM = tg; } }); }
    const rowTicks = keys.map((k, ri) => [-Dp / 2 + ri * rd + rd / 2, H.MK[k].l.replace(/ \((1 = yes|day|count)\)$/, ''), null, 'big row-t']);
    const monthBig = (arr) => arr.map(([p_, t]) => [p_, t, null, 'big']);
    const sdTicks = [[-1.6, '\u25bc\u25bc much worse', COL.red, 'big'], [-.8, '\u25bc worse', COL.red, 'big'], [0, '\u25cf your usual', COL.ink, 'big'], [.8, '\u25b2 better', COL.green, 'big'], [1.6, '\u25b2\u25b2 much better', COL.green, 'big']];
    const A3 = makeAxes(sc, { x: [-W / 2, W / 2], y: [-2.05, 2.05], z: [-Dp / 2, Dp / 2] }, { x: { ticks: monthBig(monthTicks), title: 'Week (a year ago \u2192 now)' }, z: { ticks: rowTicks, title: '' }, y: { ticks: sdTicks, title: 'vs your usual' }, yOpp: (host.clientWidth || 600) >= 600 });
    v.axes = A3;
    keys.forEach((k, ri) => { if (ri % 2) return; const st_ = new THREE.Mesh(new THREE.PlaneGeometry(W, rd), new THREE.MeshBasicMaterial({ color: COL.ink, transparent: true, opacity: LIGHT ? .05 : .07, side: THREE.DoubleSide, depthWrite: false })); st_.rotation.x = -Math.PI / 2; st_.position.set(0, .003, -Dp / 2 + ri * rd + rd / 2); st_.renderOrder = 1; sc.add(st_); });
    (S.trips || []).forEach((t) => { const a = (H.dayNum(t.start_date) - cols[0]) / 7, b = (H.dayNum(t.end_date) - cols[0]) / 7 + 1 / 7; if (b < 0 || a > cols.length) return; const x0 = -W / 2 + Math.max(0, a) * cw, x1 = -W / 2 + Math.min(cols.length, b) * cw;
      const tp = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(.05, x1 - x0), Dp), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: .1, side: THREE.DoubleSide, depthWrite: false })); tp.rotation.x = -Math.PI / 2; tp.position.set((x0 + x1) / 2, .004, 0); tp.renderOrder = 2; sc.add(tp); });
    // scanner sweeping along the weeks
    const scan = new THREE.Mesh(new THREE.PlaneGeometry(.05, Dp + .4), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .8, side: THREE.DoubleSide })); scan.rotation.x = -Math.PI / 2; scan.position.y = .006; scan.renderOrder = 3; sc.add(scan);
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(Dp + .4, 2.2), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .05, side: THREE.DoubleSide, depthWrite: false })); wall.rotation.y = Math.PI / 2; sc.add(wall);
    // on narrow screens frame the recent half of the year, so the row names at the right-hand end stay on screen
    if ((host.clientWidth || 600) < 600) { v.camera.position.set(W * .34, 7.5, Dp / 2 + 10); v.controls.target.set(W * .36, 0, 0); } else { v.camera.position.set(W * .12, 6.5, Dp / 2 + 9); v.controls.target.set(1.5, 0, 0); }
    v.top = () => { const asp = v.camera.aspect || 1.6, t2 = Math.tan(v.camera.fov * Math.PI / 360) * 2, d = Math.max((W + 4) / (t2 * asp), (Dp + 2) / t2); return { p: new THREE.Vector3(.4, d, .01), t: new THREE.Vector3(.4, 0, 0) }; };
    // best and worst weeks by the recovery measures, and what else stood out in them
    const OUTK = ['sleep_score', 'recovery_index', 'avg_hrv', 'sleep_rhr', 'total_sleep_min', 'deep_min'], wk = {};
    cells.forEach((c) => { (wk[c.ci] || (wk[c.ci] = [])).push(c); });
    const scored = Object.keys(wk).map((ci) => { const o = wk[ci].filter((c) => OUTK.indexOf(c.k) >= 0); return o.length >= 3 ? { ci: +ci, s: mean(o.map((c) => c.signed)), cs: wk[ci] } : null; }).filter(Boolean).sort((a, b) => b.s - a.s);
    const tripIn = (n) => (S.trips || []).filter((t) => H.dayNum(t.start_date) <= n + 6 && H.dayNum(t.end_date) >= n).map((t) => 'away in ' + t.place);
    const describe = (w) => { const oc = w.cs.filter((c) => OUTK.indexOf(c.k) >= 0).sort((x, y) => Math.abs(y.z) - Math.abs(x.z)), up = (oc.filter((c) => Math.abs(c.z) >= .8).length ? oc.filter((c) => Math.abs(c.z) >= .8) : oc.slice(0, 2)).map((c) => H.MK[c.k].l + (c.signed >= 0 ? ' better' : ' worse')), other = w.cs.filter((c) => OUTK.indexOf(c.k) < 0 && Math.abs(c.z) >= 1).map((c) => H.MK[c.k].l + (c.z > 0 ? ' high' : ' low')).concat(tripIn(cols[w.ci]));
      return 'w/c ' + H.fmtShort(cols[w.ci]) + (up.length ? ': ' + up.slice(0, 3).join(', ') : '') + (other.length ? '. That week: ' + other.slice(0, 3).join(', ') : '') + '.'; };
    v.takeaway = [];
    if (scored.length >= 6) { v.takeaway.push(['Best week: ', describe(scored[0])], ['Second best: ', describe(scored[1])], ['Worst week: ', describe(scored[scored.length - 1])], ['Second worst: ', describe(scored[scored.length - 2])]); }
    const lastW = scored.find((w) => w.ci === cols.length - 1) || scored.find((w) => w.ci === cols.length - 2);
    if (lastW) v.takeaway.push(['Latest full week: ', 'ranks ' + (scored.indexOf(lastW) + 1) + ' of ' + scored.length + ' (1 = best). ' + describe(lastW)]);
    v.legendEl = (() => { const e = h('div', { class: 'hud-leg' }); [[COL.green, 'Rising green: better week than usual'], [COL.red, 'Sinking red: worse than usual'], [COL.cyan, 'Cyan / violet: higher or lower, neither good nor bad'], [COL.amber, 'Amber band: a trip']].forEach(([c, t]) => e.appendChild(h('div', {}, [h('i', { style: 'background:' + c }), t]))); e.appendChild(h('div', { class: 'note' }, ['Bar height = how unusual the week was. A bar 1 grid row tall is about one standard deviation from your usual.'])); return e; })();
    v.how = ['Each row is one measure; the names run down the side of the chart, on the edge nearest you.', 'Each column is one week: a year ago on the left, this week on the right. Month names run along the front.',
      'Every bar compares that week with your usual for that measure. Green bars rise when the week was better than usual; red bars sink below the floor when it was worse. The taller the bar, the more unusual the week.',
      'Read down a column to see a whole week at once, or along a row to see one measure through the year. Top view turns it into a flat heat map. Hover a bar for its value.'];
    // ---- interactive: pick a week and/or a measure; everything else dims
    const dimC = new THREE.Color();
    v.highlight = (ci, k) => { cells.forEach((c, i) => { const on = (ci == null || c.ci === ci) && (k == null || c.k === k); dimC.copy(c.col).multiplyScalar(on ? 1 : .14); inst.setColorAt(i, dimC); }); inst.instanceColor.needsUpdate = true; };
    const colX = (ci) => -W / 2 + ci * cw + cw / 2, rowZ = (ri) => -Dp / 2 + ri * rd + rd / 2;
    v.focusWeek = (ci) => { const x = colX(ci); v.fly([x + 2.2, 4.2, Dp / 2 + 4.8], [x, 0, 0], 1500); };
    v.focusRow = (k) => { const z = rowZ(kst[k].ri); v.fly([0, 5.5, z + 7.5], [0, 0, z], 1500); };
    const weekTable = h('div', { class: 'hud-week' }), selS = { ci: cols.length - 1, k: null };
    function paintWeek() {
      const ci = selS.ci; weekTable.innerHTML = ''; weekTable.appendChild(h('div', { class: 'wk' }, ['Week of ' + H.fmtDay(H.dayStr(cols[ci]))]));
      const tb = h('table', {}); tb.appendChild(h('tr', {}, [h('th', {}, ['Measure']), h('th', {}, ['That week']), h('th', {}, ['Your usual']), h('th', {}, [''])]));
      keys.forEach((k) => { const c = cells.find((q) => q.ci === ci && q.k === k); if (!c) return; const cls = c.better ? (c.signed >= .5 ? 'up' : c.signed <= -.5 ? 'dn' : '') : '';
        tb.appendChild(h('tr', { class: selS.k === k ? 'sel' : '' }, [h('td', {}, [H.MK[k].l]), h('td', {}, [fmtV(k, c.m)]), h('td', {}, [fmtV(k, kst[k].mu)]), h('td', { class: cls }, [Math.abs(c.z) < .5 ? 'usual' : (c.better ? (c.signed > 0 ? '▲ better' : '▼ worse') : (c.z > 0 ? 'higher' : 'lower'))])])); });
      weekTable.appendChild(tb);
      (S.trips || []).forEach((t) => { if (H.dayNum(t.start_date) <= cols[ci] + 6 && H.dayNum(t.end_date) >= cols[ci]) weekTable.appendChild(h('div', { class: 'trip' }, ['Away in ' + t.place])); });
    }
    const wkSl = slider('Week', 0, cols.length - 1, 1, selS.ci, (i) => H.fmtShort(cols[i]), (i) => { selS.ci = i; v._locked = true; v.highlight(i, selS.k); paintWeek(); });
    const rowSel = h('select', { class: 'hud-sel' }, [h('option', { value: '' }, ['All measures'])].concat(keys.map((k) => h('option', { value: k }, [H.MK[k].l]))));
    rowSel.addEventListener('change', () => { selS.k = rowSel.value || null; v.highlight(selS.ci, selS.k); if (selS.k) v.focusRow(selS.k); paintWeek(); });
    const clearB = h('button', { class: 'hud-btn', type: 'button' }, ['Show everything']); clearB.addEventListener('click', () => { selS.k = null; rowSel.value = ''; v._locked = false; v.highlight(null, null); v.go('home'); paintWeek(); });
    const goB = h('button', { class: 'hud-btn', type: 'button' }, ['Fly to this week']); goB.addEventListener('click', () => v.focusWeek(selS.ci));
    v.setWeek = (ci, k) => { selS.ci = ci; selS.k = k || null; rowSel.value = selS.k || ''; wkSl.set(ci); v._locked = true; v.highlight(ci, selS.k); paintWeek(); };
    v.tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it']), h('p', { class: 'hint' }, ['Slide through the weeks: the chosen week lights up and the table shows its numbers against your usual. Pick a measure to light up just that row.']), wkSl, h('label', { class: 'hud-pick' }, [h('span', {}, ['Measure']), rowSel]), h('div', { class: 'hud-row2' }, [goB, clearB]), weekTable]);
    paintWeek();
    // ---- lesson: one week of one measure becomes one bar, then a row, then the year
    cells.forEach((c) => { c.hgt = Math.max(.03, Math.abs(c.signed) * .8); });
    const placeCell = (i, k) => { const c = cells[i]; if (k <= 0) { s.set(0, 0, 0); p.set(0, -50, 0); } else { const hh = c.hgt * k; p.set(colX(c.ci), c.signed >= 0 ? .012 : -hh - .012, rowZ(c.ri)); s.set(1, hh, 1); } m4.compose(p, q, s); inst.setMatrixAt(i, m4); edges.setMatrixAt(i, m4); };
    const flush = () => { inst.instanceMatrix.needsUpdate = true; edges.instanceMatrix.needsUpdate = true; inst.computeBoundingSphere && inst.computeBoundingSphere(); };
    const showCells = (fn) => { cells.forEach((c, i) => placeCell(i, fn(c, i))); flush(); };
    const TL = new THREE.Group(); sc.add(TL);
    const clearTL = () => { while (TL.children.length) { const o = TL.children.pop(); o.traverse((q_) => { if (q_.geometry) q_.geometry.dispose(); if (q_.material) q_.material.dispose(); }); if (o.element && o.element.parentNode) o.element.parentNode.removeChild(o.element); } };
    const usualLine = (k) => { const z = rowZ(kst[k].ri); const l = new THREE.Line(lineGeo([[-W / 2, .02, z], [W / 2, .02, z]]), new THREE.LineDashedMaterial({ color: COL.amber, dashSize: .1, gapSize: .07 })); l.computeLineDistances(); TL.add(l); };
    // seven nightly dots around a week's column, at the same scale as the bars
    const sgOf = {}; keys.forEach((k) => { const all = S.dates.map((d) => S.D[d][k]).filter(num), mu = mean(all); sgOf[k] = Math.sqrt(variance(all, mu) || 1) || 1; });
    const dayDots = (c) => { const k = c.k, x0 = colX(c.ci), z = rowZ(c.ri), better = kst[k].better || 1, dots = [];
      for (let j = 0; j < 7; j++) { const ds = H.dayStr(c.n + j), r = S.D[ds]; if (!r || !num(r[k])) continue; const y = clamp((r[k] - kst[k].mu) / sgOf[k], -2.5, 2.5) * better * .8, x = x0 + (j - 3) * .13;
        const good = y >= 0, ball = new THREE.Mesh(new THREE.SphereGeometry(.035, 12, 8), new THREE.MeshBasicMaterial({ color: good ? COL.green : COL.red })), st_ = new THREE.Line(lineGeo([[x, 0, z + .62], [x, y, z + .62]]), new THREE.LineBasicMaterial({ color: good ? COL.green : COL.red, transparent: true, opacity: .5 }));
        ball.position.set(x, y, z + .62); ball.visible = st_.visible = false; TL.add(ball, st_); const lb = label(fmtV(k, r[k]).replace(/ (ms|bpm)$/, ''), 'tick'); lb.position.set(x, y + (y >= 0 ? .14 : -.14), z + .62); lb.visible = false; TL.add(lb); dots.push([ball, st_, lb]); }
      return dots; };
    const revealDots = (dots, ms, done) => { let i = 0; const one = () => { if (i >= dots.length) return done && done(); dots[i++].forEach((o) => { o.visible = true; }); setTimeout(one, ms); }; one(); };
    const idxCell = (c) => cells.indexOf(c);
    v.tourEnd = () => { clearTL(); showCells(() => 1); scan.visible = wall.visible = true; v.highlight(null, null); };
    const hk0 = keys.indexOf('avg_hrv') >= 0 ? 'avg_hrv' : keys[0];
    const rowCells = cells.filter((c) => c.k === hk0);
    const exUp = rowCells.slice(-26).reduce((a_, b_) => (b_.signed > a_.signed ? b_ : a_), rowCells[rowCells.length - 1] || cells[0]);
    const exDn = rowCells.slice(-26).reduce((a_, b_) => (b_.signed < a_.signed ? b_ : a_), rowCells[rowCells.length - 1] || cells[0]);
    const closeTo = (c, d) => { const x = colX(c.ci), z = rowZ(c.ri); v.fly([x + 1.2, 1.7 + (d || 0), z + 3.9], [x, .45, z + .3], 1800); };
    v.tour = () => {
      const st = [], best = scored[0], worst = scored[scored.length - 1], hk = keys.indexOf('avg_hrv') >= 0 ? 'avg_hrv' : keys[0];
      const hn = lowerFirst(H.MK[hk0].l), mu0 = kst[hk0].mu, hb = (kst[hk0].better || 0) >= 0 ? 'higher' : 'lower';
      st.push({ say: 'Let’s build this chart from one measure and one week. This row is ' + hn + ', and we’re looking at the week of ' + H.fmtDay(H.dayStr(exUp.n)) + '.',
        go: () => { clearTL(); v.highlight(null, null); scan.visible = wall.visible = false; showCells(() => 0); closeTo(exUp); }, min: 4000 });
      st.push({ say: 'The dashed amber line is your usual ' + hn + ': ' + say(hk0, mu0) + ', your average across all your data. Think of it as the floor.', go: () => { clearTL(); usualLine(hk0); }, min: 4000 });
      st.push({ say: 'Each dot is one night that week. Dots above the line were better than usual, dots below were worse. For ' + hn + ', ' + hb + ' counts as better.',
        go: () => { clearTL(); usualLine(hk0); v.dots = dayDots(exUp); }, after: (next) => revealDots(v.dots, 650, next), min: 5500 });
      st.push({ say: 'The bar is the average of those nights: ' + say(hk0, exUp.m) + '. It rises from the line to that height, and it is green because the week was better than usual. The taller the bar, the more unusual the week.',
        go: () => { if (!v.dots) { clearTL(); usualLine(hk0); v.dots = dayDots(exUp); } v.dots.forEach((d) => d.forEach((o) => { o.visible = true; })); },
        after: (next) => { const i = idxCell(exUp); v.animate(2800, (e) => { placeCell(i, e); flush(); }, next); }, min: 5500 });
      st.push({ say: 'How tall is tall? The scale up the corner reads from much worse, through your usual, to much better. Each step is one standard deviation: how much this measure normally swings from week to week. So a bar that reaches better or worse is a properly unusual week.', go: () => { if (v.axes) v.axes.edges.y.material.color.set(COL.amber); }, min: 6000 });
      if (exDn !== exUp && exDn.signed < 0) st.push({ say: 'Here is a worse week, ' + H.fmtDay(H.dayStr(exDn.n)) + '. The nights mostly sat below the line, averaging ' + say(hk0, exDn.m) + ', so the bar sinks under the floor in red.',
        go: () => { clearTL(); usualLine(hk0); showCells((c) => (c === exUp ? 1 : 0)); closeTo(exDn); v.dots = dayDots(exDn); },
        after: (next) => revealDots(v.dots, 350, () => { const i = idxCell(exDn); v.animate(2400, (e) => { placeCell(i, e); flush(); }, next); }), min: 6000 });
      st.push({ say: 'Doing the same for every week fills the whole row: a year of ' + hn + ', a year ago on the left and this week on the right.',
        go: () => { clearTL(); usualLine(hk0); const z = rowZ(kst[hk0].ri); v.fly([1, 3.2, z + 7], [0, 0, z], 2000); showCells((c) => (c === exUp || c === exDn ? 1 : 0)); },
        after: (next) => { const order = rowCells.slice().sort((a_, b_) => a_.ci - b_.ci); v.animate(6000, (e) => { const upto = e * order.length; order.forEach((c, j) => { placeCell(idxCell(c), clamp(upto - j, 0, 1)); }); flush(); }, next); }, min: 6500 });
      st.push({ say: 'Every other measure gets its own row, built the same way, each against its own usual. Sleep, recovery, resting heart rate, steps, training, drinking and more.',
        go: () => { clearTL(); showCells((c) => (c.k === hk0 ? 1 : 0)); v.go('home'); },
        after: (next) => { const others = keys.filter((k) => k !== hk0); v.animate(6500, (e) => { const upto = e * others.length; cells.forEach((c, i) => { if (c.k === hk0) return; placeCell(i, clamp(upto - others.indexOf(c.k), 0, 1)); }); flush(); }, next); }, min: 7000 });
      st.push({ say: 'So reading along a row shows one measure through the year. Reading down a column shows one whole week, every measure at once.', go: () => { clearTL(); showCells(() => 1); scan.visible = wall.visible = true; v.highlight(null, null); v.go('home'); }, min: 4500 });
      st.push({ say: 'From above it reads like a calendar heat map.', go: () => { clearTL(); showCells(() => 1); scan.visible = wall.visible = true; v.highlight(null, null); v.go('top'); }, min: 3500 });
      if (best) st.push({ say: 'Taking sleep, recovery and heart measures together, your best week was the week of ' + H.fmtDay(H.dayStr(cols[best.ci])) + '. ' + describe(best).replace(/^w\/c [^:.]+[:.]\s*/, ''), go: () => { v.setWeek(best.ci); v.focusWeek(best.ci); } });
      if (worst) st.push({ say: 'Your worst was the week of ' + H.fmtDay(H.dayStr(cols[worst.ci])) + '. ' + describe(worst).replace(/^w\/c [^:.]+[:.]\s*/, ''), go: () => { v.setWeek(worst.ci); v.focusWeek(worst.ci); } });
      if (lastW) st.push({ say: 'Your latest full week ranks ' + (scored.indexOf(lastW) + 1) + ' out of ' + scored.length + ', where one is best.', go: () => { v.setWeek(lastW.ci); v.focusWeek(lastW.ci); } });
      st.push({ say: 'Use the week slider in the Try it panel to step through the year. The table shows each measure for that week against your usual.', go: () => { v.highlight(null, null); v.go('home'); } });
      return st;
    };
    // labels that travel with the camera in fly mode: measure names, the week being passed, and the scale
    const flyG = new THREE.Group(); flyG.visible = false; sc.add(flyG);
    const flyRows = keys.map((k, ri) => { const l = label(H.MK[k].l.replace(/ \((day|count|1 = yes)\)$/, ''), 'tick'); flyG.add(l); return [ri, l]; });
    const flySd = sdTicks.map(([y, txt]) => { const l = label(txt, 'tick'); flyG.add(l); return [y, l]; });
    const flyWk = label('', 'axis'); flyG.add(flyWk);
    const flyBar = new THREE.Line(lineGeo([[0, -1.6, 0], [0, 1.6, 0]]), new THREE.LineBasicMaterial({ color: COL.cyan, transparent: true, opacity: .8 })); flyG.add(flyBar);
    let fly = false, flyT0 = 0; v.toggleFly = () => { fly = !fly; v._flying = fly; flyG.visible = fly; flyT0 = performance.now() / 1000; v.controls.autoRotate = false; if (!fly) v.go('home'); return fly; };
    v.tick = (t) => { A3.update(v.camera.position); const f = ((t * .06) % 1), x = -W / 2 + f * W; scan.position.x = x; wall.position.set(x, 1.1, 0);
      const ci = Math.floor(f * cols.length); if (ci !== v._ci) { v._ci = ci; if (!v._locked) { const here = cells.filter((c) => c.ci === ci); v.read.textContent = 'w/c ' + H.fmtShort(cols[ci]) + '  ' + (here.length ? here.filter((c) => Math.abs(c.z) >= 1).map((c) => H.MK[c.k].l + (c.signed >= 0 ? ' ▲' : ' ▼')).join(' · ') || 'all near normal' : 'no data'); } }
      if (fly) { const ft = (t - flyT0) * .05 % 1, fx = -W / 2 + ft * W; v.camera.position.set(fx - 2.5, 2.2, Dp / 2 + 2.6); v.controls.target.set(fx + 1.5, 0, 0);
        const ax_ = fx + 1.5, ci_ = clamp(Math.floor((ax_ + W / 2) / cw), 0, cols.length - 1);
        flyRows.forEach(([ri, l]) => l.position.set(fx + .3, .08, rowZ(ri)));
        flySd.forEach(([y, l]) => l.position.set(ax_ + .15, y, -Dp / 2 - .05)); flyBar.position.set(ax_, 0, -Dp / 2 - .05);
        flyWk.position.set(ax_, 2.15, -Dp / 2); flyWk.element.textContent = 'Week of ' + H.fmtShort(cols[ci_]); } };
    v.onPick = (ray) => { const hit = ray.intersectObject(inst)[0]; if (!hit || hit.instanceId == null) return; const c = cells[hit.instanceId]; v._locked = true;
      v.read.textContent = H.MK[c.k].l + ', w/c ' + H.fmtShort(c.n) + ': ' + fmtV(c.k, c.m) + ' (' + (c.z >= 0 ? '+' : '') + c.z.toFixed(1) + ' SD vs your normal)'; setTimeout(() => { v._locked = false; }, 4000);
      const top_ = c.signed >= 0 ? c.hgt + .012 : -c.hgt - .012; A3.spike([colX(c.ci), top_, rowZ(c.ri)], { x: 'w/c ' + H.fmtShort(c.n), z: H.MK[c.k].l, y: (c.signed >= 0 ? '+' : '') + c.signed.toFixed(1) + ' SD' }); };
  }

  // ======================================================================
  // Flat, readable insight cards: effects in real units, tonight's forecast, experiments, timeline
  // ======================================================================
  const SVGNS = 'http://www.w3.org/2000/svg';
  function sv(tag, attrs, kids) { const e = document.createElementNS(SVGNS, tag); Object.keys(attrs || {}).forEach((k) => e.setAttribute(k, attrs[k])); (kids || []).forEach((c) => c && e.appendChild(c)); return e; }
  const OUT_PICK = [['avg_hrv', 'HRV'], ['sleep_rhr', 'Resting HR'], ['sleep_score', 'Sleep score'], ['recovery_index', 'Recovery'], ['deep_min', 'Deep sleep'], ['total_sleep_min', 'Sleep time']];
  const EFF_LABEL = { bedtime: 'Each hour later to bed than usual', total_sleep_min: 'Each extra hour of sleep', steps: 'Each 5,000 extra steps the day before', active_min: 'Each 30 min more training the day before', load: 'Each 50 more training load the day before', load_7d: 'Each 200 more training load over the past week', run_km: 'Each 5 km more running the day before', lift_sets: 'Each 10 more working sets the day before', lift_sets_7d: 'Each 20 more sets over the past week', pints: 'Each extra pint the day before', over_pint_7d: 'Each extra drinking day in the past week', stress: 'Each point more stress the day before', mood: 'Each point better mood the day before', energy: 'Each point more energy the day before', temp_dev_c: 'Skin 0.3 °C warmer than usual', over_pint: 'Over a pint the day before', away: 'Sleeping away from home', post_trip: 'Within two weeks after a trip', lift: 'A lifting day the day before' };
  const STEP = { bedtime: 1, total_sleep_min: 60, steps: 5000, active_min: 30, load: 50, load_7d: 200, run_km: 5, lift_sets: 10, lift_sets_7d: 20, pints: 1, over_pint_7d: 1, stress: 1, mood: 1, energy: 1, temp_dev_c: .3 };
  const unitDiff = (o, d) => (o === 'total_sleep_min' || o === 'deep_min' ? (d >= 0 ? '+' : '−') + Math.round(Math.abs(d)) + ' min' : (d >= 0 ? '+' : '−') + (Math.abs(d) >= 10 ? Math.round(Math.abs(d)) : Math.abs(d).toFixed(1)) + (H.MK[o].u ? ' ' + H.MK[o].u : ' pts'));
  const unitPM = (o, d) => '±' + (o === 'total_sleep_min' || o === 'deep_min' ? Math.round(d) + ' min' : (d >= 10 ? Math.round(d) : d.toFixed(1)));

  // Effect of each input on one result, in that result's units, with a 95% interval.
  // The result is measured against your trailing four-week normal; yes/no inputs compare yes with no,
  // other inputs give the change per natural step (an hour, a pint, 5,000 steps).
  function effectsFor(o) {
    const L = computeLinks(), n = H.S.dates.length, y = L.detr(o), outv = [];
    const ys = y.filter((v) => v != null), sdY = Math.sqrt(variance(ys, mean(ys)) || 0);
    L.drv.forEach((d) => {
      if (d === o || (MECH[d] && MECH[d].indexOf(o) >= 0)) return; const lag = lagOf(d) - lagOf(o);
      if (BIN[d]) {
        const x = L.col(d), A = [], B = [];
        for (let i = Math.max(0, lag); i < n; i++) { const xv = x[i - lag], yv = y[i]; if (xv == null || yv == null) continue; (xv >= .5 ? A : B).push(yv); }
        if (A.length < 8 || B.length < 8) return; const ma = mean(A), mb = mean(B), se = Math.sqrt(variance(A, ma) / A.length + variance(B, mb) / B.length);
        outv.push({ d, eff: ma - mb, ci: 1.96 * se, n: A.length + B.length, nA: A.length, bin: true });
      } else {
        const x = L.detr(d), xs = [], yv_ = [];
        for (let i = Math.max(0, lag); i < n; i++) { const xv = x[i - lag], yv = y[i]; if (xv != null && yv != null) { xs.push(xv); yv_.push(yv); } }
        if (xs.length < 40) return; const mx = mean(xs), my = mean(yv_); let sxy = 0, sxx = 0; xs.forEach((v, i) => { sxy += (v - mx) * (yv_[i] - my); sxx += (v - mx) * (v - mx); });
        if (!sxx) return; const b = sxy / sxx; let rss = 0; xs.forEach((v, i) => { const e = yv_[i] - my - b * (v - mx); rss += e * e; }); const se = Math.sqrt(rss / (xs.length - 2) / sxx), st = STEP[d] || 1;
        outv.push({ d, eff: b * st, ci: 1.96 * se * st, n: xs.length, bin: false });
      }
    });
    outv.forEach((e) => { e.sig = Math.abs(e.eff) > e.ci; const bt = betterOf(o); e.good = bt ? Math.sign(e.eff) === bt : null; });
    outv.sort((a, b) => (b.sig - a.sig) || (Math.abs(b.eff) - Math.abs(a.eff)));
    return { list: outv, sdY };
  }

  // the chart behind one effect: your nights grouped by the input, each group's average against your normal
  function effectDetail(o, e) {
    const L = computeLinks(), n = H.S.dates.length, y = L.detr(o), x = L.col(e.d), lag = lagOf(e.d) - lagOf(o), pts = [];
    for (let i = Math.max(0, lag); i < n; i++) { const xv = x[i - lag], yv = y[i]; if (xv != null && yv != null) pts.push([xv, yv]); }
    let groups;
    if (e.bin) groups = [[0, 'No'], [1, 'Yes']].map(([g, t]) => { const v = pts.filter((p) => (p[0] >= .5 ? 1 : 0) === g).map((p) => p[1]); return { t, v }; });
    else { const xs = pts.map((p) => p[0]).sort((a, b) => a - b), q = [0, .17, .34, .5, .67, .84, 1].map((f) => xs[Math.min(xs.length - 1, Math.floor(f * (xs.length - 1)))]); groups = [];
      for (let j = 0; j < 6; j++) { const lo = q[j], hi = q[j + 1], v = pts.filter((p) => (j === 5 ? p[0] >= lo && p[0] <= hi : p[0] >= lo && p[0] < hi)).map((p) => p[1]); if (v.length >= 5) groups.push({ t: tickText(e.d, lo) + (hi !== lo ? '–' + tickText(e.d, hi) : ''), v, mid: (lo + hi) / 2 }); } }
    groups.forEach((g) => { g.m = mean(g.v); g.ci = 1.96 * Math.sqrt((variance(g.v, g.m) || 0) / g.v.length); });
    const W = 560, Hh = 210, pl = 46, pr = 10, pt = 14, pb = 40, iw = W - pl - pr, ih = Hh - pt - pb;
    const ext = Math.max(1e-6, ...groups.map((g) => Math.abs(g.m) + g.ci)) * 1.25, yS = (v) => pt + ih / 2 - v / ext * ih / 2, gx = (j) => pl + iw * (j + .5) / groups.length;
    const svg = sv('svg', { viewBox: '0 0 ' + W + ' ' + Hh, class: 'hud-svg', preserveAspectRatio: 'xMidYMid meet' });
    svg.appendChild(sv('defs', {}, [sv('filter', { id: 'glw', x: '-50%', y: '-50%', width: '200%', height: '200%' }, [sv('feGaussianBlur', { stdDeviation: '2.2', result: 'b' }), sv('feMerge', {}, [sv('feMergeNode', { in: 'b' }), sv('feMergeNode', { in: 'SourceGraphic' })])])]));
    [ext * .8, ext * .4, 0, -ext * .4, -ext * .8].forEach((v) => { svg.appendChild(sv('line', { x1: pl, x2: W - pr, y1: yS(v), y2: yS(v), class: v === 0 ? 'zero' : 'grid' })); const t = sv('text', { x: pl - 6, y: yS(v) + 3, class: 'ax', 'text-anchor': 'end' }); t.textContent = v === 0 ? 'normal' : unitDiff(o, v).replace(/ (ms|bpm|pts|min)$/, ''); svg.appendChild(t); });
    const bt = betterOf(o), colFor = (m) => (bt ? (Math.sign(m) === bt ? COL.green : COL.red) : COL.cyan);
    groups.forEach((g, j) => { const cx = gx(j), bw = Math.min(46, iw / groups.length * .5);
      g.v.forEach((v, k) => { if (k % Math.max(1, Math.floor(g.v.length / 80))) return; svg.appendChild(sv('circle', { cx: cx + ((k * 37) % 23 - 11) / 23 * bw, cy: yS(clamp(v, -ext, ext)), r: 1.6, class: 'pt' })); });
      svg.appendChild(sv('rect', { x: cx - bw / 2, y: Math.min(yS(g.m), yS(0)), width: bw, height: Math.max(1, Math.abs(yS(g.m) - yS(0))), rx: 3, fill: colFor(g.m), opacity: .35 }));
      svg.appendChild(sv('line', { x1: cx, x2: cx, y1: yS(g.m - g.ci), y2: yS(g.m + g.ci), stroke: colFor(g.m), 'stroke-width': 2 }));
      svg.appendChild(sv('circle', { cx, cy: yS(g.m), r: 4.5, fill: colFor(g.m), filter: 'url(#glw)' }));
      const t = sv('text', { x: cx, y: Hh - pb + 15, class: 'ax', 'text-anchor': 'middle' }); t.textContent = g.t; svg.appendChild(t);
      const t2 = sv('text', { x: cx, y: Hh - pb + 28, class: 'ax dim', 'text-anchor': 'middle' }); t2.textContent = g.v.length + ' nights'; svg.appendChild(t2);
      const t3 = sv('text', { x: cx + bw / 2 + 3, y: yS(g.m) + 3, class: 'val' }); t3.textContent = unitDiff(o, g.m); svg.appendChild(t3); });
    if (!e.bin) { const path = groups.map((g, j) => (j ? 'L' : 'M') + gx(j) + ' ' + yS(g.m)).join(' '); svg.insertBefore(sv('path', { d: path, class: 'trend', filter: 'url(#glw)' }), svg.childNodes[1]); }
    const cap = h('div', { class: 'hud-cap' }, [(e.bin ? 'Your nights split by ' : 'Your nights grouped by ') + lowerFirst(axisName(e.d)) + '. Each bar is how far ' + (OUT_SHORT[o] === 'HRV' ? 'HRV' : lowerFirst(OUT_SHORT[o])) + ' sat from your normal on those nights; the line through it is the uncertainty. Dots are single nights.']);
    return h('div', { class: 'hud-detail' }, [cap, svg]);
  }

  const EF = { o: 'avg_hrv', open: null };
  function effectsCard() {
    const card = panel('What moves your results', null, 'span2 a-eff');
    card.appendChild(h('div', { class: 'hud-cap' }, ['How much each thing you do shifts a result, in real units, compared with your normal for the four weeks before. The bar around each dot is the 95% range: if it crosses the centre line, the effect could be zero.']));
    const pick = chips(OUT_PICK.filter(([k]) => H.MK[k]), (k) => { EF.o = k; EF.open = null; paint(); }, EF.o); card.appendChild(pick);
    const body = h('div', { class: 'hud-eff' }); card.appendChild(body);
    function paint() {
      body.innerHTML = ''; const { list, sdY } = effectsFor(EF.o), o = EF.o, on = OUT_SHORT[o];
      if (!list.length) { body.appendChild(h('div', { class: 'hud-msg' }, ['Not enough data yet.'])); return; }
      const shown = list.filter((e) => e.sig).concat(list.filter((e) => !e.sig).slice(0, Math.max(0, 7 - list.filter((e) => e.sig).length)));
      const M = Math.max(sdY * .5, ...shown.map((e) => Math.abs(e.eff) + e.ci)) * 1.1, pc = (v) => 50 + v / M * 50;
      body.appendChild(h('div', { class: 'eff-row eff-hd' }, [h('span', { class: 'lab' }, ['']), h('span', { class: 'val' }, ['Effect']), h('div', { class: 'eff-scale' }, [h('span', {}, [unitDiff(o, -M)]), h('span', {}, ['none']), h('span', {}, [unitDiff(o, M)])])]));
      shown.forEach((e, i) => {
        const col = !e.sig ? COL.soft : e.good === false ? COL.red : e.good === true ? COL.green : COL.cyan;
        const track = h('div', { class: 'eff-track' }, [h('i', { class: 'z' }), h('i', { class: 'ci', style: 'left:' + clamp(pc(e.eff - e.ci), 0, 100) + '%;width:' + (clamp(pc(e.eff + e.ci), 0, 100) - clamp(pc(e.eff - e.ci), 0, 100)) + '%;background:' + col }), h('i', { class: 'dot', style: 'left:' + clamp(pc(e.eff), 0, 100) + '%;background:' + col + ';box-shadow:0 0 0 3px color-mix(in srgb, ' + col + ' 25%, transparent),0 0 10px ' + col + ';animation-delay:' + (i * 60) + 'ms' })]);
        const row = h('button', { class: 'eff-row' + (e.sig ? '' : ' ns') + (EF.open === e.d ? ' open' : ''), type: 'button' }, [h('span', { class: 'lab' }, [EFF_LABEL[e.d] || axisName(e.d)]), h('span', { class: 'val', style: e.sig ? 'color:' + col : '' }, [unitDiff(o, e.eff) + ' ' + unitPM(o, e.ci)]), track]);
        row.addEventListener('click', () => { EF.open = EF.open === e.d ? null : e.d; paint(); });
        body.appendChild(row); if (EF.open === e.d) body.appendChild(effectDetail(o, e));
      });
      const best = list.find((e) => e.sig && e.good === false), helps = list.find((e) => e.sig && e.good === true);
      body.appendChild(h('div', { class: 'hud-foot' }, [(best ? 'Biggest cost to your ' + (on === 'HRV' ? 'HRV' : lowerFirst(on)) + ': ' + lowerFirst(EFF_LABEL[best.d] || axisName(best.d)) + ' (' + unitDiff(o, best.eff) + '). ' : '') + (helps ? 'Biggest help: ' + lowerFirst(EFF_LABEL[helps.d] || axisName(helps.d)) + ' (' + unitDiff(o, helps.eff) + '). ' : '') + 'For scale, your ' + (on === 'HRV' ? 'HRV' : lowerFirst(on)) + ' normally moves ' + unitPM(o, sdY) + ' from night to night. Faded rows are not clear yet. Tap a row to see the nights behind it. Habits that tend to happen together (drinking and late nights) can share credit; an experiment separates them.']));
    }
    paint(); return card;
  }

  // ---- tonight's forecast: one model per result, fitted on deviations from your normal so all the levers are weighed together
  function fitForecast(o) {
    const L = computeLinks(), S = H.S, n = S.dates.length, y = L.detr(o);
    const liftOK = (S.lifts || []).length >= 8;
    const X = [['bedtime', (i) => L.detr('bedtime')[i]], ['over_pint', (i) => L.col('over_pint')[i - 1]], ['load', (i) => { const v = L.col('load')[i - 1]; return v == null ? null : v; }]].concat(liftOK ? [['lift', (i) => L.col('lift')[i - 1]]] : []);
    const rows = [], Y = [];
    for (let i = 1; i < n; i++) { if (y[i] == null) continue; const r = X.map(([, f]) => f(i)); if (r[0] == null || r[1] == null) continue; rows.push(r.map((v) => (v == null ? 0 : v))); Y.push(y[i]); }
    const k = X.length; if (rows.length < 60) return null;
    const mx = X.map((_, j) => mean(rows.map((r) => r[j]))), my = mean(Y), A = Array.from({ length: k }, () => new Array(k).fill(0)), bv = new Array(k).fill(0);
    rows.forEach((r, t) => { for (let a = 0; a < k; a++) { bv[a] += (r[a] - mx[a]) * (Y[t] - my); for (let c = 0; c < k; c++) A[a][c] += (r[a] - mx[a]) * (r[c] - mx[c]); } });
    for (let a = 0; a < k; a++) A[a][a] += 1e-6 * (A[a][a] || 1);
    // solve A beta = bv (Gaussian elimination)
    const M_ = A.map((r, i) => r.concat([bv[i]]));
    for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(M_[r][c]) > Math.abs(M_[p][c])) p = r; [M_[c], M_[p]] = [M_[p], M_[c]]; const pv = M_[c][c] || 1e-9; for (let r = 0; r < k; r++) if (r !== c) { const f = M_[r][c] / pv; for (let q = c; q <= k; q++) M_[r][q] -= f * M_[c][q]; } }
    const beta = M_.map((r, i) => r[k] / (r[i] || 1e-9));
    let rss = 0; rows.forEach((r, t) => { let p = my; for (let a = 0; a < k; a++) p += beta[a] * (r[a] - mx[a]); rss += (Y[t] - p) ** 2; });
    const recent = L.col(o).filter((v) => v != null).slice(-28), normal = mean(recent);
    const bedRecent = L.col('bedtime').filter((v) => v != null).slice(-28), bedNorm = mean(bedRecent);
    return { o, X: X.map(([kk]) => kk), beta, mx, my, sd: Math.sqrt(rss / Math.max(1, rows.length - k - 1)), n: rows.length, normal, bedNorm, liftOK };
  }
  function predict(F, plan) {
    const v = { bedtime: plan.bed - F.bedNorm, over_pint: plan.drinks >= 2 ? 1 : 0, load: plan.load, lift: plan.lift ? 1 : 0 };
    let p = F.my; F.X.forEach((k, a) => { p += F.beta[a] * (v[k] - F.mx[a]); }); return F.normal + p;
  }
  const FC = { plan: null };
  function forecastCard(A) {
    const card = panel('Tonight’s forecast', null, 'span2 a-fore');
    const outs = [['avg_hrv', 'HRV'], ['sleep_rhr', 'Resting HR'], ['sleep_score', 'Sleep score']].filter(([k]) => H.MK[k]);
    const Fs = outs.map(([k, t]) => [fitForecast(k), t]).filter(([F]) => F);
    if (!Fs.length) { card.appendChild(h('div', { class: 'hud-msg' }, ['Not enough nights yet for a forecast.'])); return card; }
    card.appendChild(h('div', { class: 'hud-cap' }, ['Set tonight’s plan to see what tomorrow morning’s numbers are likely to be, based on how nights like it have gone for you.']));
    const S = H.S, L = computeLinks(), loads = L.col('load').filter((v) => v != null && v > 0).sort((a, b) => a - b), q = (f) => (loads.length ? loads[Math.floor(f * (loads.length - 1))] : 0);
    const TRAIN = [['none', 'Rest', 0], ['easy', 'Easy', q(.3)], ['moderate', 'Moderate', q(.6)], ['hard', 'Hard', q(.9)]];
    const todayLoad = S.D[A.calToday] && (S.D[A.calToday].load || 0) - (S.D[A.calToday].lift_load || 0), todayT = todayLoad > 0 ? TRAIN.reduce((a, b) => (Math.abs(b[2] - todayLoad) < Math.abs(a[2] - todayLoad) ? b : a))[0] : 'none';
    const P = FC.plan || (FC.plan = { bed: Math.round((Fs[0][0].bedNorm) * 4) / 4, drinks: 0, train: todayT, lift: (S.lifts || []).some((l) => l.date === A.calToday) });
    const tiles = h('div', { class: 'fc-tiles' }), helps = h('div', { class: 'hud-list' });
    const liftLoads = (S.lifts || []).map((l) => l.load).filter((v) => v > 0).sort((a, b) => a - b), liftLoad = liftLoads.length ? liftLoads[liftLoads.length >> 1] : 0;
    const planOf = (p) => ({ bed: p.bed, drinks: p.drinks, load: (TRAIN.find((t) => t[0] === p.train) || TRAIN[0])[2] + (p.lift ? liftLoad : 0), lift: p.lift });
    function paint() {
      tiles.innerHTML = ''; helps.innerHTML = '';
      Fs.forEach(([F, t]) => { const pr = predict(F, planOf(P)), d = pr - F.normal, b = betterOf(F.o), good = b ? Math.sign(d) === b : null, small = Math.abs(d) < F.sd * .15;
        tiles.appendChild(h('div', { class: 'fc-tile ' + (small ? '' : good ? 'up' : 'dn') }, [h('div', { class: 'k' }, [t]), h('div', { class: 'v' }, [fmtV(F.o, pr)]), h('div', { class: 'd' }, [small ? 'about normal' : unitDiff(F.o, d) + ' vs normal']), h('div', { class: 'r' }, ['likely ' + fmtV(F.o, pr - 1.28 * F.sd).replace(/ (ms|bpm|pts)$/, '') + '–' + fmtV(F.o, pr + 1.28 * F.sd)])])); });
      // the single change that helps HRV (or the first result) most
      const F0 = Fs[0][0], base = predict(F0, planOf(P)), b0 = betterOf(F0.o) || 1, opts = [];
      [22.5, 23, 23.5].forEach((bt) => { if (bt < P.bed) opts.push(['In bed by ' + H.clock(bt), Object.assign({}, P, { bed: bt })]); });
      if (P.drinks >= 2) opts.push(['Stop at one drink', Object.assign({}, P, { drinks: 1 })]);
      TRAIN.forEach((tr) => { if (tr[0] !== P.train) opts.push([(tr[0] === 'none' ? 'Rest instead of training' : tr[1] + ' training instead'), Object.assign({}, P, { train: tr[0] })]); });
      const ranked = opts.map(([txt, p]) => [txt, (predict(F0, planOf(p)) - base) * b0]).filter(([, g]) => g > F0.sd * .05).sort((a, b) => b[1] - a[1]).slice(0, 3);
      if (!ranked.length) helps.appendChild(h('div', { class: 'hud-msg' }, ['This plan is already about as good as it gets for tomorrow.']));
      ranked.forEach(([txt, g]) => helps.appendChild(h('div', { class: 'hud-row good' }, [h('div', { class: 'txt' }, [txt + ': ' + Fs[0][1] + ' ' + unitDiff(F0.o, g * b0)])])));
    }
    const sBed = slider('Bedtime', 21.5, 26, .25, P.bed, (x) => H.clock(x), (x) => { P.bed = x; paint(); });
    const sDr = slider('Drinks tonight (pints)', 0, 6, 1, P.drinks, (x) => (x === 0 ? 'None' : x + (x === 1 ? ' pint' : ' pints')), (x) => { P.drinks = x; paint(); });
    const tCh = chips(TRAIN.map(([k, t]) => [k, t]), (k) => { P.train = k; paint(); }, P.train);
    const lCh = Fs[0][0].liftOK ? chips([['no', 'No'], ['yes', 'Yes']], (k) => { P.lift = k === 'yes'; paint(); }, P.lift ? 'yes' : 'no') : h('div', { class: 'hud-msg' }, ['Lifting joins the forecast once 8 sessions are logged (' + (S.lifts || []).length + ' so far).']);
    card.appendChild(tiles);
    card.appendChild(h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Tonight’s plan']), sBed, sDr, h('div', { class: 'st' }, ['Training today']), tCh, h('div', { class: 'st' }, ['Lifted today']), lCh]));
    card.appendChild(h('div', { class: 'hud-sub' }, ['What would help most'])); card.appendChild(helps);
    card.appendChild(h('div', { class: 'hud-foot' }, ['Weighs bedtime, drinking and training together from ' + Fs[0][0].n + ' nights, so each gets its own share. "Likely" is the range most nights land in. Training uses Garmin and Strava load, which ' + (A.actGap != null && A.actGap > 10 ? 'has not synced since ' + H.fmtDay(A.lastAct) + '.' : 'is up to date.')]));
    paint(); return card;
  }

  // ---- experiments: a planned change, judged against your normal before it started
  const EXP_T = [['drink_weeknights', 'No drinks Sun–Thu'], ['drink_none', 'No drinks at all'], ['bed_2300', 'In bed by 23:00'], ['lift3', 'Lift 3 times a week'], ['custom', 'Something else']];
  const XP = { rows: null, loading: false, err: '', form: false, del: null };
  function expEval(x, todayStr) {
    const S = H.S, s0 = H.dayNum(x.start_date), e0 = H.dayNum(x.stopped_at || x.end_date), t0 = H.dayNum(todayStr), upto = Math.min(e0, t0), days = Math.max(0, upto - s0 + 1), total = e0 - s0 + 1;
    const vals = (k, a, b) => { const out = []; for (let d = a; d <= b; d++) { const r = S.D[H.dayStr(d)]; if (r && num(r[k])) out.push(r[k]); } return out; };
    const res = (x.outcomes || ['avg_hrv', 'sleep_rhr', 'sleep_score']).filter((k) => H.MK[k]).map((k) => { const during = vals(k, s0 + 1, upto + 1), before = vals(k, s0 - 28, s0); if (during.length < 3 || before.length < 7) return { k, n: during.length };
      const md = mean(during), mb = mean(before), ci = 1.96 * Math.sqrt((variance(during, md) || 0) / during.length + (variance(before, mb) || 0) / before.length); return { k, md, mb, diff: md - mb, ci, n: during.length, clear: Math.abs(md - mb) > ci }; });
    let adh = null; const dr = (d) => { const r = S.D[H.dayStr(d)]; return r ? r.over_pint : null; };
    if (x.kind === 'drink_weeknights' || x.kind === 'drink_none') { let ok = 0, all = 0; for (let d = s0; d <= upto; d++) { const wd = new Date((d) * 864e5).getUTCDay(); if (x.kind === 'drink_weeknights' && (wd === 5 || wd === 6)) continue; const v = dr(d); if (v == null) continue; all++; if (!v) ok++; } adh = all ? [ok, all, 'nights kept'] : null; }
    if (x.kind === 'bed_2300') { let ok = 0, all = 0; for (let d = s0 + 1; d <= upto + 1; d++) { const r = S.D[H.dayStr(d)]; if (!r || !num(r.bedtime)) continue; all++; if (r.bedtime <= 23.1) ok++; } adh = all ? [ok, all, 'nights in bed by 23:00'] : null; }
    if (x.kind === 'lift3') { const n_ = (S.lifts || []).filter((l) => l.date >= x.start_date && l.date <= H.dayStr(upto)).length, wk = Math.max(1, days / 7); adh = [n_, Math.round(wk * 3), 'sessions of the target'] ; }
    return { days, total, res, adh, done: t0 >= e0 || !!x.stopped_at };
  }
  function experimentsCard(A, rerender) {
    const card = panel('Experiments', null, 'span2 a-exp'), body = h('div', {}); card.appendChild(h('div', { class: 'hud-cap' }, ['Your history can’t fully separate habits that come together. A test can: change one thing for a few weeks, and see if your numbers move more than they normally would.'])); card.appendChild(body);
    function paint() {
      body.innerHTML = '';
      if (XP.rows == null) { body.appendChild(h('div', { class: 'hud-scan' }, [XP.err ? 'Could not load experiments: ' + XP.err : 'Loading…'])); return; }
      XP.rows.forEach((x) => { const E = expEval(x, A.calToday), pct = Math.min(100, Math.round(E.days / E.total * 100));
        const box = h('div', { class: 'xp' }, [h('div', { class: 'xp-h' }, [h('b', {}, [x.title]), h('span', {}, [H.fmtShort(H.dayNum(x.start_date)) + ' → ' + H.fmtShort(H.dayNum(x.stopped_at || x.end_date))])]), h('div', { class: 'xp-bar' }, [h('i', { style: 'width:' + pct + '%' })]), h('div', { class: 'xp-sub' }, [E.done ? 'Finished' : 'Day ' + E.days + ' of ' + E.total + (E.adh ? ' · ' + E.adh[0] + ' of ' + E.adh[1] + ' ' + E.adh[2] : '')])]);
        E.res.forEach((r) => { const on = OUT_SHORT[r.k] || H.MK[r.k].l; if (r.diff == null) { box.appendChild(h('div', { class: 'xp-r' }, [h('span', {}, [on]), h('span', { class: 'dim' }, ['too early (' + r.n + ' nights)'])])); return; }
          const b = betterOf(r.k), good = b ? Math.sign(r.diff) === b : null, verdict = !r.clear ? (E.days < 14 ? 'no clear change yet' : 'no clear change') : good ? 'clearly better' : 'clearly worse';
          box.appendChild(h('div', { class: 'xp-r ' + (r.clear ? (good ? 'up' : 'dn') : '') }, [h('span', {}, [on]), h('span', { class: 'n' }, [fmtV(r.k, r.mb) + ' → ' + fmtV(r.k, r.md)]), h('span', { class: 'v' }, [unitDiff(r.k, r.diff) + ' ' + unitPM(r.k, r.ci) + ' · ' + verdict])])); });
        const acts = h('div', { class: 'hud-row2' });
        if (!E.done) { const stop = h('button', { class: 'hud-btn', type: 'button' }, ['End now']); stop.addEventListener('click', () => H.supa.from('health_experiments').update({ stopped_at: A.calToday }).eq('id', x.id).then((r) => { if (!r.error) { x.stopped_at = A.calToday; paint(); } })); acts.appendChild(stop); }
        const del = h('button', { class: 'hud-btn', type: 'button' }, [XP.del === x.id ? 'Tap again to delete' : 'Delete']); del.addEventListener('click', () => { if (XP.del !== x.id) { XP.del = x.id; paint(); return; } H.supa.from('health_experiments').delete().eq('id', x.id).then((r) => { if (!r.error) { XP.rows = XP.rows.filter((q) => q.id !== x.id); XP.del = null; paint(); } }); }); acts.appendChild(del);
        box.appendChild(acts); body.appendChild(box); });
      if (!XP.rows.length && !XP.form) body.appendChild(h('div', { class: 'hud-msg' }, ['No experiments yet. A good first one: no drinks Sunday to Thursday for three weeks, since drinking shows the clearest link with your numbers.']));
      if (!XP.form) { const nb = h('button', { class: 'hud-play', type: 'button' }, [h('b', {}, ['+']), h('span', {}, ['Start an experiment', h('small', {}, ['Pick a change and a length; the app does the comparison'])])]); nb.addEventListener('click', () => { XP.form = true; paint(); }); body.appendChild(nb); return; }
      const F_ = { kind: 'drink_weeknights', weeks: 3, title: '' }; const ti = h('input', { type: 'text', class: 'hud-in', placeholder: 'Describe the change', style: 'display:none' });
      const kc = chips(EXP_T, (k) => { F_.kind = k; ti.style.display = k === 'custom' ? '' : 'none'; }, F_.kind), wc = chips([[2, '2 weeks'], [3, '3 weeks'], [4, '4 weeks']], (w) => { F_.weeks = w; }, 3);
      const go = h('button', { class: 'hud-btn on', type: 'button' }, ['Start today']), cancel = h('button', { class: 'hud-btn', type: 'button' }, ['Cancel']);
      cancel.addEventListener('click', () => { XP.form = false; paint(); });
      go.addEventListener('click', () => { const title = F_.kind === 'custom' ? (ti.value || '').trim() : (EXP_T.find((t) => t[0] === F_.kind) || [])[1]; if (!title) { ti.focus(); return; } go.textContent = 'Starting…';
        const row = { title: title.slice(0, 80), kind: F_.kind, start_date: A.calToday, end_date: H.addDays(A.calToday, F_.weeks * 7 - 1), outcomes: ['avg_hrv', 'sleep_rhr', 'sleep_score'] };
        H.supa.from('health_experiments').insert(row).select().single().then((r) => { if (r.error) { go.textContent = 'Failed: ' + r.error.message; return; } XP.rows.unshift(r.data); XP.form = false; paint(); }); });
      body.appendChild(h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['New experiment']), h('div', { class: 'st' }, ['Change']), kc, ti, h('div', { class: 'st' }, ['Length']), wc, h('div', { class: 'hud-row2' }, [go, cancel]), h('p', { class: 'hint' }, ['Compared with your four weeks before the start. Keep everything else as normal as you can.'])]));
    }
    if (XP.rows == null && !XP.loading) { XP.loading = true; H.supa.from('health_experiments').select('*').order('start_date', { ascending: false }).then((r) => { XP.loading = false; if (r.error) { XP.err = r.error.message; XP.rows = null; } else XP.rows = r.data || []; paint(); }, (e) => { XP.loading = false; XP.err = String(e); paint(); }); }
    paint(); return card;
  }

  // ---- timeline: a measure over time, your normal band, and what happened along the way
  const TLs = { k: 'avg_hrv', days: 90 };
  function timelineCard(A) {
    const card = panel('Timeline', null, 'span4 a-time');
    card.appendChild(h('div', { class: 'hud-cap' }, ['A measure over time against your normal (the shaded band), with what you did marked underneath. Hover or tap for a day’s details.']));
    const ctl = h('div', { class: 'hud-ctl' }, [chips(OUT_PICK.filter(([k]) => H.MK[k]), (k) => { TLs.k = k; draw(); }, TLs.k), chips([[30, '30 d'], [90, '90 d'], [180, '6 mo'], [365, '1 yr']], (d) => { TLs.days = d; draw(); }, TLs.days)]);
    const wrap = h('div', { class: 'tl-wrap' }), read = h('div', { class: 'hud-read tl-read' }, [' ']); card.appendChild(ctl); card.appendChild(wrap); card.appendChild(read);
    function draw() {
      wrap.innerHTML = ''; const S = H.S, k = TLs.k, endN = H.dayNum(A.calToday), startN = endN - TLs.days + 1, days = []; for (let d = startN; d <= endN; d++) days.push(d);
      const val = (d) => { const r = S.D[H.dayStr(d)]; return r && num(r[k]) ? r[k] : null; };
      // normal: trailing 28-day mean and spread, as on the rest of the page
      const band = days.map((d) => { const v = []; for (let j = d - 28; j < d; j++) { const x = val(j); if (x != null) v.push(x); } if (v.length < 7) return null; const m = mean(v); return [m, Math.sqrt(variance(v, m) || 0)]; });
      const avg7 = days.map((d) => { const v = []; for (let j = d - 6; j <= d; j++) { const x = val(j); if (x != null) v.push(x); } return v.length >= 3 ? mean(v) : null; });
      const all = days.map(val).filter((v) => v != null).concat(band.filter(Boolean).flatMap(([m, s_]) => [m - s_, m + s_])); if (!all.length) { wrap.appendChild(h('div', { class: 'hud-msg' }, ['No data in this range.'])); return; }
      const W = Math.max(320, wrap.clientWidth || 900), lanes = [['Drinks', COL.amber], ['Lifts', COL.cyan], ['Runs', COL.green], ['Rides', COL.violet]], LH = 15, Hh = 220 + lanes.length * LH + 30, pl = 46, pr = 12, pt = 12, ch = 200, iw = W - pl - pr;
      let lo = Math.min(...all), hi = Math.max(...all); const pad = (hi - lo) * .08 || 1; lo -= pad; hi += pad;
      const xS = (d) => pl + (d - startN + .5) / days.length * iw, yS = (v) => pt + ch - (v - lo) / (hi - lo) * ch;
      const svg = sv('svg', { viewBox: '0 0 ' + W + ' ' + Hh, class: 'hud-svg tl', width: W, height: Hh });
      svg.appendChild(sv('defs', {}, [sv('filter', { id: 'tlg', x: '-20%', y: '-50%', width: '140%', height: '200%' }, [sv('feGaussianBlur', { stdDeviation: '2.5', result: 'b' }), sv('feMerge', {}, [sv('feMergeNode', { in: 'b' }), sv('feMergeNode', { in: 'SourceGraphic' })])]), sv('linearGradient', { id: 'tlf', x1: 0, x2: 0, y1: 0, y2: 1 }, [sv('stop', { offset: '0', 'stop-color': COL.cyan, 'stop-opacity': '.22' }), sv('stop', { offset: '1', 'stop-color': COL.cyan, 'stop-opacity': '0' })])]));
      tickVals(k, lo, hi, 5).forEach((v) => { svg.appendChild(sv('line', { x1: pl, x2: W - pr, y1: yS(v), y2: yS(v), class: 'grid' })); const t = sv('text', { x: pl - 6, y: yS(v) + 3, class: 'ax', 'text-anchor': 'end' }); t.textContent = tickText(k, v); svg.appendChild(t); });
      // trips as bands
      (S.trips || []).forEach((t) => { const a = Math.max(startN, H.dayNum(t.start_date)), b = Math.min(endN, H.dayNum(t.end_date)); if (a > b) return; svg.appendChild(sv('rect', { x: xS(a) - iw / days.length / 2, y: pt, width: (b - a + 1) * iw / days.length, height: ch, fill: COL.amber, opacity: .1 })); const tt = sv('text', { x: xS(a) + 2, y: pt + 10, class: 'ax amber' }); tt.textContent = t.place; svg.appendChild(tt); });
      // normal band
      let up = '', dn = ''; band.forEach((b, j) => { if (!b) return; const x = xS(days[j]); up += (up ? 'L' : 'M') + x + ' ' + yS(b[0] + b[1]); dn = 'L' + x + ' ' + yS(b[0] - b[1]) + dn; });
      if (up) svg.appendChild(sv('path', { d: up + dn.replace(/^L/, 'L') + 'Z', class: 'band' }));
      let nl = ''; band.forEach((b, j) => { if (b) nl += (nl ? 'L' : 'M') + xS(days[j]) + ' ' + yS(b[0]); }); if (nl) svg.appendChild(sv('path', { d: nl, class: 'normal' }));
      // daily values and the 7-day line with a soft glow
      days.forEach((d) => { const v = val(d); if (v != null) svg.appendChild(sv('circle', { cx: xS(d), cy: yS(v), r: TLs.days > 180 ? 1.6 : 2.4, class: 'pt' })); });
      let ln = '', area = ''; avg7.forEach((v, j) => { if (v == null) return; const x = xS(days[j]), y = yS(v); ln += (ln ? 'L' : 'M') + x + ' ' + y; }); 
      if (ln) { const first = ln.match(/^M([\d.]+)/)[1], last = ln.match(/([\d.]+) [\d.]+$/)[1]; area = ln + 'L' + last + ' ' + (pt + ch) + 'L' + first + ' ' + (pt + ch) + 'Z'; svg.appendChild(sv('path', { d: area, fill: 'url(#tlf)' })); const p_ = sv('path', { d: ln, class: 'line', filter: 'url(#tlg)' }); svg.appendChild(p_); requestAnimationFrame(() => { try { const L_ = p_.getTotalLength(); p_.style.strokeDasharray = L_; p_.style.strokeDashoffset = L_; requestAnimationFrame(() => { p_.style.transition = 'stroke-dashoffset 1.4s ease'; p_.style.strokeDashoffset = 0; }); } catch (e) {} }); }
      // month ticks
      let lastM = ''; days.forEach((d) => { const dt = new Date(d * 864e5), m = dt.toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }), lab = TLs.days <= 31 ? (dt.getUTCDay() === 1 ? dt.getUTCDate() + ' ' + m : '') : (m !== lastM ? m : ''); if (!lab) return; lastM = m; svg.appendChild(sv('line', { x1: xS(d), x2: xS(d), y1: pt + ch, y2: pt + ch + 4, class: 'grid' })); const t = sv('text', { x: xS(d) + 2, y: pt + ch + 14, class: 'ax' }); t.textContent = lab; svg.appendChild(t); });
      // event lanes
      const ly = (i) => pt + ch + 24 + i * LH;
      lanes.forEach(([t, c], i) => { const tx = sv('text', { x: pl - 6, y: ly(i) + 4, class: 'ax', 'text-anchor': 'end' }); tx.textContent = t; svg.appendChild(tx); svg.appendChild(sv('line', { x1: pl, x2: W - pr, y1: ly(i), y2: ly(i), class: 'lane' })); });
      const mark = (d, i, c, big) => svg.appendChild(sv('rect', { x: xS(d) - Math.max(1.5, iw / days.length * .35), y: ly(i) - (big ? 5 : 4), width: Math.max(3, iw / days.length * .7), height: big ? 10 : 8, rx: 2, fill: c }));
      days.forEach((d) => { const r = S.D[H.dayStr(d)]; if (r && r.over_pint === 1) mark(d, 0, COL.amber, num(r.pints) && r.pints >= 3); });
      (S.lifts || []).forEach((l) => { const d = H.dayNum(l.date); if (d >= startN && d <= endN) mark(d, 1, COL.cyan); });
      S.acts.forEach((a) => { const d = H.dayNum(H.localDate(a.start_time)); if (d < startN || d > endN) return; if (/run/i.test(a.sport || '')) mark(d, 2, COL.green); else if (/ride/i.test(a.sport || '')) mark(d, 3, COL.violet); });
      (S.events || []).forEach((e) => { const d = H.dayNum(e.date); if (d < startN || d > endN) return; svg.appendChild(sv('line', { x1: xS(d), x2: xS(d), y1: pt, y2: pt + ch, class: 'ev' })); const t = sv('text', { x: xS(d) + 3, y: pt + ch - 4, class: 'ax amber' }); t.textContent = e.label; svg.appendChild(t); });
      // cursor
      const cur = sv('line', { x1: 0, x2: 0, y1: pt, y2: Hh - 6, class: 'cur', visibility: 'hidden' }); svg.appendChild(cur);
      const move = (ev) => { const r = svg.getBoundingClientRect(), x = (ev.clientX - r.left) / r.width * W; const d = clamp(Math.round(startN + (x - pl) / iw * days.length - .5), startN, endN), ds = H.dayStr(d), R_ = S.D[ds] || {}, b = band[d - startN];
        cur.setAttribute('x1', xS(d)); cur.setAttribute('x2', xS(d)); cur.setAttribute('visibility', 'visible');
        const ev_ = [R_.over_pint === 1 ? (num(R_.pints) ? R_.pints + ' pints' : 'over a pint') : null, (S.lifts || []).filter((l) => l.date === ds).map((l) => l.name)[0], S.acts.filter((a) => H.localDate(a.start_time) === ds).map((a) => (a.sport || 'activity').toLowerCase())[0], (S.trips || []).filter((t) => t.start_date <= ds && t.end_date >= ds).map((t) => 'away: ' + t.place)[0]].filter(Boolean);
        read.textContent = H.fmtDay(ds) + '  ·  ' + H.MK[k].l + ' ' + fmtV(k, R_[k]) + (b ? '  (normal ' + fmtV(k, b[0]) + ')' : '') + (ev_.length ? '  ·  ' + ev_.join(', ') : ''); };
      svg.addEventListener('pointermove', move); svg.addEventListener('pointerdown', move);
      wrap.appendChild(svg);
    }
    requestAnimationFrame(draw); card._redraw = draw; return card;
  }

  // ======================================================================
  // Walkthrough: spoken steps that drive the 3D view
  // ======================================================================
  let soundOn = true; try { soundOn = localStorage.getItem('health.tourSound') !== '0'; } catch (e) {}
  const canSpeak = 'speechSynthesis' in window && typeof SpeechSynthesisUtterance === 'function';
  let voice = null;
  function pickVoice() { if (!canSpeak) return; const vs = speechSynthesis.getVoices(); voice = vs.find((x) => /en-GB/i.test(x.lang) && /Daniel|Arthur|Google UK English Male|Ryan|Thomas|Oliver/i.test(x.name)) || vs.find((x) => /en-GB/i.test(x.lang)) || vs.find((x) => /^en/i.test(x.lang)) || null; }
  if (canSpeak) { pickVoice(); speechSynthesis.addEventListener && speechSynthesis.addEventListener('voiceschanged', pickVoice); }
  let tour = null;
  function stopSpeech() { if (canSpeak) speechSynthesis.cancel(); }
  // Speaks sentence by sentence (long utterances get cut off in some browsers). Calls done once, with a timer as a safety net.
  function speak(text, done) {
    const readMs = Math.max(3000, text.split(/\s+/).length * 360);
    let fin = false, ended = false; const t0 = performance.now(), end = () => { if (fin || ended) return; ended = true; clearTimeout(guard); const left = readMs * .75 - (performance.now() - t0); setTimeout(() => { if (!fin) { fin = true; done(); } }, Math.max(0, left)); };
    let guard = setTimeout(end, soundOn && canSpeak ? readMs * 1.8 + 1500 : readMs);
    if (!soundOn || !canSpeak) return () => { fin = true; clearTimeout(guard); };
    stopSpeech(); const parts = text.match(/[^.!?]+[.!?]*/g) || [text]; let i = 0;
    const next = () => { if (fin) return; if (i >= parts.length) return end(); const u = new SpeechSynthesisUtterance(parts[i++].trim().replace(/\bHRV\b/g, 'H R V').replace(/\bHR\b/g, 'heart rate').replace(/\bpts\b/g, 'points')); u.lang = 'en-GB'; if (voice) u.voice = voice; u.rate = .94; u.onend = next; u.onerror = next; speechSynthesis.speak(u); };
    next(); return () => { fin = true; clearTimeout(guard); stopSpeech(); };
  }
  function endTour() { if (!tour) return; const t = tour; tour = null; t.cancel && t.cancel(); stopSpeech(); clearTimeout(t.timer); if (t.el && t.el.parentNode) t.el.parentNode.removeChild(t.el); t.vc.card.classList.remove('touring'); if (t.v.freeze) t.v.freeze(false); t.v.anims = []; if (t.v.tourEnd) t.v.tourEnd(); }
  function startTour(vc, v) {
    endTour(); if (!v.tour) return; const steps = v.tour(); if (!steps.length) return;
    vc.card.scrollIntoView({ behavior: 'smooth', block: 'center' }); if (v.release) v.release(); v.controls.autoRotate = false;
    const cap = h('div', { class: 'cap' }), cnt = h('span', { class: 'cnt' }), bar = h('div', { class: 'prog' }, [h('i', {})]);
    const bBack = h('button', { type: 'button', 'aria-label': 'Previous step' }, ['◀']), bPlay = h('button', { type: 'button', 'aria-label': 'Pause' }, ['❚❚']), bNext = h('button', { type: 'button', 'aria-label': 'Next step' }, ['▶']);
    const bSnd = h('button', { type: 'button', 'aria-label': 'Sound' }, [soundOn ? 'Sound on' : 'Sound off']), bX = h('button', { type: 'button', 'aria-label': 'End walkthrough' }, ['✕']);
    const el = h('div', { class: 'hud-tour' }, [bar, cap, h('div', { class: 'ctl' }, [cnt, bBack, bPlay, bNext, bSnd, bX])]); vc.card.insertBefore(el, vc.card.querySelector('.hud-body')); vc.card.classList.add('touring');
    const T = tour = { vc, v, el, i: -1, playing: true, timer: null, cancel: null };
    function show(i) {
      if (tour !== T) return; T.cancel && T.cancel(); clearTimeout(T.timer); T.i = i; const st = steps[i]; v.anims = []; T.step = (T.step || 0) + 1; const my = T.step;
      cnt.textContent = (i + 1) + ' / ' + steps.length; bar.firstChild.style.width = ((i + 1) / steps.length * 100) + '%';
      if (st.go) st.go();
      let said = false, acted = !st.after; const t0 = performance.now();
      const maybeNext = () => { if (tour !== T || T.step !== my || !said || !acted) return; const wait = Math.max(500, (st.min || 0) - (performance.now() - t0)); T.timer = setTimeout(() => { if (tour === T && T.playing && T.i === i) { if (i < steps.length - 1) show(i + 1); else { bPlay.textContent = '↻'; bPlay.setAttribute('aria-label', 'Replay'); T.playing = false; } } }, wait); };
      if (st.after) st.after(() => { if (T.step !== my) return; acted = true; maybeNext(); });
      // words that depend on numbers are worked out when the step starts, so they describe what the last step showed
      const talk = () => { const text = typeof st.say === 'function' ? st.say() : st.say; cap.textContent = text; T.cancel = speak(text, () => { if (T.step !== my) return; said = true; maybeNext(); }); };
      talk();
    }
    bBack.addEventListener('click', () => { if (T.i > 0) { T.playing = true; bPlay.textContent = '❚❚'; show(T.i - 1); } });
    bNext.addEventListener('click', () => { if (T.i < steps.length - 1) { T.playing = true; bPlay.textContent = '❚❚'; show(T.i + 1); } });
    bPlay.addEventListener('click', () => { if (!T.playing && T.i === steps.length - 1) { T.playing = true; bPlay.textContent = '❚❚'; show(0); return; } T.playing = !T.playing; bPlay.textContent = T.playing ? '❚❚' : '▶▶'; if (T.playing) show(T.i); else { T.cancel && T.cancel(); clearTimeout(T.timer); } });
    bSnd.addEventListener('click', () => { soundOn = !soundOn; try { localStorage.setItem('health.tourSound', soundOn ? '1' : '0'); } catch (e) {} bSnd.textContent = soundOn ? 'Sound on' : 'Sound off'; if (!soundOn) stopSpeech(); show(T.i); });
    bX.addEventListener('click', endTour);
    show(0);
  }

  // ======================================================================
  // Page
  // ======================================================================
  let cur = null;
  function render() {
    const p = document.getElementById('p-command'); if (!p) return;
    readTheme(); endTour(); clearViews(); p.innerHTML = '';
    const A = cur = analyse();
    if (!A) { p.appendChild(h('div', { class: 'hud-card' }, ['No data yet.'])); return; }
    const now = new Date();
    p.appendChild(h('header', { class: 'hud-top' }, [
      h('div', {}, [h('div', { class: 'hud-brand' }, ['Command']), h('div', { class: 'hud-status' }, [h('i', { class: 'pulse ' + A.level }), 'Last night '  + H.fmtDay(A.day) + (A.actGap != null && A.actGap > 10 ? ' · activity feed ' + A.actGap + ' days behind' : '') + (() => { const c = (H.S.ringCal || []).filter((x) => x.f && x.f !== 1).sort((x, y) => x.date < y.date ? -1 : 1); return c.length ? ' · HRV adjusted for sensor changes (' + c.map((x) => '×' + x.f.toFixed(2) + ' at ' + H.fmtShort(H.dayNum(x.date))).join(', ') + ')' : ''; })()])]),
      h('div', { class: 'hud-clock' }, [now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase(), h('b', {}, [now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })])])
    ]));
    const grid = h('div', { class: 'hud-grid' }); p.appendChild(grid);

    // an explained 3D card: title, controls, then the stage with a side panel (what it shows now, legend, how to read)
    function viewCard(title, cap, cls, ctl, stageCls) {
      const card = panel(title, null, cls), tools = h('div', { class: 'hud-tools' }); card.querySelector('.hud-ttl').appendChild(tools);
      if (cap) card.appendChild(h('div', { class: 'hud-cap' }, [cap]));
      if (ctl) card.appendChild(ctl);
      const stage = h('div', { class: 'hud-stage ' + (stageCls || '') }), take = h('div', { class: 'hud-take' }), leg = h('div', {}), how = h('details', { class: 'hud-how' }), play = h('div', {}), tryHost = h('div', {});
      const sideEl = h('div', { class: 'hud-side' }, [play, take, leg, how]); card.appendChild(h('div', { class: 'hud-body' }, [h('div', { class: 'hud-main' }, [stage, tryHost]), sideEl]));
      return { card, tools, stage, take, leg, how, side: sideEl, play, tryHost };
    }
    function fill(vc, v) {
      vc.take.innerHTML = ''; vc.leg.innerHTML = ''; vc.how.innerHTML = ''; vc.play.innerHTML = ''; vc.tryHost.innerHTML = '';
      if (v.tour) { const pb = h('button', { class: 'hud-play', type: 'button' }, [h('b', {}, ['?']), h('span', {}, ['Walk me through it', h('small', {}, [canSpeak ? 'Spoken, step by step, about a minute' : 'Step by step, about a minute'])])]); pb.addEventListener('click', () => startTour(vc, v)); vc.play.appendChild(pb); }
      if (v.tryEl) vc.tryHost.appendChild(v.tryEl);
      if (v.takeaway && v.takeaway.length) { vc.take.appendChild(h('div', { class: 'hud-sub first' }, ['What it shows now'])); v.takeaway.forEach(([b, t]) => vc.take.appendChild(h('p', {}, [h('b', {}, [b]), t]))); }
      if (v.legendEl) vc.leg.appendChild(v.legendEl);
      if (v.how) { vc.how.appendChild(h('summary', {}, ['Written guide'])); const ol = h('ol', {}); v.how.forEach((t) => ol.appendChild(h('li', {}, [t]))); vc.how.appendChild(ol); }
    }
    function tool(vc, text, fn) { const b = h('button', { class: 'hud-btn', type: 'button' }, [text]); b.addEventListener('click', () => fn(b)); vc.tools.appendChild(b); return b; }

    // core
    const coreC = viewCard('Readiness core', 'How ready your body is today, from last night against your own normal.', 'span2 a-core');
    const parts = h('div', { class: 'hud-parts' }); A.comps.forEach((c) => { const w = clamp(50 + c.z * 16.5, 2, 98);
      parts.appendChild(h('div', { class: 'hud-part' }, [h('span', {}, [c.label]), h('span', { class: 'v' }, [fmtV(c.k, c.v)]), h('span', { class: 'bar' }, [h('i', { style: 'left:' + Math.min(50, w) + '%;width:' + Math.abs(w - 50) + '%;background:' + (c.z >= 0 ? COL.green : COL.red) })]), h('span', { class: 'n' }, ['normal ' + fmtV(c.k, c.mu)])])); });
    coreC.side.insertBefore(parts, coreC.leg); grid.appendChild(coreC.card);

    const dir = panel('Directive · ' + new Date(A.calToday + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }), null, 'span2 a-dir directive ' + A.level);
    dir.appendChild(h('div', { class: 'hud-head' }, [A.head]));
    const ul = h('ul', { class: 'hud-ul' }); A.steps.forEach((s_) => ul.appendChild(h('li', {}, [s_]))); dir.appendChild(ul);
    if (A.signals.length) { dir.appendChild(h('div', { class: 'hud-sub' }, ['Signals'])); A.signals.forEach((s_) => dir.appendChild(h('div', { class: 'hud-sig ' + s_.sev }, [h('b', {}, [s_.title]), ' ', s_.text]))); }
    else dir.appendChild(h('div', { class: 'hud-sig cyan' }, [h('b', {}, ['No anomalies']), ' Every measure from last night is within its usual range.']));
    briefingHost = h('div', { class: 'hud-brief' }); dir.appendChild(briefingHost); paintBriefing();
    grid.appendChild(dir);

    // patterns
    const pat = panel('Your patterns', null, ''); const pl = h('div', { class: 'hud-list' });
    pat.appendChild(h('div', { class: 'hud-cap' }, ['Things that have reliably gone with better or worse nights in your own history. Green edge = goes with better numbers, red = worse. The bar shows how consistent the difference is.']));
    if (!A.drivers.length) pl.appendChild(h('div', { class: 'hud-msg' }, ['No clear patterns yet.']));
    A.drivers.forEach((x) => { const strength = clamp(Math.abs(x.t) / 6, .1, 1);
      pl.appendChild(h('div', { class: 'hud-row ' + (x.good === true ? 'good' : x.good === false ? 'bad' : '') }, [h('div', { class: 'txt' }, [driverText(x)]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(strength * 100) + '%' })]), x.na + ' vs ' + x.nb + ' nights'])])); });
    A.pending.forEach((pd) => pl.appendChild(h('div', { class: 'hud-row pending' }, [h('div', { class: 'txt' }, ['Collecting: effect of ' + pd.label]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(pd.have / pd.need * 100) + '%' })]), pd.have + ' of ' + pd.need + ' days'])])));
    pat.appendChild(pl); pat.appendChild(h('div', { class: 'hud-foot' }, ['Only differences unlikely to be chance are shown, strongest first. They are associations, not proof of cause: drinking and travel, for example, often happen together.']));

    // training balance + shifts, stacked in one column
    const LKs = computeLinks();
    // the new flat cards: forecast and effects next to readiness, then the timeline and experiments
    grid.appendChild(forecastCard(A)); grid.appendChild(effectsCard());
    const tlCard = timelineCard(A); grid.appendChild(tlCard); grid.appendChild(experimentsCard(A));
    // the 3D views open on the strongest links unless you have picked your own measures
    if (CL.auto && LKs.bestOut) { const t3 = LKs.topFor(LKs.bestOut, 3, null, true); if (t3.length === 3) { CL.c = LKs.bestOut; CL.x = t3[0].d; CL.y = t3[1].d; CL.z = t3[2].d; } }
    if (SF.auto && LKs.bestOut) { const t2 = LKs.topFor(LKs.bestOut, 2); if (t2.length === 2) { SF.z = LKs.bestOut; SF.x = t2[0].d; SF.y = t2[1].d; } }
    const sideCol = h('div', { class: 'hud-stack a-side' }); grid.appendChild(sideCol);
    const tb = panel('Training balance', null, ''); const gs = h('div', { class: 'hud-gauges' });
    const gauge = (title, val, sub, frac, color) => { const r = 30, c = 2 * Math.PI * r, f = clamp(frac == null ? 0 : frac, 0, 1);
      return h('div', { class: 'hud-gauge' }, [h('div', { class: 'ring', html: '<svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="' + r + '" class="tr"/><circle cx="40" cy="40" r="' + r + '" class="fg" style="stroke:' + color + ';stroke-dasharray:' + (c * f).toFixed(1) + ' ' + c.toFixed(1) + '"/></svg><b>' + val + '</b>' }), h('div', { class: 'gt' }, [title]), h('div', { class: 'gs' }, [sub])]); };
    gs.appendChild(gauge('Lifts this week', A.lifts7.length + '/3', A.liftedToday ? 'Logged today' : A.nextSlot ? 'Next: ' + LIFT_LABEL[A.nextSlot] : '', A.lifts7.length / 3, A.lifts7.length >= 3 ? COL.green : COL.cyan));
    gs.appendChild(gauge('Load ratio', A.acwr == null ? '-' : A.acwr.toFixed(2), A.acwr == null ? 'No recent activities' : A.acwr < .8 ? 'Below your usual' : A.acwr <= 1.3 ? 'Steady' : A.acwr <= 1.5 ? 'Building' : 'Spike', A.acwr == null ? 0 : A.acwr / 2, A.acwr == null ? COL.dim : A.acwr > 1.5 ? COL.red : A.acwr > 1.3 || A.acwr < .8 ? COL.amber : COL.green));
    gs.appendChild(gauge('Zone 2 runs', String(A.z2runs14.length), A.runs14.length + ' runs in 14 days', A.z2runs14.length / 4, COL.teal));
    gs.appendChild(gauge('Activity feed', A.actGap == null ? '-' : A.actGap + 'd', A.lastAct ? 'Last: ' + H.fmtShort(H.dayNum(A.lastAct)) : 'Nothing synced', A.actGap == null ? 0 : 1 - clamp(A.actGap / 14, 0, 1), A.actGap != null && A.actGap > 10 ? COL.red : COL.green));
    tb.appendChild(gs);
    tb.appendChild(h('div', { class: 'hud-foot' }, ['Lifts: sessions logged in Lift in the last 7 days, target 3. Load ratio: training load in the last 7 days against your weekly average over 28; 0.8 to 1.3 is the usual safe band (Garmin and Strava only, not lifting). Zone 2 runs: runs in the last 14 days averaging 122 to 148 bpm. Activity feed: days since the last Garmin or Strava activity arrived.' + (A.actGap != null && A.actGap > 10 ? ' Nothing has arrived since ' + H.fmtDay(A.lastAct) + ', so load and runs read low until the Garmin sync catches up.' : '')]));
    sideCol.appendChild(tb);
    const sh = panel('What has shifted', null, ''); const sl = h('div', { class: 'hud-list' });
    sh.appendChild(h('div', { class: 'hud-cap' }, ['Measures whose last 4 weeks clearly differ from the 4 weeks before.']));
    if (!A.shifts.length) sl.appendChild(h('div', { class: 'hud-msg' }, ['Nothing has moved clearly.']));
    A.shifts.forEach((s_) => sl.appendChild(h('div', { class: 'hud-row ' + (s_.good === true ? 'good' : s_.good === false ? 'bad' : '') }, [h('div', { class: 'txt' }, [H.MK[s_.k].l + ': ' + fmtV(s_.k, s_.ma) + ' over the last 4 weeks, ' + fmtDiff(s_.k, s_.diff) + ' on the 4 before.']), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(clamp(Math.abs(s_.t) / 6, .1, 1) * 100) + '%' })])])])));
    sh.appendChild(sl); sideCol.appendChild(sh);

    // 3D views
    const autoBtn = (obj) => { const b_ = h('button', { class: 'hud-chip' + (obj.auto ? ' on' : ''), type: 'button' }, [obj.auto ? 'Showing strongest links' : 'Show strongest links']); b_.addEventListener('click', () => { obj.auto = true; const y = window.scrollY; render(); window.scrollTo(0, y); }); return b_; };

    const sctl = h('div', { class: 'hud-ctl' });
    sctl.appendChild(metricSelect(DRV, SF.x, (val) => { SF.x = val; SF.auto = false; redraw('surf'); }, 'Input 1')); sctl.appendChild(metricSelect(DRV, SF.y, (val) => { SF.y = val; SF.auto = false; redraw('surf'); }, 'Input 2')); sctl.appendChild(metricSelect(SURF_OUT, SF.z, (val) => { SF.z = val; SF.auto = false; redraw('surf'); }, 'Outcome'));
    sctl.appendChild(autoBtn(SF));
    const surfC = viewCard('Response surface', 'How two things you do together line up with one result that night.', 'span4 a-surf', sctl, 'wide'); grid.appendChild(surfC.card);

    const terC = viewCard('Year at a glance', 'Every measure, week by week for a year, against your usual.', 'span4 a-ter', null, 'wide tallish'); grid.appendChild(terC.card);

    const cards = { core: coreC, surf: surfC, ter: terC }, fns = { core: viewCore, surf: viewSurface, ter: viewTerrain };
    function draw(k) {
      const vc = cards[k], before = views.length; fns[k](vc.stage, A); const v = views[views.length - 1]; if (views.length === before) return; v.kind = k;
      v.home = { p: v.camera.position.clone(), t: v.controls.target.clone() }; fill(vc, v);
      vc.tools.innerHTML = '';
      if (v.tour) tool(vc, '?', () => startTour(vc, v)).classList.add('q');
      if (v.top) { tool(vc, 'Top view', (b) => { const on = b.classList.toggle('on'); v.go(on ? 'top' : 'home'); }); }
      if (k === 'ter') tool(vc, 'Fly along', (b) => { b.textContent = v.toggleFly() ? 'Stop' : 'Fly along'; });
      tool(vc, 'Reset', () => { vc.tools.querySelectorAll('.on').forEach((x) => x.classList.remove('on')); if (v.toggleFly && v._flying) v.toggleFly(); v.go('home'); });
    }
    function redraw(k) { if (tour && tour.v.kind === k) endTour(); const i = views.findIndex((v) => v.kind === k); if (i >= 0) { const v = views.splice(i, 1)[0]; v.io.disconnect(); v.dispose(); } draw(k); }
    Object.keys(cards).forEach((k) => { cards[k].stage.innerHTML = '<div class="hud-scan">Initialising 3D…</div>'; });
    loadThree().then(() => {
      if (cur !== A) return; Object.keys(cards).forEach((k) => { try { draw(k); } catch (e) { cards[k].stage.innerHTML = '<div class="hud-msg warn">3D view failed: ' + String(e.message || e).replace(/[<>&]/g, '') + '</div>'; } });
      if (!looping) { looping = true; loop(); }
    }, () => { Object.keys(cards).forEach((k) => { cards[k].stage.innerHTML = '<div class="hud-msg warn">Could not load the 3D engine. Check your connection.</div>'; }); });
    loadBriefing(A, false);
  }

  if (window.matchMedia) { const mq = matchMedia('(prefers-color-scheme: dark)'); const onScheme = () => { if (visible) render(); }; mq.addEventListener ? mq.addEventListener('change', onScheme) : mq.addListener(onScheme); }
  let rz = null;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => { views.forEach((v) => v.alive && v.resize()); document.querySelectorAll('.a-time').forEach((c) => c._redraw && c._redraw()); }, 150); });
  window.HCommand = {
    attach(bridge) { H = bridge; },
    render() { render(); },
    onTab(name) { visible = name === 'command'; if (!visible) endTour(); document.body.classList.toggle('hudmode', visible); if (!visible) views.forEach((v) => v.release && v.release()); },
    analyse() { return analyse(); },
    _effects(o) { return effectsFor(o); }, _fit(o) { return fitForecast(o); },
    _views: views
  };
})();

/* Command page: insight engine, Claude briefing and orbitable 3D views.
 * Reads the daily table the main app builds (window.HEALTH). Writes nothing except the daily briefing. */
(function () {
  'use strict';
  const T_VER = '0.170.0', CDN = 'https://cdn.jsdelivr.net/npm/three@' + T_VER;
  let THREE = null, OrbitControls = null, CSS2D = null, threeLoading = null;
  function loadThree() {
    if (!threeLoading) threeLoading = Promise.all([
      import(CDN + '/build/three.module.js'),
      import(CDN + '/examples/jsm/controls/OrbitControls.js'),
      import(CDN + '/examples/jsm/renderers/CSS2DRenderer.js')
    ]).then(function (m) { THREE = m[0]; OrbitControls = m[1].OrbitControls; CSS2D = m[2]; })
      .catch(function (e) { threeLoading = null; throw e; });
    return threeLoading;
  }

  const COL = { cyan: '#4fe3ff', teal: '#2ad1c0', green: '#3df5a6', amber: '#ffb547', red: '#ff4d6a', violet: '#9b8cff', dim: '#1d4656', ink: '#d8f6ff' };
  const LEVEL_COL = { go: COL.green, steady: COL.amber, recover: COL.red };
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
    keys.forEach((k) => { if (!H.MK[k]) return; const o = h('option', { value: k }, [H.MK[k].l]); if (k === val) o.selected = true; s.appendChild(o); });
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
    const W = () => host.clientWidth || 320, Hh = () => host.clientHeight || 300;
    const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true });
    renderer.setPixelRatio(Math.min(2, window.devicePixelRatio || 1)); renderer.setSize(W(), Hh()); host.appendChild(renderer.domElement);
    const labels = new CSS2D.CSS2DRenderer(); labels.setSize(W(), Hh()); labels.domElement.className = 'hud-labels'; host.appendChild(labels.domElement);
    const scene = new THREE.Scene(); scene.fog = new THREE.FogExp2(0x02070a, opts.fog || .035);
    const camera = new THREE.PerspectiveCamera(opts.fov || 45, W() / Hh(), .1, 200); camera.position.set(...(opts.cam || [6, 4.5, 7]));
    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true; controls.dampingFactor = .08; controls.autoRotate = !still && opts.spin !== false; controls.autoRotateSpeed = opts.spinSpeed || .6;
    controls.minDistance = opts.minD || 3; controls.maxDistance = opts.maxD || 30; controls.target.set(...(opts.target || [0, 0, 0]));
    const read = h('div', { class: 'hud-read' }); host.appendChild(read);
    const v = { host, renderer, labels, scene, camera, controls, read, tick: null, alive: true, onPick: null };
    // On phones the page must still scroll over a chart, so a chart only takes touches once tapped.
    if (coarse) {
      controls.enabled = false; renderer.domElement.style.touchAction = 'pan-y';
      const gate = h('button', { class: 'hud-gate', type: 'button' }, ['Tap to orbit']);
      const release = h('button', { class: 'hud-release', type: 'button', 'aria-label': 'Stop orbiting' }, ['Done']);
      gate.addEventListener('click', () => { views.forEach((o) => { if (o !== v && o.release) o.release(); }); controls.enabled = true; renderer.domElement.style.touchAction = 'none'; gate.style.display = 'none'; release.style.display = 'block'; });
      v.release = () => { controls.enabled = false; renderer.domElement.style.touchAction = 'pan-y'; gate.style.display = ''; release.style.display = 'none'; };
      release.addEventListener('click', v.release); host.appendChild(gate); host.appendChild(release);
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
    v.runAnims = () => { if (!v.anims.length) return; const now = performance.now(); v.anims = v.anims.filter((a) => { const k = Math.min(1, (now - a.t0) / a.ms); a.fn(ease(k)); if (k >= 1) { if (a.done) a.done(); return false; } return true; }); };
    v.go = (name) => { const pr = name === 'top' && v.top ? v.top() : v.home; if (!pr) return; controls.autoRotate = false; camera.position.copy(pr.p); controls.target.copy(pr.t); camera.updateProjectionMatrix(); controls.update(); };
    v.resize = () => { const w = W(), hh = Hh(); renderer.setSize(w, hh); labels.setSize(w, hh); camera.aspect = w / hh; camera.updateProjectionMatrix(); };
    v.dispose = () => { v.alive = false; controls.dispose(); scene.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) [].concat(o.material).forEach((m) => { if (m.map) m.map.dispose(); m.dispose(); }); }); renderer.dispose(); renderer.forceContextLoss && renderer.forceContextLoss(); };
    const io = new IntersectionObserver((en) => { v.onScreen = en[0].isIntersecting; }, { threshold: 0 }); io.observe(host); v.io = io;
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
    if (better) { const a = new THREE.Color(COL.red), m = new THREE.Color(COL.amber), b = new THREE.Color(COL.green); return t < .5 ? c.copy(a).lerp(m, t * 2) : c.copy(m).lerp(b, (t - .5) * 2); }
    return c.copy(new THREE.Color(COL.violet)).lerp(new THREE.Color(COL.cyan), t);
  }
  function floorGrid(scene, size, y) { const g = new THREE.GridHelper(size, size * 2, 0x1d4656, 0x0d2530); g.position.y = y; g.material.transparent = true; g.material.opacity = .55; scene.add(g); return g; }
  function loop() {
    requestAnimationFrame(loop); if (!visible || document.hidden) return; const t = performance.now() / 1000;
    views.forEach((v) => { if (!v.alive || v.onScreen === false) return; v.runAnims(); v.controls.update(); if (v.tick) v.tick(t); v.renderer.render(v.scene, v.camera); v.labels.render(v.scene, v.camera); });
  }
  let looping = false;
  function clearViews() { views.splice(0).forEach((v) => { v.io.disconnect(); v.dispose(); }); }

  function gradientLegend(title, lo, hi, better) {
    const g = better === 1 ? [COL.red, COL.amber, COL.green] : better === -1 ? [COL.green, COL.amber, COL.red] : [COL.violet, COL.cyan];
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
    const v = makeView(host, { cam: [0, 1.2, 7.2], fov: 40, minD: 3, maxD: 14, spinSpeed: .9, fog: .02 }), sc = v.scene;
    const lc = new THREE.Color(LEVEL_COL[A.level]);
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(1.05, 1), new THREE.MeshBasicMaterial({ color: lc, wireframe: true, transparent: true, opacity: .55 }));
    const inner = new THREE.Mesh(new THREE.SphereGeometry(.62, 32, 16), new THREE.MeshBasicMaterial({ color: lc, transparent: true, opacity: .18 }));
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: lc, transparent: true, opacity: .55, depthWrite: false, blending: THREE.AdditiveBlending })); glow.scale.set(3.4, 3.4, 1);
    sc.add(core, inner, glow);
    const T = A.T, defs = [['readiness', 'READINESS', A.readiness, 1.7, LEVEL_COL[A.level]], ['sleep_score', 'SLEEP', T.sleep_score, 2.05, COL.cyan], ['recovery_index', 'RECOVERY', T.recovery_index, 2.4, COL.teal], ['movement_index', 'MOVEMENT', T.movement_index, 2.75, COL.violet]];
    const rings = [];
    function setArc(R, val) {
      [R.arc, R.tip].forEach((o) => { if (o) { R.g.remove(o); o.geometry && o.geometry.dispose(); o.material.dispose(); } }); R.arc = R.tip = null;
      if (!num(val)) return; const f = clamp(val, 0, 100) / 100;
      R.arc = new THREE.Mesh(new THREE.TorusGeometry(R.r, .045, 8, 200, Math.max(.001, Math.PI * 2 * f)), new THREE.MeshBasicMaterial({ color: R.color, transparent: true, opacity: .95 })); R.g.add(R.arc);
      R.tip = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: R.color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); R.tip.position.set(Math.cos(Math.PI * 2 * f) * R.r, Math.sin(Math.PI * 2 * f) * R.r, 0); R.tip.scale.set(.35, .35, 1); R.g.add(R.tip);
    }
    defs.forEach(([k, name, val, r, color], i) => {
      const g = new THREE.Group(); g.rotation.x = Math.PI / 2 + (i - 1.5) * .16; g.rotation.y = (i - 1.5) * .12;
      g.add(new THREE.Mesh(new THREE.TorusGeometry(r, .012, 6, 160), new THREE.MeshBasicMaterial({ color: COL.dim, transparent: true, opacity: .6 })));
      for (let t = 0; t < 20; t++) { const a_ = t / 20 * Math.PI * 2; g.add(new THREE.Line(lineGeo([[Math.cos(a_) * (r - .06), Math.sin(a_) * (r - .06), 0], [Math.cos(a_) * (r + .06), Math.sin(a_) * (r + .06), 0]]), new THREE.LineBasicMaterial({ color: COL.dim }))); }
      const la = Math.PI * (1.0 + i * .36), lab = label(name + ' ' + (num(val) ? Math.round(val) : '-'), 'small'); lab.position.set(Math.cos(la) * (r + .22), Math.sin(la) * (r + .22), 0); g.add(lab);
      sc.add(g); const R = { g, r, color, name, lab, sp: (i % 2 ? -1 : 1) * (.05 + i * .02) }; setArc(R, val); rings.push(R);
    });
    const big = label(A.readiness == null ? '--' : String(A.readiness), 'core-num'); sc.add(big);
    const sub = label(A.level === 'go' ? 'GREEN LIGHT' : A.level === 'steady' ? 'HOLD STEADY' : 'RECOVER', 'core-sub'); sub.position.set(0, -.55, 0); sc.add(sub);
    const N = 420, pos = new Float32Array(N * 3); for (let i = 0; i < N; i++) { const r = 3 + Math.random() * 2.5, a_ = Math.random() * Math.PI * 2, y = (Math.random() - .5) * 1.4; pos.set([Math.cos(a_) * r, y, Math.sin(a_) * r], i * 3); }
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const parts = new THREE.Points(pg, new THREE.PointsMaterial({ size: .05, color: COL.cyan, map: dotTexture(), transparent: true, opacity: .6, depthWrite: false, blending: THREE.AdditiveBlending })); sc.add(parts);
    let hl = -1, hlT = 0, freeze = false;
    v.pulse = (i) => { hl = i; hlT = performance.now() / 1000; };
    v.tick = (t) => { core.rotation.y = t * .25; core.rotation.x = t * .11; const s_ = 1 + Math.sin(t * 2.2) * .04; inner.scale.set(s_, s_, s_); glow.material.opacity = .4 + Math.sin(t * 2.2) * .12; parts.rotation.y = -t * .03;
      rings.forEach((R, i) => { if (!still && !freeze) R.g.rotation.z = t * R.sp; const on = i === hl && t - hlT < 6, k = on ? 1 + .07 * Math.abs(Math.sin((t - hlT) * 4)) : 1; R.g.scale.set(k, k, k); if (R.arc) R.arc.material.opacity = hl >= 0 && t - hlT < 6 ? (on ? 1 : .25) : .95; }); };
    v.freeze = (on) => { freeze = on; if (on) rings.forEach((R) => { R.g.rotation.z = 0; }); };
    v.setReadiness = (r) => { const lvl = levelOf(r), col = LEVEL_COL[lvl], R = rings[0]; R.color = col; setArc(R, r); R.lab.element.textContent = 'READINESS ' + Math.round(r); big.element.textContent = String(Math.round(r));
      sub.element.textContent = lvl === 'go' ? 'GREEN LIGHT' : lvl === 'steady' ? 'HOLD STEADY' : 'RECOVER'; [core, inner].forEach((m) => m.material.color.set(col)); glow.material.color.set(col); };
    v.read.textContent = 'Night of ' + H.fmtDay(A.day);
    const r0 = A.readiness, strongest = A.comps.slice().sort((a_, b_) => Math.abs(b_.z) - Math.abs(a_.z))[0];
    v.takeaway = [['Readiness ' + (r0 == null ? '-' : r0) + ': ', readWord(r0) + '.'], strongest ? ['Biggest factor: ', strongest.label + ' at ' + fmtV(strongest.k, strongest.v) + ' against your normal of ' + fmtV(strongest.k, strongest.mu) + '.'] : null].filter(Boolean);
    v.how = ['The big number is readiness: 50 means last night was a normal night for you. Above 60 is a good night, below 40 a poor one.',
      'The four rings, from the inside out: readiness, sleep score, recovery and movement. How far each coloured ring goes round is its score out of 100 (full circle = 100).',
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
    v.tour = () => {
      const st = [];
      st.push({ say: 'This is your readiness core. It sums up how last night compares with your own normal, so you can decide how hard to train today.', go: () => { v.freeze(false); v.fly([0, 1.2, 7.2], [0, 0, 0], 1200); } });
      st.push({ say: 'The big number in the middle is readiness. Today it is ' + (r0 == null ? 'not available' : r0) + '. Fifty means a completely normal night for you. Above sixty is a good night. Below forty is a poor one.', go: () => { v.fly([0, .3, 4.4], [0, 0, 0], 1400); } });
      st.push({ say: 'The rings show four scores out of one hundred. A full circle would be one hundred.', go: () => { v.freeze(true); v.fly([0, 6.5, 2.4], [0, 0, 0], 1500); } });
      defs.forEach(([k, name, val], i) => { if (!num(val)) return; st.push({ say: ['The inner ring is readiness, at ' + Math.round(val) + '.', 'Next is your Ultrahuman sleep score, ' + Math.round(val) + '.', 'Then recovery, ' + Math.round(val) + '.', 'The outer ring is movement, ' + Math.round(val) + '.'][i], go: () => v.pulse(i) }); });
      st.push({ say: 'Readiness is built from four measures, each compared with your last thirty days. Heart rate variability counts for forty percent, resting heart rate thirty, and sleep time and sleep score fifteen each.', go: () => { v.pulse(-1); v.freeze(false); v.fly([0, 1.2, 7.2], [0, 0, 0], 1200); } });
      if (hrv) {
        const low = Math.round(hrv.mu - 2 * hrv.sg), high = Math.round(hrv.mu + 1.5 * hrv.sg);
        st.push({ say: 'Last night your HRV was ' + say('avg_hrv', hrv.v) + ', against a normal of ' + say('avg_hrv', hrv.mu) + '. Watch what happens to readiness if HRV drops to ' + low + '.', go: () => {}, after: (next) => v.animInput('avg_hrv', low, 3000, next), min: 3400 });
        st.push({ say: () => 'Readiness falls to ' + v.cur + ', which would mean ' + (levelOf(v.cur) === 'recover' ? 'a recovery day.' : 'holding back today.') + ' Now watch it rise as HRV goes up to ' + high + '.', after: (next) => v.animInput('avg_hrv', high, 3000, next), min: 3400 });
        st.push({ say: () => 'With HRV at ' + high + ', readiness reaches ' + v.cur + '. That is how much one good or bad night of HRV can move it. Now back to last night.', after: (next) => v.animInput('avg_hrv', hrv.v, 1600, next) });
      }
      st.push({ say: 'Use the sliders in the Try it panel to change any of the four measures yourself, and see how the score and the rings respond.' });
      return st;
    };
  }

  // ---- 2. Day cloud
  const CLOUD_KEYS = ['avg_hrv', 'sleep_rhr', 'sleep_score', 'recovery_index', 'total_sleep_min', 'deep_min', 'bedtime', 'steps', 'load', 'load_7d', 'active_min_7d', 'lift_sets_7d', 'pints_7d', 'over_pint_7d', 'temp_dev_c', 'mood', 'stress', 'energy'];
  const CL = { x: 'bedtime', y: 'steps', z: 'total_sleep_min', c: 'recovery_index', range: 365 };
  function viewCloud(host, A) {
    const v = makeView(host, { cam: [3.3, 2.3, 3.9], spinSpeed: .45, pickR: .12, minD: 2 }), sc = v.scene;
    floorGrid(sc, 6, -1.5);
    let data = rows([CL.x, CL.y, CL.z, CL.c]); const lastN = H.dayNum(A.day);
    if (CL.range) data = data.filter((r) => H.dayNum(r.d) > lastN - CL.range);
    if (data.length < 10) { v.read.textContent = 'Not enough days with all four measures. Pick other axes.'; return; }
    const R = {}; [CL.x, CL.y, CL.z, CL.c].forEach((k) => { R[k] = axisRange(data.map((r) => r[k])); });
    const map = (k, val) => clamp((val - R[k][0]) / (R[k][1] - R[k][0]), -0.05, 1.05) * 3 - 1.5;
    const n = data.length, pos = new Float32Array(n * 3), colr = new Float32Array(n * 3), better = H.MK[CL.c].better || 0;
    data.forEach((r, i) => { pos.set([map(CL.x, r[CL.x]), map(CL.y, r[CL.y]), map(CL.z, r[CL.z])], i * 3); const c = scaleColor((r[CL.c] - R[CL.c][0]) / (R[CL.c][1] - R[CL.c][0]), better); colr.set([c.r, c.g, c.b], i * 3); });
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(pos, 3)); g.setAttribute('color', new THREE.BufferAttribute(colr, 3));
    const colr0 = colr.slice();
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: .13, vertexColors: true, map: dotTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); sc.add(pts);
    // drop lines to the floor for the last 14 days, and a trail joining them
    const recent = data.filter((r) => H.dayNum(r.d) > lastN - 14), trail = [];
    recent.forEach((r) => { const p = [map(CL.x, r[CL.x]), map(CL.y, r[CL.y]), map(CL.z, r[CL.z])]; trail.push(p); addLine(sc, [p, [p[0], -1.5, p[2]]], COL.cyan, .18); });
    if (trail.length > 1) addLine(sc, trail, COL.cyan, .55);
    const last = data[data.length - 1], lp = [map(CL.x, last[CL.x]), map(CL.y, last[CL.y]), map(CL.z, last[CL.z])];
    const halo = new THREE.Mesh(new THREE.RingGeometry(.16, .2, 32), new THREE.MeshBasicMaterial({ color: COL.ink, side: THREE.DoubleSide, transparent: true })); halo.position.set(...lp); sc.add(halo);
    const tl = label('LATEST ' + H.fmtShort(H.dayNum(last.d)), 'small hot'); tl.position.set(lp[0], lp[1] + .28, lp[2]); sc.add(tl);
    // axes box
    const b = 1.5, axL = [[[-b, -b, -b], [b, -b, -b]], [[-b, -b, -b], [-b, b, -b]], [[-b, -b, -b], [-b, -b, b]]].map((s_) => addLine(sc, s_, COL.cyan, .7));
    const ax = (k, p0, p1, pl) => { sc.add(label(H.MK[k].l, 'axis', pl)); sc.add(label(fmtV(k, R[k][0]), 'tick', p0)); sc.add(label(fmtV(k, R[k][1]), 'tick', p1)); };
    ax(CL.x, [-b, -b - .18, -b], [b, -b - .18, -b], [0, -b - .42, -b]); ax(CL.y, [-b - .2, -b, -b], [-b - .2, b, -b], [-b - .3, 0, -b]); ax(CL.z, [-b, -b - .18, -b], [-b, -b - .18, b], [-b, -b - .42, 0]);
    const sel = new THREE.Mesh(new THREE.RingGeometry(.13, .17, 32), new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide, transparent: true, opacity: 0 })); sc.add(sel);
    const info = (r) => H.fmtDay(r.d) + '  ' + [CL.x, CL.y, CL.z, CL.c].map((k) => H.MK[k].l + ' ' + fmtV(k, r[k])).join(' · ');
    v.read.textContent = n + ' days. ' + (coarse ? 'Tap a dot for that day.' : 'Hover a dot for that day.');
    // what separates the best days from the worst, by the colour measure
    const cv = data.map((r) => r[CL.c]), lo3 = quantile(cv, 1 / 3), hi3 = quantile(cv, 2 / 3), neutral = !better;
    const top = data.filter((r) => (better === -1 ? r[CL.c] <= lo3 : r[CL.c] >= hi3)), bot = data.filter((r) => (better === -1 ? r[CL.c] >= hi3 : r[CL.c] <= lo3));
    const cn = lowerFirst(H.MK[CL.c].l), good = neutral ? 'high-' + cn + ' days (cyan)' : 'best ' + cn + ' days (green)', bad = neutral ? 'low-' + cn + ' days (violet)' : 'worst (red)';
    const axes = [CL.x, CL.y, CL.z].filter((k, i, a) => k !== CL.c && a.indexOf(k) === i).map((k) => { const all = data.map((r) => r[k]), s_ = Math.sqrt(variance(all, mean(all))) || 1, m1 = median(top.map((r) => r[k])), m0 = median(bot.map((r) => r[k])); return { k, m1, m0, e: (m1 - m0) / s_ }; }).sort((a, b) => Math.abs(b.e) - Math.abs(a.e));
    v.takeaway = [];
    if (axes.length && top.length >= 5 && bot.length >= 5) {
      const a0 = axes[0];
      v.takeaway.push(Math.abs(a0.e) >= .3 ? ['Clearest difference: ', H.MK[a0.k].l + ' is typically ' + fmtV(a0.k, a0.m1) + ' on your ' + good + ', against ' + fmtV(a0.k, a0.m0) + ' on your ' + bad + '.'] : ['No clear split: ', 'none of these measures differs much between your ' + good + ' and ' + bad + '. Try other measures.']);
      axes.slice(Math.abs(a0.e) >= .3 ? 1 : 0).forEach((a) => v.takeaway.push([H.MK[a.k].l + ': ', fmtV(a.k, a.m1) + ' against ' + fmtV(a.k, a.m0) + (Math.abs(a.e) < .3 ? ' (little difference).' : '.')]));
    }
    v.takeaway.push(['Latest day: ', H.fmtShort(H.dayNum(last.d)) + ', ' + cn + ' ' + fmtV(CL.c, last[CL.c]) + (last[CL.c] >= hi3 ? ' (top third of days).' : last[CL.c] <= lo3 ? ' (bottom third of days).' : ' (middle third).')]);
    v.legendEl = gradientLegend(H.MK[CL.c].l, fmtV(CL.c, R[CL.c][0]), fmtV(CL.c, R[CL.c][1]), better);
    v.how = ['Every dot is one day from the last ' + (CL.range ? (CL.range === 365 ? 'year' : Math.round(CL.range / 30) + ' months') : 'all your data') + '.',
      'Three positions, like a room: left to right is ' + lowerFirst(H.MK[CL.x].l) + ', floor to ceiling is ' + lowerFirst(H.MK[CL.y].l) + ', front to back is ' + lowerFirst(H.MK[CL.z].l) + '. The numbers at the ends of the cyan axes are the low and high values.',
      'Colour is ' + lowerFirst(H.MK[CL.c].l) + (neutral ? ': violet low, cyan high.' : ': green good, red poor.') + ' Look for where the green and red dots gather apart: that is what your good and bad days differ on.',
      'The bright trail joins the last 14 days; the white ring is the latest one. Drag to turn the cloud, scroll to zoom.'];
    // ---- interactive: filter by colour group, flatten to a 2D view, pulse an axis
    const grp = data.map((r) => (top.indexOf(r) >= 0 ? 1 : bot.indexOf(r) >= 0 ? -1 : 0));
    let filt = 'all';
    v.setFilter = (mode) => { filt = mode; const ca = g.attributes.color; for (let i = 0; i < n; i++) { const keep = mode === 'all' || (mode === 'best' && grp[i] === 1) || (mode === 'worst' && grp[i] === -1) || (mode === 'split' && grp[i] !== 0); const f = keep ? 1 : .06; ca.array[i * 3] = colr0[i * 3] * f; ca.array[i * 3 + 1] = colr0[i * 3 + 1] * f; ca.array[i * 3 + 2] = colr0[i * 3 + 2] * f; } ca.needsUpdate = true; if (v.fchips) v.fchips.select(mode); };
    const LOOK = { iso: [[3.3, 2.3, 3.9], [0, 0, 0]], front: [[0, 0, 5.6], [0, 0, 0]], side: [[5.6, 0, 0], [0, 0, 0]], top: [[0, 5.6, .01], [0, 0, 0]] };
    v.look = (w) => { v.fly(LOOK[w][0], LOOK[w][1], 1300); if (v.lchips) v.lchips.select(w); };
    let hlAx = -1, hlT = 0; v.pulseAxis = (i) => { hlAx = i; hlT = performance.now() / 1000; };
    const xi = { [CL.x]: 0, [CL.y]: 1, [CL.z]: 2 };
    const nx = H.MK[CL.x].l, ny = H.MK[CL.y].l, nz = H.MK[CL.z].l;
    v.fchips = chips([['all', 'All days'], ['best', neutral ? 'High ' + cn : 'Best third'], ['worst', neutral ? 'Low ' + cn : 'Worst third'], ['split', 'Best vs worst']], (m) => v.setFilter(m), 'all');
    v.lchips = chips([['iso', '3D'], ['front', nx + ' × ' + ny], ['side', nz + ' × ' + ny], ['top', nx + ' × ' + nz]], (w) => v.look(w), 'iso');
    v.tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it']), h('p', { class: 'hint' }, ['Show only some days, or look straight along one axis to flatten the cloud into an ordinary 2D chart of the other two.']), h('div', { class: 'st' }, ['Show']), v.fchips, h('div', { class: 'st' }, ['Look along (flat view)']), v.lchips]);
    const lookFor = (k) => (k === CL.z ? 'side' : 'front');
    v.tour = () => {
      const a0 = axes[0], st = [];
      st.push({ say: 'This is your day cloud. Every dot is one day. Its position comes from three measures, and its colour from a fourth.', go: () => { v.setFilter('all'); v.look('iso'); v.pulseAxis(-1); } });
      st.push({ say: 'Left to right is ' + lowerFirst(nx) + '. Dots further right had a higher value.', go: () => { v.look('front'); v.pulseAxis(0); } });
      st.push({ say: 'Up and down is ' + lowerFirst(ny) + '. Higher dots had more.', go: () => v.pulseAxis(1) });
      st.push({ say: 'Front to back is ' + lowerFirst(nz) + '. Turning to the side shows it.', go: () => { v.look('side'); v.pulseAxis(2); } });
      st.push({ say: 'Colour is ' + cn + '. ' + (neutral ? 'Cyan is high and violet is low.' : 'Green is a good day, red is a poor one.'), go: () => { v.look('iso'); v.pulseAxis(-1); } });
      st.push({ say: 'Here are only your ' + (neutral ? 'high ' + cn + ' days.' : 'best ' + cn + ' days, the top third.'), go: () => v.setFilter('best') });
      st.push({ say: 'And here are your ' + (neutral ? 'low ones.' : 'worst third.') + ' Notice where each group sits.', go: () => v.setFilter('worst') });
      if (a0 && Math.abs(a0.e) >= .3) st.push({ say: 'Side by side, the clearest difference is ' + lowerFirst(H.MK[a0.k].l) + '. It is typically ' + say(a0.k, a0.m1) + ' on your best days, against ' + say(a0.k, a0.m0) + ' on your worst.', go: () => { v.setFilter('split'); v.look(lookFor(a0.k)); v.pulseAxis(xi[a0.k]); } });
      else st.push({ say: 'None of these three measures separates your best and worst days much. Pick other measures in the menus above to find one that does.', go: () => { v.setFilter('split'); v.look('front'); } });
      st.push({ say: 'The white ring is your latest day, and the bright trail joins the last two weeks. Use the Try it controls, or change any of the four measures in the menus.', go: () => { v.setFilter('all'); v.look('iso'); v.pulseAxis(-1); } });
      return st;
    };
    v.onPick = (ray) => { const hit = ray.intersectObject(pts)[0]; if (!hit) return; const r = data[hit.index]; sel.position.set(...[0, 1, 2].map((j) => pos[hit.index * 3 + j])); sel.material.opacity = 1; v.read.textContent = info(r); };
    v.tick = (t) => { halo.lookAt(v.camera.position); sel.lookAt(v.camera.position); const s = 1 + Math.sin(t * 3) * .25; halo.scale.set(s, s, s);
      axL.forEach((l, i) => { const on = i === hlAx && t - hlT < 8; l.material.color.set(on ? COL.amber : COL.cyan); l.material.opacity = on ? .55 + .45 * Math.abs(Math.sin((t - hlT) * 4)) : .7; }); };
  }

  // ---- 3. Response surface: how two inputs together line up with an outcome (kernel-smoothed, your data only)
  const SURF_IN = { load: 1, load_7d: 1, active_min: 1, steps: 1, lift_sets: 1, lift_sets_7d: 1, pints: 1, over_pint_7d: 1, pints_7d: 1, stress: 1, mood: 1, bedtime: 0, total_sleep_min: 0, temp_dev_c: 0 };
  const SURF_OUT = ['avg_hrv', 'sleep_rhr', 'recovery_index', 'sleep_score', 'deep_min', 'total_sleep_min'];
  const SF = { x: 'load', y: 'bedtime', z: 'avg_hrv' };
  function viewSurface(host, A) {
    const v = makeView(host, { cam: [5, 4.2, 5.4], spinSpeed: .35, target: [0, -.2, 0] }), sc = v.scene;
    // inputs measured on a day pair with the outcome the following night; night measures pair with the same night
    const lx = SURF_IN[SF.x], ly = SURF_IN[SF.y];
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
    floorGrid(sc, 4, -1.6);
    // the nights themselves
    const pos = new Float32Array(data.length * 3); data.forEach((r, i) => { pos.set([(clamp((r.x - Rx[0]) / (Rx[1] - Rx[0]), -.05, 1.05) - .5) * size, zmap(r.z), (.5 - clamp((r.y - Ry[0]) / (Ry[1] - Ry[0]), -.05, 1.05)) * size], i * 3); });
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    sc.add(new THREE.Points(pg, new THREE.PointsMaterial({ size: .06, color: COL.ink, map: dotTexture(), transparent: true, opacity: .55, depthWrite: false })));
    const hs = size / 2;
    const nm = (k, l) => H.MK[k].l.replace(/ \(day\)$/, '') + (l ? ' the day before' : '');
    sc.add(label(nm(SF.x, lx), 'axis', [0, -1.75, hs + .35])); sc.add(label(fmtV(SF.x, Rx[0]), 'tick', [-hs, -1.65, hs + .12])); sc.add(label(fmtV(SF.x, Rx[1]), 'tick', [hs, -1.65, hs + .12]));
    sc.add(label(nm(SF.y, ly), 'axis', [hs + .45, -1.75, 0])); sc.add(label(fmtV(SF.y, Ry[0]), 'tick', [hs + .15, -1.65, hs])); sc.add(label(fmtV(SF.y, Ry[1]), 'tick', [hs + .15, -1.65, -hs]));
    sc.add(label(H.MK[SF.z].l + ' that night', 'axis hot', [-hs - .2, 1.55, -hs])); addLine(sc, [[-hs, -1.6, -hs], [-hs, 1.3, -hs]], COL.cyan, .6);
    sc.add(label(fmtV(SF.z, Rz[1]), 'tick', [-hs - .25, zmap(Rz[1]), -hs])); sc.add(label(fmtV(SF.z, Rz[0]), 'tick', [-hs - .25, zmap(Rz[0]), -hs]));
    // best and worst corner of the well-supported part of the surface
    const zn = lowerFirst(H.MK[SF.z].l), xn = lowerFirst(nm(SF.x, lx)), yn = lowerFirst(nm(SF.y, ly)), zsd = Math.sqrt(variance(data.map((r) => r.z), mean(data.map((r) => r.z)))) || 1;
    v.takeaway = [];
    const sup = grid.filter((g) => g.n >= 3); if (sup.length) { const key = (g) => better === -1 ? -g.z : g.z, best = sup.reduce((a, b) => (key(b) > key(a) ? b : a)), worst = sup.reduce((a, b) => (key(b) < key(a) ? b : a));
      v.takeaway.push(['Best ' + zn + ': ', 'about ' + fmtV(SF.z, best.z) + ', on nights with ' + xn + ' near ' + fmtV(SF.x, best.X) + ' and ' + yn + ' near ' + fmtV(SF.y, best.Y) + '.']);
      v.takeaway.push(['Worst: ', 'about ' + fmtV(SF.z, worst.z) + ', with ' + xn + ' near ' + fmtV(SF.x, worst.X) + ' and ' + yn + ' near ' + fmtV(SF.y, worst.Y) + '.']); }
    // each input on its own: the surface averaged over the other input, low quarter against high quarter
    const side = (pick) => { let a = 0, b = 0; grid.forEach((g) => { if (pick(g)) { a += g.n * g.z; b += g.n; } }); return b > 1 ? a / b : null; };
    [[SF.x, xn, (g) => g.X <= Rx[0] + (Rx[1] - Rx[0]) * .25, (g) => g.X >= Rx[0] + (Rx[1] - Rx[0]) * .75, Rx], [SF.y, yn, (g) => g.Y <= Ry[0] + (Ry[1] - Ry[0]) * .25, (g) => g.Y >= Ry[0] + (Ry[1] - Ry[0]) * .75, Ry]].forEach(([k, name, lo_, hi_, R_]) => {
      const a = side(lo_), b = side(hi_); if (a == null || b == null) return; const d = b - a, small = Math.abs(d) < zsd * .2;
      v.takeaway.push([name.charAt(0).toUpperCase() + name.slice(1) + ' alone: ', 'going from low (' + fmtV(k, R_[0] + (R_[1] - R_[0]) * .125) + ') to high (' + fmtV(k, R_[0] + (R_[1] - R_[0]) * .875) + ') goes with ' + zn + ' ' + fmtDiff(SF.z, d) + (small ? ', a small difference.' : '.')]); });
    v.legendEl = gradientLegend(H.MK[SF.z].l + ' (height and colour)', fmtV(SF.z, Rz[0]), fmtV(SF.z, Rz[1]), better);
    v.how = ['The floor is a map of two things: ' + xn + ' runs along one edge, ' + yn + ' along the other (low and high values are printed at the corners).',
      'For any spot on that map, the height of the sheet is your typical ' + zn + ' on nights with that combination. ' + (better ? 'Higher and greener is ' + (better === -1 ? 'worse' : 'better') + ' here: colour always means good (green) or poor (red).' : ''),
      'Bright parts of the sheet have many real nights behind them. Dim parts have few, so treat them as guesswork. The white specks are the actual nights.',
      'Press Top view to read it flat, like a heat map: then just look where it is greenest.'];
    const hs_ = size / 2; v.top = () => ({ p: new THREE.Vector3(0, 7.2, .01), t: new THREE.Vector3(0, 0, 0) });
    v.read.textContent = data.length + ' nights. ' + (coarse ? 'Tap' : 'Hover') + ' the sheet to read a spot.';
    // ---- interactive: a marker you move with two sliders, plus the slice through it along each input
    const est = (X, Y) => { let a_ = 0, b_ = 0; for (let i = 0; i < data.length; i++) { const r = data[i], dx = (r.x - X) / bwx, dy = (r.y - Y) / bwy, w = Math.exp(-.5 * (dx * dx + dy * dy)); a_ += w * r.z; b_ += w; } return { z: b_ > 1e-9 ? a_ / b_ : null, n: b_ }; };
    const toScene = (X, Y, z) => [(clamp((X - Rx[0]) / (Rx[1] - Rx[0]), 0, 1) - .5) * size, zmap(z), (.5 - clamp((Y - Ry[0]) / (Ry[1] - Ry[0]), 0, 1)) * size];
    const mk = new THREE.Mesh(new THREE.SphereGeometry(.08, 20, 12), new THREE.MeshBasicMaterial({ color: '#ffffff' })); sc.add(mk);
    const mkGlow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: COL.amber, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); mkGlow.scale.set(.6, .6, 1); sc.add(mkGlow);
    const stem = new THREE.Line(lineGeo([[0, 0, 0], [0, 1, 0]]), new THREE.LineBasicMaterial({ color: COL.amber, transparent: true, opacity: .8 })); sc.add(stem);
    const NP = 48, mkLine = (color) => { const l = new THREE.Line(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(NP * 3), 3)), new THREE.LineBasicMaterial({ color, transparent: true, opacity: .95 })); sc.add(l); return l; };
    const profX = mkLine(COL.cyan), profY = mkLine(COL.violet), mkLab = label('', 'small hot'); sc.add(mkLab);
    const S_ = { X: 0, Y: 0 }, outEl = h('div', { class: 'hud-tryout' });
    const stepOf = (R_) => { const sp = R_[1] - R_[0]; return sp > 200 ? 5 : sp > 20 ? 1 : sp > 4 ? .25 : .05; };
    v.setXY = (X, Y) => { S_.X = clamp(X, Rx[0], Rx[1]); S_.Y = clamp(Y, Ry[0], Ry[1]); const e = est(S_.X, S_.Y); if (e.z == null) return e;
      const p_ = toScene(S_.X, S_.Y, e.z); mk.position.set(...p_); mkGlow.position.set(...p_); stem.geometry.setFromPoints([new THREE.Vector3(p_[0], -1.6, p_[2]), new THREE.Vector3(...p_)]); mkLab.position.set(p_[0], p_[1] + .3, p_[2]); mkLab.element.textContent = fmtV(SF.z, e.z);
      [[profX, (t) => [Rx[0] + t * (Rx[1] - Rx[0]), S_.Y]], [profY, (t) => [S_.X, Ry[0] + t * (Ry[1] - Ry[0])]]].forEach(([ln, f]) => { const arr = ln.geometry.attributes.position.array; for (let i = 0; i < NP; i++) { const [X_, Y_] = f(i / (NP - 1)), z_ = est(X_, Y_).z; arr.set(toScene(X_, Y_, z_ == null ? Rz[0] : z_).map((q, j) => (j === 1 ? q + .02 : q)), i * 3); } ln.geometry.attributes.position.needsUpdate = true; });
      outEl.innerHTML = ''; outEl.appendChild(h('div', { class: 'big' }, [H.MK[SF.z].l + ' about ' + fmtV(SF.z, e.z)])); outEl.appendChild(h('div', {}, ['With ' + xn + ' at ' + fmtV(SF.x, S_.X) + ' and ' + yn + ' at ' + fmtV(SF.y, S_.Y) + ', based on about ' + Math.round(e.n) + ' similar nights' + (e.n < 3 ? ': too few to trust.' : '.')]));
      if (sx_) sx_.set(S_.X); if (sy_) sy_.set(S_.Y); v.curZ = e.z; return e; };
    let sx_ = null, sy_ = null;
    sx_ = slider(nm(SF.x, lx), Rx[0], Rx[1], stepOf(Rx), Rx[0], (x) => fmtV(SF.x, x), (x) => v.setXY(x, S_.Y));
    sy_ = slider(nm(SF.y, ly), Ry[0], Ry[1], stepOf(Ry), Ry[0], (x) => fmtV(SF.y, x), (x) => v.setXY(S_.X, x));
    v.tryEl = h('div', { class: 'hud-try' }, [h('div', { class: 'hud-sub first' }, ['Try it']), h('p', { class: 'hint' }, ['Move the sliders to place the marker anywhere on the map. The cyan line shows what changing ' + xn + ' alone would do; the violet line, ' + yn + ' alone.']), sx_, sy_, outEl]);
    const med = (k) => { const a_ = data.map((r) => r[k]), m_ = median(a_); return m_ <= Math.min(...a_) ? quantile(a_, .75) : m_; }; v.setXY(med('x'), med('y'));
    v.animXY = (X1, Y1, ms, done) => { const X0 = S_.X, Y0 = S_.Y; v.animate(ms, (e) => v.setXY(X0 + (X1 - X0) * e, Y0 + (Y1 - Y0) * e), done); };
    v.tick = (t) => { const k = 1 + .25 * Math.sin(t * 3); mkGlow.scale.set(.6 * k, .6 * k, 1); };
    const best_ = sup.length ? sup.reduce((a_, b_) => ((better === -1 ? -b_.z : b_.z) > (better === -1 ? -a_.z : a_.z) ? b_ : a_)) : null, worst_ = sup.length ? sup.reduce((a_, b_) => ((better === -1 ? -b_.z : b_.z) < (better === -1 ? -a_.z : a_.z) ? b_ : a_)) : null;
    v.tour = () => {
      const st = [], lo = (R_) => R_[0] + (R_[1] - R_[0]) * .12, hi = (R_) => R_[0] + (R_[1] - R_[0]) * .88, mx = med('x'), my = med('y');
      st.push({ say: 'This surface shows how two things together line up with your ' + zn + ' that night.', go: () => { v.go('home'); } });
      st.push({ say: 'Looking down from above, the floor is a map. Left to right is ' + xn + '. Front to back is ' + yn + '.', go: () => { v.fly([0, 7.2, .01], [0, 0, 0], 1500); } });
      st.push({ say: 'The height of the sheet is your typical ' + zn + ' for each combination. ' + (better ? 'High and green is better. Low and red is worse.' : ''), go: () => { v.fly(v.home.p.toArray(), v.home.t.toArray(), 1500); } });
      st.push({ say: () => 'The white marker is one combination: ' + xn + ' at ' + say(SF.x, mx) + ' and ' + yn + ' at ' + say(SF.y, my) + '. Your ' + zn + ' there is typically ' + say(SF.z, v.curZ) + '.', after: (next) => v.animXY(mx, my, 1200, next) });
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
      v.read.textContent = H.MK[SF.x].l + ' ' + fmtV(SF.x, X) + ' · ' + H.MK[SF.y].l + ' ' + fmtV(SF.y, Y) + ' → ' + H.MK[SF.z].l + ' ' + fmtV(SF.z, n_ / d_) + '  (about ' + Math.round(d_) + ' similar nights)'; };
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
      const lab = label('', 'row'); lab.element.appendChild(Object.assign(document.createElement('span'), { textContent: H.MK[k].l })); lab.position.set(W / 2 + .15, 0, -Dp / 2 + ri * rd + rd / 2); sc.add(lab);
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
    const base = new THREE.Mesh(new THREE.PlaneGeometry(W, Dp), new THREE.MeshBasicMaterial({ color: 0x06212b, transparent: true, opacity: .55, side: THREE.DoubleSide, depthWrite: false })); base.rotation.x = -Math.PI / 2; base.renderOrder = 1; sc.add(base);
    let lastM = ''; cols.forEach((n, ci) => { const tg = new Date((n + 3) * 864e5).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }); if (tg !== lastM) { const x = -W / 2 + ci * cw; addLine(sc, [[x, 0, -Dp / 2], [x, 0, Dp / 2 + .2]], COL.cyan, .25); sc.add(label(tg.toUpperCase(), 'tick', [x + .25, 0, Dp / 2 + .45])); lastM = tg; } });
    (S.trips || []).forEach((t) => { const a = (H.dayNum(t.start_date) - cols[0]) / 7, b = (H.dayNum(t.end_date) - cols[0]) / 7 + 1 / 7; if (b < 0 || a > cols.length) return; const x0 = -W / 2 + Math.max(0, a) * cw, x1 = -W / 2 + Math.min(cols.length, b) * cw;
      const tp = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(.05, x1 - x0), Dp), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: .1, side: THREE.DoubleSide, depthWrite: false })); tp.rotation.x = -Math.PI / 2; tp.position.set((x0 + x1) / 2, .004, 0); tp.renderOrder = 2; sc.add(tp); sc.add(label(t.place, 'tick amber', [(x0 + x1) / 2, .05, -Dp / 2 - .3])); });
    // scanner sweeping along the weeks
    const scan = new THREE.Mesh(new THREE.PlaneGeometry(.05, Dp + .4), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .8, side: THREE.DoubleSide })); scan.rotation.x = -Math.PI / 2; scan.position.y = .006; scan.renderOrder = 3; sc.add(scan);
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(Dp + .4, 2.2), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .05, side: THREE.DoubleSide, depthWrite: false })); wall.rotation.y = Math.PI / 2; sc.add(wall);
    const far = (host.clientWidth || 600) < 600 ? 1.9 : 1; v.camera.position.set(W * .12 * far, 6.5 * far, (Dp / 2 + 9) * far); v.controls.target.set(.6, 0, 0);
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
    v.how = ['Each row is one measure; its name is at the right-hand end of the row.', 'Each column is one week: a year ago on the left, this week on the right. Month names run along the front.',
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
    v.tour = () => {
      const st = [], best = scored[0], worst = scored[scored.length - 1], hk = keys.indexOf('avg_hrv') >= 0 ? 'avg_hrv' : keys[0];
      st.push({ say: 'This is your year at a glance. Every column is one week. A year ago is on the left, and this week is on the right.', go: () => { v.highlight(null, null); v.go('home'); } });
      st.push({ say: 'Every row is one measure, named at the right-hand end. This row is ' + lowerFirst(H.MK[hk].l) + '.', go: () => { v.highlight(null, hk); v.focusRow(hk); } });
      st.push({ say: 'Each bar compares that week with your usual. A green bar rising up means a better week than usual. A red bar sinking below the floor means a worse one. The taller the bar, the more unusual the week.' });
      st.push({ say: 'From above it reads like a calendar heat map.', go: () => { v.highlight(null, null); v.go('top'); } });
      if (best) st.push({ say: 'Taking sleep, recovery and heart measures together, your best week was the week of ' + H.fmtDay(H.dayStr(cols[best.ci])) + '. ' + describe(best).replace(/^w\/c [^:.]+[:.]\s*/, ''), go: () => { v.setWeek(best.ci); v.focusWeek(best.ci); } });
      if (worst) st.push({ say: 'Your worst was the week of ' + H.fmtDay(H.dayStr(cols[worst.ci])) + '. ' + describe(worst).replace(/^w\/c [^:.]+[:.]\s*/, ''), go: () => { v.setWeek(worst.ci); v.focusWeek(worst.ci); } });
      if (lastW) st.push({ say: 'Your latest full week ranks ' + (scored.indexOf(lastW) + 1) + ' out of ' + scored.length + ', where one is best.', go: () => { v.setWeek(lastW.ci); v.focusWeek(lastW.ci); } });
      st.push({ say: 'Use the week slider in the Try it panel to step through the year. The table shows each measure for that week against your usual.', go: () => { v.highlight(null, null); v.go('home'); } });
      return st;
    };
    let fly = false, flyT0 = 0; v.toggleFly = () => { fly = !fly; v._flying = fly; flyT0 = performance.now() / 1000; v.controls.autoRotate = false; if (!fly) v.go('home'); return fly; };
    v.tick = (t) => { const f = ((t * .06) % 1), x = -W / 2 + f * W; scan.position.x = x; wall.position.set(x, 1.1, 0);
      const ci = Math.floor(f * cols.length); if (ci !== v._ci) { v._ci = ci; if (!v._locked) { const here = cells.filter((c) => c.ci === ci); v.read.textContent = 'w/c ' + H.fmtShort(cols[ci]) + '  ' + (here.length ? here.filter((c) => Math.abs(c.z) >= 1).map((c) => H.MK[c.k].l + (c.signed >= 0 ? ' ▲' : ' ▼')).join(' · ') || 'all near normal' : 'no data'); } }
      if (fly) { const ft = (t - flyT0) * .05 % 1, fx = -W / 2 + ft * W; v.camera.position.set(fx - 2.5, 2.2, Dp / 2 + 2.6); v.controls.target.set(fx + 1.5, 0, 0); } };
    v.onPick = (ray) => { const hit = ray.intersectObject(inst)[0]; if (!hit || hit.instanceId == null) return; const c = cells[hit.instanceId]; v._locked = true;
      v.read.textContent = H.MK[c.k].l + ', w/c ' + H.fmtShort(c.n) + ': ' + fmtV(c.k, c.m) + ' (' + (c.z >= 0 ? '+' : '') + c.z.toFixed(1) + ' SD vs your normal)'; setTimeout(() => { v._locked = false; }, 4000); };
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
    const readMs = Math.max(2600, text.split(/\s+/).length * 330);
    let fin = false; const t0 = performance.now(), end = () => { if (fin) return; const left = readMs * .75 - (performance.now() - t0); if (left > 0) { setTimeout(() => { if (!fin) { fin = true; clearTimeout(guard); done(); } }, left); fin = true; return; } fin = true; clearTimeout(guard); done(); };
    let guard = setTimeout(end, soundOn && canSpeak ? readMs * 1.8 + 1500 : readMs);
    if (!soundOn || !canSpeak) return () => { fin = true; clearTimeout(guard); };
    stopSpeech(); const parts = text.match(/[^.!?]+[.!?]*/g) || [text]; let i = 0;
    const next = () => { if (fin) return; if (i >= parts.length) return end(); const u = new SpeechSynthesisUtterance(parts[i++].trim()); u.lang = 'en-GB'; if (voice) u.voice = voice; u.rate = 1.0; u.onend = next; u.onerror = next; speechSynthesis.speak(u); };
    next(); return () => { fin = true; clearTimeout(guard); stopSpeech(); };
  }
  function endTour() { if (!tour) return; const t = tour; tour = null; t.cancel && t.cancel(); stopSpeech(); clearTimeout(t.timer); if (t.el && t.el.parentNode) t.el.parentNode.removeChild(t.el); t.vc.card.classList.remove('touring'); if (t.v.freeze) t.v.freeze(false); }
  function startTour(vc, v) {
    endTour(); if (!v.tour) return; const steps = v.tour(); if (!steps.length) return;
    vc.card.scrollIntoView({ behavior: 'smooth', block: 'center' }); if (v.release) v.release(); v.controls.autoRotate = false;
    const cap = h('div', { class: 'cap' }), cnt = h('span', { class: 'cnt' }), bar = h('div', { class: 'prog' }, [h('i', {})]);
    const bBack = h('button', { type: 'button', 'aria-label': 'Previous step' }, ['◀']), bPlay = h('button', { type: 'button', 'aria-label': 'Pause' }, ['❚❚']), bNext = h('button', { type: 'button', 'aria-label': 'Next step' }, ['▶']);
    const bSnd = h('button', { type: 'button', 'aria-label': 'Sound' }, [soundOn ? 'Sound on' : 'Sound off']), bX = h('button', { type: 'button', 'aria-label': 'End walkthrough' }, ['✕']);
    const el = h('div', { class: 'hud-tour' }, [bar, cap, h('div', { class: 'ctl' }, [cnt, bBack, bPlay, bNext, bSnd, bX])]); vc.stage.appendChild(el); vc.card.classList.add('touring');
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
    endTour(); clearViews(); p.innerHTML = '';
    const A = cur = analyse();
    if (!A) { p.appendChild(h('div', { class: 'hud-card' }, ['No data yet.'])); return; }
    const now = new Date();
    p.appendChild(h('header', { class: 'hud-top' }, [
      h('div', {}, [h('div', { class: 'hud-brand' }, ['COMMAND']), h('div', { class: 'hud-status' }, [h('i', { class: 'pulse ' + A.level }), 'Systems online · last night ' + H.fmtDay(A.day) + (A.actGap != null && A.actGap > 10 ? ' · activity feed ' + A.actGap + ' days behind' : '')])]),
      h('div', { class: 'hud-clock' }, [now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase(), h('b', {}, [now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })])])
    ]));
    const grid = h('div', { class: 'hud-grid' }); p.appendChild(grid);

    // an explained 3D card: title, controls, then the stage with a side panel (what it shows now, legend, how to read)
    function viewCard(title, cap, cls, ctl, stageCls) {
      const card = panel(title, null, cls), tools = h('div', { class: 'hud-tools' }); card.querySelector('.hud-ttl').appendChild(tools);
      if (cap) card.appendChild(h('div', { class: 'hud-cap' }, [cap]));
      if (ctl) card.appendChild(ctl);
      const stage = h('div', { class: 'hud-stage ' + (stageCls || '') }), take = h('div', { class: 'hud-take' }), leg = h('div', {}), how = h('details', { class: 'hud-how' }), play = h('div', {}), tryHost = h('div', {});
      const sideEl = h('div', { class: 'hud-side' }, [play, tryHost, take, leg, how]); card.appendChild(h('div', { class: 'hud-body' }, [stage, sideEl]));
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
    const pat = panel('Your patterns', null, 'span2 a-pat'); const pl = h('div', { class: 'hud-list' });
    pat.appendChild(h('div', { class: 'hud-cap' }, ['Things that have reliably gone with better or worse nights in your own history. Green edge = goes with better numbers, red = worse. The bar shows how consistent the difference is.']));
    if (!A.drivers.length) pl.appendChild(h('div', { class: 'hud-msg' }, ['No clear patterns yet.']));
    A.drivers.forEach((x) => { const strength = clamp(Math.abs(x.t) / 6, .1, 1);
      pl.appendChild(h('div', { class: 'hud-row ' + (x.good === true ? 'good' : x.good === false ? 'bad' : '') }, [h('div', { class: 'txt' }, [driverText(x)]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(strength * 100) + '%' })]), x.na + ' vs ' + x.nb + ' nights'])])); });
    A.pending.forEach((pd) => pl.appendChild(h('div', { class: 'hud-row pending' }, [h('div', { class: 'txt' }, ['Collecting: effect of ' + pd.label]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(pd.have / pd.need * 100) + '%' })]), pd.have + ' of ' + pd.need + ' days'])])));
    pat.appendChild(pl); pat.appendChild(h('div', { class: 'hud-foot' }, ['Only differences unlikely to be chance are shown, strongest first. They are associations, not proof of cause: drinking and travel, for example, often happen together.']));
    grid.appendChild(pat);

    // training balance + shifts, stacked in one column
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
    const cctl = h('div', { class: 'hud-ctl' });
    [['x', 'Left-right'], ['y', 'Height'], ['z', 'Front-back'], ['c', 'Colour']].forEach(([a_, t]) => cctl.appendChild(metricSelect(CLOUD_KEYS, CL[a_], (val) => { CL[a_] = val; redraw('cloud'); }, t)));
    const rsel = h('select', { class: 'hud-sel', 'aria-label': 'Range' }); [[90, '3 months'], [365, '1 year'], [0, 'All']].forEach(([d, t]) => { const o = h('option', { value: d }, [t]); if (CL.range === d) o.selected = true; rsel.appendChild(o); });
    rsel.addEventListener('change', () => { CL.range = +rsel.value; redraw('cloud'); }); cctl.appendChild(h('label', { class: 'hud-pick' }, [h('span', {}, ['Range']), rsel]));
    const cloudC = viewCard('Day cloud', 'What your good days have in common: every day placed by three measures and coloured by a fourth.', 'span4 a-cloud', cctl, 'wide'); grid.appendChild(cloudC.card);

    const sctl = h('div', { class: 'hud-ctl' });
    sctl.appendChild(metricSelect(Object.keys(SURF_IN), SF.x, (val) => { SF.x = val; redraw('surf'); }, 'Input 1')); sctl.appendChild(metricSelect(Object.keys(SURF_IN), SF.y, (val) => { SF.y = val; redraw('surf'); }, 'Input 2')); sctl.appendChild(metricSelect(SURF_OUT, SF.z, (val) => { SF.z = val; redraw('surf'); }, 'Outcome'));
    const surfC = viewCard('Response surface', 'How two things you do together line up with one result that night.', 'span4 a-surf', sctl, 'wide'); grid.appendChild(surfC.card);

    const terC = viewCard('Year at a glance', 'Every measure, week by week for a year, against your usual.', 'span4 a-ter', null, 'wide tallish'); grid.appendChild(terC.card);

    const cards = { core: coreC, cloud: cloudC, surf: surfC, ter: terC }, fns = { core: viewCore, cloud: viewCloud, surf: viewSurface, ter: viewTerrain };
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

  let rz = null;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => views.forEach((v) => v.alive && v.resize()), 150); });
  window.HCommand = {
    attach(bridge) { H = bridge; },
    render() { render(); },
    onTab(name) { visible = name === 'command'; if (!visible) endTour(); document.body.classList.toggle('hudmode', visible); if (!visible) views.forEach((v) => v.release && v.release()); },
    analyse() { return analyse(); },
    _views: views
  };
})();

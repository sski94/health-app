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
  const lowerFirst = (s) => s.charAt(0).toLowerCase() + s.slice(1);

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
    PARTS.forEach(([k, w, dir, label]) => { const v = T[k], b = baseline(k, iT); if (!num(v) || !b) return; const z = clamp((v - b.mu) / b.sg, -3, 3) * dir; wz += w * z; ws += w; comps.push({ k, label, v, mu: b.mu, z, w }); });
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
    views.forEach((v) => { if (!v.alive || v.onScreen === false) return; v.controls.update(); if (v.tick) v.tick(t); v.renderer.render(v.scene, v.camera); v.labels.render(v.scene, v.camera); });
  }
  let looping = false;
  function clearViews() { views.splice(0).forEach((v) => { v.io.disconnect(); v.dispose(); }); }

  // ---- percentile-based axis range, so one odd day does not squash everything
  function axisRange(vals) { const lo = quantile(vals, .02), hi = quantile(vals, .98); return lo === hi ? [lo - 1, hi + 1] : [lo, hi]; }
  function rows(keys, lagMap) {
    const S = H.S, out = []; S.dates.forEach((d, i) => { const r = { d, i }; let ok = true; keys.forEach((k) => { const lag = lagMap && lagMap[k] || 0, dd = S.dates[i + lag], v = dd ? S.D[dd][k] : null; if (!num(v)) ok = false; r[k] = v; }); if (ok) out.push(r); });
    return out;
  }

  // ---- 1. Readiness core
  function viewCore(host, A) {
    const v = makeView(host, { cam: [0, 1.2, 7.2], fov: 40, minD: 4, maxD: 14, spinSpeed: .9, fog: .02 }), sc = v.scene;
    const lc = new THREE.Color(LEVEL_COL[A.level]);
    const core = new THREE.Mesh(new THREE.IcosahedronGeometry(1.05, 1), new THREE.MeshBasicMaterial({ color: lc, wireframe: true, transparent: true, opacity: .55 }));
    const inner = new THREE.Mesh(new THREE.SphereGeometry(.62, 32, 16), new THREE.MeshBasicMaterial({ color: lc, transparent: true, opacity: .18 }));
    const glow = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color: lc, transparent: true, opacity: .55, depthWrite: false, blending: THREE.AdditiveBlending })); glow.scale.set(3.4, 3.4, 1);
    sc.add(core, inner, glow);
    const T = A.T, rings = [['readiness', 'READINESS', A.readiness, 1.7, LEVEL_COL[A.level]], ['sleep_score', 'SLEEP', T.sleep_score, 2.05, COL.cyan], ['recovery_index', 'RECOVERY', T.recovery_index, 2.4, COL.teal], ['movement_index', 'MOVEMENT', T.movement_index, 2.75, COL.violet]];
    const spin = [];
    rings.forEach(([k, name, val, r, color], i) => {
      const g = new THREE.Group(); g.rotation.x = Math.PI / 2 + (i - 1.5) * .16; g.rotation.y = (i - 1.5) * .12;
      g.add(new THREE.Mesh(new THREE.TorusGeometry(r, .012, 6, 160), new THREE.MeshBasicMaterial({ color: COL.dim, transparent: true, opacity: .6 })));
      if (num(val)) { const arc = new THREE.Mesh(new THREE.TorusGeometry(r, .045, 8, 200, Math.PI * 2 * clamp(val, 0, 100) / 100), new THREE.MeshBasicMaterial({ color, transparent: true, opacity: .95 })); g.add(arc);
        const tip = new THREE.Sprite(new THREE.SpriteMaterial({ map: dotTexture(), color, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); const a = Math.PI * 2 * clamp(val, 0, 100) / 100; tip.position.set(Math.cos(a) * r, Math.sin(a) * r, 0); tip.scale.set(.35, .35, 1); g.add(tip); }
      for (let t = 0; t < 20; t++) { const a = t / 20 * Math.PI * 2; g.add(new THREE.Line(lineGeo([[Math.cos(a) * (r - .06), Math.sin(a) * (r - .06), 0], [Math.cos(a) * (r + .06), Math.sin(a) * (r + .06), 0]]), new THREE.LineBasicMaterial({ color: COL.dim }))); }
      const la = Math.PI * (1.0 + i * .36), lab = label(name + ' ' + (num(val) ? Math.round(val) : '-'), 'small'); lab.position.set(Math.cos(la) * (r + .22), Math.sin(la) * (r + .22), 0); g.add(lab);
      sc.add(g); spin.push([g, (i % 2 ? -1 : 1) * (.05 + i * .02)]);
    });
    const big = label(A.readiness == null ? '--' : String(A.readiness), 'core-num'); sc.add(big);
    const sub = label(A.level === 'go' ? 'GREEN LIGHT' : A.level === 'steady' ? 'HOLD STEADY' : 'RECOVER', 'core-sub'); sub.position.set(0, -.55, 0); sc.add(sub);
    // drifting particles
    const N = 420, pos = new Float32Array(N * 3); for (let i = 0; i < N; i++) { const r = 3 + Math.random() * 2.5, a = Math.random() * Math.PI * 2, y = (Math.random() - .5) * 1.4; pos.set([Math.cos(a) * r, y, Math.sin(a) * r], i * 3); }
    const pg = new THREE.BufferGeometry(); pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    const parts = new THREE.Points(pg, new THREE.PointsMaterial({ size: .05, color: COL.cyan, map: dotTexture(), transparent: true, opacity: .6, depthWrite: false, blending: THREE.AdditiveBlending })); sc.add(parts);
    v.tick = (t) => { core.rotation.y = t * .25; core.rotation.x = t * .11; const s = 1 + Math.sin(t * 2.2) * .04; inner.scale.set(s, s, s); glow.material.opacity = .4 + Math.sin(t * 2.2) * .12; parts.rotation.y = -t * .03; if (!still) spin.forEach(([g, sp]) => { g.rotation.z = t * sp; }); };
    v.read.textContent = 'Readiness ' + (A.readiness == null ? 'n/a' : A.readiness) + ' · night of ' + H.fmtDay(A.day);
  }

  // ---- 2. Day cloud
  const CLOUD_KEYS = ['avg_hrv', 'sleep_rhr', 'sleep_score', 'recovery_index', 'total_sleep_min', 'deep_min', 'bedtime', 'steps', 'load', 'load_7d', 'active_min_7d', 'lift_sets_7d', 'pints_7d', 'over_pint_7d', 'temp_dev_c', 'mood', 'stress', 'energy'];
  const CL = { x: 'load_7d', y: 'avg_hrv', z: 'total_sleep_min', c: 'recovery_index', range: 365 };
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
    const pts = new THREE.Points(g, new THREE.PointsMaterial({ size: .13, vertexColors: true, map: dotTexture(), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending })); sc.add(pts);
    // drop lines to the floor for the last 14 days, and a trail joining them
    const recent = data.filter((r) => H.dayNum(r.d) > lastN - 14), trail = [];
    recent.forEach((r) => { const p = [map(CL.x, r[CL.x]), map(CL.y, r[CL.y]), map(CL.z, r[CL.z])]; trail.push(p); addLine(sc, [p, [p[0], -1.5, p[2]]], COL.cyan, .18); });
    if (trail.length > 1) addLine(sc, trail, COL.cyan, .55);
    const last = data[data.length - 1], lp = [map(CL.x, last[CL.x]), map(CL.y, last[CL.y]), map(CL.z, last[CL.z])];
    const halo = new THREE.Mesh(new THREE.RingGeometry(.16, .2, 32), new THREE.MeshBasicMaterial({ color: COL.ink, side: THREE.DoubleSide, transparent: true })); halo.position.set(...lp); sc.add(halo);
    const tl = label('LATEST ' + H.fmtShort(H.dayNum(last.d)), 'small hot'); tl.position.set(lp[0], lp[1] + .28, lp[2]); sc.add(tl);
    // axes box
    const b = 1.5; [[[-b, -b, -b], [b, -b, -b]], [[-b, -b, -b], [-b, b, -b]], [[-b, -b, -b], [-b, -b, b]]].forEach((s) => addLine(sc, s, COL.cyan, .7));
    const ax = (k, p0, p1, pl) => { sc.add(label(H.MK[k].l, 'axis', pl)); sc.add(label(fmtV(k, R[k][0]), 'tick', p0)); sc.add(label(fmtV(k, R[k][1]), 'tick', p1)); };
    ax(CL.x, [-b, -b - .18, -b], [b, -b - .18, -b], [0, -b - .42, -b]); ax(CL.y, [-b - .2, -b, -b], [-b - .2, b, -b], [-b - .3, 0, -b]); ax(CL.z, [-b, -b - .18, -b], [-b, -b - .18, b], [-b, -b - .42, 0]);
    const sel = new THREE.Mesh(new THREE.RingGeometry(.13, .17, 32), new THREE.MeshBasicMaterial({ color: COL.amber, side: THREE.DoubleSide, transparent: true, opacity: 0 })); sc.add(sel);
    const info = (r) => H.fmtDay(r.d) + '  ' + [CL.x, CL.y, CL.z, CL.c].map((k) => H.MK[k].l + ' ' + fmtV(k, r[k])).join(' · ');
    v.read.textContent = n + ' days · colour: ' + H.MK[CL.c].l + ' (green better). ' + (coarse ? 'Tap a point.' : 'Hover a point.');
    v.onPick = (ray) => { const hit = ray.intersectObject(pts)[0]; if (!hit) return; const r = data[hit.index]; sel.position.set(...[0, 1, 2].map((j) => pos[hit.index * 3 + j])); sel.material.opacity = 1; v.read.textContent = info(r); };
    v.tick = (t) => { halo.lookAt(v.camera.position); sel.lookAt(v.camera.position); const s = 1 + Math.sin(t * 3) * .25; halo.scale.set(s, s, s); };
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
    if (pre.length > 4) { const lo = Math.min(...pre), hi = Math.max(...pre), pad = Math.max((hi - lo) * .15, 1e-6); Rz[0] = lo - pad; Rz[1] = hi + pad; }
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
    const nm = (k, l) => H.MK[k].l.replace(/ \(day\)$/, '') + (l ? ', day before' : '');
    sc.add(label(nm(SF.x, lx), 'axis', [0, -1.75, hs + .35])); sc.add(label(fmtV(SF.x, Rx[0]), 'tick', [-hs, -1.65, hs + .12])); sc.add(label(fmtV(SF.x, Rx[1]), 'tick', [hs, -1.65, hs + .12]));
    sc.add(label(nm(SF.y, ly), 'axis', [hs + .45, -1.75, 0])); sc.add(label(fmtV(SF.y, Ry[0]), 'tick', [hs + .15, -1.65, hs])); sc.add(label(fmtV(SF.y, Ry[1]), 'tick', [hs + .15, -1.65, -hs]));
    sc.add(label(H.MK[SF.z].l + ' that night', 'axis hot', [-hs - .2, 1.55, -hs])); addLine(sc, [[-hs, -1.6, -hs], [-hs, 1.3, -hs]], COL.cyan, .6);
    sc.add(label(fmtV(SF.z, Rz[1]), 'tick', [-hs - .25, zmap(Rz[1]), -hs])); sc.add(label(fmtV(SF.z, Rz[0]), 'tick', [-hs - .25, zmap(Rz[0]), -hs]));
    // best and worst corner of the well-supported part of the surface
    const sup = grid.filter((g) => g.n >= 3); if (sup.length) { const key = (g) => better === -1 ? -g.z : g.z, best = sup.reduce((a, b) => (key(b) > key(a) ? b : a)), worst = sup.reduce((a, b) => (key(b) < key(a) ? b : a));
      v.summary = 'Best supported: ' + H.MK[SF.x].l.toLowerCase() + ' around ' + fmtV(SF.x, best.X) + ' with ' + H.MK[SF.y].l.toLowerCase() + ' around ' + fmtV(SF.y, best.Y) + ' → ' + fmtV(SF.z, best.z) + '. Worst: ' + fmtV(SF.x, worst.X) + ', ' + fmtV(SF.y, worst.Y) + ' → ' + fmtV(SF.z, worst.z) + '.'; }
    v.read.textContent = data.length + ' nights. Colour spans the surface’s own range, green better. Bright = many nights behind it; dim = guesswork.';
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
    const cw = .34, rd = .62, W = cols.length * cw, Dp = keys.length * rd, cells = [];
    keys.forEach((k, ri) => {
      const all = S.dates.map((d) => S.D[d][k]).filter(num), mu = mean(all), sg = Math.sqrt(variance(all, mu) || 1) || 1, better = H.MK[k].better || (k === 'load' || k === 'lift_sets' ? 1 : 0);
      cols.forEach((n, ci) => { const vals = []; for (let j = 0; j < 7; j++) { const r = S.D[H.dayStr(n + j)]; if (r && num(r[k])) vals.push(r[k]); } if (vals.length < 3) return;
        const m = mean(vals), z = clamp((m - mu) / sg, -2.5, 2.5), signed = better ? z * better : z; cells.push({ k, ri, ci, n, m, z, signed, better }); });
      const lab = label('', 'row'); lab.element.appendChild(Object.assign(document.createElement('span'), { textContent: H.MK[k].l })); lab.position.set(W / 2 + .15, 0, -Dp / 2 + ri * rd + rd / 2); sc.add(lab);
    });
    const geo = new THREE.BoxGeometry(cw * .82, 1, rd * .7); geo.translate(0, .5, 0);
    const mat = new THREE.MeshBasicMaterial({ transparent: true, opacity: .85 });
    const inst = new THREE.InstancedMesh(geo, mat, Math.max(1, cells.length)); const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), s = new THREE.Vector3(), p = new THREE.Vector3();
    cells.forEach((c, i) => { const hgt = Math.max(.03, Math.abs(c.signed) * .8); p.set(-W / 2 + c.ci * cw + cw / 2, c.signed >= 0 ? 0 : -hgt, -Dp / 2 + c.ri * rd + rd / 2); s.set(1, hgt, 1); m4.compose(p, q, s); inst.setMatrixAt(i, m4);
      const col = c.better ? (c.signed >= 0 ? new THREE.Color(COL.green) : new THREE.Color(COL.red)) : (c.z >= 0 ? new THREE.Color(COL.cyan) : new THREE.Color(COL.violet)); col.multiplyScalar(.35 + .65 * Math.min(1, Math.abs(c.z) / 2)); inst.setColorAt(i, col); });
    if (inst.instanceColor) inst.instanceColor.needsUpdate = true; sc.add(inst);
    const edges = new THREE.InstancedMesh(geo, new THREE.MeshBasicMaterial({ color: COL.cyan, wireframe: true, transparent: true, opacity: .12 }), Math.max(1, cells.length));
    cells.forEach((c, i) => { inst.getMatrixAt(i, m4); edges.setMatrixAt(i, m4); }); sc.add(edges);
    // base plane, month ticks, trips, events
    const base = new THREE.Mesh(new THREE.PlaneGeometry(W, Dp), new THREE.MeshBasicMaterial({ color: 0x06212b, transparent: true, opacity: .55, side: THREE.DoubleSide })); base.rotation.x = -Math.PI / 2; sc.add(base);
    let lastM = ''; cols.forEach((n, ci) => { const tg = new Date((n + 3) * 864e5).toLocaleDateString('en-GB', { month: 'short', timeZone: 'UTC' }); if (tg !== lastM) { const x = -W / 2 + ci * cw; addLine(sc, [[x, 0, -Dp / 2], [x, 0, Dp / 2 + .2]], COL.cyan, .25); sc.add(label(tg.toUpperCase(), 'tick', [x + .25, 0, Dp / 2 + .45])); lastM = tg; } });
    (S.trips || []).forEach((t) => { const a = (H.dayNum(t.start_date) - cols[0]) / 7, b = (H.dayNum(t.end_date) - cols[0]) / 7 + 1 / 7; if (b < 0 || a > cols.length) return; const x0 = -W / 2 + Math.max(0, a) * cw, x1 = -W / 2 + Math.min(cols.length, b) * cw;
      const tp = new THREE.Mesh(new THREE.PlaneGeometry(Math.max(.05, x1 - x0), Dp), new THREE.MeshBasicMaterial({ color: COL.amber, transparent: true, opacity: .1, side: THREE.DoubleSide, depthWrite: false })); tp.rotation.x = -Math.PI / 2; tp.position.set((x0 + x1) / 2, .01, 0); sc.add(tp); sc.add(label(t.place, 'tick amber', [(x0 + x1) / 2, .05, -Dp / 2 - .3])); });
    // scanner sweeping along the weeks
    const scan = new THREE.Mesh(new THREE.PlaneGeometry(.05, Dp + .4), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .8, side: THREE.DoubleSide })); scan.rotation.x = -Math.PI / 2; scan.position.y = .02; sc.add(scan);
    const wall = new THREE.Mesh(new THREE.PlaneGeometry(Dp + .4, 2.2), new THREE.MeshBasicMaterial({ color: COL.cyan, transparent: true, opacity: .05, side: THREE.DoubleSide, depthWrite: false })); wall.rotation.y = Math.PI / 2; sc.add(wall);
    const far = (host.clientWidth || 600) < 600 ? 1.9 : 1; v.camera.position.set(W * .12 * far, 6.5 * far, (Dp / 2 + 9) * far); v.controls.target.set(.6, 0, 0);
    let fly = false, flyT0 = 0; v.toggleFly = () => { fly = !fly; flyT0 = performance.now() / 1000; v.controls.autoRotate = false; return fly; };
    v.tick = (t) => { const f = ((t * .06) % 1), x = -W / 2 + f * W; scan.position.x = x; wall.position.set(x, 1.1, 0);
      const ci = Math.floor(f * cols.length); if (ci !== v._ci) { v._ci = ci; if (!v._locked) { const here = cells.filter((c) => c.ci === ci); v.read.textContent = 'w/c ' + H.fmtShort(cols[ci]) + '  ' + (here.length ? here.filter((c) => Math.abs(c.z) >= 1).map((c) => H.MK[c.k].l + (c.signed >= 0 ? ' ▲' : ' ▼')).join(' · ') || 'all near normal' : 'no data'); } }
      if (fly) { const ft = (t - flyT0) * .05 % 1, fx = -W / 2 + ft * W; v.camera.position.set(fx - 2.5, 2.2, Dp / 2 + 2.6); v.controls.target.set(fx + 1.5, 0, 0); } };
    v.onPick = (ray) => { const hit = ray.intersectObject(inst)[0]; if (!hit || hit.instanceId == null) return; const c = cells[hit.instanceId]; v._locked = true;
      v.read.textContent = H.MK[c.k].l + ', w/c ' + H.fmtShort(c.n) + ': ' + fmtV(c.k, c.m) + ' (' + (c.z >= 0 ? '+' : '') + c.z.toFixed(1) + ' SD vs your normal)'; setTimeout(() => { v._locked = false; }, 4000); };
  }

  // ======================================================================
  // Page
  // ======================================================================
  let cur = null;
  function render() {
    const p = document.getElementById('p-command'); if (!p) return;
    clearViews(); p.innerHTML = '';
    const A = cur = analyse();
    if (!A) { p.appendChild(h('div', { class: 'hud-card' }, ['No data yet.'])); return; }
    const now = new Date();
    p.appendChild(h('header', { class: 'hud-top' }, [
      h('div', {}, [h('div', { class: 'hud-brand' }, ['COMMAND']), h('div', { class: 'hud-status' }, [h('i', { class: 'pulse ' + A.level }), 'Systems online · last night ' + H.fmtDay(A.day) + (A.actGap != null && A.actGap > 10 ? ' · activity feed ' + A.actGap + ' days behind' : '')])]),
      h('div', { class: 'hud-clock' }, [now.toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' }).toUpperCase(), h('b', {}, [now.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })])])
    ]));
    const grid = h('div', { class: 'hud-grid' }); p.appendChild(grid);

    // core + directive
    const coreCard = panel('Readiness core', null, 'span2 tall'); const coreHost = h('div', { class: 'hud-stage' }); coreCard.appendChild(coreHost);
    const parts = h('div', { class: 'hud-parts' }); A.comps.forEach((c) => { const w = clamp(50 + c.z * 16.5, 2, 98);
      parts.appendChild(h('div', { class: 'hud-part' }, [h('span', {}, [c.label]), h('span', { class: 'v' }, [fmtV(c.k, c.v)]), h('span', { class: 'bar' }, [h('i', { style: 'left:' + Math.min(50, w) + '%;width:' + Math.abs(w - 50) + '%;background:' + (c.z >= 0 ? COL.green : COL.red) })]), h('span', { class: 'n' }, ['normal ' + fmtV(c.k, c.mu)])])); });
    coreCard.appendChild(parts); coreCard.appendChild(h('div', { class: 'hud-foot' }, ['Readiness compares last night with your own previous 30 days: 50 is normal, each 15 points is one standard deviation. HRV counts most, then resting HR, then sleep.']));
    grid.appendChild(coreCard);

    const dir = panel('Directive · ' + new Date(A.calToday + 'T12:00:00Z').toLocaleDateString('en-GB', { weekday: 'long', timeZone: 'UTC' }), null, 'span2 directive ' + A.level);
    dir.appendChild(h('div', { class: 'hud-head' }, [A.head]));
    const ul = h('ul', { class: 'hud-ul' }); A.steps.forEach((s) => ul.appendChild(h('li', {}, [s]))); dir.appendChild(ul);
    if (A.signals.length) { dir.appendChild(h('div', { class: 'hud-sub' }, ['Signals'])); A.signals.forEach((s) => dir.appendChild(h('div', { class: 'hud-sig ' + s.sev }, [h('b', {}, [s.title]), ' ', s.text]))); }
    else dir.appendChild(h('div', { class: 'hud-sig cyan' }, [h('b', {}, ['No anomalies']), ' Every measure from last night is within its usual range.']));
    briefingHost = h('div', { class: 'hud-brief' }); dir.appendChild(briefingHost); paintBriefing();
    grid.appendChild(dir);

    // training balance gauges
    const tb = panel('Training balance', null, 'span4'); const gs = h('div', { class: 'hud-gauges' });
    const gauge = (title, val, sub, frac, color) => { const r = 30, c = 2 * Math.PI * r, f = clamp(frac == null ? 0 : frac, 0, 1);
      return h('div', { class: 'hud-gauge' }, [h('div', { class: 'ring', html: '<svg viewBox="0 0 80 80"><circle cx="40" cy="40" r="' + r + '" class="tr"/><circle cx="40" cy="40" r="' + r + '" class="fg" style="stroke:' + color + ';stroke-dasharray:' + (c * f).toFixed(1) + ' ' + c.toFixed(1) + '"/></svg><b>' + val + '</b>' }), h('div', { class: 'gt' }, [title]), h('div', { class: 'gs' }, [sub])]); };
    gs.appendChild(gauge('Lifts this week', A.lifts7.length + '/3', A.liftedToday ? 'Logged today' : A.nextSlot ? 'Next: ' + LIFT_LABEL[A.nextSlot] : '', A.lifts7.length / 3, A.lifts7.length >= 3 ? COL.green : COL.cyan));
    gs.appendChild(gauge('Load ratio', A.acwr == null ? '-' : A.acwr.toFixed(2), A.acwr == null ? 'No recent activities' : A.acwr < .8 ? 'Below your usual' : A.acwr <= 1.3 ? 'Steady' : A.acwr <= 1.5 ? 'Building' : 'Spike', A.acwr == null ? 0 : A.acwr / 2, A.acwr == null ? COL.dim : A.acwr > 1.5 ? COL.red : A.acwr > 1.3 || A.acwr < .8 ? COL.amber : COL.green));
    gs.appendChild(gauge('Zone 2 runs', String(A.z2runs14.length), A.runs14.length + ' runs in 14 days', A.z2runs14.length / 4, COL.teal));
    gs.appendChild(gauge('Activity feed', A.actGap == null ? '-' : A.actGap + 'd', A.lastAct ? 'Last: ' + H.fmtShort(H.dayNum(A.lastAct)) : 'Nothing synced', A.actGap == null ? 0 : 1 - clamp(A.actGap / 14, 0, 1), A.actGap != null && A.actGap > 10 ? COL.red : COL.green));
    tb.appendChild(gs);
    tb.appendChild(h('div', { class: 'hud-foot' }, ['Load ratio is training load over the last 7 days against your weekly average over 28; 0.8 to 1.3 is the usual safe band. It counts Garmin and Strava activities only, not lifting.' + (A.actGap != null && A.actGap > 10 ? ' No activity has arrived since ' + H.fmtDay(A.lastAct) + ', so load and runs read low until the Garmin sync catches up.' : '')]));
    grid.appendChild(tb);

    // patterns
    const pat = panel('Your patterns', null, 'span2'); const pl = h('div', { class: 'hud-list' });
    if (!A.drivers.length) pl.appendChild(h('div', { class: 'hud-msg' }, ['No clear patterns yet.']));
    A.drivers.forEach((x) => { const strength = clamp(Math.abs(x.t) / 6, .1, 1);
      pl.appendChild(h('div', { class: 'hud-row ' + (x.good === true ? 'good' : x.good === false ? 'bad' : '') }, [h('div', { class: 'txt' }, [driverText(x)]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(strength * 100) + '%' })]), x.na + ' vs ' + x.nb + ' nights'])])); });
    A.pending.forEach((pd) => pl.appendChild(h('div', { class: 'hud-row pending' }, [h('div', { class: 'txt' }, ['Collecting: effect of ' + pd.label]), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(pd.have / pd.need * 100) + '%' })]), pd.have + ' of ' + pd.need + ' days'])])));
    pat.appendChild(pl); pat.appendChild(h('div', { class: 'hud-foot' }, ['Only differences that are unlikely to be chance (t at least 2) are shown, strongest first. These are associations in your own data, not proof of cause: drinking and travel, for example, often happen together.']));
    grid.appendChild(pat);

    const sh = panel('What has shifted', null, 'span2'); const sl = h('div', { class: 'hud-list' });
    if (!A.shifts.length) sl.appendChild(h('div', { class: 'hud-msg' }, ['Nothing has moved clearly in the last 4 weeks compared with the 4 before.']));
    A.shifts.forEach((s) => sl.appendChild(h('div', { class: 'hud-row ' + (s.good === true ? 'good' : s.good === false ? 'bad' : '') }, [h('div', { class: 'txt' }, [H.MK[s.k].l + ': ' + fmtV(s.k, s.ma) + ' over the last 4 weeks, ' + fmtDiff(s.k, s.diff) + ' on the 4 before.']), h('div', { class: 'meta' }, [h('span', { class: 'bar' }, [h('i', { style: 'width:' + Math.round(clamp(Math.abs(s.t) / 6, .1, 1) * 100) + '%' })])])])));
    sh.appendChild(sl); grid.appendChild(sh);

    // 3D views
    const cloud = panel('Day cloud', null, 'span4'); const cctl = h('div', { class: 'hud-ctl' });
    [['x', 'X'], ['y', 'Height'], ['z', 'Depth'], ['c', 'Colour']].forEach(([a, t]) => cctl.appendChild(metricSelect(CLOUD_KEYS, CL[a], (val) => { CL[a] = val; redraw('cloud'); }, t)));
    const rsel = h('select', { class: 'hud-sel', 'aria-label': 'Range' }); [[90, '3 months'], [365, '1 year'], [0, 'All']].forEach(([d, t]) => { const o = h('option', { value: d }, [t]); if (CL.range === d) o.selected = true; rsel.appendChild(o); });
    rsel.addEventListener('change', () => { CL.range = +rsel.value; redraw('cloud'); }); cctl.appendChild(h('label', { class: 'hud-pick' }, [h('span', {}, ['Range']), rsel]));
    cloud.appendChild(cctl); const cloudHost = h('div', { class: 'hud-stage wide' }); cloud.appendChild(cloudHost);
    cloud.appendChild(h('div', { class: 'hud-foot' }, ['Each point is a day. The bright trail is the last two weeks; the ring is the latest day. Clusters show which combinations go with your best and worst days.'])); grid.appendChild(cloud);

    const surf = panel('Response surface', null, 'span4'); const sctl = h('div', { class: 'hud-ctl' });
    sctl.appendChild(metricSelect(Object.keys(SURF_IN), SF.x, (val) => { SF.x = val; redraw('surf'); }, 'Input 1')); sctl.appendChild(metricSelect(Object.keys(SURF_IN), SF.y, (val) => { SF.y = val; redraw('surf'); }, 'Input 2')); sctl.appendChild(metricSelect(SURF_OUT, SF.z, (val) => { SF.z = val; redraw('surf'); }, 'Outcome'));
    surf.appendChild(sctl); const surfHost = h('div', { class: 'hud-stage wide' }); surf.appendChild(surfHost); const surfSum = h('div', { class: 'hud-msg' }); surf.appendChild(surfSum);
    surf.appendChild(h('div', { class: 'hud-foot' }, ['The surface is a smoothed average of your own nights: for any mix of the two inputs, the height is what the outcome has typically been. Day measures (like load or pints) are matched with the night after. It describes your history; it cannot separate cause from coincidence.'])); grid.appendChild(surf);

    const ter = panel('Timeline terrain', h('button', { class: 'hud-btn', type: 'button' }, ['Fly along']), 'span4'); const terHost = h('div', { class: 'hud-stage wide tallish' }); ter.appendChild(terHost);
    ter.appendChild(h('div', { class: 'hud-foot' }, ['Last 52 weeks. Each bar is a week’s average against your whole history: green up is better than usual, red down is worse. Cyan and violet are neutral measures (higher or lower). Amber bands are trips.'])); grid.appendChild(ter);

    const hosts = { core: coreHost, cloud: cloudHost, surf: surfHost, ter: terHost }, fns = { core: viewCore, cloud: viewCloud, surf: viewSurface, ter: viewTerrain };
    function draw(k) {
      const before = views.length; fns[k](hosts[k], A); const v = views[views.length - 1]; if (views.length === before) return; v.kind = k;
      if (k === 'surf') surfSum.textContent = v.summary || '';
      if (k === 'ter') { const btn = ter.querySelector('.hud-ttl .hud-btn'); btn.onclick = () => { btn.textContent = v.toggleFly() ? 'Stop' : 'Fly along'; }; }
    }
    function redraw(k) { const i = views.findIndex((v) => v.kind === k); if (i >= 0) { const v = views.splice(i, 1)[0]; v.io.disconnect(); v.dispose(); } draw(k); }
    [coreHost, cloudHost, surfHost, terHost].forEach((x) => { x.innerHTML = '<div class="hud-scan">Initialising 3D…</div>'; });
    loadThree().then(() => {
      if (cur !== A) return; ['core', 'cloud', 'surf', 'ter'].forEach((k) => { try { draw(k); } catch (e) { hosts[k].innerHTML = '<div class="hud-msg warn">3D view failed: ' + String(e.message || e).replace(/[<>&]/g, '') + '</div>'; } });
      if (!looping) { looping = true; loop(); }
    }, (e) => { Object.keys(hosts).forEach((k) => { hosts[k].innerHTML = '<div class="hud-msg warn">Could not load the 3D engine. Check your connection.</div>'; }); });
    loadBriefing(A, false);
  }

  let rz = null;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(() => views.forEach((v) => v.alive && v.resize()), 150); });
  window.HCommand = {
    attach(bridge) { H = bridge; },
    render() { render(); },
    onTab(name) { visible = name === 'command'; document.body.classList.toggle('hudmode', visible); if (!visible) views.forEach((v) => v.release && v.release()); },
    analyse() { return analyse(); },
    _views: views
  };
})();
